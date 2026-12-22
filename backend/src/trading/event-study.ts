import { nyDate } from '../quant/calendar';
import { cleanTradingSymbol, loadDailyBars } from './engine';
import type { DailyBar } from './predictor';

export interface EventStudyStory {
  id: string;
  title: string;
  summary: string;
  source: string;
  category: string;
  priority: 'normal' | 'urgent' | 'breaking';
  publishedAtMs: number;
  receivedAtMs: number;
  tickers: string[];
}

export interface HorizonBucketStats {
  matched: number;
  meanAbnormalPct: number | null;
  medianAbnormalPct: number | null;
  meanRawPct: number | null;
  positiveRatePct: number | null;
}

export interface EventStudyGroup {
  key: string;
  events: number;
  h1d: HorizonBucketStats;
  h5d: HorizonBucketStats;
  h20d: HorizonBucketStats;
}

export interface EventStudySample {
  storyId: string;
  symbol: string;
  title: string;
  source: string;
  priority: string;
  sentiment: 'positive' | 'negative' | 'neutral';
  eventAt: string;
  baselineDate: string;
  abnormal1dPct: number | null;
  abnormal5dPct: number | null;
  abnormal20dPct: number | null;
}

export interface EventStudyReport {
  as_of: string;
  symbol: string | null;
  status: 'ok' | 'partial' | 'unavailable';
  reason: string | null;
  stories_examined: number;
  matched_events: number;
  benchmark_available: boolean;
  by_sentiment: EventStudyGroup[];
  by_priority: EventStudyGroup[];
  by_source: EventStudyGroup[];
  recent_events: EventStudySample[];
}

const POS_RE = /\b(beat|beats|surge|surges|rally|upgrade|upgraded|raises guidance|record revenue|breakthrough|wins contract|approval|approved|buyback|accelerat|strong demand|outperform)\b/i;
const NEG_RE = /\b(miss|misses|plunge|plunges|downgrade|downgraded|cuts guidance|probe|investigation|lawsuit|recall|export ban|tariff|layoff|default|warning|slump|weak demand|sec inquiry|antitrust)\b/i;
const r2 = (v: number) => Math.round(v * 100) / 100;

function classifySentiment(title: string, summary: string): 'positive' | 'negative' | 'neutral' {
  const txt = `${title} ${summary}`;
  const p = POS_RE.test(txt) ? 1 : 0;
  const n = NEG_RE.test(txt) ? 1 : 0;
  if (p > n) return 'positive';
  if (n > p) return 'negative';
  return 'neutral';
}

function summarizeHorizon(pairs: Array<{ raw: number; abnormal: number | null }>): HorizonBucketStats {
  if (pairs.length < 1) {
    return { matched: 0, meanAbnormalPct: null, medianAbnormalPct: null, meanRawPct: null, positiveRatePct: null };
  }
  const raw = pairs.map((p) => p.raw);
  const abn = pairs.map((p) => p.abnormal).filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (abn.length === 0) {
    return {
      matched: pairs.length,
      meanAbnormalPct: null,
      medianAbnormalPct: null,
      meanRawPct: r2(raw.reduce((a, b) => a + b, 0) / raw.length),
      positiveRatePct: null,
    };
  }
  const mid = Math.floor(abn.length / 2);
  const median = abn.length % 2 === 1 ? abn[mid] : (abn[mid - 1] + abn[mid]) / 2;
  const pos = abn.filter((x) => x > 0).length;
  return {
    matched: pairs.length,
    meanAbnormalPct: r2(abn.reduce((a, b) => a + b, 0) / abn.length),
    medianAbnormalPct: r2(median),
    meanRawPct: r2(raw.reduce((a, b) => a + b, 0) / raw.length),
    positiveRatePct: r2((pos / abn.length) * 100),
  };
}

/**
 * Strictly causal News-to-Price Event Study.
 * Uses eventMs = max(publishedAtMs, receivedAtMs) to find the latest completed daily close strictly
 * BEFORE event arrival (baselineIdx), then measures subsequent 1d, 5d, and 20d excess returns vs SPY.
 * Never looks ahead, fabricates missing forward bars, or coerces missing SPY benchmark returns to 0%.
 */
export function computeNewsEventStudy(input: {
  stories: EventStudyStory[];
  barsBySymbol: Record<string, DailyBar[]>;
  spyBars: DailyBar[];
  symbol?: string | null;
  nowMs?: number;
}): EventStudyReport {
  const nowMs = input.nowMs ?? Date.now();
  const asOf = new Date(nowMs).toISOString();
  const filterSym = input.symbol ? input.symbol.toUpperCase() : null;

  const spySorted = [...input.spyBars]
    .filter((b) => b.observedAtMs <= nowMs && b.close > 0)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  const spyByDate = new Map(spySorted.map((b) => [b.sessionDate, b.close]));

  const sortedBars = new Map<string, DailyBar[]>();
  for (const [sym, bars] of Object.entries(input.barsBySymbol)) {
    sortedBars.set(
      sym.toUpperCase(),
      [...bars].filter((b) => b.observedAtMs <= nowMs && b.close > 0).sort((a, b) => a.sessionDate.localeCompare(b.sessionDate)),
    );
  }

  interface EvalRow {
    sample: EventStudySample;
    h1?: { raw: number; abnormal: number | null };
    h5?: { raw: number; abnormal: number | null };
    h20?: { raw: number; abnormal: number | null };
  }

  const rows: EvalRow[] = [];
  let anyBenchmarkMatched = false;
  let missingBenchmarkCount = 0;

  for (const st of input.stories) {
    const eventMs = Math.max(st.publishedAtMs, st.receivedAtMs);
    if (!Number.isFinite(eventMs) || eventMs > nowMs) continue;
    const eventDay = nyDate(eventMs);
    const sentiment = classifySentiment(st.title, st.summary);
    const syms = filterSym
      ? (st.tickers.map((t) => t.toUpperCase()).includes(filterSym) ? [filterSym] : [])
      : [...new Set(st.tickers.map((t) => t.toUpperCase()))].slice(0, 3);

    for (const sym of syms) {
      const bars = sortedBars.get(sym);
      if (!bars || bars.length < 3) continue;

      // Find latest session whose observed close timestamp is strictly BEFORE event arrival
      let baseIdx = -1;
      for (let i = bars.length - 1; i >= 0; i--) {
        if (bars[i].observedAtMs < eventMs && bars[i].sessionDate <= eventDay) {
          baseIdx = i;
          break;
        }
      }
      if (baseIdx < 0) continue;
      const baseBar = bars[baseIdx];
      const spyBase = spyByDate.get(baseBar.sessionDate);

      const measure = (offset: number): { raw: number; abnormal: number | null } | undefined => {
        const target = bars[baseIdx + offset];
        if (!target) return undefined;
        const raw = ((target.close - baseBar.close) / baseBar.close) * 100;
        const spyEnd = spyByDate.get(target.sessionDate);
        if (spyBase !== undefined && spyEnd !== undefined) {
          const spyRet = ((spyEnd - spyBase) / spyBase) * 100;
          anyBenchmarkMatched = true;
          return { raw: r2(raw), abnormal: r2(raw - spyRet) };
        }
        missingBenchmarkCount += 1;
        return { raw: r2(raw), abnormal: null };
      };

      const h1 = measure(1);
      const h5 = measure(5);
      const h20 = measure(20);
      if (!h1 && !h5 && !h20) continue;

      rows.push({
        sample: {
          storyId: st.id,
          symbol: sym,
          title: st.title,
          source: st.source,
          priority: st.priority,
          sentiment,
          eventAt: new Date(eventMs).toISOString(),
          baselineDate: baseBar.sessionDate,
          abnormal1dPct: h1?.abnormal ?? null,
          abnormal5dPct: h5?.abnormal ?? null,
          abnormal20dPct: h20?.abnormal ?? null,
        },
        h1,
        h5,
        h20,
      });
    }
  }

  const groupBy = (keyFn: (r: EvalRow) => string, minCount = 1): EventStudyGroup[] => {
    const map = new Map<string, EvalRow[]>();
    for (const r of rows) {
      const k = keyFn(r);
      const list = map.get(k);
      if (list) list.push(r);
      else map.set(k, [r]);
    }
    return [...map.entries()]
      .filter(([, list]) => list.length >= minCount)
      .map(([key, list]) => ({
        key,
        events: list.length,
        h1d: summarizeHorizon(list.map((x) => x.h1).filter((x): x is { raw: number; abnormal: number | null } => Boolean(x))),
        h5d: summarizeHorizon(list.map((x) => x.h5).filter((x): x is { raw: number; abnormal: number | null } => Boolean(x))),
        h20d: summarizeHorizon(list.map((x) => x.h20).filter((x): x is { raw: number; abnormal: number | null } => Boolean(x))),
      }))
      .sort((a, b) => b.events - a.events);
  };

  if (rows.length === 0) {
    return {
      as_of: asOf,
      symbol: filterSym,
      status: 'unavailable',
      reason: 'No historical tagged headlines overlapped with stored daily bars yet.',
      stories_examined: input.stories.length,
      matched_events: 0,
      benchmark_available: spySorted.length > 0,
      by_sentiment: [],
      by_priority: [],
      by_source: [],
      recent_events: [],
    };
  }

  rows.sort((a, b) => b.sample.eventAt.localeCompare(a.sample.eventAt));

  const partialReasons: string[] = [];
  if (rows.length < 5) partialReasons.push(`Small sample size (${rows.length} matched events); interpret cautiously.`);
  if (!anyBenchmarkMatched) partialReasons.push('SPY benchmark bars missing; abnormal returns omitted (raw returns shown).');
  else if (missingBenchmarkCount > 0) partialReasons.push('Some events lacked overlapping SPY benchmark closes; abnormal returns computed on matched sessions only.');

  return {
    as_of: asOf,
    symbol: filterSym,
    status: partialReasons.length ? 'partial' : 'ok',
    reason: partialReasons.length ? partialReasons.join(' ') : null,
    stories_examined: input.stories.length,
    matched_events: rows.length,
    benchmark_available: anyBenchmarkMatched,
    by_sentiment: groupBy((r) => r.sample.sentiment),
    by_priority: groupBy((r) => r.sample.priority),
    by_source: groupBy((r) => r.sample.source, 2).slice(0, 12),
    recent_events: rows.slice(0, 20).map((r) => r.sample),
  };
}

/** Read-only DB entry point for GET /v1/trading/event-study */
export async function getNewsEventStudy(
  db: D1Database,
  options: { symbol?: string | null; days?: number; nowMs?: number } = {},
): Promise<EventStudyReport> {
  const nowMs = options.nowMs ?? Date.now();
  const days = Math.max(7, Math.min(365, options.days ?? 120));
  const sym = options.symbol ? cleanTradingSymbol(options.symbol) : null;
  const sinceIso = new Date(nowMs - days * 86_400_000).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  const storyRows = sym
    ? await db.prepare(
        `SELECT id, title, summary, source, category, priority, published_at, received_at, tickers
         FROM stories
         WHERE retracted_at IS NULL AND published_at >= ? AND published_at <= ? AND received_at <= ?
           AND EXISTS (SELECT 1 FROM json_each(stories.tickers) WHERE upper(value) = ?)
         ORDER BY published_at DESC LIMIT 250`,
      ).bind(sinceIso, nowIso, nowIso, sym).all<Record<string, unknown>>().catch(() => ({ results: [] }))
    : await db.prepare(
        `SELECT id, title, summary, source, category, priority, published_at, received_at, tickers
         FROM stories
         WHERE retracted_at IS NULL AND published_at >= ? AND published_at <= ? AND received_at <= ?
           AND tickers != '[]'
         ORDER BY published_at DESC LIMIT 300`,
      ).bind(sinceIso, nowIso, nowIso).all<Record<string, unknown>>().catch(() => ({ results: [] }));

  const stories: EventStudyStory[] = (storyRows.results ?? []).map((r) => {
    let tickers: string[] = [];
    try { tickers = JSON.parse(String(r.tickers ?? '[]')); } catch { tickers = []; }
    const prio = String(r.priority ?? 'normal');
    return {
      id: String(r.id),
      title: String(r.title ?? ''),
      summary: String(r.summary ?? ''),
      source: String(r.source ?? 'Unknown'),
      category: String(r.category ?? 'general'),
      priority: prio === 'breaking' ? 'breaking' : prio === 'urgent' ? 'urgent' : 'normal',
      publishedAtMs: Date.parse(String(r.published_at)),
      receivedAtMs: Date.parse(String(r.received_at)),
      tickers: Array.isArray(tickers) ? tickers.map((t) => String(t).toUpperCase()) : [],
    };
  });

  const symsToLoad = sym
    ? [sym]
    : [...new Set(stories.flatMap((s) => s.tickers))].slice(0, 24);

  const [spyBars, ...loaded] = await Promise.all([
    loadDailyBars(db, 'SPY', 400),
    ...symsToLoad.map((s) => loadDailyBars(db, s, 400)),
  ]);
  const barsBySymbol: Record<string, DailyBar[]> = {};
  symsToLoad.forEach((s, i) => { barsBySymbol[s] = loaded[i]; });

  return computeNewsEventStudy({ stories, barsBySymbol, spyBars, symbol: sym, nowMs });
}
