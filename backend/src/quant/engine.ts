import {
  addTradingSessions,
  DEFAULT_UNIVERSE,
  entryWindow1DTE,
  exitDeadlineFor,
  HORIZON_TRADING_DAYS,
  nyDate,
  observationFreshness,
  QUANT_HORIZONS,
  settlementStyleFor,
  subtractTradingSessions,
  type QuantHorizon,
} from './calendar';
import {
  evaluateFamilyArtifact,
  forecastMultiHorizon,
  higherHorizonVeto,
  pinballLoss,
  winklerScore,
  type CatalystFeatures,
  type ExpertName,
  type HorizonForecastOutput,
  type QuantileVector,
  type TreeModelArtifact,
  type TsfmPriorInput,
} from './forecaster';
import {
  computeHawkesIntensity,
  deduplicateAndExtractNews,
  type CanonicalNewsEvent,
  type RawNewsArticle,
} from './news-nlp';
import {
  enrichOptionGreeks,
  extractSurfaceFeatures,
  select1DTEStructure,
  settlePaperTradePnl,
  validateOptionQuote,
  type OptionLeg,
  type OptionQuote,
} from './options-engine';
import {
  adwinUpdate,
  agACIPredictInterval,
  agACIUpdate,
  attributeResidualDrivers,
  computeJSDivergence,
  computePSI,
  computeWasserstein1D,
  cptcPredictInterval,
  cptcUpdate,
  createADWINState,
  createAgACIState,
  createCPTCState,
  createEValueState,
  createNormalHedgeState,
  evaluateCircuitBreakers,
  normalHedgeUpdate,
  runDataQualityPreGate,
  updateSequentialEValue,
  type ADWINState,
  type AgACIState,
  type ConformalInterval,
  type CPTCState,
  type NormalHedgeState,
  type SequentialEValueState,
} from './self-correction';
import {
  computeHarRvJ,
  defaultCausalHMMParams,
  fitCausalHMM,
  hmmForwardFilter,
  hmmObservationFromRV,
  type Bar5m,
  type CausalHMMParams,
} from './volatility';
import { sessionFor } from '../forecast';

type DB = D1Database;

export class QuantError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = 'QuantError';
  }
}

export interface QuantRuntimeState {
  agaci?: AgACIState;
  cptc?: CPTCState;
  hedge: NormalHedgeState;
  adwin: ADWINState;
  stepIndex: number;
  hmmParams?: CausalHMMParams;
}

const SUPPORTED_SYMBOLS = new Set<string>(['SPY', 'QQQ', 'IWM', 'SPX', 'XSP', 'NDX']);
const CROSS_ASSET_SYMBOLS = ['VIX', 'VIX3M', 'TNX', 'HYG'] as const;
const BAR_INGEST_SYMBOLS = new Set<string>([...SUPPORTED_SYMBOLS, ...CROSS_ASSET_SYMBOLS]);
const INGEST_SYMBOL_ALIASES: Record<string, string> = {
  '^VIX': 'VIX',
  '^VIX3M': 'VIX3M',
  '^TNX': 'TNX',
  '^GSPC': 'SPX',
  '^NDX': 'NDX',
  '^XSP': 'XSP',
};
const STARTING_PAPER_EQUITY = 100_000;

function makeId(prefix: string, parts: string[]): string {
  const raw = parts.join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${prefix}_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function normalizeQuantSymbol(symbol: string): string {
  const s = String(symbol ?? '').trim().toUpperCase();
  if (!SUPPORTED_SYMBOLS.has(s)) {
    throw new QuantError(`Unsupported quant symbol '${s}'. Supported: ${[...SUPPORTED_SYMBOLS].join(', ')}`);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Bitemporal Ingestion (Never Overwrites History; Supersedes via system_valid_to)
// ---------------------------------------------------------------------------

export interface IngestBarInput {
  symbol: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number | null;
  source: string;
  valid_from: string;
  valid_to: string;
  fetched_at: string;
}

export async function ingestBars5m(db: DB, bars: IngestBarInput[], now = Date.now()): Promise<{ inserted: number; superseded: number; skipped: number }> {
  const nowIso = new Date(now).toISOString();
  let inserted = 0;
  let superseded = 0;
  let skipped = 0;

  for (const b of bars) {
    const rawSym = String(b.symbol ?? '').trim().toUpperCase();
    const sym = INGEST_SYMBOL_ALIASES[rawSym] ?? rawSym;
    const vf = Date.parse(b.valid_from);
    const vt = Date.parse(b.valid_to);
    const fa = Date.parse(b.fetched_at);
    // Reject invalid prices, future timestamps (> now + 60s), or non-5m bars
    if (
      !BAR_INGEST_SYMBOLS.has(sym) ||
      ![b.open, b.high, b.low, b.close].every(price => Number.isFinite(price) && price > 0) ||
      (b.volume != null && (!Number.isFinite(b.volume) || b.volume < 0)) ||
      !Number.isFinite(vf) || !Number.isFinite(vt) || !Number.isFinite(fa) ||
      vt <= vf || vt - vf < 240_000 || vt - vf > 360_000 ||
      vt > now + 60_000 || fa > now + 60_000
    ) {
      skipped++;
      continue;
    }

    const id = `bar_${crypto.randomUUID()}`;
    const from = new Date(vf).toISOString();
    const to = new Date(vt).toISOString();
    const fetched = new Date(fa).toISOString();
    const volume = b.volume ?? null;
    const [added, retired] = await db.batch([
      db.prepare(
        `INSERT INTO quant_bars_5m (id,symbol,open,high,low,close,volume,source,valid_from,valid_to,fetched_at,system_valid_from,system_valid_to)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,NULL
         WHERE NOT EXISTS (
           SELECT 1 FROM quant_bars_5m WHERE symbol=? AND valid_from=? AND system_valid_to IS NULL
           AND (fetched_at > ? OR system_valid_from > ? OR
             (valid_to=? AND volume IS ? AND abs(open-?) < 0.000001 AND abs(high-?) < 0.000001
              AND abs(low-?) < 0.000001 AND abs(close-?) < 0.000001))
         )`,
      ).bind(id, sym, b.open, b.high, b.low, b.close, volume, String(b.source || 'unknown').slice(0, 60), from, to, fetched, nowIso,
        sym, from, fetched, nowIso, to, volume, b.open, b.high, b.low, b.close),
      db.prepare(
        `UPDATE quant_bars_5m SET system_valid_to=?
         WHERE symbol=? AND valid_from=? AND system_valid_to IS NULL AND id<>?
           AND EXISTS (SELECT 1 FROM quant_bars_5m WHERE id=?)`,
      ).bind(nowIso, sym, from, id, id),
    ]);
    inserted += added.meta.changes;
    superseded += retired.meta.changes;
    if (!added.meta.changes) skipped++;
  }
  return { inserted, superseded, skipped };
}

export interface IngestOptionInput {
  symbol: string;
  expiration_date: string;
  dte: number;
  contract_type: 'call' | 'put';
  strike: number;
  bid: number | null;
  ask: number | null;
  iv: number | null;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  vega?: number | null;
  open_interest?: number | null;
  volume?: number | null;
  underlying_price: number;
  source: string;
  valid_from: string;
  fetched_at: string;
}

export async function ingestOptionChain(db: DB, quotes: IngestOptionInput[], now = Date.now()): Promise<{ inserted: number; rejected: number }> {
  const nowIso = new Date(now).toISOString();
  let inserted = 0;
  let rejected = 0;

  // Close prior active quotes for the (symbol, expiration_date) batches being refreshed
  const refreshedBatches = new Set<string>();
  for (const q of quotes) {
    const sym = String(q.symbol ?? '').trim().toUpperCase();
    if (!SUPPORTED_SYMBOLS.has(sym) || !/^\d{4}-\d\d-\d\d$/.test(String(q.expiration_date ?? ''))) {
      rejected++;
      continue;
    }
    const batchKey = `${sym}|${q.expiration_date}`;
    if (!refreshedBatches.has(batchKey)) {
      refreshedBatches.add(batchKey);
      await db.prepare(
        'UPDATE quant_option_chains SET system_valid_to=? WHERE symbol=? AND expiration_date=? AND system_valid_to IS NULL',
      ).bind(nowIso, sym, q.expiration_date).run();
    }

    const obsMs = Date.parse(q.valid_from);
    const fetchMs = Date.parse(q.fetched_at);
    const validated = enrichOptionGreeks(validateOptionQuote({
      symbol: sym,
      expirationDate: q.expiration_date,
      dte: Math.max(0, Math.round(Number(q.dte) || 0)),
      contractType: q.contract_type === 'put' ? 'put' : 'call',
      strike: Number(q.strike),
      bid: q.bid,
      ask: q.ask,
      iv: q.iv,
      delta: q.delta ?? null,
      gamma: q.gamma ?? null,
      theta: q.theta ?? null,
      vega: q.vega ?? null,
      openInterest: q.open_interest ?? null,
      volume: q.volume ?? null,
      underlyingPrice: Number(q.underlying_price),
      observedAtMs: obsMs,
      fetchedAtMs: fetchMs,
      source: q.source,
    }, now), now);

    if (!(validated.strike > 0) || !Number.isFinite(obsMs) || !Number.isFinite(fetchMs)) {
      rejected++;
      continue;
    }

    const id = makeId('opt', [sym, q.expiration_date, validated.contractType, String(validated.strike), nowIso]);
    await db.prepare(
      `INSERT INTO quant_option_chains (id,symbol,expiration_date,dte,contract_type,strike,bid,ask,mid,iv,delta,gamma,theta,vega,open_interest,volume,underlying_price,settlement_style,quote_status,source,valid_from,valid_to,fetched_at,system_valid_from,system_valid_to)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL) ON CONFLICT(id) DO NOTHING`,
    ).bind(
      id, sym, q.expiration_date, validated.dte, validated.contractType, validated.strike,
      validated.bid, validated.ask, validated.mid, validated.iv,
      validated.delta ?? null, validated.gamma ?? null, validated.theta ?? null, validated.vega ?? null,
      q.open_interest ?? null, q.volume ?? null, validated.underlyingPrice,
      settlementStyleFor(sym), validated.quoteStatus, String(q.source || 'unknown').slice(0, 60),
      new Date(obsMs).toISOString(), new Date(fetchMs).toISOString(), nowIso,
    ).run();
    inserted++;
  }
  return { inserted, rejected };
}

/**
 * Pulls recent Newswire stories & DeepSeek-classified pulse_impacts into bitemporal quant_news_events
 * via Stage 1-3 MinHash+LSH+SemDeDup deduplication and 6-field semantic extraction.
 */
export async function syncNewswireNewsToQuant(db: DB, now = Date.now()): Promise<{ processed: number; canonical: number }> {
  const sinceIso = new Date(now - 72 * 3600_000).toISOString();
  const [impacts, stories] = await Promise.all([
    db.prepare(
      'SELECT id, title, source, published_at, received_at, direction, channel, size, confidence FROM pulse_impacts WHERE received_at >= ? ORDER BY received_at ASC LIMIT 400',
    ).bind(sinceIso).all<any>().catch(() => ({ results: [] })),
    db.prepare(
      'SELECT id, title, summary, source, tickers, published_at, received_at FROM stories WHERE retracted_at IS NULL AND received_at >= ? ORDER BY received_at ASC LIMIT 400',
    ).bind(sinceIso).all<any>().catch(() => ({ results: [] })),
  ]);

  const raw: RawNewsArticle[] = [];
  for (const row of impacts.results ?? []) {
    const vf = Date.parse(row.published_at ?? row.received_at);
    const svf = Date.parse(row.received_at);
    if (!Number.isFinite(vf) || !Number.isFinite(svf)) continue;
    raw.push({
      id: `imp_${row.id}`,
      title: String(row.title ?? ''),
      summary: '',
      source: String(row.source ?? 'newswire'),
      validFromMs: vf,
      systemValidFromMs: svf,
      channel: row.channel,
      direction: Number(row.direction ?? 0),
      size: row.size,
      confidence: Number(row.confidence ?? 0.5),
    });
  }
  for (const row of stories.results ?? []) {
    const vf = Date.parse(row.published_at ?? row.received_at);
    const svf = Date.parse(row.received_at);
    if (!Number.isFinite(vf) || !Number.isFinite(svf)) continue;
    let tickers: string[] = [];
    try { tickers = JSON.parse(row.tickers ?? '[]'); } catch { tickers = []; }
    raw.push({
      id: `st_${row.id}`,
      title: String(row.title ?? ''),
      summary: String(row.summary ?? ''),
      source: String(row.source ?? 'newswire'),
      tickers,
      validFromMs: vf,
      systemValidFromMs: svf,
    });
  }

  if (!raw.length) return { processed: 0, canonical: 0 };
  const events = deduplicateAndExtractNews(raw);
  const fetchedIso = new Date(now).toISOString();
  let canonical = 0;

  for (const ev of events) {
    if (ev.isCanonical) canonical++;
    await db.prepare(
      `INSERT INTO quant_news_events (id,canonical_id,is_canonical,minhash_json,syndication_velocity,tickers_json,title,source,event_category,surprise_direction,materiality,impact_horizon,vol_direction,novelty,polarity_score,extractor_tier,valid_from,valid_to,fetched_at,system_valid_from,system_valid_to)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL)
       ON CONFLICT(id) DO UPDATE SET syndication_velocity=excluded.syndication_velocity`,
    ).bind(
      ev.id, ev.canonicalId, ev.isCanonical ? 1 : 0, JSON.stringify(ev.minhash.slice(0, 32)),
      ev.syndicationVelocity, JSON.stringify(ev.tickers), ev.title.slice(0, 300), ev.source.slice(0, 100),
      ev.semantics.event_category, ev.semantics.surprise_direction, ev.semantics.materiality,
      ev.semantics.impact_horizon, ev.semantics.vol_direction, ev.semantics.novelty,
      ev.polarityScore, ev.extractorTier, new Date(ev.validFromMs).toISOString(), fetchedIso,
      new Date(ev.systemValidFromMs).toISOString(),
    ).run();
  }
  return { processed: events.length, canonical };
}

// ---------------------------------------------------------------------------
// State Persistence Helpers
// ---------------------------------------------------------------------------

async function loadState(db: DB, symbol: string, horizon: QuantHorizon): Promise<QuantRuntimeState> {
  const key = `${symbol}:${horizon}`;
  const row = await db.prepare('SELECT state_json FROM quant_state WHERE state_key=?').bind(key).first<{ state_json: string }>();
  if (row) {
    try { return JSON.parse(row.state_json) as QuantRuntimeState; } catch { /* re-init */ }
  }
  return {
    ...(horizon === '1d' ? { agaci: createAgACIState(0.10) } : { cptc: createCPTCState(horizon, 0.10) }),
    hedge: createNormalHedgeState(),
    adwin: createADWINState(0.01, 250),
    stepIndex: 0,
    hmmParams: defaultCausalHMMParams(),
  };
}

async function saveState(db: DB, symbol: string, horizon: QuantHorizon, state: QuantRuntimeState, nowIso: string): Promise<void> {
  const key = `${symbol}:${horizon}`;
  await db.prepare(
    `INSERT INTO quant_state (state_key,symbol,horizon,state_json,updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(state_key) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at`,
  ).bind(key, symbol, horizon, JSON.stringify(state), nowIso).run();
}

async function loadCatalystFeatures(db: DB, now: number): Promise<CatalystFeatures> {
  const nowIso = new Date(now).toISOString();
  const past24Iso = new Date(now - 24 * 3600_000).toISOString();
  const next24Iso = new Date(now + 24 * 3600_000).toISOString();

  const [econUpcoming, econRecent, earningsUpcoming] = await Promise.all([
    db.prepare("SELECT count(*) AS n FROM econ_events WHERE impact='high' AND at >= ? AND at <= ?").bind(nowIso, next24Iso).first<{ n: number }>().catch(() => ({ n: 0 })),
    db.prepare("SELECT actual, forecast FROM econ_events WHERE impact='high' AND at >= ? AND at <= ? AND actual IS NOT NULL AND forecast IS NOT NULL").bind(past24Iso, nowIso).all<any>().catch(() => ({ results: [] })),
    db.prepare('SELECT count(*) AS n FROM bellwether_earnings WHERE report_date >= ? AND report_date <= ?').bind(nyDate(now), nyDate(now + 86_400_000)).first<{ n: number }>().catch(() => ({ n: 0 })),
  ]);

  let surpriseSum = 0;
  let surpriseN = 0;
  for (const row of econRecent.results ?? []) {
    const a = Number(row.actual);
    const f = Number(row.forecast);
    if (Number.isFinite(a) && Number.isFinite(f) && Math.abs(f) > 1e-6) {
      surpriseSum += Math.tanh((a - f) / Math.max(Math.abs(f) * 0.1, 0.1));
      surpriseN++;
    }
  }
  const upcomingMacro = Number(econUpcoming?.n ?? 0);
  const upcomingEarnings = Number(earningsUpcoming?.n ?? 0);
  return {
    hasScheduledMacroWithin24h: upcomingMacro > 0,
    hasScheduledEarningsWithin24h: upcomingEarnings > 0,
    catalystCount24h: upcomingMacro + upcomingEarnings,
    macroSurpriseScore: surpriseN ? Math.round((surpriseSum / surpriseN) * 1000) / 1000 : 0,
  };
}

async function loadPaperRiskSummary(db: DB, now: number): Promise<{
  equityUsd: number;
  dailyPnlPct: number;
  rolling10dDrawdownPct: number;
  openRiskUsd: number;
}> {
  const today = nyDate(now);
  const start10d = subtractTradingSessions(today, 10);
  const tenSessionsAgoIso = new Date(start10d.open).toISOString();
  const [closedAll, openRows, recent10d] = await Promise.all([
    db.prepare("SELECT COALESCE(SUM(realized_pnl_usd), 0) AS total_pnl FROM quant_paper_trades WHERE status IN ('closed','expired')").first<{ total_pnl: number }>(),
    db.prepare("SELECT COALESCE(SUM(max_risk_usd), 0) AS open_risk FROM quant_paper_trades WHERE status='open'").first<{ open_risk: number }>(),
    db.prepare("SELECT realized_pnl_usd, exit_at FROM quant_paper_trades WHERE status IN ('closed','expired') AND exit_at >= ? ORDER BY exit_at ASC").bind(tenSessionsAgoIso).all<any>(),
  ]);

  const equityUsd = Math.max(1000, STARTING_PAPER_EQUITY + Number(closedAll?.total_pnl ?? 0));
  let dailyPnl = 0;
  let running = 0;
  let peak = 0;
  let maxDd = 0;
  for (const r of recent10d.results ?? []) {
    const pnl = Number(r.realized_pnl_usd ?? 0);
    const exitMs = Date.parse(String(r.exit_at ?? ''));
    if (Number.isFinite(exitMs) && nyDate(exitMs) === today) dailyPnl += pnl;
    running += pnl;
    if (running > peak) peak = running;
    const dd = running - peak;
    if (dd < maxDd) maxDd = dd;
  }

  return {
    equityUsd: Math.round(equityUsd * 100) / 100,
    dailyPnlPct: Math.round((dailyPnl / equityUsd) * 100000) / 100000,
    rolling10dDrawdownPct: Math.round((maxDd / equityUsd) * 100000) / 100000,
    openRiskUsd: Math.round(Number(openRows?.open_risk ?? 0) * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// Live Multi-Horizon Forecast & 1DTE Decision Cycle
// ---------------------------------------------------------------------------

export interface RunCycleOptions {
  symbol: string;
  now?: number;
  ingestionLatencyMs?: number | null;
  forceDecision?: boolean;
  readOnly?: boolean;
  tsfmPrior?: TsfmPriorInput | null;
}

export async function runQuantCycle(db: DB, options: RunCycleOptions) {
  const symbol = normalizeQuantSymbol(options.symbol);
  const readOnly = Boolean(options.readOnly);
  const now = options.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const today = nyDate(now);
  const todaySession = sessionFor(today);
  const marketOpen = Boolean(todaySession && now >= todaySession.open && now < todaySession.close);

  // 1. Load bitemporal 5m bars (last ~110 calendar days for >=60 trading sessions for HMM refitting)
  //    plus cross-asset macro/volatility bars (VIX, VIX3M, TNX, HYG) strictly <= nowIso
  const barsSinceIso = new Date(now - 110 * 86_400_000).toISOString();
  const crossSinceIso = new Date(now - 21 * 86_400_000).toISOString();
  const [barRows, crossRows] = await Promise.all([
    db.prepare(
      `SELECT open,high,low,close,volume,source,valid_from,valid_to,system_valid_from
       FROM quant_bars_5m
       WHERE symbol=? AND valid_to >= ? AND system_valid_from <= ?
         AND (system_valid_to IS NULL OR system_valid_to > ?)
       ORDER BY valid_from ASC`,
    ).bind(symbol, barsSinceIso, nowIso, nowIso).all<any>(),
    db.prepare(
      `SELECT symbol, close, valid_to
       FROM quant_bars_5m
       WHERE symbol IN ('VIX','VIX3M','TNX','HYG') AND valid_to >= ? AND valid_to <= ? AND system_valid_from <= ?
         AND (system_valid_to IS NULL OR system_valid_to > ?)
       ORDER BY valid_to ASC`,
    ).bind(crossSinceIso, nowIso, nowIso, nowIso).all<any>().catch(() => ({ results: [] })),
  ]);

  // Summarize each cross-asset series by NY session close with strict freshness validation
  const summarizeCrossAsset = (sym: string) => {
    const rows = (crossRows.results ?? []).filter((r: any) => r.symbol === sym && Number.isFinite(Number(r.close)) && Number(r.close) > 0);
    if (!rows.length) {
      return { level: null as number | null, observedAt: null as string | null, freshness: 'unavailable' as ReturnType<typeof observationFreshness>, chg1dLog: null as number | null, chg5dLog: null as number | null, chg5dDiff: null as number | null };
    }
    const latest = rows[rows.length - 1];
    const latestMs = Date.parse(String(latest.valid_to));
    const freshness = observationFreshness(latestMs, now, 10 * 60_000);
    const usable = freshness === 'ok' || freshness === 'closed';
    const level = usable ? Number(latest.close) : null;
    const byDay = new Map<string, number>();
    for (const r of rows) {
      const ms = Date.parse(String(r.valid_to));
      if (Number.isFinite(ms)) byDay.set(nyDate(ms), Number(r.close));
    }
    const closes = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, c]) => c);
    const n = closes.length;
    const chg1dLog = usable && n >= 2 ? Math.log(closes[n - 1] / closes[n - 2]) : null;
    const chg5dLog = usable && n >= 6 ? Math.log(closes[n - 1] / closes[n - 6]) : null;
    const chg5dDiff = usable && n >= 6 ? closes[n - 1] - closes[n - 6] : null;
    return { level, observedAt: String(latest.valid_to), freshness, chg1dLog, chg5dLog, chg5dDiff };
  };

  const vixInfo = summarizeCrossAsset('VIX');
  const vix3mInfo = summarizeCrossAsset('VIX3M');
  const tnxInfo = summarizeCrossAsset('TNX');
  const hygInfo = summarizeCrossAsset('HYG');

  const vixLevel = vixInfo.level;
  const vixFreshness = vixInfo.freshness;
  const vixTermSlope = vixInfo.level !== null && vix3mInfo.level !== null && vix3mInfo.level > 0
    ? Math.round((vixInfo.level / vix3mInfo.level - 1) * 10000) / 10000
    : null;
  const crossAsset = {
    vix: { level: vixInfo.level, chg_1d_log: vixInfo.chg1dLog, chg_5d_log: vixInfo.chg5dLog, observed_at: vixInfo.observedAt, freshness: vixInfo.freshness },
    vix3m: { level: vix3mInfo.level, term_slope: vixTermSlope, observed_at: vix3mInfo.observedAt, freshness: vix3mInfo.freshness },
    tnx: { level: tnxInfo.level, chg_5d: tnxInfo.chg5dDiff, observed_at: tnxInfo.observedAt, freshness: tnxInfo.freshness },
    hyg: { level: hygInfo.level, ret_5d_log: hygInfo.chg5dLog, observed_at: hygInfo.observedAt, freshness: hygInfo.freshness },
  };

  const bars: Bar5m[] = (barRows.results ?? []).map(r => ({
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: r.volume === null ? null : Number(r.volume),
    source: r.source,
    validFromMs: Date.parse(r.valid_from),
    validToMs: Date.parse(r.valid_to),
    systemValidFromMs: Date.parse(r.system_valid_from),
  }));

  const har = computeHarRvJ(bars, now, { lagMarginMs: 0 });
  const latestBar = bars.filter(b => b.validToMs <= now && b.systemValidFromMs <= now).at(-1) ?? null;
  const spot = latestBar ? latestBar.close : null;
  const latestBarAgeMs = latestBar ? Math.max(0, now - latestBar.validToMs) : null;
  const barFreshness = latestBar ? observationFreshness(latestBar.validToMs, now, 10 * 60_000) : 'unavailable';

  // Compute 5d and 21d historical log-return momentum strictly from dailySeries
  const dailyCloses = har.dailySeries;
  const momentum5d = dailyCloses.length >= 5
    ? dailyCloses.slice(-5).reduce((s, d) => s + d.dailyLogReturn, 0) : null;
  const momentum21d = dailyCloses.length >= 21
    ? dailyCloses.slice(-21).reduce((s, d) => s + d.dailyLogReturn, 0) : null;

  // 2. Causal Forward-Filtered 3-State HMM
  const state1d = await loadState(db, symbol, '1d');
  const hmmObs = har.dailySeries.map(hmmObservationFromRV);
  // Refit HMM parameters strictly on historical observations once >= 60 sessions exist (cached in state1d)
  let hmmParams = state1d.hmmParams ?? defaultCausalHMMParams();
  if (hmmObs.length >= 60 && (!hmmParams.trainedSessions || hmmObs.length - hmmParams.trainedSessions >= 20)) {
    hmmParams = fitCausalHMM(hmmObs, { restarts: 10, seed: 42 });
    state1d.hmmParams = hmmParams;
  }
  const hmmResult = hmmForwardFilter(hmmObs, hmmParams);

  // 3. Load active option chain snapshot & surface features
  const optRows = await db.prepare(
    `SELECT symbol,expiration_date,dte,contract_type,strike,bid,ask,iv,delta,gamma,open_interest,volume,underlying_price,quote_status,source,valid_from,fetched_at
     FROM quant_option_chains
     WHERE symbol=? AND system_valid_to IS NULL AND system_valid_from <= ?
     ORDER BY expiration_date ASC, strike ASC`,
  ).bind(symbol, nowIso).all<any>();

  const chain: OptionQuote[] = (optRows.results ?? []).map(r => ({
    symbol: r.symbol,
    expirationDate: r.expiration_date,
    dte: Number(r.dte),
    contractType: r.contract_type,
    strike: Number(r.strike),
    bid: r.bid === null ? null : Number(r.bid),
    ask: r.ask === null ? null : Number(r.ask),
    iv: r.iv === null ? null : Number(r.iv),
    delta: r.delta === null ? null : Number(r.delta),
    gamma: r.gamma === null ? null : Number(r.gamma),
    openInterest: r.open_interest === null ? null : Number(r.open_interest),
    volume: r.volume === null ? null : Number(r.volume),
    underlyingPrice: Number(r.underlying_price),
    observedAtMs: Date.parse(r.valid_from),
    fetchedAtMs: Date.parse(r.fetched_at),
    source: r.source,
  }));

  const surface = extractSurfaceFeatures(chain, spot, har.annualizedVol1dPct, now);
  const crossedCount = (optRows.results ?? []).filter(r => r.quote_status === 'crossed').length;
  const zeroBidFraction = optRows.results?.length
    ? (optRows.results.filter(r => r.quote_status === 'zero_bid').length / optRows.results.length)
    : null;

  // 4. Load PIT canonical news events & Hawkes intensity
  const newsSinceIso = new Date(now - 14 * 86_400_000).toISOString();
  const newsRows = await db.prepare(
    `SELECT id,canonical_id,is_canonical,syndication_velocity,tickers_json,title,source,event_category,surprise_direction,materiality,impact_horizon,vol_direction,novelty,polarity_score,extractor_tier,valid_from,system_valid_from
     FROM quant_news_events
     WHERE is_canonical=1 AND valid_from >= ? AND system_valid_from <= ?
     ORDER BY valid_from DESC LIMIT 500`,
  ).bind(newsSinceIso, nowIso).all<any>();

  const canonicalNews: CanonicalNewsEvent[] = (newsRows.results ?? []).map(r => {
    let tickers: string[] = [];
    try { tickers = JSON.parse(r.tickers_json ?? '[]'); } catch { tickers = []; }
    return {
      id: r.id,
      canonicalId: r.canonical_id,
      isCanonical: true,
      minhash: [],
      syndicationVelocity: Number(r.syndication_velocity ?? 1),
      tickers,
      title: r.title,
      source: r.source,
      semantics: {
        event_category: r.event_category,
        surprise_direction: Number(r.surprise_direction),
        materiality: Number(r.materiality),
        impact_horizon: r.impact_horizon,
        vol_direction: Number(r.vol_direction),
        novelty: Number(r.novelty),
      },
      polarityScore: Number(r.polarity_score),
      extractorTier: r.extractor_tier,
      validFromMs: Date.parse(r.valid_from),
      systemValidFromMs: Date.parse(r.system_valid_from),
    };
  });
  const hawkes = computeHawkesIntensity(canonicalNews, symbol, now);
  const newsAgeMs = hawkes.latestEventAt ? Math.max(0, now - Date.parse(hawkes.latestEventAt)) : null;

  // 5. Load catalyst calendar + Data-Quality Pre-Gate + Circuit Breakers
  const catalyst = await loadCatalystFeatures(db, now);
  const dq = runDataQualityPreGate({
    requiredFeatures: {
      spot: spot ?? NaN,
      har_pred_vol_1d: har.predVol1d ?? NaN,
    },
    latestBarAgeMs,
    marketOpen,
    optionChainZeroBidFraction: zeroBidFraction,
    optionChainCrossedCount: crossedCount,
    newsAgeMs,
  });

  const riskSummary = await loadPaperRiskSummary(db, now);
  const spreadHistoryRows = await db.prepare(
    "SELECT spread_pct FROM quant_paper_trades WHERE symbol=? AND spread_pct IS NOT NULL AND spread_pct > 0 ORDER BY entry_at DESC LIMIT 20",
  ).bind(symbol).all<{ spread_pct: number }>();
  const spreadHist = (spreadHistoryRows.results ?? []).map(r => Number(r.spread_pct)).sort((a, b) => a - b);
  const median20dSpread = spreadHist.length >= 5 ? spreadHist[Math.floor(spreadHist.length / 2)] : null;

  const cb = evaluateCircuitBreakers({
    dailyPnlPct: riskSummary.dailyPnlPct,
    rolling10dDrawdownPct: riskSummary.rolling10dDrawdownPct,
    consecutive1dConformalMisses: state1d.agaci?.consecutiveMisses ?? 0,
    ingestionLatencyMs: marketOpen ? (options.ingestionLatencyMs ?? null) : null,
    liveAtmSpreadPct: marketOpen ? surface.atmSpreadPct : null,
    median20dAtmSpreadPct: median20dSpread,
    dataQualityBlocked: dq.blockExecution,
  });

  const alerts: Array<{ kind: string; severity: string; message: string }> = [];
  if (!readOnly && !dq.passed) {
    await db.prepare(
      `INSERT INTO quant_drift_events (id,symbol,horizon,kind,severity,metrics_json,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    ).bind(makeId('dq', [symbol, today, dq.blockExecution ? 'critical' : 'warn']), symbol, '1d', 'data_quality', dq.blockExecution ? 'critical' : 'warn', JSON.stringify(dq), nowIso).run();
  }
  if (!readOnly && cb.halted) {
    // Deduplicate once per (symbol, day) so transient latency fluctuations never create duplicate rows/alerts
    const cbId = makeId('cb', [symbol, today]);
    const ins = await db.prepare(
      `INSERT INTO quant_drift_events (id,symbol,horizon,kind,severity,metrics_json,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    ).bind(cbId, symbol, '1d', 'circuit_breaker', 'critical', JSON.stringify(cb), nowIso).run();
    if (ins.meta.changes > 0) alerts.push({ kind: 'circuit_breaker', severity: 'critical', message: `${symbol} circuit breaker halted execution: ${cb.reasons.join('; ')}` });
  }

  // 6. Produce Multi-Horizon Forecasts (1d, 1w, 1m)
  // Anchor target session to the latest observed bar's NY session when closed/pre-open so
  // Tuesday 07:00 ET (baseline = Monday close) forecasts Tuesday close (+1d), not Wednesday (+2d).
  const baseSessionDate = latestBar && barFreshness === 'closed'
    ? nyDate(latestBar.validToMs)
    : today;

  const horizonsOut: Record<QuantHorizon, {
    forecast: HorizonForecastOutput;
    conformal: ConformalInterval | null;
    targetSession: string;
    expertWeights: Record<ExpertName, number>;
    storedId: string | null;
  }> = {} as any;

  for (const horizon of QUANT_HORIZONS) {
    const state = horizon === '1d' ? state1d : await loadState(db, symbol, horizon);
    const target = addTradingSessions(baseSessionDate, HORIZON_TRADING_DAYS[horizon]);

    // Load active champion & shadow models for this (symbol, horizon) — newest first
    const modelRows = await db.prepare(
      "SELECT id, family, status, artifact_json FROM quant_models WHERE symbol=? AND horizon=? AND status IN ('champion','shadow') ORDER BY created_at DESC LIMIT 10",
    ).bind(symbol, horizon).all<any>();

    const artifacts: Partial<Record<'gbdt_catboost_mq' | 'gbdt_lgbm_q' | 'linear_quantile', TreeModelArtifact>> = {};
    let championModelId: string | null = null;
    const shadows: Array<{ id: string; family: string; artifact: TreeModelArtifact }> = [];
    for (const m of modelRows.results ?? []) {
      try {
        const parsed = JSON.parse(m.artifact_json) as TreeModelArtifact;
        if (m.status === 'champion') {
          if (!championModelId) championModelId = m.id;
          if (
            (m.family === 'gbdt_catboost_mq' || m.family === 'gbdt_lgbm_q' || m.family === 'linear_quantile')
            && !artifacts[m.family as 'gbdt_catboost_mq' | 'gbdt_lgbm_q' | 'linear_quantile']
          ) {
            artifacts[m.family as 'gbdt_catboost_mq' | 'gbdt_lgbm_q' | 'linear_quantile'] = parsed;
          }
        } else if (m.status === 'shadow') {
          shadows.push({ id: m.id, family: m.family, artifact: parsed });
        }
      } catch { /* ignore malformed model */ }
    }

    const forecast = forecastMultiHorizon({
      symbol,
      horizon,
      decisionAt: nowIso,
      har,
      hmmProbs: hmmResult.latest,
      hmmRegime: hmmResult.latestRegime,
      hawkes,
      surface,
      catalyst,
      momentum5d,
      momentum21d,
      vixLevel,
      vixChg1d: vixInfo.chg1dLog,
      vixChg5d: vixInfo.chg5dLog,
      vixTermSlope,
      tnxChg5d: tnxInfo.chg5dDiff,
      hygRet5d: hygInfo.chg5dLog,
      tsfmPrior: options.tsfmPrior ?? null,
      artifacts,
    }, state.hedge.weights);

    let conformal: ConformalInterval | null = null;
    if (forecast.quantiles) {
      const volScale = Number.isFinite(forecast.features.vol_anchor) && forecast.features.vol_anchor > 1e-4
        ? forecast.features.vol_anchor
        : forecast.predictedVol;
      conformal = horizon === '1d'
        ? agACIPredictInterval(state.agaci ?? createAgACIState(0.10), forecast.quantiles, volScale)
        : cptcPredictInterval(state.cptc ?? createCPTCState(horizon, 0.10), forecast.quantiles, hmmResult.latest, state.stepIndex);
    }

    const effectiveStatus = cb.halted
      ? 'circuit_broken'
      : barFreshness === 'stale' || barFreshness === 'future'
        ? 'stale'
        : forecast.dataStatus;

    const forecastId = `${symbol}_${horizon}_${target.date}`;
    const targetStartAt = latestBar ? new Date(latestBar.validToMs).toISOString() : nowIso;
    const targetEndAt = new Date(target.close).toISOString();

    let storedId: string | null = null;
    // Freeze one immutable forecast per (symbol, horizon, target_session) when baseline is fresh & valid (never on readOnly GET)
    if (!readOnly && spot !== null && (barFreshness === 'ok' || barFreshness === 'closed')) {
      const ins = await db.prepare(
        `INSERT INTO quant_forecasts (id,symbol,horizon,target_session,decision_at,computed_at,target_start_at,target_end_at,baseline_price,baseline_at,baseline_source,data_status,components_status_json,champion_model_id,hmm_probs_json,har_rv_json,hawkes_json,raw_quantiles_json,quantiles_json,conformal_interval_json,expert_predictions_json,expert_weights_json,features_json,system_valid_from)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(symbol,horizon,target_session) DO NOTHING`,
      ).bind(
        forecastId, symbol, horizon, target.date, nowIso, nowIso, targetStartAt, targetEndAt,
        spot, new Date(latestBar!.validToMs).toISOString(), latestBar!.source ?? 'unknown',
        effectiveStatus, JSON.stringify(forecast.componentsStatus), championModelId,
        JSON.stringify({ probs: hmmResult.latest, regime: hmmResult.latestRegime, durations: hmmResult.meanStateDurations }),
        JSON.stringify({ status: har.status, predVol1d: har.predVol1d, predVol1w: har.predVol1w, predVol1m: har.predVol1m, annualizedVol1dPct: har.annualizedVol1dPct, rvDaily: har.rvDaily, continuousDaily: har.continuousDaily, jumpDaily: har.jumpDaily, jumpRatio: har.jumpRatio }),
        JSON.stringify(hawkes),
        forecast.rawBlendedQuantiles ? JSON.stringify(forecast.rawBlendedQuantiles) : null,
        forecast.quantiles ? JSON.stringify(forecast.quantiles) : null,
        conformal ? JSON.stringify(conformal) : null,
        JSON.stringify(forecast.expertPredictions),
        JSON.stringify(state.hedge.weights),
        JSON.stringify(forecast.features),
        nowIso,
      ).run();

      if (ins.meta.changes > 0) {
        storedId = forecastId;
        state.stepIndex += 1;
        await saveState(db, symbol, horizon, state, nowIso);
        // Score prospective shadow challengers on identical live features & family guard (never placing orders)
        if (forecast.quantiles !== null) {
          for (const sh of shadows) {
            const shQ = evaluateFamilyArtifact(sh.family, sh.artifact, forecast.features, forecast.predictedVol);
            if (shQ === null) continue;
            await db.prepare(
              `INSERT INTO quant_shadow_predictions (forecast_id,model_id,quantiles_json,predicted_at) VALUES (?,?,?,?)
               ON CONFLICT(forecast_id,model_id) DO NOTHING`,
            ).bind(forecastId, sh.id, JSON.stringify(shQ), nowIso).run();
          }
        }
      }
    }

    horizonsOut[horizon] = {
      forecast,
      conformal,
      targetSession: target.date,
      expertWeights: state.hedge.weights,
      storedId,
    };
  }

  // 7. 1DTE Options Selection & Paper Ledger Recording
  const veto = higherHorizonVeto(horizonsOut['1w'].forecast, horizonsOut['1m'].forecast);
  const window1dte = entryWindow1DTE(now);
  const target1dExp = horizonsOut['1d'].targetSession;
  const selection = select1DTEStructure({
    symbol,
    expirationDate: target1dExp,
    spot: spot ?? 0,
    chain,
    quantiles1d: horizonsOut['1d'].forecast.quantiles,
    conformalExpansion: horizonsOut['1d'].conformal?.conformalExpansion ?? 0,
    higherHorizonVeto: veto,
    skipExpertWeight: state1d.hedge.weights.SKIP,
    circuitBreakerReason: cb.halted ? cb.reasons.join('; ') : null,
    now,
    config: {
      accountEquityUsd: riskSummary.equityUsd,
      currentOpenRiskUsd: riskSummary.openRiskUsd,
    },
  });

  let paperTradeId: string | null = null;
  if (!readOnly && (window1dte?.active || options.forceDecision)) {
    const sel = selection.selected;
    const tradeId = `pt_${symbol}_${target1dExp}`;
    const status = selection.circuitBroken
      ? 'halted'
      : sel.structure === 'SKIP'
        ? (veto.blockShortPut || veto.blockShortCall ? 'vetoed' : 'skipped')
        : 'open';
    const ins = await db.prepare(
      `INSERT INTO quant_paper_trades (id,forecast_id,symbol,target_session,expiration_date,structure,settlement_style,status,reason,legs_json,expected_ev_on_risk,meta_prob_profit,kelly_fraction,contracts,max_risk_usd,entry_cost_usd,estimated_slippage_usd,fees_usd,spread_pct,entry_at,hard_exit_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    ).bind(
      tradeId, `${symbol}_1d_${target1dExp}`, symbol, target1dExp, target1dExp,
      sel.structure, sel.settlementStyle, status,
      sel.vetoReasons.join('; ') || `Selected ${sel.structure} (EV/risk ${(sel.expectedEvOnRisk * 100).toFixed(1)}%)`,
      JSON.stringify(sel.legs), sel.expectedEvOnRisk, sel.metaProbProfit, sel.quarterKellyFraction,
      sel.contracts, sel.maxRiskTotalUsd, Math.round(sel.executableEntryPerShare * sel.contracts * 100 * 100) / 100,
      Math.round(sel.estimatedSlippagePerContractUsd * sel.contracts * 100) / 100,
      Math.round(sel.feesPerContractUsd * sel.contracts * 100) / 100,
      sel.avgSpreadPct || null, nowIso, selection.hardExitAt,
    ).run();
    if (ins.meta.changes > 0) paperTradeId = tradeId;
  }

  return {
    symbol,
    as_of: nowIso,
    spot,
    bar_freshness: barFreshness,
    bar_observed_at: latestBar ? new Date(latestBar.validToMs).toISOString() : null,
    vix: {
      level: vixLevel,
      observed_at: vixInfo.observedAt,
      freshness: vixFreshness,
    },
    cross_asset: crossAsset,
    data_quality: dq,
    circuit_breakers: cb,
    hmm: { probs: hmmResult.latest, regime: hmmResult.latestRegime, mean_state_durations: hmmResult.meanStateDurations },
    har_rv_j: {
      status: har.status,
      sessions_used: har.sessionsUsed,
      annualized_vol_1d_pct: har.annualizedVol1dPct,
      jump_ratio: har.jumpRatio,
    },
    hawkes,
    surface,
    catalyst,
    horizons: {
      '1d': { target_session: horizonsOut['1d'].targetSession, status: horizonsOut['1d'].forecast.dataStatus, quantiles: horizonsOut['1d'].forecast.quantiles, conformal: horizonsOut['1d'].conformal, expert_weights: horizonsOut['1d'].expertWeights },
      '1w': { target_session: horizonsOut['1w'].targetSession, status: horizonsOut['1w'].forecast.dataStatus, quantiles: horizonsOut['1w'].forecast.quantiles, conformal: horizonsOut['1w'].conformal, expert_weights: horizonsOut['1w'].expertWeights },
      '1m': { target_session: horizonsOut['1m'].targetSession, status: horizonsOut['1m'].forecast.dataStatus, quantiles: horizonsOut['1m'].forecast.quantiles, conformal: horizonsOut['1m'].conformal, expert_weights: horizonsOut['1m'].expertWeights },
    },
    options_1dte: {
      entry_window_active: Boolean(window1dte?.active),
      higher_horizon_veto: veto,
      selected: selection.selected,
      candidate_count: selection.candidates.length,
      paper_trade_id: paperTradeId,
    },
    alerts,
  };
}

// ---------------------------------------------------------------------------
// Delayed Outcome Settlement + Layer 1–4 Self-Correction Updates
// ---------------------------------------------------------------------------

export async function settleQuantOutcomes(db: DB, now = Date.now()) {
  const nowIso = new Date(now).toISOString();
  const settledForecasts: Array<{ id: string; symbol: string; horizon: string; logReturn: number; inInterval90: boolean; pinball: number }> = [];
  const alerts: Array<{ kind: string; severity: string; message: string; symbol: string; horizon: string }> = [];

  // 1. Find mature unsettled forecasts (target_end_at <= now)
  const due = await db.prepare(
    `SELECT f.* FROM quant_forecasts f
     LEFT JOIN quant_outcomes o ON o.forecast_id = f.id
     WHERE o.forecast_id IS NULL AND f.target_end_at <= ? AND f.baseline_price IS NOT NULL AND f.quantiles_json IS NOT NULL
     ORDER BY f.target_end_at ASC LIMIT 50`,
  ).bind(nowIso).all<any>();

  for (const row of due.results ?? []) {
    const horizon = row.horizon as QuantHorizon;
    const symbol = row.symbol as string;
    const targetEndMs = Date.parse(row.target_end_at);

    // Find the closing completed 5-minute bar at or just before target_end_at (within 20 minutes)
    const windowStartIso = new Date(targetEndMs - 20 * 60_000).toISOString();
    const windowEndIso = new Date(targetEndMs + 5 * 60_000).toISOString();
    const endBar = await db.prepare(
      `SELECT close, valid_to, source, fetched_at FROM quant_bars_5m
       WHERE symbol=? AND valid_to >= ? AND valid_to <= ? AND system_valid_from <= ? AND system_valid_to IS NULL
       ORDER BY valid_to DESC LIMIT 1`,
    ).bind(symbol, windowStartIso, windowEndIso, nowIso).first<any>();

    if (!endBar || !(Number(endBar.close) > 0)) continue;

    const baselinePrice = Number(row.baseline_price);
    const endpointPrice = Number(endBar.close);
    const logReturn = Math.log(endpointPrice / baselinePrice);
    const returnPct = ((endpointPrice - baselinePrice) / baselinePrice) * 100;

    const quantiles = JSON.parse(row.quantiles_json) as QuantileVector;
    const conformal = row.conformal_interval_json ? JSON.parse(row.conformal_interval_json) as ConformalInterval : null;
    const lower = conformal?.lower ?? quantiles[0];
    const upper = conformal?.upper ?? quantiles[8];
    const inInterval90 = logReturn >= lower && logReturn <= upper;
    const pLoss = pinballLoss(logReturn, quantiles);
    const wScore = winklerScore(logReturn, lower, upper, 0.10);

    // Score every expert on the settled outcome
    const expertPreds = JSON.parse(row.expert_predictions_json) as Partial<Record<ExpertName, QuantileVector>>;
    const expertLosses: Partial<Record<ExpertName, number>> = {};
    for (const [name, qVec] of Object.entries(expertPreds) as Array<[ExpertName, QuantileVector]>) {
      if (qVec) expertLosses[name] = Math.round(pinballLoss(logReturn, qVec) * 1_000_000) / 1_000_000;
    }
    // Zero-edge SKIP benchmark loss: symmetric zero-mean Student-t around HAR-RV vol
    const skipBenchmarkLoss = expertLosses.har_rv_j_linear ?? pLoss;

    await db.prepare(
      `INSERT INTO quant_outcomes (forecast_id,symbol,horizon,target_session,baseline_price,baseline_at,endpoint_price,endpoint_at,log_return,return_pct,realized_rv,in_interval_90,pinball_loss,winkler_score,expert_losses_json,source,source_retrieved_at,ingested_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?) ON CONFLICT(forecast_id) DO NOTHING`,
    ).bind(
      row.id, symbol, horizon, row.target_session, baselinePrice, row.baseline_at,
      endpointPrice, endBar.valid_to, Math.round(logReturn * 1_000_000) / 1_000_000,
      Math.round(returnPct * 10000) / 10000, inInterval90 ? 1 : 0,
      Math.round(pLoss * 1_000_000) / 1_000_000, Math.round(wScore * 1_000_000) / 1_000_000,
      JSON.stringify(expertLosses), endBar.source ?? 'bars_5m', endBar.fetched_at ?? nowIso, nowIso,
    ).run();

    // Update Layer 1 (AgACI or CPTC+tau-DACI), Layer 2 (Normal-Hedge), Layer 3 (ADWIN + throttled attribution)
    const state = await loadState(db, symbol, horizon);
    const hmmInfo = JSON.parse(row.hmm_probs_json) as { probs: [number, number, number] };
    const storedFeatures = row.features_json ? (JSON.parse(row.features_json) as Record<string, number>) : {};
    const settledVolScale = Number.isFinite(storedFeatures.vol_anchor) && storedFeatures.vol_anchor > 1e-4
      ? storedFeatures.vol_anchor
      : (Number.isFinite(storedFeatures.har_pred_vol) && storedFeatures.har_pred_vol > 1e-4 ? storedFeatures.har_pred_vol : undefined);
    if (horizon === '1d') {
      state.agaci = agACIUpdate(state.agaci ?? createAgACIState(0.10), quantiles, logReturn, settledVolScale);
    } else {
      state.cptc = cptcUpdate(state.cptc ?? createCPTCState(horizon, 0.10), quantiles, hmmInfo.probs, state.stepIndex, logReturn);
    }
    state.hedge = normalHedgeUpdate(state.hedge, expertLosses, skipBenchmarkLoss);

    const adwinRes = adwinUpdate(state.adwin, pLoss, nowIso, 14);
    state.adwin = adwinRes.state;
    await saveState(db, symbol, horizon, state, nowIso);

    if (adwinRes.driftDetected) {
      // Check if data-quality pre-gate had recent critical failures (block retraining on broken feed!)
      const recentDqFail = await db.prepare(
        "SELECT 1 FROM quant_drift_events WHERE symbol=? AND kind='data_quality' AND severity='critical' AND created_at >= ? LIMIT 1",
      ).bind(symbol, new Date(now - 24 * 3600_000).toISOString()).first();

      // Compute residual feature attribution over recent 30 settled forecasts using true forecast residual |y - q50|
      const recentRows = await db.prepare(
        `SELECT f.features_json, f.quantiles_json, o.log_return FROM quant_forecasts f
         JOIN quant_outcomes o ON o.forecast_id = f.id
         WHERE f.symbol=? AND f.horizon=? ORDER BY o.ingested_at DESC LIMIT 30`,
      ).bind(symbol, horizon).all<any>();
      const attribution = attributeResidualDrivers(
        (recentRows.results ?? []).map(r => {
          const q = r.quantiles_json ? (JSON.parse(r.quantiles_json) as QuantileVector) : null;
          const q50 = q && Number.isFinite(q[4]) ? q[4] : 0;
          return { features: JSON.parse(r.features_json), residualAbs: Math.abs(Number(r.log_return) - q50) };
        }),
      );

      const snapshotId = `snap_${symbol}_${horizon}_${nyDate(now)}`;
      const kind = adwinRes.retrainEligible && !recentDqFail ? 'retrain_alert' : 'concept_drift';
      await db.prepare(
        `INSERT INTO quant_drift_events (id,symbol,horizon,kind,severity,metrics_json,attribution_json,r2_snapshot_id,created_at)
         VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      ).bind(
        makeId('drift', [symbol, horizon, row.id]), symbol, horizon, kind,
        kind === 'retrain_alert' ? 'warn' : 'info',
        JSON.stringify({ oldMean: adwinRes.oldMean, newMean: adwinRes.newMean, retrainEligible: adwinRes.retrainEligible, blockedByDataQuality: Boolean(recentDqFail) }),
        JSON.stringify(attribution), snapshotId, nowIso,
      ).run();

      if (kind === 'retrain_alert') {
        alerts.push({
          kind: 'retrain_alert',
          severity: 'warn',
          symbol,
          horizon,
          message: `${symbol} ${horizon} ADWIN concept drift confirmed (Pinball ${adwinRes.oldMean} -> ${adwinRes.newMean}). Launch Colab Pro+ notebook with snapshot ${snapshotId}.`,
        });
      }
    }

    // Update Layer 4: Anytime-valid sequential e-values for prospective Shadow Challengers
    const shadowPreds = await db.prepare(
      `SELECT sp.model_id, sp.quantiles_json, m.e_value, m.e_count, m.status, m.family, m.validation_json
       FROM quant_shadow_predictions sp
       JOIN quant_models m ON m.id = sp.model_id
       WHERE sp.forecast_id=? AND sp.settled_at IS NULL AND m.status='shadow'`,
    ).bind(row.id).all<any>();

    for (const sp of shadowPreds.results ?? []) {
      const shQ = JSON.parse(sp.quantiles_json) as QuantileVector;
      const shLoss = pinballLoss(logReturn, shQ);
      // Compare each shadow challenger against its own family's active expert loss (falling back to ensemble loss)
      const champExpertKey: ExpertName | null = sp.family === 'linear_quantile'
        ? 'har_rv_j_linear'
        : sp.family === 'gbdt_catboost_mq' || sp.family === 'gbdt_lgbm_q'
          ? (sp.family as ExpertName)
          : null;
      const championBaselineLoss = (champExpertKey && expertLosses[champExpertKey] !== undefined)
        ? expertLosses[champExpertKey]!
        : pLoss;
      // Reconstruct or load e-value running state from validation_json
      let valObj: any = {};
      try { valObj = JSON.parse(sp.validation_json ?? '{}'); } catch { valObj = {}; }
      const eState: SequentialEValueState = valObj.e_state ?? {
        ...createEValueState(),
        wealth: Number(sp.e_value ?? 1),
        count: Number(sp.e_count ?? 0),
      };
      const updated = updateSequentialEValue(eState, championBaselineLoss, shLoss);
      valObj.e_state = updated.state;

      await db.prepare(
        'UPDATE quant_shadow_predictions SET pinball_loss=?, e_factor=?, settled_at=? WHERE forecast_id=? AND model_id=?',
      ).bind(Math.round(shLoss * 1_000_000) / 1_000_000, updated.eFactor, nowIso, row.id, sp.model_id).run();

      // For multi-step horizons (h > 1), verify no earlier in-flight overlapping shadow predictions remain unsettled
      const pendingEarlier = await db.prepare(
        `SELECT count(*) AS n FROM quant_shadow_predictions sp2
         JOIN quant_forecasts f2 ON f2.id = sp2.forecast_id
         WHERE sp2.model_id=? AND sp2.settled_at IS NULL AND f2.decision_at < ?`,
      ).bind(sp.model_id, row.decision_at).first<{ n: number }>();

      const canDecide = Number(pendingEarlier?.n ?? 0) === 0;
      if (canDecide && updated.state.status === 'promote') {
        const hasValidPbo =
          typeof valObj.pbo === 'number'
          && Number.isFinite(valObj.pbo)
          && valObj.pbo >= 0
          && valObj.pbo <= 0.35;
        const autoPromoteBlocked =
          valObj.shadow_only === true
          || valObj.auto_promote === false
          || valObj.pbo_missing === true
          || !hasValidPbo;
        if (autoPromoteBlocked) {
          const wasAlreadyReady = valObj.ready_for_manual_promote === true;
          const blockReason = valObj.shadow_only === true
            ? 'shadow_only'
            : valObj.auto_promote === false
              ? 'auto_promote_disabled'
              : valObj.pbo_missing === true
                ? 'pbo_missing'
                : 'pbo_missing_or_invalid';
          valObj.ready_for_manual_promote = true;
          await db.prepare('UPDATE quant_models SET e_value=?, e_count=?, validation_json=? WHERE id=?')
            .bind(updated.state.wealth, updated.state.count, JSON.stringify(valObj), sp.model_id).run();
          if (!wasAlreadyReady) {
            await db.prepare(
              `INSERT INTO quant_drift_events (id,symbol,horizon,kind,severity,metrics_json,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
            ).bind(
              makeId('promo_ready', [sp.model_id]),
              symbol,
              horizon,
              'model_promotion',
              'info',
              JSON.stringify({
                model_id: sp.model_id,
                e_value: updated.state.wealth,
                count: updated.state.count,
                promoted: false,
                ready_for_manual_promote: true,
                auto_promote_blocked_reason: blockReason,
              }),
              nowIso,
            ).run();
            alerts.push({
              kind: 'model_promotion_ready',
              severity: 'info',
              symbol,
              horizon,
              message: `Shadow challenger ${sp.model_id} reached promotion threshold for ${symbol} ${horizon} (E_T=${updated.state.wealth} >= 20 over ${updated.state.count} settled sessions), but auto-promote is blocked (${blockReason}). Promote manually after review.`,
            });
          }
        } else {
          await db.prepare("UPDATE quant_models SET status='retired', retired_at=? WHERE symbol=? AND horizon=? AND family=? AND status='champion'")
            .bind(nowIso, symbol, horizon, sp.family).run();
          await db.prepare("UPDATE quant_models SET status='champion', e_value=?, e_count=?, validation_json=?, promoted_at=? WHERE id=?")
            .bind(updated.state.wealth, updated.state.count, JSON.stringify(valObj), nowIso, sp.model_id).run();
          await db.prepare(
            `INSERT INTO quant_drift_events (id,symbol,horizon,kind,severity,metrics_json,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
          ).bind(makeId('promo', [sp.model_id, nowIso]), symbol, horizon, 'model_promotion', 'info', JSON.stringify({ model_id: sp.model_id, e_value: updated.state.wealth, count: updated.state.count }), nowIso).run();
          alerts.push({
            kind: 'model_promotion',
            severity: 'info',
            symbol,
            horizon,
            message: `Shadow challenger ${sp.model_id} promoted to Champion for ${symbol} ${horizon} (E_T=${updated.state.wealth} >= 20 over ${updated.state.count} settled sessions).`,
          });
        }
      } else if (canDecide && updated.state.status === 'reject') {
        await db.prepare("UPDATE quant_models SET status='rejected', e_value=?, e_count=?, validation_json=?, retired_at=? WHERE id=?")
          .bind(updated.state.wealth, updated.state.count, JSON.stringify(valObj), nowIso, sp.model_id).run();
      } else {
        await db.prepare('UPDATE quant_models SET e_value=?, e_count=?, validation_json=? WHERE id=?')
          .bind(updated.state.wealth, updated.state.count, JSON.stringify(valObj), sp.model_id).run();
      }
    }

    settledForecasts.push({
      id: row.id,
      symbol,
      horizon,
      logReturn: Math.round(logReturn * 1_000_000) / 1_000_000,
      inInterval90,
      pinball: Math.round(pLoss * 1_000_000) / 1_000_000,
    });
  }

  // 2. Settle mature / hard-exit 1DTE Paper Trades
  const openTrades = await db.prepare("SELECT * FROM quant_paper_trades WHERE status='open' ORDER BY entry_at ASC").all<any>();
  const settledTrades: Array<{ id: string; symbol: string; structure: string; realizedPnlUsd: number }> = [];
  for (const tr of openTrades.results ?? []) {
    const deadlineMs = tr.hard_exit_at
      ? Date.parse(tr.hard_exit_at)
      : exitDeadlineFor(tr.expiration_date, tr.settlement_style);
    if (!deadlineMs || now < deadlineMs) continue;

    const exitBar = await db.prepare(
      `SELECT close, valid_to FROM quant_bars_5m
       WHERE symbol=? AND valid_to >= ? AND valid_to <= ? AND system_valid_from <= ? AND system_valid_to IS NULL
       ORDER BY valid_to DESC LIMIT 1`,
    ).bind(tr.symbol, new Date(deadlineMs - 20 * 60_000).toISOString(), new Date(deadlineMs + 10 * 60_000).toISOString(), nowIso).first<any>();

    if (!exitBar || !(Number(exitBar.close) > 0)) continue;
    const legs = JSON.parse(tr.legs_json) as OptionLeg[];
    const entryPerShare = Number(tr.entry_cost_usd) / Math.max(1, Number(tr.contracts) * 100);
    const feesPerContract = Number(tr.fees_usd) / Math.max(1, Number(tr.contracts));
    const pnl = settlePaperTradePnl({
      legs,
      executableEntryPerShare: entryPerShare,
      contracts: Number(tr.contracts),
      feesPerContractUsd: feesPerContract,
      terminalSpot: Number(exitBar.close),
    });
    const ror = tr.max_risk_usd > 0 ? Math.round((pnl.realizedPnlUsd / Number(tr.max_risk_usd)) * 10000) / 10000 : 0;
    const riskSummary = await loadPaperRiskSummary(db, now);
    const equityAfter = Math.round((riskSummary.equityUsd + pnl.realizedPnlUsd) * 100) / 100;
    const finalStatus = tr.settlement_style === 'cash' ? 'expired' : 'closed';

    await db.prepare(
      `UPDATE quant_paper_trades SET status=?, exit_at=?, exit_price_underlying=?, realized_pnl_usd=?, realized_return_on_risk=?, equity_after_usd=? WHERE id=?`,
    ).bind(finalStatus, exitBar.valid_to, Number(exitBar.close), pnl.realizedPnlUsd, ror, equityAfter, tr.id).run();
    settledTrades.push({ id: tr.id, symbol: tr.symbol, structure: tr.structure, realizedPnlUsd: pnl.realizedPnlUsd });
  }

  return { settled_forecasts: settledForecasts, settled_trades: settledTrades, alerts };
}

// ---------------------------------------------------------------------------
// Colab Model Registration (Enforces CPCV(10,2), DSR >= 0.95, Calibration Gate)
// ---------------------------------------------------------------------------

export interface RegisterModelInput {
  id?: string;
  symbol: string;
  horizon: QuantHorizon;
  family: 'gbdt_catboost_mq' | 'gbdt_lgbm_q' | 'linear_quantile';
  version: string;
  artifact: TreeModelArtifact;
  r2_uri?: string;
  validation: {
    cpcv_splits: number;
    cpcv_paths: number;
    dsr: number;
    pbo?: number;
    oos_pinball_loss: number;
    benchmark_pinball_loss: number;
    conformal_coverage_error_pct: number;
    spread_stress_1_5x_positive: boolean;
    trials_logged: number;
    shadow_only?: boolean;
    auto_promote?: boolean;
  };
}

export async function registerQuantModel(db: DB, input: RegisterModelInput, now = Date.now()) {
  const symbol = normalizeQuantSymbol(input.symbol);
  if (!QUANT_HORIZONS.includes(input.horizon)) throw new QuantError('Invalid horizon');
  const v = input.validation;
  const failures: string[] = [];
  const pboMissing = v?.pbo === undefined;
  if (!(v?.cpcv_splits >= 45 && v?.cpcv_paths >= 9)) failures.push('Must pass CPCV(10, 2) with >= 45 splits and 9 paths');
  if (!(v?.dsr >= 0.95)) failures.push(`Deflated Sharpe Ratio ${v?.dsr} < 0.95 gate`);
  if (!pboMissing) {
    if (typeof v.pbo !== 'number' || !Number.isFinite(v.pbo) || v.pbo < 0 || v.pbo > 1) {
      failures.push(`Probability of Backtest Overfitting ${String(v.pbo)} is invalid (expected finite number in [0, 1])`);
    } else if (v.pbo > 0.35) {
      failures.push(`Probability of Backtest Overfitting ${v.pbo} > 0.35`);
    }
  }
  if (!(v?.oos_pinball_loss < v?.benchmark_pinball_loss)) failures.push('OOS Pinball Loss did not beat HAR-RV-J + Gaussian benchmark');
  if (Math.abs(v?.conformal_coverage_error_pct ?? 99) > 2.0) failures.push('Conformal coverage error exceeds +/-2.0%');
  if (!v?.spread_stress_1_5x_positive) failures.push('Failed 1.5x NBBO spread stress test');

  const nowIso = new Date(now).toISOString();
  const id = input.id ?? makeId('mdl', [symbol, input.horizon, input.family, input.version, nowIso]);
  const status = failures.length === 0 ? 'shadow' : 'rejected';

  await db.prepare(
    `INSERT INTO quant_models (id,symbol,horizon,family,version,status,artifact_json,validation_json,r2_uri,e_value,e_count,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,1.0,0,?)`,
  ).bind(
    id, symbol, input.horizon, input.family, input.version, status,
    JSON.stringify(input.artifact),
    JSON.stringify({ ...v, pbo_missing: pboMissing, ready_for_manual_promote: false, gate_failures: failures, e_state: createEValueState() }),
    input.r2_uri ?? null, nowIso,
  ).run();

  return { id, symbol, horizon: input.horizon, family: input.family, status, gate_failures: failures, pbo_missing: pboMissing };
}

// ---------------------------------------------------------------------------
// Read & Snapshot Inspection APIs
// ---------------------------------------------------------------------------

export async function getQuantStatus(db: DB, symbol = 'SPY', now = Date.now()) {
  const sym = normalizeQuantSymbol(symbol);
  const [risk, states, models, recentDrift, latestForecasts, recentOutcomes, barCount, optCount, newsCount] = await Promise.all([
    loadPaperRiskSummary(db, now),
    db.prepare('SELECT horizon, state_json, updated_at FROM quant_state WHERE symbol=?').bind(sym).all<any>(),
    db.prepare('SELECT id, horizon, family, version, status, e_value, e_count, created_at, promoted_at FROM quant_models WHERE symbol=? ORDER BY created_at DESC LIMIT 20').bind(sym).all<any>(),
    db.prepare('SELECT id, horizon, kind, severity, metrics_json, attribution_json, r2_snapshot_id, created_at FROM quant_drift_events WHERE symbol=? ORDER BY created_at DESC LIMIT 15').bind(sym).all<any>(),
    db.prepare('SELECT id, horizon, target_session, decision_at, data_status, baseline_price, quantiles_json, conformal_interval_json, hmm_probs_json, har_rv_json FROM quant_forecasts WHERE symbol=? ORDER BY decision_at DESC LIMIT 6').bind(sym).all<any>(),
    db.prepare(
      `SELECT o.forecast_id, o.horizon, o.target_session, o.baseline_price, o.baseline_at, o.endpoint_price, o.endpoint_at,
              o.return_pct, o.in_interval_90, o.pinball_loss, o.winkler_score, o.ingested_at,
              f.quantiles_json, f.conformal_interval_json
       FROM quant_outcomes o JOIN quant_forecasts f ON f.id = o.forecast_id
       WHERE o.symbol=? ORDER BY o.ingested_at DESC LIMIT 15`,
    ).bind(sym).all<any>(),
    db.prepare('SELECT count(*) AS n, MAX(valid_to) AS latest FROM quant_bars_5m WHERE symbol=? AND system_valid_to IS NULL').bind(sym).first<{ n: number; latest: string | null }>(),
    db.prepare('SELECT count(*) AS n, MAX(valid_from) AS latest FROM quant_option_chains WHERE symbol=? AND system_valid_to IS NULL').bind(sym).first<{ n: number; latest: string | null }>(),
    db.prepare('SELECT count(*) AS n, MAX(system_valid_from) AS latest FROM quant_news_events WHERE is_canonical=1').first<{ n: number; latest: string | null }>(),
  ]);

  // Compute covariate drift (PSI, Wasserstein, JS) on top features if >= 40 forecasts exist
  const featRows = await db.prepare(
    "SELECT features_json FROM quant_forecasts WHERE symbol=? AND horizon='1d' ORDER BY decision_at DESC LIMIT 120",
  ).bind(sym).all<{ features_json: string }>();
  const covariateDrift: Record<string, { psi: number | null; wasserstein: number | null; js: number | null }> = {};
  if ((featRows.results?.length ?? 0) >= 35) {
    const parsed = featRows.results!.map(r => JSON.parse(r.features_json) as Record<string, number>).reverse();
    const recent = parsed.slice(-15);
    const ref = parsed.slice(0, -15);
    for (const key of ['har_pred_vol', 'har_jump_ratio', 'hawkes_dir', 'opt_atm_iv_1d', 'opt_skew_25d']) {
      const refVals = ref.map(r => r[key]).filter(Number.isFinite);
      const curVals = recent.map(r => r[key]).filter(Number.isFinite);
      covariateDrift[key] = {
        psi: computePSI(refVals, curVals),
        wasserstein: computeWasserstein1D(refVals, curVals),
        js: computeJSDivergence(refVals, curVals),
      };
    }
  }

  const parsedStates = Object.fromEntries((states.results ?? []).map(r => {
    const s = JSON.parse(r.state_json) as QuantRuntimeState;
    return [r.horizon, {
      updated_at: r.updated_at,
      step_index: s.stepIndex,
      expert_weights: s.hedge.weights,
      skip_throttled: s.hedge.weights.SKIP > 0.50,
      conformal_coverage: s.agaci
        ? { method: 'AgACI', updates: s.agaci.totalUpdates, empirical_hit_rate: s.agaci.totalUpdates ? Math.round((s.agaci.hits / s.agaci.totalUpdates) * 1000) / 1000 : null, consecutive_misses: s.agaci.consecutiveMisses }
        : s.cptc
          ? { method: 'CPTC_tauDACI', updates: s.cptc.totalUpdates, empirical_hit_rate: s.cptc.totalUpdates ? Math.round((s.cptc.hits / s.cptc.totalUpdates) * 1000) / 1000 : null }
          : null,
      adwin_drifts: s.adwin.driftCount,
      last_drift_at: s.adwin.lastDriftAt,
      last_retrain_alert_at: s.adwin.lastRetrainAlertAt,
    }];
  }));

  return {
    symbol: sym,
    as_of: new Date(now).toISOString(),
    universe: [...DEFAULT_UNIVERSE],
    storage: {
      bars_5m: barCount,
      option_chains: optCount,
      canonical_news: newsCount,
    },
    paper_account: risk,
    self_correction: parsedStates,
    covariate_drift: covariateDrift,
    models: models.results ?? [],
    recent_forecasts: (latestForecasts.results ?? []).map(r => ({
      id: r.id,
      horizon: r.horizon,
      target_session: r.target_session,
      decision_at: r.decision_at,
      data_status: r.data_status,
      baseline_price: r.baseline_price,
      quantiles: r.quantiles_json ? JSON.parse(r.quantiles_json) : null,
      conformal: r.conformal_interval_json ? JSON.parse(r.conformal_interval_json) : null,
      hmm: JSON.parse(r.hmm_probs_json),
      har_rv_j: JSON.parse(r.har_rv_json),
    })),
    recent_outcomes: (recentOutcomes.results ?? []).map(r => ({
      forecast_id: r.forecast_id,
      horizon: r.horizon,
      target_session: r.target_session,
      baseline_price: r.baseline_price,
      baseline_at: r.baseline_at,
      endpoint_price: r.endpoint_price,
      endpoint_at: r.endpoint_at,
      return_pct: r.return_pct,
      in_interval_90: Boolean(r.in_interval_90),
      pinball_loss: r.pinball_loss,
      winkler_score: r.winkler_score,
      ingested_at: r.ingested_at,
      quantiles: r.quantiles_json ? JSON.parse(r.quantiles_json) : null,
      conformal: r.conformal_interval_json ? JSON.parse(r.conformal_interval_json) : null,
    })),
    recent_drift_events: (recentDrift.results ?? []).map(r => ({
      ...r,
      metrics: JSON.parse(r.metrics_json),
      attribution: r.attribution_json ? JSON.parse(r.attribution_json) : null,
    })),
  };
}

export async function getQuantOptionsLedger(db: DB, symbol = 'SPY', limit = 30) {
  const sym = normalizeQuantSymbol(symbol);
  const trades = await db.prepare(
    'SELECT * FROM quant_paper_trades WHERE symbol=? ORDER BY entry_at DESC LIMIT ?',
  ).bind(sym, Math.max(1, Math.min(200, limit))).all<any>();
  return {
    symbol: sym,
    trades: (trades.results ?? []).map(t => ({ ...t, legs: JSON.parse(t.legs_json) })),
  };
}

export async function exportBitemporalSnapshot(db: DB, symbol = 'SPY', limit = 5000) {
  const sym = normalizeQuantSymbol(symbol);
  const cap = Math.max(10, Math.min(20_000, limit));
  const [bars, forecasts, outcomes, news] = await Promise.all([
    db.prepare('SELECT symbol,open,high,low,close,volume,source,valid_from,valid_to,fetched_at,system_valid_from,system_valid_to FROM quant_bars_5m WHERE symbol=? ORDER BY valid_from DESC LIMIT ?').bind(sym, cap).all(),
    db.prepare('SELECT id,symbol,horizon,target_session,decision_at,target_start_at,target_end_at,baseline_price,data_status,features_json,quantiles_json,hmm_probs_json,system_valid_from FROM quant_forecasts WHERE symbol=? ORDER BY decision_at DESC LIMIT ?').bind(sym, cap).all(),
    db.prepare('SELECT forecast_id,symbol,horizon,target_session,baseline_price,endpoint_price,log_return,return_pct,in_interval_90,pinball_loss,winkler_score,ingested_at FROM quant_outcomes WHERE symbol=? ORDER BY ingested_at DESC LIMIT ?').bind(sym, cap).all(),
    db.prepare('SELECT id,canonical_id,is_canonical,syndication_velocity,tickers_json,event_category,surprise_direction,materiality,impact_horizon,vol_direction,novelty,polarity_score,valid_from,system_valid_from FROM quant_news_events WHERE is_canonical=1 ORDER BY valid_from DESC LIMIT ?').bind(cap).all(),
  ]);
  return {
    snapshot_id: `snap_${sym}_${new Date().toISOString().replace(/[:.]/g, '-')}`,
    exported_at: new Date().toISOString(),
    symbol: sym,
    counts: {
      bars_5m: bars.results?.length ?? 0,
      forecasts: forecasts.results?.length ?? 0,
      outcomes: outcomes.results?.length ?? 0,
      canonical_news: news.results?.length ?? 0,
    },
    bars_5m: bars.results ?? [],
    forecasts: forecasts.results ?? [],
    outcomes: outcomes.results ?? [],
    canonical_news: news.results ?? [],
  };
}
