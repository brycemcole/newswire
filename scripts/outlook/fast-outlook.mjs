#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { token as writerToken } from '../monitor/publish.mjs';
import { quotes } from '../monitor/fetch.mjs';

const ORIGIN = process.env.NEWSWIRE_URL ?? 'http://127.0.0.1:8787';
const LOCAL_CHATGPT_URL = (process.env.NEWSWIRE_OUTLOOK_LOCAL_URL ?? process.env.NEWSWIRE_CLASSIFIER_LOCAL_URL ?? 'http://127.0.0.1:10100').replace(/\/+$/, '');
const PRIMARY_MODEL = process.env.NEWSWIRE_OUTLOOK_MODEL ?? 'gpt-6.1-terra--fast';
const FALLBACK_MODELS = (process.env.NEWSWIRE_OUTLOOK_FALLBACK_MODELS ?? 'gpt-6.2-astra--fast,gpt-6-luna--fast,gpt-6.1-terra')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const CHECK_INTERVAL_MS = Math.max(30_000, Number(process.env.NEWSWIRE_OUTLOOK_CHECK_MS ?? 120_000));
const MIN_TRIGGER_COOLDOWN_MS = 2 * 60_000;
const BREAKING_COOLDOWN_MS = 10 * 60_000;
const WATCH_SYMBOLS = ['SPY', 'QQQ', 'IWM', 'ES=F', 'NQ=F', '^VIX', '^TNX'];

function round2(n) {
  return Math.round(n * 100) / 100;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function formatPct(n) {
  if (!Number.isFinite(n)) return 'n/a';
  return `${n >= 0 ? '+' : ''}${round2(n).toFixed(2)}%`;
}

async function newswireFetch(path, { method = 'GET', body, timeout = 25_000 } = {}) {
  const auth = await writerToken();
  const headers = { Authorization: `Bearer ${auth}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(new URL(path, ORIGIN), {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    throw new Error(`Newswire ${method} ${path} HTTP ${response.status}: ${json?.error?.message ?? text.slice(0, 200)}`);
  }
  return json;
}

function easternPhaseLabel(now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const weekday = parts.find(p => p.type === 'weekday')?.value ?? '';
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? 0);
  const mins = hour * 60 + minute;
  if (weekday === 'Sat') return 'Weekend';
  if (weekday === 'Sun') return mins >= 18 * 60 ? 'Overnight futures' : 'Weekend';
  if (mins < 4 * 60) return 'Overnight futures';
  if (mins < 9 * 60 + 30) return 'Pre-market';
  if (mins < 16 * 60) return 'Market open';
  if (mins < 20 * 60) return 'After hours';
  return 'Overnight futures';
}

function maxAgeMsForPhase(phase) {
  switch (phase) {
    case 'Market open': return 45 * 60_000;
    case 'Pre-market':
    case 'After hours': return 90 * 60_000;
    case 'Overnight futures': return 3 * 3600_000;
    default: return 6 * 3600_000;
  }
}

function computeValidUntil(schedule, now) {
  const nowMs = now.getTime();
  const sessions = Array.isArray(schedule?.sessions) ? schedule.sessions : [];
  for (const session of sessions) {
    const start = Date.parse(session.open ?? session.start ?? '');
    const end = Date.parse(session.close ?? session.end ?? '');
    if (Number.isFinite(start) && Number.isFinite(end) && nowMs >= start && nowMs < end) {
      return new Date(end).toISOString();
    }
  }
  for (const session of sessions) {
    const start = Date.parse(session.open ?? session.start ?? '');
    if (Number.isFinite(start) && start > nowMs) {
      return new Date(start).toISOString();
    }
  }
  return new Date(nowMs + 4 * 3600_000).toISOString();
}

export function pickBenchmark(quoteMap, now = new Date()) {
  const spy = quoteMap.get('SPY');
  const es = quoteMap.get('ES=F');
  const spyValid = spy && Number.isFinite(spy.changePercent);
  const esValid = es && Number.isFinite(es.changePercent);
  const phase = easternPhaseLabel(now);
  const spyTs = spyValid && spy.quotedAt ? Date.parse(spy.quotedAt) : 0;
  const esTs = esValid && es.quotedAt ? Date.parse(es.quotedAt) : 0;

  // Prefer ES=F overnight / weekend when futures have fresher prints than SPY.
  if (phase === 'Weekend' && esValid && esTs >= spyTs) {
    return { symbol: 'ES=F', quote: es };
  }
  if (spyValid && (phase === 'Market open' || phase === 'Pre-market' || spyTs >= esTs)) {
    return { symbol: 'SPY', quote: spy };
  }
  if (esValid) return { symbol: 'ES=F', quote: es };
  if (spyValid) return { symbol: 'SPY', quote: spy };
  return null;
}

export function evaluateTrigger({ previous, benchmark, stories = [], now = new Date(), force = false }) {
  if (force) return { shouldRun: true, reason: 'manual_refresh', detail: 'Manual refresh requested.' };
  if (!previous) return { shouldRun: true, reason: 'initial', detail: 'No market outlook stored yet.' };

  const nowMs = now.getTime();
  const prevGeneratedMs = Date.parse(previous.generated_at ?? '');
  const ageMs = Number.isFinite(prevGeneratedMs) ? nowMs - prevGeneratedMs : Infinity;
  const currentPhase = easternPhaseLabel(now);
  const previousPhase = Number.isFinite(prevGeneratedMs) ? easternPhaseLabel(new Date(prevGeneratedMs)) : null;

  if (benchmark && Number.isFinite(benchmark.quote?.changePercent)) {
    const cur = round2(benchmark.quote.changePercent);
    const sameSymbol = !previous.benchmark_symbol || previous.benchmark_symbol === benchmark.symbol;

    if (sameSymbol && ageMs >= MIN_TRIGGER_COOLDOWN_MS) {
      if (typeof previous.trigger_down_pct === 'number' && cur <= previous.trigger_down_pct) {
        return {
          shouldRun: true,
          reason: 'down_threshold_crossed',
          detail: `${benchmark.symbol} moved to ${formatPct(cur)}, crossing your down trigger of ${formatPct(previous.trigger_down_pct)} (was ${formatPct(previous.benchmark_change_pct)}).`,
        };
      }
      if (typeof previous.trigger_up_pct === 'number' && cur >= previous.trigger_up_pct) {
        return {
          shouldRun: true,
          reason: 'up_threshold_crossed',
          detail: `${benchmark.symbol} moved to ${formatPct(cur)}, crossing your up trigger of ${formatPct(previous.trigger_up_pct)} (was ${formatPct(previous.benchmark_change_pct)}).`,
        };
      }
    }
  }

  if (previousPhase && previousPhase !== currentPhase && ageMs >= MIN_TRIGGER_COOLDOWN_MS) {
    return {
      shouldRun: true,
      reason: 'phase_change',
      detail: `Market phase shifted from ${previousPhase} to ${currentPhase}.`,
    };
  }

  const validUntilMs = Date.parse(previous.valid_until ?? '');
  if (Number.isFinite(validUntilMs) && nowMs >= validUntilMs) {
    return { shouldRun: true, reason: 'session_change', detail: 'Previous outlook crossed its session boundary.' };
  }

  const maxAgeMs = maxAgeMsForPhase(currentPhase);
  if (ageMs >= maxAgeMs) {
    const mins = Math.round(ageMs / 60_000);
    return {
      shouldRun: true,
      reason: 'periodic_check',
      detail: `Scheduled ${currentPhase.toLowerCase()} check-in (${mins}m since last outlook; benchmark drifted inside the trigger band).`,
    };
  }

  if (ageMs >= BREAKING_COOLDOWN_MS) {
    const breaking = stories.find(s =>
      (s.priority === 'breaking' || s.priority === 'urgent')
      && Number.isFinite(Date.parse(s.published_at ?? ''))
      && Date.parse(s.published_at) > prevGeneratedMs
    );
    if (breaking) {
      return {
        shouldRun: true,
        reason: 'breaking_news',
        detail: `New ${breaking.priority} headline since last outlook: "${breaking.title}"`,
      };
    }
  }

  return { shouldRun: false, reason: 'within_band', detail: 'Benchmark still inside trigger band.' };
}

function formatQuoteLine(symbol, q) {
  if (!q) return `- ${symbol}: unavailable`;
  const price = Number.isFinite(q.price) ? q.price.toFixed(2) : 'n/a';
  const chg = Number.isFinite(q.changePercent) ? formatPct(q.changePercent) : 'n/a';
  const obs = q.quotedAt
    ? new Date(q.quotedAt).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : 'unknown time';
  return `- ${symbol}: ${price} (${chg}, observed ${obs} ET)`;
}

function buildMessages({ quoteMap, benchmark, stories, proactive, previous, trigger, now }) {
  const formattedNow = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(now);
  const phase = easternPhaseLabel(now);

  const system = [
    'You are Newswire\'s proactive market agent writing the top brief for the owner\'s iPhone Today screen.',
    'Give a clear, grounded call on how US stock prices are expected to trade TODAY and how they are likely to move TOMORROW, based ONLY on the provided quotes, top stories, and portfolio signals.',
    'If a previous outlook triggered this update (e.g. crossed your down or up % threshold), explicitly acknowledge the progression (e.g. "Stocks are still sliding..." or "Stocks are clawing back...") so the reader feels the live continuity.',
    'Also choose `trigger_step_pct` (between 0.2 and 1.2, typically 0.35-0.5): how much further the benchmark needs to move up OR down from its current % change to trigger your next immediate update (otherwise you will also auto-check on market phase transitions and every 45m during market hours / 90m in extended hours).',
    'Return ONLY a single valid JSON object with these exact keys:',
    '{"headline":"under 12 words stating the today/tomorrow price call and catalyst","deck":"1-2 crisp sentences (under 40 words) covering today\'s expected path and what could move prices tomorrow","body":"140-260 words of clean markdown with ## Today, ## Tomorrow, and ## What to watch (citing story numbers like [1] and tying in relevant portfolio signals if provided)","tone":"bullish"|"bearish"|"mixed","symbols":["SPY","QQQ"],"trigger_step_pct":0.5,"trigger_note":"short 1-sentence note on what move will trigger the next update"}',
    'Never invent numbers, prices, dates, or stories not in the input. State when quotes are from the prior close or weekend futures rather than live regular trading.',
  ].join('\n');

  const lines = [
    `Time: ${formattedNow} ET (${phase})`,
    `Active benchmark: ${benchmark ? `${benchmark.symbol} at ${formatPct(benchmark.quote.changePercent)}` : 'unavailable'}`,
    `Trigger reason: ${trigger.reason} — ${trigger.detail}`,
    '',
    'Current quotes:',
    ...WATCH_SYMBOLS.map(s => formatQuoteLine(s, quoteMap.get(s))),
  ];

  if (proactive) {
    const signals = (proactive.gate?.items ?? []).filter(i => i.should_ping).slice(0, 4);
    const atRisk = (proactive.theses ?? []).filter(t => t.status === 'at_risk').slice(0, 4);
    const rotations = (proactive.rotation?.signals ?? []).filter(r => r.price_unreacted).slice(0, 3);
    if (signals.length || atRisk.length || rotations.length) {
      lines.push('', 'Proactive portfolio context:');
      for (const s of signals) {
        const syms = (s.matched_symbols ?? []).filter(sym => /^[A-Z]{1,5}$/.test(sym)).slice(0, 3).join(', ');
        lines.push(`- Portfolio signal${syms ? ` (${syms})` : ''}: ${s.title}`);
      }
      for (const t of atRisk) {
        lines.push(`- Thesis at risk (${t.symbol}): ${t.what_breaks}`);
      }
      for (const r of rotations) {
        lines.push(`- Unreacted sector rotation (${r.sector_etf} ${r.direction}): ${r.summary}`);
      }
    }
  }

  if (previous) {
    lines.push(
      '',
      'Previous outlook:',
      `- Headline: ${previous.headline}`,
      `- Deck: ${previous.deck}`,
      `- Written: ${previous.generated_at}`,
      `- Benchmark then: ${previous.benchmark_symbol ?? 'unknown'} ${typeof previous.benchmark_change_pct === 'number' ? formatPct(previous.benchmark_change_pct) : 'n/a'}`,
      `- Previous triggers: down <= ${typeof previous.trigger_down_pct === 'number' ? formatPct(previous.trigger_down_pct) : 'n/a'}, up >= ${typeof previous.trigger_up_pct === 'number' ? formatPct(previous.trigger_up_pct) : 'n/a'}`,
    );
  }

  lines.push('', 'Top Newswire stories (cite by [number]):');
  stories.slice(0, 12).forEach((s, idx) => {
    const when = s.published_at
      ? new Date(s.published_at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
      : '';
    const tickers = Array.isArray(s.tickers) && s.tickers.length ? ` [${s.tickers.slice(0, 4).join(', ')}]` : '';
    lines.push(`[${idx + 1}] ${s.title} (${s.source}${when ? `, ${when} ET` : ''})${tickers}`);
  });

  lines.push('', 'Return your response as a JSON object.');

  return [
    { role: 'system', content: system },
    { role: 'user', content: lines.join('\n') },
  ];
}

function extractJsonObject(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error('Empty model response');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error('Model did not return valid JSON');
  }
}

async function callLocalChatGPT(model, messages) {
  const res = await fetch(`${LOCAL_CHATGPT_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.3,
      max_tokens: 1100,
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ChatGPT (${model}) HTTP ${res.status}: ${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error(`ChatGPT (${model}) returned empty content`);
  return { content, model: data?.model ?? model, provider: 'ChatGPT' };
}

async function callDirectChatGPT(model, messages, accessToken) {
  if (!accessToken) throw new Error('No ChatGPT access token provided');
  const res = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      model: model || 'gpt-5.4-mini',
      instructions: messages[0]?.content ?? '',
      input: [{ role: 'user', content: messages[1]?.content ?? '' }],
      store: false,
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ChatGPT direct HTTP ${res.status}: ${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  const content = (data?.output ?? [])
    .filter(item => item?.type === 'message')
    .flatMap(item => item.content ?? [])
    .filter(part => part?.type === 'output_text')
    .map(part => part.text ?? '')
    .join('');
  if (!content) throw new Error('ChatGPT direct returned empty content');
  return { content, model: data?.model ?? model ?? 'chatgpt', provider: 'ChatGPT' };
}

async function generateWithFallback(messages, { requestedModel = null, accessToken = null } = {}) {
  const models = [...new Set([PRIMARY_MODEL, ...FALLBACK_MODELS])];
  const attempts = models.map(m => () => callLocalChatGPT(m, messages));
  if (accessToken) {
    attempts.push(() => callDirectChatGPT(requestedModel, messages, accessToken));
  }
  let lastErr;
  for (const run of attempts) {
    try {
      return await run();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('All ChatGPT outlook models failed');
}

export async function generateFastOutlook({ previous, trigger, quoteMap, benchmark, stories, proactive = null, schedule, requestedModel = null, accessToken = null, now = new Date() }) {
  const messages = buildMessages({ quoteMap, benchmark, stories, proactive, previous, trigger, now });
  const completion = await generateWithFallback(messages, { requestedModel, accessToken });
  const parsed = extractJsonObject(completion.content);

  const headline = String(parsed.headline ?? '').trim();
  const deck = String(parsed.deck ?? '').trim();
  const body = String(parsed.body ?? '').trim();
  if (!headline || !body) throw new Error('Outlook JSON missing headline or body');

  const tone = ['bullish', 'bearish', 'mixed'].includes(parsed.tone) ? parsed.tone : 'mixed';
  const symbols = Array.isArray(parsed.symbols)
    ? parsed.symbols.map(s => String(s ?? '').trim().replace(/^\$/, '').toUpperCase()).filter(Boolean).slice(0, 6)
    : ['SPY', 'QQQ'];

  const step = clamp(Number(parsed.trigger_step_pct) || 0.4, 0.2, 1.2);
  const benchChange = benchmark && Number.isFinite(benchmark.quote?.changePercent) ? round2(benchmark.quote.changePercent) : null;
  const triggerDown = benchChange !== null ? round2(benchChange - step) : null;
  const triggerUp = benchChange !== null ? round2(benchChange + step) : null;

  const defaultNote = benchmark && benchChange !== null
    ? `Re-checks if ${benchmark.symbol} falls to ${formatPct(triggerDown)} or rises to ${formatPct(triggerUp)}.`
    : null;
  const triggerNote = String(parsed.trigger_note ?? '').trim() || defaultNote;

  const sources = stories.slice(0, 12)
    .filter(s => s?.title && s?.url)
    .map(s => ({
      title: s.title,
      url: s.url,
      story: s.id ?? null,
      publisher: s.source ?? null,
      date: s.published_at ?? null,
    }));

  const shortModel = String(completion.model ?? '').replace(/^openai\//, '');
  return {
    headline,
    deck,
    body,
    tone,
    symbols,
    sources,
    provider: completion.provider || 'ChatGPT',
    model: shortModel,
    generated_at: now.toISOString(),
    valid_until: computeValidUntil(schedule, now),
    pulse_as_of: benchmark?.quote?.quotedAt ?? null,
    benchmark_symbol: benchmark?.symbol ?? null,
    benchmark_change_pct: benchChange,
    benchmark_observed_at: benchmark?.quote?.quotedAt ?? null,
    trigger_step_pct: round2(step),
    trigger_down_pct: triggerDown,
    trigger_up_pct: triggerUp,
    trigger_reason: trigger.reason,
    trigger_note: triggerNote,
  };
}

async function runCheck({ jobId = null, force = false, requestedModel = null, accessToken = null } = {}) {
  const started = Date.now();
  const now = new Date();
  try {
    const [status, quoteRes, schedule, storiesPage, proactive] = await Promise.all([
      newswireFetch('/v1/market-outlook'),
      quotes(WATCH_SYMBOLS),
      newswireFetch('/v1/market-session').catch(() => null),
      newswireFetch('/v1/stories?limit=15').catch(() => ({ stories: [] })),
      newswireFetch('/v1/proactive/overview').catch(() => null),
    ]);

    const previous = status?.outlook ?? null;
    const stories = storiesPage?.stories ?? [];
    const benchmark = pickBenchmark(quoteRes.values, now);
    const trigger = evaluateTrigger({ previous, benchmark, stories, now, force });

    if (!trigger.shouldRun) {
      if (jobId && previous) {
        await newswireFetch('/v1/market-outlook/worker/result', { method: 'POST', body: { id: jobId, outlook: previous } });
      }
      return { skipped: true, reason: trigger.reason, benchmark: benchmark?.symbol ?? null, change_pct: benchmark?.quote?.changePercent ?? null };
    }

    if (jobId) {
      await newswireFetch('/v1/market-outlook/worker/progress', {
        method: 'POST',
        body: { id: jobId, activity: `Analyzing ${benchmark?.symbol ?? 'markets'} and top stories…` },
      }).catch(() => {});
    }

    const outlook = await generateFastOutlook({
      previous,
      trigger,
      quoteMap: quoteRes.values,
      benchmark,
      stories,
      proactive,
      schedule,
      requestedModel,
      accessToken,
      now,
    });

    await newswireFetch('/v1/market-outlook/worker/result', {
      method: 'POST',
      body: { id: jobId, outlook },
    });

    const summary = {
      ok: true,
      reason: trigger.reason,
      model: outlook.model,
      ms: Date.now() - started,
      benchmark: outlook.benchmark_symbol,
      change_pct: outlook.benchmark_change_pct,
      trigger_down_pct: outlook.trigger_down_pct,
      trigger_up_pct: outlook.trigger_up_pct,
      headline: outlook.headline,
    };
    console.log(JSON.stringify(summary));
    return summary;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ ok: false, id: jobId ?? 'auto', ms: Date.now() - started, error: message }));
    if (jobId) {
      await newswireFetch('/v1/market-outlook/worker/result', { method: 'POST', body: { id: jobId, error: message } }).catch(() => {});
    }
    throw err;
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--once')) {
    await runCheck({ force: args.has('--force') });
    return;
  }

  console.log(`Newswire fast Market Outlook worker online (origin=${ORIGIN}, model=${PRIMARY_MODEL}, checkMs=${CHECK_INTERVAL_MS})`);
  let lastAutoCheck = 0;

  while (true) {
    try {
      const now = Date.now();
      if (now - lastAutoCheck >= CHECK_INTERVAL_MS) {
        lastAutoCheck = now;
        await runCheck({ force: false }).catch(() => {});
      }
      const { job } = await newswireFetch('/v1/market-outlook/worker/claim', { method: 'POST', body: {}, timeout: 30_000 });
      if (job) {
        lastAutoCheck = Date.now();
        await runCheck({ jobId: job.id, force: true, requestedModel: job.model ?? null, accessToken: job.access_token ?? null }).catch(() => {});
      }
    } catch (err) {
      console.error('Fast outlook worker loop error:', err instanceof Error ? err.message : String(err));
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
