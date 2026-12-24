export interface IntradayBar { start: number; end: number; open: number; close: number }
export interface Intraday { name: string | null; type: string | null; currency: string | null; bars: IntradayBar[] }
export type IntradayRange = '5d' | '1mo' | '60d';
export type IntradayLoader = (symbol: string, range: IntradayRange) => Promise<Intraday>;

const FIVE_MINUTES = 300_000, MEMO_MS = 60_000;
const memo = new Map<string, { at: number; data: Intraday }>();

/** Five-minute prices, pre-market and after hours included. The newest bar ends now, not at the end of its slot. */
export const yahooIntraday: IntradayLoader = async (symbol, range) => {
  const key = `${symbol}:${range}`, hit = memo.get(key);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.data;
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=5m&includePrePost=true`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Newswire/1.0)', Accept: 'application/json' }, signal: AbortSignal.timeout(range === '60d' ? 25_000 : 8000),
  });
  if (!res.ok) throw new Error(`Yahoo ${res.status}`);
  const chart = ((await res.json()) as { chart?: { result?: Array<{ meta?: { longName?: string; shortName?: string; instrumentType?: string; currency?: string }; timestamp?: number[]; indicators?: { quote?: Array<{ open?: (number | null)[]; close?: (number | null)[] }> } }> } }).chart?.result?.[0];
  const now = Date.now(), quote = chart?.indicators?.quote?.[0], bars: IntradayBar[] = [];
  (chart?.timestamp ?? []).forEach((stamp, i) => {
    const close = quote?.close?.[i], start = Math.floor(stamp / 300) * FIVE_MINUTES;
    if (typeof close === 'number' && close > 0) bars.push({ start, end: Math.min(now, start + FIVE_MINUTES), open: quote?.open?.[i] || close, close });
  });
  const data = { name: chart?.meta?.longName ?? chart?.meta?.shortName ?? null, type: chart?.meta?.instrumentType ?? null, currency: chart?.meta?.currency ?? null, bars };
  for (const [k, v] of memo) if (now - v.at > MEMO_MS) memo.delete(k);
  memo.set(key, { at: now, data });
  return data;
};

/** Latest price at or before a time, or null when it is older than `staleMs`. */
export function priceAt(bars: IntradayBar[], at: number, staleMs = Infinity): number | null {
  let low = 0, high = bars.length;
  while (low < high) { const mid = (low + high) >> 1; if (bars[mid].end <= at) low = mid + 1; else high = mid; }
  return low && at - bars[low - 1].end <= staleMs ? bars[low - 1].close : null;
}
