import { cached, quote, type Quote } from './quotes';
import { bellwethers, loadPulse, pulseModel, pulseTime, type EarningsEvent } from './market-pulse';
import { filingTools, readerRoute } from './filings';
import { lastCompletedSession, parseRating, tally, windowReturn } from './screens';

import { optionContracts, providerData, type MarketDataEnv } from './market-providers';
import { cleanHorizon, cleanTradingSymbol, getTradingPortfolio, predictForSymbol, TradingError } from './trading/engine';
import { getTradingRisk } from './trading/risk';
import { getNewsEventStudy } from './trading/event-study';
import { nextDayForecast } from './trading/next-day';
import { yahooIntraday } from './trading/intraday';
import { storyImpact } from './trading/story-impact';

export interface DataEnv extends MarketDataEnv { FRED_API_KEY?: string }
export { DataError } from './errors';
import { DataError } from './errors';

export interface Row {
  label: string; value: string; detail?: string; change?: number; change_label?: string; date?: string;
  symbol?: string; series?: string; story?: string; url?: string; destination?: string; points?: number[];
  forecast?: string; previous?: string; actual?: string; surprise?: number; ptr_id?: string; ptr_year?: number; current_value?: string;
  current_change?: number; held_since?: string; held_since_bound?: boolean;
}
export interface Pin { lat: number; lon: number; label: string; detail?: string; heading?: number; kind?: string }
export interface Section { title: string; rows: Row[]; total?: number }
export interface Point { x: string; value: number }
export interface Payload {
  title: string; source: string; url: string; as_of: string; note?: string;
  sections: Section[]; page?: { total: number; offset: number; limit: number }; chart?: { label: string; unit?: string; points: Point[] }; map?: { center: [number, number]; span: number; pins: Pin[] }; text: string;
}
type Draft = Omit<Payload, 'text' | 'as_of'> & { as_of?: string };
type Args = Record<string, string>;
export interface Param { type: 'string' | 'number'; description: string; enum?: string[]; required?: boolean }
export interface Tool { name: string; path: string; description: string; params: Record<string, Param>; run(args: Args, env: DataEnv): Promise<Draft> }

const agent = 'Mozilla/5.0 (compatible; Newswire/1.0)';
const sec = 'bryce-newswire admin@bryce-newswire.workers.dev';
const day = 86400000;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const ymd = (ms = Date.now()) => iso(ms).slice(0, 10);
const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const fmt = (value: number, places = 2) => value.toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places });
const money = (value: number) => {
  const abs = Math.abs(value);
  const [div, unit] = abs >= 1e12 ? [1e12, 'T'] : abs >= 1e9 ? [1e9, 'B'] : abs >= 1e6 ? [1e6, 'M'] : abs >= 1e3 ? [1e3, 'K'] : [1, ''];
  return `${value < 0 ? '−' : ''}$${fmt(abs / div, unit ? 1 : 0)}${unit}`;
};
const signed = (value: number, places = 2, suffix = '') => `${value > 0 ? '+' : value < 0 ? '−' : ''}${fmt(Math.abs(value), places)}${suffix}`;

async function mapLimited<T, U>(items: T[], load: (item: T, index: number) => Promise<U>, width = 3): Promise<U[]> {
  const result = new Array<U>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) { const index = next++; result[index] = await load(items[index], index); }
  }));
  return result;
}

async function get(url: string, init: RequestInit & { timeout?: number } = {}): Promise<Response> {
  const response = await fetch(url, { ...init, headers: { 'User-Agent': url.includes('yahoo.com') ? agent : sec, ...init.headers }, signal: AbortSignal.timeout(init.timeout ?? 8000) });
  if (!response.ok) throw new DataError(502, `${new URL(url).hostname} returned ${response.status}`);
  return response;
}
const getJSON = async <T>(url: string, init?: RequestInit & { timeout?: number }) => (await get(url, init)).json() as Promise<T>;
const getText = async (url: string, init?: RequestInit & { timeout?: number }) => (await get(url, init)).text();

function text(value: string | undefined, name: string, max: number, required = false): string {
  const clean = (value ?? '').trim();
  if (required && !clean) throw new DataError(400, `Missing ${name}`);
  if (clean.length > max || clean.includes('\0')) throw new DataError(400, `Invalid ${name}`);
  return clean;
}
function number(value: string | undefined, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (['days', 'limit'].includes(name) && !Number.isInteger(parsed)) || parsed < min || parsed > max) throw new DataError(400, `Invalid ${name}`);
  return parsed;
}
function pick(value: string | undefined, name: string, options: string[], fallback: string): string {
  const clean = (value ?? fallback).trim().toLowerCase() || fallback;
  if (!options.includes(clean)) throw new DataError(400, `Invalid ${name}; use ${options.join(', ')}`);
  return clean;
}

export function render(payload: Omit<Payload, 'text'>): string {
  const lines = [`${payload.title}`, `Source: ${payload.source} ${payload.url} · as of ${payload.as_of}`];
  if (payload.note) lines.push(payload.note);
  for (const section of payload.sections) {
    lines.push('', `${section.title}:`);
    const rows = section.title === 'All reported positions' ? section.rows.slice(0, 25) : section.rows;
    for (const row of rows) {
      const change = row.change_label ?? (row.change !== undefined ? signed(row.change, 2, '%') : '');
      lines.push(row.label ? `- ${row.label}${row.symbol && row.symbol !== row.label ? ` (${row.symbol})` : ''}: ${row.value}${change ? ` (${change})` : ''}${row.detail ? ` · ${row.detail}` : ''}${row.date ? ` · ${row.date}` : ''}${row.url ? ` ${row.url}` : ''}` : row.value);
    }
    if (rows.length < section.rows.length) lines.push(`… ${payload.page?.total ?? section.rows.length} reported positions available in pages.`);
  }
  if (payload.chart?.points.length) {
    const points = payload.chart.points;
    const step = Math.max(1, Math.ceil(points.length / 24));
    lines.push('', `${payload.chart.label}${payload.chart.unit ? ` (${payload.chart.unit})` : ''}: ${points.filter((_, i) => i % step === 0 || i === points.length - 1).map(p => `${p.x} ${p.value}`).join('; ')}`);
  }
  return lines.join('\n');
}

// FRED

interface Spec { id: string; label: string; unit: string; transform?: 'yoy' | 'diff'; places?: number }
const catalog: { key: string; title: string; items: Spec[] }[] = [
  { key: 'fed', title: 'Fed policy', items: [
    { id: 'DFEDTARU', label: 'Fed target, upper', unit: '%' }, { id: 'DFEDTARL', label: 'Fed target, lower', unit: '%' },
    { id: 'EFFR', label: 'Effective fed funds', unit: '%' }, { id: 'SOFR', label: 'SOFR', unit: '%' },
    { id: 'WALCL', label: 'Fed balance sheet', unit: '$M', places: 0 },
  ] },
  { key: 'jobs', title: 'Jobs', items: [
    { id: 'PAYEMS', label: 'Nonfarm payrolls, monthly change', unit: 'K', transform: 'diff', places: 0 }, { id: 'UNRATE', label: 'Unemployment rate', unit: '%', places: 1 },
    { id: 'ICSA', label: 'Initial jobless claims', unit: '', places: 0 }, { id: 'JTSJOL', label: 'Job openings', unit: 'K', places: 0 },
    { id: 'CES0500000003', label: 'Average hourly earnings, y/y', unit: '%', transform: 'yoy', places: 1 },
  ] },
  { key: 'inflation', title: 'Inflation', items: [
    { id: 'CPIAUCNS', label: 'CPI, y/y', unit: '%', transform: 'yoy', places: 1 }, { id: 'CPILFENS', label: 'Core CPI, y/y', unit: '%', transform: 'yoy', places: 1 },
    { id: 'PCEPILFE', label: 'Core PCE, y/y', unit: '%', transform: 'yoy', places: 1 }, { id: 'T5YIE', label: '5-year breakeven inflation', unit: '%' },
  ] },
  { key: 'growth', title: 'Growth', items: [
    { id: 'GDPC1', label: 'Real GDP, y/y', unit: '%', transform: 'yoy', places: 1 }, { id: 'UMCSENT', label: 'Consumer sentiment', unit: '', places: 1 },
    { id: 'RSAFS', label: 'Retail sales, y/y', unit: '%', transform: 'yoy', places: 1 }, { id: 'INDPRO', label: 'Industrial production, y/y', unit: '%', transform: 'yoy', places: 1 },
  ] },
  { key: 'rates', title: 'Rates and money', items: [
    { id: 'DGS2', label: '2-year Treasury', unit: '%' }, { id: 'DGS10', label: '10-year Treasury', unit: '%' },
    { id: 'T10Y2Y', label: '10-year minus 2-year', unit: 'pp' }, { id: 'MORTGAGE30US', label: '30-year mortgage', unit: '%' },
    { id: 'M2SL', label: 'M2 money supply, y/y', unit: '%', transform: 'yoy', places: 1 },
  ] },
  { key: 'credit', title: 'Credit spreads', items: [
    { id: 'BAMLC0A0CM', label: 'Investment grade OAS', unit: '%' }, { id: 'BAMLC0A4CBBB', label: 'BBB OAS', unit: '%' },
    { id: 'BAMLH0A0HYM2', label: 'High yield OAS', unit: '%' }, { id: 'BAMLH0A3HYC', label: 'CCC and lower OAS', unit: '%' },
  ] },
  { key: 'global', title: 'Global 10-year yields (monthly average)', items: [
    { id: 'IRLTLT01DEM156N', label: 'Germany', unit: '%' }, { id: 'IRLTLT01GBM156N', label: 'United Kingdom', unit: '%' },
    { id: 'IRLTLT01JPM156N', label: 'Japan', unit: '%' }, { id: 'IRLTLT01FRM156N', label: 'France', unit: '%' },
    { id: 'IRLTLT01ITM156N', label: 'Italy', unit: '%' }, { id: 'IRLTLT01CAM156N', label: 'Canada', unit: '%' },
    { id: 'IRLTLT01AUM156N', label: 'Australia', unit: '%' },
  ] },
  { key: 'prices', title: 'Producer prices', items: [
    { id: 'WPU101', label: 'Iron and steel PPI, y/y', unit: '%', transform: 'yoy', places: 1 }, { id: 'PPIACO', label: 'All commodities PPI, y/y', unit: '%', transform: 'yoy', places: 1 },
  ] },
];
const specs = new Map(catalog.flatMap(group => group.items.map(item => [item.id, item] as const)));

interface Observation { date: string; value: number }
interface SeriesData { id: string; title: string; units: string; frequency: string; updated: string; observations: Observation[] }

async function fred(id: string, env: DataEnv, start: string): Promise<SeriesData> {
  const saved = await env.DB.prepare('SELECT payload, updated_at FROM econ_series WHERE id = ?').bind(id).first<{ payload: string; updated_at: string }>();
  const snapshot = (failed: boolean): SeriesData => {
    const data = JSON.parse(saved!.payload) as SeriesData;
    return { ...data, title: data.title.replace(/, (?:y\/y|monthly change)$/, ''), units: specs.get(id)?.transform === 'yoy' ? '' : data.units, updated: `collector snapshot ${saved!.updated_at}${failed ? '; upstream unavailable' : ''}`, observations: data.observations.filter(o => o.date >= start) };
  };
  if (saved && Date.now() - Date.parse(saved.updated_at) < 3600000 && start >= (JSON.parse(saved.payload) as SeriesData).observations[0]?.date) return snapshot(false);
  try { return await cached(`fred/v2/${id}/${start}/${env.FRED_API_KEY ? 'api' : 'csv'}`, 3600, async () => {
    if (env.FRED_API_KEY) {
      const key = encodeURIComponent(env.FRED_API_KEY);
      const [meta, data] = await Promise.all([
        getJSON<{ seriess?: { title: string; units: string; frequency: string; last_updated: string }[] }>(`https://api.stlouisfed.org/fred/series?series_id=${id}&api_key=${key}&file_type=json`),
        getJSON<{ observations?: { date: string; value: string }[] }>(`https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${key}&file_type=json&observation_start=${start}`),
      ]);
      const info = meta.seriess?.[0];
      if (!info) throw new DataError(404, `No FRED series ${id}`);
      return { id, title: info.title, units: info.units, frequency: info.frequency, updated: info.last_updated,
        observations: (data.observations ?? []).filter(o => o.value.trim() !== '' && o.value !== '.').map(o => ({ date: o.date, value: Number(o.value) })).filter(o => Number.isFinite(o.value)) };
    }
    const response = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${start}`, { headers: { 'User-Agent': sec, Accept: 'text/csv' }, signal: AbortSignal.timeout(8000) });
    if (response.status === 404) throw new DataError(404, `No FRED series ${id}`);
    if (!response.ok) throw new DataError(502, `FRED returned ${response.status}`);
    const lines = (await response.text()).trim().split('\n');
    if (!lines[0]?.includes(',')) throw new DataError(404, `No FRED series ${id}`);
    const observations = lines.slice(1).flatMap(line => {
      const [date, raw = ''] = line.split(',');
      const value = Number(raw);
      return date && raw.trim() && raw.trim() !== '.' && Number.isFinite(value) ? [{ date: date.trim(), value }] : [];
    });
    const spec = specs.get(id);
    return { id, title: spec?.label.replace(/, (?:y\/y|monthly change)$/, '') ?? id, units: spec?.transform === 'yoy' ? '' : spec?.unit ?? '', frequency: '', updated: '', observations };
  }); } catch (error) {
    if (!saved || Date.now() - Date.parse(saved.updated_at) > 7 * day) throw error;
    return snapshot(true);
  }
}

function before(values: Observation[], ms: number): Observation | undefined {
  for (let i = values.length - 1; i >= 0; i--) if (Date.parse(values[i].date) <= ms) return values[i];
  return undefined;
}

function transformed(observations: Observation[], transform: Spec['transform']): Observation[] {
  if (!transform) return observations;
  return observations.flatMap((point, index) => {
    if (transform === 'diff') return index ? [{ date: point.date, value: point.value - observations[index - 1].value }] : [];
    const target = Date.parse(point.date) - 365 * day;
    const base = before(observations, target + 5 * day);
    return base && Date.parse(base.date) >= target - 40 * day ? [{ date: point.date, value: (point.value / base.value - 1) * 100 }] : [];
  });
}

const seriesID = (value: string | undefined) => {
  const id = text(value, 'id', 40, true).toUpperCase();
  if (!/^[A-Z0-9_.]{2,40}$/.test(id)) throw new DataError(400, 'Invalid id');
  return id;
};
const fredURL = (id: string) => `https://fred.stlouisfed.org/series/${id}`;
const thin = <T>(values: T[], max: number) => values.length <= max ? values : Array.from({ length: max }, (_, i) => values[Math.round(i * (values.length - 1) / (max - 1))]);

async function latest(spec: Spec, env: DataEnv): Promise<Row> {
  const start = ymd(Date.now() - (spec.transform === 'yoy' ? 3 : 2) * 365 * day);
  try {
    const data = await fred(spec.id, env, start);
    const values = transformed(data.observations, spec.transform);
    const last = values.at(-1), previous = values.at(-2);
    if (!last) throw new Error('empty');
    const places = spec.places ?? 2;
    const unit = spec.unit === '%' || spec.unit === 'pp' ? spec.unit === '%' ? '%' : ' pp' : spec.unit ? ` ${spec.unit}` : '';
    const delta = previous ? last.value - previous.value : undefined;
    return { label: spec.label, value: `${spec.transform === 'diff' ? signed(last.value, places) : fmt(last.value, places)}${unit}`, date: last.date, series: spec.id,
      detail: data.updated.includes('collector snapshot') ? data.updated : undefined, change_label: delta === undefined ? undefined : `${signed(delta, places)} vs prior`, points: thin(values.slice(-36).map(v => round(v.value, 3)), 36) };
  } catch {
    return { label: spec.label, value: 'unavailable', detail: 'Upstream lookup failed; retry this id with series. Do not infer a value.', series: spec.id };
  }
}

// Yahoo

async function quoteRows(symbols: [string, string][], env: DataEnv): Promise<Row[]> {
  const loaded = await Promise.all(symbols.map(async ([symbol, label]) => ({ label, symbol, value: await quote(symbol, env) })));
  return loaded.map(({ label, symbol, value }) => value ? quoteRow(value, label) : { label, symbol, value: 'unavailable' });
}
function quoteRow(q: Omit<Quote, 'match'>, label?: string): Row {
  const minor = minorCurrency(q.currency);
  const price = minor ? q.price / 100 : q.price;
  return { label: label ?? q.name, symbol: q.symbol, value: `${fmt(price, price >= 1000 ? 0 : price < 10 ? 4 : 2)}${q.currency && q.currency !== 'USD' ? ` ${minor ?? q.currency}` : ''}`,
    change: round(q.changePercent), date: q.time, points: q.points,
    detail: `${q.source ?? 'Yahoo Finance'} · ${q.dataStatus ?? q.state} · observed ${q.time}${q.fetchedAt ? ` · fetched ${q.fetchedAt}` : ''}` };
}
export function minorCurrency(code: string): string | null {
  return ({ GBp: 'GBP', GBX: 'GBP', ILA: 'ILS', ZAc: 'ZAR', ZAC: 'ZAR' } as Record<string, string>)[code] ?? null;
}

const boards: Record<string, { title: string; sections: { title: string; symbols: [string, string][] }[] }> = {
  world: { title: 'World equity indices', sections: [
    { title: 'Americas', symbols: [['^GSPC', 'S&P 500'], ['^IXIC', 'Nasdaq Composite'], ['^DJI', 'Dow Jones'], ['^RUT', 'Russell 2000'], ['^GSPTSE', 'S&P/TSX'], ['^BVSP', 'Bovespa'], ['^MXX', 'IPC Mexico']] },
    { title: 'Europe', symbols: [['^STOXX50E', 'Euro Stoxx 50'], ['^FTSE', 'FTSE 100'], ['^GDAXI', 'DAX'], ['^FCHI', 'CAC 40'], ['FTSEMIB.MI', 'FTSE MIB'], ['^IBEX', 'IBEX 35'], ['^SSMI', 'SMI']] },
    { title: 'Asia-Pacific', symbols: [['^N225', 'Nikkei 225'], ['^HSI', 'Hang Seng'], ['000001.SS', 'Shanghai Composite'], ['^KS11', 'KOSPI'], ['^TWII', 'Taiwan Weighted'], ['^AXJO', 'S&P/ASX 200'], ['^NSEI', 'Nifty 50']] },
  ] },
  fx: { title: 'Currencies', sections: [
    { title: 'Majors', symbols: [['DX-Y.NYB', 'Dollar index'], ['EURUSD=X', 'EUR/USD'], ['GBPUSD=X', 'GBP/USD'], ['JPY=X', 'USD/JPY'], ['CHF=X', 'USD/CHF'], ['CAD=X', 'USD/CAD'], ['AUDUSD=X', 'AUD/USD']] },
    { title: 'Emerging and Asia', symbols: [['CNY=X', 'USD/CNY'], ['INR=X', 'USD/INR'], ['KRW=X', 'USD/KRW'], ['MXN=X', 'USD/MXN'], ['BRL=X', 'USD/BRL'], ['TRY=X', 'USD/TRY']] },
    { title: 'Crypto', symbols: [['BTC-USD', 'Bitcoin'], ['ETH-USD', 'Ether']] },
  ] },
  commodities: { title: 'Commodities', sections: [
    { title: 'Energy', symbols: [['CL=F', 'WTI crude'], ['BZ=F', 'Brent crude'], ['NG=F', 'Natural gas'], ['RB=F', 'RBOB gasoline'], ['HO=F', 'Heating oil']] },
    { title: 'Metals', symbols: [['GC=F', 'Gold'], ['SI=F', 'Silver'], ['HG=F', 'Copper'], ['PL=F', 'Platinum'], ['PA=F', 'Palladium'], ['HRC=F', 'US hot-rolled steel']] },
    { title: 'Agriculture', symbols: [['ZC=F', 'Corn'], ['ZW=F', 'Wheat'], ['ZS=F', 'Soybeans'], ['KC=F', 'Coffee'], ['SB=F', 'Sugar'], ['CC=F', 'Cocoa'], ['LE=F', 'Live cattle']] },
  ] },
  rates: { title: 'US rates', sections: [
    { title: 'Treasury yields', symbols: [['^IRX', '13-week bill'], ['^FVX', '5-year'], ['^TNX', '10-year'], ['^TYX', '30-year']] },
    { title: 'Futures', symbols: [['ZQ=F', '30-day fed funds'], ['ZT=F', '2-year note'], ['ZN=F', '10-year note'], ['ZB=F', 'Treasury bond']] },
  ] },
};

interface YahooSession { cookie: string; crumb: string }
async function yahooSession(refresh = false): Promise<YahooSession> {
  const load = async () => {
    const first = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': agent }, redirect: 'manual', signal: AbortSignal.timeout(6000) });
    const cookie = first.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const crumb = await (await get('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { Cookie: cookie } })).text();
    if (!crumb || crumb.includes('<')) throw new DataError(502, 'Yahoo session unavailable');
    return { cookie, crumb };
  };
  return refresh ? load() : cached('yahoo/session/v1', 3600, load);
}
async function yahooAuthed<T>(url: string, init: RequestInit = {}): Promise<T> {
  for (const refresh of [false, true]) {
    const session = await yahooSession(refresh);
    const response = await fetch(`${url}${url.includes('?') ? '&' : '?'}crumb=${encodeURIComponent(session.crumb)}`, { ...init, headers: { 'User-Agent': agent, Cookie: session.cookie, ...init.headers }, signal: AbortSignal.timeout(8000) });
    if (response.status === 401 || response.status === 403) continue;
    if (!response.ok) throw new DataError(502, `Yahoo returned ${response.status}`);
    return response.json() as Promise<T>;
  }
  throw new DataError(502, 'Yahoo rejected the session');
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function yahooRaw(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = objectValue(value).raw;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}
function yahooFormatted(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const formatted = objectValue(value).fmt;
  if (typeof formatted === 'string' && formatted) return formatted;
  const raw = yahooRaw(value);
  return raw === undefined ? undefined : String(raw);
}

// Economic calendar: ForexFactory publishes only the current week, so every fetch is kept in D1 and last week's forecasts survive.

interface EconEvent { id: string; country: string; title: string; at: string; impact: string; forecast: string; previous: string }
async function econEvents(env: DataEnv): Promise<EconEvent[]> {
  const { results } = await env.DB.prepare('SELECT * FROM econ_events WHERE at >= ? ORDER BY at').bind(iso(Date.now() - 8 * day)).all<EconEvent>();
  return results;
}

/** ForexFactory rate-limits Cloudflare's shared egress, so the Mac mini monitor fetches the week and posts it here. */
export async function storeEconEvents(value: unknown, env: DataEnv) {
  const list = (value as { events?: unknown } | null)?.events;
  if (!Array.isArray(list) || !list.length || list.length > 400) throw new DataError(400, 'Expected 1-400 events');
  const clean = (v: unknown, max: number) => typeof v === 'string' && v.length <= max ? v.trim() : '';
  const now = iso();
  const events = list.flatMap(item => {
    const e = item as Record<string, unknown>;
    const at = Date.parse(clean(e.date, 40));
    const title = clean(e.title, 120), country = clean(e.country, 8);
    return title && country && Number.isFinite(at) ? [{ id: `${country}|${title}|${clean(e.date, 40).slice(0, 10)}`, country, title, at: iso(at), impact: clean(e.impact, 20), forecast: clean(e.forecast, 30), previous: clean(e.previous, 30) }] : [];
  });
  for (let i = 0; i < events.length; i += 50) {
    await env.DB.batch(events.slice(i, i + 50).map(e => env.DB.prepare("INSERT INTO econ_events (id, country, title, at, impact, forecast, previous, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at, impact = excluded.impact, forecast = CASE WHEN excluded.forecast = '' THEN econ_events.forecast ELSE excluded.forecast END, previous = excluded.previous, updated_at = excluded.updated_at")
      .bind(e.id, e.country, e.title, e.at, e.impact, e.forecast, e.previous, now)));
  }
  return Response.json({ stored: events.length }, { status: 201 });
}

interface Measure { series: string; transform: 'mom' | 'yoy' | 'level' | 'diff' | 'thousands'; lag: number; unit: '%' | 'K' | 'M'; places: number; surprise: number }
const measures: [RegExp, Measure][] = [
  [/^CPI m\/m$/, { series: 'CPIAUCSL', transform: 'mom', lag: 1, unit: '%', places: 1, surprise: 0.2 }],
  [/^Core CPI m\/m$/, { series: 'CPILFESL', transform: 'mom', lag: 1, unit: '%', places: 1, surprise: 0.2 }],
  [/^CPI y\/y$/, { series: 'CPIAUCNS', transform: 'yoy', lag: 1, unit: '%', places: 1, surprise: 0.2 }],
  [/^Non-Farm Employment Change$/, { series: 'PAYEMS', transform: 'diff', lag: 1, unit: 'K', places: 0, surprise: 75 }],
  [/^Unemployment Rate$/, { series: 'UNRATE', transform: 'level', lag: 1, unit: '%', places: 1, surprise: 0.2 }],
  [/^Average Hourly Earnings m\/m$/, { series: 'CES0500000003', transform: 'mom', lag: 1, unit: '%', places: 1, surprise: 0.2 }],
  [/^Core PCE Price Index m\/m$/, { series: 'PCEPILFE', transform: 'mom', lag: 1, unit: '%', places: 1, surprise: 0.2 }],
  [/^PPI m\/m$/, { series: 'PPIFIS', transform: 'mom', lag: 1, unit: '%', places: 1, surprise: 0.3 }],
  [/^Retail Sales m\/m$/, { series: 'RSAFS', transform: 'mom', lag: 1, unit: '%', places: 1, surprise: 0.5 }],
  [/^JOLTS Job Openings$/, { series: 'JTSJOL', transform: 'thousands', lag: 2, unit: 'M', places: 2, surprise: 0.4 }],
  [/^Unemployment Claims$/, { series: 'ICSA', transform: 'thousands', lag: 0, unit: 'K', places: 0, surprise: 20 }],
  [/^(Advance|Prelim|Final) GDP q\/q$/, { series: 'A191RL1Q225SBEA', transform: 'level', lag: 3, unit: '%', places: 1, surprise: 0.7 }],
];
export function measureFor(country: string, title: string): Measure | undefined {
  return country === 'USD' ? measures.find(([pattern]) => pattern.test(title))?.[1] : undefined;
}
export function parseFigure(value: string): number | undefined {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([KMB%]?)$/i.exec(value.trim().replace(/,/g, '').replace(/−/g, '-'));
  return match && Number.isFinite(Number(match[1])) ? Number(match[1]) : undefined;
}

interface Actual { value: number; text: string; surprise?: number; big: boolean; period: string }
async function actual(event: EconEvent, env: DataEnv): Promise<Actual | undefined> {
  const measure = measureFor(event.country, event.title);
  if (!measure || Date.parse(event.at) > Date.now()) return undefined;
  const data = await fred(measure.series, env, ymd(Date.now() - 800 * day)).catch(() => null);
  return data ? actualFrom(event, measure, data.observations) : undefined;
}
export function actualFrom(event: { at: string; forecast: string }, measure: Measure, points: Observation[]): Actual | undefined {
  const released = new Date(event.at);
  let index = -1;
  if (measure.series === 'ICSA') {
    for (let i = points.length - 1; i >= 0 && index < 0; i--) {
      const gap = (released.getTime() - Date.parse(`${points[i].date}T12:00:00Z`)) / day;
      if (gap >= 3 && gap <= 9) index = i;
    }
  } else if (measure.series === 'A191RL1Q225SBEA') {
    const quarterStart = new Date(Date.UTC(released.getUTCFullYear(), Math.floor(released.getUTCMonth() / 3) * 3 - 3, 1));
    index = points.findIndex(p => p.date === ymd(quarterStart.getTime()));
  } else {
    const target = new Date(Date.UTC(released.getUTCFullYear(), released.getUTCMonth() - measure.lag, 1));
    index = points.findIndex(p => p.date === ymd(target.getTime()));
  }
  if (index < 0) return undefined;
  const point = points[index];
  let value: number;
  switch (measure.transform) {
    case 'mom': if (index < 1 || points[index - 1].value === 0 || points[index - 1].date !== ymd(Date.UTC(released.getUTCFullYear(), released.getUTCMonth() - measure.lag - 1, 1))) return undefined; value = (point.value / points[index - 1].value - 1) * 100; break;
    case 'yoy': { const base = points.find(p => p.date === `${Number(point.date.slice(0, 4)) - 1}${point.date.slice(4)}`); if (!base || base.value === 0) return undefined; value = (point.value / base.value - 1) * 100; break; }
    case 'diff': if (index < 1 || points[index - 1].date !== ymd(Date.UTC(released.getUTCFullYear(), released.getUTCMonth() - measure.lag - 1, 1))) return undefined; value = point.value - points[index - 1].value; break;
    case 'thousands': value = point.value / 1000; break;
    default: value = point.value;
  }
  value = round(value, measure.places);
  const suffix = /([KMB%])$/i.exec(event.forecast.trim())?.[1]?.toUpperCase();
  const rawForecast = parseFigure(event.forecast);
  const scales: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9 };
  const forecast = rawForecast === undefined || (suffix === '%' && measure.unit !== '%') || (suffix && suffix !== '%' && measure.unit === '%') ? undefined : rawForecast * (suffix && scales[suffix] && scales[measure.unit] ? scales[suffix] / scales[measure.unit] : 1);
  const surprise = forecast === undefined ? undefined : round(value - forecast, Math.max(measure.places, 1));
  return { value, text: `${fmt(value, measure.places)}${measure.unit}`, surprise, big: surprise !== undefined && Math.abs(surprise) >= measure.surprise, period: point.date };
}
/** US high-impact events around a cutoff: releases already out (with their surprise) and scheduled ones still ahead. */
export async function pulseCalendar(env: DataEnv, asOf: number, historyHours: number) {
  const { results } = await env.DB.prepare("SELECT * FROM econ_events WHERE country = 'USD' AND impact IN ('High', 'Medium') AND at >= ? AND at <= ? ORDER BY at")
    .bind(iso(asOf - (historyHours + 24) * 3600000), iso(asOf + 24 * 3600000)).all<EconEvent>();
  return Promise.all(results.map(async e => {
    const measure = measureFor(e.country, e.title);
    const a = e.impact === 'High' && Date.parse(e.at) <= Math.min(asOf, Date.now()) ? await actual(e, env).catch(() => undefined) : undefined;
    return { title: e.title, at: e.at, impact: e.impact, forecast: e.forecast || null, actual: a?.text ?? null, surprise: a?.surprise ?? null, threshold: measure?.surprise ?? null };
  }));
}

/** The company's confirmed next report date, or null when Yahoo has none or only an estimate. Throws when the calendar cannot be read. */
export async function confirmedReportDate(symbol: string): Promise<number | null> {
  const data = await yahooAuthed<{ quoteSummary?: { result?: Record<string, unknown>[] } }>(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=calendarEvents`);
  const result = data.quoteSummary?.result?.[0];
  if (!result) throw new DataError(502, `No Yahoo calendar for ${symbol}`);
  const calendar = objectValue(objectValue(result.calendarEvents).earnings);
  const when = yahooRaw(Array.isArray(calendar.earningsDate) ? calendar.earningsDate[0] : undefined);
  return when === undefined || calendar.isEarningsDateEstimate === true ? null : when * 1000;
}

// Bellwether report dates, consensus EPS and the matching reported quarter, refreshed by the cron trigger because 21 Yahoo
// requests do not fit in one pulse request's subrequest budget. Live only: Yahoo does not keep past estimates.
type EarningsFeed = { events: EarningsEvent[]; loaded: number; requested: number; error?: string };
export async function refreshEarnings(env: DataEnv): Promise<EarningsFeed> {
  type SummaryResult = { quoteSummary?: { result?: Record<string, unknown>[] } };
  const symbols = Object.keys(bellwethers);
  const stored = await env.DB.prepare('SELECT payload FROM bellwether_earnings WHERE id = 1').first<{ payload: string }>().catch(() => null);
  const previous = new Map((stored ? (JSON.parse(stored.payload) as EarningsFeed).events : []).map(e => [e.symbol, e]));
  const results: PromiseSettledResult<EarningsEvent | null>[] = [];
  await yahooSession();
  for (let i = 0; i < symbols.length; i += 4) results.push(...await Promise.allSettled(symbols.slice(i, i + 4).map(async symbol => {
    const data = await yahooAuthed<SummaryResult>(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${symbol}?modules=calendarEvents,earningsHistory`);
    const result = data.quoteSummary?.result?.[0];
    if (!result) throw new Error(`No Yahoo summary for ${symbol}`);
    const calendar = objectValue(objectValue(result.calendarEvents).earnings);
    const when = yahooRaw(Array.isArray(calendar.earningsDate) ? calendar.earningsDate[0] : undefined);
    if (when === undefined || calendar.isEarningsDateEstimate === true) return null;
    const at = when * 1000;
    // The reported quarter must end shortly before this report; an older quarter belongs to the previous report.
    const history = objectValue(result.earningsHistory).history;
    const match = (Array.isArray(history) ? history : []).map(objectValue)
      .map(h => ({ end: (yahooRaw(h.quarter) ?? 0) * 1000, actual: yahooRaw(h.epsActual), estimate: yahooRaw(h.epsEstimate), surprise: yahooRaw(h.surprisePercent) }))
      .find(h => h.end < at && at - h.end < 80 * day && h.actual !== undefined && at <= Date.now());
    return { symbol, at: iso(at), estimate: match?.estimate ?? yahooRaw(calendar.earningsAverage) ?? null, actual: match?.actual ?? null,
      surprise: match?.surprise ?? (match?.actual !== undefined && match.estimate ? (match.actual - match.estimate) / Math.abs(match.estimate) : null) };
  })));
  // A symbol that failed this time keeps its last good row.
  const events = symbols.flatMap((symbol, i) => {
    const r = results[i];
    const value = r.status === 'fulfilled' ? r.value : previous.get(symbol) ?? null;
    return value ? [value] : [];
  });
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  const feed: EarningsFeed = { events, loaded: results.filter(r => r.status === 'fulfilled').length, requested: symbols.length,
    ...(failure ? { error: String(failure.reason instanceof Error ? failure.reason.message : failure.reason).slice(0, 160) } : {}) };
  await env.DB.prepare('INSERT INTO bellwether_earnings (id, payload, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at')
    .bind(JSON.stringify(feed), iso()).run();
  return feed;
}

export async function pulseEarnings(env: DataEnv): Promise<EarningsFeed> {
  const row = await env.DB.prepare('SELECT payload, updated_at FROM bellwether_earnings WHERE id = 1').first<{ payload: string; updated_at: string }>();
  if (!row) return { events: [], loaded: 0, requested: Object.keys(bellwethers).length, error: 'Earnings calendar has not been collected yet' };
  const feed = JSON.parse(row.payload) as EarningsFeed;
  return Date.now() - Date.parse(row.updated_at) > 2 * 3600000 ? { ...feed, error: `Earnings calendar last refreshed ${row.updated_at}` } : feed;
}

const newYorkDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
// Nasdaq's calendar lists every company with a scheduled report on a day, with market cap. Unlike a ranked screener pool, it does not drop a large company for being ranked too low.
async function nasdaqEarningsDay(date: string): Promise<{ rows: Record<string, string>[]; fetchedAt: number }> {
  return cached(`nasdaq/earnings/v2/${date}`, 3600, async () => {
    const response = await fetch(`https://api.nasdaq.com/api/calendar/earnings?date=${date}`, { headers: { 'User-Agent': agent, Accept: 'application/json', Origin: 'https://www.nasdaq.com', Referer: 'https://www.nasdaq.com/' }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new DataError(502, `Nasdaq returned ${response.status}`);
    const body = await response.json() as { data?: { rows?: Record<string, string>[] | null } };
    if (!body.data || !(body.data.rows === null || Array.isArray(body.data.rows))) throw new DataError(502, 'Nasdaq returned an invalid calendar');
    return { rows: body.data.rows ?? [], fetchedAt: Date.now() };
  });
}

async function nasdaqEarningsSoon(days: number, limit: number): Promise<Draft> {
  const fetched = Date.now();
  const dates = Array.from({ length: days + 1 }, (_, i) => newYorkDate.format(new Date(fetched + i * day)))
    .filter(date => ![0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay()));
  const loaded = await Promise.allSettled(dates.map(nasdaqEarningsDay));
  const failedDays = dates.filter((_, i) => loaded[i].status === 'rejected');
  const listed: { date: string; symbol: string; name: string; cap: number; time: string; eps: string; estimates: string }[] = [];
  const seen = new Set<string>();
  loaded.forEach((result, i) => {
    if (result.status !== 'fulfilled') return;
    for (const r of result.value.rows) {
      const symbol = r.symbol ?? '', cap = Number((r.marketCap ?? '').replace(/[$,]/g, ''));
      if (!/^[A-Z]{1,5}$/.test(symbol) || !Number.isFinite(cap) || cap < 10e9 || seen.has(`${dates[i]}:${symbol}`)) continue;
      seen.add(`${dates[i]}:${symbol}`);
      listed.push({ date: dates[i], symbol, name: r.name || symbol, cap, time: r.time ?? '', eps: r.epsForecast ?? '', estimates: r.noOfEsts ?? '' });
    }
  });
  listed.sort((a, b) => a.date.localeCompare(b.date) || b.cap - a.cap);
  const timing: Record<string, string> = { 'time-pre-market': 'Before open', 'time-after-hours': 'After close' };
  const rows = listed.slice(0, limit).map(e => {
    const when = new Date(`${e.date}T12:00:00Z`);
    return { label: e.name, symbol: e.symbol, value: when.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }), date: when.toISOString(),
      detail: [timing[e.time] ?? 'Time not given', `cap ${money(e.cap)}`, e.eps && `EPS estimate ${e.eps}`, e.estimates && `${e.estimates} estimates`].filter(Boolean).join(' · ') };
  });
  const fetchedTimes = loaded.flatMap(result => result.status === 'fulfilled' ? [result.value.fetchedAt] : []);
  const note = `${listed.length} qualifying calendar entries with a market cap of $10B or more are scheduled to report from ${dates[0]} to ${dates[dates.length - 1]}; showing ${rows.length}, nearest date first and largest first within a day. Entries with missing market cap or tickers outside 1–5 letters are excluded. Nasdaq does not say whether dates are confirmed, so they can move.${failedDays.length ? ` Could not load ${failedDays.join(', ')}, so companies scheduled on those days are missing.` : ''}${fetchedTimes.length ? ` Calendar data fetched between ${iso(Math.min(...fetchedTimes))} and ${iso(Math.max(...fetchedTimes))}.` : ' No calendar data was available.'} Calculated ${iso(fetched)}.`;
  return { title: `Reporting in the next ${days} days`, source: 'Nasdaq earnings calendar (unofficial)', url: 'https://www.nasdaq.com/market-activity/earnings', note, sections: [{ title: 'Results', rows }] };
}

function eventRow(e: EconEvent, a?: Actual): Row {
  const time = new Date(e.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  const parts = [e.impact === 'High' ? 'High impact' : e.impact === 'Medium' ? 'Medium impact' : e.impact, e.forecast && `Forecast ${e.forecast}`, e.previous && `Previous ${e.previous}`].filter(Boolean);
  const surprise = a?.surprise === undefined ? undefined : a.surprise === 0 ? 'In line with forecast' : `${a.surprise > 0 ? 'Above' : 'Below'} forecast by ${fmt(Math.abs(a.surprise), 2).replace(/\.?0+$/, '')}`;
  return { label: `${e.country} ${e.title}`, value: a ? a.text : Date.parse(e.at) <= Date.now() ? 'Actual unavailable' : time, detail: parts.join(' · '), change_label: a ? surprise ?? `Released ${time}` : undefined, date: e.at,
    forecast: e.forecast || undefined, previous: e.previous || undefined, actual: a?.text, surprise: a?.surprise, series: measureFor(e.country, e.title)?.series };
}


export async function storePublicSources(value: unknown, env: DataEnv): Promise<Response> {
  const input = value as { rows?: Row[] } | null;
  if (!input || !Array.isArray(input.rows) || !input.rows.length || input.rows.length > 200 || input.rows.some(row => !row || typeof row.label !== 'string' || row.label.length > 500 || typeof row.url !== 'string' || !row.url.startsWith('https://news.google.com/') || typeof row.value !== 'string' || row.value.length > 200 || (row.detail !== undefined && (typeof row.detail !== 'string' || row.detail.length > 600)) || (row.date !== undefined && !Number.isFinite(Date.parse(row.date))))) throw new DataError(400, 'Invalid public source snapshot');
  const rows = input.rows.map(row => ({ label: row.label, value: row.value, url: row.url, date: row.date, detail: row.detail }));
  await env.DB.prepare('INSERT INTO public_sources (id, payload, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at').bind(JSON.stringify(rows), iso()).run();
  return Response.json({ stored: rows.length }, { status: 201 });
}

export async function storeEconSeries(value: unknown, env: DataEnv): Promise<Response> {
  const input = value as { id?: string; observations?: Observation[] } | null;
  if (!input || !economicSeriesIDs.includes(input.id ?? '') || !Array.isArray(input.observations) || !input.observations.length || input.observations.length > 2500 || input.observations.some(o => !o || typeof o.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.date) || !Number.isFinite(Date.parse(o.date)) || ymd(Date.parse(o.date)) !== o.date || o.date > ymd() || typeof o.value !== 'number' || !Number.isFinite(o.value))) throw new DataError(400, 'Invalid economic series snapshot');
  const id = input.id!, spec = specs.get(id);
  const data: SeriesData = { id, title: spec?.label.replace(/, (?:y\/y|monthly change)$/, '') ?? id, units: spec?.transform === 'yoy' ? '' : spec?.unit ?? '', frequency: '', updated: '', observations: input.observations.sort((a, b) => a.date.localeCompare(b.date)) };
  await env.DB.prepare('INSERT INTO econ_series (id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at').bind(id, JSON.stringify(data), iso()).run();
  return Response.json({ stored: data.observations.length }, { status: 201 });
}

export async function storeEconHistory(value: unknown, env: DataEnv): Promise<Response> {
  const input = value as { date?: unknown; rows?: unknown } | null;
  if (!input || typeof input.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !Number.isFinite(Date.parse(input.date)) || ymd(Date.parse(input.date)) !== input.date || input.date > ymd() || !Array.isArray(input.rows) || input.rows.length > 300) throw new DataError(400, 'Invalid historical calendar');
  const rows: Row[] = input.rows.map(raw => {
    if (!raw || typeof raw !== 'object') throw new DataError(400, 'Invalid historical row');
    const row = raw as Record<string, unknown>;
    const field = (key: string, max: number, required = false) => { if (row[key] !== undefined && typeof row[key] !== 'string') throw new DataError(400, `Invalid ${key}`); return text(row[key] as string | undefined, key, max, required); };
    const label = field('label', 180, true), actual = field('actual', 40), forecast = field('forecast', 40), previous = field('previous', 40);
    return { label, value: actual || 'Actual unavailable', actual: actual || undefined, forecast: forecast || undefined, previous: previous || undefined, date: input.date as string,
      detail: [forecast && `Forecast ${forecast}`, previous && `Previous ${previous}`, field('detail', 200)].filter(Boolean).join(' · '), url: 'https://www.nasdaq.com/market-activity/economic-calendar' };
  });
  await env.DB.prepare('INSERT INTO econ_history (date, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(date) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at').bind(input.date, JSON.stringify(rows), iso()).run();
  return Response.json({ stored: rows.length }, { status: 201 });
}

async function archivedReleases(env: DataEnv, days: number, countries: string[] = []): Promise<{ rows: Row[]; note: string }> {
  const { results } = await env.DB.prepare('SELECT date, payload, updated_at FROM econ_history WHERE date >= ? AND date <= ? ORDER BY date DESC').bind(ymd(Date.now() - days * day), ymd()).all<{ date: string; payload: string; updated_at: string }>();
  const rows = results.flatMap(record => (JSON.parse(record.payload) as Row[]).filter(row => (!countries.length || countries.includes(row.label.split(' ')[0])) && !!row.actual));
  return { rows, note: results.length ? `Archive covers ${results.length} calendar days; last sync ${results.map(r => r.updated_at).sort().at(-1)}.` : 'Historical calendar has not synced. Consensus coverage is incomplete.' };
}

// Fed funds futures

const monthCodes = 'FGHJKMNQUVXZ';
async function fomcMeetings(): Promise<string[]> {
  return cached('fomc/v1', 86400, async () => {
    const html = await getText('https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm', { headers: { 'User-Agent': 'Mozilla/5.0' } });
    return meetingDates(html);
  });
}
export function meetingDates(html: string): string[] {
  const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const dates: string[] = [];
  const years = [...html.matchAll(/(\d{4}) FOMC Meetings/g)];
  years.forEach((match, index) => {
    const segment = html.slice(match.index!, years[index + 1]?.index ?? html.length);
    for (const meeting of segment.matchAll(/fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>[\s\S]*?fomc-meeting__date[^>]*>([^<]+)</g)) {
      if (/notation|unscheduled/i.test(meeting[2])) continue;
      const names = meeting[1].toLowerCase().split('/');
      const days = meeting[2].replace(/[^\d-]/g, '').split('-').filter(Boolean);
      const name = names.at(-1)!.trim();
      const month = months.findIndex(m => m.startsWith(name.slice(0, 3)));
      const last = Number(days.at(-1));
      if (month >= 0 && last) dates.push(`${match[1]}-${String(month + 1).padStart(2, '0')}-${String(last).padStart(2, '0')}`);
    }
  });
  return [...new Set(dates)].sort();
}

export function fedPath(current: number, meetings: string[], averages: Map<string, number>) {
  const result: { date: string; rate: number; move: number; cumulative: number }[] = [];
  let rate = current;
  for (const meeting of meetings) {
    const [y, m, d] = meeting.split('-').map(Number);
    const key = `${y}-${String(m).padStart(2, '0')}`;
    const average = averages.get(key);
    if (average === undefined) break;
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const nextKey = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    const nextHasMeeting = meetings.some(other => other.startsWith(nextKey));
    const share = d / days;
    const after = share > 0.7 && averages.has(nextKey) && !nextHasMeeting ? averages.get(nextKey)! : (average - share * rate) / (1 - share);
    result.push({ date: meeting, rate: round(after, 3), move: round((after - rate) * 100, 1), cumulative: round((after - current) * 100, 1) });
    rate = after;
  }
  return result;
}

export const shipAreas: Record<string, { name: string; portwatch: string; center: [number, number]; span: number; box: [[number, number], [number, number]] }> = {
  hormuz: { name: 'the Strait of Hormuz', portwatch: 'Strait of Hormuz', center: [26.4, 56.4], span: 2.4, box: [[25.0, 54.8], [27.6, 58.0]] },
  'bab-el-mandeb': { name: 'Bab el-Mandeb', portwatch: 'Bab el-Mandeb Strait', center: [12.7, 43.4], span: 2.4, box: [[11.4, 42.3], [14.0, 44.6]] },
  suez: { name: 'the Suez Canal', portwatch: 'Suez Canal', center: [30.4, 32.4], span: 2.2, box: [[29.3, 32.0], [31.6, 33.0]] },
  malacca: { name: 'the Strait of Malacca', portwatch: 'Malacca Strait', center: [2.5, 101.5], span: 4.5, box: [[0.5, 99.0], [4.8, 104.3]] },
  panama: { name: 'the Panama Canal', portwatch: 'Panama Canal', center: [9.1, -79.7], span: 1.2, box: [[8.6, -80.2], [9.6, -79.3]] },
  bosporus: { name: 'the Bosporus', portwatch: 'Bosporus Strait', center: [41.1, 29.05], span: 0.6, box: [[40.8, 28.8], [41.4, 29.3]] },
  taiwan: { name: 'the Taiwan Strait', portwatch: 'Taiwan Strait', center: [24.4, 119.6], span: 3.5, box: [[22.5, 117.8], [26.3, 121.4]] },
  gibraltar: { name: 'the Strait of Gibraltar', portwatch: 'Gibraltar Strait', center: [36.0, -5.6], span: 1.2, box: [[35.6, -6.3], [36.4, -4.9]] },
};

const portWatch = async () => {
  const since = ymd(Date.now() - 45 * day);
  const data = await cached(`portwatch/v1/${since}`, 21600, () => getJSON<{ features?: { attributes: Record<string, string | number> }[] }>(
    `https://services9.arcgis.com/weJ1QsnbMYJlCHdG/arcgis/rest/services/Daily_Chokepoints_Data/FeatureServer/0/query?where=${encodeURIComponent(`date >= DATE '${since}'`)}&outFields=date,portname,n_total,n_tanker,n_container,n_dry_bulk&orderByFields=date%20DESC&resultRecordCount=2000&f=json`, { timeout: 15000 }));
  return (data.features ?? []).map(f => f.attributes);
};

const memoryCache = new Map<string, { expires: number; value?: unknown; promise?: Promise<unknown> }>();
async function cachedMemoryAndEdge<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const entry = memoryCache.get(key);
  if (entry?.value !== undefined && entry.expires > now) return entry.value as T;
  if (entry?.promise) return entry.promise as Promise<T>;
  const promise = cached<T>(key, ttl, load).then(value => {
    if (memoryCache.size >= 32) {
      const oldest = memoryCache.keys().next().value;
      if (oldest) memoryCache.delete(oldest);
    }
    memoryCache.set(key, { expires: Date.now() + ttl * 1000, value });
    return value;
  }, err => {
    memoryCache.delete(key);
    throw err;
  });
  memoryCache.set(key, { expires: now + ttl * 1000, promise });
  return promise;
}

// Tools

export const economicSeriesIDs = [...new Set([...specs.keys(), ...measures.map(([, m]) => m.series)])];

const tools: Tool[] = [
  {
    name: 'market_pulse', path: 'market/pulse', description: 'Experimental news-only macro outlook with linked evidence and point-in-time replay. Withholds scores for stale or insufficient coverage. Not a probability or forecast of returns.',
    params: { symbol: { type: 'string', description: 'Exposure profile, default SPY', enum: [...pulseModel.symbols] }, as_of: { type: 'string', description: 'Optional past ISO timestamp with timezone; defaults to now' } },
    async run(args, env) {
      const symbol = (args.symbol ?? 'SPY').toUpperCase(), asOf = args.as_of ?? iso();
      try { if (pulseTime(asOf) > Date.now()) throw new Error('future'); } catch { throw new DataError(400, 'as_of must be a past ISO timestamp with timezone'); }
      if (!(pulseModel.symbols as readonly string[]).includes(symbol)) throw new DataError(400, `Supported symbols: ${pulseModel.symbols.join(', ')}`);
      const pulse = await loadPulse(env.DB, asOf, symbol);
      return { title: `${symbol} market pulse`, source: 'Newswire experimental macro rules', url: 'https://bryce-newswire.bryce-e19.workers.dev', as_of: pulse.as_of,
        note: `${pulseModel.calibration} Status: ${pulse.status}. Last headline: ${pulse.coverage.latest_headline_at ?? 'none'}. Historical replay uses rules developed later.`,
        sections: [{ title: 'Outlook', rows: [{ label: 'News outlook', value: pulse.score === null ? 'Unavailable' : `${pulse.score}/100`, detail: `${pulse.outlook} · ${pulse.confidence} confidence` },
          { label: 'Coverage', value: `${pulse.coverage.headline_stories} headlines`, detail: `${pulse.coverage.matched_stories} recognized by conservative rules; others unclassified` }] },
          { title: 'Factor contributions', rows: pulse.factors.map(f => ({ label: f.factor, value: `${signed(f.points)} points`, detail: f.conflicting ? 'Opposing evidence' : undefined })) },
          { title: 'Evidence', rows: pulse.factors.flatMap(f => f.evidence.map(e => ({ label: e.title, value: e.source, detail: e.reason, date: e.received_at, story: e.story_id, url: e.url }))) }],
      };
    },
  },
  {
    name: 'economic_history', path: 'economic/history', description: 'Archived economic releases with provider-reported actual, consensus and previous, including the latest monthly jobs and inflation reports. Use when releases lacks a report; default 60 days. Some Nasdaq duplicate labels omit frequency: do not guess monthly versus yearly. Filter by keywords and country.',
    params: { q: { type: 'string', description: 'Optional event keywords, such as payrolls, CPI, PCE or unemployment' }, days: { type: 'number', description: 'Days back, default 60, maximum 90' }, countries: { type: 'string', description: 'Optional comma-separated currency codes' } },
    async run(args, env) {
      const days = number(args.days, 'days', 1, 90, 60);
      const q = text(args.q, 'q', 100).toLowerCase();
      const countries = text(args.countries, 'countries', 60).toUpperCase().split(/[,\s]+/).filter(Boolean);
      const archive = await archivedReleases(env, days, countries);
      const rows = archive.rows.filter(row => !q || q.split(/\s+/).every(word => row.label.toLowerCase().includes(word)));
      return { title: 'Historical economic releases', source: 'Nasdaq economic calendar', url: 'https://www.nasdaq.com/market-activity/economic-calendar', note: `${archive.note} Provider omits frequency for some duplicate labels; verify the measure before naming it m/m or y/y.`, sections: [{ title: `Last ${days} days`, rows: rows.slice(0, 100) }] };
    },
  },
  {
    name: 'source_search', path: 'sources/search', description: 'Search recently collected public economic and macro news coverage for missing consensus forecasts and release context. This is not a general web search or stock/company news search; use stock_news for public company headlines. Returns headlines, dates, publisher links and excerpts; snippets are discovery evidence and may be incomplete. Prefer official series for actuals.',
    params: { q: { type: 'string', description: 'Specific search including indicator, month/year and forecast or consensus', required: true } },
    async run(args, env) {
      const q = text(args.q, 'q', 200, true);
      const saved = await env.DB.prepare('SELECT payload, updated_at FROM public_sources WHERE id = 1').first<{ payload: string; updated_at: string }>();
      if (!saved || Date.now() - Date.parse(saved.updated_at) > 2 * day) throw new DataError(503, 'Public coverage has not synced recently. Use wire_search or economic_history.');
      const terms = q.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 2 && !['the', 'and', 'for', 'latest', 'forecast', 'forecasts', 'consensus', 'data', 'united', 'states', '2026'].includes(word));
      const ranked = (JSON.parse(saved.payload) as Row[]).map(row => ({ row, score: terms.reduce((n, word) => n + Number(`${row.label} ${row.detail}`.toLowerCase().includes(word)), 0) })).filter(item => !terms.length || item.score > 0).sort((a, b) => b.score - a.score || (b.row.date ?? '').localeCompare(a.row.date ?? ''));
      return { title: `Public coverage: ${q}`, source: 'Google News RSS / linked publishers', url: `https://news.google.com/search?q=${encodeURIComponent(q)}`, as_of: saved.updated_at,
        note: 'Search of recently collected public economic coverage; not an exhaustive web search. Headlines and excerpts may omit context. Do not infer a number or consensus absent from the result.', sections: [{ title: 'Coverage', rows: ranked.slice(0, 12).map(item => item.row) }] };
    },
  },
  {
    name: 'macro', path: 'macro', description: 'Latest US and global economic indicators from FRED: Fed policy rates, jobs, inflation, growth, Treasury rates and money supply, corporate credit spreads, global 10-year yields, producer prices. Each row links a FRED series id usable with the series tool.',
    params: { group: { type: 'string', description: 'Optional group', enum: catalog.map(g => g.key) } },
    async run(args, env) {
      const group = args.group ? pick(args.group, 'group', catalog.map(g => g.key), '') : '';
      const groups = catalog.filter(g => !group || g.key === group);
      const sections = await mapLimited(groups, async g => ({ title: g.title, rows: await mapLimited(g.items, item => latest(item, env)) }), 1);
      return { title: group ? groups[0].title : 'Economic dashboard', source: 'FRED, Federal Reserve Bank of St. Louis', url: 'https://fred.stlouisfed.org', sections };
    },
  },
  {
    name: 'series', path: 'series', description: 'One FRED economic data series by id (for example UNRATE, CPIAUCSL, DGS10, BAMLH0A0HYM2): latest value, recent changes and history. Use series_search to find ids.',
    params: { id: { type: 'string', description: 'FRED series id', required: true }, start: { type: 'string', description: 'Optional start date YYYY-MM-DD; default five years ago' },
      transform: { type: 'string', description: 'Optional: level, yoy (percent change from a year earlier) or diff (change from prior observation)', enum: ['level', 'yoy', 'diff'] } },
    async run(args, env) {
      const id = seriesID(args.id);
      const start = args.start ? text(args.start, 'start', 10) : ymd(Date.now() - 5 * 365 * day);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) throw new DataError(400, 'Invalid start');
      const spec = specs.get(id);
      const transform = args.transform ? pick(args.transform, 'transform', ['level', 'yoy', 'diff'], 'level') : spec?.transform ?? 'level';
      const data = await fred(id, env, transform === 'yoy' ? ymd(Date.parse(start) - 400 * day) : transform === 'diff' ? ymd(Date.parse(start) - 100 * day) : start);
      const values = transformed(data.observations, transform === 'level' ? undefined : transform as Spec['transform']).filter(o => o.date >= start);
      if (!values.length) throw new DataError(404, `No observations for ${id}`);
      const last = values.at(-1)!;
      const ago = (days: number) => before(values, Date.parse(last.date) - days * day);
      const unit = transform === 'yoy' ? '% y/y' : data.units;
      const rows: Row[] = [{ label: 'Latest', value: `${fmt(last.value, 3)}${unit ? ` ${unit}` : ''}`, date: last.date }];
      for (const [label, days] of [['Prior observation', 0], ['1 month earlier', 28], ['1 year earlier', 360], ['5 years earlier', 1820]] as const) {
        const point = days ? ago(days) : values.at(-2);
        if (point && point !== last) rows.push({ label, value: fmt(point.value, 3), date: point.date, change_label: `${signed(last.value - point.value, 3)} since` });
      }
      const range = values.map(o => o.value);
      rows.push({ label: 'Range in window', value: `${fmt(Math.min(...range), 3)} to ${fmt(Math.max(...range), 3)}` });
      return { title: `${data.title} (${id})`, source: 'FRED, Federal Reserve Bank of St. Louis', url: fredURL(id), note: [transform === 'level' ? 'Level observations' : `Transform: ${transform}`, data.frequency, data.updated && `updated ${data.updated}`].filter(Boolean).join(' · ') || undefined,
        sections: [{ title: 'Summary', rows }], chart: { label: data.title, unit, points: thin(values, 240).map(o => ({ x: o.date, value: round(o.value, 4) })) } };
    },
  },
  {
    name: 'series_search', path: 'series/search', description: 'Search FRED economic series by keyword (full catalog when API key configured; curated indicators otherwise) (for example "japan cpi", "housing starts", "eurozone unemployment") and return ids, titles, frequency and units.',
    params: { q: { type: 'string', description: 'Search words', required: true }, limit: { type: 'number', description: 'Maximum results, default 15' } },
    async run(args, env) {
      const q = text(args.q, 'q', 120, true);
      const limit = number(args.limit, 'limit', 1, 50, 15);
      if (!env.FRED_API_KEY) {
        const words = q.toLowerCase().split(/\s+/);
        const rows = [...specs.values()].filter(s => words.every(w => `${s.id} ${s.label}`.toLowerCase().includes(w))).slice(0, limit).map(s => ({ label: s.label, value: s.id, series: s.id }));
        return { title: `FRED series matching “${q}”`, source: 'FRED', url: `https://fred.stlouisfed.org/searchresults?st=${encodeURIComponent(q)}`, note: 'Full FRED search needs a FRED_API_KEY secret on the Worker; showing the curated list only. No matches here does not mean a series does not exist. Use a known series id with series, or source_search for public coverage.', sections: [{ title: 'Curated series', rows }] };
      }
      const data = await cached(`fred/search/v1/${encodeURIComponent(q.toLowerCase())}/${limit}`, 86400, () => getJSON<{ seriess?: { id: string; title: string; frequency_short: string; units_short: string; observation_end: string; popularity: number }[] }>(
        `https://api.stlouisfed.org/fred/series/search?search_text=${encodeURIComponent(q)}&api_key=${encodeURIComponent(env.FRED_API_KEY!)}&file_type=json&limit=${limit}&order_by=popularity&sort_order=desc`));
      const rows = (data.seriess ?? []).map(s => ({ label: s.title, value: s.id, series: s.id, detail: `${s.frequency_short} · ${s.units_short}`, date: s.observation_end }));
      return { title: `FRED series matching “${q}”`, source: 'FRED', url: `https://fred.stlouisfed.org/searchresults?st=${encodeURIComponent(q)}`, sections: [{ title: 'Results by popularity', rows }] };
    },
  },
  {
    name: 'calendar', path: 'calendar', description: 'Economic calendar for the US and other major economies: scheduled releases with time, impact, forecast (consensus) and previous value for this week, then BLS releases and FOMC decisions further out.',
    params: { days: { type: 'number', description: 'Days ahead, default 7, maximum 60' },
      countries: { type: 'string', description: 'Optional comma-separated currency codes: USD, EUR, GBP, JPY, CNY, CAD, AUD, NZD, CHF' },
      impact: { type: 'string', description: 'high, medium (default, includes high) or all', enum: ['high', 'medium', 'all'] },
      upcoming: { type: 'string', description: 'true to leave out events that have already happened today', enum: ['true', 'false'] } },
    async run(args, env) {
      const days = number(args.days, 'days', 1, 60, 7);
      const upcoming = pick(args.upcoming, 'upcoming', ['true', 'false'], 'false') === 'true';
      const impact = pick(args.impact, 'impact', ['high', 'medium', 'all'], 'medium');
      const countries = text(args.countries, 'countries', 60).toUpperCase().split(/[,\s]+/).filter(Boolean);
      const now = Date.now(), from = ymd(now), to = ymd(now + days * day);
      const [events, bls, fomc] = await Promise.all([
        econEvents(env),
        cached('bls/ics/v1', 21600, async () => blsEvents(await getText('https://www.bls.gov/schedule/news_release/bls.ics', { headers: { 'User-Agent': sec } }))).catch(() => [] as Row[]),
        fomcMeetings().catch(() => [] as string[]),
      ]);
      const weekEnd = events.length ? events.map(e => e.at).sort().at(-1)!.slice(0, 10) : from;
      const levels = impact === 'high' ? ['High'] : impact === 'medium' ? ['High', 'Medium'] : ['High', 'Medium', 'Low', 'Holiday'];
      const actuals = await mapLimited(events, e => actual(e, env));
      const rows: (Row & { sort: string })[] = [
        ...events.map((e, i) => ({ e, a: actuals[i] })).filter(({ e }) => (!upcoming || Date.parse(e.at) >= now) && e.at.slice(0, 10) >= from && e.at.slice(0, 10) <= to && levels.includes(e.impact) && (!countries.length || countries.includes(e.country)))
          .map(({ e, a }) => ({ ...eventRow(e, a), sort: e.at })),
        ...bls.filter(r => r.date! > weekEnd && r.date! >= from && r.date! <= to && (!countries.length || countries.includes('USD'))).map(r => ({ ...r, sort: `${r.date}T${r.value}` })),
        ...fomc.filter(d => d > weekEnd && d >= from && d <= to && (!countries.length || countries.includes('USD'))).map(d => ({ label: 'USD FOMC rate decision', value: '2:00 PM ET', date: d, detail: 'Federal Reserve', url: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm', sort: `${d}T14` })),
      ].sort((a, b) => a.sort.localeCompare(b.sort));
      const byDay = new Map<string, Row[]>();
      for (const { sort, ...row } of rows) {
        const key = sort.slice(0, 10);
        byDay.set(key, [...(byDay.get(key) ?? []), { ...row, date: undefined }]);
      }
      return { title: 'Economic calendar', source: 'ForexFactory calendar, BLS, Federal Reserve, FRED', url: 'https://www.forexfactory.com/calendar',
        note: `Times are US Eastern. Forecasts are the published consensus; actuals for US releases are computed from FRED once the data posts.${events.length ? '' : " This week's global calendar has not synced yet."}`,
        sections: [...byDay].map(([date, list]) => ({ title: new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' }), rows: list })) };
    },
  },
  {
    name: 'releases', path: 'releases', description: 'Economic surprises: recent releases with actual versus forecast (consensus) and previous, prioritizing major US reports and usable comparisons. US actuals (CPI, payrolls, unemployment, wages, PCE, PPI, retail sales, JOLTS, jobless claims, GDP) come from FRED; other countries show forecast and previous.',
    params: { days: { type: 'number', description: 'Days back, default 45 (covers monthly jobs and CPI), maximum 90' }, countries: { type: 'string', description: 'Optional comma-separated currency codes, default all' },
      impact: { type: 'string', description: 'high (default), medium or all', enum: ['high', 'medium', 'all'] } },
    async run(args, env) {
      const days = number(args.days, 'days', 1, 90, 45);
      const impact = pick(args.impact, 'impact', ['high', 'medium', 'all'], 'high');
      const countries = text(args.countries, 'countries', 60).toUpperCase().split(/[,\s]+/).filter(Boolean);
      const levels = impact === 'high' ? ['High'] : impact === 'medium' ? ['High', 'Medium'] : ['High', 'Medium', 'Low'];
      const { results } = await env.DB.prepare('SELECT * FROM econ_events WHERE at >= ? AND at <= ? ORDER BY at DESC LIMIT 300').bind(iso(Date.now() - days * day), iso()).all<EconEvent>();
      const past = results.filter(e => levels.includes(e.impact) && (!countries.length || countries.includes(e.country)));
      const actuals = await mapLimited(past, e => actual(e, env));
      const rows: Row[] = past.map((e, i) => ({ ...eventRow(e, actuals[i]), date: e.at }));
      const archive = await archivedReleases(env, days, countries);
      rows.push(...archive.rows.filter(row => (impact !== 'high' || /CPI|PCE|PPI|Nonfarm Payrolls|Unemployment Rate|Hourly Earnings|Retail Sales|GDP(?!Now)|Job Openings|Initial Jobless Claims/i.test(row.label)) && !rows.some(existing => existing.label === row.label && existing.date?.slice(0, 10) === row.date?.slice(0, 10))));
      rows.sort((a, b) => Number(!!b.actual && !!b.forecast) - Number(!!a.actual && !!a.forecast) || Number(/USD.*(?:Payroll|CPI|PCE|Unemployment|Earnings|GDP)/i.test(b.label)) - Number(/USD.*(?:Payroll|CPI|PCE|Unemployment|Earnings|GDP)/i.test(a.label)) || (b.date ?? '').localeCompare(a.date ?? ''));
      return { title: 'Economic releases vs forecast', source: 'ForexFactory, Nasdaq economic calendar, FRED', url: 'https://www.forexfactory.com/calendar',
        note: `Surprise is actual minus forecast in the reported units. FRED values may include revisions; archive values are provider-reported. Rows with actual and consensus and major US reports come first. Nasdaq omits frequency on some duplicate event names: do not infer monthly versus yearly from the value. ${archive.note} If a requested report is absent, use economic_history and source_search; absence is not evidence that no release occurred.`, sections: [{ title: `Last ${days} days`, rows: rows.slice(0, 100) }] };
    },
  },
  {
    name: 'fed_odds', path: 'fed/odds', description: 'Market-implied Fed path from 30-day fed funds futures (like Bloomberg WIRP): implied rate after each upcoming FOMC meeting, the move priced for that meeting, and cumulative change from today.',
    params: {},
    async run(_args, env) {
      const now = new Date();
      const months = Array.from({ length: 14 }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1)));
      const [meetings, effr, upper, lower, prices] = await Promise.all([
        fomcMeetings(),
        fred('EFFR', env, ymd(Date.now() - 30 * day)).catch(() => null),
        fred('DFEDTARU', env, ymd(Date.now() - 30 * day)).catch(() => null),
        fred('DFEDTARL', env, ymd(Date.now() - 30 * day)).catch(() => null),
        Promise.all(months.map(async month => {
          const symbol = `ZQ${monthCodes[month.getUTCMonth()]}${String(month.getUTCFullYear()).slice(2)}.CBT`;
          return { key: iso(month.getTime()).slice(0, 7), symbol, quote: await quote(symbol) };
        })),
      ]);
      const averages = new Map(prices.filter(p => p.quote).map(p => [p.key, 100 - p.quote!.price]));
      const current = effr?.observations.at(-1)?.value;
      if (current === undefined || !averages.size) throw new DataError(502, 'Fed funds futures or EFFR unavailable');
      const path = fedPath(current, meetings.filter(m => m >= ymd()), averages);
      const target = upper && lower ? `${fmt(lower.observations.at(-1)!.value)}–${fmt(upper.observations.at(-1)!.value)}%` : 'unavailable';
      const rows = path.map(p => {
        const odds = Math.min(100, Math.abs(p.move) / 25 * 100);
        const direction = p.move < 0 ? 'cut' : 'hike';
        return { label: new Date(`${p.date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }), value: `${fmt(p.rate, 3)}%`,
          change_label: `${signed(p.move, 1)} bp at meeting, ${signed(p.cumulative, 1)} bp cumulative`, detail: Math.abs(p.move) < 1 ? 'No change priced' : `${Math.round(odds)}% of a 25 bp ${direction}${Math.abs(p.move) > 25 ? ' (more than one move priced)' : ''}` };
      });
      return { title: 'Fed rate expectations', source: 'CME fed funds futures via Yahoo Finance; EFFR from FRED; FOMC calendar', url: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm',
        note: `Target range ${target}; effective rate ${fmt(current)}%. Futures are unofficial Yahoo quotes; odds are a simple 25 bp approximation, not CME FedWatch.`,
        sections: [{ title: 'Implied rate after each meeting', rows }], chart: { label: 'Implied policy rate', unit: '%', points: [{ x: ymd(), value: current }, ...path.map(p => ({ x: p.date, value: p.rate }))] } };
    },
  },
  {
    name: 'yield_curve', path: 'yields', description: 'Government yield curve: US Treasury daily par curve (with change over a month), the euro area AAA curve from the ECB, or Japanese government bond (JGB) yields from Japan\'s Ministry of Finance.',
    params: { region: { type: 'string', description: 'us, euro or japan; default us', enum: ['us', 'euro', 'japan'] } },
    async run(args) {
      const region = pick(args.region, 'region', ['us', 'euro', 'japan'], 'us');
      if (region === 'japan') {
        const lines = (await cached('mof/jgb/v1', 3600, () => getText('https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv', { headers: { 'User-Agent': 'Mozilla/5.0' } }))).trim().split(/\r?\n/);
        const headerIndex = lines.findIndex(line => line.startsWith('Date,'));
        if (headerIndex < 0) throw new DataError(502, 'Ministry of Finance file format changed');
        const header = lines[headerIndex].split(',');
        const data = lines.slice(headerIndex + 1).map(line => line.split(',')).filter(cells => /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(cells[0]));
        const last = data.at(-1), first = data[0];
        if (!last || !first) throw new DataError(502, 'No JGB yields published yet this month');
        const date = (value: string) => value.split('/').map((part, i) => i ? part.padStart(2, '0') : part).join('-');
        const rows = header.slice(1).flatMap((tenor, i) => {
          const value = Number(last[i + 1]), start = Number(first[i + 1]);
          return Number.isFinite(value) && last[i + 1] !== '-' ? [{ label: tenor, value: `${fmt(value, 3)}%`, change_label: first !== last && Number.isFinite(start) ? `${signed((value - start) * 100, 1)} bp since ${date(first[0])}` : undefined }] : [];
        });
        return { title: 'Japan government bond yields', source: 'Ministry of Finance, Japan', url: 'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/index.htm',
          note: 'Daily JGB benchmark yields, published after the Tokyo close.', sections: [{ title: `Yields, ${date(last[0])}`, rows }], chart: { label: 'JGB curve', unit: '%', points: rows.map(r => ({ x: r.label, value: parseFloat(r.value) })) } };
      }
      if (region === 'euro') {
        const tenors = ['3M', '6M', '1Y', '2Y', '3Y', '5Y', '7Y', '10Y', '15Y', '20Y', '30Y'];
        const csv = await cached('ecb/yc/v2', 3600, () => getText(`https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM.${tenors.map(t => `SR_${t}`).join('%2B')}?lastNObservations=22&format=csvdata&detail=dataonly`));
        const lines = csv.trim().split(/\r?\n/);
        const cellsOf = (line: string) => line.split(',').map(cell => cell.trim().replace(/^"|"$/g, ''));
        const header = cellsOf(lines[0]);
        const [k, d, v] = ['DATA_TYPE_FM', 'TIME_PERIOD', 'OBS_VALUE'].map(name => header.indexOf(name));
        const series = new Map<string, Observation[]>();
        for (const line of lines.slice(1)) {
          const cells = cellsOf(line);
          const tenor = cells[k]?.replace('SR_', '');
          if (tenor && Number.isFinite(Number(cells[v]))) series.set(tenor, [...(series.get(tenor) ?? []), { date: cells[d], value: Number(cells[v]) }]);
        }
        if (!tenors.some(t => series.has(t))) throw new DataError(502, `ECB returned no yield data (${[...series.keys()].slice(0, 3).join(', ') || header.slice(0, 10).join(' ')})`);
        const rows = tenors.filter(t => series.has(t)).map(t => {
          const values = series.get(t)!.sort((a, b) => a.date.localeCompare(b.date));
          const last = values.at(-1)!, first = values[0];
          return { label: t, value: `${fmt(last.value, 3)}%`, change_label: `${signed((last.value - first.value) * 100, 1)} bp since ${first.date}` };
        });
        return { title: 'Euro area AAA government yield curve', source: 'European Central Bank', url: 'https://www.ecb.europa.eu/stats/financial_markets_and_interest_rates/euro_area_yield_curves/html/index.en.html',
          note: 'Svensson-model spot rates for AAA-rated euro area sovereigns.', sections: [{ title: `Spot rates, ${series.get('10Y')?.at(-1)?.date ?? ''}`, rows }], chart: { label: 'Spot curve', unit: '%', points: rows.map(r => ({ x: r.label, value: Number(r.value.replace('%', '')) })) } };
      }
      const year = new Date().getUTCFullYear();
      const load = (y: number) => cached(`treasury/yc/v1/${y}`, 3600, () => getText(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`, { headers: { 'User-Agent': 'Mozilla/5.0' } }));
      let lines = (await load(year)).trim().split('\n');
      if (lines.length < 23) lines = [...lines, ...(await load(year - 1)).trim().split('\n').slice(1)];
      const header = lines[0].split(',').map(h => h.replace(/"/g, ''));
      const rowsOf = (line: string) => line.split(',');
      const latestRow = rowsOf(lines[1]), monthAgo = rowsOf(lines[Math.min(22, lines.length - 1)]);
      const toIso = (value: string) => { const [m, d2, y] = value.split('/'); return `${y}-${m}-${d2}`; };
      const rows: Row[] = header.slice(1).flatMap((tenor, i) => {
        const value = Number(latestRow[i + 1]), before = Number(monthAgo[i + 1]);
        if (!latestRow[i + 1] || !Number.isFinite(value)) return [];
        return [{ label: tenor.replace('1.5 Month', '6W').replace(' Mo', 'M').replace(' Yr', 'Y'), value: `${fmt(value)}%`,
          change_label: Number.isFinite(before) && monthAgo[i + 1] ? `${signed((value - before) * 100, 0)} bp vs ${toIso(monthAgo[0])}` : undefined }];
      });
      const two = rows.find(r => r.label === '2Y'), ten = rows.find(r => r.label === '10Y'), three = rows.find(r => r.label === '3M');
      const spread = (a?: Row, b?: Row) => a && b ? `${signed((parseFloat(a.value) - parseFloat(b.value)) * 100, 0)} bp` : 'n/a';
      return { title: 'US Treasury yield curve', source: 'US Treasury daily par yield curve', url: 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_yield_curve',
        note: `10Y–2Y ${spread(ten, two)}; 10Y–3M ${spread(ten, three)}.`, sections: [{ title: `Par yields, ${toIso(latestRow[0])}`, rows }],
        chart: { label: 'Par yield curve', unit: '%', points: rows.map(r => ({ x: r.label, value: parseFloat(r.value) })) } };
    },
  },
  {
    name: 'board', path: 'board', description: 'Live market boards: world equity indices (Bloomberg WEI), currencies (FXC), commodities including oil, gas, metals, steel and grains, or US rates and futures. Quotes are delayed and unofficial.',
    params: { name: { type: 'string', description: 'world, fx, commodities or rates', enum: Object.keys(boards), required: true } },
    async run(args, env) {
      const name = pick(args.name, 'name', Object.keys(boards), 'world');
      const board = boards[name];
      const sections = await Promise.all(board.sections.map(async s => ({ title: s.title, rows: await quoteRows(s.symbols, env) })));
      return { title: board.title, source: 'Yahoo Finance / Twelve Data (per-row source and observation time)', url: 'https://finance.yahoo.com/markets/', sections };
    },
  },
  {
    name: 'quote', path: 'quote', description: 'Current quotes for up to 12 symbols, including non-US listings (7203.T Toyota, SHEL.L Shell, SAP.DE, 0700.HK Tencent, RY.TO), indices (^N225), currencies (EURUSD=X) and futures (CL=F). London prices are converted from pence.',
    params: { symbols: { type: 'string', description: 'Comma-separated Yahoo symbols', required: true } },
    async run(args, env) {
      const symbols = text(args.symbols, 'symbols', 200, true).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
      if (symbols.length > 12 || symbols.some(s => !/^[A-Z0-9^=.\-]{1,20}$/.test(s))) throw new DataError(400, 'Invalid symbols');
      const loaded = await Promise.all(symbols.map(async s => ({ s, q: await quote(s, env) })));
      const rows = loaded.map(({ s, q }) => q ? quoteRow(q) : { label: s, symbol: s, value: 'unavailable' });
      return { title: 'Quotes', source: 'Yahoo Finance / Twelve Data (per-row source and observation time)', url: 'https://finance.yahoo.com', note: 'Newest usable observation wins. Stale observations remain labeled stale; a successful fetch does not mean a live price. Free-tier coverage is not consolidated exchange data.', sections: [{ title: 'Quotes', rows }] };
    },
  },
  {
    name: 'stock_profile', path: 'stock/profile', description: 'Company reference profile from Financial Modeling Prep: sector, industry, exchange, description, employees, website, beta and reported market capitalization. Not a live quote or financial statement. Source observation times are not supplied; fetch time is not data freshness.',
    params: { symbol: { type: 'string', description: 'US stock ticker, such as AAPL', required: true } },
    async run(args, env) {
      const symbol = text(args.symbol, 'symbol', 8, true).toUpperCase();
      if (!/^[A-Z]{1,5}(?:[.-][A-Z])?$/.test(symbol)) throw new DataError(400, 'Invalid US stock symbol');
      const result = await providerData<Record<string, unknown>[]>(env, 'fmp', `profile/${symbol}`, `/stable/profile?symbol=${encodeURIComponent(symbol)}`, 86400);
      if (!result || !Array.isArray(result.data)) throw new DataError(503, 'FMP company profile unavailable or free-tier budget reached');
      const profile = result.data.find(p => p.symbol === symbol);
      if (!profile) throw new DataError(404, 'No matching company profile');
      const rows: Row[] = [['Sector', 'sector'], ['Industry', 'industry'], ['Exchange', 'exchange'], ['Country', 'country'], ['Employees', 'fullTimeEmployees'], ['Website', 'website']].flatMap(([label, key]) => profile[key] === undefined || profile[key] === null || profile[key] === '' ? [] : [{ label, value: String(profile[key]) }]);
      for (const [label, key] of [['Reported market capitalization', 'marketCap'], ['Beta', 'beta']]) {
        const value = profile[key];
        if (typeof value === 'number' && Number.isFinite(value)) rows.push({ label, value: key === 'marketCap' ? `${profile.currency ?? 'currency unavailable'} ${fmt(value, 0)}` : fmt(value, 3), detail: 'Source observation time unavailable; not a live value' });
      }
      return { title: `${String(profile.companyName ?? symbol)} profile`, source: 'Financial Modeling Prep (company reference)', url: 'https://financialmodelingprep.com', as_of: result.fetchedAt,
        note: `Fetched ${result.fetchedAt}. Source observation times are unavailable; this is reference data, not a live price or a newly reported financial statement.${typeof profile.description === 'string' ? `\n\n${profile.description}` : ''}`,
        sections: [{ title: 'Company reference', rows }] };
    },
  },
  {
    name: 'stock_options', path: 'stock/options', description: 'US stock option contract reference data from Massive: expiration, strike, call/put, exercise style and contract size. Not live option prices; no bid/ask, Greeks, volume or open interest. Results may be partial. Use an expiration filter to narrow the chain.',
    params: { symbol: { type: 'string', description: 'US underlying ticker, such as AAPL', required: true }, expiration: { type: 'string', description: 'Optional expiration date YYYY-MM-DD' } },
    async run(args, env) {
      const symbol = text(args.symbol, 'symbol', 8, true).toUpperCase();
      if (!/^[A-Z]{1,5}(?:[.-][A-Z])?$/.test(symbol)) throw new DataError(400, 'Invalid US stock symbol');
      const expiration = args.expiration;
      if (expiration && (!/^\d{4}-\d{2}-\d{2}$/.test(expiration) || !Number.isFinite(Date.parse(`${expiration}T00:00:00Z`)) || new Date(`${expiration}T00:00:00Z`).toISOString().slice(0, 10) !== expiration)) throw new DataError(400, 'Invalid expiration date');
      const result = await optionContracts(env, symbol, expiration);
      if (!result) throw new DataError(503, 'Massive options reference unavailable, not entitled, or free-tier request budget reached');
      const contracts = (result.data.results ?? []).filter(c => c.underlying_ticker === symbol && ['call', 'put'].includes(c.contract_type) && typeof c.strike_price === 'number' && Number.isFinite(c.strike_price) && /^\d{4}-\d{2}-\d{2}$/.test(c.expiration_date));
      return { title: `${symbol} option contracts`, source: 'Massive (contract reference, not price data)', url: 'https://massive.com', as_of: result.fetchedAt,
        note: `${result.data.next_url ? 'Partial chain: first 100 contracts only; filter by expiration. ' : ''}Reference fetched ${result.fetchedAt}; source update time is not supplied. No live prices, bid/ask, Greeks, volume or open interest are available from this endpoint.`,
        sections: [{ title: contracts.length ? 'Listed contracts' : 'No matching contracts returned', rows: contracts.map(c => ({ label: `${c.expiration_date} ${c.contract_type.toUpperCase()} ${fmt(c.strike_price)}`, value: c.ticker,
          detail: `${c.shares_per_contract ?? 'Unknown'} shares/contract · ${c.exercise_style ?? 'exercise style unavailable'}` })) }] };
    },
  },
  {
    name: 'stock_history', path: 'stock/history', description: 'Historical daily share prices and percentage return for one stock, including year-to-date. Price return excludes dividends. Use this for questions such as why a stock is up this year; pair it with stock_news and stock_fundamentals to investigate possible catalysts.',
    params: {
      symbol: { type: 'string', description: 'Yahoo ticker, such as BB or BB.TO', required: true },
      period: { type: 'string', description: 'History window; default ytd', enum: ['1mo', '3mo', '6mo', 'ytd', '1y', '5y', 'max'] },
    },
    async run(args) {
      const symbol = text(args.symbol, 'symbol', 20, true).toUpperCase();
      if (!/^[A-Z0-9^=.-]{1,20}$/.test(symbol)) throw new DataError(400, 'Invalid symbol');
      const period = pick(args.period, 'period', ['1mo', '3mo', '6mo', 'ytd', '1y', '5y', 'max'], 'ytd');
      const intervals: Record<string, string> = { '1mo': '1d', '3mo': '1d', '6mo': '1d', ytd: '1d', '1y': '1d', '5y': '1wk', max: '1mo' };
      type ChartResult = {
        meta?: { symbol?: string; shortName?: string; longName?: string; currency?: string; regularMarketPrice?: number; regularMarketTime?: number; chartPreviousClose?: number };
        timestamp?: number[];
        indicators?: { quote?: { close?: (number | null)[] }[] };
      };
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${period}&interval=${intervals[period]}`;
      const data = await cached(`yahoo/history/v1/${symbol}/${period}`, 300, () => getJSON<{ chart?: { result?: ChartResult[] } }>(url));
      const result = data.chart?.result?.[0], meta = result?.meta;
      if (!result || !meta) throw new DataError(404, `No price history for ${symbol}`);
      const closes = result.indicators?.quote?.[0]?.close ?? [];
      const points = (result.timestamp ?? []).flatMap((stamp, index) => {
        const value = closes[index];
        return typeof value === 'number' && Number.isFinite(value) ? [{ x: ymd(stamp * 1000), value: round(value, 4) }] : [];
      });
      const hasPriorClose = period === 'ytd' && meta.chartPreviousClose !== undefined;
      const reference = period === 'ytd' ? meta.chartPreviousClose ?? points[0]?.value : points[0]?.value;
      const latest = meta.regularMarketPrice ?? points.at(-1)?.value;
      if (reference === undefined || latest === undefined || reference <= 0 || !points.length) throw new DataError(404, `No usable price history for ${symbol}`);
      const difference = latest - reference;
      const returnPercent = difference / reference * 100;
      const currency = meta.currency ?? 'currency unavailable';
      const name = meta.longName ?? meta.shortName ?? symbol;
      const decimals = (value: number) => value >= 1000 ? 0 : value < 1 ? 4 : 2;
      const lastDate = meta.regularMarketTime ? ymd(meta.regularMarketTime * 1000) : points.at(-1)!.x;
      const referenceDetail = hasPriorClose ? 'Yahoo prior close before the year-to-date window' : `First available close in ${period}`;
      return {
        title: `${name} price history (${period.toUpperCase()})`, source: 'Yahoo Finance chart (unofficial)',
        url: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/history/`,
        as_of: meta.regularMarketTime ? iso(meta.regularMarketTime * 1000) : undefined,
        note: `Close-to-close price return; excludes dividends. ${period === 'ytd' ? hasPriorClose ? 'The YTD base uses Yahoo chartPreviousClose.' : 'Yahoo did not return chartPreviousClose; the first observed close is used as the base.' : 'The base is the first available close in the requested window.'}`,
        sections: [{ title: 'Performance', rows: [
          { label: `${period.toUpperCase()} price return`, value: signed(returnPercent, 1, '%'), detail: `${signed(difference, decimals(difference))} ${currency}` },
          { label: 'Reference close', value: `${fmt(reference, decimals(reference))} ${currency}`, detail: referenceDetail },
          { label: 'Latest price', value: `${fmt(latest, decimals(latest))} ${currency}`, date: lastDate },
        ] }],
        chart: { label: 'Daily closing price', unit: currency, points: thin(points, 36) },
      };
    },
  },
  {
    name: 'stock_fundamentals', path: 'stock/fundamentals', description: 'Company fundamentals and recent reported quarterly results for a stock: EPS actual versus estimate and surprise, quarterly revenue and net income, revenue/earnings growth, cash, debt, and market valuation. This feed does not contain management guidance; check filings and stock_news for guidance or explanation.',
    params: { symbol: { type: 'string', description: 'Yahoo ticker, such as BB or BB.TO', required: true } },
    async run(args) {
      const symbol = text(args.symbol, 'symbol', 20, true).toUpperCase();
      if (!/^[A-Z0-9^=.-]{1,20}$/.test(symbol)) throw new DataError(400, 'Invalid symbol');
      type SummaryResult = { quoteSummary?: { result?: Record<string, unknown>[] } };
      const modules = 'price,summaryDetail,defaultKeyStatistics,financialData,assetProfile,calendarEvents,earnings,earningsHistory';
      const data = await cached(`yahoo/fundamentals/v1/${symbol}`, 1800, () => yahooAuthed<SummaryResult>(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${modules}`));
      const result = data.quoteSummary?.result?.[0];
      if (!result) throw new DataError(404, `No company fundamentals for ${symbol}`);
      const price = objectValue(result.price), summary = objectValue(result.summaryDetail), financial = objectValue(result.financialData);
      const profile = objectValue(result.assetProfile), earnings = objectValue(result.earnings), calendar = objectValue(objectValue(result.calendarEvents).earnings);
      const currency = String(financial.financialCurrency ?? price.currency ?? 'USD');
      const rows: Row[] = [];
      const add = (label: string, value: unknown, unit = '') => {
        const formatted = yahooFormatted(value);
        if (formatted) rows.push({ label, value: `${unit}${formatted}` });
      };
      add('Sector', profile.sector);
      add('Industry', profile.industry);
      add('Market capitalization', price.marketCap ?? summary.marketCap, `${currency} `);
      add('Trailing P/E', summary.trailingPE);
      add('Revenue growth', financial.revenueGrowth);
      add('Earnings growth', financial.earningsGrowth);
      add('Total revenue', financial.totalRevenue, `${currency} `);
      add('Cash', financial.totalCash, `${currency} `);
      add('Total debt', financial.totalDebt, `${currency} `);
      const nextDate = Array.isArray(calendar.earningsDate) ? yahooFormatted(calendar.earningsDate[0]) : undefined;
      add('Next earnings date', nextDate);

      const financeChart = objectValue(earnings.financialsChart);
      const quarterlyFinancials = (Array.isArray(financeChart.quarterly) ? financeChart.quarterly : []).map(objectValue);
      const byQuarter = new Map(quarterlyFinancials.flatMap(item => typeof item.date === 'string' ? [[item.date, item] as const] : []));
      const earningsChart = objectValue(earnings.earningsChart);
      const quarterlyEarnings = (Array.isArray(earningsChart.quarterly) ? earningsChart.quarterly : []).map(objectValue);
      const results = quarterlyEarnings.slice(-4).flatMap(item => {
        const actual = yahooRaw(item.actual), estimate = yahooRaw(item.estimate);
        if (actual === undefined) return [];
        const period = String(item.fiscalQuarter ?? item.date ?? 'Quarter');
        const detail = [
          typeof item.surprisePct === 'string' ? `EPS surprise ${item.surprisePct.replace(/%$/, '')}%` : undefined,
          yahooFormatted(byQuarter.get(String(item.date))?.revenue) ? `revenue ${currency} ${yahooFormatted(byQuarter.get(String(item.date))?.revenue)}` : undefined,
          yahooFormatted(byQuarter.get(String(item.date))?.earnings) ? `net income ${currency} ${yahooFormatted(byQuarter.get(String(item.date))?.earnings)}` : undefined,
        ].filter(Boolean).join(' · ');
        return [{ label: period, value: `EPS actual ${actual.toFixed(2)} ${currency}${estimate === undefined ? '' : ` vs estimate ${estimate.toFixed(2)} ${currency}`}`,
          date: yahooFormatted(item.reportedDate), detail: detail || undefined }];
      });
      const annualFinancials = (Array.isArray(financeChart.yearly) ? financeChart.yearly : []).map(objectValue).slice(-4).flatMap(item => {
        if (item.date === undefined) return [];
        const revenue = yahooFormatted(item.revenue), netIncome = yahooFormatted(item.earnings);
        return [{ label: String(item.date), value: revenue ? `Revenue ${currency} ${revenue}` : 'Revenue unavailable',
          detail: [netIncome && `net income ${currency} ${netIncome}`, yahooFormatted(item.profitMargin) && `margin ${yahooFormatted(item.profitMargin)}`].filter(Boolean).join(' · ') || undefined }];
      });
      if (!rows.length && !results.length && !annualFinancials.length) throw new DataError(404, `No usable fundamentals for ${symbol}`);
      return {
        title: `${String(price.longName ?? price.shortName ?? symbol)} fundamentals`, source: 'Yahoo Finance (unofficial)',
        url: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/`,
        note: 'Yahoo provider-normalized estimates and results may lag filings. This feed does not provide management guidance; missing values do not mean the company gave no guidance.',
        sections: [
          ...(rows.length ? [{ title: 'Company and current fundamentals', rows }] : []),
          ...(results.length ? [{ title: 'Recent reported quarters', rows: results }] : []),
          ...(annualFinancials.length ? [{ title: 'Annual financials', rows: annualFinancials }] : []),
        ],
      };
    },
  },
  {
    name: 'stock_news', path: 'stock/news', description: 'Recent public news headlines for a listed company. Results must name the company or contain its exact ticker in the headline; Yahoo related-ticker tags alone are too noisy. Use headlines as leads, then verify important claims against company filings or the linked article. Headlines alone do not prove what caused a stock move.',
    params: {
      symbol: { type: 'string', description: 'Yahoo ticker, such as BB or BB.TO', required: true },
      company: { type: 'string', description: 'Company name to improve matching, for example BlackBerry' },
      days: { type: 'number', description: 'Look-back window in days, default 180, maximum 730' },
      limit: { type: 'number', description: 'Maximum headlines, default 12' },
    },
    async run(args) {
      const symbol = text(args.symbol, 'symbol', 20, true).toUpperCase();
      if (!/^[A-Z0-9^=.-]{1,20}$/.test(symbol)) throw new DataError(400, 'Invalid symbol');
      const company = text(args.company, 'company', 100);
      const days = number(args.days, 'days', 1, 730, 180), limit = number(args.limit, 'limit', 1, 20, 12);
      type NewsItem = { title?: string; publisher?: string; link?: string; providerPublishTime?: number; relatedTickers?: string[] };
      const queries = [...new Set([symbol, company].filter(Boolean))];
      const feeds = await Promise.all(queries.map(query => cached(`yahoo/stock-news/v1/${encodeURIComponent(query.toLowerCase())}`, 600, () =>
        getJSON<{ news?: NewsItem[] }>(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=0&newsCount=20&listsCount=0`))));
      const cutoff = Date.now() - days * day;
      const seen = new Set<string>();
      const tickerInTitle = (title: string) => {
        const upperTitle = title.toUpperCase();
        let index = upperTitle.indexOf(symbol);
        while (index >= 0) {
          const before = upperTitle[index - 1] ?? '';
          const after = upperTitle[index + symbol.length] ?? '';
          if ((!before || !/[A-Z0-9]/.test(before)) && (!after || !/[A-Z0-9]/.test(after))) return true;
          index = upperTitle.indexOf(symbol, index + 1);
        }
        return false;
      };
      const rows = feeds.flatMap(feed => feed.news ?? []).flatMap(item => {
        if (!item.title || !item.link || !item.providerPublishTime) return [];
        const published = item.providerPublishTime * 1000;
        const related = item.relatedTickers ?? [];
        const companyMatch = company.length > 1 && item.title.toLowerCase().includes(company.toLowerCase());
        if (published < cutoff || published > Date.now() + 300000 || (!companyMatch && !tickerInTitle(item.title))) return [];
        let url: URL;
        try { url = new URL(item.link); } catch { return []; }
        if (url.protocol !== 'https:' || seen.has(url.href)) return [];
        seen.add(url.href);
        return [{ label: item.title, value: item.publisher ?? url.hostname, date: iso(published), url: url.href,
          detail: related.length ? `Related tickers: ${[...new Set(related)].join(', ')}` : undefined }];
      }).sort((a, b) => b.date!.localeCompare(a.date!)).slice(0, limit);
      return {
        title: `${company || symbol} public news`, source: 'Yahoo Finance news search (unofficial)',
        url: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/news/`,
        note: rows.length ? `Latest ${rows.length} headlines whose title names the company or includes the exact ticker, from the last ${days} days. Yahoo related-ticker tags alone are excluded because they can match unrelated stories. Search coverage is not exhaustive; headlines suggest leads, not proven causes.` : `No direct company-name or exact-ticker headlines returned for the last ${days} days. An empty search is not proof that no catalyst occurred.`,
        sections: [{ title: 'Public headlines', rows }],
      };
    },
  },
  {
    name: 'symbol_search', path: 'symbols', description: 'Find ticker symbols worldwide by company name, grouped by company so every listing (for example Toyota: TM in New York and 7203.T in Tokyo) appears together with its exchange.',
    params: { q: { type: 'string', description: 'Company or ticker', required: true } },
    async run(args) {
      const q = text(args.q, 'q', 80, true);
      const data = await cached(`symbols/v1/${encodeURIComponent(q.toLowerCase())}`, 86400, () => getJSON<{ quotes?: { symbol: string; shortname?: string; longname?: string; quoteType?: string; exchDisp?: string }[] }>(
        `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=20&newsCount=0&listsCount=0&enableFuzzyQuery=false`));
      const groups = new Map<string, Row[]>();
      for (const item of data.quotes ?? []) {
        if (!item.symbol) continue;
        const name = item.longname ?? item.shortname ?? item.symbol;
        const key = companyKey(name);
        groups.set(key, [...(groups.get(key) ?? []), { label: name, symbol: item.symbol, value: item.symbol, detail: [item.quoteType?.toLowerCase(), item.exchDisp].filter(Boolean).join(' · ') }]);
      }
      return { title: `Listings matching “${q}”`, source: 'Yahoo Finance search', url: `https://finance.yahoo.com/lookup?s=${encodeURIComponent(q)}`, sections: [...groups.values()].map(rows => ({ title: rows[0].label, rows })) };
    },
  },
  {
    name: 'screener', path: 'screener', description: 'Screen stocks worldwide with filters: region (us, jp, gb, de, fr, hk, ca, in, kr, au, ch, nl, it, es, se, tw, br), sector, maximum trailing P/E, minimum market cap in billions of US dollars, minimum dividend yield. Example: cheap European banks = region de/fr/it/es, sector Financial Services, max_pe 10.',
    params: {
      region: { type: 'string', description: 'Two-letter market code; default us' },
      sector: { type: 'string', description: 'Optional sector', enum: ['Technology', 'Financial Services', 'Healthcare', 'Consumer Cyclical', 'Consumer Defensive', 'Industrials', 'Energy', 'Basic Materials', 'Utilities', 'Real Estate', 'Communication Services'] },
      max_pe: { type: 'number', description: 'Maximum trailing P/E; 0 for none' },
      min_market_cap: { type: 'number', description: 'Minimum market cap in billions USD; default 1' },
      min_dividend_yield: { type: 'number', description: 'Minimum dividend yield percent; 0 for none' },
      sort: { type: 'string', description: 'marketcap (default), pe, dividend or change', enum: ['marketcap', 'pe', 'dividend', 'change'] },
      limit: { type: 'number', description: 'Maximum results, default 15, maximum 50' },
    },
    async run(args) {
      const regions = ['us', 'jp', 'gb', 'de', 'fr', 'hk', 'ca', 'in', 'kr', 'au', 'ch', 'nl', 'it', 'es', 'se', 'tw', 'br', 'cn', 'sg', 'dk', 'no', 'fi', 'be', 'mx', 'za', 'il'];
      const list = text(args.region, 'region', 60).toLowerCase().split(/[,\s]+/).filter(Boolean);
      const region = list.length ? list : ['us'];
      if (region.some(r => !regions.includes(r))) throw new DataError(400, `Invalid region; use ${regions.join(', ')}`);
      const sector = args.sector ? text(args.sector, 'sector', 40) : '';
      const maxPE = number(args.max_pe, 'max_pe', 0, 1000, 0), minCap = number(args.min_market_cap, 'min_market_cap', 0, 10000, 1), minYield = number(args.min_dividend_yield, 'min_dividend_yield', 0, 50, 0);
      const sort = pick(args.sort, 'sort', ['marketcap', 'pe', 'dividend', 'change'], 'marketcap');
      const limit = number(args.limit, 'limit', 1, 50, 15);
      const operands: unknown[] = [
        region.length === 1 ? { operator: 'eq', operands: ['region', region[0]] } : { operator: 'or', operands: region.map(r => ({ operator: 'eq', operands: ['region', r] })) },
        { operator: 'gt', operands: ['intradaymarketcap', minCap * 1e9] },
      ];
      if (sector) operands.push({ operator: 'eq', operands: ['sector', sector] });
      if (maxPE) operands.push({ operator: 'btwn', operands: ['peratio.lasttwelvemonths', 0, maxPE] });
      if (minYield) operands.push({ operator: 'gt', operands: ['forward_dividend_yield', minYield] });
      const sortField = { marketcap: 'intradaymarketcap', pe: 'peratio.lasttwelvemonths', dividend: 'forward_dividend_yield', change: 'percentchange' }[sort];
      const body = { size: 100, offset: 0, sortField, sortType: sort === 'pe' ? 'ASC' : 'DESC', quoteType: 'EQUITY', query: { operator: 'and', operands }, userId: '', userIdType: 'guid' };
      const data = await yahooAuthed<{ finance?: { result?: { total: number; quotes: Record<string, unknown>[] }[] } }>('https://query2.finance.yahoo.com/v1/finance/screener?formatted=false&lang=en-US&region=US',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = data.finance?.result?.[0];
      const suffixes: Record<string, string[]> = { us: [''], jp: ['.T'], gb: ['.L'], de: ['.DE'], fr: ['.PA'], hk: ['.HK'], ca: ['.TO', '.V'], in: ['.NS', '.BO'], kr: ['.KS', '.KQ'], au: ['.AX'], ch: ['.SW'], nl: ['.AS'],
        it: ['.MI'], es: ['.MC'], se: ['.ST'], tw: ['.TW', '.TWO'], br: ['.SA'], cn: ['.SS', '.SZ'], sg: ['.SI'], dk: ['.CO'], no: ['.OL'], fi: ['.HE'], be: ['.BR'], mx: ['.MX'], za: ['.JO'], il: ['.TA'] };
      const seen = new Set<string>();
      const primary = (result?.quotes ?? []).filter(q => {
        const key = String(q.longName ?? q.shortName ?? q.symbol).toLowerCase();
        const suffix = /\.[A-Z]+$/.exec(String(q.symbol))?.[0] ?? '';
        if (!region.some(r => (suffixes[r] ?? [suffix]).includes(suffix)) || /^\d[A-Z]/.test(String(q.symbol)) || seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, limit);
      const rows = primary.map(q => {
        const currency = String(q.currency ?? 'USD'), minor = minorCurrency(currency);
        const price = Number(q.regularMarketPrice) / (minor ? 100 : 1);
        const details = [q.trailingPE ? `P/E ${fmt(Number(q.trailingPE), 1)}` : '', q.marketCap ? `cap ${currency === 'USD' ? money(Number(q.marketCap)) : `${money(Number(q.marketCap)).replace('$', '')} ${minor ?? currency}`}` : '', q.dividendYield ? `yield ${fmt(Number(q.dividendYield), 2)}%` : '', String(q.fullExchangeName ?? '')].filter(Boolean);
        return { label: String(q.longName ?? q.shortName ?? q.symbol), symbol: String(q.symbol), value: `${fmt(price)} ${minor ?? currency}`, change: round(Number(q.regularMarketChangePercent ?? 0)), detail: details.join(' · ') };
      });
      return { title: 'Stock screen', source: 'Yahoo Finance screener (unofficial)', url: 'https://finance.yahoo.com/research-hub/screener/',
        note: `${result?.total ?? 0} matches · region ${region.join('/')}${sector ? ` · ${sector}` : ''}${maxPE ? ` · P/E ≤ ${maxPE}` : ''} · cap ≥ $${minCap}B${minYield ? ` · yield ≥ ${minYield}%` : ''}. Market caps are in each listing's currency; exchanges such as XETRA also list foreign companies.`, sections: [{ title: 'Results', rows }] };
    },
  },
  {
    name: 'stock_screens', path: 'screens', description: 'Preset US stock screens: momentum_3m (largest 3-month price gains among large, liquid stocks), earnings_soon (US companies with a market cap of $10B or more and a scheduled report in the next days, from the Nasdaq earnings calendar) and analyst_buy (large companies whose consensus analyst rating is Buy or Strong Buy). momentum_3m and analyst_buy rank a stated candidate pool, not every listed stock; earnings_soon uses the calendar and excludes entries with unavailable market cap or tickers outside 1–5 letters.',
    params: {
      preset: { type: 'string', description: 'Screen to run', enum: ['momentum_3m', 'earnings_soon', 'analyst_buy'], required: true },
      days: { type: 'number', description: 'earnings_soon only: look-ahead window in days, 1–30; default 14' },
      limit: { type: 'number', description: 'Maximum rows, default 25, maximum 50' },
    },
    async run(args) {
      const preset = pick(args.preset, 'preset', ['momentum_3m', 'earnings_soon', 'analyst_buy'], '');
      const days = number(args.days, 'days', 1, 30, 14), limit = number(args.limit, 'limit', 1, 50, 25);
      if (preset === 'earnings_soon') return nasdaqEarningsSoon(days, limit);
      const momentum = preset === 'momentum_3m';
      // Momentum needs a bar history per candidate, so its pool is small; the other screens read fields already on each quote.
      const pool = momentum ? 80 : 250;
      const operands: unknown[] = [{ operator: 'eq', operands: ['region', 'us'] }, { operator: 'gt', operands: ['intradaymarketcap', (momentum ? 5 : 10) * 1e9] }];
      if (momentum) operands.push({ operator: 'gt', operands: ['avgdailyvol3m', 1e6] });
      const body = { size: pool, offset: 0, sortField: momentum ? 'fiftytwowkpercentchange' : 'intradaymarketcap', sortType: 'DESC', quoteType: 'EQUITY', query: { operator: 'and', operands }, userId: '', userIdType: 'guid' };
      const fetched = Date.now();
      const data = await yahooAuthed<{ finance?: { result?: { total: number; quotes: Record<string, unknown>[] }[] } }>('https://query2.finance.yahoo.com/v1/finance/screener?formatted=false&lang=en-US&region=US',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const quotes = (data.finance?.result?.[0]?.quotes ?? []).filter(q => typeof q.symbol === 'string' && !String(q.symbol).includes('.'));
      if (!quotes.length) throw new DataError(502, 'Yahoo returned no candidates for this screen');
      const name = (q: Record<string, unknown>) => String(q.longName ?? q.shortName ?? q.symbol);
      const price = (q: Record<string, unknown>) => typeof q.regularMarketPrice === 'number' ? `$${fmt(q.regularMarketPrice)}` : 'price unavailable';
      const cap = (q: Record<string, unknown>) => typeof q.marketCap === 'number' ? `cap ${money(q.marketCap)}` : '';
      const dayChange = (q: Record<string, unknown>) => typeof q.regularMarketChangePercent === 'number' ? q.regularMarketChangePercent : undefined;
      const quoteTimes = quotes.flatMap(q => typeof q.regularMarketTime === 'number' ? [q.regularMarketTime * 1000] : []);
      const excluded: string[] = [];
      let rows: Row[] = [], title = '', observed = quoteTimes.length ? Math.max(...quoteTimes) : undefined, basis = '';

      if (preset === 'analyst_buy') {
        const rated = quotes.flatMap(q => { const rating = parseRating(q.averageAnalystRating); if (!rating) excluded.push('no consensus rating'); return rating ? [{ q, rating }] : []; });
        const buys = rated.filter(r => r.rating.score < 2.5).sort((a, b) => a.rating.score - b.rating.score || Number(b.q.marketCap ?? 0) - Number(a.q.marketCap ?? 0));
        rows = buys.slice(0, limit).map(({ q, rating }) => ({ label: name(q), symbol: String(q.symbol), value: `${rating.label} · ${fmt(rating.score, 1)}`, change: dayChange(q), change_label: 'TODAY',
          detail: [`Consensus ${fmt(rating.score, 1)} of 5 (1 strong buy, 5 sell)`, price(q), cap(q)].filter(Boolean).join(' · ') }));
        title = 'Rated Buy by analysts';
        basis = `${buys.length} of ${rated.length} rated companies in the ${quotes.length} largest US companies have a consensus under 2.5 (Buy or Strong Buy), best score first. Yahoo supplies the consensus without the number of analysts or the date of the latest change, so treat it as a current snapshot of unknown age.`;
      } else {
        const symbols = quotes.map(q => String(q.symbol));
        const batches = Array.from({ length: Math.ceil(symbols.length / 20) }, (_, i) => symbols.slice(i * 20, i * 20 + 20));
        type Spark = { spark?: { result?: { symbol: string; response?: { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] }[] } };
        const sparks = await mapLimited(batches, batch => cached(`yahoo/spark3mo/v1/${batch.join(',')}`, 900,
          () => yahooAuthed<Spark>(`https://query2.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(batch.join(','))}&range=3mo&interval=1d`)).catch(() => null), 4);
        const history = new Map<string, { timestamp: number[]; close: (number | null)[] }>();
        for (const result of sparks.flatMap(s => s?.spark?.result ?? [])) {
          const response = result.response?.[0];
          if (response?.timestamp && response.indicators?.quote?.[0]?.close) history.set(result.symbol, { timestamp: response.timestamp, close: response.indicators.quote[0].close });
        }
        const session = lastCompletedSession(fetched);
        const ranked = quotes.flatMap(q => {
          const bars = history.get(String(q.symbol));
          if (!bars) { excluded.push('price history unavailable'); return []; }
          const result = windowReturn(bars.timestamp, bars.close, fetched, 91, session);
          if (!result.ok) { excluded.push(result.reason); return []; }
          return [{ q, ...result.value }];
        }).sort((a, b) => b.change - a.change);
        const shown = ranked.slice(0, limit);
        const when = (seconds: number) => new Date(seconds * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
        rows = shown.map(r => ({ label: name(r.q), symbol: String(r.q.symbol), value: signed(r.change, 1, '%'), change: round(r.change), change_label: '3 MO', date: iso(r.to * 1000),
          detail: [`$${fmt(r.fromPrice)} on ${when(r.from)} → $${fmt(r.toPrice)} on ${when(r.to)}`, cap(r.q)].filter(Boolean).join(' · ') }));
        observed = ranked.length ? Math.max(...ranked.map(r => r.to)) * 1000 : observed;
        title = 'Up the most over 3 months';
        basis = `Price change over about 3 months from daily closes (dividends and splits not adjusted separately), ranked among the ${quotes.length} US stocks over $5B with the biggest 52-week gains and 1M+ average volume. A stock that rose sharply in 3 months but not over 12 may not be in this pool. ${ranked.length} had enough current history to rank.`;
      }
      const drops = tally(excluded).map(e => `${e.count} ${e.reason}`).join(', ');
      // as_of is the newest source observation. A pool whose newest quote predates the last completed session is flagged, not passed off as current.
      const session = lastCompletedSession(fetched);
      const stale = observed !== undefined && observed / 1000 < session.open - 60;
      return { title, source: 'Yahoo Finance screener (unofficial)', url: 'https://finance.yahoo.com/research-hub/screener/', as_of: observed !== undefined ? iso(observed) : undefined,
        note: `${basis}${drops ? ` Left out: ${drops}.` : ''}${stale ? ` The newest quote is from ${iso(observed)}, before the ${session.date} session, so these may be out of date.` : ''} Fetched ${iso(fetched)}.`,
        sections: [{ title: 'Results', rows }] };
    },
  },
  {
    name: 'wire_search', path: 'wire/search', description: 'Full-text search only of stories Newswire itself has published (titles, summaries and bodies), newest relevant first. This is not public-web search; use stock_news for public company headlines and source_search only for recently collected economic news.',
    params: { q: { type: 'string', description: 'Search words; all must match', required: true }, days: { type: 'number', description: 'Only stories from the last N days; default 30' }, limit: { type: 'number', description: 'Maximum results, default 15' } },
    async run(args, env) {
      const q = text(args.q, 'q', 200, true);
      const days = number(args.days, 'days', 1, 3650, 30), limit = number(args.limit, 'limit', 1, 50, 15);
      const match = ftsQuery(q);
      if (!match) throw new DataError(400, 'Invalid q');
      const { results } = await env.DB.prepare(`SELECT s.id, s.title, s.source, s.url, s.published_at, s.tickers, snippet(stories_fts, 2, '', '', '…', 24) AS excerpt FROM stories_fts JOIN stories s ON s.rowid = stories_fts.rowid
        WHERE stories_fts MATCH ? AND s.retracted_at IS NULL AND s.published_at >= ? ORDER BY bm25(stories_fts, 10.0, 4.0, 1.0) + (julianday('now') - julianday(s.published_at)) / 7.0 LIMIT ?`).bind(match, iso(Date.now() - days * day), limit).all<Record<string, string>>();
      const rows = results.map(r => ({ label: r.title, value: r.source, date: r.published_at, story: r.id, url: r.url, detail: [JSON.parse(r.tickers).join(' '), r.excerpt].filter(Boolean).join(' · ').slice(0, 300) }));
      return { title: `Wire stories matching “${q}”`, source: 'Newswire', url: 'https://bryce-newswire.bryce-e19.workers.dev', note: `${rows.length} stories from the last ${days} days.`, sections: [{ title: 'Stories', rows }] };
    },
  },
  {
    name: 'sec_filings', path: 'sec/filings', description: 'Recent SEC EDGAR filings for a US-listed company (10-K, 10-Q, 8-K, S-1, 13D/G, DEF 14A and more), optionally filtered by form type.',
    params: { symbol: { type: 'string', description: 'US ticker', required: true }, form: { type: 'string', description: 'Optional form type such as 8-K or 10-Q' }, limit: { type: 'number', description: 'Maximum results, default 15' } },
    async run(args) {
      const company = await cik(args.symbol);
      const form = text(args.form, 'form', 20).toUpperCase();
      const limit = number(args.limit, 'limit', 1, 50, 15);
      const recent = (await submissions(company.cik)).filings.recent;
      const rows: Row[] = [];
      for (let i = 0; i < recent.form.length && rows.length < limit; i++) {
        if (form && recent.form[i] !== form) continue;
        const description = recent.primaryDocDescription?.[i];
        rows.push({ label: description && description.toUpperCase() !== recent.form[i] ? `${recent.form[i]} · ${description}` : recent.form[i], value: recent.form[i], date: recent.filingDate[i], detail: recent.items?.[i] ? `Items ${recent.items[i]}` : undefined, url: filingURL(company.cik, recent.accessionNumber[i], recent.primaryDocument[i]) });
      }
      return { title: `${company.name} SEC filings${form ? ` (${form})` : ''}`, source: 'SEC EDGAR', url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${company.cik}`, sections: [{ title: 'Filings', rows }] };
    },
  },
  {
    name: 'institution_search', path: 'sec/institution-search', description: 'Search SEC EDGAR for institutional managers with recent Form 13F holdings reports. Results are discovered from SEC filer records rather than a fixed manager list.',
    params: { q: { type: 'string', description: 'Institution or manager name, such as Jane Street or Vanguard', required: true }, limit: { type: 'number', description: 'Maximum matches, default 20' } },
    async run(args) {
      const q = text(args.q, 'query', 80, true);
      const limit = number(args.limit, 'limit', 1, 50, 20);
      const managers = await search13FManagers(q, limit);
      const rows: Row[] = managers.map(manager => ({
        label: manager.name,
        value: `As of ${manager.period}`,
        detail: `CIK ${manager.cik} · Filed ${manager.filed}`,
        date: manager.filed,
        url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${manager.cik}&type=13F-HR`,
        destination: `data:sec/institutions?manager=${manager.cik}`,
      }));
      return { title: `SEC 13F filers matching “${q}”`, source: 'SEC EDGAR', url: 'https://www.sec.gov/search-filings',
        note: 'Each result is a filer with a recent quarterly 13F-HR. Newly filing managers appear through SEC records automatically. Parent companies and separately reporting affiliates remain separate filers.',
        sections: [{ title: `Managers · ${rows.length}`, rows }] };
    },
  },
  {
    name: 'institutional_flow', path: 'finviz/institutional-flow', description: 'Market-wide changes in aggregate institutional ownership from Finviz, split between companies with at least 18 months of trading history and recent or unknown listings. It does not identify individual managers or same-day trades.',
    params: { side: { type: 'string', description: 'Direction: buying or selling', enum: ['buying', 'selling'] } },
    async run(args) {
      const side = pick(args.side, 'side', ['buying', 'selling'], 'buying');
      const transactionFilter = side === 'buying' ? 'sh_insttrans_o10' : 'sh_insttrans_u10';
      const sort = side === 'buying' ? '-insttrans' : 'insttrans';
      const filters = ['cap_largeover', 'sh_price_o5', 'sh_avgvol_o500', 'sh_instown_o20', transactionFilter].join(',');
      const url = `https://finviz.com/screener/stocks?v=131&f=${filters}&ft=4&o=${sort}`;
      const html = await cached(`finviz/institutional-flow/v2/${side}`, 1800, () => getText(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }, timeout: 12000,
      }));
      const marker = '"data":{"rows":[';
      const start = html.indexOf(marker) + marker.length - 1;
      let end = -1;
      if (start >= marker.length - 1) {
        let depth = 0, inString = false, escaped = false;
        for (let i = start; i < html.length; i++) {
          const ch = html[i];
          if (inString) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') inString = false; }
          else if (ch === '"') inString = true;
          else if (ch === '[') depth++;
          else if (ch === ']' && --depth === 0) { end = i; break; }
        }
      }
      type FinvizRow = { text?: { ticker?: string; company?: string; securityType?: string }; numbers?: { marketCap?: number; instOwn?: number; instTrans?: number; price?: number; change?: number } };
      let source: FinvizRow[] = [];
      try { if (end > start) source = JSON.parse(html.slice(start, end + 1)); } catch { /* handled below */ }
      const rows = source.filter(row => row.text?.securityType === 'Stock').map(row => {
        const n = row.numbers ?? {};
        const pct = (value: number | undefined, places: number, plus: boolean) => typeof value === 'number' && Number.isFinite(value) ? `${plus && value > 0 ? '+' : value < 0 ? '−' : ''}${fmt(Math.abs(value), places)}%` : '';
        return {
          ticker: row.text?.ticker ?? '', company: row.text?.company ?? '',
          marketCap: typeof n.marketCap === 'number' ? money(n.marketCap * 1e6).replace('$', '') : '',
          instOwn: pct(n.instOwn, 2, false), instTrans: pct(n.instTrans, 2, true),
          price: typeof n.price === 'number' ? fmt(n.price, 2) : '', dailyChange: pct(n.change, 2, true),
        };
      }).filter(row => /^[A-Z0-9.^-]{1,12}$/.test(row.ticker) && row.instTrans.endsWith('%'));
      if (!rows.length) throw new DataError(502, 'Finviz institutional ownership screen is temporarily unavailable');
      const count = Number(/"totalCount":\s*(\d+)/.exec(html)?.[1] ?? rows.length);
      const signedText = (value: string) => {
        const parsed = Number(value.replace('%', '').replace('−', '-'));
        return `${parsed >= 0 ? '+' : '−'}${fmt(Math.abs(parsed), 1)}%`;
      };
      type ListedHolder = { organization?: string; value?: { raw?: number }; reportDate?: { fmt?: string } };
      const listed = await mapLimited(rows.slice(0, 20), async (row, index) => {
        const holdersTask = index < 8
          ? cached(`yahoo/holders/v1/${row.ticker}`, 21600, () => yahooAuthed<{
              quoteSummary?: {
                result?: Array<{ institutionOwnership?: { ownershipList?: ListedHolder[] } }>;
              };
            }>(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(row.ticker)}?modules=institutionOwnership`))
              .then(data => data.quoteSummary?.result?.[0]?.institutionOwnership?.ownershipList ?? [])
              .catch(() => [] as ListedHolder[])
          : Promise.resolve([] as ListedHolder[]);
        const [firstTradeDate, holders] = await Promise.all([yahooFirstTradeDate(row.ticker), holdersTask]);
        return { ...row, firstTradeDate, holders };
      }, 4);
      const cutoff = Date.now() - 548 * day;
      const established = listed.filter(row => row.firstTradeDate && Date.parse(row.firstTradeDate) <= cutoff);
      const recent = listed.filter(row => row.firstTradeDate && Date.parse(row.firstTradeDate) > cutoff);
      const unknown = listed.filter(row => !row.firstTradeDate);
      const percentValue = (value: string) => Number(value.replace('%', '').replace('−', '-').replace('+', '').trim());
      const holderFamily = (raw: string) => {
        const lower = raw.toLowerCase();
        if (/^vanguard\b/.test(lower)) return 'Vanguard';
        if (/^blackrock\b|^ishares\b/.test(lower)) return 'BlackRock';
        if (/^state street\b|^ssga\b/.test(lower)) return 'State Street';
        if (/^fmr\b|^fidelity\b/.test(lower)) return 'Fidelity (FMR)';
        if (/^t\.? ?rowe price\b/.test(lower)) return 'T. Rowe Price';
        if (/^morgan stanley\b/.test(lower)) return 'Morgan Stanley';
        if (/^jpmorgan\b|^j\.p\. morgan\b/.test(lower)) return 'JPMorgan';
        if (/^goldman sachs\b/.test(lower)) return 'Goldman Sachs';
        if (/^invesco\b/.test(lower)) return 'Invesco';
        return raw;
      };
      const holderTotals = new Map<string, { value: number; symbols: Set<string>; dates: Set<string> }>();
      for (const row of listed.slice(0, 8)) for (const holder of row.holders) {
        const name = holderFamily(holder.organization?.trim() ?? '');
        const value = holder.value?.raw;
        if (!name || !Number.isFinite(value) || !value || value <= 0) continue;
        const total = holderTotals.get(name) ?? { value: 0, symbols: new Set<string>(), dates: new Set<string>() };
        total.value += value;
        total.symbols.add(row.ticker);
        if (holder.reportDate?.fmt) total.dates.add(holder.reportDate.fmt);
        holderTotals.set(name, total);
      }
      const topHolders = [...holderTotals.entries()].sort((a, b) => b[1].value - a[1].value).slice(0, 10).map(([name, total]) => {
        const latestReport = [...total.dates].sort((a, b) => (Date.parse(b) || 0) - (Date.parse(a) || 0))[0];
        return {
          label: name, value: money(total.value),
          detail: `Combined filer entities in ${total.symbols.size} of the top 8 screened stocks${latestReport ? ` · latest report ${latestReport}` : ''}`,
          change_label: `${total.symbols.size} STOCKS`, destination: `data:sec/institution-search?q=${encodeURIComponent(name)}`,
        };
      });
      const topPerformers = [...listed].filter(row => row.dailyChange.endsWith('%') && Number.isFinite(percentValue(row.dailyChange)))
        .sort((a, b) => percentValue(b.dailyChange) - percentValue(a.dailyChange)).slice(0, 10).map(row => ({
          label: row.ticker, symbol: row.ticker, value: signed(percentValue(row.dailyChange), 2, '%'), change: percentValue(row.dailyChange), change_label: 'TODAY',
          detail: `${row.company ? `${row.company} · ` : ''}Daily price change · Price $${row.price || '—'} · Institutional ownership change ${signed(percentValue(row.instTrans), 1, '%')}`,
        }));
      const resultRows = (items: typeof listed, group: 'established' | 'recent' | 'unknown'): Row[] => items.map(row => ({
        label: row.ticker, symbol: row.ticker, value: signedText(row.instTrans),
        detail: `${row.company ? `${row.company} · ` : ''}Institutional ownership ${row.instOwn || '—'} · Market cap ${row.marketCap || '—'} · Price $${row.price || '—'} · ${group === 'unknown' ? 'Listing date unavailable' : `First traded ${row.firstTradeDate}`}${group === 'recent' ? ' · Limited history; IPO or spinoff allocations can distort this change' : ''}`,
        change_label: group === 'established' ? 'OWNERSHIP CHANGE' : group === 'recent' ? 'RECENT LISTING' : 'AGE UNKNOWN',
        change: Number(row.instTrans.replace('%', '').replace('−', '-')),
      }));
      const title = side === 'buying' ? 'Stocks with rising institutional ownership' : 'Stocks with falling institutional ownership';
      const direction = side === 'buying' ? 'increases' : 'decreases';
      return { title, source: 'Finviz Stock Screener + Yahoo Finance ownership filings', url,
        note: `Finviz's Institutional Transactions is a change in aggregate reported ownership, not a record of purchases or same-day trading. Recent listings are separated because IPO allocations and spinoff distributions can distort quarter-over-quarter comparisons. Established means at least 18 months since first trading. Top holders sums Yahoo Finance institution positions across the first 8 screened stocks, combining affiliated filers such as Vanguard's separate entities. Yahoo lists only each stock's largest holders, so smaller holders are not counted; 13F and N-PORT disclosures are delayed snapshots. Top performers uses Finviz's daily Change % for the same screened stocks. Use INST <manager> to compare a specific filer's delayed SEC 13F snapshots. ${Math.min(count, 20)} of ${count} matches screened.`,
        sections: [
          { title: 'Top holders · institutional ownership', rows: topHolders },
          { title: 'Top performers today · daily change', rows: topPerformers },
          { title: `${direction} · listed 18+ months`, rows: resultRows(established, 'established') },
          { title: 'Recently listed · under 18 months', rows: resultRows(recent, 'recent') },
          { title: 'Listing history unavailable', rows: resultRows(unknown, 'unknown') },
        ] };
    },
  },
  {
    name: 'institutional_positions', path: 'sec/institutions', description: 'Quarter-over-quarter changes in an institutional manager’s disclosed Form 13F holdings, including new positions, increases, reductions and exits. Filings are delayed snapshots, not daily trades.',
    params: { manager: { type: 'string', description: 'SEC Central Index Key (CIK) of a 13F filer; defaults to BlackRock' }, period: { type: 'string', description: 'Optional report date (YYYY-MM-DD) for a historical 13F snapshot' }, list: { type: 'string', description: 'Which list offset and page_size page through: positions (default, all holdings by value), new, increased, reduced or exited. Other lists return only that section.', enum: ['positions', 'new', 'increased', 'reduced', 'exited'] }, offset: { type: 'number', description: 'Zero-based offset into the chosen list' }, page_size: { type: 'number', description: 'Rows per page: default 150 for positions and 50 for change lists, maximum 250' } },
    async run(args) {
      const rawCIK = text(args.manager, 'manager', 10) || '0002012383';
      if (!/^\d{1,10}$/.test(rawCIK)) throw new DataError(400, 'Choose a manager from sec/institution-search');
      const managerCIK = rawCIK.padStart(10, '0');
      const profile = await submissions(managerCIK);
      const managerName = profile.name ?? `SEC filer ${managerCIK}`;
      const allFilings = await historical13FFilings(profile);
      const selectedPeriod = text(args.period, 'period', 10);
      const selectedIndex = selectedPeriod ? allFilings.findIndex(filing => filing.period === selectedPeriod) : 0;
      if (selectedPeriod && selectedIndex < 0) throw new DataError(404, `No 13F snapshot found for ${selectedPeriod}`);
      const filings = allFilings.slice(selectedIndex, selectedIndex + 2);
      if (!filings.length) throw new DataError(404, `No recent 13F filings found for ${managerName}`);
      const current = await filing13FSnapshot(managerCIK, filings[0]);
      const previous = filings.length > 1 ? await filing13FSnapshot(managerCIK, filings[1]) : undefined;
      const issuerSymbols = await secIssuerSymbols();
      const latest = current.rows, prior = previous?.rows ?? new Map<string, ThirteenFRow>();
      const list = text(args.list, 'list', 12) || 'positions';
      if (!['positions', 'new', 'increased', 'reduced', 'exited'].includes(list)) throw new DataError(400, 'list must be positions, new, increased, reduced or exited');
      const offset = number(args.offset, 'offset', 0, 100000, 0);
      const pageSize = number(args.page_size, 'page_size', 25, 250, list === 'positions' ? 150 : 50);
      const groupPage = 25;
      type Change = { holding: ThirteenFRow; cusip: string; old?: ThirteenFRow; delta: number; percent: number; dollars: number };
      const added: Change[] = [], increased: Change[] = [], reduced: Change[] = [], exited: Change[] = [];
      let currentValue = 0;
      for (const [cusip, holding] of latest) {
        currentValue += holding.value;
        const old = prior.get(cusip);
        const delta = holding.shares - (old?.shares ?? 0);
        const percent = old?.shares ? delta / old.shares * 100 : 0;
        const dollars = holding.shares ? Math.abs(delta) * holding.value / holding.shares : 0;
        const item = { holding, cusip, old, delta, percent, dollars };
        if (!old) added.push(item);
        else if (delta > 0) increased.push(item);
        else if (delta < 0) reduced.push(item);
      }
      let priorValue = 0;
      for (const [cusip, holding] of prior) {
        priorValue += holding.value;
        if (!latest.has(cusip)) exited.push({ holding, cusip, delta: -holding.shares, percent: -100, dollars: holding.value });
      }
      added.sort((a, b) => b.holding.value - a.holding.value);
      increased.sort((a, b) => b.dollars - a.dollars);
      reduced.sort((a, b) => b.dollars - a.dollars);
      exited.sort((a, b) => b.holding.value - a.holding.value);
      const sortedCUSIPs = [...latest.keys()].sort((a, b) => latest.get(b)!.value - latest.get(a)!.value);
      const slice = <T>(items: T[], name: string) => list === name ? items.slice(offset, offset + pageSize) : items.slice(0, groupPage);
      const pageCUSIPs = list === 'positions' ? sortedCUSIPs.slice(offset, offset + pageSize) : [];
      const groups = list === 'positions'
        ? { new: slice(added, 'new'), increased: slice(increased, 'increased'), reduced: slice(reduced, 'reduced'), exited: slice(exited, 'exited') }
        : { new: list === 'new' ? slice(added, 'new') : [], increased: list === 'increased' ? slice(increased, 'increased') : [], reduced: list === 'reduced' ? slice(reduced, 'reduced') : [], exited: list === 'exited' ? slice(exited, 'exited') : [] };

      // Ownership history: walk back through older reports to find when each shown position first appeared.
      // Only quarter-end snapshots exist, so this is the first quarter it was reported, never a trade date.
      const shownCUSIPs = new Set([...pageCUSIPs, ...Object.values(groups).flat().map(item => item.cusip)]);
      const snapshots: { period: string; cusips: Set<string> }[] = [{ period: filings[0].period, cusips: new Set(latest.keys()) }];
      if (previous) snapshots.push({ period: filings[1].period, cusips: new Set(prior.keys()) });
      const started = Date.now();
      for (const filing of previous ? allFilings.slice(selectedIndex + 2, selectedIndex + 2 + ownershipLookback) : []) {
        if (Date.now() - started > 8000 || !consecutiveQuarters(filing.period, snapshots.at(-1)!.period)) break;
        try { snapshots.push({ period: filing.period, cusips: new Set(await filing13FCUSIPs(managerCIK, filing)) }); }
        catch { break; }
      }
      const since = (cusip: string, from: number) => heldSince(cusip, snapshots, from);

      // Names alone miss many holdings ("LENNAR CORP" vs SEC's "LENNAR CORP /NEW/", foreign listings) and multi-class issuers
      // (BRK-A/BRK-B, GOOGL/GOOG) are excluded from the name map so each share class resolves by CUSIP instead.
      const shownHoldings = [...Object.values(groups).flat().map(item => item.holding), ...pageCUSIPs.map(cusip => latest.get(cusip)!)].filter(holding => holding.unit === 'SH');
      // A fund trust ("ISHARES TR") issues many funds under one name, so only its CUSIP says which one.
      const nameSymbol = (holding: ThirteenFRow) => holding.unit !== 'SH' || /\b(?:tr|trust|etf|fund|funds|ser|series)\b/i.test(holding.issuer) ? undefined : issuerSymbols[issuerKey(holding.issuer)];
      const bySymbolLookup = await cusipSymbols(shownHoldings.filter(holding => !nameSymbol(holding)));
      const symbolOf = (holding: ThirteenFRow) => holding.unit !== 'SH' ? undefined : bySymbolLookup[holding.cusip] ?? nameSymbol(holding);
      const wanted = new Set<string>();
      for (const item of Object.values(groups).flat()) { const symbol = symbolOf(item.holding); if (symbol) wanted.add(symbol); }
      for (const cusip of pageCUSIPs) { const symbol = symbolOf(latest.get(cusip)!); if (symbol) wanted.add(symbol); }
      const prices = await currentPrices([...wanted]);
      const currentOf = (holding: ThirteenFRow) => { if (holding.unit !== 'SH') return undefined; const symbol = symbolOf(holding); const price = symbol ? prices[symbol] : undefined; return price && holding.shares ? price * holding.shares : undefined; };
      const currentFields = (holding: ThirteenFRow) => {
        const now = currentOf(holding);
        if (now === undefined || holding.value <= 0) return {};
        const change = (now / holding.value - 1) * 100;
        return { current_value: `${money(now)} now · ${change >= 0 ? '+' : '−'}${fmt(Math.abs(change), 1)}%`, current_change: Math.round(change * 10) / 10 };
      };
      const shareText = (shares: number) => Math.round(shares).toLocaleString('en-US');
      const unitText = (holding: ThirteenFRow) => holding.unit === 'PRN' ? 'principal' : 'shares';
      const makeChangeRow = (item: Change, kind: 'NEW' | 'INCREASED' | 'REDUCED'): Row => {
        const amount = shareText(Math.abs(item.delta));
        const unit = unitText(item.holding);
        const signedPercent = `${item.percent > 0 ? '+' : item.percent < 0 ? '−' : ''}${fmt(Math.abs(item.percent), 1)}%`;
        const changeLabel = kind === 'NEW' ? 'NEW' : kind === 'INCREASED' ? `+${amount} (${signedPercent}) ${unit}` : `−${amount} (${signedPercent}) ${unit}`;
        return { label: item.holding.issuer, value: money(item.holding.value), detail: `CUSIP ${item.cusip} · ${shareText(item.holding.shares)} ${unit}${item.old ? ` · prior ${shareText(item.old.shares)}` : ''}`, change_label: changeLabel, symbol: symbolOf(item.holding), ...currentFields(item.holding), ...since(item.cusip, 0) };
      };
      const sections: Section[] = [];
      const page = (total: number) => ({ total, offset, limit: pageSize });
      const changeSection = (title: string, items: Change[], total: number, kind: 'NEW' | 'INCREASED' | 'REDUCED') => ({ title, total, rows: items.map(item => makeChangeRow(item, kind)) });
      const exitedSection = () => ({ title: 'Exited positions', total: exited.length, rows: groups.exited.map(({ holding, cusip }) => ({ label: holding.issuer, value: money(holding.value), detail: `CUSIP ${cusip} · ${shareText(holding.shares)} ${unitText(holding)} in prior report`, change_label: 'EXITED', symbol: symbolOf(holding), ...since(cusip, 1) })) });
      const ownershipRow = (): Row => {
        const oldest = snapshots.at(-1)!.period;
        return { label: 'Ownership history', value: oldest, detail: `${snapshots.length} quarterly reports checked, back to positions as of ${oldest}` };
      };
      const note = previous ? `Positions as of ${filings[0].period}, filed ${filings[0].date}; compared with positions as of ${filings[1].period}, filed ${filings[1].date}. 13F reports what a manager held on the last day of each quarter, so a new or increased position was bought at some point after ${filings[1].period} and on or before ${filings[0].period}; exact trade dates and prices are not disclosed. Held since is the first quarter-end report, within the ${snapshots.length} checked, in which the position appears continuously. Current values multiply reported shares by the latest price and assume the shares are still held. Estimated performance prices the largest reported holdings daily at their reported share counts; before the report date it shows what those holdings did, not what the manager actually held or earned. 13F covers reportable Section 13(f) securities, not the manager’s entire portfolio, and reports are generally due up to 45 days after quarter end; options, confidential treatment and separately filed manager entities can affect comparisons.` : `Latest available filing: positions as of ${filings[0].period}, filed ${filings[0].date}. Form 13F is a delayed snapshot of reportable Section 13(f) securities held at quarter end, not the manager’s entire portfolio or a record of trade dates.`;
      const base = { title: `${managerName} institutional positions`, source: 'SEC EDGAR Form 13F', url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${managerCIK}&type=13F-HR`, note };
      if (list !== 'positions') {
        const totals = { new: added.length, increased: increased.length, reduced: reduced.length, exited: exited.length } as Record<string, number>;
        if (list === 'new') sections.push(changeSection('New positions', groups.new, added.length, 'NEW'));
        if (list === 'increased') sections.push(changeSection('Increased positions', groups.increased, increased.length, 'INCREASED'));
        if (list === 'reduced') sections.push(changeSection('Reduced positions', groups.reduced, reduced.length, 'REDUCED'));
        if (list === 'exited') sections.push(exitedSection());
        sections.push({ title: 'Quarter overview', rows: [{ label: 'Reporting period', value: filings[0].period, detail: `Filed ${filings[0].date}` }, ownershipRow()] });
        return { ...base, page: page(totals[list]), sections };
      }

      const holdings = pageCUSIPs.map(cusip => {
        const holding = latest.get(cusip)!;
        return { label: holding.issuer, value: money(holding.value), detail: `CUSIP ${cusip} · ${shareText(holding.shares)} ${unitText(holding)}`, symbol: symbolOf(holding), ...currentFields(holding), ...since(cusip, 0) };
      });
      const valueDelta = currentValue - priorValue;
      const signedMoney = `${valueDelta > 0 ? '+' : valueDelta < 0 ? '−' : ''}${money(Math.abs(valueDelta))}`;
      let fullCurrent: number | undefined, pricedReported = currentValue, coverage = 1;
      if (latest.size <= 120) {
        let total = 0, priced = 0;
        for (const holding of latest.values()) { const now = currentOf(holding); if (now !== undefined) { total += now; priced += holding.value; } }
        if (priced >= currentValue * 0.6) { fullCurrent = total; pricedReported = priced; coverage = priced / currentValue; }
      }
      // Estimated performance: the largest priced holdings, at their reported share counts, priced daily.
      let performance: Section | undefined, chart: Payload['chart'];
      if (offset === 0) {
        const basket: { holding: ThirteenFRow; symbol: string }[] = [];
        for (const cusip of pageCUSIPs) {
          const holding = latest.get(cusip)!;
          if (holding.unit !== 'SH') continue;
          const symbol = symbolOf(holding);
          if (symbol && !basket.some(item => item.symbol === symbol)) basket.push({ holding, symbol });
          if (basket.length >= 60) break;
        }
        const closes = await dailyCloses(basket.map(item => item.symbol));
        const priced = basket.filter(item => closes[item.symbol]);
        const points = basketIndex(priced.map(item => ({ shares: item.holding.shares, closes: closes[item.symbol] })));
        const returns = basketReturns(points, filings[0].period);
        if (returns.length) {
          const pricedValue = priced.reduce((sum, item) => sum + item.holding.value, 0);
          const lastDay = points.at(-1)!.x;
          performance = { title: 'Estimated performance', rows: [
            ...returns.map(item => ({ label: item.label, value: `${item.percent > 0 ? '+' : item.percent < 0 ? '−' : ''}${fmt(Math.abs(item.percent), 1)}%`, change: item.percent, date: item.since, detail: `From the ${item.since} close to ${lastDay}` })),
            { label: 'Basket', value: `${priced.length} holdings`, detail: `${Math.round(pricedValue / currentValue * 100)}% of reported value · prices through ${lastDay}` },
          ] };
          chart = { label: `Reported ${filings[0].period} holdings, priced daily`, unit: 'Index, 100 a year earlier', points };
        }
      }
      const shown = (count: number) => `First ${Math.min(groupPage, count)} shown`;
      const overview: Row[] = [
        { label: 'Reporting period', value: filings[0].period, detail: `Filed ${filings[0].date}` },
        ...(previous ? [{ label: 'Prior period', value: filings[1].period, detail: `Filed ${filings[1].date}` }] : []),
        { label: 'Reported 13F value', value: money(currentValue), detail: previous ? `Prior ${money(priorValue)} · reported value change ${signedMoney}` : 'Prior filing unavailable' },
        ...(fullCurrent !== undefined ? [{ label: 'Current value', value: money(fullCurrent), detail: `${fullCurrent >= pricedReported ? '+' : '−'}${money(Math.abs(fullCurrent - pricedReported))} vs reported · latest quotes${coverage < 0.995 ? ` · ${Math.round(coverage * 100)}% of value priced` : ''}` }] : []),
        ...(current.options > 0 ? [{ label: 'Options exposure', value: money(current.options), detail: 'Notional of puts and calls, excluded from reported value' }] : []),
        { label: 'New positions', value: String(added.length), detail: shown(added.length) },
        { label: 'Increased positions', value: String(increased.length), detail: shown(increased.length) },
        { label: 'Reduced positions', value: String(reduced.length), detail: shown(reduced.length) },
        { label: 'Exited positions', value: String(exited.length), detail: shown(exited.length) },
        ownershipRow(),
      ];
      const filingRows = filings.map((filing, index) => ({ label: index === 0 ? `Latest snapshot · as of ${filing.period}` : `Prior snapshot · as of ${filing.period}`, value: `Filed ${filing.date}`, date: filing.date, url: filingURL(managerCIK, filing.accession, filing.document), detail: filing.accession }));
      const historyRows = allFilings.map(filing => ({ label: `As of ${filing.period}`, value: `Filed ${filing.date}`, date: filing.date, destination: `data:sec/institutions?manager=${managerCIK}&period=${filing.period}` }));
      return { ...base, page: page(latest.size), ...(chart ? { chart } : {}),
        sections: [
          { title: 'Quarter overview', rows: overview },
          ...(performance ? [performance] : []),
          { title: 'All reported positions', total: latest.size, rows: holdings },
          changeSection('New positions', groups.new, added.length, 'NEW'), changeSection('Increased positions', groups.increased, increased.length, 'INCREASED'),
          changeSection('Reduced positions', groups.reduced, reduced.length, 'REDUCED'), exitedSection(), { title: 'Recent filings', rows: filingRows },
          { title: 'Historical quarters', rows: historyRows },
        ] };
    },
  },
  {
    name: 'institutional_activity', path: 'sec/institutional-activity', description: 'Aggregated quarter-over-quarter SEC Form 13F buys and sells across active institutional managers (or a supplied list of manager CIKs). Shows which stocks were initiated, added, reduced or exited, by whom, and reported dollar size. 13F filings are delayed quarter-end snapshots, not same-day trades.',
    params: {
      side: { type: 'string', description: 'Direction: buying or selling', enum: ['buying', 'selling'] },
      managers: { type: 'string', description: 'Optional comma-separated SEC CIKs (up to 15). Defaults to 10 notable active 13F managers.' },
    },
    async run(args) {
      const side = pick(args.side, 'side', ['buying', 'selling'], 'buying');
      const defaultManagers: { cik: string; short: string; name: string }[] = [
        { cik: '0001067983', short: 'Berkshire', name: 'Berkshire Hathaway' },
        { cik: '0001536411', short: 'Duquesne', name: 'Duquesne Family Office' },
        { cik: '0001135730', short: 'Coatue', name: 'Coatue Management' },
        { cik: '0001656456', short: 'Appaloosa', name: 'Appaloosa' },
        { cik: '0001167483', short: 'Tiger Global', name: 'Tiger Global' },
        { cik: '0001040273', short: 'Third Point', name: 'Third Point' },
        { cik: '0001103804', short: 'Viking Global', name: 'Viking Global' },
        { cik: '0001061165', short: 'Lone Pine', name: 'Lone Pine Capital' },
        { cik: '0001061768', short: 'Baupost', name: 'Baupost Group' },
        { cik: '0001336528', short: 'Pershing Sq.', name: 'Pershing Square' },
      ];
      const knownByCik = new Map(defaultManagers.map(m => [m.cik, m]));
      const rawManagers = text(args.managers, 'managers', 240);
      const requestedCiks = rawManagers
        ? [...new Set(rawManagers.split(',').map(s => s.trim()).filter(s => /^\d{1,10}$/.test(s)).map(s => s.padStart(10, '0')))].slice(0, 15)
        : defaultManagers.map(m => m.cik);
      if (!requestedCiks.length) throw new DataError(400, 'Provide valid numeric SEC CIKs');

      const cleanManagerName = (raw: string, cik: string): { short: string; full: string } => {
        const known = knownByCik.get(cik);
        if (known) return { short: known.short, full: known.name };
        const cleaned = raw
          .replace(/\/[A-Z]{2}\/?$/i, '')
          .replace(/\b(?:L\.?P\.?|LLC|INC\.?|CORP\.?|LTD\.?|CO\.?)\b/gi, '')
          .replace(/[,\s]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const titled = cleaned === cleaned.toUpperCase()
          ? cleaned.toLowerCase().replace(/\b\w/g, ch => ch.toUpperCase())
          : cleaned;
        const full = titled || `SEC filer ${cik}`;
        const short = full.replace(/\b(?:Capital|Management|Partners|Advisors|Advisers|Group|Holdings|Investments|Investors|Asset|Global|Family Office)\b/gi, '').replace(/\s+/g, ' ').trim();
        return { short: short.length >= 3 ? short : full, full };
      };
      const quarterOf = (period: string) => {
        const [y, m] = period.split('-').map(Number);
        if (!y || !m) return period;
        return `Q${Math.ceil(m / 3)} ${y}`;
      };

      type Move = {
        cik: string;
        managerShort: string;
        managerFull: string;
        period: string;
        filed: string;
        action: 'new' | 'increased' | 'reduced' | 'exited';
        dollars: number;
        percent: number;
        holding: ThirteenFRow;
      };
      type CohortSummary = {
        requested: number;
        included: { cik: string; name: string; short: string; period: string; filed: string; buys: number; sells: number }[];
        stale: { cik: string; name: string; period: string }[];
        failed: number;
        latestPeriod: string;
        buying: AggregateStock[];
        selling: AggregateStock[];
      };
      type AggregateStock = {
        symbol: string;
        issuer: string;
        totalDollars: number;
        managerCount: number;
        newOrExitedCount: number;
        latestPeriod: string;
        moves: { cik: string; short: string; full: string; action: 'new' | 'increased' | 'reduced' | 'exited'; dollars: number; percent: number; period: string }[];
      };

      const cacheKey = `sec/institutional-activity/v1/${[...requestedCiks].sort().join(',')}`;
      const cohort = await cachedMemoryAndEdge<CohortSummary>(cacheKey, 3600, async () => {
        const issuerSymbols = await secIssuerSymbols();
        const results = await mapLimited(requestedCiks, async managerCIK => {
          try {
            const profile = await submissions(managerCIK);
            const allFilings = await historical13FFilings(profile);
            if (allFilings.length < 2) return { status: 'failed' as const, cik: managerCIK };
            const [latestFiling, priorFiling] = allFilings;
            const names = cleanManagerName(profile.name ?? `SEC filer ${managerCIK}`, managerCIK);
            return { status: 'ok' as const, cik: managerCIK, names, latestFiling, priorFiling };
          } catch {
            return { status: 'failed' as const, cik: managerCIK };
          }
        }, 3);

        const okProfiles = results.filter((r): r is Extract<typeof r, { status: 'ok' }> => r.status === 'ok');
        const failedCount = results.length - okProfiles.length;
        if (!okProfiles.length) throw new DataError(502, 'SEC Form 13F filings are temporarily unavailable');

        const latestPeriodMs = Math.max(...okProfiles.map(p => Date.parse(p.latestFiling.period) || 0));
        const latestPeriod = okProfiles.find(p => (Date.parse(p.latestFiling.period) || 0) === latestPeriodMs)!.latestFiling.period;
        const staleCutoffMs = latestPeriodMs - 120 * day;

        const freshProfiles = okProfiles.filter(p => (Date.parse(p.latestFiling.period) || 0) >= staleCutoffMs);
        const staleProfiles = okProfiles.filter(p => (Date.parse(p.latestFiling.period) || 0) < staleCutoffMs);

        const moves: Move[] = [];
        const included: CohortSummary['included'] = [];
        let snapshotFailures = 0;

        await mapLimited(freshProfiles, async item => {
          try {
            const [current, previous] = await Promise.all([
              filing13FSnapshot(item.cik, item.latestFiling),
              filing13FSnapshot(item.cik, item.priorFiling),
            ]);
            let buys = 0, sells = 0;
            for (const [cusip, holding] of current.rows) {
              if (holding.unit !== 'SH') continue;
              const old = previous.rows.get(cusip);
              const delta = holding.shares - (old?.shares ?? 0);
              const percent = old?.shares ? (delta / old.shares) * 100 : 100;
              const dollars = holding.shares ? Math.abs(delta) * holding.value / holding.shares : 0;
              if (!old) {
                if (holding.value >= 1_000_000) {
                  moves.push({ cik: item.cik, managerShort: item.names.short, managerFull: item.names.full, period: item.latestFiling.period, filed: item.latestFiling.date, action: 'new', dollars: holding.value, percent: 100, holding });
                  buys++;
                }
              } else if (delta > 0 && percent >= 5 && dollars >= 5_000_000) {
                moves.push({ cik: item.cik, managerShort: item.names.short, managerFull: item.names.full, period: item.latestFiling.period, filed: item.latestFiling.date, action: 'increased', dollars, percent, holding });
                buys++;
              } else if (delta < 0 && Math.abs(percent) >= 5 && dollars >= 5_000_000) {
                moves.push({ cik: item.cik, managerShort: item.names.short, managerFull: item.names.full, period: item.latestFiling.period, filed: item.latestFiling.date, action: 'reduced', dollars, percent, holding });
                sells++;
              }
            }
            for (const [cusip, old] of previous.rows) {
              if (old.unit !== 'SH' || current.rows.has(cusip)) continue;
              if (old.value >= 1_000_000) {
                moves.push({ cik: item.cik, managerShort: item.names.short, managerFull: item.names.full, period: item.latestFiling.period, filed: item.latestFiling.date, action: 'exited', dollars: old.value, percent: -100, holding: old });
                sells++;
              }
            }
            included.push({ cik: item.cik, name: item.names.full, short: item.names.short, period: item.latestFiling.period, filed: item.latestFiling.date, buys, sells });
          } catch {
            snapshotFailures++;
          }
        }, 3);

        if (!included.length) throw new DataError(502, 'SEC Form 13F holdings tables are temporarily unavailable');

        const nameSymbol = (holding: ThirteenFRow) => holding.unit !== 'SH' || /\b(?:tr|trust|etf|fund|funds|ser|series)\b/i.test(holding.issuer) ? undefined : issuerSymbols[issuerKey(holding.issuer)];
        const unresolvedByCusip = new Map<string, { holding: ThirteenFRow; dollars: number }>();
        for (const m of moves) {
          if (nameSymbol(m.holding)) continue;
          const prev = unresolvedByCusip.get(m.holding.cusip);
          if (!prev) unresolvedByCusip.set(m.holding.cusip, { holding: m.holding, dollars: m.dollars });
          else prev.dollars += m.dollars;
        }
        const topUnresolved = [...unresolvedByCusip.values()].sort((a, b) => b.dollars - a.dollars).slice(0, 50).map(x => x.holding);
        const resolvedByCusip = topUnresolved.length ? await cusipSymbols(topUnresolved) : {};
        const symbolOf = (holding: ThirteenFRow) => resolvedByCusip[holding.cusip] ?? nameSymbol(holding);

        const aggregate = (direction: 'buying' | 'selling'): AggregateStock[] => {
          const wanted = direction === 'buying' ? new Set(['new', 'increased']) : new Set(['reduced', 'exited']);
          const bySymbol = new Map<string, { issuer: string; byManager: Map<string, AggregateStock['moves'][number]> }>();
          for (const m of moves) {
            if (!wanted.has(m.action)) continue;
            const sym = symbolOf(m.holding);
            if (!sym) continue;
            let entry = bySymbol.get(sym);
            if (!entry) {
              entry = { issuer: m.holding.issuer, byManager: new Map() };
              bySymbol.set(sym, entry);
            }
            const existing = entry.byManager.get(m.cik);
            if (!existing || m.dollars > existing.dollars) {
              entry.byManager.set(m.cik, { cik: m.cik, short: m.managerShort, full: m.managerFull, action: m.action, dollars: m.dollars, percent: m.percent, period: m.period });
            }
          }
          const out: AggregateStock[] = [];
          for (const [symbol, entry] of bySymbol) {
            const list = [...entry.byManager.values()].sort((a, b) => b.dollars - a.dollars);
            const totalDollars = list.reduce((sum, x) => sum + x.dollars, 0);
            const newOrExitedCount = list.filter(x => x.action === 'new' || x.action === 'exited').length;
            const newestPeriod = list.map(x => x.period).sort().at(-1) ?? latestPeriod;
            out.push({ symbol, issuer: entry.issuer, totalDollars, managerCount: list.length, newOrExitedCount, latestPeriod: newestPeriod, moves: list });
          }
          out.sort((a, b) => b.managerCount - a.managerCount || b.totalDollars - a.totalDollars);
          return out.slice(0, 40);
        };

        included.sort((a, b) => (b.buys + b.sells) - (a.buys + a.sells));
        return {
          requested: requestedCiks.length,
          included,
          stale: staleProfiles.map(p => ({ cik: p.cik, name: p.names.full, period: p.latestFiling.period })),
          failed: failedCount + snapshotFailures,
          latestPeriod,
          buying: aggregate('buying'),
          selling: aggregate('selling'),
        };
      });

      const items = side === 'buying' ? cohort.buying : cohort.selling;
      const sign = side === 'buying' ? '+' : '−';
      const qLabel = quarterOf(cohort.latestPeriod);
      const formatMoveTag = (m: AggregateStock['moves'][number]) => {
        if (m.action === 'new') return `${m.short} (New ${money(m.dollars)})`;
        if (m.action === 'exited') return `${m.short} (Exited ${money(m.dollars)})`;
        return `${m.short} (${sign}${money(m.dollars)})`;
      };
      const toRow = (item: AggregateStock): Row => {
        const who = item.moves.slice(0, 3).map(formatMoveTag).join(', ') + (item.moves.length > 3 ? ` +${item.moves.length - 3}` : '');
        const single = item.moves.length === 1 ? item.moves[0] : undefined;
        let changeLabel: string;
        if (single) {
          changeLabel = single.action === 'new' ? 'NEW'
            : single.action === 'exited' ? 'EXITED'
            : `${single.percent >= 0 ? '+' : '−'}${fmt(Math.abs(single.percent), 0)}%`;
        } else {
          const special = item.newOrExitedCount > 0 ? ` · ${item.newOrExitedCount} ${side === 'buying' ? 'NEW' : 'EXITED'}` : '';
          changeLabel = `${item.managerCount} FILERS${special}`;
        }
        return {
          label: item.symbol,
          symbol: item.symbol,
          value: `${sign}${money(item.totalDollars)}`,
          change: side === 'buying' ? item.totalDollars : -item.totalDollars,
          change_label: changeLabel,
          date: item.latestPeriod,
          detail: `${item.issuer} · ${who} · ${quarterOf(item.latestPeriod)}`,
        };
      };

      const consensus = items.filter(x => x.managerCount >= 2).map(toRow);
      const singleFiler = items.filter(x => x.managerCount === 1).slice(0, 20).map(toRow);
      const filerRows: Row[] = cohort.included.map(m => ({
        label: m.name,
        value: quarterOf(m.period),
        detail: `${m.buys} buys · ${m.sells} sells · Filed ${m.filed}`,
        date: m.filed,
        destination: `data:sec/institutions?manager=${m.cik}`,
      }));

      const skippedNotes: string[] = [];
      if (cohort.stale.length) skippedNotes.push(`${cohort.stale.length} filer${cohort.stale.length === 1 ? '' : 's'} omitted because their latest 13F is older than ${qLabel} (${cohort.stale.map(s => `${s.name} ${quarterOf(s.period)}`).join(', ')})`);
      if (cohort.failed > 0) skippedNotes.push(`${cohort.failed} requested filer${cohort.failed === 1 ? '' : 's'} could not be loaded from SEC EDGAR`);

      const title = side === 'buying' ? `13F institutional buys · ${qLabel}` : `13F institutional sells · ${qLabel}`;
      const note = `Aggregated from SEC Form 13F filings as of ${cohort.latestPeriod} (${cohort.included.length} of ${cohort.requested} active managers included). New and exited positions require at least $1M reported value; increases and reductions require at least a 5% share change and $5M estimated dollar change. Form 13F reports quarter-end holdings up to 45 days after quarter end and does not show exact trade dates, prices, or short positions.${skippedNotes.length ? ` ${skippedNotes.join('. ')}.` : ''}`;

      return {
        title,
        source: 'SEC EDGAR Form 13F',
        url: 'https://www.sec.gov/edgar/searchedgar/companysearch',
        note,
        sections: [
          { title: side === 'buying' ? 'Consensus buys · 2+ filers' : 'Consensus sells · 2+ filers', rows: consensus },
          { title: side === 'buying' ? 'Largest single-filer buys' : 'Largest single-filer sells', rows: singleFiler },
          { title: `Included 13F filers · ${qLabel}`, rows: filerRows },
        ],
      };
    },
  },
  {
    name: 'congressional_ptrs', path: 'congress/ptrs', description: 'Recently filed U.S. House Periodic Transaction Reports. Tap a filing to extract its reported assets, transaction types, dates and amount ranges on device, with a link to the official PDF.',
    params: { days: { type: 'number', description: 'Filing lookback window in days, default 90' }, member: { type: 'string', description: 'Optional member name or surname filter' }, limit: { type: 'number', description: 'Maximum reports, default 50' } },
    async run(args) {
      const days = number(args.days, 'days', 1, 3650, 90);
      const member = text(args.member, 'member', 80).toLowerCase();
      const limit = number(args.limit, 'limit', 1, 100, 50);
      const reports = await housePTRIndex(new Date().getUTCFullYear());
      const cutoff = Date.now() - days * day;
      const rows: Row[] = reports.filter(report => report.filedAt >= cutoff && (!member || report.name.toLowerCase().includes(member)))
        .sort((a, b) => b.filedAt - a.filedAt || a.name.localeCompare(b.name)).slice(0, limit).map(report => {
          const year = new Date(report.filedAt).getUTCFullYear();
          return {
            label: report.name,
            value: 'View reported trades',
            detail: `${report.district} · Filed ${report.filed} · Tap to extract transactions`,
            date: report.filed,
            url: `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/${year}/${report.id}.pdf`,
            ptr_id: report.id,
            ptr_year: year,
          };
        });
      return { title: member ? `House disclosures · ${member}` : 'Recent House transaction disclosures', source: 'U.S. House Clerk · Financial Disclosure Reports', url: 'https://disclosures-clerk.house.gov/FinancialDisclosure',
        note: 'Tap a filing to read its reported assets, transaction dates, purchase or sale type, and amount range. House reports may cover a member, spouse, or dependent child; the filing date can lag the trade date. The original Clerk PDF remains available from each detail page.',
        sections: [{ title: `${days}-day filing window · ${rows.length} reports`, rows }] };
    },
  },
  {
    name: 'insider_trades', path: 'sec/insiders', description: 'Recent Form 4 insider transactions for a US-listed company: who traded, their role, buy or sell, shares and value, parsed from SEC filings.',
    params: { symbol: { type: 'string', description: 'US ticker', required: true }, limit: { type: 'number', description: 'Filings to read, default 10, maximum 20' } },
    async run(args) {
      const company = await cik(args.symbol);
      const limit = number(args.limit, 'limit', 1, 20, 10);
      const recent = (await submissions(company.cik)).filings.recent;
      const filings = recent.form.flatMap((f, i) => f === '4' ? [i] : []).slice(0, limit);
      const parsed = await Promise.all(filings.map(async i => {
        const url = `https://www.sec.gov/Archives/edgar/data/${Number(company.cik)}/${recent.accessionNumber[i].replaceAll('-', '')}/${recent.primaryDocument[i].split('/').pop()}`;
        const xml = await cached(`sec/form4/v1/${recent.accessionNumber[i]}`, 604800, () => getText(url, { headers: { 'User-Agent': sec } })).catch(() => '');
        return { xml, date: recent.filingDate[i], url: filingURL(company.cik, recent.accessionNumber[i], recent.primaryDocument[i]) };
      }));
      const rows = parsed.flatMap(({ xml, date, url }) => xml ? form4(xml).map(t => ({ ...t, date, url })) : []);
      return { title: `${company.name} insider transactions`, source: 'SEC EDGAR Form 4', url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${company.cik}&type=4`,
        note: 'Codes: P open-market buy, S open-market sale, A grant, M option exercise, F tax withholding, G gift. Values use prices stated in the filing.', sections: [{ title: 'Transactions', rows }] };
    },
  },
  {
    name: 'holders', path: 'sec/holders', description: 'Institutional and insider ownership for a stock: percent held by insiders and institutions and the largest institutional and fund holders as reported in 13F and N-PORT filings.',
    params: { symbol: { type: 'string', description: 'Ticker', required: true } },
    async run(args) {
      const symbol = text(args.symbol, 'symbol', 20, true).toUpperCase();
      if (!/^[A-Z0-9.\-^=]{1,20}$/.test(symbol)) throw new DataError(400, 'Invalid symbol');
      type Holder = { organization?: string; pctHeld?: { raw?: number }; position?: { raw?: number }; value?: { raw?: number }; reportDate?: { fmt?: string }; pctChange?: { raw?: number } };
      const data = await cached(`yahoo/holders/v1/${symbol}`, 21600, () => yahooAuthed<{ quoteSummary?: { result?: Record<string, { ownershipList?: Holder[] } & Record<string, { raw?: number }>>[] } }>(
        `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=majorHoldersBreakdown,institutionOwnership,fundOwnership`));
      const result = data.quoteSummary?.result?.[0];
      if (!result) throw new DataError(404, `No ownership data for ${symbol}`);
      const breakdown = result.majorHoldersBreakdown as unknown as Record<string, { raw?: number }> | undefined;
      const pct = (value?: number) => value === undefined ? 'n/a' : `${fmt(value * 100, 1)}%`;
      const holders = (list?: Holder[]) => (list ?? []).slice(0, 10).map(h => ({ label: h.organization ?? 'Unknown', value: pct(h.pctHeld?.raw), detail: `${(h.position?.raw ?? 0).toLocaleString('en-US')} shares · ${money(h.value?.raw ?? 0)}`, date: h.reportDate?.fmt,
        change_label: h.pctChange?.raw !== undefined ? `${signed(h.pctChange.raw * 100, 1, '%')} position change` : undefined }));
      return { title: `${symbol} ownership`, source: 'Yahoo Finance (13F and N-PORT filings)', url: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/holders/`,
        sections: [
          { title: 'Breakdown', rows: [{ label: 'Insiders', value: pct(breakdown?.insidersPercentHeld?.raw) }, { label: 'Institutions', value: pct(breakdown?.institutionsPercentHeld?.raw) }, { label: 'Institutions holding', value: String(breakdown?.institutionsCount?.raw ?? 'n/a') }] },
          { title: 'Top institutions', rows: holders(result.institutionOwnership?.ownershipList) },
          { title: 'Top funds', rows: holders(result.fundOwnership?.ownershipList) },
        ] };
    },
  },
  {
    name: 'contracts', path: 'contracts', description: 'Federal contract awards to a company from USAspending.gov: total obligated over a period and the largest recent contract actions with agency and description. Defense data can lag 90 days.',
    params: { company: { type: 'string', description: 'Recipient name, for example Lockheed Martin or Palantir', required: true }, days: { type: 'number', description: 'Look-back window in days, default 365' } },
    async run(args) {
      const company = text(args.company, 'company', 100, true);
      const days = number(args.days, 'days', 7, 3650, 365);
      const filters = { recipient_search_text: [company], award_type_codes: ['A', 'B', 'C', 'D'], time_period: [{ start_date: ymd(Date.now() - days * day), end_date: ymd() }] };
      const post = <T>(path: string, body: unknown) => cached(`usaspending/v1/${path}/${encodeURIComponent(company.toLowerCase())}/${days}`, 21600, () => getJSON<T>(`https://api.usaspending.gov/api/v2/${path}/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeout: 15000 }));
      let totals: { results?: { name: string; amount: number }[] }, actions: { results?: Record<string, string | number>[] };
      try {
        [totals, actions] = await Promise.all([
          post<{ results?: { name: string; amount: number }[] }>('search/spending_by_category/recipient', { filters, limit: 8, page: 1 }),
          post<{ results?: Record<string, string | number>[] }>('search/spending_by_transaction', { filters, fields: ['Award ID', 'Recipient Name', 'Transaction Amount', 'Action Date', 'Transaction Description', 'Awarding Agency', 'Awarding Sub Agency', 'generated_internal_id'], limit: 15, sort: 'Transaction Amount', order: 'desc' }),
        ]);
      } catch {
        // USAspending's TLS endpoint rejects Cloudflare's edge (HTTP 525); FPDS, the system it is built from, answers the same question.
        const date = (ms: number) => ymd(ms).replaceAll('-', '/');
        const feed = await cached(`fpds/v1/${encodeURIComponent(company.toLowerCase())}/${days}`, 21600, () => getText(`https://www.fpds.gov/ezsearch/FEEDS/ATOM?FEEDNAME=PUBLIC&q=${encodeURIComponent(`${company} SIGNED_DATE:[${date(Date.now() - days * day)},${date(Date.now())}]`)}&sortBy=OBLIGATED_AMOUNT&desc=Y`, { timeout: 25000 }));
        return { title: `Federal contracts: ${company}`, source: 'FPDS (Federal Procurement Data System)', url: `https://www.fpds.gov/ezsearch/search.do?q=${encodeURIComponent(company)}&s=FPDS&indexName=awardfull`,
          note: `Largest contract actions signed in the last ${days} days, matched by text search. Defense data can lag 90 days.`, sections: [{ title: 'Largest contract actions', rows: fpdsRows(feed) }] };
      }
      const totalRows = (totals.results ?? []).map(r => ({ label: r.name, value: money(r.amount) }));
      const actionRows = (actions.results ?? []).map(r => ({ label: String(r['Transaction Description'] || r['Award ID']).slice(0, 160), value: money(Number(r['Transaction Amount'])), date: String(r['Action Date']),
        detail: [r['Recipient Name'], r['Awarding Sub Agency'] || r['Awarding Agency']].filter(Boolean).join(' · '), url: `https://www.usaspending.gov/award/${r.generated_internal_id}` }));
      return { title: `Federal contracts: ${company}`, source: 'USAspending.gov', url: `https://www.usaspending.gov/search`, note: `Contract obligations over the last ${days} days. Recipient matching is by name and may include subsidiaries or similarly named firms.`,
        sections: [{ title: 'Obligated by recipient', rows: totalRows }, { title: 'Largest contract actions', rows: actionRows }] };
    },
  },
  {
    name: 'chokepoints', path: 'chokepoints', description: 'Daily ship transits through maritime chokepoints (Strait of Hormuz, Suez Canal, Panama Canal, Bab el-Mandeb, Malacca, Bosporus and others) from IMF PortWatch, with the last 7 days compared to the prior 30.',
    params: { name: { type: 'string', description: 'Optional chokepoint name filter, for example hormuz or suez' } },
    async run(args) {
      const filter = text(args.name, 'name', 40).toLowerCase();
      const rows = chokepointRows(await portWatch()).filter(r => !filter || r.label.toLowerCase().includes(filter));
      const chart = filter && rows.length === 1 ? { label: `${rows[0].label} daily transits`, points: (rows[0].points ?? []).map((value, i, all) => ({ x: ymd(Date.now() - (all.length - i) * day), value })) } : undefined;
      return { title: 'Maritime chokepoint transits', source: 'IMF PortWatch (AIS satellite data)', url: 'https://portwatch.imf.org/pages/chokepoints', note: 'Average daily vessel transits, last 7 days vs the 30 days before. Recent days may be revised.', sections: [{ title: 'Chokepoints', rows }], chart };
    },
  },
  {
    name: 'ships', path: 'ships', description: 'Live ship positions near a maritime chokepoint from AIS (AISStream), refreshed every few minutes: vessels by type, how many are moving versus stopped, and a map of positions.',
    params: { area: { type: 'string', description: 'Chokepoint', enum: Object.keys(shipAreas), required: true } },
    async run(args, env) {
      const area = pick(args.area, 'area', Object.keys(shipAreas), 'hormuz');
      const zone = shipAreas[area];
      const { results } = await env.DB.prepare('SELECT * FROM ship_positions WHERE area = ? AND at >= ? ORDER BY speed DESC LIMIT 600').bind(area, iso(Date.now() - 6 * 3600000)).all<{ mmsi: string; name: string; kind: string; lat: number; lon: number; speed: number; course: number; at: string }>();
      if (!results.length) {
        const transits = chokepointRows(await portWatch().catch(() => [])).find(r => r.label === zone.portwatch);
        const chart = transits?.points?.length ? { label: `${zone.portwatch} daily transits`, unit: 'ships/day', points: transits.points.map((value, i, all) => ({ x: ymd(Date.now() - (all.length - i) * day), value })) } : undefined;
        return { title: `Ships near ${zone.name}`, source: 'IMF PortWatch (AIS satellite data)', url: 'https://portwatch.imf.org/pages/chokepoints',
          note: 'Live vessel positions are off: no AIS positions arrived in the last six hours. Daily transit counts from IMF PortWatch are shown instead.',
          sections: transits ? [{ title: 'Daily transits', rows: [transits] }] : [],
          chart, map: { center: zone.center, span: zone.span, pins: [] } };
      }
      const kinds = new Map<string, { total: number; moving: number }>();
      for (const ship of results) {
        const entry = kinds.get(ship.kind) ?? { total: 0, moving: 0 };
        entry.total++; if (ship.speed >= 1) entry.moving++;
        kinds.set(ship.kind, entry);
      }
      const latest = results.map(r => r.at).sort().at(-1)!;
      return { title: `Ships near ${zone.name}`, source: 'AISStream (terrestrial AIS, coverage varies)', url: 'https://aisstream.io', as_of: latest,
        note: `${results.length} vessels reported in the last six hours; ${results.filter(r => r.speed >= 1).length} under way.`,
        sections: [
          { title: 'By type', rows: [...kinds].sort((a, b) => b[1].total - a[1].total).map(([kind, v]) => ({ label: kind, value: `${v.total}`, detail: `${v.moving} under way` })) },
          { title: 'Fastest under way', rows: results.filter(r => r.speed >= 1).slice(0, 12).map(r => ({ label: r.name || r.mmsi, value: `${fmt(r.speed, 1)} kn`, detail: `${r.kind} · heading ${Math.round(r.course)}°` })) },
        ],
        map: { center: zone.center, span: zone.span, pins: results.slice(0, 400).map(r => ({ lat: r.lat, lon: r.lon, label: r.name || r.mmsi, detail: `${r.kind} · ${fmt(r.speed, 1)} kn`, heading: r.course, kind: r.kind })) } };
    },
  },
  {
    name: 'world_economy', path: 'world', description: 'IMF World Economic Outlook figures and forecasts by country: real GDP growth, inflation, unemployment, government debt to GDP, current account.',
    params: { indicator: { type: 'string', description: 'gdp (default), inflation, unemployment, debt or current_account', enum: ['gdp', 'inflation', 'unemployment', 'debt', 'current_account'] },
      countries: { type: 'string', description: 'Comma-separated ISO3 codes; default major economies' } },
    async run(args) {
      const indicators: Record<string, [string, string]> = { gdp: ['NGDP_RPCH', 'Real GDP growth, %'], inflation: ['PCPIPCH', 'Inflation, average consumer prices, %'], unemployment: ['LUR', 'Unemployment rate, %'], debt: ['GGXWDG_NGDP', 'General government gross debt, % of GDP'], current_account: ['BCA_NGDPD', 'Current account balance, % of GDP'] };
      const key = pick(args.indicator, 'indicator', Object.keys(indicators), 'gdp');
      const countries = (text(args.countries, 'countries', 200) || 'USA,CHN,JPN,DEU,GBR,FRA,ITA,CAN,IND,BRA,KOR,MEX').toUpperCase().split(',').map(c => c.trim()).filter(Boolean);
      if (countries.length > 30 || countries.some(c => !/^[A-Z]{3}$/.test(c))) throw new DataError(400, 'Invalid countries');
      const [code, label] = indicators[key];
      const data = await cached(`imf/v1/${code}`, 86400, () => getJSON<{ values?: Record<string, Record<string, Record<string, number>>> }>(`https://www.imf.org/external/datamapper/api/v1/${code}`, { timeout: 15000 }));
      const names = await cached('imf/countries/v1', 604800, () => getJSON<{ countries?: Record<string, { label?: string }> }>('https://www.imf.org/external/datamapper/api/v1/countries')).catch(() => ({ countries: {} as Record<string, { label?: string }> }));
      const year = new Date().getUTCFullYear();
      const rows = countries.map(c => {
        const values = data.values?.[code]?.[c] ?? {};
        const now = values[year], next = values[year + 1], last = values[year - 1];
        return { label: names.countries?.[c]?.label ?? c, value: now === undefined ? 'n/a' : `${fmt(now, 1)}`, detail: `${year - 1}: ${last === undefined ? 'n/a' : fmt(last, 1)} · ${year + 1}: ${next === undefined ? 'n/a' : fmt(next, 1)}` };
      });
      return { title: `${label} (${year})`, source: 'IMF World Economic Outlook DataMapper', url: `https://www.imf.org/external/datamapper/${code}`, note: 'Current and next year are IMF estimates or forecasts.', sections: [{ title: 'Countries', rows }] };
    },
  },
];

export function fpdsRows(xml: string): Row[] {
  const decode = (value: string) => value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").trim();
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].flatMap(([, entry]) => {
    const tag = (name: string) => new RegExp(`<ns1:${name}[^>]*>([^<]*)<`).exec(entry)?.[1] ?? '';
    const attr = (name: string) => new RegExp(`<ns1:${name} name="([^"]*)"`).exec(entry)?.[1] ?? '';
    const amount = Number(tag('obligatedAmount'));
    if (!Number.isFinite(amount)) return [];
    const piid = tag('PIID');
    return [{ label: decode(tag('descriptionOfContractRequirement') || piid).slice(0, 160), value: money(amount), date: tag('signedDate').slice(0, 10),
      detail: [decode(tag('vendorName') || attr('vendorName')), attr('contractingOfficeAgencyID')].filter(Boolean).join(' · ').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()),
      url: `https://www.fpds.gov/ezsearch/search.do?s=FPDS&indexName=awardfull&q=${encodeURIComponent(piid)}` }];
  });
}

function companyKey(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w && !['inc', 'corp', 'corporation', 'co', 'ltd', 'plc', 'sa', 'ag', 'nv', 'se', 'the', 'company', 'limited', 'holdings', 'group', 'adr', 'motor'].includes(w)).slice(0, 2).join(' ');
}

export function ftsQuery(q: string): string {
  return q.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/).filter(w => w.length > 1 && !['and', 'or', 'not', 'near'].includes(w)).slice(0, 8).map(w => `"${w.replace(/"/g, '')}"*`).join(' ');
}

export function blsEvents(ics: string): Row[] {
  return [...ics.matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/g)].flatMap(([, block]) => {
    const start = /DTSTART[^:]*:(\d{8})T(\d{4})/.exec(block);
    const summary = /SUMMARY:(.+)/.exec(block)?.[1]?.trim();
    if (!start || !summary) return [];
    const date = `${start[1].slice(0, 4)}-${start[1].slice(4, 6)}-${start[1].slice(6, 8)}`;
    const hour = Number(start[2].slice(0, 2)), minute = start[2].slice(2);
    return [{ label: summary, value: `${hour > 12 ? hour - 12 : hour}:${minute} ${hour >= 12 ? 'PM' : 'AM'} ET`, date, detail: 'BLS', url: 'https://www.bls.gov/schedule/news_release/' }];
  });
}

export function chokepointRows(records: Record<string, string | number>[]): Row[] {
  const byName = new Map<string, { date: string; total: number; tanker: number }[]>();
  for (const r of records) {
    const date = typeof r.date === 'number' ? ymd(r.date) : String(r.date).slice(0, 10);
    byName.set(String(r.portname), [...(byName.get(String(r.portname)) ?? []), { date, total: Number(r.n_total), tanker: Number(r.n_tanker) }]);
  }
  const average = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  return [...byName].map(([name, list]) => {
    const days = list.sort((a, b) => a.date.localeCompare(b.date));
    const week = days.slice(-7), prior = days.slice(-37, -7);
    const recent = average(week.map(d => d.total)), base = average(prior.map(d => d.total));
    return { label: name, value: `${fmt(recent, 1)} ships/day`, date: days.at(-1)?.date, change: base ? round((recent / base - 1) * 100, 1) : undefined,
      detail: `tankers ${fmt(average(week.map(d => d.tanker)), 1)}/day · 30-day avg ${fmt(base, 1)}`, points: days.map(d => d.total) };
  }).sort((a, b) => parseFloat(b.value) - parseFloat(a.value));
}

export function form4(xml: string): Row[] {
  const field = (source: string, tag: string) => new RegExp(`<${tag}>\\s*(?:<value>)?\\s*([^<]*)`).exec(source)?.[1]?.trim() ?? '';
  const owner = field(xml, 'rptOwnerName');
  const role = field(xml, 'officerTitle') || (field(xml, 'isDirector') === '1' ? 'Director' : field(xml, 'isTenPercentOwner') === '1' ? '10% owner' : 'Insider');
  const labels: Record<string, string> = { P: 'Buy', S: 'Sale', A: 'Grant', M: 'Option exercise', F: 'Tax withholding', G: 'Gift', D: 'Disposition', C: 'Conversion' };
  return (xml.match(/<nonDerivativeTransaction>[\s\S]*?<\/nonDerivativeTransaction>/g) ?? []).flatMap(block => {
    const code = field(block, 'transactionCode'), shares = Number(field(block, 'transactionShares')), price = Number(field(block, 'transactionPricePerShare'));
    if (!code || !Number.isFinite(shares) || !shares) return [];
    return [{ label: `${owner} (${role})`, value: `${labels[code] ?? code} ${shares.toLocaleString('en-US')} sh`, detail: price ? `at $${fmt(price)} · ${money(shares * price)}` : 'no price stated' }];
  });
}

async function cik(value: string | undefined) {
  const symbol = text(value, 'symbol', 12, true).toUpperCase().replace('.', '-');
  const map = await cached('sec/tickers/v1', 86400, async () => {
    const data = await getJSON<Record<string, { cik_str: number; ticker: string; title: string }>>('https://www.sec.gov/files/company_tickers.json', { headers: { 'User-Agent': sec }, timeout: 15000 });
    return Object.fromEntries(Object.values(data).map(e => [e.ticker, [String(e.cik_str).padStart(10, '0'), e.title]]));
  }) as Record<string, [string, string]>;
  const hit = map[symbol];
  if (!hit) throw new DataError(404, `${symbol} is not an SEC registrant`);
  return { cik: hit[0], name: hit[1] };
}
interface FilingSet { form: string[]; filingDate: string[]; reportDate?: string[]; accessionNumber: string[]; primaryDocument: string[]; primaryDocDescription?: string[]; items?: string[] }
export interface Submissions { name?: string; filings: { recent: FilingSet; files?: { name: string; filingFrom?: string; filingTo?: string }[] } }
const submissions = (id: string) => cached(`sec/submissions/v1/${id}`, 1800, () => getJSON<Submissions>(`https://data.sec.gov/submissions/CIK${id}.json`, { headers: { 'User-Agent': sec }, timeout: 15000 }));
interface FilingRef { form: '13F-HR' | '13F-HR/A'; date: string; period: string; accession: string; document: string }
interface HistoricalFiling { date: string; period: string; accession: string; document: string; amendments: FilingRef[] }
async function historical13FFilings(profile: Submissions): Promise<HistoricalFiling[]> {
  const filings: FilingRef[] = [];
  const append = (set: FilingSet) => {
    for (let i = 0; i < set.form.length; i++) {
      const form = set.form[i];
      if ((form !== '13F-HR' && form !== '13F-HR/A') || !set.accessionNumber[i] || !set.primaryDocument[i]) continue;
      filings.push({ form, date: set.filingDate[i], period: set.reportDate?.[i] || 'unknown quarter end', accession: set.accessionNumber[i], document: set.primaryDocument[i] });
    }
  };
  append(profile.filings.recent);
  const distinctPeriods = () => new Set(filings.filter(filing => filing.period !== 'unknown quarter end').map(filing => filing.period)).size;
  for (const file of [...(profile.filings.files ?? [])].reverse()) {
    if (distinctPeriods() >= 40) break;
    try {
      const older = await cached(`sec/submissions-archive/v1/${file.name}`, 86400, () => getJSON<FilingSet>(`https://data.sec.gov/submissions/${file.name}`, { headers: { 'User-Agent': sec }, timeout: 15000 }));
      append(older);
    } catch { }
  }
  const grouped = new Map<string, FilingRef[]>();
  for (const filing of filings) {
    if (filing.period === 'unknown quarter end') continue;
    const list = grouped.get(filing.period) ?? [];
    if (!list.some(item => item.accession === filing.accession)) list.push(filing);
    grouped.set(filing.period, list);
  }
  const result: HistoricalFiling[] = [];
  for (const [period, list] of grouped) {
    // Chronological order: original 13F-HR before 13F-HR/A filed on the same date.
    list.sort((a, b) => a.date.localeCompare(b.date) || (a.form === b.form ? 0 : a.form === '13F-HR' ? -1 : 1) || a.accession.localeCompare(b.accession));
    const originals = list.filter(item => item.form === '13F-HR');
    const base = originals.at(-1) ?? list[0];
    const baseIndex = list.indexOf(base);
    const amendments = list.slice(baseIndex + 1).filter(item => item.form === '13F-HR/A');
    const latest = amendments.at(-1) ?? base;
    result.push({ date: latest.date, period, accession: base.accession, document: base.document, amendments });
  }
  return result.sort((a, b) => b.period.localeCompare(a.period)).slice(0, 40);
}
const filingURL = (id: string, accession: string, document: string) => `https://www.sec.gov/Archives/edgar/data/${Number(id)}/${accession.replaceAll('-', '')}/${document.includes('/') ? `${accession}-index.htm` : document}`;

interface InstitutionFiler { name: string; cik: string; filed: string; period: string }
async function search13FManagers(query: string, limit: number): Promise<InstitutionFiler[]> {
  const normalizeName = (value: string) => value.toLowerCase()
    .replace(/\b(?:incorporated|corporation|corp|inc|company|co|limited|ltd|llc|llp|lp|plc)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  const normalizedQuery = normalizeName(query);
  const tokens = normalizedQuery.split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const from = ymd(Date.now() - 548 * day);
  const to = ymd();
  const url = `https://efts.sec.gov/LATEST/search-index?entityName=${encodeURIComponent(normalizedQuery)}&forms=13F-HR&dateRange=custom&startdt=${from}&enddt=${to}`;
  const search = await cached(`sec/13f/search/v3/${encodeURIComponent(normalizedQuery)}`, 1800, () => getJSON<{
    hits?: { hits?: { _source?: { ciks?: string[]; display_names?: string[]; form?: string; file_date?: string; period_ending?: string } }[] }
  }>(url, { headers: { Accept: 'application/json', 'User-Agent': sec }, timeout: 15000 }));
  // Large managers file thousands of other forms, so their latest 13F can fall outside the submissions "recent" window; the search hit itself carries the filing and quarter dates.
  const latest = new Map<string, InstitutionFiler>();
  for (const hit of search.hits?.hits ?? []) {
    const filing = hit._source;
    if (filing?.form !== '13F-HR' || !filing.file_date) continue;
    (filing.ciks ?? []).forEach((rawCIK, index) => {
      const name = filing.display_names?.[index]?.replace(/\s+\(CIK \d+\).*$/i, '').replace(/\s+\([A-Z0-9.\-, ]{1,24}\)\s*$/, '').replace(/\s+/g, ' ').trim();
      if (!name || !tokens.every(token => normalizeName(name).split(' ').includes(token))) return;
      const cik = rawCIK.padStart(10, '0');
      const previous = latest.get(cik);
      if (previous && previous.filed >= filing.file_date!) return;
      latest.set(cik, { name, cik, filed: filing.file_date!, period: filing.period_ending || previous?.period || 'unknown quarter end' });
    });
  }
  const exact = (name: string) => normalizeName(name) === normalizedQuery ? 0 : 1;
  return [...latest.values()].sort((a, b) => exact(a.name) - exact(b.name) || b.filed.localeCompare(a.filed) || a.name.localeCompare(b.name)).slice(0, limit);
}

const issuerKey = (name: string) => name.toLowerCase().replace(/\b(?:incorporated|corporation|corp|inc|company|co|limited|ltd|plc|class|common|shares|stock)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
async function currentPrices(symbols: string[]): Promise<Record<string, number>> {
  const unique = [...new Set(symbols)].slice(0, 120);
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += 20) chunks.push(unique.slice(i, i + 20));
  const prices: Record<string, number> = {};
  await Promise.all(chunks.map(async chunk => {
    const data = await cached<Record<string, { fulldayPrice?: number; close?: (number | null)[] }>>(`sec/13f/spark/v1/${chunk.join(',')}`, 120, async () =>
      getJSON(`https://query1.finance.yahoo.com/v8/finance/spark?symbols=${encodeURIComponent(chunk.join(','))}&range=1d&interval=1d`, { headers: { 'User-Agent': agent }, timeout: 8000 })).catch(() => ({}));
    for (const [symbol, item] of Object.entries(data)) {
      const price = item?.fulldayPrice ?? item?.close?.filter((v): v is number => typeof v === 'number').at(-1);
      if (typeof price === 'number' && price > 0) prices[symbol] = price;
    }
  }));
  return prices;
}
// Exchanges where a listing has a US quote. A foreign CUSIP held in a 13F is reportable because it trades here.
const usExchanges = new Set(['NMS', 'NYQ', 'NGM', 'NCM', 'ASE', 'PCX', 'BTS', 'NAS', 'NYS', 'CXI']);
const legalSuffixes = new Set(['inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited', 'plc', 'sa', 'spa', 'nv', 'ag', 'se', 'llc', 'lp', 'the', 'new', 'cl', 'class', 'a', 'b', 'com', 'shs', 'ord']);
const nameWords = (name: string) => name.toLowerCase().replace(/\b([a-z])\.(?=[a-z]\.)/g, '$1').replace(/\./g, '').replace(/[^a-z0-9&]+/g, ' ').trim().split(' ').filter(word => word && !legalSuffixes.has(word));
/** OpenFIGI's US composite equity ticker for a CUSIP, as Yahoo spells it ("BRK/B" → "BRK-B"). */
export function figiTicker(result: { data?: { ticker?: string; exchCode?: string; marketSector?: string }[] } | undefined): string | null {
  const hit = result?.data?.find(item => item.exchCode === 'US' && item.marketSector === 'Equity' && item.ticker);
  return hit?.ticker ? hit.ticker.replace(/[/ ]/g, '-') : null;
}
/** A Yahoo search hit for an issuer only when it is a US-quoted stock or fund whose leading name words match. */
export function listingFor(issuer: string, quotes: { symbol?: string; shortname?: string; longname?: string; quoteType?: string; exchange?: string }[]): string | null {
  const wanted = nameWords(issuer).slice(0, 2);
  if (!wanted.length) return null;
  const hit = quotes.find(quote => quote.symbol && (quote.quoteType === 'EQUITY' || quote.quoteType === 'ETF') && usExchanges.has(quote.exchange ?? '')
    && [quote.longname, quote.shortname].some(name => { const words = name ? nameWords(name) : []; return wanted.every((word, i) => words[i] === word); }));
  return hit?.symbol ?? null;
}
async function cusipSymbols(holdings: ThirteenFRow[]): Promise<Record<string, string>> {
  const unique = [...new Map(holdings.map(holding => [holding.cusip, holding])).values()];
  const found: Record<string, string> = {};
  const key = (cusip: string) => `https://newswire-cache.internal/sec/13f/cusip-symbol/v1/${cusip}`;
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const misses: ThirteenFRow[] = [];
  await Promise.all(unique.map(async holding => {
    const hit = await cache?.match(key(holding.cusip)).catch(() => undefined);
    if (!hit) { misses.push(holding); return; }
    const { symbol } = await hit.json() as { symbol: string | null };
    if (symbol) found[holding.cusip] = symbol;
  }));
  const remember = async (cusip: string, symbol: string | null) => {
    if (symbol) found[cusip] = symbol;
    await cache?.put(key(cusip), new Response(JSON.stringify({ symbol }), { headers: { 'Cache-Control': `max-age=${symbol ? 30 * 86400 : 7 * 86400}`, 'Content-Type': 'application/json' } })).catch(() => undefined);
  };
  // OpenFIGI without a key allows 10 identifiers per request and 25 requests a minute; later loads fill in the rest from cache.
  const batches: ThirteenFRow[][] = [];
  for (let i = 0; i < misses.length && batches.length < 5; i += 10) batches.push(misses.slice(i, i + 10));
  const unmatched: ThirteenFRow[] = [];
  await Promise.all(batches.map(async batch => {
    try {
      const results = await getJSON<{ data?: { ticker?: string; exchCode?: string; marketSector?: string }[] }[]>('https://api.openfigi.com/v3/mapping', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': agent }, timeout: 6000,
        body: JSON.stringify(batch.map(holding => ({ idType: 'ID_CUSIP', idValue: holding.cusip }))),
      });
      await Promise.all(batch.map(async (holding, i) => { const symbol = figiTicker(results[i]); if (symbol) await remember(holding.cusip, symbol); else unmatched.push(holding); }));
    } catch { }
  }));
  await mapLimited(unmatched.slice(0, 12), async holding => {
    try {
      const data = await getJSON<{ quotes?: { symbol?: string; shortname?: string; longname?: string; quoteType?: string; exchange?: string }[] }>(
        `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(nameWords(holding.issuer).join(' ') || holding.issuer)}&quotesCount=8&newsCount=0&listsCount=0&enableFuzzyQuery=false`, { timeout: 5000 });
      await remember(holding.cusip, listingFor(holding.issuer, data.quotes ?? []));
    } catch { }
  }, 4);
  return found;
}
/**
 * Daily value index of a fixed basket (reported shares × each day's close), chain-linked so a holding only counts on days it
 * has prices for both the day and the one before; a listing that starts mid-year never shows up as a jump.
 */
export function basketIndex(holdings: { shares: number; closes: Map<string, number> }[]): Point[] {
  const days = [...new Set(holdings.flatMap(holding => [...holding.closes.keys()]))].sort();
  const points: Point[] = [];
  let level = 100;
  for (let i = 0; i < days.length; i++) {
    if (i > 0) {
      let before = 0, after = 0;
      for (const holding of holdings) {
        const a = holding.closes.get(days[i - 1]), b = holding.closes.get(days[i]);
        if (a !== undefined && b !== undefined) { before += holding.shares * a; after += holding.shares * b; }
      }
      if (before > 0) level *= after / before;
    }
    points.push({ x: days[i], value: Math.round(level * 1000) / 1000 });
  }
  return points;
}
/** Percent change of the index over standard ranges, each measured from the last close on or before its start. */
export function basketReturns(points: Point[], reportDate: string): { label: string; since: string; percent: number }[] {
  if (points.length < 2) return [];
  const last = points.at(-1)!;
  const atOrBefore = (day: string) => [...points].reverse().find(point => point.x <= day);
  const back = (days: number) => points.length > days ? points[points.length - 1 - days] : undefined;
  const ytd = atOrBefore(`${Number(last.x.slice(0, 4)) - 1}-12-31`);
  const ranges: [string, Point | undefined][] = [['1D', back(1)], ['1W', back(5)], ['1M', back(21)], ['3M', back(63)], ['YTD', ytd], ['1Y', points.length > 240 ? points[0] : undefined], ['Since report', atOrBefore(reportDate)]];
  return ranges.flatMap(([label, start]) => start && start.x < last.x ? [{ label, since: start.x, percent: Math.round((last.value / start.value - 1) * 1000) / 10 }] : []);
}
async function dailyCloses(symbols: string[]): Promise<Record<string, Map<string, number>>> {
  const chunks: string[][] = [];
  for (let i = 0; i < symbols.length; i += 20) chunks.push(symbols.slice(i, i + 20));
  const result: Record<string, Map<string, number>> = {};
  await Promise.all(chunks.map(async chunk => {
    const data = await cached<Record<string, { timestamp?: number[]; close?: (number | null)[] }>>(`sec/13f/spark-1y/v1/${chunk.join(',')}`, 900, async () =>
      getJSON(`https://query1.finance.yahoo.com/v8/finance/spark?symbols=${encodeURIComponent(chunk.join(','))}&range=1y&interval=1d`, { headers: { 'User-Agent': agent }, timeout: 8000 })).catch(() => ({}));
    for (const [symbol, item] of Object.entries(data)) {
      const closes = new Map<string, number>();
      (item?.timestamp ?? []).forEach((stamp, i) => { const close = item.close?.[i]; if (typeof close === 'number' && close > 0) closes.set(new Date(stamp * 1000).toISOString().slice(0, 10), close); });
      if (closes.size > 1) result[symbol] = closes;
    }
  }));
  return result;
}

export function buildIssuerSymbolMap(items: { cik_str: number; ticker: string; title: string }[]): Record<string, string> {
  const map: Record<string, string> = {};
  const collisions = new Set<string>();
  // Any issuer with multiple tickers (e.g. BRK-A/BRK-B, GOOGL/GOOG, common + preferreds) or a shared name is omitted
  // so those holdings resolve by CUSIP instead of mapping every security to the primary ticker.
  for (const item of items) {
    const key = issuerKey(item.title);
    if (!key) continue;
    const ticker = item.ticker.replaceAll('.', '-');
    if (map[key] === undefined) map[key] = ticker;
    else if (map[key] !== ticker) collisions.add(key);
  }
  for (const key of collisions) delete map[key];
  return map;
}
const secIssuerSymbols = () => cached('sec/issuer-tickers/v3', 86400, async () => {
  const data = await getJSON<Record<string, { cik_str: number; ticker: string; title: string }>>('https://www.sec.gov/files/company_tickers.json', { headers: { 'User-Agent': sec }, timeout: 15000 });
  return buildIssuerSymbolMap(Object.values(data));
}) as Promise<Record<string, string>>;

async function yahooFirstTradeDate(symbol: string): Promise<string | null> {
  return cached(`yahoo/first-trade-date/v1/${encodeURIComponent(symbol)}`, 86400, async () => {
    const data = await getJSON<{ chart?: { result?: { meta?: { firstTradeDate?: number } }[] } }>(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=max&interval=1d`, { timeout: 8000 },
    );
    const seconds = data.chart?.result?.[0]?.meta?.firstTradeDate;
    if (!seconds || !Number.isFinite(seconds) || seconds > Date.now() / 1000 + 86400) return null;
    return new Date(seconds * 1000).toISOString().slice(0, 10);
  }).catch(() => null);
}

interface HousePTR { name: string; district: string; filed: string; filedAt: number; id: string }
function houseDate(value: string): number {
  const [month, dayOfMonth, year] = value.split('/').map(Number);
  if (![month, dayOfMonth, year].every(Number.isFinite) || month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > 31 || year < 2000 || year > 2100) return NaN;
  return Date.UTC(year, month - 1, dayOfMonth, 12);
}
async function housePTRIndex(year: number): Promise<HousePTR[]> {
  return cached(`house/ptrs/index/v1/${year}`, 1800, async () => {
    const response = await get(`https://disclosures-clerk.house.gov/public_disc/financial-pdfs/${year}FD.ZIP`, { headers: { Accept: 'application/zip', 'User-Agent': agent }, timeout: 30000 });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    let xml = '';
    while (offset + 30 < bytes.length) {
      if (view.getUint32(offset, true) !== 0x04034b50) { offset += 1; continue; }
      const method = view.getUint16(offset + 8, true);
      const compressedSize = view.getUint32(offset + 18, true);
      const nameLength = view.getUint16(offset + 26, true);
      const extraLength = view.getUint16(offset + 28, true);
      const nameStart = offset + 30;
      const dataStart = nameStart + nameLength + extraLength;
      const name = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLength));
      if (name.toLowerCase().endsWith('.xml') && compressedSize > 0) {
        if (method === 0) xml = new TextDecoder().decode(bytes.subarray(dataStart, dataStart + compressedSize));
        else if (method === 8) {
          const chunk = new ArrayBuffer(compressedSize);
          new Uint8Array(chunk).set(bytes.subarray(dataStart, dataStart + compressedSize));
          const stream = new Blob([chunk]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
          xml = await new Response(stream).text();
        }
        break;
      }
      offset = dataStart + Math.max(compressedSize, 1);
    }
    if (!xml) throw new DataError(502, 'House Clerk archive has no readable XML index');
    const field = (block: string, tag: string) => new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block)?.[1]
      ?.replace(/<[^>]*>/g, '').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').trim() ?? '';
    return [...xml.matchAll(/<Member\b[^>]*>([\s\S]*?)<\/Member>/gi)].flatMap(([, block]) => {
      if (field(block, 'FilingType') !== 'P') return [];
      const filedAt = houseDate(field(block, 'FilingDate'));
      const id = field(block, 'DocID');
      const name = [field(block, 'First'), field(block, 'Last')].filter(Boolean).join(' ');
      if (!Number.isFinite(filedAt) || !id || !name) return [];
      return [{ name, district: field(block, 'StateDst'), filed: new Date(filedAt).toISOString().slice(0, 10), filedAt, id }];
    });
  });
}

interface ThirteenFiling { form: string[]; filingDate: string[]; accessionNumber: string[]; primaryDocument: string[]; }
export interface ThirteenFRow { issuer: string; cusip: string; value: number; shares: number; unit: 'SH' | 'PRN'; }
export interface ThirteenFTable { rows: Map<string, ThirteenFRow>; options: number; }
function xmlField(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  return (match?.[1] ?? '').replace(/<[^>]*>/g, '').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').trim();
}
function xmlText(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16))).trim();
}
export function parse13F(xml: string, filingYear: number): ThirteenFTable {
  const valueMultiplier = filingYear >= 2023 ? 1 : 1000;
  const rows = new Map<string, ThirteenFRow>();
  let options = 0;
  const tag = (name: string) => `(?:[\\w.-]+:)?${name}`;
  const entryPattern = new RegExp(`<${tag('infoTable')}\\b[^>]*>([\\s\\S]*?)<\\/${tag('infoTable')}\\s*>`, 'gi');
  const field = (block: string, name: string) => {
    const m = new RegExp(`<${tag(name)}\\b[^>]*>([^<]*)<\\/${tag(name)}\\s*>`, 'i').exec(block);
    return m ? xmlText(m[1]) : '';
  };
  const optionPattern = new RegExp(`<${tag('putCall')}\\b[^>]*>\\s*(?:put|call)\\s*<`, 'i');
  for (const match of xml.matchAll(entryPattern)) {
    const block = match[1];
    const issuer = field(block, 'nameOfIssuer');
    const cusip = field(block, 'cusip').toUpperCase().replace(/\s+/g, '');
    const rawValue = field(block, 'value').replaceAll(',', '').trim();
    const rawShares = field(block, 'sshPrnamt').replaceAll(',', '').trim();
    const value = rawValue ? Number(rawValue) * valueMultiplier : NaN;
    const shares = rawShares ? Number(rawShares) : NaN;
    if (!issuer || !cusip || !Number.isFinite(value) || !Number.isFinite(shares) || shares <= 0) continue;
    if (optionPattern.test(block)) { options += value; continue; }
    const unit: 'SH' | 'PRN' = /^prn$/i.test(field(block, 'sshPrnamtType')) ? 'PRN' : 'SH';
    const holding = rows.get(cusip);
    if (holding) {
      holding.value += value;
      if (holding.unit === unit) holding.shares += shares;
    } else {
      rows.set(cusip, { issuer, cusip, value, shares, unit });
    }
  }
  return { rows, options };
}
export function merge13FTables(base: ThirteenFTable, addition: ThirteenFTable): ThirteenFTable {
  const rows = new Map<string, ThirteenFRow>();
  for (const [cusip, row] of base.rows) rows.set(cusip, { ...row });
  for (const [cusip, row] of addition.rows) {
    const existing = rows.get(cusip);
    if (existing) {
      existing.value += row.value;
      if (existing.unit === row.unit) existing.shares += row.shares;
    } else {
      rows.set(cusip, { ...row });
    }
  }
  return { rows, options: base.options + addition.options };
}
export function parse13FAmendmentType(primaryXml: string): 'RESTATEMENT' | 'NEW HOLDINGS' | null {
  const match = /<(?:[\w.-]+:)?amendmentType\b[^>]*>([^<]*)<\/(?:[\w.-]+:)?amendmentType\s*>/i.exec(primaryXml);
  const raw = match ? xmlText(match[1]).toUpperCase().replace(/\s+/g, ' ') : '';
  if (raw === 'RESTATEMENT') return 'RESTATEMENT';
  if (raw === 'NEW HOLDINGS') return 'NEW HOLDINGS';
  return null;
}
async function filing13FTable(cik: string, accession: string): Promise<{ rows: Map<string, ThirteenFRow>; options: number; url: string }> {
  const compact = accession.replaceAll('-', '');
  const base = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${compact}`;
  const index = await cached(`sec/13f/index/v1/${compact}`, 86400, () => getJSON<{ directory?: { item?: { name: string; type?: string; description?: string }[] } }>(`${base}/index.json`, { headers: { 'User-Agent': sec } }));
  const table = index.directory?.item?.find(item => /information table/i.test(`${item.type ?? ''} ${item.description ?? ''}`) && item.name.toLowerCase().endsWith('.xml'))
    ?? index.directory?.item?.find(item => /infotable|13f/i.test(item.name) && item.name.toLowerCase().endsWith('.xml') && !/primary_doc/i.test(item.name))
    ?? index.directory?.item?.find(item => item.name.toLowerCase().endsWith('.xml') && !/primary_doc/i.test(item.name));
  if (!table) throw new DataError(502, 'SEC filing has no readable 13F information table');
  const xml = await cached(`sec/13f/table/v1/${compact}`, 86400, () => getText(`${base}/${table.name}`, { headers: { 'User-Agent': sec }, timeout: 15000 }));
  const filingYear = 2000 + Number(/-(\d{2})-/.exec(accession)?.[1] ?? 0);
  const { rows, options } = parse13F(xml, filingYear);
  if (!rows.size && options <= 0) throw new DataError(502, 'SEC information table contained no parseable positions');
  return { rows, options, url: `${base}/${table.name}` };
}
async function filing13FAmendmentType(cik: string, ref: FilingRef): Promise<'RESTATEMENT' | 'NEW HOLDINGS' | null> {
  const compact = ref.accession.replaceAll('-', '');
  const doc = ref.document.split('/').pop() || 'primary_doc.xml';
  if (!doc.toLowerCase().endsWith('.xml')) return null;
  const url = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${compact}/${doc}`;
  return cached(`sec/13f/amend-type/v1/${compact}`, 30 * 86400, async () => {
    const xml = await getText(url, { headers: { 'User-Agent': sec }, timeout: 10000 });
    return parse13FAmendmentType(xml);
  }).catch(() => null);
}
async function filing13FSnapshot(cik: string, filing: HistoricalFiling): Promise<{ rows: Map<string, ThirteenFRow>; options: number; url: string }> {
  if (!filing.amendments.length) return filing13FTable(cik, filing.accession);
  const typed = await Promise.all(filing.amendments.map(async ref => ({ ref, type: await filing13FAmendmentType(cik, ref) })));
  let startAccession = filing.accession;
  let additions: FilingRef[] = [];
  for (const { ref, type } of typed) {
    if (type === 'RESTATEMENT') { startAccession = ref.accession; additions = []; }
    else if (type === 'NEW HOLDINGS') additions.push(ref);
  }
  let snapshot = await filing13FTable(cik, startAccession);
  for (const add of additions) {
    try {
      const extra = await filing13FTable(cik, add.accession);
      const merged = merge13FTables(snapshot, extra);
      snapshot = { ...merged, url: snapshot.url };
    } catch { }
  }
  return snapshot;
}

// Older reports checked for "held since", beyond the current and prior quarter: two years in all.
const ownershipLookback = 6;
const quarterIndex = (period: string) => { const [year, month] = period.split('-').map(Number); return year * 4 + Math.floor((month - 1) / 3); };
export const consecutiveQuarters = (older: string, newer: string) => quarterIndex(newer) - quarterIndex(older) === 1;
/** First quarter-end report in an unbroken run, newest first from `from`, that lists the CUSIP. Bound means the run reaches the oldest report checked, so it may go back further. */
export function heldSince(cusip: string, snapshots: { period: string; cusips: Set<string> }[], from = 0): { held_since?: string; held_since_bound?: boolean } {
  if (!snapshots[from]?.cusips.has(cusip)) return {};
  let index = from;
  const continues = (next: number) => next < snapshots.length && consecutiveQuarters(snapshots[next].period, snapshots[next - 1].period);
  while (continues(index + 1) && snapshots[index + 1].cusips.has(cusip)) index++;
  // A missing quarter or the end of the checked reports leaves the start unknown, so it is only a lower bound.
  return continues(index + 1) ? { held_since: snapshots[index].period } : { held_since: snapshots[index].period, held_since_bound: true };
}
// Filings never change, so the compact CUSIP list is kept long after the full table would be.
const filing13FCUSIPs = (cik: string, filing: HistoricalFiling) => {
  const key = [filing.accession, ...filing.amendments.map(a => a.accession)].map(id => id.replaceAll('-', '')).join('_');
  return cached(`sec/13f/cusips/v2/${key}`, 30 * 86400, async () => [...(await filing13FSnapshot(cik, filing)).rows.keys()]);
};

tools.push(...filingTools({ cik, submissions }));

tools.push(
  {
    name: 'next_day_forecast',
    path: 'trading/next-day',
    description: 'Where a US stock or ETF is likely to close next session: an estimate, an 80% range, every input behind it, and scheduled events before the close. The estimate follows the live after-hours or pre-market price. For SPY and QQQ, the usual daily drift shifts it slightly, and so do stories and live markets, but only by as much as they have recently improved it. The VIX, recent swings, past misses, earnings news and Fed or jobs days set the range. Prefer this over stock_prediction for tomorrow. Read-only.',
    params: { symbol: { type: 'string', description: 'Ticker symbol (e.g. NVDA, AAPL, SPY)', required: true } },
    async run(args, env) {
      let symbol: string;
      try { symbol = cleanTradingSymbol(args.symbol); } catch (err) { throw new DataError(400, err instanceof TradingError ? err.message : 'Invalid symbol'); }
      const f = await nextDayForecast(env.DB, symbol, { reportDate: confirmedReportDate });
      const from = f.baseline?.kind === 'current_price' ? 'from the current price' : 'from the last close';
      const rows: Row[] = f.expected && f.range80 && f.baseline ? [
        { label: 'Estimated close', value: `$${fmt(f.expected.price)}`, detail: `${signed(f.expected.change_pct, 2, '%')} ${from} of $${fmt(f.baseline.price)}` },
        { label: '80% range', value: `$${fmt(f.range80.low)} to $${fmt(f.range80.high)}`, detail: `${signed(f.range80.low_pct, 1, '%')} to ${signed(f.range80.high_pct, 1, '%')}. In past testing the close landed inside ${Math.round(f.tested.coverage * 100)}% of the time over ${f.tested.days} days${f.tested.closes_only ? ', using closing prices only' : ''}.` },
        { label: 'Chance of a higher close', value: `${fmt(f.prob_up! * 100, 0)}%` },
        ...(f.current ? [{ label: 'Trading now', value: `$${fmt(f.current.price)}`, detail: `${signed(f.current.change_pct, 2, '%')} vs last close (${f.current.session})`, date: f.current.at }] : []),
      ] : [{ label: 'Forecast', value: 'Unavailable', detail: f.notes.join(' ') }];
      return {
        title: `${f.symbol} forecast for ${f.target_session}`, source: 'Newswire next-day forecast',
        url: `https://bryce-newswire.bryce-e19.workers.dev/v1/trading/next-day?symbol=${encodeURIComponent(f.symbol)}`, as_of: f.forecast_at,
        note: `${f.notes.length ? `${f.notes.join(' ')} ` : ''}${f.learning?.status === 'learning' ? `After ${f.learning.hours.toLocaleString('en-US')} hours of testing, stories count for ${fmt(f.learning.stories_weight * 100, 0)}% of their full effect and live markets for ${fmt(f.learning.markets_weight * 100, 0)}%. ` : ''}Not investment advice.`,
        sections: [
          { title: 'Next close', rows },
          ...(f.inputs.length ? [{ title: 'What went into it', rows: f.inputs.map((i): Row => ({ label: i.label, value: i.reading, detail: i.effect_pct === null ? 'Recorded, not used' : i.group === 'range' ? `Range ${signed(i.effect_pct, 0, '%')} vs an average day` : `Estimate ${signed(i.effect_pct, 2, '%')}` })) }] : []),
          ...(f.learning?.stories.some((s) => Math.abs(s.effect_pct) >= 0.001) ? [{ title: 'Stories moving the estimate most', rows: f.learning.stories.filter((s) => Math.abs(s.effect_pct) >= 0.001).slice(0, 5).map((s): Row => ({ label: s.source, value: s.title, detail: `Estimate ${signed(s.effect_pct, 3, '%')}`, date: s.at })) }] : []),
          ...(f.coming_up.length ? [{ title: 'Before this close', rows: f.coming_up.map((e): Row => ({ label: e.title, value: '', date: e.at })) }] : []),
          { title: 'News since the last close', rows: f.news.status === 'unavailable' ? [{ label: 'News', value: 'Unavailable' }] : f.news.stories.length ? f.news.stories.map((s) => ({ label: s.source, value: s.title, date: s.at })) : [{ label: 'News', value: 'No stories about this company' }] },
        ],
      };
    },
  },
  {
    name: 'story_impact',
    path: 'trading/story-impact',
    description: 'How far a US stock could still move by the close on a news story, what it has done since, the 80% range at the close, and how similar past stories turned out. Works within seconds of a story arriving. Give a story id, or a symbol for its most important event since the last close. It sizes the move and does not predict direction. Read-only.',
    params: {
      story: { type: 'string', description: 'Newswire story id' },
      symbol: { type: 'string', description: 'Ticker symbol, to use its most important event since the last close' },
    },
    async run(args, env) {
      if (!args.story && !args.symbol) throw new DataError(400, 'Give a story id or a ticker symbol');
      let symbol: string | undefined;
      try { symbol = args.story ? undefined : cleanTradingSymbol(args.symbol); } catch (err) { throw new DataError(400, err instanceof TradingError ? err.message : 'Invalid symbol'); }
      const s = await storyImpact(env.DB, args.story ? { story: args.story } : { symbol }, yahooIntraday, (ticker) => nextDayForecast(env.DB, ticker, { reportDate: confirmedReportDate }));
      if (!s) throw new DataError(404, args.story ? 'Story not found' : `No event for ${symbol} since the last close`);
      const rows: Row[] = [
        { label: 'Story', value: s.story.title, detail: s.story.source, date: s.story.received_at },
        ...(s.label ? [{ label: 'Kind of event', value: s.label, detail: s.times_everyday === null ? undefined : `Moves have been ${fmt(s.times_everyday, 1)}x the size of everyday news` }] : []),
        ...(s.price ? [{ label: s.status === 'closed' ? 'Close' : 'Price', value: `$${fmt(s.price.value)}`, detail: `${s.moved_pct === null ? 'No trade since the story' : `${signed(s.moved_pct, 2, '%')} since the story`}, ${signed(s.since_close_pct ?? 0, 2, '%')} from the last close`, date: s.price.at }] : []),
        ...(s.typical_pct !== null ? [{ label: 'Typical move still to come', value: `±${fmt(s.typical_pct)}%`, detail: `By the ${s.session} close` }] : []),
        ...(s.range80 ? [
          { label: '80% range at the close', value: `$${fmt(s.range80.low)} to $${fmt(s.range80.high)}`, detail: `About ±${fmt(s.range80.pct)}% by the ${s.session} close${s.range_from === 'next_day_forecast' ? ', the same range as the next-day forecast' : ''}${s.tested ? `. In past testing ${Math.round(s.tested.coverage * 100)}% of ${s.tested.events.toLocaleString('en-US')} moves landed inside` : ''}` },
        ] : []),
      ];
      return {
        title: `${s.symbol ?? 'Market'} story impact`, source: 'Newswire event memory', as_of: s.as_of,
        url: `https://bryce-newswire.bryce-e19.workers.dev/v1/trading/story-impact?${args.story ? `story=${encodeURIComponent(args.story)}` : `symbol=${encodeURIComponent(symbol!)}`}`,
        note: `${s.note ? `${s.note} ` : ''}Similar events predict the size of a move, not its direction. After earnings, the range usually shrinks by about a third in the first 30 minutes of regular trading. Not investment advice.`,
        sections: [
          { title: 'From here', rows },
          ...(s.similar.count ? [{ title: 'Similar stories', rows: [{ label: 'Ended higher', value: `${s.similar.higher} of ${s.similar.count}`, detail: 'From when each story arrived to that close' }, ...s.similar.examples.map((e): Row => ({ label: e.symbol, value: signed(e.move_pct, 1, '%'), detail: e.title, date: e.at }))] }] : []),
        ],
      };
    },
  },
  {
    name: 'stock_prediction',
    path: 'trading/predict',
    description: 'Strictly causal multi-factor stock movement forecast (1d, 5d, or 20d) with calibrated P(up), [q10, q50, q90] return range, stop/target levels, and factor breakdown. Read-only; reports stale/unavailable states honestly.',
    params: {
      symbol: { type: 'string', description: 'Ticker symbol (e.g. NVDA, AAPL, SPY)', required: true },
      horizon: { type: 'string', description: 'Forecast horizon: 1d, 5d (default), or 20d', enum: ['1d', '5d', '20d'] },
    },
    async run(args, env) {
      let symbol: string;
      let horizon: '1d' | '5d' | '20d';
      try {
        symbol = cleanTradingSymbol(args.symbol);
        horizon = cleanHorizon(args.horizon, '5d');
      } catch (err) {
        throw new DataError(400, err instanceof TradingError ? err.message : 'Invalid symbol or horizon');
      }
      const pred = await predictForSymbol(env.DB, symbol, { horizon, readOnly: true, fetchMissing: true });
      const overviewRows: Row[] = [
        { label: 'Action', value: pred.action, detail: `Status: ${pred.dataStatus} · target session ${pred.targetSession}` },
        { label: 'Baseline price', value: pred.baselinePrice !== null ? `$${fmt(pred.baselinePrice)}` : 'Unavailable', date: pred.baselineObservedAt ?? undefined },
        { label: 'Probability up', value: pred.probUp !== null ? `${fmt(pred.probUp * 100, 1)}%` : 'Unavailable', detail: pred.confidence !== null ? `Confidence ${(pred.confidence * 100).toFixed(0)}%` : undefined },
        { label: 'Expected return', value: pred.expectedReturnPct !== null ? signed(pred.expectedReturnPct, 2, '%') : 'Unavailable', detail: pred.q10Pct !== null && pred.q90Pct !== null ? `80% range ${signed(pred.q10Pct, 1, '%')} to ${signed(pred.q90Pct, 1, '%')}` : undefined },
      ];
      if (pred.stopLossPrice !== null && pred.takeProfitPrice !== null) {
        overviewRows.push({ label: 'Risk levels', value: `Stop $${fmt(pred.stopLossPrice)} · Target $${fmt(pred.takeProfitPrice)}`, detail: pred.suggestedPositionPct > 0 ? `Suggested size ${(pred.suggestedPositionPct * 100).toFixed(1)}%` : undefined });
      }
      return {
        title: `${pred.symbol} ${pred.horizon} movement forecast`,
        source: 'Newswire causal multi-factor predictor',
        url: `https://bryce-newswire.bryce-e19.workers.dev/v1/trading/predict?symbol=${encodeURIComponent(pred.symbol)}&horizon=${pred.horizon}`,
        as_of: pred.decisionAt,
        note: `${pred.rationale} Coverage ${(pred.coverageRatio * 100).toFixed(0)}%. Experimental quantitative signal, not investment advice.`,
        sections: [
          { title: 'Forecast', rows: overviewRows },
          {
            title: 'Factor breakdown',
            rows: pred.factors.map((f) => ({
              label: f.label,
              value: f.score === null ? 'Unavailable' : signed(f.score, 2),
              detail: `${f.detail} (wt ${(f.weight * 100).toFixed(0)}%)`,
            })),
          },
        ],
      };
    },
  },
  {
    name: 'paper_portfolio',
    path: 'trading/portfolio',
    description: 'Current paper trading desk equity, cash, realized/unrealized P&L, open positions, risk status, and settled prediction scorecard. Read-only.',
    params: {},
    async run(_args, env) {
      const p = await getTradingPortfolio(env.DB);
      const summaryRows: Row[] = [
        { label: 'Equity', value: `$${fmt(p.summary.equity_usd)}`, change: p.summary.total_return_pct },
        { label: 'Cash', value: `$${fmt(p.summary.cash_usd)}`, detail: `Positions $${fmt(p.summary.positions_value_usd)} · Gross exposure ${fmt(p.summary.gross_exposure_pct, 1)}%` },
        { label: 'P&L', value: `Unrealized ${signed(p.summary.unrealized_pnl_usd, 2, ' USD')}`, detail: `Realized ${signed(p.summary.realized_pnl_usd, 2, ' USD')}` },
        { label: 'Desk status', value: p.account.halted ? `Halted (${p.account.halt_reason ?? 'risk limit'})` : (p.account.auto_trade_enabled ? 'Auto-trade active' : 'Manual only'), detail: `${p.summary.open_positions} open · ${p.summary.closed_trades} closed` },
      ];
      const posRows: Row[] = p.positions.map((pos) => ({
        label: `${pos.symbol} (${pos.side.toUpperCase()})`,
        symbol: pos.symbol,
        value: `$${fmt(pos.market_value_usd)}`,
        change: pos.unrealized_pnl_pct,
        detail: `${fmt(pos.shares, 2)} sh @ $${fmt(pos.avg_entry_price)} → $${fmt(pos.last_price)} (${pos.price_status})`,
        date: pos.last_price_at,
      }));
      const scoreRows: Row[] = Object.entries(p.scorecard).map(([h, s]) => ({
        label: `${h} horizon`,
        value: s.hit_rate_pct !== null ? `${fmt(s.hit_rate_pct, 1)}% hit rate` : 'No settled directional calls',
        detail: `${s.settled}/${s.total} settled${s.avg_brier !== null ? ` · Brier ${s.avg_brier.toFixed(4)}` : ''}`,
      }));
      return {
        title: `${p.account.name} paper portfolio`,
        source: 'Newswire paper trading engine',
        url: 'https://bryce-newswire.bryce-e19.workers.dev/v1/trading/portfolio',
        as_of: p.as_of,
        sections: [
          { title: 'Summary', rows: summaryRows },
          { title: 'Open positions', rows: posRows.length ? posRows : [{ label: 'Positions', value: 'None open' }] },
          { title: 'Prediction scorecard', rows: scoreRows },
        ],
      };
    },
  },
  {
    name: 'portfolio_risk',
    path: 'trading/risk',
    description: 'Read-only portfolio Value-at-Risk (95%/99% historical & parametric), CVaR, SPY beta, pairwise holding correlations, Euler component VaR, and macro stress tests across open paper positions.',
    params: {},
    async run(_args, env) {
      const r = await getTradingRisk(env.DB);
      const summaryRows: Row[] = [
        { label: 'Status', value: r.status.toUpperCase(), detail: r.reason ?? `${r.aligned_sessions} aligned sessions · covered $${fmt(r.covered_gross_usd)}` },
        { label: '1d VaR (95%)', value: r.metrics.var_95_1d_usd !== null ? `$${fmt(r.metrics.var_95_1d_usd)}` : 'Unavailable', detail: r.metrics.var_95_1d_pct !== null ? `${fmt(r.metrics.var_95_1d_pct, 2)}% of equity · 5d $${fmt(r.metrics.var_95_5d_usd ?? 0)}` : undefined },
        { label: '1d CVaR / Tail (95%)', value: r.metrics.cvar_95_1d_usd !== null ? `$${fmt(r.metrics.cvar_95_1d_usd)}` : 'Unavailable', detail: r.metrics.var_99_1d_usd !== null ? `99% VaR $${fmt(r.metrics.var_99_1d_usd)} · Parametric $${fmt(r.metrics.parametric_var_95_1d_usd ?? 0)}` : undefined },
        { label: 'Volatility & Beta', value: r.metrics.annualized_vol_pct !== null ? `${fmt(r.metrics.annualized_vol_pct, 1)}% ann vol` : 'Unavailable', detail: `SPY beta ${r.metrics.portfolio_beta_spy !== null ? fmt(r.metrics.portfolio_beta_spy, 2) : 'unavailable'} · Div ratio ${r.metrics.diversification_ratio !== null ? fmt(r.metrics.diversification_ratio, 2) : 'n/a'}` },
      ];
      const stressRows: Row[] = r.stress_scenarios.map((sc) => ({
        label: sc.label,
        value: signed(sc.estimatedPnlUsd, 2, ' USD'),
        change: sc.estimatedPortfolioPct,
        detail: `SPY ${signed(sc.spyShockPct, 1, '%')}`,
      }));
      const corrRows: Row[] = r.correlations.slice(0, 10).map((c) => ({
        label: `${c.a} / ${c.b}`,
        value: fmt(c.correlation, 2),
        detail: `${c.overlappingSessions} sessions${c.warning ? ' · high overlap warning' : ''}`,
      }));
      return {
        title: 'Paper portfolio risk & stress report',
        source: 'Newswire portfolio risk engine',
        url: 'https://bryce-newswire.bryce-e19.workers.dev/v1/trading/risk',
        as_of: r.as_of,
        note: [
          r.oldest_bar_observed_at && r.newest_bar_observed_at ? `Daily bar observation window ${r.oldest_bar_observed_at.slice(0, 10)} to ${r.newest_bar_observed_at.slice(0, 10)}.` : null,
          ...r.warnings,
        ].filter(Boolean).join(' '),
        sections: [
          { title: 'Risk summary', rows: summaryRows },
          { title: 'Stress scenarios', rows: stressRows.length ? stressRows : [{ label: 'Stress scenarios', value: 'Unavailable' }] },
          { title: 'Top correlations', rows: corrRows.length ? corrRows : [{ label: 'Correlations', value: 'Need ≥2 covered holdings' }] },
        ],
      };
    },
  },
  {
    name: 'news_event_study',
    path: 'trading/event-study',
    description: 'Strictly causal News-to-Price event study measuring historical 1d, 5d, and 20d excess returns vs SPY after tagged headlines, grouped by sentiment, priority, and news source. Read-only.',
    params: {
      symbol: { type: 'string', description: 'Optional ticker filter (e.g. NVDA, AAPL)' },
      days: { type: 'number', description: 'Lookback window in calendar days (default 120, range 7-365)' },
    },
    async run(args, env) {
      let symbol: string | null = null;
      try {
        if (args.symbol) symbol = cleanTradingSymbol(args.symbol);
      } catch (err) {
        throw new DataError(400, err instanceof TradingError ? err.message : 'Invalid symbol');
      }
      const days = args.days ? Math.max(7, Math.min(365, Math.floor(Number(args.days)))) : 120;
      const report = await getNewsEventStudy(env.DB, { symbol, days });
      const fmtGroup = (g: typeof report.by_sentiment[number]): Row => ({
        label: `${g.key} (${g.events})`,
        value: g.h5d.meanAbnormalPct !== null ? `5d ${signed(g.h5d.meanAbnormalPct, 2, '%')} abn` : (g.h5d.meanRawPct !== null ? `5d ${signed(g.h5d.meanRawPct, 2, '%')} raw` : 'Unavailable'),
        detail: [
          g.h1d.meanAbnormalPct !== null ? `1d ${signed(g.h1d.meanAbnormalPct, 2, '%')}` : null,
          g.h20d.meanAbnormalPct !== null ? `20d ${signed(g.h20d.meanAbnormalPct, 2, '%')}` : null,
          g.h5d.positiveRatePct !== null ? `5d hit ${fmt(g.h5d.positiveRatePct, 0)}%` : null,
        ].filter(Boolean).join(' · ') || 'No matched forward sessions',
      });
      return {
        title: symbol ? `${symbol} news-to-price event study` : 'Market news-to-price event study',
        source: 'Newswire causal event-study engine',
        url: `https://bryce-newswire.bryce-e19.workers.dev/v1/trading/event-study${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ''}`,
        as_of: report.as_of,
        note: `${report.matched_events} matched events from ${report.stories_examined} stories (${report.status}).${report.reason ? ` ${report.reason}` : ''}`,
        sections: [
          { title: 'By sentiment', rows: report.by_sentiment.length ? report.by_sentiment.map(fmtGroup) : [{ label: 'Status', value: 'Unavailable' }] },
          { title: 'By priority', rows: report.by_priority.map(fmtGroup) },
          { title: 'By source', rows: report.by_source.map(fmtGroup) },
        ].filter((s) => s.rows.length > 0),
      };
    },
  },
);

// Routing

export function catalogJSON(base: string) {
  return {
    name: 'newswire-data', version: 1, description: 'Newswire market and economic data tools. Every result carries its source, URL and as-of time. GET {base}/v1/data/{path}?{params} with a bearer token; responses are JSON with a readable `text` field.',
    base, tools: tools.map(t => ({ name: t.name, path: t.path, description: t.description, parameters: schema(t) })),
  };
}
function schema(tool: Tool) {
  return { type: 'object', properties: Object.fromEntries(Object.entries(tool.params).map(([k, p]) => [k, { type: p.type, description: p.description, ...(p.enum ? { enum: p.enum } : {}) }])),
    required: Object.entries(tool.params).filter(([, p]) => p.required).map(([k]) => k), additionalProperties: false };
}

export async function runTool(name: string, raw: Record<string, unknown>, env: DataEnv): Promise<Payload> {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new DataError(404, `Unknown tool ${name}`);
  const args: Args = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in tool.params)) throw new DataError(400, `Unknown parameter ${key}`);
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number') throw new DataError(400, `Invalid ${key}`);
    args[key] = String(value);
  }
  let draft: Draft;
  try { draft = await tool.run(args, env); } catch (error) {
    if (error instanceof DataError) throw error;
    throw new DataError(502, `${name} failed: ${error instanceof Error ? error.message.slice(0, 200) : 'upstream error'}`);
  }
  const payload = { ...draft, as_of: draft.as_of ?? iso() };
  return { ...payload, text: render(payload) };
}

export async function dataRoute(path: string, params: URLSearchParams, env: DataEnv, origin: string): Promise<Response> {
  const rest = path.replace(/^\/v1\/data\/?/, '');
  if (rest === 'tools.json' || rest === 'tools') return Response.json(catalogJSON(origin));
  const args: Record<string, string> = {};
  for (const [key, value] of params) {
    if (key in args) throw new DataError(400, 'Repeated query parameter');
    args[key] = value;
  }
  if (rest === 'sec/reader') return readerRoute(args.url);
  const named = /^tool\/([a-z_]+)$/.exec(rest);
  if (named) return Response.json(await runTool(named[1], args, env));
  let tool = tools.find(t => t.path === rest);
  const series = /^series\/([A-Za-z0-9_.]{2,40})$/.exec(rest);
  const board = /^board\/([a-z]+)$/.exec(rest);
  if (!tool && series && series[1] !== 'search') { tool = tools.find(t => t.name === 'series'); args.id = series[1]; }
  if (!tool && board) { tool = tools.find(t => t.name === 'board'); args.name = board[1]; }
  if (!tool) throw new DataError(404, 'Unknown data route');
  return Response.json(await runTool(tool.name, args, env));
}

export async function mcpRoute(body: unknown, env: DataEnv, origin: string): Promise<Response> {
  const message = body as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> } | null;
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }, { status: 400 });
  const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: message.id ?? null, result });
  const fail = (code: number, text: string) => Response.json({ jsonrpc: '2.0', id: message.id ?? null, error: { code, message: text } });
  if (message.id === undefined) return new Response(null, { status: 202 });
  switch (message.method) {
    case 'initialize':
      return reply({ protocolVersion: String(message.params?.protocolVersion ?? '2025-06-18'), capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'newswire-data', version: '1.0.0' },
        instructions: 'Newswire market, economic, filings and wire-search tools. Results include source, URL and as-of time; do not state figures that a tool did not return.' });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: catalogJSON(origin).tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })) });
    case 'tools/call': {
      const name = String(message.params?.name ?? '');
      try {
        const payload = await runTool(name, (message.params?.arguments ?? {}) as Record<string, unknown>, env);
        return reply({ content: [{ type: 'text', text: payload.text }], isError: false });
      } catch (error) {
        if (error instanceof DataError && error.status === 404 && error.message.startsWith('Unknown tool')) return fail(-32602, error.message);
        return reply({ content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool failed' }], isError: true });
      }
    }
    default: return fail(-32601, 'Method not found');
  }
}
