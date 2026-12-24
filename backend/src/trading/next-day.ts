import { nyDate, nyParts, priorTradingSession } from '../quant/calendar';
import { nextSession, sessionFor } from '../forecast';
import { quote as liveQuote, type Quote } from '../quotes';
import { cleanTradingSymbol, DEFAULT_TRADING_UNIVERSE, fetchYahooDailyBars, loadDailyBars, type BarFetcher } from './engine';
import type { DailyBar } from './predictor';
import { yahooIntraday, type IntradayLoader } from './intraday';
import { learnedMove, type LearnedMove } from './next-day-learner';
import { decode, EARNINGS, storyIsAbout, storyTone } from './story-text';
import { nextDayModel } from './next-day-model';
import { loadCalendar, loadMarket, loadMarketNews, loadRecorded, yahooCloses, type Calendar, type ClosesLoader, type ComingUp, type MarketRead, type NextDayInput, type WatchedMarket } from './next-day-inputs';

export type NextDayPhase = 'session' | 'post' | 'pre';
interface PhaseModel {
  scale: number; earnings: number; move: number; session: number; low: number; high: number; q80Earnings: number | null; tDf: number; tScale: number;
  tested: { days: number; coverage: number; earningsCoverage: number | null; earningsCases: number };
}
interface GroupModel { vol: number[]; vix: number[]; ownVol: number[]; volMeans: number[]; vixMeans: number[]; phases: Record<NextDayPhase, PhaseModel> }
interface IndexModel extends GroupModel { fed: number; jobs: number; fedCoverage: number; usual: Record<string, { since: number; drift: Record<'post' | 'pre', number>; upRate: Record<'post' | 'pre', number> }>; watch: WatchedMarket[] }
export interface NextDayModel { version: string; newsFrom: string; fittedThrough: string; stock: GroupModel; index: IndexModel }

export interface NextDayStory { id: string; title: string; source: string; at: string; earnings: boolean }
export interface NextDayNews { status: 'ok' | 'stale' | 'unavailable'; newestAt: string | null; stories: NextDayStory[]; tone: number | null; negative?: number }

export interface NextDayForecast {
  symbol: string;
  name: string | null;
  status: 'ok' | 'partial' | 'unavailable';
  notes: string[];
  forecast_at: string;
  phase: NextDayPhase;
  target_session: string;
  baseline: { kind: 'last_close' | 'current_price'; price: number; session: string; at: string } | null;
  current: { price: number; change_pct: number; at: string; session: 'regular' | 'pre' | 'post' | 'overnight' } | null;
  expected: { price: number; change_pct: number } | null;
  range80: { low: number; high: number; low_pct: number; high_pct: number } | null;
  usual_range80: { low_pct: number; high_pct: number } | null;
  prob_up: number | null;
  news: { status: NextDayNews['status']; newest_at: string | null; since: string; earnings: boolean; count: number | null; stories: NextDayStory[] };
  inputs: NextDayInput[];
  coming_up: ComingUp[];
  learning: { status: LearnedMove['status']; hours: number; through: string | null; stories_read: number; stories_pct: number; markets_pct: number; stories_weight: number; markets_weight: number; error_change_pct: number | null; stories: Array<{ id: string; title: string; source: string; at: string; effect_pct: number }> } | null;
  tested: { days: number; coverage: number; closes_only: boolean };
  model_version: string;
}

type QuoteLoader = (symbol: string) => Promise<Omit<Quote, 'match'> | null>;
export interface NextDayOptions { nowMs?: number; fetcher?: BarFetcher; quoter?: QuoteLoader; reportDate?: (symbol: string) => Promise<number | null>; closes?: ClosesLoader; intraday?: IntradayLoader }

const INDEX = new Set(['SPY', 'QQQ']);
const NEWS_STALE_MS = 6 * 3_600_000;
const QUOTE_STALE_MS = 25 * 60_000;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;
const pct = (log: number) => (Math.exp(log) - 1) * 100;

export function nextDayTiming(nowMs: number) {
  const today = nyDate(nowMs), current = sessionFor(today), { hour } = nyParts(nowMs);
  if (current && nowMs >= current.open && nowMs < current.close) {
    return { phase: 'session' as const, last: priorTradingSession(today), target: nextSession(today), remaining: (current.close - nowMs) / (current.close - current.open) };
  }
  if (current && nowMs < current.open) {
    return { phase: Number(hour) >= 7 ? 'pre' as const : 'post' as const, last: priorTradingSession(today), target: { date: today, ...current }, remaining: 0 };
  }
  return { phase: 'post' as const, last: current ? { date: today, ...current } : priorTradingSession(today), target: nextSession(today), remaining: 0 };
}

function studentCdf(x: number, df: number): number {
  const density = (v: number) => (1 + v * v / df) ** (-(df + 1) / 2);
  const area = (to: number) => {
    const n = 400, h = to / n;
    let sum = density(0) + density(to);
    for (let i = 1; i < n; i++) sum += density(i * h) * (i % 2 ? 4 : 2);
    return sum * h / 3;
  };
  const half = area(200 / Math.sqrt(df));
  return 0.5 + Math.sign(x) * Math.min(0.5, 0.5 * area(Math.min(Math.abs(x), 200 / Math.sqrt(df))) / half);
}

function studentQuantile(p: number, df: number): number {
  let low = -20, high = 20;
  for (let i = 0; i < 50; i++) { const mid = (low + high) / 2; if (studentCdf(mid, df) < p) low = mid; else high = mid; }
  return (low + high) / 2;
}

const dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i], 0);

/** Usual size of a daily move, from past prices and what options traders expect. Without the VIX it falls back to past prices alone. */
function volatility(bars: DailyBar[], vix: number[] | null, group: GroupModel) {
  if (bars.length < 61) return null;
  const rms = (values: number[]) => Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
  const recent = bars.slice(-61);
  const returns = recent.slice(1).map((b, i) => Math.log(b.close / recent[i].close));
  const ranges = recent.slice(1).map((b) => Math.log(b.high / b.low) / (2 * Math.sqrt(Math.LN2)));
  const terms = [rms(returns.slice(-5)), rms(returns.slice(-20)), rms(returns), rms(ranges.slice(-5)), rms(ranges.slice(-20))].map((v) => Math.log(Math.max(v, 0.002)));
  const [base, ...weights] = vix ? group.vol : group.ownVol;
  const value = Math.exp(base + dot(weights, terms) + (vix ? dot(group.vix, vix) : 0));
  // Each part's effect is measured against an average day.
  const against = (w: number[], x: number[], mean: number[]) => pct(dot(w, x) - dot(w, mean));
  return Number.isFinite(value) ? { value, daily: rms(returns.slice(-20)) * 100, ownEffect: against(weights, terms, group.volMeans), vixEffect: vix ? against(group.vix, vix, group.vixMeans) : null } : null;
}

const shortDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/**
 * The live price sets the centre because it already contains the news. Only what has forecast days it was not fitted to may
 * shift it: for SPY and QQQ the usual daily drift, plus stories and live markets by as much as the learner has earned. Past
 * swings, the VIX, earnings news and Fed or jobs days set the width. Everything else is recorded with no weight.
 */
export function buildNextDayForecast(input: { symbol: string; bars: DailyBar[]; quote: Omit<Quote, 'match'> | null; news: NextDayNews; market: MarketRead; calendar?: Calendar | null; recorded?: NextDayInput[]; learned?: LearnedMove | null; misses?: Misses; reportsAt?: number | null | 'unknown'; nowMs: number }): NextDayForecast {
  const { symbol, quote, news, market, calendar, nowMs, learned = null, misses = NO_MISSES } = input;
  const timing = nextDayTiming(nowMs), { phase, last, target } = timing;
  const index = INDEX.has(symbol) ? nextDayModel.index : null, group = index ?? nextDayModel.stock, model = group.phases[phase];
  const notes: string[] = [];
  const earnings = news.stories.some((s) => s.earnings);
  const base: NextDayForecast = {
    symbol, name: quote?.name ?? null, status: 'unavailable', notes, forecast_at: new Date(nowMs).toISOString(), phase, target_session: target.date,
    baseline: null, current: null, expected: null, range80: null, usual_range80: null, prob_up: null,
    news: { status: news.status, newest_at: news.newestAt, since: new Date(last.close).toISOString(), earnings, count: news.status === 'unavailable' ? null : news.stories.length, stories: news.stories.slice(0, 5) },
    inputs: [], coming_up: calendar?.comingUp ?? [],
    learning: learned && {
      status: learned.status, hours: learned.lessons, through: learned.through, stories_read: learned.read, stories_pct: r4(pct(learned.stories)), markets_pct: r4(pct(learned.markets)),
      stories_weight: r2(learned.storyTrust), markets_weight: r2(learned.marketTrust),
      error_change_pct: learned.gainPct === null ? null : r2(-learned.gainPct),
      stories: learned.top.map(({ story, effect }) => ({ id: story.id, title: decode(story.title), source: story.source, at: new Date(story.at).toISOString(), effect_pct: r4(pct(effect)) })),
    },
    // The long index history has closing prices only, so the live-price adjustment is not part of that test.
    tested: { days: model.tested.days, coverage: model.tested.coverage, closes_only: !!index }, model_version: nextDayModel.version,
  };

  // A bar fetched before its session closed holds a partial day.
  const bars = input.bars.filter((b) => b.sessionDate <= last.date && (b.sessionDate < last.date || (b.fetchedAtMs ?? 0) >= last.close));
  const lastBar = bars.at(-1);
  if (!lastBar || lastBar.sessionDate !== last.date) {
    notes.push(`The ${shortDay(last.date)} closing price isn't available.`);
    return base;
  }
  const swings = volatility(bars, market.vix, group);
  if (!swings) {
    notes.push('Needs at least 61 sessions of price history.');
    return base;
  }
  const vol = swings.value;

  const quoteAt = quote ? Date.parse(quote.time) : NaN;
  let anchor = lastBar.close, move = 0, unchanged = false;
  if (phase === 'session') {
    if (!quote || !(nowMs - quoteAt <= QUOTE_STALE_MS) || quoteAt > nowMs + 60_000) {
      notes.push('No current price, so there is nothing to forecast from.');
      return base;
    }
    anchor = quote.price;
    base.baseline = { kind: 'current_price', price: r4(anchor), session: nyDate(nowMs), at: quote.time };
    base.current = { price: r4(anchor), change_pct: r2((anchor / lastBar.close - 1) * 100), at: quote.time, session: 'regular' };
  } else {
    base.baseline = { kind: 'last_close', price: r4(anchor), session: last.date, at: new Date(last.close).toISOString() };
    const ext = quote?.extended, extAt = ext ? Date.parse(ext.time) : NaN;
    const usable = !!ext && ext.price > 0 && extAt > last.close && extAt <= nowMs + 60_000 && (phase === 'post' || nyDate(extAt) === target.date);
    // The quote's own close must match the bar, or a split or stale quote would show up as a move.
    if (usable && Math.abs(quote!.price / lastBar.close - 1) < 0.005) {
      move = Math.log(ext!.price / lastBar.close);
      base.current = { price: r4(ext!.price), change_pct: r2(pct(move)), at: ext!.time, session: ext!.session };
    } else if (phase === 'pre') {
      notes.push('No pre-market trade yet, so this starts from the last close.');
    } else if (!quote || Math.abs(quote.price / lastBar.close - 1) >= 0.005) {
      notes.push('No after-hours price available, so this starts from the last close.');
    } else {
      // The quote omits an extended price that equals the close.
      unchanged = true;
    }
  }

  if (index) {
    if (news.status !== 'ok') notes.push(`Market headlines ${news.status === 'stale' ? 'have not updated recently' : "couldn't be loaded"}. They are missing from this estimate.`);
    if (!calendar) notes.push("Couldn't check the economic calendar. If a Fed decision or jobs report is due, this range is too narrow.");
    else if (calendar.fed) notes.push(`The Fed announces rates before this close. On past Fed days, only ${Math.round(index.fedCoverage * 100)}% of closes landed inside the range.`);
  } else if (news.status === 'unavailable') notes.push("Couldn't check the news. If the company just reported, this range is too narrow.");
  else if (news.status === 'stale') notes.push('News has not updated recently. A new earnings report may be missing from this range.');
  if (learned?.status === 'unavailable') notes.push("Couldn't load what past stories and prices taught this forecast, so today's stories are left out.");
  else if (learned?.status === 'behind') notes.push(`Learning from stories stopped ${shortDay(nyDate(Date.parse(learned.through!)))}, so newer results are not reflected.`);
  if (!market.vix) notes.push('Options-market data is unavailable, so the range uses past prices only.');
  // Before the report is out there is no story to widen the range, and the fitted range does not cover it.
  const reportDay = typeof input.reportsAt === 'number' ? nyDate(input.reportsAt) : null;
  const reportDue = !earnings && reportDay !== null && reportDay >= (phase === 'session' ? nyDate(nowMs) : last.date) && reportDay <= target.date;
  if (reportDue) notes.push(`Reports earnings ${reportDay === nyDate(nowMs) ? 'today' : `on ${shortDay(reportDay!)}`}. The move could be much larger than this range.`);
  else if (input.reportsAt === 'unknown') notes.push("Couldn't check whether earnings are due before this close.");

  const event = index && calendar ? (calendar.fed ? index.fed : calendar.jobs ? index.jobs : 1) : 1;
  const scaleFor = (withEarnings: boolean) => vol * Math.exp(model.scale + (withEarnings ? model.earnings : 0) + model.move * Math.min(5, Math.abs(move / vol))) * Math.sqrt(1 + model.session * timing.remaining);
  const usualScale = scaleFor(false), usual = index?.usual[symbol], span = phase === 'pre' ? 'pre' as const : 'post' as const, drift = usual?.drift[span] ?? 0;
  const center = move + drift + (learned ? learned.stories + learned.markets : 0), scale = scaleFor(earnings) * event * misses.factor;
  const stretch = earnings && model.q80Earnings !== null ? model.q80Earnings / model.high : 1;
  const low = center + scale * model.low * stretch, high = center + scale * model.high * stretch;
  base.expected = { price: r2(anchor * Math.exp(center)), change_pct: r2(pct(center)) };
  base.range80 = { low: r2(anchor * Math.exp(low)), high: r2(anchor * Math.exp(high)), low_pct: r2(pct(low)), high_pct: r2(pct(high)) };
  base.usual_range80 = { low_pct: r2(pct(center + usualScale * model.low)), high_pct: r2(pct(center + usualScale * model.high)) };
  // For SPY and QQQ only a live price move shifts the chance away from how often they close higher.
  base.prob_up = r4(usual ? studentCdf(studentQuantile(usual.upRate[span], model.tDf) + move / (scale * model.tScale), model.tDf) : studentCdf(center / (scale * model.tScale), model.tDf));
  if (earnings && model.tested.earningsCoverage !== null) base.tested = { ...base.tested, coverage: model.tested.earningsCoverage };

  const at = new Date(last.close).toISOString(), widen = (factor: number) => r2((factor - 1) * 100), add = (i: NextDayInput) => base.inputs.push(i);
  if (phase !== 'session') {
    const name = { pre: 'Pre-market price', post: 'After-hours price', overnight: 'Overnight price', regular: 'Current price' }[base.current?.session ?? phase];
    add({ id: 'price', group: 'estimate', label: name, reading: base.current ? `$${base.current.price.toFixed(2)}` : unchanged ? 'Same as the close' : 'Unavailable', value: base.current || unchanged ? r4(move) : null, effect_pct: base.current || unchanged ? r4(pct(move)) : null, at: base.current?.at ?? null });
  }
  if (usual) add({ id: 'drift', group: 'estimate', label: phase === 'pre' ? 'Typical day from the open' : 'Typical day', reading: `Middle of every day since ${usual.since}`, value: drift, effect_pct: r4(pct(drift)), at: null });
  if (learned && learned.status !== 'unavailable') {
    const warming = learned.status === 'warming_up';
    add({ id: 'stories', group: 'estimate', label: 'Stories', reading: warming ? 'Still learning' : `${learned.read.toLocaleString('en-US')} read in the past day`, value: warming ? null : learned.read, effect_pct: warming ? null : r4(pct(learned.stories)), at: learned.through });
    add({ id: 'live', group: 'estimate', label: 'Live market moves', reading: warming ? 'Still learning' : learned.closed ? 'Futures are closed' : learned.missingMarkets ? `${11 - learned.missingMarkets} of 11 markets, past 6 hours` : '11 markets, past 6 hours', value: warming ? null : 11 - learned.missingMarkets, effect_pct: warming ? null : r4(pct(learned.markets)), at: learned.through });
  }
  add({ id: 'vix', group: 'range', label: 'What options traders expect', reading: market.vix ? market.vixReading ?? '' : 'Unavailable', value: market.vix ? r4(market.vix[0]) : null, effect_pct: swings.vixEffect === null ? null : r2(swings.vixEffect), at: market.vix ? at : null });
  add({ id: 'swings', group: 'range', label: 'Recent daily moves', reading: `${swings.daily.toFixed(1)}% a day over 20 days`, value: r4(swings.daily), effect_pct: r2(swings.ownEffect), at });
  if (misses.closes) add({ id: 'misses', group: 'range', label: 'Past forecasts', reading: `${misses.inside} of ${misses.closes} closes inside the range`, value: r4(misses.factor), effect_pct: widen(misses.factor), at: misses.through });
  if (calendar?.fed) add({ id: 'fed', group: 'range', label: 'Fed decision', reading: 'Before this close', value: 1, effect_pct: widen(event), at: null });
  else if (calendar?.jobs) add({ id: 'jobs', group: 'range', label: 'Jobs report', reading: 'Before this close', value: 1, effect_pct: widen(event), at: null });
  if (earnings) add({ id: 'earnings', group: 'range', label: 'Earnings news', reading: 'Since the last close', value: 1, effect_pct: widen((high - low) / (usualScale * (model.high - model.low))), at: null });
  const count = news.stories.length;
  if (!index) add({ id: 'headlines', group: 'recorded', label: 'Company headlines', value: news.status === 'unavailable' ? null : news.tone, effect_pct: null, at: news.newestAt,
    reading: news.status === 'unavailable' ? 'Unavailable' : `${count || 'None'} since the close${news.status === 'stale' ? ', not up to date' : ''}` });
  base.inputs.push(...input.recorded ?? []);
  for (const w of market.watched) add({ id: `market:${w.market.symbol}`, group: 'recorded', label: w.market.label, reading: w.reading, value: w.score === null ? null : r4(w.score), effect_pct: null, at: w.date });
  base.status = news.status !== 'ok' || !market.vix || (index && (!calendar || learned?.status === 'unavailable' || learned?.status === 'behind' || (learned?.missingMarkets ?? 0) > 2)) || reportDue || input.reportsAt === 'unknown' || (phase !== 'session' && !base.current && !unchanged) ? 'partial' : 'ok';
  return base;
}

interface Misses { factor: number; closes: number; inside: number; through: string | null }
const NO_MISSES: Misses = { factor: 1, closes: 0, inside: 0, through: null };
const MISS_STEP = 0.04;

/** Each close outside the saved range widens the next one a little and each close inside narrows it, settling where 80% land inside. Stocks share one factor, moved once per session. */
async function loadMisses(db: D1Database, symbol: string, nowMs: number): Promise<Misses> {
  const index = INDEX.has(symbol);
  const { results } = await db.prepare(`SELECT target_session, AVG(actual_pct < low_pct OR actual_pct > high_pct) AS missed, COUNT(*) AS n, MAX(settled_at) AS at FROM next_day_forecasts
    WHERE phase = 'post' AND actual_pct IS NOT NULL AND settled_at <= ? AND target_session > ? AND ${index ? 'symbol = ?' : "symbol NOT IN ('SPY', 'QQQ') AND ? != ''"} GROUP BY target_session ORDER BY target_session`)
    .bind(new Date(nowMs).toISOString(), nextDayModel.fittedThrough, symbol).all<{ target_session: string; missed: number; n: number; at: string }>();
  const log = results.reduce((sum, r) => Math.max(-0.35, Math.min(0.35, sum + MISS_STEP * (r.missed - 0.2))), 0), closes = results.reduce((sum, r) => sum + r.n, 0);
  return { factor: Math.exp(log), closes, inside: Math.round(closes - results.reduce((sum, r) => sum + r.missed * r.n, 0)), through: results.at(-1)?.at ?? null };
}

async function loadNews(db: D1Database, symbol: string, name: string | null, sinceMs: number, nowMs: number): Promise<NextDayNews> {
  try {
    const now = new Date(nowMs).toISOString();
    const newest = await db.prepare('SELECT MAX(received_at) AS at FROM stories WHERE received_at <= ?').bind(now).first<{ at: string | null }>();
    const { results } = await db.prepare(`SELECT id, title, summary, source, published_at, received_at, tickers FROM stories
      WHERE retracted_at IS NULL AND received_at <= ? AND published_at <= ? AND (received_at > ? OR published_at > ?)
        AND EXISTS (SELECT 1 FROM json_each(stories.tickers) WHERE upper(value) = ?)
      ORDER BY published_at DESC LIMIT 200`).bind(now, now, new Date(sinceMs).toISOString(), new Date(sinceMs).toISOString(), symbol).all<Record<string, string>>();
    const stories: NextDayStory[] = [];
    let tone = 0;
    for (const row of results) {
      const title = decode(row.title ?? ''), at = Math.max(Date.parse(row.published_at), Date.parse(row.received_at));
      if (!(at > sinceMs && at <= nowMs) || (JSON.parse(row.tickers) as string[]).length > 4) continue;
      if (!storyIsAbout(symbol, name, `${title} ${decode((row.summary ?? '').slice(0, 400))}`)) continue;
      tone += storyTone(title);
      stories.push({ id: row.id, title, source: row.source, at: new Date(at).toISOString(), earnings: EARNINGS.test(title) });
    }
    stories.sort((a, b) => Number(b.earnings) - Number(a.earnings) || b.at.localeCompare(a.at));
    const newestAt = newest?.at ?? null;
    return { status: newestAt && nowMs - Date.parse(newestAt) <= NEWS_STALE_MS ? 'ok' : 'stale', newestAt, stories, tone: stories.length ? r4(tone / stories.length) : null };
  } catch {
    return { status: 'unavailable', newestAt: null, stories: [], tone: null };
  }
}

async function completedBars(db: D1Database, symbol: string, last: { date: string; close: number }, nowMs: number, fetcher: BarFetcher): Promise<DailyBar[]> {
  const complete = (b: DailyBar) => b.sessionDate < last.date || (b.sessionDate === last.date && (b.fetchedAtMs ?? 0) >= last.close);
  const stored = (await loadDailyBars(db, symbol, 120).catch(() => [] as DailyBar[])).filter(complete);
  if (stored.length >= 61 && stored.at(-1)!.sessionDate === last.date) return stored;
  // One provider response keeps every close on the same split basis, so it replaces the stored series instead of merging with it.
  const fresh = await fetcher(symbol, '1y').catch(() => []);
  const bars = fresh.map((b): DailyBar => ({ symbol, sessionDate: b.session_date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? null,
    observedAtMs: Date.parse(b.observed_at ?? ''), fetchedAtMs: b.fetched_at ? Date.parse(b.fetched_at) : nowMs })).filter(complete);
  return bars.length ? bars.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate)) : stored;
}

async function forecastWithNews(db: D1Database, rawSymbol: string, options: NextDayOptions) {
  const symbol = cleanTradingSymbol(rawSymbol), nowMs = options.nowMs ?? Date.now(), { last, target } = nextDayTiming(nowMs), index = INDEX.has(symbol);
  const [quote, bars, reportsAt] = await Promise.all([
    (options.quoter ?? liveQuote)(symbol).catch(() => null),
    completedBars(db, symbol, last, nowMs, options.fetcher ?? fetchYahooDailyBars),
    options.reportDate && !index ? options.reportDate(symbol).catch(() => 'unknown' as const) : null,
  ]);
  const [news, market, calendar, recorded, learned, misses] = await Promise.all([
    index ? loadMarketNews(db, last.close, nowMs, NEWS_STALE_MS) : loadNews(db, symbol, quote?.name ?? null, last.close, nowMs),
    loadMarket(symbol, bars.filter((b) => b.sessionDate <= last.date), index ? nextDayModel.index.watch : [], options.closes ?? yahooCloses, options.intraday ?? yahooIntraday, last),
    index ? loadCalendar(db, nowMs, target) : undefined,
    index ? loadRecorded(db, symbol, last.date, nowMs) : [],
    index ? learnedMove(db, symbol, nowMs, target.close, options.intraday ?? yahooIntraday) : null,
    loadMisses(db, symbol, nowMs).catch(() => NO_MISSES),
  ]);
  return { forecast: buildNextDayForecast({ symbol, bars, quote, news, market, calendar, recorded, learned, misses, reportsAt, nowMs }), news };
}

export async function nextDayForecast(db: D1Database, symbol: string, options: NextDayOptions = {}): Promise<NextDayForecast> {
  return (await forecastWithNews(db, symbol, options)).forecast;
}

async function reportingToday(db: D1Database, sinceMs: number, nowMs: number): Promise<string[]> {
  const { results } = await db.prepare(`SELECT title, tickers FROM stories WHERE retracted_at IS NULL AND received_at > ? AND received_at <= ? AND tickers != '[]' ORDER BY received_at DESC LIMIT 1000`)
    .bind(new Date(sinceMs).toISOString(), new Date(nowMs).toISOString()).all<{ title: string; tickers: string }>();
  const symbols = results.filter((r) => EARNINGS.test(r.title)).flatMap((r) => { const t = JSON.parse(r.tickers) as string[]; return t.length <= 2 ? t : []; });
  return [...new Set(symbols)].filter((s) => /^[A-Z]{1,5}(-[AB])?$/.test(s)).slice(0, 25);
}

export async function runNextDay(db: D1Database, options: NextDayOptions & { symbols?: string[] } = {}) {
  const nowMs = options.nowMs ?? Date.now(), timing = nextDayTiming(nowMs);
  const settled = await settleNextDay(db, options);
  if (timing.phase === 'session') return { phase: timing.phase, target_session: timing.target.date, saved: [], skipped: [], settled };
  const symbols = options.symbols?.length ? options.symbols.map(cleanTradingSymbol) : [...DEFAULT_TRADING_UNIVERSE, ...await reportingToday(db, timing.last.close, nowMs)];
  const saved: string[] = [], skipped: Array<{ symbol: string; reason: string }> = [];
  for (const symbol of [...new Set(symbols)].slice(0, 40)) {
    const { forecast: f, news } = await forecastWithNews(db, symbol, { ...options, nowMs });
    if (f.status === 'unavailable' || !f.baseline || !f.expected || !f.range80 || !f.usual_range80 || f.prob_up === null) {
      skipped.push({ symbol, reason: f.notes[0] ?? 'Unavailable' });
      continue;
    }
    const result = await db.prepare(`INSERT INTO next_day_forecasts (id,symbol,target_session,phase,forecast_at,model_version,status,baseline_session,baseline_price,current_price,current_at,
      expected_pct,low_pct,high_pct,plain_low_pct,plain_high_pct,prob_up,earnings,story_count,news_tone,stories_json,inputs_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(symbol,target_session,phase) DO NOTHING`)
      .bind(`next_${symbol}_${f.target_session}_${f.phase}`, symbol, f.target_session, f.phase, f.forecast_at, f.model_version, f.status, f.baseline.session, f.baseline.price, f.current?.price ?? null, f.current?.at ?? null,
        f.expected.change_pct, f.range80.low_pct, f.range80.high_pct, f.usual_range80.low_pct, f.usual_range80.high_pct, f.prob_up, f.news.earnings ? 1 : 0, f.news.count, news.tone, JSON.stringify(f.news.stories), JSON.stringify(f.inputs)).run();
    if (result.meta.changes > 0) saved.push(symbol);
    else skipped.push({ symbol, reason: 'Already saved' });
  }
  return { phase: timing.phase, target_session: timing.target.date, saved, skipped, settled };
}

export async function settleNextDay(db: D1Database, options: NextDayOptions = {}) {
  const nowMs = options.nowMs ?? Date.now(), today = nyDate(nowMs);
  const { results } = await db.prepare('SELECT id, symbol, target_session, baseline_session, baseline_price FROM next_day_forecasts WHERE settled_at IS NULL AND target_session <= ? ORDER BY target_session LIMIT 400')
    .bind(today).all<{ id: string; symbol: string; target_session: string; baseline_session: string; baseline_price: number }>();
  // Yahoo can revise the closing print for a few minutes after the bell.
  const due = results.filter((r) => nowMs >= sessionFor(r.target_session)!.close + 20 * 60_000);
  let settled = 0, voided = 0;
  for (const symbol of new Set(due.map((r) => r.symbol))) {
    const bars = await (options.fetcher ?? fetchYahooDailyBars)(symbol, '1y').catch(() => []);
    const close = new Map(bars.map((b) => [b.session_date, b.close]));
    for (const row of due.filter((r) => r.symbol === symbol)) {
      const from = close.get(row.baseline_session), to = close.get(row.target_session);
      if (!from || !to) continue;
      const rebased = Math.abs(from / row.baseline_price - 1) > 0.005;
      await db.prepare('UPDATE next_day_forecasts SET settled_at=?, close_price=?, actual_pct=?, void_reason=? WHERE id=? AND settled_at IS NULL')
        .bind(new Date(nowMs).toISOString(), to, rebased ? null : r4((to / from - 1) * 100), rebased ? 'Price history was adjusted after the forecast' : null, row.id).run();
      if (rebased) voided++; else settled++;
    }
  }
  return { settled, voided, waiting: due.length - settled - voided };
}

interface ScoredRow { target_session: string; phase: string; expected_pct: number; low_pct: number; high_pct: number; plain_low_pct: number; plain_high_pct: number; prob_up: number; earnings: number; news_tone: number | null; current_price: number | null; baseline_price: number; actual_pct: number }

export async function nextDayScorecard(db: D1Database) {
  const { results } = await db.prepare('SELECT * FROM next_day_forecasts WHERE actual_pct IS NOT NULL ORDER BY target_session DESC LIMIT 5000').all<ScoredRow>();
  const pending = await db.prepare('SELECT COUNT(*) AS n FROM next_day_forecasts WHERE settled_at IS NULL').first<{ n: number }>();
  const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const penalty = (low: number, high: number, actual: number) => high - low + 10 * (Math.max(0, low - actual) + Math.max(0, actual - high));
  const score = (rows: ScoredRow[]) => {
    const round = (v: number | null) => v === null ? null : r4(v);
    return {
      forecasts: rows.length, sessions: new Set(rows.map((r) => r.target_session)).size,
      coverage: round(mean(rows.map((r) => Number(r.actual_pct >= r.low_pct && r.actual_pct <= r.high_pct)))),
      average_miss_pct: round(mean(rows.map((r) => Math.abs(r.actual_pct - r.expected_pct)))),
      average_miss_no_change_pct: round(mean(rows.map((r) => Math.abs(r.actual_pct)))),
      range_score: round(mean(rows.map((r) => penalty(r.low_pct, r.high_pct, r.actual_pct)))),
      range_score_without_news: round(mean(rows.map((r) => penalty(r.plain_low_pct, r.plain_high_pct, r.actual_pct)))),
      brier: round(mean(rows.map((r) => (r.prob_up - Number(r.actual_pct > 0)) ** 2))),
    };
  };
  // Does tone say anything about the move left after the live price? One value per session, so a busy news day counts once.
  const byDay = new Map<string, number[]>();
  for (const r of results) {
    if (!r.news_tone || r.current_price === null) continue;
    const left = r.actual_pct - (r.current_price / r.baseline_price - 1) * 100;
    byDay.set(r.target_session, [...byDay.get(r.target_session) ?? [], Math.sign(r.news_tone) * left]);
  }
  const daily = [...byDay.values()].map((v) => mean(v)!), average = mean(daily);
  const spread = daily.length > 1 ? Math.sqrt(daily.reduce((s, v) => s + (v - average!) ** 2, 0) / (daily.length - 1)) : 0;
  const t = spread > 0 ? average! / (spread / Math.sqrt(daily.length)) : null;
  const all = score(results);
  return {
    as_of: new Date().toISOString(), model_version: nextDayModel.version, minimum_sessions: 30, judgeable: all.sessions >= 30, pending: pending?.n ?? 0,
    all, after_close: score(results.filter((r) => r.phase === 'post')), before_open: score(results.filter((r) => r.phase === 'pre')), earnings: score(results.filter((r) => r.earnings === 1)),
    news_tone: { sessions: daily.length, average_edge_pct: average === null ? null : r4(average), t: t === null ? null : r2(t), used: false },
  };
}
