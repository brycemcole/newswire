#!/usr/bin/env node
// Always-on Stock Movement Prediction & Autonomous Paper Trading Daemon
// Runs on the Mini (or ad-hoc via CLI) to refresh daily OHLCV bars for the tracked universe,
// mark open paper positions, settle matured predictions (updating online factor weights),
// and optionally execute autonomous paper trades within portfolio risk guardrails.
//
// Usage:
//   node scripts/trading/daemon.mjs                # refresh bars, settle, scan, and auto-trade
//   node scripts/trading/daemon.mjs --no-trade     # scan and settle without opening new positions
//   node scripts/trading/daemon.mjs --horizon=1d   # override scan horizon (1d | 5d | 20d)
//   node scripts/trading/daemon.mjs --symbols=NVDA,AAPL,MSFT

import { token } from '../monitor/publish.mjs';

const origin = (process.env.NEWSWIRE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const USER_AGENT = 'Mozilla/5.0 (compatible; Newswire/1.0)';
const DEFAULT_SYMBOLS = [
  'SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'TSLA', 'AMD', 'JPM', 'XOM',
];

const args = process.argv.slice(2);
const noTrade = args.includes('--no-trade') || args.includes('--dry-run');
const allowShort = !args.includes('--long-only');
const horizonArg = args.find((a) => a.startsWith('--horizon='))?.split('=')[1] ?? process.env.TRADING_HORIZON ?? '5d';
const symbolsArg = args.find((a) => a.startsWith('--symbols='))?.split('=')[1] ?? process.env.TRADING_SYMBOLS ?? '';
const symbols = symbolsArg
  ? [...new Set(['SPY', ...symbolsArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)])]
  : DEFAULT_SYMBOLS;

const nyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const nyDate = (ms) => nyFmt.format(new Date(ms));

async function fetchYahooDailyBars(symbol, range = '1y') {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${encodeURIComponent(range)}&interval=1d&includePrePost=false`;
  const fetchedAt = new Date().toISOString();
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`Yahoo daily chart ${symbol} returned HTTP ${res.status}`);
  const payload = await res.json();
  const chart = payload?.chart?.result?.[0];
  const stamps = chart?.timestamp ?? [];
  const q = chart?.indicators?.quote?.[0];
  if (!stamps.length || !q) return [];
  const nowMs = Date.now();
  const bars = [];
  for (let i = 0; i < stamps.length; i++) {
    const tsMs = Number(stamps[i]) * 1000;
    const open = Number(q.open?.[i]);
    const high = Number(q.high?.[i]);
    const low = Number(q.low?.[i]);
    const close = Number(q.close?.[i]);
    const volume = q.volume?.[i] == null ? null : Number(q.volume[i]);
    if (!Number.isFinite(tsMs) || !(open > 0 && high > 0 && low > 0 && close > 0) || high < low) continue;
    const sessionDate = nyDate(tsMs);
    const observedMs = Math.min(nowMs, Math.max(tsMs, Date.parse(`${sessionDate}T20:00:00Z`)));
    bars.push({
      symbol,
      session_date: sessionDate,
      open: Math.round(open * 10000) / 10000,
      high: Math.round(high * 10000) / 10000,
      low: Math.round(low * 10000) / 10000,
      close: Math.round(close * 10000) / 10000,
      volume: volume !== null && Number.isFinite(volume) && volume >= 0 ? volume : null,
      source: 'yahoo_daily',
      observed_at: new Date(observedMs).toISOString(),
      fetched_at: fetchedAt,
    });
  }
  return bars;
}

async function api(path, authToken, body) {
  const res = await fetch(`${origin}${path}`, {
    method: body !== undefined ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${authToken}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function main() {
  const writerToken = process.env.WRITER_TOKEN?.trim() || await token();
  console.log(`[trading-daemon] origin=${origin} horizon=${horizonArg} symbols=${symbols.length} autoTrade=${!noTrade}`);

  const allBars = [];
  for (const sym of symbols) {
    try {
      const bars = await fetchYahooDailyBars(sym, '1y');
      allBars.push(...bars);
      console.log(`  fetched ${bars.length} daily bars for ${sym}`);
    } catch (err) {
      console.warn(`  skip ${sym}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (allBars.length) {
    const ingested = await api('/v1/trading/bars', writerToken, { bars: allBars });
    console.log(`[trading-daemon] ingested=${ingested.inserted} skipped=${ingested.skipped}`);
  }

  const run = await api('/v1/trading/run', writerToken, {
    symbols,
    horizon: horizonArg,
    auto_trade: !noTrade,
    allow_short: allowShort,
    fetch: false,
  });

  console.log(
    `[trading-daemon] scanned=${run.scanned} executed=${run.executed_orders?.length ?? 0} ` +
    `exits=${run.mark_and_settle?.triggered_exits?.length ?? 0} settled=${run.mark_and_settle?.settled_predictions?.length ?? 0} ` +
    `equity=$${run.mark_and_settle?.snapshot?.equityUsd ?? 'n/a'} halted=${run.mark_and_settle?.halted ?? false}`,
  );
  for (const sig of (run.signals ?? []).slice(0, 5)) {
    const pUp = sig.probUp != null ? `${(sig.probUp * 100).toFixed(1)}%` : 'n/a';
    const exp = sig.expectedReturnPct != null ? `${sig.expectedReturnPct >= 0 ? '+' : ''}${sig.expectedReturnPct}%` : 'n/a';
    console.log(`  ${sig.symbol.padEnd(6)} ${sig.action.padEnd(5)} P(up)=${pUp.padEnd(6)} exp=${exp.padEnd(7)} status=${sig.dataStatus}`);
  }

  try {
    const risk = await api('/v1/trading/risk', writerToken);
    const var95 = risk.metrics?.var_95_1d_usd != null ? `$${risk.metrics.var_95_1d_usd}` : 'n/a';
    const beta = risk.metrics?.portfolio_beta_spy != null ? risk.metrics.portfolio_beta_spy.toFixed(2) : 'n/a';
    console.log(`[trading-daemon] risk status=${risk.status} VaR95(1d)=${var95} SPY_beta=${beta} warnings=${risk.warnings?.length ?? 0}`);
    for (const w of risk.warnings ?? []) console.log(`  ! ${w}`);
  } catch (err) {
    console.warn(`[trading-daemon] risk summary unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

main().catch((err) => {
  console.error('[trading-daemon] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
