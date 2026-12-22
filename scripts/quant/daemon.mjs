// Always-on Quant Market/Options Ingestion, Multi-Horizon Inference & Self-Correction Daemon
// Runs every 5 minutes on the Mini via newswire-quant.timer.
// Uses Yahoo Finance + Massive (ex-Polygon) + optional local ThetaTerminalv3 (when enabled),
// never invents quotes, preserves distinct observation/fetch timestamps, and alerts via APNs.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { token } from '../monitor/publish.mjs';
import { notify } from '../monitor/apns.mjs';

const origin = process.env.NEWSWIRE_QUANT_URL ?? process.env.NEWSWIRE_URL ?? 'http://127.0.0.1:8787';
const USER_AGENT = 'Mozilla/5.0 (compatible; Newswire/1.0)';
const SYMBOLS = (process.env.QUANT_SYMBOLS ?? 'SPY,QQQ,IWM,SPX').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const YAHOO_ALIAS = { SPX: '^GSPC', NDX: '^NDX', XSP: '^XSP', VIX: '^VIX', VIX3M: '^VIX3M', TNX: '^TNX' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function loadEnvFile(filePath) {
  const out = {};
  try {
    const raw = await readFile(filePath, 'utf8');
    for (const line of raw.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);
      if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch { /* optional */ }
  return out;
}

/** Fetches 5-minute OHLCV bars from Yahoo Finance using explicit period1/period2 */
async function fetchYahooBars5m(symbol, days = 5) {
  const ySym = YAHOO_ALIAS[symbol] ?? symbol;
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - Math.min(58, days) * 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?period1=${period1}&period2=${period2}&interval=5m&includePrePost=false`;
  const fetchedAt = new Date().toISOString();
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Yahoo chart ${symbol} HTTP ${res.status}`);
  const payload = await res.json();
  const chart = payload?.chart?.result?.[0];
  const timestamps = chart?.timestamp ?? [];
  const q = chart?.indicators?.quote?.[0] ?? {};
  const now = Date.now();
  const bars = [];
  for (let i = 0; i < timestamps.length; i++) {
    const startMs = Number(timestamps[i]) * 1000;
    const endMs = startMs + 300_000;
    const open = Number(q.open?.[i]);
    const high = Number(q.high?.[i]);
    const low = Number(q.low?.[i]);
    const close = Number(q.close?.[i]);
    const volume = q.volume?.[i] === undefined || q.volume?.[i] === null ? null : Number(q.volume[i]);
    // Only include completed bars whose end time <= now
    if (!Number.isFinite(startMs) || endMs > now || !(open > 0 && high > 0 && low > 0 && close > 0)) continue;
    bars.push({
      symbol,
      open: Math.round(open * 10000) / 10000,
      high: Math.round(high * 10000) / 10000,
      low: Math.round(low * 10000) / 10000,
      close: Math.round(close * 10000) / 10000,
      volume,
      source: 'yahoo_5m',
      valid_from: new Date(startMs).toISOString(),
      valid_to: new Date(endMs).toISOString(),
      fetched_at: fetchedAt,
    });
  }
  return bars;
}

/** Optional Twelve Data real-time 5-minute bars (preferred when fresh during US session) */
async function fetchTwelveDataBars5m(symbol, apiKey) {
  if (!apiKey || ['SPX', 'XSP', 'NDX'].includes(symbol)) return [];
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=5min&outputsize=48&timezone=UTC&apikey=${encodeURIComponent(apiKey)}`;
  const fetchedAt = new Date().toISOString();
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const data = await res.json();
  if (!Array.isArray(data?.values)) return [];
  const now = Date.now();
  return data.values.map(v => {
    const startMs = Date.parse(`${String(v.datetime).replace(' ', 'T')}Z`);
    const endMs = startMs + 300_000;
    const open = Number(v.open), high = Number(v.high), low = Number(v.low), close = Number(v.close);
    const volume = v.volume !== undefined ? Number(v.volume) : null;
    if (!Number.isFinite(startMs) || endMs > now || !(open > 0 && high > 0 && low > 0 && close > 0)) return null;
    return {
      symbol, open, high, low, close, volume: Number.isFinite(volume) ? volume : null,
      source: 'twelvedata_5m',
      valid_from: new Date(startMs).toISOString(),
      valid_to: new Date(endMs).toISOString(),
      fetched_at: fetchedAt,
    };
  }).filter(Boolean);
}

/** Optional Massive (ex-Polygon.io) 5-minute aggregate bars for redundancy/newest-valid comparison */
async function fetchMassiveBars5m(symbol, apiKey, days = 5) {
  if (!apiKey || ['SPX', 'XSP', 'NDX'].includes(symbol)) return [];
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const url = `https://api.massive.com/v2/aggs/ticker/${encodeURIComponent(symbol)}/range/5/minute/${from}/${to}?adjusted=true&sort=asc&limit=5000`;
  const fetchedAt = new Date().toISOString();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const data = await res.json();
  const now = Date.now();
  return (data.results ?? [])
    .filter(r => Number.isFinite(r.t) && r.t + 300_000 <= now && r.o > 0 && r.h > 0 && r.l > 0 && r.c > 0)
    .map(r => ({
      symbol,
      open: Number(r.o),
      high: Number(r.h),
      low: Number(r.l),
      close: Number(r.c),
      volume: Number.isFinite(r.v) ? Number(r.v) : null,
      source: 'massive_5m',
      valid_from: new Date(r.t).toISOString(),
      valid_to: new Date(r.t + 300_000).toISOString(),
      fetched_at: fetchedAt,
    }));
}

let yahooCrumbCache = null;
async function getYahooCrumb() {
  if (yahooCrumbCache && Date.now() - yahooCrumbCache.at < 30 * 60_000) return yahooCrumbCache;
  const init = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
  const setCookies = init.headers.getSetCookie?.() ?? (init.headers.get('set-cookie') ? [init.headers.get('set-cookie')] : []);
  const cookie = setCookies.map(c => c.split(';')[0]).join('; ');
  const crumbRes = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': USER_AGENT, Cookie: cookie },
    signal: AbortSignal.timeout(8000),
  });
  if (!crumbRes.ok) throw new Error(`Yahoo crumb HTTP ${crumbRes.status}`);
  const crumb = (await crumbRes.text()).trim();
  yahooCrumbCache = { cookie, crumb, at: Date.now() };
  return yahooCrumbCache;
}

/** Fetches near-term (1DTE, 5DTE, 21DTE) option chains from Yahoo Finance */
async function fetchYahooOptions(symbol) {
  const ySym = YAHOO_ALIAS[symbol] ?? symbol;
  const { cookie, crumb } = await getYahooCrumb();
  const fetchExp = async (expEpoch) => {
    const q = new URLSearchParams({ crumb });
    if (expEpoch) q.set('date', String(expEpoch));
    const url = `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(ySym)}?${q}`;
    const fetchedAt = new Date().toISOString();
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Cookie: cookie, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = await res.json();
    return { result: data?.optionChain?.result?.[0] ?? null, fetchedAt };
  };

  const first = await fetchExp(null);
  if (!first?.result) return [];
  const underlyingPrice = Number(first.result.quote?.regularMarketPrice ?? 0);
  if (!(underlyingPrice > 0)) return [];

  const nowSec = Math.floor(Date.now() / 1000);
  const expDates = (first.result.expirationDates ?? []).map(Number).filter(e => e >= nowSec - 86400);
  // Select closest expirations to 1, 5, and 21 calendar days (deduped)
  const targetDays = [1, 5, 21];
  const chosenExps = [...new Set(targetDays.map(td => {
    const targetEpoch = nowSec + td * 86400;
    return expDates.reduce((best, e) => Math.abs(e - targetEpoch) < Math.abs(best - targetEpoch) ? e : best, expDates[0]);
  }).filter(Boolean))].slice(0, 3);

  const quotes = [];
  const parseChain = (resObj, fetchedAt) => {
    const opt = resObj?.options?.[0];
    if (!opt) return;
    const expEpoch = Number(opt.expirationDate);
    const expDate = new Date(expEpoch * 1000).toISOString().slice(0, 10);
    const dte = Math.max(0, Math.round((expEpoch - nowSec) / 86400));
    const processSide = (list, contractType) => {
      for (const c of list ?? []) {
        const strike = Number(c.strike);
        if (!(strike > 0) || Math.abs(strike - underlyingPrice) / underlyingPrice > 0.08) continue;
        const obsEpoch = Number(c.lastTradeDate ?? Math.floor(Date.now() / 1000));
        // Yahoo options quote timestamp: use regularMarketTime if present & valid, else lastTradeDate
        const quoteTimeMs = Number.isFinite(resObj.quote?.regularMarketTime)
          ? Number(resObj.quote.regularMarketTime) * 1000
          : obsEpoch * 1000;
        quotes.push({
          symbol,
          expiration_date: expDate,
          dte,
          contract_type: contractType,
          strike,
          bid: Number.isFinite(Number(c.bid)) ? Number(c.bid) : null,
          ask: Number.isFinite(Number(c.ask)) ? Number(c.ask) : null,
          iv: Number.isFinite(Number(c.impliedVolatility)) && Number(c.impliedVolatility) > 0 ? Number(c.impliedVolatility) : null,
          open_interest: Number.isFinite(Number(c.openInterest)) ? Number(c.openInterest) : null,
          volume: Number.isFinite(Number(c.volume)) ? Number(c.volume) : null,
          underlying_price: underlyingPrice,
          source: 'yahoo_options',
          valid_from: new Date(quoteTimeMs).toISOString(),
          fetched_at: fetchedAt,
        });
      }
    };
    processSide(opt.calls, 'call');
    processSide(opt.puts, 'put');
  };

  for (const exp of chosenExps) {
    if (first.result.options?.[0]?.expirationDate === exp) {
      parseChain(first.result, first.fetchedAt);
    } else {
      const extra = await fetchExp(exp).catch(() => null);
      if (extra?.result) parseChain(extra.result, extra.fetchedAt);
    }
  }
  return quotes;
}

/** Optional pluggable ThetaData local ThetaTerminalv3 (when THETADATA_URL is set) */
async function fetchThetaDataOptions(symbol, thetaUrl) {
  if (!thetaUrl) return [];
  const fetchedAt = new Date().toISOString();
  const res = await fetch(`${thetaUrl}/v2/bulk_snapshot/option/quote?root=${encodeURIComponent(symbol)}&exp=0`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) return [];
  const data = await res.json();
  // Preserve actual quote timestamp from ThetaData tick payload (ms_of_day + date); reject items without observation time
  return Array.isArray(data?.response) ? data.response.slice(0, 200).map(item => {
    const tick = item.ticks?.[0];
    const msOfDay = Number(tick?.[0]);
    const rawDate = String(tick?.[tick.length - 1] ?? '');
    const obsMs = /^\d{8}$/.test(rawDate) && Number.isFinite(msOfDay)
      ? Date.parse(`${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}T00:00:00-05:00`) + msOfDay
      : NaN;
    if (!Number.isFinite(obsMs)) return null;
    return {
      symbol,
      expiration_date: String(item.contract?.expiration ?? ''),
      dte: 1,
      contract_type: item.contract?.right === 'P' ? 'put' : 'call',
      strike: Number(item.contract?.strike ?? 0) / 1000,
      bid: Number(tick?.[3] ?? 0),
      ask: Number(tick?.[7] ?? 0),
      iv: null,
      underlying_price: Number(item.underlying_price ?? 0),
      source: 'thetadata_v3',
      valid_from: new Date(obsMs).toISOString(),
      fetched_at: fetchedAt,
    };
  }).filter(q => q && q.strike > 0 && q.underlying_price > 0) : [];
}

async function postQuantTick(payload, bearer) {
  const url = new URL('/v1/quant/tick', origin);
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`/v1/quant/tick HTTP ${res.status}: ${data.error?.message ?? 'failed'}`);
  return data;
}

export async function runQuantDaemonOnce(options = {}) {
  const started = Date.now();
  const backfill = Boolean(options.backfill);
  const envFile = await loadEnvFile(join(homedir(), '.config', 'newswire-server.env'));
  const massiveKey = process.env.MASSIVE_API_KEY ?? envFile.MASSIVE_API_KEY ?? '';
  const twelveKey = process.env.TWELVE_DATA_API_KEY ?? envFile.TWELVE_DATA_API_KEY ?? '';
  const thetaUrl = process.env.THETADATA_URL ?? '';
  const bearer = await token();

  const allBars = [];
  const allOptions = [];
  const fetchErrors = [];
  let maxSymbolLatencyMs = 0;

  for (const symbol of SYMBOLS) {
    const symStart = Date.now();
    try {
      const yBars = await fetchYahooBars5m(symbol, backfill ? 45 : 5);
      allBars.push(...yBars);
    } catch (err) {
      fetchErrors.push(`yahoo_bars_${symbol}: ${err.message}`);
    }
    if (twelveKey) {
      try {
        const tdBars = await fetchTwelveDataBars5m(symbol, twelveKey);
        allBars.push(...tdBars);
      } catch (err) {
        fetchErrors.push(`twelvedata_bars_${symbol}: ${err.message}`);
      }
    }
    if (massiveKey) {
      try {
        const mBars = await fetchMassiveBars5m(symbol, massiveKey, backfill ? 45 : 5);
        allBars.push(...mBars);
      } catch (err) {
        fetchErrors.push(`massive_bars_${symbol}: ${err.message}`);
      }
    }
    try {
      const opts = thetaUrl
        ? await fetchThetaDataOptions(symbol, thetaUrl)
        : await fetchYahooOptions(symbol);
      allOptions.push(...opts);
    } catch (err) {
      fetchErrors.push(`options_${symbol}: ${err.message}`);
    }
    maxSymbolLatencyMs = Math.max(maxSymbolLatencyMs, Date.now() - symStart);
    await sleep(350);
  }

  // Also ingest cross-asset macro/vol 5-minute bars (VIX, VIX3M term structure, 10Y yield TNX, HYG credit)
  for (const crossSym of ['VIX', 'VIX3M', 'TNX', 'HYG']) {
    try {
      const cBars = await fetchYahooBars5m(crossSym, backfill ? 45 : 10);
      allBars.push(...cBars);
    } catch (err) {
      fetchErrors.push(`yahoo_bars_${crossSym}: ${err.message}`);
    }
    await sleep(200);
  }

  // Deduplicate by (symbol, valid_from) keeping the newest valid observation across providers
  // so 1-cent SIP/consolidated rounding differences don't thrash bitemporal revisions every 5 minutes.
  const barMap = new Map();
  for (const b of allBars) {
    const key = `${b.symbol}|${b.valid_from}`;
    const prev = barMap.get(key);
    if (!prev || Date.parse(b.fetched_at) > Date.parse(prev.fetched_at) || (prev.source === 'massive_5m' && b.source !== 'massive_5m')) {
      barMap.set(key, b);
    }
  }
  const dedupedBars = [...barMap.values()].sort((a, b) => a.valid_from.localeCompare(b.valid_from));

  // Send bars in bounded batches if backfill is large (keeps request body < 1 MB)
  const chunkSize = 1500;
  let lastResult = null;
  const ingestionLatencyMs = maxSymbolLatencyMs;

  if (dedupedBars.length > chunkSize) {
    for (let i = 0; i < dedupedBars.length; i += chunkSize) {
      const isLast = i + chunkSize >= dedupedBars.length;
      lastResult = await postQuantTick({
        bars: dedupedBars.slice(i, i + chunkSize),
        options: isLast ? allOptions : [],
        symbols: isLast ? SYMBOLS : [],
        sync_news: isLast,
        settle: isLast,
        ingestion_latency_ms: ingestionLatencyMs,
        force_decision: Boolean(options.forceDecision && isLast),
      }, bearer);
    }
  } else {
    lastResult = await postQuantTick({
      bars: dedupedBars,
      options: allOptions,
      symbols: SYMBOLS,
      sync_news: true,
      settle: true,
      ingestion_latency_ms: ingestionLatencyMs,
      force_decision: Boolean(options.forceDecision),
    }, bearer);
  }

  // Push notifications are strictly opt-in (--alert) and never push noisy circuit-breaker bursts;
  // all circuit-breaker and drift events remain logged in quant_drift_events and /v1/quant/status.
  const alerts = (lastResult?.settlement?.alerts ?? []).filter(a => a.kind === 'retrain_alert' || a.kind === 'model_promotion');
  if (alerts.length && options.enableAlert) {
    try {
      const body = alerts.length === 1 ? alerts[0].message : `${alerts.length} quant updates: ${alerts.map(a => a.symbol).join(', ')}`;
      await notify([{
        id: `quant-digest-${new Date().toISOString().slice(0, 10)}`,
        title: body,
        alert: { title: 'Newswire Quant', body },
        tags: ['equities'],
        url: 'https://bryce-newswire.bryce-e19.workers.dev/',
      }]);
    } catch (err) {
      fetchErrors.push(`apns: ${err.message}`);
    }
  }

  return {
    ok: true,
    duration_ms: Date.now() - started,
    symbols: SYMBOLS,
    fetched: { bars: allBars.length, options: allOptions.length },
    fetch_errors: fetchErrors,
    ingested: lastResult?.ingested ?? null,
    cycles_summary: (lastResult?.cycles ?? []).map(c => ({
      symbol: c.symbol,
      spot: c.spot,
      bar_freshness: c.bar_freshness,
      regime: c.hmm?.regime,
      ann_vol_1d_pct: c.har_rv_j?.annualized_vol_1d_pct,
      d1_status: c.horizons?.['1d']?.status,
      d1_q50: c.horizons?.['1d']?.quantiles?.[4] ?? null,
      options_action: c.options_1dte?.selected?.structure,
      circuit_halted: c.circuit_breakers?.halted,
    })),
    settled: {
      forecasts: lastResult?.settlement?.settled_forecasts?.length ?? 0,
      trades: lastResult?.settlement?.settled_trades?.length ?? 0,
    },
    alerts_sent: options.enableAlert && alerts.length ? 1 : 0,
  };
}

if (process.argv[1]?.endsWith('/daemon.mjs')) {
  const args = new Set(process.argv.slice(2));
  const summary = await runQuantDaemonOnce({
    backfill: args.has('--backfill'),
    forceDecision: args.has('--force-decision'),
    enableAlert: args.has('--alert') && !args.has('--no-alert'),
  });
  console.log(JSON.stringify(summary, null, 2));
}
