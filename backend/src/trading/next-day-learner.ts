import { nyDate, nyParts } from '../quant/calendar';
import { impactChannels } from '../market-pulse';
import { priceAt, type IntradayBar, type IntradayLoader } from './intraday';
import { storyTone } from './story-text';

// An hourly learner for SPY and QQQ. Each finished hour becomes a lesson: every story and market move known at the start,
// and what index futures did next. Weights are replayed from the saved lessons, so a retry or restart cannot double-count one.
const HOUR = 3_600_000;
export const FUTURES: Record<string, string> = { SPY: 'ES=F', QQQ: 'NQ=F' };
const MARKETS: Record<string, string> = {
  'ES=F': 'S&P 500 futures', 'NQ=F': 'Nasdaq futures', 'RTY=F': 'Small-company futures', 'CL=F': 'Oil', 'ZN=F': 'Treasury futures', 'GC=F': 'Gold',
  'HG=F': 'Copper', 'BTC-USD': 'Bitcoin', 'JPY=X': 'Dollar against the yen', 'DX-Y.NYB': 'US dollar', '^VIX': 'VIX',
};
const TOPICS = ['results', 'company-outlook', 'market-analysis', 'geopolitical-security', 'us-market-movers', 'credit-and-banking', 'tariffs', 'ai-and-antitrust', 'dealmaking'];
const STORY_FEATURES = [...impactChannels.map((c) => `ai:${c}`), 'ai:all', ...TOPICS.map((t) => `tone:${t}`), 'tone:other', 'tone:all', 'count'];
const PRICE_FEATURES = Object.keys(MARKETS).flatMap((s) => [`1h:${s}`, `6h:${s}`]);
const FEATURES = [...STORY_FEATURES, ...PRICE_FEATURES], STORIES = STORY_FEATURES.length;
const SIZE: Record<string, number> = { minor: 0.5, moderate: 1, major: 2 };

// Chosen by replaying Oct 13 to Dec 22, 2026 in time order; faster learning or lighter shrinkage forecast worse.
const STORY_RIDGE = 2000, PRICE_RIDGE = 5000, MEMORY_HOURS = 230, WARM_UP = 100, MAX_LESSONS = 2000;
const STORY_WINDOW_MS = 3 * HOUR, HISTORY_DAYS = 75;

export interface ReadStory { id: string; title: string; source: string; at: number; clock: number; parts: Array<[feature: number, weight: number]>; direction: number }
export interface Lesson { at: string; features: Record<string, number>; move: number }
export interface Learned { lessons: number; through: string | null; weights: number[]; mean: number[]; sd: number[]; storyTrust: number; priceTrust: number; usual: Array<number | null>; gainPct: number | null }
export interface LearnedMove { status: 'learning' | 'warming_up' | 'behind' | 'unavailable'; lessons: number; through: string | null; read: number; stories: number; markets: number; closed: boolean; missingMarkets: number; storyTrust: number; marketTrust: number; gainPct: number | null; top: Array<{ story: ReadStory; effect: number }> }

const STALE_MS = 30 * 60_000;
const ago = (bars: IntradayBar[], at: number) => priceAt(bars, at, STALE_MS);

/** Hours index futures have been open, so weekend stories still count in full when trading resumes on Sunday evening. */
export function tradingClock(ms: number): number {
  const parts = nyParts(ms), days = Math.floor(Date.parse(nyDate(ms)) / 86_400_000) + 4;
  const minutes = days * 1440 + (Number(parts.hour) % 24) * 60 + Number(parts.minute) - 1080, week = Math.floor(minutes / 10_080), into = minutes - week * 10_080;
  const session = Math.floor(into / 1440);
  return (week * 6900 + (session >= 5 ? 6900 : session * 1380 + Math.min(1380, into - session * 1440))) / 60;
}

const hourOf = (ms: number) => Number(nyParts(ms).hour) % 24;
const clamp = (v: number, limit: number) => Math.max(-limit, Math.min(limit, v));
const feature = new Map(FEATURES.map((name, i) => [name, i]));

/** Every story that was fresh when it arrived. Nothing is visible before it was received, or classified for the AI reading. */
export async function readStories(db: D1Database, fromMs: number, toMs: number): Promise<ReadStory[]> {
  const from = new Date(fromMs).toISOString(), to = new Date(toMs).toISOString(), out: ReadStory[] = [];
  const [stories, impacts] = await Promise.all([
    db.prepare('SELECT id, title, source, published_at, received_at, tags FROM stories WHERE retracted_at IS NULL AND received_at > ? AND received_at <= ?').bind(from, to).all<Record<string, string>>(),
    db.prepare('SELECT id, title, source, published_at, received_at, classified_at, direction, channel, size, confidence FROM pulse_impacts WHERE classified_at > ? AND classified_at <= ? AND received_at <= ?').bind(from, to, to)
      .all<{ id: string; title: string; source: string; published_at: string; received_at: string; classified_at: string; direction: number; channel: string; size: string; confidence: number }>(),
  ]);
  const add = (row: { id: string; title: string; source: string; published_at: string }, at: number, direction: number, parts: ReadStory['parts']) => {
    if (at - Date.parse(row.published_at) < STORY_WINDOW_MS) out.push({ id: row.id, title: row.title, source: row.source, at, clock: tradingClock(at), parts, direction });
  };
  for (const row of stories.results) {
    const tags = JSON.parse(row.tags) as string[], tone = storyTone(row.title), topics = TOPICS.filter((t) => tags.includes(t));
    add(row as never, Date.parse(row.received_at), tone, [[feature.get('count')!, 1], ...(tone ? [...(topics.length ? topics : ['other']).map((t): [number, number] => [feature.get(`tone:${t}`)!, tone]), [feature.get('tone:all')!, tone] as [number, number]] : [])]);
  }
  for (const row of impacts.results) {
    const weight = row.direction * (SIZE[row.size] ?? 1) * row.confidence;
    add(row, Math.max(Date.parse(row.received_at), Date.parse(row.classified_at)), row.direction, [[feature.get(`ai:${row.channel}`)!, weight], [feature.get('ai:all')!, weight]].filter(([f]) => f !== undefined) as ReadStory['parts']);
  }
  return out.sort((a, b) => a.at - b.at);
}

/** A story's pull halves with every hour of trading. */
const fade = (story: ReadStory, clock: number) => 0.5 ** Math.max(0, clock - story.clock);

function featuresAt(stories: ReadStory[], markets: Map<string, IntradayBar[]>, at: number): Array<number | null> {
  const values: Array<number | null> = FEATURES.map((_, i) => (i < STORIES ? 0 : null)), clock = tradingClock(at);
  for (const story of stories) {
    if (story.at > at || clock - story.clock > 8) continue;
    const pull = fade(story, clock);
    for (const [f, weight] of story.parts) values[f] = values[f]! + pull * weight;
  }
  Object.keys(MARKETS).forEach((symbol, i) => {
    const series = markets.get(symbol), now = series && ago(series, at);
    if (!now) return;
    [HOUR, 6 * HOUR].forEach((back, j) => { const before = ago(series, at - back); if (before) values[STORIES + i * 2 + j] = Math.log(now / before); });
  });
  return values;
}

function solve(matrix: number[][], rhs: number[]): number[] {
  const a = matrix.map((row, i) => [...row, rhs[i]]), n = rhs.length;
  for (let i = 0; i < n; i++) {
    for (let k = i + 1; k < n; k++) {
      const factor = a[k][i] / a[i][i];
      if (factor) for (let j = i; j <= n; j++) a[k][j] -= factor * a[i][j];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let sum = a[i][n]; for (let j = i + 1; j < n; j++) sum -= a[i][j] * x[j]; x[i] = sum / a[i][i]; }
  return x;
}

/** Predicts each hour from the lessons before it, then learns from it. Recent hours count more; stories and markets each start at no weight and earn it by having helped lately. */
export function replayLessons(lessons: Lesson[]): Learned {
  const n = FEATURES.length, ridge = FEATURES.map((_, i) => (i < STORIES ? STORY_RIDGE : PRICE_RIDGE)), keep = 0.5 ** (1 / MEMORY_HOURS);
  const a: number[][] = ridge.map((r, i) => ridge.map((_, j) => (i === j ? r : 0))), b = new Array<number>(n).fill(0);
  const count = new Array<number>(n).fill(0), mean = new Array<number>(n).fill(0), square = new Array<number>(n).fill(0), byHour: number[][] = Array.from({ length: 24 }, () => []);
  const usual = (hour: number) => { const m = byHour[hour].slice(-20); return m.length >= 5 ? Math.sqrt(m.reduce((s, v) => s + v * v, 0) / m.length) : null; };
  const spread = () => square.map((s, i) => (count[i] >= 24 ? Math.sqrt(s / (count[i] - 1)) : 0));
  let storyEdge = 0, priceEdge = 0, weights = new Array<number>(n).fill(0), used = 0, miss = 0, missWithout = 0;
  // No influence until its own forecasts, each made before the hour it is judged on, have beaten no change; none again once they stop.
  const trust = (edge: number) => Math.max(0, 2 / (1 + Math.exp(-edge)) - 1);
  for (const lesson of lessons) {
    const hour = hourOf(Date.parse(lesson.at)), size = usual(hour), x = FEATURES.map((f, i) => lesson.features[f] ?? (i < STORIES ? 0 : null));
    if (size) {
      const sd = spread(), z = x.map((v, i) => (v === null || !(sd[i] > 1e-9) ? 0 : clamp((v - mean[i]) / sd[i], 4))), y = clamp(lesson.move / size, 5);
      if (used >= WARM_UP) {
        weights = solve(a, b);
        const story = z.reduce((s, v, i) => (i < STORIES ? s + v * weights[i] : s), 0), price = z.reduce((s, v, i) => (i >= STORIES ? s + v * weights[i] : s), 0);
        const guess = trust(storyEdge) * story + trust(priceEdge) * price;
        miss += (y - guess) ** 2; missWithout += y * y;
        storyEdge = keep * storyEdge + (y * y - (y - story) ** 2) / 3.2;
        priceEdge = keep * priceEdge + (y * y - (y - price) ** 2) / 3.2;
      }
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) a[i][j] = keep * a[i][j] + (i === j ? (1 - keep) * ridge[i] : 0) + z[i] * z[j];
        b[i] = keep * b[i] + z[i] * y;
      }
      used++;
    }
    x.forEach((v, i) => { if (v === null) return; const d = v - mean[i]; count[i]++; mean[i] += d / count[i]; square[i] += d * (v - mean[i]); });
    byHour[hour].push(lesson.move);
  }
  return { lessons: used, through: lessons.at(-1)?.at ?? null, weights: used >= WARM_UP ? solve(a, b) : weights, mean, sd: spread(), storyTrust: trust(storyEdge), priceTrust: trust(priceEdge),
    usual: byHour.map((_, h) => usual(h)), gainPct: missWithout ? (1 - miss / missWithout) * 100 : null };
}

const replays = new Map<string, Learned>();
async function learned(db: D1Database, symbol: string, nowMs: number): Promise<Learned> {
  const known = new Date(nowMs - HOUR).toISOString();
  const head = await db.prepare('SELECT COUNT(*) AS n, MAX(at) AS at FROM next_day_lessons WHERE symbol = ? AND at <= ?').bind(symbol, known).first<{ n: number; at: string | null }>();
  const key = `${symbol}:${head?.n}:${head?.at}`, hit = replays.get(key);
  if (hit) return hit;
  const { results } = await db.prepare('SELECT at, features_json, move FROM next_day_lessons WHERE symbol = ? AND at <= ? ORDER BY at DESC LIMIT ?').bind(symbol, known, MAX_LESSONS).all<{ at: string; features_json: string; move: number }>();
  const state = replayLessons(results.reverse().map((r) => ({ at: r.at, move: r.move, features: JSON.parse(r.features_json) })));
  for (const old of replays.keys()) if (old.startsWith(`${symbol}:`)) replays.delete(old);
  replays.set(key, state);
  return state;
}

const loadMarkets = async (load: IntradayLoader, range: '5d' | '60d') => new Map(await Promise.all(Object.keys(MARKETS).map(async (s) => [s, await load(s, range).then((d) => d.bars, () => [] as IntradayBar[])] as const)));

/** What the lessons so far say about the move from now to the target close, in log terms. */
export async function learnedMove(db: D1Database, symbol: string, nowMs: number, targetClose: number, load: IntradayLoader): Promise<LearnedMove> {
  const none: LearnedMove = { status: 'unavailable', lessons: 0, through: null, read: 0, stories: 0, markets: 0, closed: false, missingMarkets: 0, storyTrust: 0, marketTrust: 0, gainPct: null, top: [] };
  try {
    const [state, stories, markets] = await Promise.all([learned(db, symbol, nowMs), readStories(db, nowMs - 80 * HOUR, nowMs), loadMarkets(load, '5d')]);
    const x = featuresAt(stories, markets, nowMs), clock = tradingClock(nowMs), left = Math.max(0, tradingClock(targetClose) - clock);
    // Futures pause from 5 to 6 PM and over weekends, when old prices are expected.
    const closed = tradingClock(nowMs) === tradingClock(nowMs - 5 * 60_000);
    const base = { ...none, closed, lessons: state.lessons, through: state.through, gainPct: state.gainPct, storyTrust: state.storyTrust, marketTrust: state.priceTrust,
      read: new Set(stories.filter((s) => s.parts.some(([f]) => f === feature.get('count'))).filter((s) => s.at > nowMs - 24 * HOUR).map((s) => s.id)).size,
      missingMarkets: closed ? 0 : Object.keys(MARKETS).filter((s) => !ago(markets.get(s)!, nowMs)).length };
    if (state.lessons < WARM_UP) return { ...base, status: 'warming_up' };
    const sizes: number[] = [];
    for (let t = nowMs; sizes.length < Math.min(8, left) && t < targetClose; t += HOUR) { const size = tradingClock(t + HOUR) > tradingClock(t) ? state.usual[hourOf(t)] : null; if (size) sizes.push(size); }
    // Stories fade by half each hour, so their pull on later hours shrinks the same way. A market move only informs the next hour.
    const reach = sizes.reduce((sum, size, h) => sum + size * 0.5 ** h, 0) * Math.min(1, left), z = x.map((v, i) => (v === null || !(state.sd[i] > 1e-9) ? 0 : (v - state.mean[i]) / state.sd[i]));
    const story = z.reduce((s, v, i) => (i < STORIES ? s + clamp(v, 4) * state.weights[i] : s), 0), price = z.reduce((s, v, i) => (i >= STORIES ? s + clamp(v, 4) * state.weights[i] : s), 0);
    const effects = stories.filter((s) => clock - s.clock <= 8).map((s) => ({ story: s, effect: reach * state.storyTrust * fade(s, clock) * s.parts.reduce((sum, [f, w]) => sum + (state.sd[f] > 1e-9 ? w * state.weights[f] / state.sd[f] : 0), 0) }));
    return { ...base, status: tradingClock(nowMs) - tradingClock(Date.parse(state.through!)) > 6 ? 'behind' : 'learning', stories: reach * state.storyTrust * story, markets: (sizes[0] ?? 0) * Math.min(1, left) * state.priceTrust * price,
      top: effects.sort((p, q) => Math.abs(q.effect) - Math.abs(p.effect)).slice(0, 8) };
  } catch {
    return none;
  }
}

/** Saves a lesson for every finished hour that has none, going back as far as five-minute prices exist. */
export async function saveLessons(db: D1Database, nowMs: number, load: IntradayLoader): Promise<Record<string, number>> {
  const saved: Record<string, number> = {}, oldest = nowMs - HISTORY_DAYS * 24 * HOUR;
  const last = await Promise.all(Object.keys(FUTURES).map(async (s) => Date.parse((await db.prepare('SELECT MAX(at) AS at FROM next_day_lessons WHERE symbol = ?').bind(s).first<{ at: string | null }>())?.at ?? '') || oldest));
  const from = Math.max(oldest, Math.min(...last)), end = Math.floor(nowMs / HOUR) * HOUR - HOUR;
  if (end <= from) return saved;
  const markets = await loadMarkets(load, nowMs - from > 4 * 24 * HOUR ? '60d' : '5d'), stories = await readStories(db, from - 80 * HOUR, end), now = new Date(nowMs).toISOString();
  let first = 0;
  for (const [k, symbol] of Object.keys(FUTURES).entries()) {
    const series = markets.get(FUTURES[symbol])!, writes: D1PreparedStatement[] = [];
    first = 0;
    for (let at = Math.ceil((last[k] + 1) / HOUR) * HOUR; at <= end; at += HOUR) {
      const before = ago(series, at), after = ago(series, at + HOUR), clock = tradingClock(at);
      // A price that has not updated in the hour is a closed market, not a flat one.
      if (!before || !after || tradingClock(at + HOUR) - clock < 1) continue;
      while (first < stories.length && clock - stories[first].clock > 8) first++;
      const x = featuresAt(stories.slice(first), markets, at);
      writes.push(db.prepare('INSERT INTO next_day_lessons (symbol, at, features_json, move, learned_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(symbol, new Date(at).toISOString(), JSON.stringify(Object.fromEntries(x.flatMap((v, i) => (v ? [[FEATURES[i], Number(v.toPrecision(6))]] : i < STORIES ? [] : v === 0 ? [[FEATURES[i], 0]] : [])))), Math.log(after / before), now));
    }
    for (let i = 0; i < writes.length; i += 100) await db.batch(writes.slice(i, i + 100));
    saved[symbol] = writes.length;
  }
  return saved;
}
