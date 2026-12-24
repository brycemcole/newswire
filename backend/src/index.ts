import { marketSchedule, validSessionAlerts } from './market-session';
import { AttestError, checkChallenge, fromBase64, makeChallenge, sha256, toBase64, verifyAssertion, verifyAttestation } from './attest';
import { DataError, dataRoute, mcpRoute, shipAreas, pulseCalendar, pulseEarnings, refreshEarnings, storeEconEvents, storeEconHistory, storeEconSeries, storePublicSources } from './data';
import { quotes, resolve, type Mention } from './quotes';
import { impactChannels, loadPulse, loadPulseSnapshot, pulseModel, pulseTime } from './market-pulse';
import { captureForecast, captureWindow, evaluateForecastCandidate, ForecastError, diagnosticsData, evaluateParamSet, getResearch, listForecastTrainingRows, listLearningReports, registerForecastCandidate, registerParamSet, saveLearningReport, settleForecast } from './forecast';
import type { Horizon } from './forecast-model';
import { researchPrices, researchSymbols, targetPrices } from './research-prices';
import { AgentResearchError, getAgentResearch, pendingPredictionSymbols, recordAnswers, recordPredictions, settlePredictions } from './agent-research';
import { discoverQuestions, getDiscovery, recordDiscovery } from './research-discovery';
import { inputsAt, loadBars } from './market-inputs';
import { extract, ExtractError } from './extract';
import { AIBroker, AIError } from './ai';
import { OutlookBroker, OutlookError } from './outlook';
import { handleQuantRoute } from './quant/routes';
import { QuantError } from './quant/engine';
import { handleProactiveRoute, isProactiveWriterRoute } from './proactive/routes';
import { ProactiveError } from './proactive/engine';
import { handleTradingRoute, isTradingWriterRoute } from './trading/routes';
import { TradingError } from './trading/engine';

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  WRITER_TOKEN?: string;
  ATTEST_APP_ID?: string;
  ATTEST_ROOT_CA?: string;
  BRAIN?: D1Database;
  AI?: { run(model: string, input: unknown): Promise<Record<string, unknown>> };
  BRAIN_AI_MODEL?: string;
  FRED_API_KEY?: string;
  TWELVE_DATA_API_KEY?: string;
  MASSIVE_API_KEY?: string;
  FMP_API_KEY?: string;
  COMPUTE?: DurableObjectNamespace;
  QUANT_R2?: R2Bucket;
  ORIGIN_URL?: string;
  ORIGIN_TOKEN?: string;
}

const categories = ['general', 'markets', 'technology', 'economy', 'politics', 'world', 'science'];
const priorities = ['normal', 'urgent', 'breaking'];
const fields = ['external_id', 'title', 'summary', 'body', 'source', 'url', 'published_at', 'category', 'priority', 'tickers', 'tags', 'agent', 'image_url'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
const bodyLimit = 131072;

async function livePulseSnapshot(env: Env, symbol: string) {
  const started = Date.now();
  const [bars, calendar, earnings] = await Promise.all([loadBars(started, 0), pulseCalendar(env, started, 0).catch(() => undefined), pulseEarnings(env).catch(() => undefined)]);
  const now = Date.now();
  const observedCalendar = calendar?.map(event => ({ ...event, actual_available_at: new Date(now).toISOString() }));
  return loadPulseSnapshot(env.DB, new Date(now).toISOString(), symbol, inputsAt(bars, now, true), observedCalendar, earnings);
}

async function liveResearchPulse(env: Env, symbol: string) {
  const now = Date.now();
  const [bars, calendar, earnings] = await Promise.all([loadBars(now, 0), pulseCalendar(env, now, 0).catch(() => undefined), pulseEarnings(env).catch(() => undefined)]);
  return loadPulse(env.DB, new Date(now).toISOString(), symbol, time => inputsAt(bars, time, true), 0, calendar, earnings);
}

class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

function invalid(message: string): never { throw new ApiError(400, 'invalid_request', message); }
function json(value: unknown, status = 200) { return Response.json(value, { status }); }
function text(value: unknown, name: string, max: number, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || value.length > max || (fallback === undefined && !value.trim()) || value.includes('\0')) invalid(`Invalid ${name}`);
  return value.trim();
}
function choice(value: unknown, name: string, values: string[], fallback?: string) {
  const result = text(value, name, 40, fallback);
  if (!values.includes(result)) invalid(`Invalid ${name}`);
  return result;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string') invalid('Invalid published_at');
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) invalid('Invalid published_at');
  const [, y, m, d, h, min, s, , oh, om] = match;
  const days = new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate();
  if (+m < 1 || +m > 12 || +d < 1 || +d > days || +h > 23 || +min > 59 || +s > 59 || +(oh ?? 0) > 23 || +(om ?? 0) > 59) invalid('Invalid published_at');
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms > Date.now() + 300000) invalid('Invalid published_at');
  return new Date(ms).toISOString();
}
function array(value: unknown, name: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) invalid(`Invalid ${name}`);
  return value.map(item => text(item, name, max));
}
function input(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Expected a story object');
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => !fields.includes(key))) invalid('Unknown story field');
  let url: URL;
  try { url = new URL(text(data.url, 'url', 4096)); } catch { return invalid('Invalid url'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) invalid('Invalid url');
  url.hash = '';
  if (encoder.encode(url.href).length > 4096) invalid('Invalid url');
  let image = '';
  if (data.image_url !== undefined && data.image_url !== '') {
    try { image = new URL(text(data.image_url, 'image_url', 2048)).href; } catch { return invalid('Invalid image_url'); }
    if (!image.startsWith('https://')) invalid('Invalid image_url');
  }
  return {
    external_id: text(data.external_id, 'external_id', 200), title: text(data.title, 'title', 300),
    summary: text(data.summary, 'summary', 2000, ''), body: text(data.body, 'body', 20000, ''),
    source: text(data.source, 'source', 100), url: url.href, published_at: timestamp(data.published_at),
    category: choice(data.category, 'category', categories, 'general'), priority: choice(data.priority, 'priority', priorities, 'normal'),
    tickers: array(data.tickers, 'tickers', 20), tags: array(data.tags, 'tags', 40), agent: text(data.agent, 'agent', 100, 'unknown'), image_url: image,
  };
}
function query(params: URLSearchParams, allowed: string[]) {
  const result: Record<string, string> = Object.create(null);
  for (const [key, value] of params) {
    if (!allowed.includes(key) || Object.hasOwn(result, key)) invalid('Unknown or repeated query parameter');
    result[key] = value;
  }
  return result;
}
const sessionTTL = 7 * 86400000;
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
async function authenticate(request: Request, env: Env, write: boolean) {
  if (!env.WRITER_TOKEN?.trim()) throw new ApiError(503, 'unavailable', 'Authentication is not configured');
  const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token || token.length > 4096) throw new ApiError(401, 'unauthorized', 'Bearer token required');
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(s)));
  const [actual, writer] = await Promise.all([digest(token), digest(env.WRITER_TOKEN)]);
  if (actual.reduce((diff, byte, i) => diff | (byte ^ writer[i]), 0) === 0) return;
  const session = await env.DB.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').bind(hex(actual), Date.now()).first();
  if (!session) throw new ApiError(401, 'unauthorized', 'Invalid bearer token');
  if (write) throw new ApiError(403, 'forbidden', 'Writer token required');
}
async function mintSession(env: Env, keyId: string) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const expires = Date.now() + sessionTTL;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessions (token_hash, key_id, expires_at) VALUES (?, ?, ?)').bind(hex(await sha256(encoder.encode(token))), keyId, expires),
  ]);
  return json({ token, expires_at: new Date(expires).toISOString() }, 201);
}
async function attestRoute(request: Request, path: string, env: Env) {
  if (!env.WRITER_TOKEN?.trim()) throw new ApiError(503, 'unavailable', 'Authentication is not configured');
  if (path === '/v1/attest/challenge') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    return json({ challenge: await makeChallenge(env.WRITER_TOKEN) });
  }
  if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
  const data = await readBody(request) as Record<string, unknown> | null;
  const keyId = text(data?.key_id, 'key_id', 100);
  let keyBytes: Uint8Array;
  try { keyBytes = fromBase64(keyId, 100); } catch { return invalid('Invalid key_id'); }
  const challenge = text(data?.challenge, 'challenge', 200);
  if (!await checkChallenge(env.WRITER_TOKEN, challenge)) throw new ApiError(401, 'stale_challenge', 'Challenge expired');
  const appId = env.ATTEST_APP_ID ?? 'A792L5W262.com.brycecole.newswire';
  const now = new Date().toISOString();
  try {
    if (path === '/v1/attest') {
      const publicKey = await verifyAttestation(fromBase64(data?.attestation, 20000), challenge, keyBytes, appId, env.ATTEST_ROOT_CA);
      await env.DB.prepare('INSERT INTO attested_devices (key_id, public_key, counter, created_at, last_seen_at) VALUES (?, ?, 0, ?, ?) ON CONFLICT(key_id) DO UPDATE SET public_key = excluded.public_key, counter = 0, last_seen_at = excluded.last_seen_at').bind(keyId, toBase64(publicKey), now, now).run();
      return mintSession(env, keyId);
    }
    const device = await env.DB.prepare('SELECT public_key, counter FROM attested_devices WHERE key_id = ?').bind(keyId).first<{ public_key: string; counter: number }>();
    if (!device) throw new ApiError(404, 'unknown_key', 'Key is not enrolled');
    const counter = await verifyAssertion(fromBase64(data?.assertion, 4000), challenge, fromBase64(device.public_key), appId, device.counter);
    const updated = await env.DB.prepare('UPDATE attested_devices SET counter = ?, last_seen_at = ? WHERE key_id = ? AND counter = ?').bind(counter, now, keyId, device.counter).run();
    if (!updated.meta.changes) throw new ApiError(409, 'conflict', 'Assertion raced, retry');
    return mintSession(env, keyId);
  } catch (error) {
    if (error instanceof AttestError) throw new ApiError(401, 'attestation_failed', error.message);
    throw error;
  }
}
function story(row: Record<string, unknown>) { return { ...row, tickers: JSON.parse(row.tickers as string), tags: JSON.parse(row.tags as string) }; }
async function readBody(request: Request, limit = bodyLimit): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') invalid('Content-Type must be application/json');
  if (Number(request.headers.get('content-length')) > limit) throw new ApiError(413, 'too_large', 'Request body is too large');
  const reader = request.body?.getReader();
  if (!reader) invalid('Missing body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel(); throw new ApiError(413, 'too_large', 'Request body is too large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { return invalid('Invalid JSON'); }
}
async function ingest(value: unknown, env: Env, ctx?: ExecutionContext) {
  const data = input(value);
  const id = crypto.randomUUID();
  const values = { id, ...data, received_at: new Date().toISOString(), tickers: JSON.stringify(data.tickers), tags: JSON.stringify(data.tags) };
  const columns = Object.keys(values);
  const results = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`INSERT INTO stories (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')}) ON CONFLICT DO NOTHING`).bind(...Object.values(values)),
    env.DB.prepare('INSERT INTO stories_fts (rowid, title, summary, body) SELECT rowid, title, summary, body FROM stories WHERE id = ?').bind(id),
    env.DB.prepare('SELECT * FROM stories WHERE external_id = ? OR url = ? ORDER BY CASE WHEN external_id = ? THEN 0 ELSE 1 END LIMIT 1').bind(data.external_id, data.url, data.external_id),
  ]);
  const row = results[2].results[0];
  if (!row) throw new Error('Missing inserted story');
  const duplicate = row.id !== id;
  if (!duplicate && !data.tickers.length) ctx?.waitUntil(tag(id, `${data.title}\n${data.summary}`, env).catch(() => undefined));
  return json({ story: story(row), duplicate }, duplicate ? 200 : 201);
}
async function tag(id: string, content: string, env: Env) {
  const mentions = await resolve(content);
  if (mentions.length) await env.DB.prepare("UPDATE stories SET tickers = ? WHERE id = ? AND tickers = '[]'").bind(JSON.stringify(mentions.map(item => item.symbol)), id).run();
}
async function shipsIngest(value: unknown, env: Env) {
  const data = value as { area?: unknown; ships?: unknown } | null;
  const area = choice(data?.area, 'area', Object.keys(shipAreas));
  const ships = data?.ships;
  if (!Array.isArray(ships) || ships.length > 1500) invalid('Expected up to 1500 ships');
  const rows = ships.map(item => {
    const ship = item as Record<string, unknown> | null;
    const numberOf = (key: string, min: number, max: number) => {
      const v = ship?.[key];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) invalid(`Invalid ${key}`);
      return v as number;
    };
    return [text(String(ship?.mmsi ?? ''), 'mmsi', 12), text(ship?.name ?? '', 'name', 40, ''), text(ship?.kind ?? 'Other', 'kind', 30, 'Other'),
      numberOf('lat', -90, 90), numberOf('lon', -180, 180), numberOf('speed', 0, 102.3), numberOf('course', 0, 360), timestamp(ship?.at)] as const;
  });
  const statements = [env.DB.prepare('DELETE FROM ship_positions WHERE area = ?').bind(area),
    ...rows.map(r => env.DB.prepare('INSERT OR REPLACE INTO ship_positions (area, mmsi, name, kind, lat, lon, speed, course, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(area, ...r))];
  for (let i = 0; i < statements.length; i += 100) await env.DB.batch(statements.slice(i, i + 100));
  return json({ area, stored: rows.length }, 201);
}
async function quoteRoute(url: URL, env: Env) {
  const q = query(url.searchParams, ['symbols', 'text']);
  const mentions: Mention[] = [];
  if (q.symbols !== undefined) {
    const symbols = text(q.symbols, 'symbols', 200).split(',').map(item => item.trim()).filter(Boolean);
    if (symbols.length > 12 || symbols.some(item => !/^[A-Za-z0-9^=.\-]{1,20}$/.test(item))) invalid('Invalid symbols');
    mentions.push(...symbols.map(symbol => ({ symbol: symbol.toUpperCase(), match: symbol.toUpperCase() })));
  }
  if (q.text !== undefined) {
    for (const mention of await resolve(text(q.text, 'text', 3000))) if (!mentions.some(item => item.symbol === mention.symbol)) mentions.push(mention);
  }
  if (!mentions.length && q.symbols === undefined && q.text === undefined) invalid('Provide symbols or text');
  return json({ quotes: await quotes(mentions.slice(0, 12), env) });
}
async function list(url: URL, env: Env) {
  const q = query(url.searchParams, ['limit', 'cursor', 'category', 'priority', 'ticker', 'tag', 'agent', 'source', 'since', 'until', 'retracted', 'q']);
  if (q.limit !== undefined && !/^(?:[1-9]\d?|100)$/.test(q.limit)) invalid('Invalid limit');
  const limit = Number(q.limit ?? 50);
  const where: string[] = [];
  const args: (string | number)[] = [];
  for (const [name, options] of [['category', categories], ['priority', priorities]] as const) {
    if (q[name] !== undefined) { where.push(`${name} = ?`); args.push(choice(q[name], name, options)); }
  }
  const retraction = q.retracted === undefined ? 'exclude' : choice(q.retracted, 'retracted', ['exclude', 'include', 'only']);
  if (retraction !== 'include') where.push(retraction === 'only' ? 'retracted_at IS NOT NULL' : 'retracted_at IS NULL');
  if (q.ticker !== undefined) { where.push('EXISTS (SELECT 1 FROM json_each(stories.tickers) WHERE value = ?)'); args.push(text(q.ticker, 'ticker', 20)); }
  if (q.tag !== undefined) { where.push('EXISTS (SELECT 1 FROM json_each(stories.tags) WHERE value = ?)'); args.push(text(q.tag, 'tag', 40)); }
  if (q.agent !== undefined) { where.push('agent = ?'); args.push(text(q.agent, 'agent', 100)); }
  if (q.source !== undefined) { where.push('source = ?'); args.push(text(q.source, 'source', 100)); }
  if (q.since !== undefined) { where.push('published_at >= ?'); args.push(timestamp(q.since)); }
  if (q.until !== undefined) { where.push('published_at <= ?'); args.push(timestamp(q.until)); }
  if (q.q !== undefined) {
    const term = text(q.q, 'q', 200).replace(/[\\%_]/g, '\\$&');
    where.push("(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR source LIKE ? ESCAPE '\\' OR agent LIKE ? ESCAPE '\\')");
    args.push(`%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`);
  }
  if (q.cursor !== undefined) {
    try {
      if (q.cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(q.cursor)) invalid('Invalid cursor');
      const cursor = JSON.parse(atob(q.cursor.replace(/-/g, '+').replace(/_/g, '/')));
      if (!Array.isArray(cursor) || cursor.length !== 2 || typeof cursor[1] !== 'string' || !uuid.test(cursor[1]) || timestamp(cursor[0]) !== cursor[0]) invalid('Invalid cursor');
      where.push('(published_at, id) < (?, ?)'); args.push(cursor[0], cursor[1]);
    } catch { invalid('Invalid cursor'); }
  }
  const { results } = await env.DB.prepare(`SELECT * FROM stories ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY published_at DESC, id DESC LIMIT ?`).bind(...args, limit + 1).all();
  const rows = results.slice(0, limit);
  const last = rows.at(-1);
  const cursor = results.length > limit && last ? btoa(JSON.stringify([last.published_at, last.id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;
  return json({ stories: rows.map(story), next_cursor: cursor });
}
const brainMap: Record<string, string> = {
  ai: 'technology', tech: 'technology', technology: 'technology', security: 'technology', 'web dev': 'technology', 'hacker news': 'technology', lobsters: 'technology', 'dev community': 'technology',
  papers: 'science', research: 'science', biotech: 'science', science: 'science', macro: 'economy', economy: 'economy', markets: 'markets', crypto: 'markets', business: 'markets',
  policy: 'politics', politics: 'politics', world: 'world',
};
const brainCategory = `CASE lower(p.category) ${Object.entries(brainMap).map(([key, value]) => `WHEN '${key}' THEN '${value}'`).join(' ')} ELSE 'general' END`;
const brainPriority = "CASE WHEN p.priority >= 10 THEN 'breaking' WHEN p.priority >= 8 THEN 'urgent' ELSE 'normal' END";
const brainSelect = `SELECT p.*, ${brainCategory} AS wire_category, ${brainPriority} AS wire_priority, (SELECT type FROM interactions WHERE post_id = p.id ORDER BY created_at DESC LIMIT 1) AS interaction FROM posts p`;
const brainId = /^[0-9a-f]{32}$/;
const brainFields = ['content', 'title', 'summary', 'body', 'source', 'source_url', 'source_type', 'category', 'priority', 'created_at', 'image_url'];
function brainDB(env: Env) {
  if (!env.BRAIN) throw new ApiError(503, 'unavailable', 'Brain is not configured');
  return env.BRAIN;
}
function brainTime(value: unknown) { return timestamp(value).replace(/\.\d{3}Z$/, 'Z'); }
function headline(content: string) {
  const plain = content.replace(/\s+/g, ' ').trim();
  const title = /^(.{20,160}?)(?:[.!?](?=\s|$)|\s[—–]\s|\s--\s|:\s)/.exec(plain)?.[1] ?? plain;
  return title.length > 160 ? title.slice(0, 157).replace(/\s+\S*$/, '') + '…' : title;
}
function brainStory(row: Record<string, unknown>) {
  const content = String(row.content ?? '');
  const url = String(row.source_url);
  const published = new Date(String(row.created_at)).toISOString();
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { host = ''; }
  return {
    id: row.id, external_id: `brain:${row.id}`, title: (row.title as string) || headline(content), summary: (row.summary as string) || content, body: (row.body as string) || '',
    source: (row.source as string) || host || 'Brain', url, published_at: published, received_at: published, category: row.wire_category, priority: row.wire_priority,
    tickers: [], tags: [String(row.category ?? 'general').toLowerCase(), String(row.source_type)], agent: 'brain', image_url: (row.image_url as string) || '', retracted_at: null,
    interaction: row.interaction ?? null,
  };
}
async function brainList(url: URL, env: Env) {
  const db = brainDB(env);
  const q = query(url.searchParams, ['limit', 'cursor', 'category', 'priority', 'tag', 'source', 'since', 'until', 'q']);
  if (q.limit !== undefined && !/^(?:[1-9]\d?|100)$/.test(q.limit)) invalid('Invalid limit');
  const limit = Number(q.limit ?? 50);
  const where = ["p.source_url LIKE 'http%'"];
  const args: (string | number)[] = [];
  if (q.category !== undefined) { where.push(`${brainCategory} = ?`); args.push(choice(q.category, 'category', categories)); }
  if (q.priority !== undefined) { where.push(`${brainPriority} = ?`); args.push(choice(q.priority, 'priority', priorities)); }
  if (q.tag !== undefined) { const tag = text(q.tag, 'tag', 40).toLowerCase(); where.push('(lower(p.category) = ? OR p.source_type = ?)'); args.push(tag, tag); }
  if (q.source !== undefined) {
    const source = text(q.source, 'source', 100);
    const host = source.replace(/[\\%_]/g, '\\$&');
    where.push("(p.source = ? OR p.source_url LIKE ? ESCAPE '\\' OR p.source_url LIKE ? ESCAPE '\\')");
    args.push(source, `https://${host}/%`, `https://www.${host}/%`);
  }
  if (q.since !== undefined) { where.push('p.created_at >= ?'); args.push(brainTime(q.since)); }
  if (q.until !== undefined) { where.push('p.created_at <= ?'); args.push(brainTime(q.until)); }
  if (q.q !== undefined) {
    const term = `%${text(q.q, 'q', 200).replace(/[\\%_]/g, '\\$&')}%`;
    where.push("(p.content LIKE ? ESCAPE '\\' OR p.title LIKE ? ESCAPE '\\' OR p.summary LIKE ? ESCAPE '\\' OR p.source LIKE ? ESCAPE '\\')");
    args.push(term, term, term, term);
  }
  if (q.cursor !== undefined) {
    try {
      if (q.cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(q.cursor)) invalid('Invalid cursor');
      const cursor = JSON.parse(atob(q.cursor.replace(/-/g, '+').replace(/_/g, '/')));
      if (!Array.isArray(cursor) || cursor.length !== 2 || typeof cursor[0] !== 'string' || cursor[0].length > 40 || !Number.isFinite(Date.parse(cursor[0])) || typeof cursor[1] !== 'string' || !brainId.test(cursor[1])) invalid('Invalid cursor');
      where.push('(p.created_at < ? OR (p.created_at = ? AND p.id < ?))'); args.push(cursor[0], cursor[0], cursor[1]);
    } catch { invalid('Invalid cursor'); }
  }
  const { results } = await db.prepare(`${brainSelect} WHERE ${where.join(' AND ')} ORDER BY p.created_at DESC, p.id DESC LIMIT ?`).bind(...args, limit + 1).all();
  const rows = results.slice(0, limit);
  const last = rows.at(-1);
  const cursor = results.length > limit && last ? btoa(JSON.stringify([last.created_at, last.id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;
  return json({ stories: rows.map(brainStory), next_cursor: cursor });
}
async function brainIngest(value: unknown, env: Env) {
  const db = brainDB(env);
  const items = (value as { posts?: unknown } | null)?.posts;
  if (!Array.isArray(items) || !items.length || items.length > 50) invalid('Expected 1-50 posts');
  const rows = items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalid('Expected post objects');
    const data = item as Record<string, unknown>;
    if (Object.keys(data).some(key => !brainFields.includes(key))) invalid('Unknown post field');
    let url: URL;
    try { url = new URL(text(data.source_url, 'source_url', 2048)); } catch { return invalid('Invalid source_url'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) invalid('Invalid source_url');
    url.hash = '';
    let image = '';
    if (data.image_url !== undefined && data.image_url !== '') {
      try { image = new URL(text(data.image_url, 'image_url', 2048)).href; } catch { return invalid('Invalid image_url'); }
      if (!image.startsWith('https://')) invalid('Invalid image_url');
    }
    const priority = data.priority ?? 5;
    if (!Number.isInteger(priority) || (priority as number) < 1 || (priority as number) > 10) invalid('Invalid priority');
    return {
      content: text(data.content, 'content', 2000), title: text(data.title, 'title', 300, ''), summary: text(data.summary, 'summary', 2000, ''), body: text(data.body, 'body', 20000, ''),
      source: text(data.source, 'source', 100, ''), source_url: url.href, source_type: choice(data.source_type, 'source_type', ['news', 'paper', 'tech', 'custom'], 'tech'),
      category: text(data.category, 'category', 40, 'General'), priority: priority as number, created_at: data.created_at === undefined ? brainTime(new Date().toISOString()) : brainTime(data.created_at), image_url: image,
    };
  });
  const results = await db.batch(rows.map(row => db.prepare(
    'INSERT INTO posts (content, title, summary, body, source, source_url, source_type, category, priority, created_at, image_url) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM posts WHERE source_url = ?)',
  ).bind(row.content, row.title || null, row.summary || null, row.body || null, row.source || null, row.source_url, row.source_type, row.category, row.priority, row.created_at, row.image_url || null, row.source_url)));
  const inserted = results.reduce((total, result) => total + (result.meta.changes ?? 0), 0);
  return json({ inserted, duplicates: rows.length - inserted }, inserted ? 201 : 200);
}
async function brainTaste(env: Env) {
  const db = brainDB(env);
  const since = brainTime(new Date(Date.now() - 48 * 3600000).toISOString());
  const [signals, recent] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT i.type, p.category, p.source_type, COALESCE(p.title, '') AS title, substr(p.content, 1, 300) AS content FROM interactions i JOIN posts p ON p.id = i.post_id ORDER BY i.created_at DESC LIMIT 80"),
    db.prepare('SELECT COALESCE(title, substr(content, 1, 160)) AS title FROM posts WHERE created_at >= ? ORDER BY created_at DESC LIMIT 150').bind(since),
  ]);
  return json({ signals: signals.results, recent: recent.results.map(row => row.title) });
}
async function brainAI(value: unknown, env: Env) {
  if (!env.AI) throw new ApiError(503, 'unavailable', 'AI is not configured');
  const data = value as Record<string, unknown> | null;
  const messages = data?.messages;
  if (!Array.isArray(messages) || !messages.length || messages.length > 8) invalid('Expected 1-8 messages');
  const clean = messages.map(message => {
    const item = message as Record<string, unknown> | null;
    return { role: choice(item?.role, 'role', ['system', 'user', 'assistant']), content: text(item?.content, 'content', 60000) };
  });
  const maxTokens = data?.max_tokens ?? 1024;
  if (!Number.isInteger(maxTokens) || (maxTokens as number) < 1 || (maxTokens as number) > 4096) invalid('Invalid max_tokens');
  const model = data?.model === undefined ? env.BRAIN_AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast' : text(data.model, 'model', 100);
  if (!/^@cf\/[\w.-]+\/[\w.-]+$/.test(model)) invalid('Invalid model');
  let result: Record<string, unknown>;
  try { result = await env.AI.run(model, { messages: clean, max_tokens: maxTokens, temperature: 0.2 }); } catch (error) {
    throw new ApiError(502, 'ai_failed', error instanceof Error ? error.message.slice(0, 200) : 'AI request failed');
  }
  const choices = result?.choices as { message?: { content?: unknown } }[] | undefined;
  const output = result?.output as { type?: string; content?: { text?: unknown }[] }[] | undefined;
  const response = result?.response ?? choices?.[0]?.message?.content ?? output?.filter(item => item.type === 'message').flatMap(item => item.content ?? []).map(part => part.text).join('');
  return json({ text: typeof response === 'string' ? response : JSON.stringify(response ?? ''), model, usage: result?.usage ?? null });
}
async function brainRoute(request: Request, url: URL, path: string, env: Env) {
  if (path === '/v1/brain/stories' && request.method === 'GET') return brainList(url, env);
  if (path === '/v1/brain/taste' && request.method === 'GET') { query(url.searchParams, []); return brainTaste(env); }
  if (request.method === 'POST' && ['/v1/brain/posts', '/v1/brain/known', '/v1/brain/ai'].includes(path)) {
    query(url.searchParams, []);
    const body = await readBody(request);
    if (path === '/v1/brain/posts') return brainIngest(body, env);
    if (path === '/v1/brain/ai') return brainAI(body, env);
    const urls = (body as { urls?: unknown } | null)?.urls;
    if (!Array.isArray(urls) || urls.length > 200 || urls.some(item => typeof item !== 'string' || item.length > 2048)) invalid('Expected up to 200 urls');
    const { results } = await brainDB(env).prepare('SELECT source_url FROM posts WHERE source_url IN (SELECT value FROM json_each(?))').bind(JSON.stringify(urls)).all();
    return json({ known: results.map(row => row.source_url) });
  }
  const item = /^\/v1\/brain\/stories\/([0-9a-f]{32})(?:\/(interaction|view))?$/.exec(path);
  if (!item) throw new ApiError(404, 'not_found', 'Route not found');
  query(url.searchParams, []);
  const db = brainDB(env);
  const load = async () => {
    const row = await db.prepare(`${brainSelect} WHERE p.id = ?`).bind(item[1]).first<Record<string, unknown>>();
    if (!row || !String(row.source_url ?? '').startsWith('http')) throw new ApiError(404, 'not_found', 'Story not found');
    return row;
  };
  if (!item[2] && request.method === 'GET') return json({ story: brainStory(await load()) });
  if (request.method !== 'POST' || !item[2]) throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
  await load();
  if (item[2] === 'view') {
    await db.prepare('UPDATE posts SET viewed_at = COALESCE(viewed_at, ?) WHERE id = ?').bind(brainTime(new Date().toISOString()), item[1]).run();
    return json({ viewed: true });
  }
  const type = choice((await readBody(request) as Record<string, unknown> | null)?.type, 'type', ['like', 'dislike', 'save', 'none']);
  await db.batch([
    db.prepare('DELETE FROM interactions WHERE post_id = ?').bind(item[1]),
    ...(type === 'none' ? [] : [db.prepare('INSERT INTO interactions (post_id, type) VALUES (?, ?)').bind(item[1], type)]),
  ]);
  return json({ story: brainStory(await load()) });
}
const feedbackStatuses = ['new', 'working', 'done', 'failed'];
async function feedbackRoute(request: Request, url: URL, path: string, env: Env) {
  const now = new Date().toISOString();
  if (path === '/v1/feedback') {
    if (request.method === 'GET') {
      const params = query(url.searchParams, ['status']);
      const status = choice(params.status, 'status', feedbackStatuses, 'new');
      return json({ feedback: (await env.DB.prepare('SELECT id, kind, note, context, device, image_count, status, result, pr_url, created_at, updated_at FROM feedback WHERE status = ? ORDER BY created_at LIMIT 50').bind(status).all()).results.map(row => ({ ...row, context: JSON.parse(row.context as string) })) });
    }
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    const data = await readBody(request, 6_000_000) as Record<string, unknown> | null;
    const kind = choice(data?.kind, 'kind', ['bug', 'feature']);
    const note = text(data?.note, 'note', 4000);
    const context = data?.context ?? {};
    if (!context || typeof context !== 'object' || Array.isArray(context) || JSON.stringify(context).length > 8000) invalid('Invalid context');
    const device = data?.device === undefined ? null : text(data.device, 'device', 200).toLowerCase();
    if (device !== null && !/^[0-9a-f]{64,200}$/.test(device)) invalid('Invalid device');
    const images = data?.images ?? [];
    if (!Array.isArray(images) || images.length > 4 || images.some(i => typeof i !== 'string' || i.length > 1_400_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(i) || !i.startsWith('/9j/'))) invalid('Invalid images');
    const id = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO feedback (id, kind, note, context, device, image_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, kind, note, JSON.stringify(context), device, images.length, now, now),
      ...images.map((image, position) => env.DB.prepare('INSERT INTO feedback_images (feedback_id, position, data) VALUES (?, ?, ?)').bind(id, position, image)),
    ]);
    return json({ id, status: 'new' }, 201);
  }
  const match = /^\/v1\/feedback\/([0-9a-f-]{36})$/.exec(path);
  if (!match) throw new ApiError(404, 'not_found', 'Route not found');
  query(url.searchParams, []);
  if (request.method === 'GET') {
    const row = await env.DB.prepare('SELECT * FROM feedback WHERE id = ?').bind(match[1]).first<Record<string, unknown>>();
    if (!row) throw new ApiError(404, 'not_found', 'Feedback not found');
    const images = (await env.DB.prepare('SELECT data FROM feedback_images WHERE feedback_id = ? ORDER BY position').bind(match[1]).all<{ data: string }>()).results.map(r => r.data);
    return json({ feedback: { ...row, context: JSON.parse(row.context as string), images } });
  }
  if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
  const data = await readBody(request) as Record<string, unknown> | null;
  const status = choice(data?.status, 'status', feedbackStatuses);
  const from = data?.from === undefined ? null : choice(data.from, 'from', feedbackStatuses);
  const result = data?.result === undefined ? null : text(data.result, 'result', 4000, '');
  const pr = data?.pr_url === undefined ? null : text(data.pr_url, 'pr_url', 300);
  if (pr !== null && !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(pr)) invalid('Invalid pr_url');
  const updated = await env.DB.prepare('UPDATE feedback SET status = ?, result = COALESCE(?, result), pr_url = COALESCE(?, pr_url), updated_at = ? WHERE id = ? AND (? IS NULL OR status = ?)').bind(status, result, pr, now, match[1], from, from).run();
  if (!updated.meta.changes) throw new ApiError(409, 'conflict', 'Feedback is missing or not in the expected status');
  return json({ id: match[1], status });
}
async function route(request: Request, env: Env, ctx?: ExecutionContext, ai?: AIBroker, outlook?: OutlookBroker): Promise<Response> {
  const url = new URL(request.url);
  if (encoder.encode(request.url).length > 8000) throw new ApiError(413, 'too_large', 'URL exceeds 8000 bytes');
  const path = url.pathname;
  const api = path === '/v1' || path.startsWith('/v1/');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { Allow: 'GET, POST, PUT, DELETE, OPTIONS' } });
  if (path === '/health') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    return json({ ok: true, version: 1 });
  }
  if (path === '/.well-known/apple-app-site-association') {
    return new Response(JSON.stringify({ applinks: { details: [{ appIDs: ['A792L5W262.com.brycecole.newswire'], components: [{ '/': '/plaid/*' }] }] } }), { headers: { 'Content-Type': 'application/json' } });
  }
  if (path === '/plaid/oauth') {
    return new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>Newswire</title><p style="font:17px -apple-system;margin:40px 20px">Return to Newswire to finish connecting your account.</p>', { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  if (!api) return env.ASSETS.fetch(request);
  if (path === '/v1/attest' || path.startsWith('/v1/attest/')) {
    if (path !== '/v1/attest' && path !== '/v1/attest/challenge' && path !== '/v1/attest/session') throw new ApiError(404, 'not_found', 'Route not found');
    return attestRoute(request, path, env);
  }
  const write = path === '/v1/ingest' || (path === '/v1/stories' && request.method === 'POST') || (/^\/v1\/stories\/([^/]+)$/.test(path) && (request.method === 'DELETE' || request.method === 'PATCH'))
    || (path === '/v1/devices' && request.method === 'GET') || (/^\/v1\/devices\/([^/]+)$/.test(path) && request.method === 'DELETE')
    || path.startsWith('/v1/ai/worker/')
    || (path === '/v1/feedback' && request.method !== 'POST') || path.startsWith('/v1/feedback/')
    || path.startsWith('/v1/market-outlook/worker/')
    || (path.startsWith('/v1/quant/') && (request.method !== 'GET' || path === '/v1/quant/snapshot'))
    || isProactiveWriterRoute(path, request.method)
    || isTradingWriterRoute(path, request.method)
    || (path.startsWith('/v1/research/') && !(path === '/v1/research/discovery' && request.method === 'GET')) || path === '/v1/ships' || path === '/v1/econ/events' || path === '/v1/econ/history' || path === '/v1/econ/series' || path === '/v1/econ/sources' || path === '/v1/market-pulse/impacts' || ['/v1/brain/posts', '/v1/brain/known', '/v1/brain/ai', '/v1/brain/taste'].includes(path);
  await authenticate(request, env, write);
  if (path.startsWith('/v1/quant/')) {
    const res = await handleQuantRoute(request, path, url, env.DB, req => readBody(req, 1500000));
    if (res) return res;
    throw new ApiError(404, 'not_found', 'Quant route not found');
  }
  if (path.startsWith('/v1/proactive/')) {
    const res = await handleProactiveRoute(request, path, url, env.DB, req => readBody(req, 1500000));
    if (res) return res;
    throw new ApiError(404, 'not_found', 'Proactive route not found');
  }
  if (path.startsWith('/v1/trading/')) {
    const res = await handleTradingRoute(request, path, url, env.DB, req => readBody(req, 1500000));
    if (res) return res;
    throw new ApiError(404, 'not_found', 'Trading route not found');
  }
  if (path.startsWith('/v1/ai/')) {
    if (!ai) throw new AIError(503, 'AI compute is unavailable');
    query(url.searchParams, []);
    if (path === '/v1/ai/status' && request.method === 'GET') return json(ai.status());
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Use POST');
    const body = await readBody(request, 600000) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Expected an AI request');
    if (path === '/v1/ai/chat/completions') return ai.complete(body, request.signal);
    if (path === '/v1/ai/worker/claim') return json(await ai.claim());
    if (path === '/v1/ai/worker/result') return json(ai.result(body));
    throw new ApiError(404, 'not_found', 'AI route not found');
  }
  if (path === '/v1/market-outlook' || path.startsWith('/v1/market-outlook/')) {
    if (!outlook) throw new OutlookError(503, 'Market outlook compute is unavailable');
    query(url.searchParams, []);
    if (path === '/v1/market-outlook' && request.method === 'GET') return json(await outlook.status(env.DB));
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Use POST');
    const body = await readBody(request, 600000) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Expected a market outlook request');
    if (path === '/v1/market-outlook/request') return json(await outlook.request(env.DB, body));
    if (path === '/v1/market-outlook/worker/claim') return json(await outlook.claim());
    if (path === '/v1/market-outlook/worker/progress') return json(outlook.progress(body));
    if (path === '/v1/market-outlook/worker/result') return json(await outlook.result(env.DB, body));
    throw new ApiError(404, 'not_found', 'Market outlook route not found');
  }
  if (path.startsWith('/v1/brain/')) return brainRoute(request, url, path, env);
  if (path === '/v1/market-session') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    return json(marketSchedule());
  }
  if (path === '/v1/devices') {
    query(url.searchParams, []);
    if (request.method === 'GET') return json({ devices: (await env.DB.prepare('SELECT token, environment, stock_symbols, muted_topics, price_watches, live_activities, session_alerts FROM devices').all()).results });
    if (request.method === 'POST') {
      const data = await readBody(request) as Record<string, unknown>;
      const token = text(data?.token, 'token', 200).toLowerCase();
      if (!/^[0-9a-f]{64,200}$/.test(token)) invalid('Invalid token');
      const environment = choice(data.environment, 'environment', ['sandbox', 'production']);
      const symbols = data.stock_symbols === undefined ? [] : data.stock_symbols;
      if (!Array.isArray(symbols) || symbols.length > 200 || symbols.some(s => typeof s !== 'string' || !/^[A-Z0-9.^=-]{1,30}$/.test(s))) invalid('Invalid stock_symbols');
      const muted = data.muted_topics === undefined ? null : data.muted_topics;
      if (muted !== null && (!Array.isArray(muted) || muted.length > 40 || muted.some(t => typeof t !== 'string' || !/^[a-z-]{1,30}$/.test(t)))) invalid('Invalid muted_topics');
      const watches = data.price_watches;
      const activities = data.live_activities;
      const sessionAlerts = data.session_alerts;
      if (sessionAlerts !== undefined && !validSessionAlerts(sessionAlerts)) invalid('Invalid session_alerts');
      if (watches !== undefined && (!Array.isArray(watches) || watches.length > 20 || watches.some(w =>
        !w || typeof w !== 'object' || typeof w.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(w.id) ||
        typeof w.symbol !== 'string' || !/^[A-Z0-9.^=-]{1,30}$/.test(w.symbol) || !['above', 'below', ...(w.percent !== undefined ? ['either'] : [])].includes(w.direction) ||
        (w.percent !== undefined && (typeof w.percent !== 'number' || !Number.isFinite(w.percent) || w.percent < 0.25 || w.percent > 50 || w.target !== undefined)) ||
        (w.target !== undefined && (typeof w.target !== 'number' || !Number.isFinite(w.target) || w.target <= 0))))) invalid('Invalid price_watches');
      if (Array.isArray(watches) && new Set(watches.map(w => w.id)).size !== watches.length) invalid('Duplicate price watch');
      if (activities !== undefined && (!Array.isArray(activities) || activities.length > 20 || activities.some(a =>
        !a || typeof a !== 'object' || typeof a.watch_id !== 'string' || typeof a.token !== 'string' || !/^[0-9a-f]{64,200}$/.test(a.token) ||
        typeof a.expires_at !== 'number' || !Number.isInteger(a.expires_at) || a.expires_at > Date.now() / 1000 + 8 * 3600 + 60 ||
        !Array.isArray(watches) || !watches.some(w => w.id === a.watch_id)))) invalid('Invalid live_activities');
      const now = new Date().toISOString();
      await env.DB.prepare('INSERT INTO devices (token, environment, created_at, updated_at, stock_symbols, muted_topics, price_watches, live_activities, session_alerts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET environment = excluded.environment, updated_at = excluded.updated_at, stock_symbols = excluded.stock_symbols, muted_topics = CASE WHEN ? THEN excluded.muted_topics ELSE devices.muted_topics END, price_watches = CASE WHEN ? THEN excluded.price_watches ELSE devices.price_watches END, live_activities = CASE WHEN ? THEN excluded.live_activities ELSE devices.live_activities END, session_alerts = CASE WHEN ? THEN excluded.session_alerts ELSE devices.session_alerts END')
        .bind(token, environment, now, now, JSON.stringify([...new Set(symbols)]), JSON.stringify([...new Set(muted ?? [])]), JSON.stringify(watches ?? []), JSON.stringify(activities ?? []), JSON.stringify(sessionAlerts ?? []), muted !== null ? 1 : 0, watches !== undefined ? 1 : 0, activities !== undefined ? 1 : 0, sessionAlerts !== undefined ? 1 : 0).run();
      return json({ registered: true, session_alerts_registered: sessionAlerts !== undefined }, 201);
    }
    throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
  }
  const device = /^\/v1\/devices\/([^/]+)$/.exec(path);
  if (device) {
    if (request.method !== 'DELETE') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    const removed = await env.DB.prepare('DELETE FROM devices WHERE token = ?').bind(device[1].toLowerCase()).run();
    return json({ removed: removed.meta.changes > 0 });
  }
  if (path === '/v1/data' || path.startsWith('/v1/data/')) {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    return dataRoute(path, url.searchParams, env, url.origin);
  }
  if (path === '/v1/econ/sources') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    return storePublicSources(await readBody(request), env);
  }
  if (path === '/v1/econ/series') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    return storeEconSeries(await readBody(request), env);
  }
  if (path === '/v1/econ/history') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    return storeEconHistory(await readBody(request), env);
  }
  if (path === '/v1/econ/events') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    return storeEconEvents(await readBody(request), env);
  }
  if (path === '/v1/ships') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    return shipsIngest(await readBody(request), env);
  }
  if (path === '/v1/feedback' || path.startsWith('/v1/feedback/')) return feedbackRoute(request, url, path, env);
  if (path === '/v1/mcp') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Use POST with JSON-RPC');
    query(url.searchParams, []);
    return mcpRoute(await readBody(request), env, url.origin);
  }
  if (path === '/v1/extract') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, ['url']);
    const raw = url.searchParams.get('url');
    const cache = typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined;
    const cacheKey = raw ? new Request(`https://extract-cache.internal/?url=${encodeURIComponent(raw)}`) : null;
    if (cache && cacheKey) {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    }
    const result = await extract(raw);
    const response = new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' },
    });
    if (cache && cacheKey) {
      await cache.put(cacheKey, response.clone()).catch(() => {});
    }
    return response;
  }
  if (path === '/v1/market-pulse/impacts') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    const list = (await readBody(request) as { impacts?: unknown } | null)?.impacts;
    if (!Array.isArray(list) || !list.length || list.length > 200) invalid('Expected 1-200 impacts');
    const now = new Date().toISOString();
    const rows = list.map(item => {
      const i = item as Record<string, unknown>;
      if (typeof i.id !== 'string' || !/^[a-f0-9]{16,64}$/.test(i.id)) invalid('Invalid impact id');
      const link = new URL(text(i.url, 'url', 2000));
      if (!['http:', 'https:'].includes(link.protocol)) invalid('Invalid url');
      if (![-1, 0, 1].includes(i.direction as number)) invalid('Invalid direction');
      if (!(impactChannels as readonly string[]).includes(i.channel as string)) invalid('Invalid channel');
      if (!['major', 'moderate', 'minor'].includes(i.size as string)) invalid('Invalid size');
      if (typeof i.confidence !== 'number' || !(i.confidence >= 0 && i.confidence <= 1)) invalid('Invalid confidence');
      if (link.username || link.password) invalid('Invalid url');
      const publishedAt = timestamp(i.published_at), receivedAt = timestamp(i.received_at);
      const sourceClassifiedAt = i.classified_at === undefined ? null : timestamp(i.classified_at);
      if (Date.parse(receivedAt) > Date.now() || (sourceClassifiedAt && (Date.parse(sourceClassifiedAt) > Date.now() || Date.parse(sourceClassifiedAt) < Date.parse(receivedAt)))) invalid('Invalid classification availability');
      const classifierVersion = i.classifier_version === undefined ? null : text(i.classifier_version, 'classifier_version', 160);
      return [i.id, text(i.title, 'title', 300), text(i.source, 'source', 100), link.href, publishedAt, receivedAt, i.direction, i.channel, i.size, i.confidence, now, sourceClassifiedAt, classifierVersion];
    });
    await env.DB.batch([
      ...rows.map(r => env.DB.prepare('INSERT INTO pulse_impacts (id, title, source, url, published_at, received_at, direction, channel, size, confidence, classified_at, source_classified_at, classifier_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').bind(...r)),
    ]);
    return json({ stored: rows.length }, 201);
  }
  if (path === '/v1/research') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const q = query(url.searchParams, ['symbol']);
    const symbol = choice((q.symbol ?? 'SPY').toUpperCase(), 'symbol', ['SPY', 'QQQ']);
    const [research, discovery, current, agent] = await Promise.all([getResearch(env.DB, symbol), getDiscovery(env.DB), liveResearchPulse(env, symbol).catch(() => null), getAgentResearch(env.DB, symbol).catch(() => null)]);
    return json({ ...research, discovery, current, agent });
  }
  if (path === '/v1/research/agent') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const q = query(url.searchParams, ['symbol']);
    return json(await getAgentResearch(env.DB, choice((q.symbol ?? 'SPY').toUpperCase(), 'symbol', [...researchSymbols])));
  }
  if (path === '/v1/research/answers') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    return json(await recordAnswers(env.DB, await readBody(request)));
  }
  if (path === '/v1/research/predictions') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    const input = await readBody(request) as Record<string, unknown>;
    const symbol = choice(String(input?.symbol ?? '').toUpperCase(), 'symbol', [...researchSymbols]);
    return json(await recordPredictions(env.DB, input, await researchPrices(symbol)));
  }
  if (path === '/v1/research/discovery') {
    query(url.searchParams, []);
    if (request.method === 'GET') return json(await getDiscovery(env.DB));
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const report = await readBody(request);
    if (!report || typeof report !== 'object' || Array.isArray(report)) invalid('Expected crawler report');
    return json(await recordDiscovery(env.DB, report));
  }
  if (path === '/v1/research/questions') {
    query(url.searchParams, []);
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const input = await readBody(request) as Record<string, unknown>;
    const symbol = choice(input?.symbol ?? 'SPY', 'symbol', ['SPY', 'QQQ']);
    const snapshot = await loadPulseSnapshot(env.DB, new Date().toISOString(), symbol);
    return json(await discoverQuestions(env.DB, snapshot));
  }
  if (path === '/v1/market-pulse/snapshot') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const q = query(url.searchParams, ['symbol']);
    const symbol = choice((q.symbol ?? 'SPY').toUpperCase(), 'symbol', [...pulseModel.symbols]);
    return json(await livePulseSnapshot(env, symbol));
  }
  if (path === '/v1/research/capture') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    const input = await readBody(request) as Record<string, unknown>;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['symbol', 'target_session'].includes(k))) invalid('Expected symbol and optional target_session');
    const symbol = choice(input.symbol, 'symbol', ['SPY', 'QQQ']);
    const targetSession = input.target_session === undefined ? undefined : text(input.target_session, 'target_session', 10);
    if (targetSession && !/^\d{4}-\d{2}-\d{2}$/.test(targetSession)) invalid('Invalid target_session');
    if (!captureWindow().some(window => window.symbol === symbol)) return json({ inserted: 0, forecasts: [], reason: 'Outside scheduled capture window' });
    const [snapshot, prices] = await Promise.all([livePulseSnapshot(env, symbol), researchPrices(symbol).catch(() => null)]);
    const completed = new Date().toISOString();
    const captureSnapshot = { ...snapshot, created_at: completed, as_of: completed,
      inputs: { ...snapshot.inputs, targets: prices ? { [symbol]: targetPrices(prices, Date.parse(completed)) } : {}, target_price_archive: prices } };
    if (encoder.encode(JSON.stringify(snapshot)).length > 1500000) throw new ApiError(503, 'unavailable', 'Evidence snapshot exceeds the capture budget');
    return json(await captureForecast(env.DB, { symbol, snapshot: captureSnapshot, targetSession }));
  }
  if (path === '/v1/research/settle') {
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    query(url.searchParams, []);
    const input = await readBody(request) as Record<string, unknown>;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => k !== 'symbol')) invalid('Expected optional symbol');
    const symbol = input.symbol === undefined ? undefined : choice(input.symbol, 'symbol', ['SPY', 'QQQ']);
    const due = await env.DB.prepare('SELECT count(*) AS n FROM forecasts f LEFT JOIN forecast_outcomes o ON o.forecast_id=f.id WHERE o.forecast_id IS NULL AND f.target_end_at<=? AND (? IS NULL OR f.symbol=?)').bind(new Date().toISOString(), symbol ?? null, symbol ?? null).first<{ n: number }>();
    const agentDue = (await pendingPredictionSymbols(env.DB)).filter(s => !symbol || s === symbol);
    if (!due?.n && !agentDue.length) return json({ settled: 0, outcomes: [], failures: [], agent: { settled: 0, outcomes: [] } });
    const targets = [...new Set([...(due?.n ? symbol ? [symbol] : ['SPY', 'QQQ'] : []), ...agentDue])];
    const archives = await Promise.allSettled(targets.map(async s => [s, await researchPrices(s)] as const));
    const prices = Object.fromEntries(archives.flatMap(result => result.status === 'fulfilled' ? [result.value] : []));
    const failures = archives.flatMap((result, i) => result.status === 'rejected' ? [`${targets[i]} price data unavailable`] : []);
    const forecasts = due?.n ? await settleForecast(env.DB, { symbol, prices: Object.fromEntries(Object.entries(prices).filter(([s]) => s === 'SPY' || s === 'QQQ')) }) : { settled: 0, outcomes: [] };
    return json({ ...forecasts, failures, agent: await settlePredictions(env.DB, Object.fromEntries(Object.entries(prices).filter(([s]) => agentDue.includes(s)))) });
  }
  if (path === '/v1/research/training') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const q = query(url.searchParams, ['symbol', 'horizon']);
    const symbol = choice(q.symbol, 'symbol', ['SPY', 'QQQ']);
    const horizon = choice(q.horizon, 'horizon', ['opening_gap', 'cutoff_to_open', 'open_to_close']) as Horizon;
    return json(await listForecastTrainingRows(env.DB, symbol, horizon));
  }
  if (path === '/v1/research/candidates') {
    const q = query(url.searchParams, request.method === 'GET' ? ['symbol', 'horizon'] : []);
    if (request.method === 'GET') {
      const symbol = choice(q.symbol, 'symbol', ['SPY', 'QQQ']);
      const horizon = choice(q.horizon, 'horizon', ['opening_gap', 'cutoff_to_open', 'open_to_close']);
      return json({ candidates: (await env.DB.prepare("SELECT id,symbol,horizon,model_version,status,created_at FROM forecast_models WHERE symbol=? AND horizon=? AND status IN ('shadow','promoted') ORDER BY created_at DESC LIMIT 100").bind(symbol, horizon).all()).results });
    }
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const input = await readBody(request) as Parameters<typeof registerForecastCandidate>[1];
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected candidate');
    return json(await registerForecastCandidate(env.DB, input));
  }
  if (path === '/v1/research/candidates/evaluate') {
    query(url.searchParams, []);
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const input = await readBody(request) as Record<string, unknown>;
    const id = text(input?.candidate_id, 'candidate_id', 64);
    if (!/^[a-f0-9]{64}$/.test(id)) invalid('Invalid candidate_id');
    return json(await evaluateForecastCandidate(env.DB, id));
  }
  if (path === '/v1/research/diagnostics') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const q = query(url.searchParams, ['symbol', 'horizon']);
    const symbol = choice(q.symbol, 'symbol', ['SPY', 'QQQ']);
    const horizon = q.horizon === undefined ? undefined : choice(q.horizon, 'horizon', ['opening_gap', 'cutoff_to_open', 'open_to_close']) as Horizon;
    return json(await diagnosticsData(env.DB, symbol, horizon));
  }
  if (path === '/v1/research/param-sets') {
    const q = query(url.searchParams, request.method === 'GET' ? ['symbol', 'horizon'] : []);
    if (request.method === 'GET') {
      const symbol = choice(q.symbol, 'symbol', ['SPY', 'QQQ']);
      const horizon = choice(q.horizon, 'horizon', ['opening_gap', 'cutoff_to_open', 'open_to_close']);
      return json({ param_sets: (await env.DB.prepare("SELECT id,symbol,horizon,status,params_json,evaluation_json,train_through,created_at,promoted_at FROM forecast_param_sets WHERE symbol=? AND horizon=? ORDER BY created_at DESC LIMIT 50").bind(symbol, horizon).all()).results });
    }
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const input = await readBody(request) as Parameters<typeof registerParamSet>[1];
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected parameter set');
    return json(await registerParamSet(env.DB, input));
  }
  if (path === '/v1/research/param-sets/evaluate') {
    query(url.searchParams, []);
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const input = await readBody(request) as Record<string, unknown>;
    const id = text(input?.param_set_id, 'param_set_id', 64);
    if (!/^[a-f0-9]{64}$/.test(id)) invalid('Invalid param_set_id');
    return json(await evaluateParamSet(env.DB, id));
  }
  if (path === '/v1/research/reports') {
    if (request.method === 'GET') {
      const q = query(url.searchParams, ['kind', 'symbol', 'horizon', 'limit']);
      const symbol = choice(q.symbol, 'symbol', ['SPY', 'QQQ']);
      const horizon = choice(q.horizon, 'horizon', ['opening_gap', 'cutoff_to_open', 'open_to_close']) as Horizon;
      return json(await listLearningReports(env.DB, text(q.kind ?? 'weekly_diagnostics', 'kind', 40), symbol, horizon, q.limit === undefined ? 2 : Number(q.limit)));
    }
    query(url.searchParams, []);
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const input = await readBody(request) as Parameters<typeof saveLearningReport>[1];
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected report');
    return json(await saveLearningReport(env.DB, input), 201);
  }
  if (path === '/v1/market-pulse') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    const q = query(url.searchParams, ['as_of', 'symbol', 'history', 'market']);
    const asOf = q.as_of ?? new Date().toISOString(), symbol = (q.symbol ?? 'SPY').toUpperCase();
    try { if (pulseTime(asOf) > Date.now()) invalid('as_of cannot be in the future'); } catch { invalid('Invalid as_of; use a past ISO timestamp with timezone'); }
    if (!(pulseModel.symbols as readonly string[]).includes(symbol)) invalid(`Supported symbols: ${pulseModel.symbols.join(', ')}`);
    const history = q.history === undefined ? 0 : Number(q.history);
    if (!Number.isInteger(history) || history < 0 || history > 48) invalid('history must be 0–48 hours');
    if (q.market !== undefined && !['on', 'off'].includes(q.market)) invalid('market must be on or off');
    const cutoff = pulseTime(asOf), live = Date.now() - cutoff < 3 * 60000;
    const [bars, calendar, earnings] = q.market === 'off' ? [null, undefined, undefined] : await Promise.all([loadBars(cutoff, history), live ? pulseCalendar(env, cutoff, history).catch(() => undefined) : undefined, live ? pulseEarnings(env).catch(() => undefined) : undefined]);
    return json(await loadPulse(env.DB, asOf, symbol, bars ? t => inputsAt(bars, t, live && t === cutoff) : undefined, history, calendar, earnings));
  }
  if (path === '/v1/quotes') {
    if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    return quoteRoute(url, env);
  }
  if (path === '/v1/ingest' && request.method === 'GET') {
    const data: Record<string, unknown> = query(url.searchParams, fields);
    for (const key of ['tickers', 'tags']) if (typeof data[key] === 'string') data[key] = data[key] === '' ? [] : (data[key] as string).split(',');
    return ingest(data, env, ctx);
  }
  if (path === '/v1/stories') {
    if (request.method === 'GET') return list(url, env);
    if (request.method === 'POST') { query(url.searchParams, []); return ingest(await readBody(request), env, ctx); }
  }
  const match = /^\/v1\/stories\/([^/]+)$/.exec(path);
  if (match && request.method === 'GET') {
    query(url.searchParams, []);
    if (!uuid.test(match[1])) invalid('Invalid story id');
    const row = await env.DB.prepare('SELECT * FROM stories WHERE id = ?').bind(match[1]).first();
    if (!row) throw new ApiError(404, 'not_found', 'Story not found');
    return json({ story: story(row) });
  }
  if (match && request.method === 'PATCH') {
    query(url.searchParams, []);
    if (!uuid.test(match[1])) invalid('Invalid story id');
    const body = await readBody(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Expected a patch object');
    const data = body as Record<string, unknown>;
    if (Object.keys(data).some(key => key !== 'priority' && key !== 'tags') || (data.priority === undefined && data.tags === undefined)) invalid('Invalid story patch');
    const nextPriority = data.priority === undefined ? null : choice(data.priority, 'priority', priorities);
    const nextTags = data.tags === undefined ? null : JSON.stringify([...new Set(array(data.tags, 'tags', 40))].slice(0, 20));
    const updated = await env.DB.prepare('UPDATE stories SET priority = COALESCE(?, priority), tags = COALESCE(?, tags) WHERE id = ? AND retracted_at IS NULL').bind(nextPriority, nextTags, match[1]).run();
    const row = await env.DB.prepare('SELECT * FROM stories WHERE id = ?').bind(match[1]).first();
    if (!row) throw new ApiError(404, 'not_found', 'Story not found');
    return json({ story: story(row), updated: updated.meta.changes > 0 });
  }
  if (match && request.method === 'DELETE') {
    query(url.searchParams, []);
    if (!uuid.test(match[1])) invalid('Invalid story id');
    const update = await env.DB.prepare('UPDATE stories SET retracted_at = ? WHERE id = ? AND retracted_at IS NULL').bind(new Date().toISOString(), match[1]).run();
    const row = await env.DB.prepare('SELECT * FROM stories WHERE id = ?').bind(match[1]).first();
    if (!row) throw new ApiError(404, 'not_found', 'Story not found');
    return json({ story: story(row), retracted: update.meta.changes > 0 });
  }
  if (match || path === '/v1/stories' || path === '/v1/ingest') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
  throw new ApiError(404, 'not_found', 'Route not found');
}
// Free-plan Worker requests get 10 ms of CPU; Durable Objects get 30 s. Only cheap routes run in the Worker itself.
const lightRoutes = /^\/(health|\.well-known\/|plaid\/)|^\/v1\/(stories|devices|ingest|attest|brain\/)/;
const isLight = (path: string) => !path.startsWith('/v1/') || lightRoutes.test(path);

export class Compute {
  private readonly ai = new AIBroker();
  private readonly outlook = new OutlookBroker();
  constructor(private readonly state: DurableObjectState, private readonly env: Env) {}
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === '/__cron') { await refreshEarnings(this.env); return new Response('ok'); }
    return handle(request, this.env, { waitUntil: (promise: Promise<unknown>) => this.state.waitUntil(promise) } as ExecutionContext, this.ai, this.outlook);
  }
}

function compute(env: Env, name = 'compute-v2') { return env.COMPUTE!.get(env.COMPUTE!.idFromName(name)); }

async function handle(request: Request, env: Env, ctx?: ExecutionContext, ai?: AIBroker, outlook?: OutlookBroker): Promise<Response> {
  let response: Response;
  try { response = await route(request, env, ctx, ai, outlook); } catch (error) {
    if (!(error instanceof ApiError || error instanceof AIError || error instanceof OutlookError || error instanceof ForecastError || error instanceof QuantError || error instanceof ProactiveError || error instanceof TradingError || error instanceof AgentResearchError || error instanceof ExtractError || error instanceof DataError)) {
      console.error('Request failed', new URL(request.url).pathname, error instanceof Error ? error.message : 'Unknown error');
    }
    response = error instanceof ApiError ? json({ error: { code: error.code, message: error.message } }, error.status)
      : error instanceof AIError ? json({ error: { code: 'ai_unavailable', message: error.message } }, error.status)
      : error instanceof OutlookError ? json({ error: { code: 'outlook_error', message: error.message } }, error.status)
      : error instanceof ForecastError ? json({ error: { code: 'invalid_forecast', message: error.message } }, error.status)
      : error instanceof QuantError ? json({ error: { code: 'invalid_quant', message: error.message } }, error.status)
      : error instanceof ProactiveError ? json({ error: { code: 'proactive_error', message: error.message } }, error.status)
      : error instanceof TradingError ? json({ error: { code: 'trading_error', message: error.message } }, error.status)
      : error instanceof AgentResearchError ? json({ error: { code: error.status === 400 ? 'invalid_request' : 'unavailable', message: error.message } }, error.status)
      : error instanceof ExtractError ? json({ error: { code: error.status === 400 ? 'invalid_request' : error.status === 415 ? 'unsupported_media_type' : 'upstream_unavailable', message: error.message } }, error.status)
      : error instanceof DataError ? json({ error: { code: error.status === 400 ? 'invalid_request' : error.status === 404 ? 'not_found' : 'upstream_unavailable', message: error.message } }, error.status) : json({ error: { code: 'internal_error', message: 'Internal server error' } }, 500);
  }
  const secured = new Response(response.body, response);
  secured.headers.set('Cache-Control', 'no-store');
  secured.headers.set('X-Content-Type-Options', 'nosniff');
  secured.headers.set('Referrer-Policy', 'no-referrer');
  secured.headers.set('X-Frame-Options', 'DENY');
  secured.headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  secured.headers.set('Strict-Transport-Security', 'max-age=31536000');
  secured.headers.set('Vary', 'Authorization');
  if (response.status === 401) secured.headers.set('WWW-Authenticate', 'Bearer');
  return secured;
}

async function handleQuantR2(request: Request, env: Env, path: string): Promise<Response> {
  if (!env.QUANT_R2) return json({ error: { code: 'unavailable', message: 'QUANT_R2 bucket not bound' } }, 503);
  if (!env.WRITER_TOKEN?.trim()) return json({ error: { code: 'unavailable', message: 'Authentication is not configured' } }, 503);
  const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!bearer || bearer.length > 4096) return json({ error: { code: 'unauthorized', message: 'Writer bearer token required' } }, 401);
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(s)));
  const [actual, writer] = await Promise.all([digest(bearer), digest(env.WRITER_TOKEN)]);
  if (actual.reduce((diff, byte, i) => diff | (byte ^ writer[i]), 0) !== 0) {
    return json({ error: { code: 'forbidden', message: 'Writer token required' } }, 403);
  }
  const key = decodeURIComponent(path.slice('/v1/quant/r2/'.length)).replace(/^\/+/, '');
  if (!key && request.method === 'GET') {
    const prefix = new URL(request.url).searchParams.get('prefix') ?? '';
    const listed = await env.QUANT_R2.list({ prefix, limit: 200 });
    return json({
      bucket: 'newswire-quant',
      objects: listed.objects.map(o => ({ key: o.key, size: o.size, uploaded: o.uploaded.toISOString(), etag: o.httpEtag })),
      truncated: listed.truncated,
    });
  }
  if (!key || key.includes('..') || !/^[a-zA-Z0-9._/-]{1,256}$/.test(key)) {
    return json({ error: { code: 'invalid_request', message: 'Invalid R2 object key' } }, 400);
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    const obj = await env.QUANT_R2.get(key);
    if (!obj) return json({ error: { code: 'not_found', message: 'Object not found' } }, 404);
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('ETag', obj.httpEtag);
    headers.set('Cache-Control', 'no-store');
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(obj.body, { status: 200, headers });
  }
  if (request.method === 'PUT') {
    const contentType = request.headers.get('Content-Type') ?? 'application/octet-stream';
    const put = await env.QUANT_R2.put(key, request.body, { httpMetadata: { contentType } });
    return json({ ok: true, key, size: put?.size ?? null, etag: put?.httpEtag ?? null }, 201);
  }
  return json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, 405);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const reqUrl = new URL(request.url);
    // Serve R2 snapshot/model bridge directly from Cloudflare edge ($0 egress, <2ms CPU, writer-auth only).
    if (reqUrl.pathname === '/v1/quant/r2' || reqUrl.pathname.startsWith('/v1/quant/r2/')) {
      return handleQuantR2(request, env, reqUrl.pathname === '/v1/quant/r2' ? '/v1/quant/r2/' : reqUrl.pathname);
    }
    // With ORIGIN_URL set the API runs on the Mini; this Worker only keeps the public address and forwards.
    if (env.ORIGIN_URL && reqUrl.pathname !== '/v1/brain/ai') {
      const url = reqUrl, headers = new Headers(request.headers);
      if (url.pathname === '/__cron') return new Response('Not found', { status: 404 });
      headers.set('X-Forwarded-Host', url.host);
      headers.set('X-Newswire-Origin', env.ORIGIN_TOKEN ?? '');
      return fetch(new Request(new URL(url.pathname + url.search, env.ORIGIN_URL), { method: request.method, headers, body: request.body, redirect: 'manual' }));
    }
    if (env.COMPUTE && !isLight(new URL(request.url).pathname)) return compute(env, new URL(request.url).pathname.startsWith('/v1/ai/') ? 'ai-v2' : 'compute-v2').fetch(request);
    return handle(request, env, ctx);
  },
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (env.ORIGIN_URL) return;
    ctx.waitUntil(env.COMPUTE ? compute(env).fetch('https://compute/__cron').then(() => undefined) : refreshEarnings(env).then(() => undefined));
  },
};
