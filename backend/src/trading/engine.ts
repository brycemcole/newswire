import { addTradingSessions, nyDate, observationFreshness, subtractTradingSessions } from '../quant/calendar';
import {
  defaultFactorWeights,
  FACTOR_NAMES,
  predictStockMovement,
  TRADING_HORIZON_DAYS,
  TRADING_HORIZONS,
  updateFactorWeights,
  type DailyBar,
  type FactorBreakdown,
  type FactorName,
  type StockMovementPrediction,
  type TickerNewsSignal,
  type TradingHorizon,
} from './predictor';
import { runWalkForwardBacktest, type BacktestResult } from './backtest';

type DB = D1Database;

export class TradingError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = 'TradingError';
  }
}

export const DEFAULT_ACCOUNT_ID = 'default';
export const DEFAULT_TRADING_UNIVERSE = [
  'SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'TSLA', 'AMD', 'JPM', 'XOM',
] as const;

const SYMBOL_RE = /^[A-Z0-9^=.-]{1,12}$/;
const USER_AGENT = 'Mozilla/5.0 (compatible; Newswire/1.0)';
const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;

export function cleanTradingSymbol(raw: unknown): string {
  if (typeof raw !== 'string') throw new TradingError('Invalid symbol');
  const sym = raw.trim().toUpperCase();
  if (!SYMBOL_RE.test(sym)) throw new TradingError(`Invalid symbol: ${raw}`);
  return sym;
}

export function cleanHorizon(raw: unknown, fallback: TradingHorizon = '5d'): TradingHorizon {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const h = String(raw).trim().toLowerCase();
  if (h === '1d' || h === '5d' || h === '20d') return h;
  throw new TradingError(`Invalid horizon '${raw}'. Use 1d, 5d, or 20d.`);
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Account & Daily Bar Storage
// ---------------------------------------------------------------------------

export interface TradingAccountRow {
  id: string;
  name: string;
  starting_cash_usd: number;
  cash_usd: number;
  max_position_pct: number;
  max_gross_exposure: number;
  daily_loss_limit_pct: number;
  max_drawdown_pct: number;
  slippage_bps: number;
  auto_trade_enabled: number;
  halted: number;
  halt_reason: string | null;
  created_at: string;
  updated_at: string;
}

export async function ensureAccount(db: DB, nowMs = Date.now()): Promise<TradingAccountRow> {
  const existing = await db.prepare('SELECT * FROM trading_accounts WHERE id = ?')
    .bind(DEFAULT_ACCOUNT_ID).first<TradingAccountRow>();
  if (existing) return existing;
  const nowIso = new Date(nowMs).toISOString();
  await db.prepare(
    `INSERT INTO trading_accounts (id, name, starting_cash_usd, cash_usd, created_at, updated_at)
     VALUES (?, 'Newswire Paper Desk', 100000, 100000, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).bind(DEFAULT_ACCOUNT_ID, nowIso, nowIso).run();
  return (await db.prepare('SELECT * FROM trading_accounts WHERE id = ?')
    .bind(DEFAULT_ACCOUNT_ID).first<TradingAccountRow>())!;
}

export interface IngestDailyBarInput {
  symbol: string;
  session_date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number | null;
  source?: string;
  observed_at?: string;
  fetched_at?: string;
}

export async function ingestDailyBars(
  db: DB,
  bars: IngestDailyBarInput[],
  nowMs = Date.now(),
): Promise<{ inserted: number; skipped: number }> {
  const nowIso = new Date(nowMs).toISOString();
  let inserted = 0;
  let skipped = 0;

  const stmts: D1PreparedStatement[] = [];
  for (const b of bars) {
    const sym = String(b.symbol ?? '').trim().toUpperCase();
    const sd = String(b.session_date ?? '').trim();
    if (
      !SYMBOL_RE.test(sym) ||
      !/^\d{4}-\d\d-\d\d$/.test(sd) ||
      ![b.open, b.high, b.low, b.close].every((p) => Number.isFinite(p) && p > 0) ||
      b.high < b.low
    ) {
      skipped++;
      continue;
    }
    const obsMs = b.observed_at ? Date.parse(b.observed_at) : Date.parse(`${sd}T21:00:00Z`);
    const fetchMs = b.fetched_at ? Date.parse(b.fetched_at) : nowMs;
    if (!Number.isFinite(obsMs) || !Number.isFinite(fetchMs) || obsMs > nowMs + 86_400_000) {
      skipped++;
      continue;
    }
    const vol = b.volume != null && Number.isFinite(b.volume) && b.volume >= 0 ? b.volume : null;
    stmts.push(
      db.prepare(
        `INSERT INTO trading_bars_daily (symbol, session_date, open, high, low, close, volume, source, observed_at, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol, session_date) DO UPDATE SET
           open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
           volume = excluded.volume, source = excluded.source, observed_at = excluded.observed_at, fetched_at = excluded.fetched_at
         WHERE excluded.observed_at >= trading_bars_daily.observed_at`,
      ).bind(
        sym, sd, r4(b.open), r4(b.high), r4(b.low), r4(b.close), vol,
        String(b.source || 'yahoo_daily').slice(0, 60),
        new Date(obsMs).toISOString(),
        new Date(fetchMs).toISOString(),
      ),
    );
    inserted++;
  }
  // Batch in chunks of 100 to stay well within SQLite/D1 limits
  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100));
  }
  return { inserted, skipped };
}

export async function fetchYahooDailyBars(symbol: string, range = '1y'): Promise<IngestDailyBarInput[]> {
  const sym = cleanTradingSymbol(symbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${encodeURIComponent(range)}&interval=1d&includePrePost=false`;
  const fetchedAt = new Date().toISOString();
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new TradingError(`Upstream daily chart for ${sym} returned ${res.status}`, 502);
  const payload = (await res.json()) as {
    chart?: {
      result?: Array<{
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            open?: (number | null)[];
            high?: (number | null)[];
            low?: (number | null)[];
            close?: (number | null)[];
            volume?: (number | null)[];
          }>;
        };
      }>;
    };
  };
  const chart = payload.chart?.result?.[0];
  const stamps = chart?.timestamp ?? [];
  const q = chart?.indicators?.quote?.[0];
  if (!stamps.length || !q) return [];
  const bars: IngestDailyBarInput[] = [];
  const nowMs = Date.now();
  for (let i = 0; i < stamps.length; i++) {
    const tsMs = Number(stamps[i]) * 1000;
    const o = Number(q.open?.[i]);
    const h = Number(q.high?.[i]);
    const l = Number(q.low?.[i]);
    const c = Number(q.close?.[i]);
    const v = q.volume?.[i] == null ? null : Number(q.volume[i]);
    if (!Number.isFinite(tsMs) || !(o > 0 && h > 0 && l > 0 && c > 0) || h < l) continue;
    const sessionDate = nyDate(tsMs);
    const observedMs = Math.min(nowMs, Math.max(tsMs, Date.parse(`${sessionDate}T20:00:00Z`)));
    bars.push({
      symbol: sym,
      session_date: sessionDate,
      open: r4(o),
      high: r4(h),
      low: r4(l),
      close: r4(c),
      volume: v !== null && Number.isFinite(v) && v >= 0 ? v : null,
      source: 'yahoo_daily',
      observed_at: new Date(observedMs).toISOString(),
      fetched_at: fetchedAt,
    });
  }
  return bars;
}

export async function loadDailyBars(db: DB, symbol: string, limit = 300): Promise<DailyBar[]> {
  const sym = cleanTradingSymbol(symbol);
  const rows = await db.prepare(
    `SELECT symbol, session_date, open, high, low, close, volume, source, observed_at, fetched_at
     FROM trading_bars_daily WHERE symbol = ? ORDER BY session_date DESC LIMIT ?`,
  ).bind(sym, Math.max(10, Math.min(1000, limit))).all<Record<string, unknown>>();
  return (rows.results ?? [])
    .map((r) => ({
      symbol: String(r.symbol),
      sessionDate: String(r.session_date),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: r.volume == null ? null : Number(r.volume),
      source: String(r.source || 'db'),
      observedAtMs: Date.parse(String(r.observed_at)),
      fetchedAtMs: Date.parse(String(r.fetched_at)),
    }))
    .reverse();
}

export type BarFetcher = (symbol: string, range?: string) => Promise<IngestDailyBarInput[]>;

async function ensureBarsFresh(
  db: DB,
  symbol: string,
  nowMs: number,
  options: { fetchMissing?: boolean; fetcher?: BarFetcher; minBars?: number; range?: string; readOnly?: boolean } = {},
): Promise<DailyBar[]> {
  let bars = await loadDailyBars(db, symbol, 400);
  const minBars = options.minBars ?? 60;
  const latestDate = bars.at(-1)?.sessionDate ?? '';
  const priorSession = subtractTradingSessions(nyDate(nowMs), 1).date;
  const needsFetch = Boolean(options.fetchMissing) && (bars.length < minBars || latestDate < priorSession);
  if (needsFetch) {
    const fn = options.fetcher ?? fetchYahooDailyBars;
    try {
      const fresh = await fn(symbol, options.range ?? '1y');
      if (fresh.length) {
        if (options.readOnly) {
          const merged = new Map<string, DailyBar>(bars.map((b) => [b.sessionDate, b]));
          for (const f of fresh) {
            const obsMs = f.observed_at ? Date.parse(f.observed_at) : Date.parse(`${f.session_date}T21:00:00Z`);
            const fetchMs = f.fetched_at ? Date.parse(f.fetched_at) : nowMs;
            if (!Number.isFinite(obsMs) || obsMs > nowMs + 86_400_000) continue;
            if (!(f.open > 0 && f.high > 0 && f.low > 0 && f.close > 0) || f.high < f.low) continue;
            const prev = merged.get(f.session_date);
            if (!prev || obsMs >= prev.observedAtMs) {
              merged.set(f.session_date, {
                symbol: symbol.toUpperCase(),
                sessionDate: f.session_date,
                open: r4(f.open),
                high: r4(f.high),
                low: r4(f.low),
                close: r4(f.close),
                volume: f.volume ?? null,
                source: f.source || 'yahoo_daily',
                observedAtMs: obsMs,
                fetchedAtMs: Number.isFinite(fetchMs) ? fetchMs : nowMs,
              });
            }
          }
          bars = [...merged.values()].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
        } else {
          await ingestDailyBars(db, fresh, nowMs);
          bars = await loadDailyBars(db, symbol, 400);
        }
      }
    } catch {
      // Preserve existing stored bars honestly; caller will observe stale/unavailable status
    }
  }
  return bars;
}

async function readAccountReadOnly(db: DB, nowMs = Date.now()): Promise<TradingAccountRow> {
  const existing = await db.prepare('SELECT * FROM trading_accounts WHERE id = ?')
    .bind(DEFAULT_ACCOUNT_ID).first<TradingAccountRow>();
  if (existing) return existing;
  const nowIso = new Date(nowMs).toISOString();
  return {
    id: DEFAULT_ACCOUNT_ID,
    name: 'Newswire Paper Desk',
    starting_cash_usd: 100000,
    cash_usd: 100000,
    max_position_pct: 0.10,
    max_gross_exposure: 1.00,
    daily_loss_limit_pct: 0.03,
    max_drawdown_pct: 0.12,
    slippage_bps: 5.0,
    auto_trade_enabled: 1,
    halted: 0,
    halt_reason: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

// ---------------------------------------------------------------------------
// PIT News, Macro Regime, and Online Learned Factor Weights
// ---------------------------------------------------------------------------

const POS_NEWS_RE = /\b(beat|beats|surge|surges|rally|upgrade|upgraded|raises guidance|record revenue|breakthrough|wins contract|approval|approved|buyback|accelerat|strong demand|outperform)\b/i;
const NEG_NEWS_RE = /\b(miss|misses|plunge|plunges|downgrade|downgraded|cuts guidance|probe|investigation|lawsuit|recall|export ban|tariff|layoff|default|warning|slump|weak demand|sec inquiry|antitrust)\b/i;

async function loadTickerNewsSignals(db: DB, symbol: string, nowMs: number): Promise<TickerNewsSignal[]> {
  const sym = cleanTradingSymbol(symbol);
  const nowIso = new Date(nowMs).toISOString();
  const sinceIso = new Date(nowMs - 7 * 86_400_000).toISOString();
  const rows = await db.prepare(
    `SELECT id, title, summary, priority, published_at, received_at
     FROM stories
     WHERE retracted_at IS NULL
       AND published_at >= ? AND published_at <= ? AND received_at <= ?
       AND EXISTS (SELECT 1 FROM json_each(stories.tickers) WHERE upper(value) = ?)
     ORDER BY published_at DESC LIMIT 40`,
  ).bind(sinceIso, nowIso, nowIso, sym).all<Record<string, unknown>>().catch(() => ({ results: [] }));

  const out: TickerNewsSignal[] = [];
  for (const r of rows.results ?? []) {
    const text = `${String(r.title ?? '')} ${String(r.summary ?? '')}`;
    const pos = POS_NEWS_RE.test(text) ? 1 : 0;
    const neg = NEG_NEWS_RE.test(text) ? 1 : 0;
    const polarity = pos - neg;
    if (polarity === 0) continue;
    const prio = String(r.priority ?? 'normal');
    const weight = prio === 'breaking' ? 1.0 : prio === 'urgent' ? 0.75 : 0.45;
    out.push({
      id: String(r.id),
      publishedAtMs: Date.parse(String(r.published_at)),
      receivedAtMs: Date.parse(String(r.received_at)),
      polarity,
      weight,
      title: String(r.title ?? ''),
    });
  }
  return out;
}

async function loadLatestMacroRegime(db: DB, nowMs: number): Promise<'calm' | 'elevated' | 'stress' | null> {
  const sinceIso = new Date(nowMs - 4 * 86_400_000).toISOString();
  const row = await db.prepare(
    `SELECT hmm_probs_json FROM quant_forecasts WHERE symbol = 'SPY' AND decision_at >= ? ORDER BY decision_at DESC LIMIT 1`,
  ).bind(sinceIso).first<{ hmm_probs_json: string }>().catch(() => null);
  if (!row?.hmm_probs_json) return null;
  try {
    const parsed = JSON.parse(row.hmm_probs_json) as { regime?: string };
    if (parsed.regime === 'calm' || parsed.regime === 'elevated' || parsed.regime === 'stress') return parsed.regime;
  } catch { /* ignore */ }
  return null;
}

export async function loadFactorWeights(db: DB, horizon: TradingHorizon): Promise<{
  weights: Record<FactorName, number>;
  settledCount: number;
  hitCount: number;
  avgBrier: number | null;
  updatedAt: string | null;
}> {
  const row = await db.prepare('SELECT * FROM trading_factor_weights WHERE horizon = ?')
    .bind(horizon).first<Record<string, unknown>>();
  if (!row) {
    return { weights: defaultFactorWeights(horizon), settledCount: 0, hitCount: 0, avgBrier: null, updatedAt: null };
  }
  try {
    const parsed = JSON.parse(String(row.weights_json)) as Record<FactorName, number>;
    const settledCount = Number(row.settled_count ?? 0);
    const hitCount = Number(row.hit_count ?? 0);
    const brierSum = Number(row.brier_sum ?? 0);
    return {
      weights: { ...defaultFactorWeights(horizon), ...parsed },
      settledCount,
      hitCount,
      avgBrier: settledCount > 0 ? r4(brierSum / settledCount) : null,
      updatedAt: row.updated_at ? String(row.updated_at) : null,
    };
  } catch {
    return { weights: defaultFactorWeights(horizon), settledCount: 0, hitCount: 0, avgBrier: null, updatedAt: null };
  }
}

// ---------------------------------------------------------------------------
// Prediction Generation & Persistence
// ---------------------------------------------------------------------------

export async function predictForSymbol(
  db: DB,
  symbol: string,
  options: {
    horizon?: TradingHorizon;
    nowMs?: number;
    readOnly?: boolean;
    fetchMissing?: boolean;
    fetcher?: BarFetcher;
  } = {},
): Promise<StockMovementPrediction & { id: string; stored: boolean }> {
  const sym = cleanTradingSymbol(symbol);
  const horizon = cleanHorizon(options.horizon, '5d');
  const nowMs = options.nowMs ?? Date.now();
  const [bars, spyBars, news, macroRegime, weightInfo] = await Promise.all([
    ensureBarsFresh(db, sym, nowMs, { fetchMissing: options.fetchMissing, fetcher: options.fetcher, readOnly: options.readOnly }),
    sym === 'SPY'
      ? Promise.resolve([] as DailyBar[])
      : ensureBarsFresh(db, 'SPY', nowMs, { fetchMissing: options.fetchMissing, fetcher: options.fetcher, readOnly: options.readOnly }),
    loadTickerNewsSignals(db, sym, nowMs),
    loadLatestMacroRegime(db, nowMs),
    loadFactorWeights(db, horizon),
  ]);

  const pred = predictStockMovement({
    symbol: sym,
    horizon,
    bars,
    benchmarkBars: sym === 'SPY' ? bars : spyBars,
    news,
    weights: weightInfo.weights,
    macroRegime,
    nowMs,
  });

  const id = `pred_${sym}_${horizon}_${pred.targetSession}`;
  let stored = false;
  if (!options.readOnly && pred.baselinePrice !== null && (pred.dataStatus === 'ok' || pred.dataStatus === 'partial')) {
    const ins = await db.prepare(
      `INSERT INTO trading_predictions
       (id, symbol, horizon, decision_at, target_session, baseline_price, baseline_date, baseline_observed_at,
        data_status, action, prob_up, expected_return_pct, q10_pct, q50_pct, q90_pct, confidence,
        annualized_vol_pct, atr_pct, stop_loss_price, take_profit_price, factors_json, weights_json, rationale)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, horizon, target_session) DO NOTHING`,
    ).bind(
      id, sym, horizon, pred.decisionAt, pred.targetSession, pred.baselinePrice, pred.baselineDate, pred.baselineObservedAt,
      pred.dataStatus, pred.action, pred.probUp, pred.expectedReturnPct, pred.q10Pct, pred.q50Pct, pred.q90Pct,
      pred.confidence, pred.annualizedVolPct, pred.atrPct, pred.stopLossPrice, pred.takeProfitPrice,
      JSON.stringify(pred.factors), JSON.stringify(pred.weights), pred.rationale,
    ).run();
    stored = (ins.meta.changes ?? 0) > 0;
  }

  return { id, stored, ...pred };
}

// ---------------------------------------------------------------------------
// Paper Trading Order Execution, Position Accounting & Risk Controls
// ---------------------------------------------------------------------------

export interface PlaceOrderInput {
  symbol: string;
  side: 'buy' | 'sell' | 'short' | 'cover';
  shares?: number;
  notional_usd?: number;
  reference_price?: number;
  stop_loss_price?: number | null;
  take_profit_price?: number | null;
  target_exit_session?: string | null;
  source?: 'manual' | 'auto_signal' | 'stop_loss' | 'take_profit' | 'time_exit' | 'close_all';
  prediction_id?: string | null;
  reason?: string;
  nowMs?: number;
  fetchMissing?: boolean;
  fetcher?: BarFetcher;
}

async function computeEquitySnapshot(db: DB, account: TradingAccountRow, nowIso: string, record = true) {
  const posRows = await db.prepare('SELECT * FROM trading_positions WHERE account_id = ?')
    .bind(account.id).all<Record<string, unknown>>();
  const closedPnlRow = await db.prepare(
    "SELECT COALESCE(SUM(realized_pnl_usd), 0) AS realized FROM trading_orders WHERE account_id = ? AND status = 'filled' AND realized_pnl_usd IS NOT NULL",
  ).bind(account.id).first<{ realized: number }>();

  let positionsValue = 0;
  let grossNotional = 0;
  let unrealizedPnl = 0;
  for (const p of posRows.results ?? []) {
    const shares = Number(p.shares);
    const entry = Number(p.avg_entry_price);
    const last = Number(p.last_price);
    const side = String(p.side);
    const mktVal = shares * last;
    grossNotional += mktVal;
    if (side === 'long') {
      const unreal = (last - entry) * shares;
      positionsValue += mktVal;
      unrealizedPnl += unreal;
    } else {
      const entryNotional = shares * entry;
      const unreal = (entry - last) * shares;
      positionsValue += entryNotional + unreal;
      unrealizedPnl += unreal;
    }
  }
  const equity = account.cash_usd + positionsValue;
  const grossExposurePct = equity > 0 ? r4((grossNotional / equity) * 100) : 0;
  const realizedPnl = r2(Number(closedPnlRow?.realized ?? 0));
  if (record) {
    const snapId = newId('eq');
    await db.prepare(
      `INSERT INTO trading_equity_history
       (id, account_id, as_of, cash_usd, positions_value_usd, equity_usd, realized_pnl_usd, unrealized_pnl_usd, gross_exposure_pct, open_positions)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      snapId, account.id, nowIso, r2(account.cash_usd), r2(positionsValue), r2(equity),
      realizedPnl, r2(unrealizedPnl), grossExposurePct, posRows.results?.length ?? 0,
    ).run();
  }

  return {
    cashUsd: r2(account.cash_usd),
    positionsValueUsd: r2(positionsValue),
    equityUsd: r2(equity),
    realizedPnlUsd: realizedPnl,
    unrealizedPnlUsd: r2(unrealizedPnl),
    grossNotionalUsd: r2(grossNotional),
    grossExposurePct,
    openPositions: posRows.results?.length ?? 0,
  };
}

export async function placePaperOrder(db: DB, input: PlaceOrderInput) {
  const symbol = cleanTradingSymbol(input.symbol);
  const side = input.side;
  if (!['buy', 'sell', 'short', 'cover'].includes(side)) {
    throw new TradingError('Order side must be buy, sell, short, or cover');
  }
  const source = input.source ?? 'manual';
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const account = await ensureAccount(db, nowMs);

  const isExit = side === 'sell' || side === 'cover';
  if (source === 'auto_signal' && account.halted) {
    throw new TradingError(`Trading account halted: ${account.halt_reason || 'risk limit breached'}`, 409);
  }

  // Resolve reference price + freshness
  let refPrice = typeof input.reference_price === 'number' && Number.isFinite(input.reference_price) && input.reference_price > 0
    ? input.reference_price
    : null;
  let priceObservedAt = nowIso;
  let priceStatus: 'ok' | 'closed' | 'stale' | 'unavailable' = 'ok';
  let volBps = account.slippage_bps;

  if (refPrice === null) {
    const bars = await ensureBarsFresh(db, symbol, nowMs, {
      fetchMissing: input.fetchMissing !== false,
      fetcher: input.fetcher,
      minBars: 15,
      range: '3mo',
    });
    const latest = bars.at(-1);
    if (!latest) throw new TradingError(`No market price available for ${symbol}`, 422);
    refPrice = latest.close;
    priceObservedAt = new Date(latest.observedAtMs).toISOString();
    const twoBack = subtractTradingSessions(nyDate(nowMs), 2).date;
    priceStatus = latest.sessionDate < twoBack ? 'stale' : (observationFreshness(latest.observedAtMs, nowMs) === 'ok' ? 'ok' : 'closed');
    if (bars.length >= 10) {
      const rets: number[] = [];
      for (let i = Math.max(1, bars.length - 15); i < bars.length; i++) {
        rets.push(Math.abs(Math.log(bars[i].close / bars[i - 1].close)));
      }
      const avgAbsRet = rets.reduce((a, b) => a + b, 0) / rets.length;
      volBps = Math.max(account.slippage_bps, r2(avgAbsRet * 10000 * 0.08));
    }
  }
  if (source === 'auto_signal' && priceStatus === 'stale') {
    throw new TradingError(`Refused auto trade for ${symbol}: latest price is stale`, 422);
  }

  const existingPos = await db.prepare('SELECT * FROM trading_positions WHERE account_id = ? AND symbol = ?')
    .bind(account.id, symbol).first<Record<string, unknown>>();

  const slipBps = Math.min(100, Math.max(0, volBps));
  const isBuySide = side === 'buy' || side === 'cover';
  const fillPrice = r4(refPrice * (isBuySide ? 1 + slipBps / 10000 : 1 - slipBps / 10000));

  // Determine requested shares
  let shares = typeof input.shares === 'number' && Number.isFinite(input.shares) && input.shares > 0
    ? input.shares
    : null;
  if (shares === null && typeof input.notional_usd === 'number' && Number.isFinite(input.notional_usd) && input.notional_usd > 0) {
    shares = input.notional_usd / fillPrice;
  }
  if (shares === null && (side === 'sell' || side === 'cover') && existingPos) {
    shares = Number(existingPos.shares);
  }
  if (shares === null || !(shares > 0)) {
    throw new TradingError('Specify a positive shares count or notional_usd');
  }
  shares = r4(shares);

  const orderId = newId('ord');
  const slippageUsd = r2(Math.abs(fillPrice - refPrice) * shares);
  let realizedPnlUsd: number | null = null;
  let newCash = account.cash_usd;

  if (side === 'buy') {
    if (existingPos && String(existingPos.side) === 'short') {
      throw new TradingError(`Cannot buy ${symbol} while short; use cover first`, 409);
    }
    const cost = fillPrice * shares;
    if (cost > account.cash_usd + 0.01) {
      throw new TradingError(`Insufficient paper cash ($${r2(account.cash_usd)} available vs $${r2(cost)} required)`, 422);
    }
    const snapBefore = await computeEquitySnapshot(db, account, nowIso, false);
    if (!isExit) {
      const existingVal = existingPos ? Number(existingPos.shares) * Number(existingPos.last_price) : 0;
      if ((existingVal + cost) / Math.max(1, snapBefore.equityUsd) > account.max_position_pct + 0.005) {
        throw new TradingError(`Position exceeds ${(account.max_position_pct * 100).toFixed(0)}% max position cap`, 422);
      }
      if ((snapBefore.grossNotionalUsd + cost) / Math.max(1, snapBefore.equityUsd) > account.max_gross_exposure + 0.005) {
        throw new TradingError(`Order exceeds ${(account.max_gross_exposure * 100).toFixed(0)}% max gross exposure cap`, 422);
      }
    }
    newCash = r2(account.cash_usd - cost);
    if (existingPos) {
      const prevShares = Number(existingPos.shares);
      const prevEntry = Number(existingPos.avg_entry_price);
      const totalShares = r4(prevShares + shares);
      const avgEntry = r4((prevShares * prevEntry + shares * fillPrice) / totalShares);
      const unreal = r2((refPrice - avgEntry) * totalShares);
      const unrealPct = r2(((refPrice - avgEntry) / avgEntry) * 100);
      await db.prepare(
        `UPDATE trading_positions
         SET shares = ?, avg_entry_price = ?, last_price = ?, last_price_at = ?, price_status = ?,
             unrealized_pnl_usd = ?, unrealized_pnl_pct = ?,
             stop_loss_price = COALESCE(?, stop_loss_price),
             take_profit_price = COALESCE(?, take_profit_price),
             target_exit_session = COALESCE(?, target_exit_session),
             updated_at = ?
         WHERE account_id = ? AND symbol = ?`,
      ).bind(
        totalShares, avgEntry, refPrice, priceObservedAt, priceStatus, unreal, unrealPct,
        input.stop_loss_price ?? null, input.take_profit_price ?? null, input.target_exit_session ?? null,
        nowIso, account.id, symbol,
      ).run();
    } else {
      const unreal = r2((refPrice - fillPrice) * shares);
      const unrealPct = r2(((refPrice - fillPrice) / fillPrice) * 100);
      await db.prepare(
        `INSERT INTO trading_positions
         (account_id, symbol, side, shares, avg_entry_price, last_price, last_price_at, price_status,
          unrealized_pnl_usd, unrealized_pnl_pct, stop_loss_price, take_profit_price, target_exit_session,
          opened_at, updated_at, prediction_id, rationale)
         VALUES (?, ?, 'long', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        account.id, symbol, shares, fillPrice, refPrice, priceObservedAt, priceStatus, unreal, unrealPct,
        input.stop_loss_price ?? null, input.take_profit_price ?? null, input.target_exit_session ?? null,
        nowIso, nowIso, input.prediction_id ?? null, String(input.reason || 'Paper long entry').slice(0, 300),
      ).run();
    }
  } else if (side === 'sell') {
    if (!existingPos || String(existingPos.side) !== 'long') {
      throw new TradingError(`No open long position in ${symbol} to sell`, 404);
    }
    const prevShares = Number(existingPos.shares);
    const prevEntry = Number(existingPos.avg_entry_price);
    const sellShares = Math.min(prevShares, shares);
    shares = r4(sellShares);
    const proceeds = fillPrice * sellShares;
    realizedPnlUsd = r2((fillPrice - prevEntry) * sellShares);
    newCash = r2(account.cash_usd + proceeds);
    const rem = r4(prevShares - sellShares);
    if (rem <= 0.0001) {
      await db.prepare('DELETE FROM trading_positions WHERE account_id = ? AND symbol = ?').bind(account.id, symbol).run();
    } else {
      const unreal = r2((refPrice - prevEntry) * rem);
      const unrealPct = r2(((refPrice - prevEntry) / prevEntry) * 100);
      await db.prepare(
        `UPDATE trading_positions SET shares = ?, last_price = ?, last_price_at = ?, price_status = ?, unrealized_pnl_usd = ?, unrealized_pnl_pct = ?, updated_at = ?
         WHERE account_id = ? AND symbol = ?`,
      ).bind(rem, refPrice, priceObservedAt, priceStatus, unreal, unrealPct, nowIso, account.id, symbol).run();
    }
  } else if (side === 'short') {
    if (existingPos && String(existingPos.side) === 'long') {
      throw new TradingError(`Cannot short ${symbol} while long; sell long first`, 409);
    }
    const collateral = fillPrice * shares;
    if (collateral > account.cash_usd + 0.01) {
      throw new TradingError(`Insufficient paper margin collateral ($${r2(account.cash_usd)} available vs $${r2(collateral)} required)`, 422);
    }
    const snapBefore = await computeEquitySnapshot(db, account, nowIso, false);
    if (!isExit) {
      const existingVal = existingPos ? Number(existingPos.shares) * Number(existingPos.last_price) : 0;
      if ((existingVal + collateral) / Math.max(1, snapBefore.equityUsd) > account.max_position_pct + 0.005) {
        throw new TradingError(`Short position exceeds ${(account.max_position_pct * 100).toFixed(0)}% max position cap`, 422);
      }
      if ((snapBefore.grossNotionalUsd + collateral) / Math.max(1, snapBefore.equityUsd) > account.max_gross_exposure + 0.005) {
        throw new TradingError(`Short order exceeds ${(account.max_gross_exposure * 100).toFixed(0)}% max gross exposure cap`, 422);
      }
    }
    newCash = r2(account.cash_usd - collateral);
    if (existingPos) {
      const prevShares = Number(existingPos.shares);
      const prevEntry = Number(existingPos.avg_entry_price);
      const totalShares = r4(prevShares + shares);
      const avgEntry = r4((prevShares * prevEntry + shares * fillPrice) / totalShares);
      const unreal = r2((avgEntry - refPrice) * totalShares);
      const unrealPct = r2(((avgEntry - refPrice) / avgEntry) * 100);
      await db.prepare(
        `UPDATE trading_positions
         SET shares = ?, avg_entry_price = ?, last_price = ?, last_price_at = ?, price_status = ?,
             unrealized_pnl_usd = ?, unrealized_pnl_pct = ?,
             stop_loss_price = COALESCE(?, stop_loss_price),
             take_profit_price = COALESCE(?, take_profit_price),
             target_exit_session = COALESCE(?, target_exit_session),
             updated_at = ?
         WHERE account_id = ? AND symbol = ?`,
      ).bind(
        totalShares, avgEntry, refPrice, priceObservedAt, priceStatus, unreal, unrealPct,
        input.stop_loss_price ?? null, input.take_profit_price ?? null, input.target_exit_session ?? null,
        nowIso, account.id, symbol,
      ).run();
    } else {
      const unreal = r2((fillPrice - refPrice) * shares);
      const unrealPct = r2(((fillPrice - refPrice) / fillPrice) * 100);
      await db.prepare(
        `INSERT INTO trading_positions
         (account_id, symbol, side, shares, avg_entry_price, last_price, last_price_at, price_status,
          unrealized_pnl_usd, unrealized_pnl_pct, stop_loss_price, take_profit_price, target_exit_session,
          opened_at, updated_at, prediction_id, rationale)
         VALUES (?, ?, 'short', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        account.id, symbol, shares, fillPrice, refPrice, priceObservedAt, priceStatus, unreal, unrealPct,
        input.stop_loss_price ?? null, input.take_profit_price ?? null, input.target_exit_session ?? null,
        nowIso, nowIso, input.prediction_id ?? null, String(input.reason || 'Paper short entry').slice(0, 300),
      ).run();
    }
  } else if (side === 'cover') {
    if (!existingPos || String(existingPos.side) !== 'short') {
      throw new TradingError(`No open short position in ${symbol} to cover`, 404);
    }
    const prevShares = Number(existingPos.shares);
    const prevEntry = Number(existingPos.avg_entry_price);
    const coverShares = Math.min(prevShares, shares);
    shares = r4(coverShares);
    const entryCollateral = prevEntry * coverShares;
    realizedPnlUsd = r2((prevEntry - fillPrice) * coverShares);
    newCash = r2(account.cash_usd + entryCollateral + realizedPnlUsd);
    const rem = r4(prevShares - coverShares);
    if (rem <= 0.0001) {
      await db.prepare('DELETE FROM trading_positions WHERE account_id = ? AND symbol = ?').bind(account.id, symbol).run();
    } else {
      const unreal = r2((prevEntry - refPrice) * rem);
      const unrealPct = r2(((prevEntry - refPrice) / prevEntry) * 100);
      await db.prepare(
        `UPDATE trading_positions SET shares = ?, last_price = ?, last_price_at = ?, price_status = ?, unrealized_pnl_usd = ?, unrealized_pnl_pct = ?, updated_at = ?
         WHERE account_id = ? AND symbol = ?`,
      ).bind(rem, refPrice, priceObservedAt, priceStatus, unreal, unrealPct, nowIso, account.id, symbol).run();
    }
  }

  await db.batch([
    db.prepare('UPDATE trading_accounts SET cash_usd = ?, updated_at = ? WHERE id = ?').bind(newCash, nowIso, account.id),
    db.prepare(
      `INSERT INTO trading_orders
       (id, account_id, symbol, side, order_type, status, requested_shares, requested_notional_usd,
        filled_shares, fill_price, reference_price, slippage_bps, slippage_usd, realized_pnl_usd,
        source, prediction_id, reason, created_at, filled_at)
       VALUES (?, ?, ?, ?, 'market', 'filled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      orderId, account.id, symbol, side,
      input.shares ?? null, input.notional_usd ?? null,
      shares, fillPrice, refPrice, slipBps, slippageUsd, realizedPnlUsd,
      source, input.prediction_id ?? null, String(input.reason || '').slice(0, 300), nowIso, nowIso,
    ),
  ]);

  const updatedAccount = { ...account, cash_usd: newCash };
  const snapshot = await computeEquitySnapshot(db, updatedAccount, nowIso);
  return {
    order: {
      id: orderId,
      symbol,
      side,
      status: 'filled',
      filled_shares: shares,
      fill_price: fillPrice,
      reference_price: refPrice,
      slippage_bps: slipBps,
      slippage_usd: slippageUsd,
      realized_pnl_usd: realizedPnlUsd,
      source,
      filled_at: nowIso,
    },
    snapshot,
  };
}

export async function closePaperPosition(db: DB, symbol: string, options: { nowMs?: number; reason?: string; fetcher?: BarFetcher; fetchMissing?: boolean } = {}) {
  const sym = cleanTradingSymbol(symbol);
  const account = await ensureAccount(db, options.nowMs ?? Date.now());
  const pos = await db.prepare('SELECT side, shares FROM trading_positions WHERE account_id = ? AND symbol = ?')
    .bind(account.id, sym).first<{ side: 'long' | 'short'; shares: number }>();
  if (!pos) throw new TradingError(`No open paper position in ${sym}`, 404);
  return placePaperOrder(db, {
    symbol: sym,
    side: pos.side === 'long' ? 'sell' : 'cover',
    shares: pos.shares,
    source: 'manual',
    reason: options.reason || 'Closed position',
    nowMs: options.nowMs,
    fetchMissing: options.fetchMissing,
    fetcher: options.fetcher,
  });
}

// ---------------------------------------------------------------------------
// Mark-to-Market, Auto-Exits, Prediction Settlement & Online Learning
// ---------------------------------------------------------------------------

export async function markPortfolioAndSettle(
  db: DB,
  options: { nowMs?: number; fetchMissing?: boolean; fetcher?: BarFetcher } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const today = nyDate(nowMs);
  const twoSessionsBack = subtractTradingSessions(today, 2).date;
  const account = await ensureAccount(db, nowMs);

  // 1. Mark open positions & check stop-loss / take-profit / target-exit triggers
  const positions = await db.prepare('SELECT * FROM trading_positions WHERE account_id = ?')
    .bind(account.id).all<Record<string, unknown>>();
  const triggeredExits: Array<{ symbol: string; reason: string; realizedPnlUsd: number | null }> = [];

  for (const pos of positions.results ?? []) {
    const sym = String(pos.symbol);
    const bars = await ensureBarsFresh(db, sym, nowMs, {
      fetchMissing: options.fetchMissing,
      fetcher: options.fetcher,
      minBars: 5,
      range: '1mo',
    });
    const latest = bars.at(-1);
    if (!latest) {
      await db.prepare("UPDATE trading_positions SET price_status = 'unavailable', updated_at = ? WHERE account_id = ? AND symbol = ?")
        .bind(nowIso, account.id, sym).run();
      continue;
    }
    const stale = latest.sessionDate < twoSessionsBack;
    const status: 'ok' | 'closed' | 'stale' = stale ? 'stale' : (observationFreshness(latest.observedAtMs, nowMs) === 'ok' ? 'ok' : 'closed');
    const side = String(pos.side) as 'long' | 'short';
    const shares = Number(pos.shares);
    const entry = Number(pos.avg_entry_price);
    const lastPx = latest.close;
    const unreal = side === 'long' ? r2((lastPx - entry) * shares) : r2((entry - lastPx) * shares);
    const unrealPct = entry > 0 ? r2((unreal / (entry * shares)) * 100) : 0;

    await db.prepare(
      `UPDATE trading_positions
       SET last_price = ?, last_price_at = ?, price_status = ?, unrealized_pnl_usd = ?, unrealized_pnl_pct = ?, updated_at = ?
       WHERE account_id = ? AND symbol = ?`,
    ).bind(lastPx, new Date(latest.observedAtMs).toISOString(), status, unreal, unrealPct, nowIso, account.id, sym).run();

    if (stale) continue;

    const stopPx = typeof pos.stop_loss_price === 'number' ? pos.stop_loss_price : null;
    const targetPx = typeof pos.take_profit_price === 'number' ? pos.take_profit_price : null;
    const exitSess = pos.target_exit_session ? String(pos.target_exit_session) : null;

    let exitSource: 'stop_loss' | 'take_profit' | 'time_exit' | null = null;
    let exitReason = '';
    if (side === 'long') {
      if (stopPx !== null && latest.low <= stopPx) { exitSource = 'stop_loss'; exitReason = `Stop-loss triggered at $${stopPx.toFixed(2)}`; }
      else if (targetPx !== null && latest.high >= targetPx) { exitSource = 'take_profit'; exitReason = `Take-profit triggered at $${targetPx.toFixed(2)}`; }
    } else {
      if (stopPx !== null && latest.high >= stopPx) { exitSource = 'stop_loss'; exitReason = `Short stop-loss triggered at $${stopPx.toFixed(2)}`; }
      else if (targetPx !== null && latest.low <= targetPx) { exitSource = 'take_profit'; exitReason = `Short take-profit triggered at $${targetPx.toFixed(2)}`; }
    }
    if (!exitSource && exitSess && latest.sessionDate >= exitSess) {
      exitSource = 'time_exit';
      exitReason = `Reached forecast horizon exit session ${exitSess}`;
    }

    if (exitSource) {
      const closed = await placePaperOrder(db, {
        symbol: sym,
        side: side === 'long' ? 'sell' : 'cover',
        shares,
        reference_price: lastPx,
        source: exitSource,
        prediction_id: pos.prediction_id ? String(pos.prediction_id) : null,
        reason: exitReason,
        nowMs,
      });
      triggeredExits.push({ symbol: sym, reason: exitReason, realizedPnlUsd: closed.order.realized_pnl_usd });
    }
  }

  // 2. Check portfolio circuit breakers (max drawdown & daily realized loss)
  const freshAccount = await ensureAccount(db, nowMs);
  const snap = await computeEquitySnapshot(db, freshAccount, nowIso);
  const peakRow = await db.prepare('SELECT MAX(equity_usd) AS peak FROM trading_equity_history WHERE account_id = ?')
    .bind(freshAccount.id).first<{ peak: number | null }>();
  const peakEq = Math.max(freshAccount.starting_cash_usd, Number(peakRow?.peak ?? freshAccount.starting_cash_usd));
  const drawdown = peakEq > 0 ? (snap.equityUsd - peakEq) / peakEq : 0;

  const todayOrders = await db.prepare(
    "SELECT realized_pnl_usd, filled_at FROM trading_orders WHERE account_id = ? AND status = 'filled' AND realized_pnl_usd IS NOT NULL ORDER BY filled_at DESC LIMIT 100",
  ).bind(freshAccount.id).all<Record<string, unknown>>();
  let dailyRealized = 0;
  for (const o of todayOrders.results ?? []) {
    const ms = Date.parse(String(o.filled_at ?? ''));
    if (Number.isFinite(ms) && nyDate(ms) === today) dailyRealized += Number(o.realized_pnl_usd ?? 0);
  }
  const dailyLossFrac = snap.equityUsd > 0 ? dailyRealized / snap.equityUsd : 0;

  let haltReason: string | null = null;
  if (drawdown <= -freshAccount.max_drawdown_pct) {
    haltReason = `Drawdown ${(drawdown * 100).toFixed(2)}% breached -${(freshAccount.max_drawdown_pct * 100).toFixed(0)}% circuit breaker`;
  } else if (dailyLossFrac <= -freshAccount.daily_loss_limit_pct) {
    haltReason = `Daily P&L ${(dailyLossFrac * 100).toFixed(2)}% breached -${(freshAccount.daily_loss_limit_pct * 100).toFixed(0)}% daily limit`;
  }
  if (haltReason && !freshAccount.halted) {
    await db.prepare('UPDATE trading_accounts SET halted = 1, halt_reason = ?, updated_at = ? WHERE id = ?')
      .bind(haltReason, nowIso, freshAccount.id).run();
  }

  // 3. Settle matured stock predictions & adapt online factor weights
  const unsettled = await db.prepare(
    `SELECT * FROM trading_predictions
     WHERE settled_at IS NULL AND target_session <= ? AND baseline_price IS NOT NULL
     ORDER BY target_session ASC LIMIT 60`,
  ).bind(today).all<Record<string, unknown>>();

  const settledPredictions: Array<{ id: string; symbol: string; horizon: string; actualReturnPct: number; hit: boolean | null }> = [];
  for (const row of unsettled.results ?? []) {
    const sym = String(row.symbol);
    const horizon = String(row.horizon) as TradingHorizon;
    const targetSession = String(row.target_session);
    const endBar = await db.prepare(
      `SELECT close, session_date FROM trading_bars_daily WHERE symbol = ? AND session_date >= ? ORDER BY session_date ASC LIMIT 1`,
    ).bind(sym, targetSession).first<{ close: number; session_date: string }>();
    if (!endBar || !(endBar.close > 0)) continue;

    const baseline = Number(row.baseline_price);
    const actualReturnPct = r2(((endBar.close - baseline) / baseline) * 100);
    const probUp = typeof row.prob_up === 'number' ? row.prob_up : 0.5;
    const y = actualReturnPct > 0 ? 1 : 0;
    const brier = r4((probUp - y) ** 2);
    const action = String(row.action);
    const hit: number | null = action === 'BUY'
      ? (actualReturnPct > 0 ? 1 : 0)
      : action === 'SHORT'
        ? (actualReturnPct < 0 ? 1 : 0)
        : null;

    await db.prepare(
      `UPDATE trading_predictions
       SET settled_at = ?, endpoint_price = ?, endpoint_date = ?, actual_return_pct = ?, hit = ?, brier_score = ?
       WHERE id = ?`,
    ).bind(nowIso, endBar.close, endBar.session_date, actualReturnPct, hit, brier, row.id).run();

    // Update online Exponentiated-Gradient factor weights strictly upon settlement
    const curW = await loadFactorWeights(db, horizon);
    let factors: FactorBreakdown[] = [];
    try { factors = JSON.parse(String(row.factors_json)) as FactorBreakdown[]; } catch { factors = []; }
    const nextW = updateFactorWeights(curW.weights, factors, actualReturnPct);
    const newSettled = curW.settledCount + 1;
    const newHits = curW.hitCount + (hit === 1 ? 1 : 0);
    const existingRow = await db.prepare('SELECT brier_sum FROM trading_factor_weights WHERE horizon = ?').bind(horizon).first<{ brier_sum: number }>();
    const newBrierSum = Number(existingRow?.brier_sum ?? 0) + brier;

    await db.prepare(
      `INSERT INTO trading_factor_weights (horizon, weights_json, settled_count, hit_count, brier_sum, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(horizon) DO UPDATE SET
         weights_json = excluded.weights_json,
         settled_count = excluded.settled_count,
         hit_count = excluded.hit_count,
         brier_sum = excluded.brier_sum,
         updated_at = excluded.updated_at`,
    ).bind(horizon, JSON.stringify(nextW), newSettled, newHits, r4(newBrierSum), nowIso).run();

    settledPredictions.push({ id: String(row.id), symbol: sym, horizon, actualReturnPct, hit: hit === null ? null : hit === 1 });
  }

  return {
    as_of: nowIso,
    snapshot: snap,
    triggered_exits: triggeredExits,
    settled_predictions: settledPredictions,
    halted: Boolean(haltReason || freshAccount.halted),
    halt_reason: haltReason ?? freshAccount.halt_reason,
  };
}

// ---------------------------------------------------------------------------
// Autonomous Multi-Stock Signal Scan & Paper Execution Cycle
// ---------------------------------------------------------------------------

export async function runAutoTradeCycle(
  db: DB,
  options: {
    symbols?: string[];
    horizon?: TradingHorizon;
    autoTrade?: boolean;
    allowShort?: boolean;
    nowMs?: number;
    fetchMissing?: boolean;
    fetcher?: BarFetcher;
  } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const horizon = cleanHorizon(options.horizon, '5d');
  const allowShort = options.allowShort !== false;
  const account = await ensureAccount(db, nowMs);

  // Build universe: explicit symbols or default universe + synced holdings + open paper positions
  let universe: string[];
  if (Array.isArray(options.symbols) && options.symbols.length) {
    universe = [...new Set(options.symbols.map(cleanTradingSymbol))].slice(0, 24);
  } else {
    const [held, openPos] = await Promise.all([
      db.prepare('SELECT symbol FROM proactive_portfolio_context LIMIT 12').all<{ symbol: string }>().catch(() => ({ results: [] })),
      db.prepare('SELECT symbol FROM trading_positions WHERE account_id = ?').bind(account.id).all<{ symbol: string }>(),
    ]);
    const merged = [
      ...DEFAULT_TRADING_UNIVERSE,
      ...(held.results ?? []).map((r) => String(r.symbol).toUpperCase()).filter((s) => /^[A-Z]{1,5}$/.test(s)),
      ...(openPos.results ?? []).map((r) => String(r.symbol).toUpperCase()),
    ];
    universe = [...new Set(merged)].slice(0, 24);
  }

  // Ensure SPY benchmark bars first so every stock gets beta-adjusted relative strength
  await ensureBarsFresh(db, 'SPY', nowMs, { fetchMissing: options.fetchMissing, fetcher: options.fetcher });

  const markResult = await markPortfolioAndSettle(db, { nowMs, fetchMissing: options.fetchMissing, fetcher: options.fetcher });
  const predictions: Array<StockMovementPrediction & { id: string; stored: boolean }> = [];
  for (const sym of universe) {
    predictions.push(await predictForSymbol(db, sym, {
      horizon,
      nowMs,
      readOnly: false,
      fetchMissing: options.fetchMissing,
      fetcher: options.fetcher,
    }));
  }

  const ranked = [...predictions].sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1));
  const executedOrders: Array<{ symbol: string; side: string; shares: number; fill_price: number; reason: string }> = [];
  const freshAccount = await ensureAccount(db, nowMs);

  if (options.autoTrade !== false && freshAccount.auto_trade_enabled && !freshAccount.halted) {
    const openPosRows = await db.prepare('SELECT symbol, side FROM trading_positions WHERE account_id = ?')
      .bind(freshAccount.id).all<{ symbol: string; side: 'long' | 'short' }>();
    const openMap = new Map((openPosRows.results ?? []).map((r) => [r.symbol, r.side]));
    const eq = markResult.snapshot.equityUsd;

    for (const p of ranked) {
      if (p.dataStatus === 'stale' || p.dataStatus === 'unavailable') continue;
      if (p.action !== 'BUY' && !(p.action === 'SHORT' && allowShort)) continue;
      if (openMap.has(p.symbol)) continue;
      if (!(p.suggestedPositionPct > 0)) continue;

      const targetNotional = r2(Math.min(eq * freshAccount.max_position_pct, eq * p.suggestedPositionPct));
      if (targetNotional < 100) continue;

      try {
        const res = await placePaperOrder(db, {
          symbol: p.symbol,
          side: p.action === 'BUY' ? 'buy' : 'short',
          notional_usd: targetNotional,
          reference_price: p.baselinePrice ?? undefined,
          stop_loss_price: p.stopLossPrice,
          take_profit_price: p.takeProfitPrice,
          target_exit_session: p.targetSession,
          source: 'auto_signal',
          prediction_id: p.id,
          reason: p.rationale,
          nowMs,
        });
        openMap.set(p.symbol, p.action === 'BUY' ? 'long' : 'short');
        executedOrders.push({
          symbol: p.symbol,
          side: res.order.side,
          shares: res.order.filled_shares,
          fill_price: res.order.fill_price,
          reason: p.rationale,
        });
      } catch {
        // Respect cash/exposure caps gracefully and continue scanning
      }
    }
  }

  return {
    as_of: new Date(nowMs).toISOString(),
    horizon,
    scanned: universe.length,
    signals: ranked,
    executed_orders: executedOrders,
    mark_and_settle: markResult,
  };
}

// ---------------------------------------------------------------------------
// Walk-Forward Backtest & Portfolio Read APIs
// ---------------------------------------------------------------------------

export async function runSymbolBacktest(
  db: DB,
  input: {
    symbol: string;
    horizon?: TradingHorizon;
    initial_capital_usd?: number;
    slippage_bps?: number;
    max_position_pct?: number;
    allow_short?: boolean;
    nowMs?: number;
    fetchMissing?: boolean;
    fetcher?: BarFetcher;
  },
): Promise<BacktestResult> {
  const symbol = cleanTradingSymbol(input.symbol);
  const horizon = cleanHorizon(input.horizon, '5d');
  const nowMs = input.nowMs ?? Date.now();

  const [bars, spyBars, news] = await Promise.all([
    ensureBarsFresh(db, symbol, nowMs, { fetchMissing: input.fetchMissing !== false, fetcher: input.fetcher, minBars: 120, range: '2y' }),
    symbol === 'SPY'
      ? Promise.resolve([] as DailyBar[])
      : ensureBarsFresh(db, 'SPY', nowMs, { fetchMissing: input.fetchMissing !== false, fetcher: input.fetcher, minBars: 120, range: '2y' }),
    loadTickerNewsSignals(db, symbol, nowMs),
  ]);

  try {
    return runWalkForwardBacktest({
      symbol,
      bars,
      benchmarkBars: symbol === 'SPY' ? bars : spyBars,
      news,
      horizon,
      initialCapitalUsd: input.initial_capital_usd,
      slippageBps: input.slippage_bps,
      maxPositionPct: input.max_position_pct,
      allowShort: input.allow_short,
    });
  } catch (err) {
    throw new TradingError(err instanceof Error ? err.message : 'Backtest failed', 422);
  }
}

export async function resetPaperAccount(
  db: DB,
  options: { starting_cash_usd?: number; nowMs?: number } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const starting = typeof options.starting_cash_usd === 'number' && Number.isFinite(options.starting_cash_usd) && options.starting_cash_usd >= 1000 && options.starting_cash_usd <= 10_000_000
    ? r2(options.starting_cash_usd)
    : 100_000;
  await ensureAccount(db, nowMs);
  await db.batch([
    db.prepare('DELETE FROM trading_positions WHERE account_id = ?').bind(DEFAULT_ACCOUNT_ID),
    db.prepare('DELETE FROM trading_orders WHERE account_id = ?').bind(DEFAULT_ACCOUNT_ID),
    db.prepare('DELETE FROM trading_equity_history WHERE account_id = ?').bind(DEFAULT_ACCOUNT_ID),
    db.prepare(
      `UPDATE trading_accounts SET starting_cash_usd = ?, cash_usd = ?, halted = 0, halt_reason = NULL, updated_at = ? WHERE id = ?`,
    ).bind(starting, starting, nowIso, DEFAULT_ACCOUNT_ID),
  ]);
  const account = await ensureAccount(db, nowMs);
  await computeEquitySnapshot(db, account, nowIso);
  return { ok: true, account };
}

export async function updateAccountSettings(
  db: DB,
  patch: {
    auto_trade_enabled?: boolean;
    halted?: boolean;
    max_position_pct?: number;
    max_gross_exposure?: number;
    slippage_bps?: number;
  },
  nowMs = Date.now(),
) {
  const account = await ensureAccount(db, nowMs);
  const autoTrade = patch.auto_trade_enabled !== undefined ? (patch.auto_trade_enabled ? 1 : 0) : account.auto_trade_enabled;
  const halted = patch.halted !== undefined ? (patch.halted ? 1 : 0) : account.halted;
  const haltReason = halted === 0 ? null : account.halt_reason;
  const maxPos = patch.max_position_pct !== undefined
    ? Math.max(0.02, Math.min(0.50, patch.max_position_pct))
    : account.max_position_pct;
  const maxGross = patch.max_gross_exposure !== undefined
    ? Math.max(0.10, Math.min(2.0, patch.max_gross_exposure))
    : account.max_gross_exposure;
  const slip = patch.slippage_bps !== undefined
    ? Math.max(0, Math.min(200, patch.slippage_bps))
    : account.slippage_bps;

  await db.prepare(
    `UPDATE trading_accounts
     SET auto_trade_enabled = ?, halted = ?, halt_reason = ?, max_position_pct = ?, max_gross_exposure = ?, slippage_bps = ?, updated_at = ?
     WHERE id = ?`,
  ).bind(autoTrade, halted, haltReason, maxPos, maxGross, slip, new Date(nowMs).toISOString(), account.id).run();
  return ensureAccount(db, nowMs);
}

export async function scanTradingSignals(
  db: DB,
  options: {
    symbols?: string[];
    horizon?: TradingHorizon;
    nowMs?: number;
    fetchMissing?: boolean;
    fetcher?: BarFetcher;
  } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const horizon = cleanHorizon(options.horizon, '5d');
  const rawList = Array.isArray(options.symbols) && options.symbols.length
    ? options.symbols
    : [...DEFAULT_TRADING_UNIVERSE];
  const universe = [...new Set(rawList.map(cleanTradingSymbol))].slice(0, 20);
  const weightInfo = await loadFactorWeights(db, horizon);

  const signals: Array<StockMovementPrediction & { id: string; stored: boolean }> = [];
  for (const sym of universe) {
    signals.push(await predictForSymbol(db, sym, {
      horizon,
      nowMs,
      readOnly: true,
      fetchMissing: options.fetchMissing,
      fetcher: options.fetcher,
    }));
  }
  signals.sort((a, b) => {
    const rank = (act: string) => (act === 'BUY' || act === 'SHORT' ? 2 : act === 'HOLD' ? 1 : 0);
    return rank(b.action) - rank(a.action) || (b.confidence ?? -1) - (a.confidence ?? -1);
  });

  return {
    as_of: new Date(nowMs).toISOString(),
    horizon,
    scanned: universe.length,
    weights: weightInfo.weights,
    settled_count: weightInfo.settledCount,
    avg_brier: weightInfo.avgBrier,
    signals,
  };
}

export async function getTradingPortfolio(db: DB, nowMs = Date.now()) {
  const account = await readAccountReadOnly(db, nowMs);
  const [posRows, orderRows, eqRows, predRows, weightRows] = await Promise.all([
    db.prepare('SELECT * FROM trading_positions WHERE account_id = ? ORDER BY ABS(shares * last_price) DESC').bind(account.id).all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM trading_orders WHERE account_id = ? ORDER BY created_at DESC LIMIT 40').bind(account.id).all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM trading_equity_history WHERE account_id = ? ORDER BY as_of DESC LIMIT 120').bind(account.id).all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM trading_predictions ORDER BY decision_at DESC LIMIT 50').all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM trading_factor_weights').all<Record<string, unknown>>(),
  ]);

  let positionsValue = 0;
  let grossNotional = 0;
  let unrealizedPnl = 0;
  const positions = (posRows.results ?? []).map((p) => {
    const shares = Number(p.shares);
    const entry = Number(p.avg_entry_price);
    const last = Number(p.last_price);
    const side = String(p.side);
    const marketValue = r2(shares * last);
    grossNotional += marketValue;
    const unreal = side === 'long' ? r2((last - entry) * shares) : r2((entry - last) * shares);
    const unrealPct = entry > 0 ? r2((unreal / (entry * shares)) * 100) : 0;
    positionsValue += side === 'long' ? marketValue : r2(entry * shares + unreal);
    unrealizedPnl += unreal;
    return {
      symbol: String(p.symbol),
      side,
      shares,
      avg_entry_price: entry,
      last_price: last,
      last_price_at: String(p.last_price_at),
      price_status: String(p.price_status),
      market_value_usd: marketValue,
      unrealized_pnl_usd: unreal,
      unrealized_pnl_pct: unrealPct,
      stop_loss_price: p.stop_loss_price ?? null,
      take_profit_price: p.take_profit_price ?? null,
      target_exit_session: p.target_exit_session ?? null,
      opened_at: String(p.opened_at),
      rationale: String(p.rationale ?? ''),
    };
  });

  const orders = orderRows.results ?? [];
  const closedOrders = orders.filter((o) => o.status === 'filled' && typeof o.realized_pnl_usd === 'number');
  const realizedRow = await db.prepare(
    "SELECT COALESCE(SUM(realized_pnl_usd), 0) AS total, COUNT(*) AS closed_n, SUM(CASE WHEN realized_pnl_usd > 0 THEN 1 ELSE 0 END) AS wins, COALESCE(SUM(CASE WHEN realized_pnl_usd > 0 THEN realized_pnl_usd ELSE 0 END), 0) AS gross_win, COALESCE(SUM(CASE WHEN realized_pnl_usd < 0 THEN ABS(realized_pnl_usd) ELSE 0 END), 0) AS gross_loss FROM trading_orders WHERE account_id = ? AND status = 'filled' AND realized_pnl_usd IS NOT NULL",
  ).bind(account.id).first<{ total: number; closed_n: number; wins: number; gross_win: number; gross_loss: number }>();

  const realizedPnl = r2(Number(realizedRow?.total ?? 0));
  const closedCount = Number(realizedRow?.closed_n ?? 0);
  const wins = Number(realizedRow?.wins ?? 0);
  const grossWin = Number(realizedRow?.gross_win ?? 0);
  const grossLoss = Number(realizedRow?.gross_loss ?? 0);

  const equityUsd = r2(account.cash_usd + positionsValue);
  const totalReturnPct = account.starting_cash_usd > 0 ? r2(((equityUsd - account.starting_cash_usd) / account.starting_cash_usd) * 100) : 0;
  const grossExposurePct = equityUsd > 0 ? r2((grossNotional / equityUsd) * 100) : 0;

  // Compute prediction scorecard per horizon
  const preds = predRows.results ?? [];
  const scorecard: Record<string, { total: number; settled: number; directional_settled: number; hit_rate_pct: number | null; avg_brier: number | null }> = {};
  for (const h of TRADING_HORIZONS) {
    const subset = preds.filter((r) => r.horizon === h);
    const settled = subset.filter((r) => r.settled_at !== null);
    const dir = settled.filter((r) => r.hit !== null);
    const hits = dir.filter((r) => Number(r.hit) === 1).length;
    const briers = settled.map((r) => Number(r.brier_score)).filter(Number.isFinite);
    scorecard[h] = {
      total: subset.length,
      settled: settled.length,
      directional_settled: dir.length,
      hit_rate_pct: dir.length > 0 ? r2((hits / dir.length) * 100) : null,
      avg_brier: briers.length > 0 ? r4(briers.reduce((a, b) => a + b, 0) / briers.length) : null,
    };
  }

  const factorWeights: Record<string, Record<FactorName, number>> = {};
  for (const h of TRADING_HORIZONS) factorWeights[h] = defaultFactorWeights(h);
  for (const w of weightRows.results ?? []) {
    try { factorWeights[String(w.horizon)] = JSON.parse(String(w.weights_json)); } catch { /* default */ }
  }

  return {
    as_of: new Date(nowMs).toISOString(),
    account: {
      id: account.id,
      name: account.name,
      starting_cash_usd: account.starting_cash_usd,
      cash_usd: r2(account.cash_usd),
      max_position_pct: account.max_position_pct,
      max_gross_exposure: account.max_gross_exposure,
      daily_loss_limit_pct: account.daily_loss_limit_pct,
      max_drawdown_pct: account.max_drawdown_pct,
      slippage_bps: account.slippage_bps,
      auto_trade_enabled: Boolean(account.auto_trade_enabled),
      halted: Boolean(account.halted),
      halt_reason: account.halt_reason,
    },
    summary: {
      equity_usd: equityUsd,
      cash_usd: r2(account.cash_usd),
      positions_value_usd: r2(positionsValue),
      total_return_pct: totalReturnPct,
      unrealized_pnl_usd: r2(unrealizedPnl),
      realized_pnl_usd: realizedPnl,
      gross_exposure_pct: grossExposurePct,
      open_positions: positions.length,
      closed_trades: closedCount,
      win_rate_pct: closedCount > 0 ? r2((wins / closedCount) * 100) : null,
      profit_factor: grossLoss > 0 ? r2(grossWin / grossLoss) : grossWin > 0 ? 99 : null,
      recent_closed_count: closedOrders.length,
    },
    positions,
    recent_orders: orders,
    equity_curve: [...(eqRows.results ?? [])].reverse().map((r) => ({
      as_of: String(r.as_of),
      equity_usd: Number(r.equity_usd),
      cash_usd: Number(r.cash_usd),
      unrealized_pnl_usd: Number(r.unrealized_pnl_usd),
      realized_pnl_usd: Number(r.realized_pnl_usd),
    })),
    recent_predictions: preds.slice(0, 30).map((r) => ({
      id: String(r.id),
      symbol: String(r.symbol),
      horizon: String(r.horizon),
      decision_at: String(r.decision_at),
      target_session: String(r.target_session),
      baseline_price: r.baseline_price,
      baseline_date: r.baseline_date,
      data_status: String(r.data_status),
      action: String(r.action),
      prob_up: r.prob_up,
      expected_return_pct: r.expected_return_pct,
      q10_pct: r.q10_pct,
      q50_pct: r.q50_pct,
      q90_pct: r.q90_pct,
      confidence: r.confidence,
      stop_loss_price: r.stop_loss_price,
      take_profit_price: r.take_profit_price,
      rationale: String(r.rationale),
      settled_at: r.settled_at,
      actual_return_pct: r.actual_return_pct,
      hit: r.hit == null ? null : Boolean(r.hit),
      brier_score: r.brier_score,
      factors: (() => { try { return JSON.parse(String(r.factors_json)); } catch { return []; } })(),
    })),
    scorecard,
    factor_weights: factorWeights,
    universe: [...DEFAULT_TRADING_UNIVERSE],
  };
}
