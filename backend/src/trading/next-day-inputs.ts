import { nyDate } from '../quant/calendar';
import { bellwethers } from '../market-pulse';
import type { DailyBar } from './predictor';
import { priceAt, type IntradayLoader } from './intraday';
import type { NextDayNews, NextDayStory } from './next-day';

/** `effect_pct` moves the estimate for `estimate` inputs and widens or narrows the range for `range` inputs. Null means it is recorded but not used. */
export interface NextDayInput { id: string; group: 'estimate' | 'range' | 'recorded'; label: string; reading: string; value: number | null; effect_pct: number | null; at: string | null }
export interface WatchedMarket { symbol: string; label: string; sessions: number }
export interface ComingUp { at: string; title: string }
export type Closes = Map<string, number>;
export type ClosesLoader = (symbol: string) => Promise<Closes>;
export interface MarketRead { vix: [number, number, number] | null; vixReading: string | null; watched: Array<{ market: WatchedMarket; score: number | null; reading: string; date: string | null }> }

const CLOSES_TTL_MS = 10 * 60_000;
const memo = new Map<string, { at: number; closes: Closes }>();
const day = 86_400_000;
const signed = (v: number, places = 1, unit = '%') => { const text = Math.abs(v).toFixed(places); return `${Number(text) === 0 ? '' : v > 0 ? '+' : '−'}${text}${unit}`; };

/** Daily closes keyed by the exchange's own date, so Tokyo's close lands on the day it happened there. */
export async function yahooCloses(symbol: string): Promise<Closes> {
  const hit = memo.get(symbol);
  if (hit && Date.now() - hit.at < CLOSES_TTL_MS) return hit.closes;
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=6mo&interval=1d&includePrePost=false`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Newswire/1.0)', Accept: 'application/json' }, signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Yahoo ${res.status}`);
  const chart = ((await res.json()) as { chart?: { result?: Array<{ meta?: { exchangeTimezoneName?: string }; timestamp?: number[]; indicators?: { quote?: Array<{ close?: (number | null)[] }> } }> } }).chart?.result?.[0];
  const local = new Intl.DateTimeFormat('en-CA', { timeZone: chart?.meta?.exchangeTimezoneName ?? 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
  const closes: Closes = new Map();
  (chart?.timestamp ?? []).forEach((stamp, i) => {
    const close = chart?.indicators?.quote?.[0]?.close?.[i];
    if (typeof close === 'number' && close > 0) closes.set(local.format(stamp * 1000), close);
  });
  if (!closes.size) throw new Error(`No closes for ${symbol}`);
  memo.set(symbol, { at: Date.now(), closes });
  return closes;
}

/** The value known on each session, carried over holidays for up to five days. */
function aligned(closes: Closes, sessions: string[]): Array<{ value: number; date: string } | null> {
  const dates = [...closes.keys()].sort();
  let i = -1;
  return sessions.map((session) => {
    while (i + 1 < dates.length && dates[i + 1] <= session) i++;
    return i >= 0 && Date.parse(session) - Date.parse(dates[i]) <= 5 * day ? { value: closes.get(dates[i])!, date: dates[i] } : null;
  });
}

/** The move over `sessions`, in units of its own usual size over the 60 sessions before it. */
function watchedMove(closes: Closes, sessions: string[], market: WatchedMarket): { score: number | null; reading: string; date: string } | null {
  const points = aligned(closes, sessions).slice(-Math.max(62, market.sessions + 1));
  if (points.length < 62 || points.some((p) => !p)) return null;
  const values = points.map((p) => p!.value), logs = values.map(Math.log), steps = logs.slice(1).map((v, i) => v - logs[i]);
  const usual = steps.slice(-61, -1), mean = usual.reduce((a, b) => a + b, 0) / usual.length;
  const sd = Math.sqrt(usual.reduce((a, b) => a + (b - mean) ** 2, 0) / (usual.length - 1));
  if (!(sd > 0)) return null;
  const session = sessions.at(-1)!, latest = points.at(-1)!.date;
  // Closed for a holiday, or the close has not been published.
  if (latest !== session) return { score: null, reading: `No ${new Date(`${session}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} close`, date: latest };
  const last = values.at(-1)!, before = values.at(-1 - market.sessions)!, over = market.sessions > 1 ? ` in ${market.sessions} days` : '';
  const reading = market.symbol === '^TNX' ? `${last.toFixed(2)}%, ${signed(last - before, 2, ' pts')}${over}` : `${signed((last / before - 1) * 100)}${over}`;
  return { score: Math.max(-5, Math.min(5, (logs.at(-1)! - logs.at(-1 - market.sessions)!) / sd / Math.sqrt(market.sessions))), reading, date: latest };
}

export async function loadMarket(symbol: string, bars: DailyBar[], markets: WatchedMarket[], load: ClosesLoader, intraday: IntradayLoader, session: { date: string; close: number }): Promise<MarketRead> {
  const sessions = bars.map((b) => b.sessionDate), last = sessions.at(-1);
  const level = symbol === 'QQQ' ? '^VXN' : '^VIX';
  const wanted = [...new Set(['^VIX', '^VIX9D', '^VIX3M', level, ...markets.map((m) => m.symbol).filter((s) => s !== 'self')])];
  const loaded = new Map(await Promise.all(wanted.map(async (s) => [s, await load(s).catch(() => null)] as const)));
  // Volatility indexes trade the same sessions as stocks, so an older value means the feed is behind.
  // Yahoo can take hours to publish their daily close, so that session's last five-minute price stands in until it does.
  const on = async (s: string) => (last && loaded.get(s)?.get(last)) || (last === session.date ? intraday(s, '5d').then((d) => priceAt(d.bars, session.close + 15 * 60_000, 30 * 60_000), () => null) : null);
  const [main, vix, nine, three] = await Promise.all([level, '^VIX', '^VIX9D', '^VIX3M'].map(on));
  const own: Closes = new Map(bars.map((b) => [b.sessionDate, b.close]));
  return {
    vix: main && vix && nine && three ? [Math.log(main / 100 / Math.sqrt(252)), Math.log(nine / vix), Math.log(vix / three)] : null,
    vixReading: main && nine ? `${level === '^VXN' ? `Nasdaq VIX ${main.toFixed(1)}, S&P` : `VIX ${main.toFixed(1)},`} 9-day ${nine.toFixed(1)}` : null,
    watched: markets.map((market) => {
      const closes = market.symbol === 'self' ? own : loaded.get(market.symbol);
      return { market, ...(closes && watchedMove(closes, sessions, market)) || { score: null, reading: 'Unavailable', date: null } };
    }),
  };
}

const SIZE: Record<string, number> = { minor: 0.5, moderate: 1, major: 2 };

/** Headlines the classifier read as likely to move the whole market, for SPY and QQQ. */
export async function loadMarketNews(db: D1Database, sinceMs: number, nowMs: number, staleMs: number): Promise<NextDayNews> {
  try {
    const now = new Date(nowMs).toISOString();
    const newest = await db.prepare('SELECT MAX(received_at) AS at FROM pulse_impacts WHERE received_at <= ?').bind(now).first<{ at: string | null }>();
    const { results } = await db.prepare('SELECT id, title, source, received_at, direction, size, confidence FROM pulse_impacts WHERE received_at > ? AND received_at <= ? ORDER BY received_at DESC LIMIT 500')
      .bind(new Date(sinceMs).toISOString(), now).all<{ id: string; title: string; source: string; received_at: string; direction: number; size: string; confidence: number }>();
    const weight = (r: { size: string; confidence: number }) => (SIZE[r.size] ?? 1) * r.confidence;
    const total = results.reduce((sum, r) => sum + weight(r), 0);
    const stories: NextDayStory[] = [...results].sort((a, b) => weight(b) - weight(a) || b.received_at.localeCompare(a.received_at)).map((r) => ({ id: r.id, title: r.title, source: r.source, at: r.received_at, earnings: false }));
    return { status: newest?.at && nowMs - Date.parse(newest.at) <= staleMs ? 'ok' : 'stale', newestAt: newest?.at ?? null, stories,
      tone: total > 0 ? Math.round(results.reduce((sum, r) => sum + r.direction * weight(r), 0) / total * 1e4) / 1e4 : null, negative: results.filter((r) => r.direction < 0).length };
  } catch {
    return { status: 'unavailable', newestAt: null, stories: [], tone: null };
  }
}

export interface Calendar { fed: boolean; jobs: boolean; comingUp: ComingUp[] }

/** Scheduled US releases and big-company reports before the target close. Null when the calendar has not been refreshed in two days. */
export async function loadCalendar(db: D1Database, nowMs: number, target: { date: string; close: number }): Promise<Calendar | null> {
  try {
    const fresh = await db.prepare('SELECT MAX(updated_at) AS at FROM econ_events').first<{ at: string | null }>();
    if (!fresh?.at || nowMs - Date.parse(fresh.at) > 2 * day) return null;
    const from = Math.min(nowMs, target.close - day);
    const { results } = await db.prepare("SELECT title, at FROM econ_events WHERE country = 'USD' AND impact = 'High' AND at > ? AND at <= ? ORDER BY at, title")
      .bind(new Date(from).toISOString(), new Date(target.close).toISOString()).all<ComingUp>();
    const due = results.filter((r) => Date.parse(r.at) > nowMs || nyDate(Date.parse(r.at)) === target.date);
    const row = await db.prepare('SELECT payload FROM bellwether_earnings WHERE id = 1').first<{ payload: string }>().catch(() => null);
    const reports = ((row ? JSON.parse(row.payload) : {}) as { events?: Array<{ symbol: string; at: string }> }).events ?? [];
    return {
      fed: due.some((r) => /^(Federal Funds Rate|FOMC Statement)$/.test(r.title)), jobs: due.some((r) => r.title === 'Non-Farm Employment Change'),
      comingUp: [...results, ...reports.map((r) => ({ at: r.at, title: `${bellwethers[r.symbol]?.name ?? r.symbol} earnings` }))]
        .filter((r) => Date.parse(r.at) > nowMs && Date.parse(r.at) <= target.close).sort((a, b) => a.at.localeCompare(b.at)).map(({ at, title }) => ({ at, title })),
    };
  } catch {
    return null;
  }
}

/** Readings kept with each forecast so a later fit can test them; none has shown a next-day effect yet. */
export async function loadRecorded(db: D1Database, symbol: string, session: string, nowMs: number): Promise<NextDayInput[]> {
  const pulse = await db.prepare('SELECT score, forecast_at FROM forecasts WHERE symbol = ? AND score IS NOT NULL AND forecast_at <= ? ORDER BY forecast_at DESC LIMIT 1')
    .bind(symbol, new Date(nowMs).toISOString()).first<{ score: number; forecast_at: string }>().catch(() => null);
  const econ = await db.prepare('SELECT date, payload FROM econ_history WHERE date <= ? ORDER BY date DESC LIMIT 1').bind(nyDate(nowMs)).first<{ date: string; payload: string }>().catch(() => null);
  const inputs: NextDayInput[] = [];
  const pulseFresh = !!pulse && nowMs - Date.parse(pulse.forecast_at) <= 4 * day;
  inputs.push({ id: 'pulse', group: 'recorded', label: 'Market Pulse score', reading: pulseFresh ? `${Math.round(pulse!.score)} of 100` : 'Unavailable', value: pulseFresh ? pulse!.score : null, effect_pct: null, at: pulse?.forecast_at ?? null });
  const number = (v: unknown) => { const m = /^-?[\d.]+/.exec(String(v ?? '').replace(/,/g, '')); return m ? Number(m[0]) : NaN; };
  const current = econ && econ.date >= session;
  const surprises = current ? (JSON.parse(econ.payload) as Array<{ label: string; actual?: string; forecast?: string }>).filter((r) => r.label.startsWith('USD ')).map((r) => number(r.actual) - number(r.forecast)).filter(Number.isFinite) : [];
  const above = surprises.filter((v) => v > 0).length, below = surprises.filter((v) => v < 0).length;
  inputs.push({ id: 'econ', group: 'recorded', label: 'Economic results', at: econ?.date ?? null, value: current ? above - below : null, effect_pct: null,
    reading: current ? (surprises.length ? `${above} above forecast, ${below} below` : 'None with a forecast') : econ ? `Not updated since ${new Date(`${econ.date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}` : 'Unavailable' });
  return inputs;
}
