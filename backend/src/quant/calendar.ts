import { nextSession, sessionFor } from '../forecast';

export type QuantHorizon = '1d' | '1w' | '1m';
export const QUANT_HORIZONS: readonly QuantHorizon[] = ['1d', '1w', '1m'];
export const HORIZON_TRADING_DAYS: Record<QuantHorizon, number> = { '1d': 1, '1w': 5, '1m': 21 };

export const CASH_SETTLED_SYMBOLS = new Set(['SPX', 'XSP', 'NDX', 'RUT']);
export const DEFAULT_UNIVERSE = ['SPY', 'QQQ', 'IWM', 'SPX', 'XSP'] as const;

const NY_ZONE = 'America/New_York';
const DAY_MS = 86_400_000;
const nyDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: NY_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const nyPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: NY_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function nyDate(ts: number): string {
  return nyDateFmt.format(new Date(ts));
}

export function nyParts(ts: number) {
  return Object.fromEntries(nyPartsFmt.formatToParts(new Date(ts)).map(p => [p.type, p.value]));
}

export function priorTradingSession(date: string): { date: string; open: number; close: number } {
  let d = new Date(`${date}T12:00:00Z`);
  for (let i = 0; i < 14; i++) {
    d = new Date(+d - DAY_MS);
    const candidate = d.toISOString().slice(0, 10);
    const s = sessionFor(candidate);
    if (s) return { date: candidate, ...s };
  }
  throw new Error(`Unable to resolve prior NYSE session before ${date}`);
}

export function addTradingSessions(fromDate: string, tradingDays: number): { date: string; open: number; close: number } {
  if (!Number.isInteger(tradingDays) || tradingDays < 0) throw new Error('tradingDays must be a non-negative integer');
  let currentDate = fromDate;
  let current = sessionFor(currentDate);
  if (tradingDays === 0) {
    if (current) return { date: currentDate, ...current };
    return nextSession(currentDate);
  }
  let cursor = { date: currentDate, open: current?.open ?? 0, close: current?.close ?? 0 };
  for (let i = 0; i < tradingDays; i++) {
    cursor = nextSession(cursor.date);
  }
  return cursor;
}

export function subtractTradingSessions(fromDate: string, tradingDays: number): { date: string; open: number; close: number } {
  if (!Number.isInteger(tradingDays) || tradingDays < 0) throw new Error('tradingDays must be a non-negative integer');
  const current = sessionFor(fromDate);
  if (tradingDays === 0) {
    if (current) return { date: fromDate, ...current };
    return priorTradingSession(fromDate);
  }
  let cursor = current ? { date: fromDate, ...current } : priorTradingSession(fromDate);
  const steps = current ? tradingDays : tradingDays - 1;
  for (let i = 0; i < steps; i++) {
    cursor = priorTradingSession(cursor.date);
  }
  return cursor;
}

export function settlementStyleFor(symbol: string): 'cash' | 'physical' {
  return CASH_SETTLED_SYMBOLS.has(symbol.toUpperCase()) ? 'cash' : 'physical';
}

/**
 * 1DTE entry window: 30 to 15 minutes before cash close (15:30–15:45 ET on standard sessions,
 * 12:30–12:45 ET on early-close sessions such as Black Friday, July 3, Christmas Eve).
 */
export function entryWindow1DTE(now = Date.now()): {
  active: boolean;
  sessionDate: string;
  targetSession: { date: string; open: number; close: number };
  windowStart: number;
  windowEnd: number;
  isEarlyClose: boolean;
} | null {
  const today = nyDate(now);
  const s = sessionFor(today);
  if (!s) return null;
  const windowStart = s.close - 30 * 60_000;
  const windowEnd = s.close - 15 * 60_000;
  const isEarlyClose = s.close - s.open <= 4 * 3600_000;
  const targetSession = nextSession(today);
  return {
    active: now >= windowStart && now <= windowEnd,
    sessionDate: today,
    targetSession,
    windowStart,
    windowEnd,
    isEarlyClose,
  };
}

/**
 * Hard exit deadline on expiration day for physically settled ETF/equity options:
 * 30 minutes prior to close (15:30 ET standard, 12:30 ET early close) to eliminate pin risk.
 * Cash-settled index options (SPX/XSP/NDX) settle at exact close.
 */
export function exitDeadlineFor(expirationDate: string, style: 'cash' | 'physical'): number | null {
  const s = sessionFor(expirationDate);
  if (!s) return null;
  return style === 'cash' ? s.close : s.close - 30 * 60_000;
}

export type FreshnessStatus = 'ok' | 'closed' | 'stale' | 'future' | 'unavailable';

/**
 * Evaluates temporal validity of an observation against the NYSE calendar.
 * Never treats a future timestamp as valid; distinguishes closed-session end-of-day data from stale intraday data.
 */
export function observationFreshness(observedMs: number, now = Date.now(), maxIntradayAgeMs = 10 * 60_000): FreshnessStatus {
  if (!Number.isFinite(observedMs)) return 'unavailable';
  if (observedMs > now + 60_000) return 'future';
  const today = nyDate(now);
  const s = sessionFor(today);
  if (s && now >= s.open && now < s.close) {
    return now - observedMs <= maxIntradayAgeMs && observedMs >= s.open - 5 * 60_000 ? 'ok' : 'stale';
  }
  const latestClosed = s && now >= s.close ? { date: today, ...s } : priorTradingSession(today);
  if (observedMs >= latestClosed.close - 15 * 60_000) return 'closed';
  return 'stale';
}

export interface TimestampedObservation<T> {
  source: string;
  observedAtMs: number;
  fetchedAtMs: number;
  value: T;
}

/**
 * Selects the newest temporally valid observation across multiple providers
 * (e.g. Yahoo vs Massive), rather than blindly preferring a fixed provider order.
 */
export function selectNewestValid<T>(
  candidates: TimestampedObservation<T>[],
  now = Date.now(),
  maxIntradayAgeMs = 10 * 60_000,
): (TimestampedObservation<T> & { status: FreshnessStatus }) | null {
  const scored = candidates
    .map(c => ({ ...c, status: observationFreshness(c.observedAtMs, now, maxIntradayAgeMs) }))
    .filter(c => c.status === 'ok' || c.status === 'closed');
  if (!scored.length) return null;
  scored.sort((a, b) => b.observedAtMs - a.observedAtMs || b.fetchedAtMs - a.fetchedAtMs);
  return scored[0];
}
