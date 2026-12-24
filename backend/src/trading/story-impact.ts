import { nyDate, nyParts, priorTradingSession } from '../quant/calendar';
import { nextSession, sessionFor } from '../forecast';
import { priceAt, type Intraday, type IntradayLoader } from './intraday';
import { decode, storyIsAbout, storyTone } from './story-text';

// How far a stock may move on a story. While the market is open this is judged by what followed similar stories: replaying Oct to
// Dec 2026, the kind of event and the time of day predicted the size of a move but not its direction, so it never picks a side.
// Before the open the next-day forecast's range was the more accurate one for the same close, so that one is used.
const MINUTE = 60_000, DAY = 86_400_000;
type Stage = 'closed' | 'post' | 'pre' | 'early' | 'mid' | 'late' | 'open' | 'settled';

const KINDS: Array<[kind: string, label: string, pattern: RegExp]> = [
  ['recap', 'Price recap', /\bwhy\b.*\b(stock|shares)\b|\b(stock|shares)\b.{0,25}\b(up|down|jump|fall|fell|drop|soar|surge|slid|slump|tumbl|plung|ris|rose|climb|gain|ralli|rally|sink|pop|leap|crash|went|slip)|\bis (up|down) \d|\bmovers\b|premarket|trading (up|down)|52-week|\b(stock index(es)?|stocks|indexes)\b.{0,20}\b(fared|fall|rise|slip|climb|gain|drop|rally|slide|jump|sink)|^((?!\b(revenue|sales|profits?|earnings|EPS|income|orders|deliveries|dividend|GDP|inflation|prices|expect\w*|sees)\b).){2,45}\b((up|down) (over |more than |nearly |about |almost )?\d+(\.\d+)?%|(jump(s|ed)?|falls?|fell|drop(s|ped)?|soar(s|ed)?|surge[sd]?|slides?|slid|slump(s|ed)?|tumble[sd]?|plunge[sd]?|rises?|rose|climb(s|ed)?|gain(s|ed)?|rall(ies|ied)|sinks?|sank|pop(s|ped)?|leap(s|ed)?|crash(es|ed)?|slip(s|ped)?) ((over |more than |nearly |about |almost )?\d+(\.\d+)?%|(after|following|on|as|amid|despite)\s))/i],
  ['opinion', 'Commentary', /\b(overvalued|undervalued|fair value|valuation|should you|is it time|better buy|what to expect|preview|ahead of|here's what|could be|a look at|deep dive|price-to-|dividend stock|analysts? (say|think)|earnings call|transcript|highlights|conference|hedge funds?|(these|best|top) \w+ stocks|stocks to (buy|watch))\b/i],
  ['credit', 'Credit rating', /\b(moody['’]?s|fitch|S&P(?! ?\d))\b.{0,20}\b(cuts?|downgrade[sd]?|upgrade[sd]?|affirms?|assigns?|revises?|lower(s|ed)?|raises?|lifts?|puts?|places?)\b|\b(credit|debt|bond) ratings?\b.*\b(cut|downgrade[sd]?|upgrade[sd]?|affirmed|lowered|raised|risk|watch|outlook)\b|\b(cuts?|downgrade[sd]?|upgrade[sd]?|lower(s|ed)?)\b.*\b(credit|debt|bond) ratings?\b/i],
  ['rating', 'Analyst rating', /\b(upgrade[sd]?|downgrade[sd]?|price target|initiat(es|ed) (at|coverage|with)|overweight|underweight|outperform|buy rating|sell rating|starts? coverage)\b/i],
  ['trial', 'Drug trial or approval', /\b(FDA|EMA|phase [123I]+|clinical|trial|sNDA|BLA|NDA|topline|drug application)\b/i],
  ['guidance', 'Guidance', /\b(guidance|outlook|guides?|forecasts?|targets? .*(revenue|EPS|sales)|sees (FY|Q\d|20\d\d|revenue|sales))\b/i],
  ['earnings', 'Earnings', /\b(EPS|earnings|results|Q[1-4]|quarter(ly)?|revenue of|profit|H[12] 20)\b/i],
  ['offering', 'Share or debt sale', /\b(offering|private placement|convertible|share sale|at-the-market|registered direct|raises? \$|prices \$|notes)\b/i],
  ['return', 'Buyback or dividend', /\b(buyback|repurchase|dividend)\b/i],
  ['deal', 'Acquisition or stake', /\b(acqui\w+|merg\w+|buyout|takeover|to buy|bid|stake|divest\w*|spin-?off|tender offer|go(ing)? private|sale of)\b/i],
  ['legal', 'Legal or regulatory', /\b(lawsuits?|sue[sd]?|probe|investigat\w+|antitrust|fined?|settle\w*|subpoena|recall\w*|court|judge|jury|patent|ban(s|ned)?|regulators?)\b/i],
  ['people', 'Leadership change', /\b(appoints?|steps? down|resigns?|(names|hires|taps) .*(CEO|CFO|COO|chief|president|chair\w*|director|head)|to (the |its )?board)\b/i],
  ['contract', 'Contract or partnership', /\b(contracts?|orders?|partner\w*|agreement|collaborat\w+|awarded|selected|supply deal|teams up|deal)\b/i],
  ['people', 'Leadership change', /\b(CEO|CFO|COO|chair(man)?|steps down|resigns?|appoints?|names|hires?|board|director)\b/i],
  ['jobs', 'Job cuts', /\b(layoffs?|lay off|job cuts|workforce|jobs)\b/i],
  ['product', 'Product news', /\b(launch\w*|unveil\w*|introduc\w*|releas\w*|debuts?|announces?|expands?|opens?)\b/i],
];
const MARKET: Record<string, string> = {
  tariffs: 'Tariff news', 'geopolitical-security': 'World events', 'credit-and-banking': 'Credit and banking', 'us-market-movers': 'Market news', 'market-analysis': 'Market commentary', 'major-breaking': 'Breaking news',
};
const LABELS: Record<string, string> = { ...Object.fromEntries(KINDS.map(([k, label]) => [k, label])), other: 'Company news', ...Object.fromEntries(Object.entries(MARKET).map(([k, label]) => [`market:${k}`, label])) };
/** When a stock has several stories, the one most likely to be moving the price is judged. Recaps and commentary never are. */
const RANK = ['earnings', 'guidance', 'trial', 'deal', 'offering', 'legal', 'credit', 'rating', 'contract', 'people', 'return', 'jobs', 'product'];

export function classifyEvent(title: string): { kind: string; side: number } {
  const text = decode(title), kind = KINDS.find(([, , pattern]) => pattern.test(text))?.[0] ?? 'other';
  const beats = (text.match(/\bbeats?\b|\btops\b|\babove\b/gi) ?? []).length, misses = (text.match(/\bmiss(es)?\b|\bbelow\b|\bshort of\b/gi) ?? []).length;
  if (kind === 'earnings' && beats + misses) return { kind, side: Math.sign(beats - misses) };
  if (kind === 'rating') return { kind, side: /upgrade|outperform|overweight|buy rating|raise/i.test(text) ? 1 : /downgrade|underweight|sell|cut|lower/i.test(text) ? -1 : 0 };
  if (kind === 'credit') return { kind, side: /upgrade|raise|lift|positive/i.test(text) ? 1 : /downgrade|\bcut|lower|negative|risk|watch/i.test(text) ? -1 : 0 };
  if (kind === 'trial') return { kind, side: /approv|clear|\bmet\b|positive|success|accept|priority|breakthrough|fast track/i.test(text) ? 1 : /reject|fail|halt|hold|delay|miss|complete response/i.test(text) ? -1 : 0 };
  if (kind === 'offering') return { kind, side: -1 };
  if (kind === 'deal') return { kind, side: /to be acquired|takeover (bid|offer|interest)|receives|to go private|acquired by/i.test(text) ? 1 : 0 };
  return { kind, side: storyTone(text) };
}

interface StoryRow { id: string; title: string; summary: string; source: string; published_at: string; received_at: string; tickers: string; tags: string }
interface Target { symbol: string; kind: string; side: number }
const LISTED = /^[A-Z]{1,5}(-[AB])?$/;
/** Rating agencies are tagged on the ratings they give to other companies. */
const AGENCIES = new Set(['MCO', 'SPGI']);
const candidates = (row: StoryRow): string[] => {
  const all = [...new Set(JSON.parse(row.tickers) as string[])], rated = classifyEvent(row.title).kind === 'credit';
  return all.length > 4 ? [] : all.filter((s) => LISTED.test(s) && !(rated && AGENCIES.has(s)));
};
/** A story with no company is measured against the S&P 500 fund when its topic can move the whole market. */
function marketTarget(row: StoryRow): Target | null {
  const topic = (JSON.parse(row.tags) as string[]).find((t) => t in MARKET);
  return row.tickers === '[]' && topic ? { symbol: 'SPY', kind: `market:${topic}`, side: storyTone(row.title) } : null;
}

/** The first session whose close comes after the story reached us, and where in the trading day that was. */
function reaction(at: number) {
  const today = nyDate(at), current = sessionFor(today), session = current && at < current.close ? { date: today, ...current } : nextSession(today);
  const hour = Number(nyParts(at).hour) % 24, left = (session.close - at) / MINUTE;
  const stage: Stage = at >= session.open ? (left > 240 ? 'early' : left > 90 ? 'mid' : 'late') : session.date === today && hour >= 4 ? 'pre' : current && at >= current.close && hour < 20 ? 'post' : 'closed';
  return { session, stage };
}

/** Regular-session prices by day, and the usual size of a daily move over the 20 sessions before one. */
function sessionsOf(data: Intraday) {
  const days = new Map<string, { open: number; close: number; settled: number | null }>();
  const dated = new Map<number, string>();
  for (const bar of data.bars) {
    const hour = Math.floor(bar.start / 3_600_000), date = dated.get(hour) ?? nyDate(bar.start), session = sessionFor(date);
    dated.set(hour, date);
    if (!session || bar.start < session.open || bar.start >= session.close) continue;
    const day = days.get(date) ?? { open: bar.open, close: bar.close, settled: null };
    day.close = bar.close;
    if (bar.end <= session.open + 30 * MINUTE) day.settled = bar.close;
    days.set(date, day);
  }
  const dates = [...days.keys()].sort();
  const usual = (before: string) => {
    const closes = dates.filter((d) => d < before).slice(-21).map((d) => days.get(d)!.close), moves = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
    return moves.length >= 8 ? moves.reduce((s, v) => s + Math.abs(v), 0) / moves.length : null;
  };
  return { days, usual };
}

/** The unit moves are measured in. A stock's own recent swings are pulled toward a typical stock's 1.8%, because one big day overstates what comes next. */
const unitFor = (symbol: string, usual: number) => (symbol === 'SPY' ? usual : usual ** 0.7 * 0.018 ** 0.3);

interface Reaction { story_id: string; symbol: string; kind: string; side: number; title: string; seen_at: string; session: string; stage: Stage; usual: number; to_close: number; open_to_close: number | null; after_open_30: number | null }

/** Measures stories whose session has closed. Each run covers up to `limit` stocks, so a long backlog fills in over several runs. */
export async function saveReactions(db: D1Database, nowMs: number, load: IntradayLoader, limit = 40): Promise<{ stories: number; symbols: number; waiting: number }> {
  const oldest = nowMs - 80 * DAY, now = new Date(nowMs).toISOString();
  const { results } = await db.prepare(`SELECT id, title, substr(summary, 1, 400) AS summary, source, published_at, received_at, tickers, tags FROM stories s
    WHERE retracted_at IS NULL AND received_at > ? AND received_at <= ? AND NOT EXISTS (SELECT 1 FROM story_reactions r WHERE r.story_id = s.id) ORDER BY received_at LIMIT 30000`).bind(new Date(oldest).toISOString(), now).all<StoryRow>();
  const insert = (id: string, symbol: string, seen: string, r?: Partial<Reaction> & { since_close?: number | null; first_30?: number | null }) => db.prepare(`INSERT INTO story_reactions
    (story_id, symbol, usable, kind, side, title, seen_at, session, stage, usual, since_close, first_30, to_close, open_to_close, after_open_30, measured_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .bind(id, symbol, r?.to_close === undefined ? 0 : 1, r?.kind ?? null, r?.side ?? null, r?.title ?? null, seen, r?.session ?? null, r?.stage ?? null, r?.usual ?? null, r?.since_close ?? null, r?.first_30 ?? null, r?.to_close ?? null, r?.open_to_close ?? null, r?.after_open_30 ?? null, now);
  const writes: D1PreparedStatement[] = [], bySymbol = new Map<string, Array<{ row: StoryRow; target: Target | null; at: number }>>();
  for (const row of results) {
    const at = Date.parse(row.received_at), market = marketTarget(row), symbols = market ? ['SPY'] : candidates(row);
    if (nowMs < reaction(at).session.close + 20 * MINUTE) continue;
    // Late arrivals say nothing about how fast a story moved a price.
    if (!symbols.length || at - Date.parse(row.published_at) > DAY) { writes.push(insert(row.id, '', row.received_at)); continue; }
    for (const symbol of symbols) bySymbol.set(symbol, [...bySymbol.get(symbol) ?? [], { row, target: market, at }]);
  }
  const queue = [...bySymbol].sort((a, b) => b[1].length - a[1].length), batch = queue.slice(0, limit);
  let stories = 0;
  for (let i = 0; i < batch.length; i += 5) await Promise.all(batch.slice(i, i + 5).map(async ([symbol, items]) => {
    const data = await load(symbol, nowMs - items[0].at > 12 * DAY ? '60d' : '1mo').catch(() => null);
    if (!data) return;
    const listed = data.currency === 'USD' && (data.type === 'EQUITY' || symbol === 'SPY'), { days, usual } = sessionsOf(data);
    const last = new Map((await db.prepare('SELECT kind, MAX(seen_at) AS at FROM story_reactions WHERE symbol = ? AND kind IS NOT NULL GROUP BY kind').bind(symbol).all<{ kind: string; at: string }>()).results.map((r) => [r.kind, Date.parse(r.at)]));
    for (const { row, target, at } of items) {
      const title = decode(row.title);
      if (!listed || (!target && !storyIsAbout(symbol, data.name, `${title} ${decode(row.summary)}`))) { writes.push(insert(row.id, symbol, row.received_at)); continue; }
      const { kind, side } = target ?? classifyEvent(title), { session, stage } = reaction(at), before = last.get(kind);
      last.set(kind, at);
      const day = days.get(session.date), prior = days.get(priorTradingSession(session.date).date), swing = usual(session.date), size = swing && unitFor(symbol, swing), price = priceAt(data.bars, at);
      // A follow-up within hours is coverage of the same event, not another one.
      if (!day || !prior || !size || !price || session.close - at < 5 * MINUTE || (before && at - before < (target ? 2 : 12) * 60 * MINUTE)) { writes.push(insert(row.id, symbol, row.received_at, { kind })); continue; }
      const units = (to: number | null, from: number | null) => (to && from ? Math.log(to / from) / size : null), early = at < session.open;
      writes.push(insert(row.id, symbol, row.received_at, { kind, side, title, session: session.date, stage, usual: size, since_close: units(price, prior.close), first_30: units(priceAt(data.bars, at + 30 * MINUTE), price),
        to_close: units(day.close, price)!, open_to_close: early ? units(day.close, day.open) : null, after_open_30: early ? units(day.close, day.settled) : null }));
      stories++;
    }
  }));
  for (let i = 0; i < writes.length; i += 100) await db.batch(writes.slice(i, i + 100));
  return { stories, symbols: batch.length, waiting: Math.max(0, queue.length - batch.length) };
}

const quantile = (values: number[], p: number) => { const v = [...values].sort((a, b) => a - b), i = (v.length - 1) * p, k = Math.floor(i); return v[k] + (v[Math.min(k + 1, v.length - 1)] - v[k]) * (i - k); };
const push = (map: Map<string, number[]>, key: string, value: number) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };

/** An overnight story leaves three moves to learn from: from when it landed, from the open, and from 30 minutes after it. */
const movesOf = (r: Reaction) => ([[r.stage, r.to_close], ['open', r.open_to_close], ['settled', r.after_open_30]] as Array<[Stage, number | null]>).filter((m): m is [Stage, number] => m[1] !== null);
const OVERNIGHT = new Set<Stage>(['post', 'pre', 'closed']);

/** Size of the remaining move by event and stage, pulled toward all events at that stage until there are enough of the same kind. */
function sizes(rows: Reaction[], p: number) {
  const byStage = new Map<string, number[]>(), byBoth = new Map<string, number[]>(), byKind = new Map<string, number[]>(), base = new Map<string, number>();
  const market = (kind: string) => (kind.startsWith('market:') ? 'market/' : '');
  const each = (visit: (r: Reaction, stage: Stage, move: number) => void) => { for (const r of rows) for (const [stage, move] of movesOf(r)) visit(r, stage, move); };
  each((r, stage, move) => { push(byStage, market(r.kind) + stage, Math.abs(move)); push(byBoth, `${r.kind}/${stage}`, Math.abs(move)); });
  for (const [stage, values] of byStage) if (values.length >= 20) base.set(stage, quantile(values, p));
  each((r, stage, move) => { const b = base.get(market(r.kind) + stage); if (b && stage === r.stage) push(byKind, r.kind, Math.abs(move) / b); });
  return (kind: string, stage: Stage): number | null => {
    const b = base.get(market(kind) + stage);
    if (!b) return null;
    const same = byKind.get(kind) ?? [], exact = byBoth.get(`${kind}/${stage}`) ?? [];
    const parent = b * ((same.length ? quantile(same, p) * same.length : 0) + 30) / (same.length + 30);
    return ((exact.length ? quantile(exact, p) * exact.length : 0) + parent * 25) / (exact.length + 25);
  };
}

const IGNORED = new Set('the a an of to in on for and at as by with from is are its it after inc corp co ltd plc nyse nasdaq stock shares company'.split(' '));
const words = (title: string, symbol: string) => [...new Set((decode(title).toLowerCase().replace(/\$?[\d.,]+[mbk%]?/g, ' ').match(/[a-z]+/g) ?? []).filter((w) => w.length > 1 && !IGNORED.has(w) && w !== symbol.toLowerCase()))];

interface Memory { key: string; rows: Reaction[]; typical: ReturnType<typeof sizes>; wide: ReturnType<typeof sizes>; tested: { events: number; days: number; coverage: number } | null; idf: Map<string, number> }
let memory: Memory | null = null;

async function loadMemory(db: D1Database): Promise<Memory> {
  const head = await db.prepare('SELECT COUNT(*) AS n, MAX(session) AS at FROM story_reactions WHERE usable = 1').first<{ n: number; at: string | null }>(), key = `${head?.n}:${head?.at}`;
  if (memory?.key === key) return memory;
  const { results } = await db.prepare('SELECT story_id, symbol, kind, side, title, seen_at, session, stage, usual, to_close, open_to_close, after_open_30 FROM story_reactions WHERE usable = 1 ORDER BY session DESC LIMIT 12000').all<Reaction>();
  const rows = results.reverse(), days = [...new Set(rows.map((r) => r.session))], seen = new Map<string, number>();
  for (const r of rows) for (const w of words(r.title, r.symbol)) seen.set(w, (seen.get(w) ?? 0) + 1);
  // Every past session is predicted from earlier sessions only, for the hours when this range is the one shown.
  let inside = 0, events = 0, tested = 0;
  for (const day of days.slice(12).slice(-60)) {
    const range = sizes(rows.filter((r) => r.session < day), 0.8);
    let any = false;
    for (const r of rows) if (r.session === day) for (const [stage, move] of movesOf(r)) { const half = OVERNIGHT.has(stage) ? null : range(r.kind, stage); if (half) { events++; any = true; if (Math.abs(move) <= half) inside++; } }
    if (any) tested++;
  }
  return memory = { key, rows, typical: sizes(rows, 0.5), wide: sizes(rows, 0.8), tested: events >= 200 ? { events, days: tested, coverage: inside / events } : null, idf: new Map([...seen].map(([w, n]) => [w, Math.log(rows.length / n)])) };
}

function similar(mem: Memory, kind: string, title: string, symbol: string, skip: string) {
  const mine = words(title, symbol), weight = (w: string) => mem.idf.get(w) ?? 0, norm = (list: string[]) => Math.sqrt(list.reduce((s, w) => s + weight(w) ** 2, 0)) || 1, own = norm(mine);
  const scored = mem.rows.filter((r) => r.kind === kind && r.story_id !== skip).map((r) => { const theirs = words(r.title, r.symbol); return { r, score: mine.filter((w) => theirs.includes(w)).reduce((s, w) => s + weight(w) ** 2, 0) / own / norm(theirs) }; });
  const best = scored.filter((s) => s.score > 0.15).sort((a, b) => b.score - a.score).map((s) => s.r);
  return best.filter((r, i) => best.findIndex((b) => b.title === r.title) === i).slice(0, 3);
}

export interface StoryImpact {
  status: 'ok' | 'closed' | 'unavailable';
  note: string | null;
  story: { id: string; title: string; source: string; published_at: string; received_at: string };
  symbol: string | null;
  name: string | null;
  kind: string | null;
  label: string | null;
  as_of: string;
  session: string | null;
  price: { value: number; at: string } | null;
  /** From just before the story was published to now, or to the close once the session has ended. Null when nothing has traded since. */
  moved_pct: number | null;
  since_close_pct: number | null;
  typical_pct: number | null;
  range80: { low: number; high: number; pct: number } | null;
  /** Before the open the range is the next-day forecast's, so both always agree. */
  range_from: 'next_day_forecast' | 'similar_stories' | null;
  usual_day_pct: number | null;
  /** This kind of event's range over the range for everyday news at the same point in the day. Null until 30 past events of the kind. */
  times_everyday: number | null;
  settling: 'before_open' | 'first_30_minutes' | 'after_first_30_minutes' | null;
  similar: { count: number; higher: number; examples: Array<{ symbol: string; title: string; at: string; move_pct: number }> };
  tested: { events: number; days: number; coverage: number } | null;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const pct = (log: number) => r2((Math.exp(log) - 1) * 100);

/** The story to judge: a given one, or the most important one about a stock since its last close. */
async function findStory(db: D1Database, query: { story?: string; symbol?: string }, nowMs: number, name: string | null): Promise<StoryRow | null> {
  const fields = 'id, title, substr(summary, 1, 400) AS summary, source, published_at, received_at, tickers, tags', now = new Date(nowMs).toISOString();
  if (query.story) return db.prepare(`SELECT ${fields} FROM stories WHERE id = ? AND retracted_at IS NULL`).bind(query.story).first<StoryRow>();
  const today = nyDate(nowMs), current = sessionFor(today), since = priorTradingSession(current && nowMs < current.close ? today : nextSession(today).date).close;
  const { results } = await db.prepare(`SELECT ${fields} FROM stories WHERE retracted_at IS NULL AND received_at > ? AND received_at <= ? AND EXISTS (SELECT 1 FROM json_each(stories.tickers) WHERE value = ?) ORDER BY received_at DESC LIMIT 100`)
    .bind(new Date(since).toISOString(), now, query.symbol!).all<StoryRow>();
  const place = (r: StoryRow) => RANK.indexOf(classifyEvent(r.title).kind);
  return results.filter((r) => place(r) >= 0 && Date.parse(r.received_at) - Date.parse(r.published_at) < DAY && candidates(r).includes(query.symbol!) && storyIsAbout(query.symbol!, name, decode(r.title)))
    .sort((a, b) => place(a) - place(b) || a.received_at.localeCompare(b.received_at))[0] ?? null;
}

type ForecastRange = { target_session: string; range80: { low: number; high: number } | null };

export async function storyImpact(db: D1Database, query: { story?: string; symbol?: string }, load: IntradayLoader, forecast: (symbol: string) => Promise<ForecastRange>, nowMs = Date.now()): Promise<StoryImpact | null> {
  const known = query.symbol ? await load(query.symbol, '1mo').catch(() => null) : null;
  const row = await findStory(db, query, nowMs, known?.name ?? null);
  if (!row) return null;
  const at = Date.parse(row.received_at), title = decode(row.title), market = marketTarget(row);
  const base: StoryImpact = { status: 'unavailable', note: null, story: { id: row.id, title, source: row.source, published_at: row.published_at, received_at: row.received_at }, symbol: null, name: null, kind: null, label: null, as_of: new Date(nowMs).toISOString(), session: null,
    price: null, moved_pct: null, since_close_pct: null, typical_pct: null, range80: null, range_from: null, usual_day_pct: null, times_everyday: null, settling: null, similar: { count: 0, higher: 0, examples: [] }, tested: null };
  let symbol: string | null = null, data: Intraday | null = null;
  const loaded = await Promise.all((market ? ['SPY'] : query.symbol ? [query.symbol] : candidates(row)).map(async (s) => ({ s, found: s === query.symbol ? known : await load(s, '1mo').catch(() => null) })));
  // A company in the headline comes before one only mentioned in the summary.
  for (const text of [title, `${title} ${decode(row.summary)}`]) {
    const match = loaded.find(({ s, found }) => found?.bars.length && found.currency === 'USD' && (s === 'SPY' ? market : found.type === 'EQUITY' && storyIsAbout(s, found.name, text)));
    if (match) { symbol = match.s; data = match.found; break; }
  }
  if (!symbol || !data) return { ...base, note: market || candidates(row).length ? 'No current price for the company in this story.' : 'This story is not about a US-listed company or the wider market.' };
  const { kind, side } = market ?? classifyEvent(title), { session } = reaction(at), { days, usual } = sessionsOf(data), swing = usual(session.date), size = swing && unitFor(symbol, swing), prior = days.get(priorTradingSession(session.date).date);
  Object.assign(base, { symbol, name: data.name, kind, label: LABELS[kind], session: session.date, usual_day_pct: swing ? pct(swing) : null });
  if (!size || !prior) return { ...base, note: 'Not enough recent prices to judge a move.' };

  const mem = await loadMemory(db), group = mem.rows.filter((r) => r.kind === kind && r.side === side && r.story_id !== row.id), higher = group.filter((r) => r.to_close > 0).length;
  base.similar = { count: group.length, higher, examples: similar(mem, kind, title, symbol, row.id).map((r) => ({ symbol: r.symbol, title: r.title, at: r.seen_at, move_pct: pct(r.to_close * r.usual) })) };
  base.tested = mem.tested && { ...mem.tested, coverage: r2(mem.tested.coverage) };

  const start = priceAt(data.bars, Math.min(at, Date.parse(row.published_at)) - 5 * MINUTE) ?? prior.close, ended = nowMs >= session.close, end = ended ? days.get(session.date)?.close ?? null : priceAt(data.bars, nowMs);
  if (!end) return { ...base, note: 'No price for this session yet.' };
  const bar = data.bars.filter((b) => b.end <= (ended ? session.close : nowMs)).at(-1)!;
  base.price = { value: end, at: new Date(bar.end).toISOString() };
  // No trade since the story is not the same as no move.
  base.moved_pct = bar.end > Date.parse(row.published_at) ? pct(Math.log(end / start)) : null;
  base.since_close_pct = pct(Math.log(end / prior.close));
  if (ended) return { ...base, status: 'closed' };
  if (nowMs >= session.open && nowMs - bar.end > 25 * MINUTE) return { ...base, note: 'The price has not updated recently.' };

  // Once regular trading opens on overnight news, how long it has been open matters more than when the story landed.
  const opened = nowMs >= session.open, overnight = at < session.open, minutes = (nowMs - session.open) / MINUTE;
  const stage: Stage = opened && overnight ? (minutes < 30 ? 'open' : 'settled') : reaction(nowMs).stage;
  const left = stage === 'settled' ? Math.sqrt(Math.max(0, session.close - nowMs) / (session.close - session.open - 30 * MINUTE)) : 1, half = mem.wide(kind, stage), middle = mem.typical(kind, stage);
  if (!half || !middle) return { ...base, note: 'Not enough past stories like this one yet.' };
  const everyday = mem.wide(market ? 'market:any' : 'other', stage), next = opened ? null : await forecast(symbol).catch(() => null), reach = half * size * left;
  // With fewer past events of this kind the range is mostly that of all events, which says nothing about the kind.
  const enough = mem.rows.filter((r) => r.kind === kind).length >= 30;
  Object.assign(base, { status: 'ok', times_everyday: everyday && enough ? Math.round(half / everyday * 10) / 10 : null, settling: !opened ? 'before_open' : overnight ? (minutes < 30 ? 'first_30_minutes' : 'after_first_30_minutes') : null });
  if (next?.range80 && next.target_session === session.date) {
    const { low, high } = next.range80;
    return { ...base, range80: { low, high, pct: r2((high - low) / 2 / end * 100) }, range_from: 'next_day_forecast', tested: null };
  }
  return { ...base, typical_pct: pct(middle * size * left), range80: { low: r2(end * Math.exp(-reach)), high: r2(end * Math.exp(reach)), pct: pct(reach) }, range_from: 'similar_stories' };
}
