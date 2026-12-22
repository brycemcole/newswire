import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { D1, migrate } from '../node/server.mjs';

const bundleMod = async (entry) => {
  const out = await build({
    absWorkingDir: new URL('..', import.meta.url).pathname,
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
  });
  return import(`data:text/javascript,${encodeURIComponent(out.outputFiles[0].text)}`);
};

const { addTradingSessions } = await bundleMod('src/quant/calendar.ts');
const {
  defaultFactorWeights,
  predictStockMovement,
  updateFactorWeights,
} = await bundleMod('src/trading/predictor.ts');
const { runWalkForwardBacktest } = await bundleMod('src/trading/backtest.ts');
const {
  closePaperPosition,
  getTradingPortfolio,
  ingestDailyBars,
  loadFactorWeights,
  markPortfolioAndSettle,
  placePaperOrder,
  predictForSymbol,
  resetPaperAccount,
  runAutoTradeCycle,
  runSymbolBacktest,
  scanTradingSignals,
  updateAccountSettings,
} = await bundleMod('src/trading/engine.ts');
const { handleTradingRoute, isTradingWriterRoute } = await bundleMod('src/trading/routes.ts');
const { computePortfolioRisk, getTradingRisk } = await bundleMod('src/trading/risk.ts');
const { computeNewsEventStudy, getNewsEventStudy } = await bundleMod('src/trading/event-study.ts');
const { runPortfolioBacktest } = await bundleMod('src/trading/portfolio-backtest.ts');
const { runTool } = await bundleMod('src/data.ts');

const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));

async function withDB(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'newswire-trading-'));
  const dbPath = join(dir, 'test.sqlite');
  try {
    const db = new D1(dbPath);
    await migrate(db, migrationsDir);
    await fn(db);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Generate N deterministic NYSE trading session dates starting from startDate */
function makeSessions(startDate, count) {
  const dates = [];
  let cur = startDate;
  for (let i = 0; i < count; i++) {
    dates.push(cur);
    cur = addTradingSessions(cur, 1).date;
  }
  return dates;
}

/** Generate synthetic daily OHLCV bars with controllable drift, wave, and volume */
function makeDailyBars(symbol, sessions, {
  startPrice = 100,
  drift = 0.002,
  waveAmp = 0.006,
  wavePeriod = 14,
  withVolume = true,
  closeNearHigh = false,
  closeNearLow = false,
} = {}) {
  let price = startPrice;
  return sessions.map((sessionDate, i) => {
    const shock = drift + waveAmp * Math.sin((2 * Math.PI * i) / wavePeriod);
    const open = price;
    const close = Math.max(1, open * Math.exp(shock));
    const span = Math.max(open, close) * 0.012;
    const high = closeNearHigh ? close * 1.0005 : Math.max(open, close) + span * (closeNearLow ? 1.4 : 0.6);
    const low = closeNearLow ? close * 0.9995 : Math.max(0.5, Math.min(open, close) - span * (closeNearHigh ? 1.4 : 0.6));
    price = close;
    const observedAtMs = Date.parse(`${sessionDate}T21:00:00Z`);
    return {
      symbol,
      sessionDate,
      open: Math.round(open * 10000) / 10000,
      high: Math.round(high * 10000) / 10000,
      low: Math.round(low * 10000) / 10000,
      close: Math.round(close * 10000) / 10000,
      volume: withVolume ? 1_000_000 + (i % 7) * 150_000 : null,
      observedAtMs,
      fetchedAtMs: observedAtMs + 5000,
      source: 'synthetic_daily',
    };
  });
}

function toIngestBars(bars) {
  return bars.map((b) => ({
    symbol: b.symbol,
    session_date: b.sessionDate,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    source: b.source,
    observed_at: new Date(b.observedAtMs).toISOString(),
    fetched_at: new Date(b.fetchedAtMs).toISOString(),
  }));
}

test('1. Strict PIT causality: mutating future bars or news produces identical predictions and earlier backtest results', () => {
  const sessions = makeSessions('2026-04-01', 120);
  const nvdaA = makeDailyBars('NVDA', sessions, { startPrice: 120, drift: 0.003, waveAmp: 0.01, closeNearHigh: true });
  const spyA = makeDailyBars('SPY', sessions, { startPrice: 520, drift: 0.0006, waveAmp: 0.004 });

  // Clone and violently corrupt everything after session index 79
  const cutoffIdx = 79;
  const cutoffMs = nvdaA[cutoffIdx].observedAtMs;
  const nvdaB = nvdaA.map((b, i) => (i > cutoffIdx
    ? { ...b, open: b.open * 0.2, high: b.high * 3.0, low: b.low * 0.1, close: b.close * 0.15, volume: 99_999_999 }
    : b));
  const spyB = spyA.map((b, i) => (i > cutoffIdx ? { ...b, close: b.close * 0.5 } : b));

  const pastNews = [
    { id: 'n1', publishedAtMs: cutoffMs - 3_600_000, receivedAtMs: cutoffMs - 3_000_000, polarity: 1, weight: 0.9, title: 'NVDA beats estimates' },
  ];
  const withFutureNews = [
    ...pastNews,
    // Published before cutoff but received AFTER cutoff — must be excluded!
    { id: 'n-late', publishedAtMs: cutoffMs - 1000, receivedAtMs: cutoffMs + 60_000, polarity: -1, weight: 1.0, title: 'Late arrival crash' },
    // Published after cutoff — must be excluded!
    { id: 'n-future', publishedAtMs: cutoffMs + 3_600_000, receivedAtMs: cutoffMs + 3_600_000, polarity: -1, weight: 1.0, title: 'Future crash' },
  ];

  const predA = predictStockMovement({
    symbol: 'NVDA',
    horizon: '5d',
    bars: nvdaA,
    benchmarkBars: spyA,
    news: pastNews,
    nowMs: cutoffMs,
  });
  const predB = predictStockMovement({
    symbol: 'NVDA',
    horizon: '5d',
    bars: nvdaB,
    benchmarkBars: spyB,
    news: withFutureNews,
    nowMs: cutoffMs,
  });

  assert.deepEqual(predA, predB, 'Prediction at cutoff must be bit-for-bit identical regardless of future bars or news');
  assert.equal(predA.dataStatus, 'ok');
  assert.equal(predA.baselineDate, sessions[cutoffIdx]);
  assert.ok(predA.probUp > 0.5, 'Strong uptrend + positive news should produce probUp > 0.5');

  // Walk-forward backtest causality: mutating bars after cutoffIdx must NOT alter equityCurve or trades on/before cutoffIdx
  const btA = runWalkForwardBacktest({ symbol: 'NVDA', bars: nvdaA, benchmarkBars: spyA, horizon: '5d', warmupSessions: 40 });
  const btB = runWalkForwardBacktest({ symbol: 'NVDA', bars: nvdaB, benchmarkBars: spyB, horizon: '5d', warmupSessions: 40 });

  const cutoffDate = sessions[cutoffIdx];
  const eqA = btA.equityCurve.filter((pt) => pt.date <= cutoffDate);
  const eqB = btB.equityCurve.filter((pt) => pt.date <= cutoffDate);
  assert.ok(eqA.length >= 30);
  assert.deepEqual(eqA, eqB, 'Backtest equity curve up to cutoffDate must not leak future bars');

  const trA = btA.trades.filter((tr) => tr.exitDate <= cutoffDate);
  const trB = btB.trades.filter((tr) => tr.exitDate <= cutoffDate);
  assert.deepEqual(trA, trB, 'Backtest trades exited on/before cutoffDate must be bit-for-bit identical');
});

test('2. Degraded states: insufficient bars -> unavailable, stale bars -> stale/SKIP, missing components -> partial with null scores', async () => {
  const sessions = makeSessions('2026-07-01', 50);
  const shortBars = makeDailyBars('AMD', sessions.slice(0, 15));
  const nowMs = shortBars.at(-1).observedAtMs;

  const unavail = predictStockMovement({ symbol: 'AMD', horizon: '5d', bars: shortBars, nowMs });
  assert.equal(unavail.dataStatus, 'unavailable');
  assert.equal(unavail.action, 'SKIP');
  assert.equal(unavail.probUp, null);
  assert.equal(unavail.expectedReturnPct, null);
  assert.equal(unavail.coverageRatio, 0);

  // Stale bars: nowMs is 10 calendar days (~7 trading sessions) after last bar
  const fullBars = makeDailyBars('AMD', sessions, { drift: 0.004, closeNearHigh: true });
  const staleNowMs = fullBars.at(-1).observedAtMs + 10 * 86_400_000;
  const stalePred = predictStockMovement({ symbol: 'AMD', horizon: '5d', bars: fullBars, nowMs: staleNowMs });
  assert.equal(stalePred.dataStatus, 'stale');
  assert.equal(stalePred.action, 'SKIP');
  assert.equal(stalePred.suggestedPositionPct, 0);
  assert.notEqual(stalePred.decisionAt, stalePred.baselineObservedAt);

  // Missing volume, benchmark, and news -> honest null scores (never silently 0) & partial status
  const noVolBars = makeDailyBars('AMD', sessions, { withVolume: false });
  const partialPred = predictStockMovement({
    symbol: 'AMD',
    horizon: '5d',
    bars: noVolBars,
    benchmarkBars: [],
    news: [],
    nowMs: noVolBars.at(-1).observedAtMs,
  });
  assert.equal(partialPred.dataStatus, 'partial');
  assert.equal(partialPred.factors.find((f) => f.name === 'volume_flow').score, null);
  assert.equal(partialPred.factors.find((f) => f.name === 'relative_strength').score, null);
  assert.equal(partialPred.factors.find((f) => f.name === 'news_sentiment').score, null);
  assert.ok(partialPred.coverageRatio < 0.85);

  // Auto-trade order on stale bars must be rejected with 422
  await withDB(async (db) => {
    await ingestDailyBars(db, toIngestBars(fullBars), fullBars.at(-1).observedAtMs);
    await assert.rejects(
      () => placePaperOrder(db, { symbol: 'AMD', side: 'buy', notional_usd: 5000, source: 'auto_signal', nowMs: staleNowMs, fetchMissing: false }),
      (err) => err.status === 422 && /stale/i.test(err.message),
    );
  });
});

test('3. Paper order lifecycle: buy, add, partial sell, short, cover, risk caps, and zero stray equity rows on failure', async () => {
  await withDB(async (db) => {
    const nowMs = Date.parse('2026-10-15T19:00:00Z');
    await updateAccountSettings(db, { slippage_bps: 10, max_position_pct: 0.25, max_gross_exposure: 0.50 }, nowMs);

    // Rejected order (> 25% max position cap) must throw 422 and leave equity_history empty
    await assert.rejects(
      () => placePaperOrder(db, { symbol: 'NVDA', side: 'buy', notional_usd: 30_000, reference_price: 100, nowMs }),
      (err) => err.status === 422 && /max position cap/i.test(err.message),
    );
    const strayEq = await db.prepare('SELECT COUNT(*) AS n FROM trading_equity_history').first();
    assert.equal(strayEq.n, 0, 'Rejected order must not insert stray equity history snapshot');

    // Buy 100 shares @ $100 ref -> $100.10 fill (10 bps slippage)
    const buy1 = await placePaperOrder(db, { symbol: 'NVDA', side: 'buy', shares: 100, reference_price: 100, nowMs });
    assert.equal(buy1.order.fill_price, 100.1);
    assert.equal(buy1.order.slippage_usd, 10);

    // Add 100 shares @ $110 ref -> $110.11 fill; weighted avg = $105.105
    const buy2 = await placePaperOrder(db, { symbol: 'NVDA', side: 'buy', shares: 100, reference_price: 110, nowMs: nowMs + 60_000 });
    assert.equal(buy2.order.fill_price, 110.11);

    // Conflicting short while long must throw 409
    await assert.rejects(
      () => placePaperOrder(db, { symbol: 'NVDA', side: 'short', shares: 10, reference_price: 110, nowMs: nowMs + 120_000 }),
      (err) => err.status === 409,
    );

    // Partial sell 50 shares @ $120 ref -> $119.88 fill
    const sell1 = await placePaperOrder(db, { symbol: 'NVDA', side: 'sell', shares: 50, reference_price: 120, nowMs: nowMs + 180_000 });
    assert.ok(sell1.order.realized_pnl_usd > 700, `Expected positive realized PnL, got ${sell1.order.realized_pnl_usd}`);

    // Close remainder via closePaperPosition using mock fetcher
    const sell2 = await closePaperPosition(db, 'NVDA', {
      nowMs: nowMs + 240_000,
      fetchMissing: true,
      fetcher: async () => [{
        symbol: 'NVDA',
        session_date: '2026-10-15',
        open: 120,
        high: 121,
        low: 119,
        close: 120,
        volume: 1_000_000,
        observed_at: new Date(nowMs).toISOString(),
      }],
    });
    assert.equal(sell2.order.filled_shares, 150);

    // Open short 100 shares of TSLA @ $200 ref -> $199.80 fill (10 bps adverse)
    const short1 = await placePaperOrder(db, { symbol: 'TSLA', side: 'short', shares: 100, reference_price: 200, nowMs: nowMs + 300_000 });
    assert.equal(short1.order.fill_price, 199.8);
    // Cover @ $180 ref -> $180.18 fill -> realized profit = (199.80 - 180.18) * 100 = $1,962
    const cover1 = await placePaperOrder(db, { symbol: 'TSLA', side: 'cover', shares: 100, reference_price: 180, nowMs: nowMs + 360_000 });
    assert.equal(cover1.order.realized_pnl_usd, 1962);

    const port = await getTradingPortfolio(db, nowMs + 400_000);
    assert.equal(port.positions.length, 0);
    assert.equal(port.summary.closed_trades, 3);
    assert.equal(port.summary.win_rate_pct, 100);
    assert.ok(port.summary.equity_usd > 104_000, `Expected equity > $104k, got ${port.summary.equity_usd}`);
    assert.equal(port.summary.cash_usd, port.summary.equity_usd);
  });
});

test('4. Mark-to-market stop-loss/take-profit exits, drawdown circuit breaker, and online Exponentiated-Gradient weight update', async () => {
  await withDB(async (db) => {
    const sessions = makeSessions('2026-08-03', 65);
    const nvda = makeDailyBars('NVDA', sessions, { startPrice: 100, drift: 0.004, waveAmp: 0.005, closeNearHigh: true });
    const spy = makeDailyBars('SPY', sessions, { startPrice: 500, drift: 0.0005, waveAmp: 0.003 });

    // Ingest first 55 sessions and generate a persisted prediction
    const entryMs = nvda[54].observedAtMs;
    await ingestDailyBars(db, toIngestBars(nvda.slice(0, 55)), entryMs);
    await ingestDailyBars(db, toIngestBars(spy.slice(0, 55)), entryMs);

    const pred = await predictForSymbol(db, 'NVDA', { horizon: '5d', nowMs: entryMs, readOnly: false, fetchMissing: false });
    assert.equal(pred.stored, true);
    assert.ok(pred.stopLossPrice !== null && pred.takeProfitPrice !== null);

    const weightsBefore = (await loadFactorWeights(db, '5d')).weights;

    // Open long position within default 10% max position cap
    const entryClose = nvda[54].close;
    await placePaperOrder(db, {
      symbol: 'NVDA',
      side: 'buy',
      notional_usd: 9_000,
      reference_price: entryClose,
      stop_loss_price: entryClose * 0.96,
      take_profit_price: entryClose * 1.05,
      target_exit_session: pred.targetSession,
      source: 'auto_signal',
      prediction_id: pred.id,
      nowMs: entryMs,
    });

    // Ingest next 6 sessions where the last session spikes above take-profit
    const laterBars = nvda.slice(55, 61).map((b, idx, arr) => (
      idx === arr.length - 1
        ? { ...b, high: entryClose * 1.08, close: entryClose * 1.07 }
        : b
    ));
    const settleMs = laterBars.at(-1).observedAtMs;
    await ingestDailyBars(db, toIngestBars(laterBars), settleMs);

    const mark = await markPortfolioAndSettle(db, { nowMs: settleMs, fetchMissing: false });
    assert.equal(mark.triggered_exits.length, 1);
    assert.match(mark.triggered_exits[0].reason, /Take-profit triggered/i);
    assert.ok(mark.triggered_exits[0].realizedPnlUsd > 0);

    // Prediction matured (5 trading sessions elapsed) and online factor weights shifted
    assert.equal(mark.settled_predictions.length, 1);
    assert.equal(mark.settled_predictions[0].symbol, 'NVDA');
    assert.ok(mark.settled_predictions[0].actualReturnPct > 0);
    const weightsAfter = await loadFactorWeights(db, '5d');
    assert.equal(weightsAfter.settledCount, 1);
    assert.notDeepEqual(weightsAfter.weights, weightsBefore, 'Exponentiated-Gradient weights must adapt upon settlement');

    // Trigger daily loss circuit breaker: lose >3% in one session -> account halts and blocks auto_signal
    await updateAccountSettings(db, { max_position_pct: 0.25 }, settleMs + 30_000);
    await placePaperOrder(db, { symbol: 'TSLA', side: 'buy', notional_usd: 19_000, reference_price: 200, nowMs: settleMs + 60_000 });
    await placePaperOrder(db, { symbol: 'TSLA', side: 'sell', reference_price: 150, nowMs: settleMs + 120_000 });
    const mark2 = await markPortfolioAndSettle(db, { nowMs: settleMs + 180_000, fetchMissing: false });
    assert.equal(mark2.halted, true);
    assert.match(mark2.halt_reason, /daily limit/i);

    await assert.rejects(
      () => placePaperOrder(db, { symbol: 'SPY', side: 'buy', notional_usd: 5000, reference_price: 500, source: 'auto_signal', nowMs: settleMs + 240_000 }),
      (err) => err.status === 409 && /halted/i.test(err.message),
    );
  });
});

test('5. Walk-forward backtest: slippage monotonicity, metrics completeness, and online weight adaptation', () => {
  const sessions = makeSessions('2026-01-05', 160);
  const bars = makeDailyBars('QQQ', sessions, { startPrice: 450, drift: 0.0015, waveAmp: 0.014, wavePeriod: 18, closeNearHigh: true });
  const spy = makeDailyBars('SPY', sessions, { startPrice: 520, drift: 0.0006, waveAmp: 0.006, wavePeriod: 20 });

  const lowSlip = runWalkForwardBacktest({ symbol: 'QQQ', bars, benchmarkBars: spy, horizon: '5d', slippageBps: 2, warmupSessions: 40 });
  const highSlip = runWalkForwardBacktest({ symbol: 'QQQ', bars, benchmarkBars: spy, horizon: '5d', slippageBps: 45, warmupSessions: 40 });

  assert.equal(lowSlip.sessionsEvaluated, 120);
  assert.ok(lowSlip.totalTrades > 0, 'Expected at least 1 walk-forward trade');
  assert.ok(highSlip.finalEquityUsd < lowSlip.finalEquityUsd, 'Higher slippage must strictly reduce final equity');
  assert.ok(Number.isFinite(lowSlip.sharpeRatio));
  assert.ok(Number.isFinite(lowSlip.sortinoRatio));
  assert.ok(lowSlip.maxDrawdownPct <= 0);
  assert.ok(lowSlip.predictionStats.evaluated > 50);
  assert.ok(lowSlip.predictionStats.brierScore !== null && lowSlip.predictionStats.brierScore >= 0 && lowSlip.predictionStats.brierScore <= 1);
  assert.notDeepEqual(lowSlip.finalWeights, defaultFactorWeights('5d'));

  // Verify Exponentiated-Gradient weight update keeps weights normalized to 1
  const upd = updateFactorWeights(defaultFactorWeights('5d'), [
    { name: 'trend_momentum', label: 'Trend', score: 0.8, weight: 0.24, contribution: 0.192, detail: '' },
    { name: 'mean_reversion', label: 'MR', score: -0.6, weight: 0.18, contribution: -0.108, detail: '' },
  ], 3.5);
  const sum = Object.values(upd).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 0.01);
  assert.ok(upd.trend_momentum > defaultFactorWeights('5d').trend_momentum);
  assert.ok(upd.mean_reversion < defaultFactorWeights('5d').mean_reversion);
});

test('6. HTTP routes, writer auth gating, strict read-only GETs, and Ask AI / MCP data tools', async () => {
  assert.equal(isTradingWriterRoute('/v1/trading/bars', 'POST'), true);
  assert.equal(isTradingWriterRoute('/v1/trading/portfolio', 'GET'), false);
  assert.equal(isTradingWriterRoute('/v1/trading/predict', 'GET'), false);
  assert.equal(isTradingWriterRoute('/v1/trading/orders', 'POST'), false);
  assert.equal(isTradingWriterRoute('/v1/trading/backtest', 'POST'), false);

  await withDB(async (db) => {
    const req = async (method, path, body) => {
      const url = new URL(`https://newswire.test${path}`);
      const r = new Request(url, {
        method,
        ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const res = await handleTradingRoute(r, url.pathname, url, db, async (rq) => rq.json());
      assert.ok(res, `Expected response for ${method} ${path}`);
      return { status: res.status, data: await res.json() };
    };

    // Strict read-only GETs on a brand new empty DB must create ZERO rows in any trading table
    const p0 = await req('GET', '/v1/trading/portfolio');
    assert.equal(p0.status, 200);
    assert.equal(p0.data.summary.equity_usd, 100000);
    const pred0 = await req('GET', '/v1/trading/predict?symbol=NVDA&horizon=5d&fetch=0');
    assert.equal(pred0.status, 200);
    assert.equal(pred0.data.dataStatus, 'unavailable');
    const sig0 = await req('GET', '/v1/trading/signals?symbols=NVDA,SPY&fetch=0');
    assert.equal(sig0.status, 200);
    assert.equal(sig0.data.scanned, 2);

    const accCount = await db.prepare('SELECT COUNT(*) AS n FROM trading_accounts').first();
    const predCount = await db.prepare('SELECT COUNT(*) AS n FROM trading_predictions').first();
    assert.equal(accCount.n, 0, 'GET /v1/trading/portfolio must not insert default account');
    assert.equal(predCount.n, 0, 'GET /v1/trading/predict must not write predictions');

    // Seed bars via POST /v1/trading/bars
    const sessions = makeSessions('2026-09-01', 75);
    const nvda = makeDailyBars('NVDA', sessions, { startPrice: 130, drift: 0.003, closeNearHigh: true });
    const spy = makeDailyBars('SPY', sessions, { startPrice: 540, drift: 0.0005 });
    const ing = await req('POST', '/v1/trading/bars', { bars: [...toIngestBars(nvda), ...toIngestBars(spy)] });
    assert.equal(ing.status, 201);
    assert.equal(ing.data.inserted, 150);

    // Walk-forward backtest via POST /v1/trading/backtest
    const bt = await req('POST', '/v1/trading/backtest', { symbol: 'NVDA', horizon: '5d', fetch: false });
    assert.equal(bt.status, 200);
    assert.equal(bt.data.symbol, 'NVDA');
    assert.ok(bt.data.equityCurve.length > 20);

    // Auto-scan + paper order + close + reset via HTTP
    const ord = await req('POST', '/v1/trading/orders', { symbol: 'NVDA', side: 'buy', notional_usd: 10000, reference_price: 150, fetchMissing: false });
    assert.equal(ord.status, 201);
    assert.equal(ord.data.order.symbol, 'NVDA');

    // Data/MCP tools read-only smoke check
    const toolPred = await runTool('stock_prediction', { symbol: 'NVDA', horizon: '5d' }, { DB: db });
    assert.match(toolPred.title, /NVDA 5d movement forecast/);
    assert.match(toolPred.text, /Factor breakdown:/);

    const toolPort = await runTool('paper_portfolio', {}, { DB: db });
    assert.match(toolPort.title, /paper portfolio/i);
    assert.match(toolPort.text, /NVDA \(LONG\)/);

    const reset = await req('POST', '/v1/trading/reset', { starting_cash_usd: 50000 });
    assert.equal(reset.status, 200);
    assert.equal(reset.data.account.cash_usd, 50000);

    // Direct engine smoke for scanTradingSignals + runAutoTradeCycle + runSymbolBacktest
    const nowMs = nvda.at(-1).observedAtMs;
    const scan = await scanTradingSignals(db, { symbols: ['NVDA', 'SPY'], horizon: '5d', nowMs, fetchMissing: false });
    assert.equal(scan.scanned, 2);
    const cycle = await runAutoTradeCycle(db, { symbols: ['NVDA', 'SPY'], horizon: '5d', nowMs, autoTrade: true, fetchMissing: false });
    assert.equal(cycle.scanned, 2);
    const symBt = await runSymbolBacktest(db, { symbol: 'NVDA', horizon: '5d', nowMs, fetchMissing: false });
    assert.ok(symBt.sessionsEvaluated > 20);
  });
});

test('7. Portfolio risk engine: VaR/CVaR ordering, partial coverage, missing SPY honesty, staleness, correlation & concentration warnings', () => {
  const sessions = makeSessions('2026-06-01', 65);
  const spy = makeDailyBars('SPY', sessions, { startPrice: 500, drift: 0.0005, waveAmp: 0.012, wavePeriod: 11 });
  // NVDA and AMD track the same wave strongly (high positive correlation) while GLD moves inversely
  const nvda = makeDailyBars('NVDA', sessions, { startPrice: 120, drift: 0.001, waveAmp: 0.024, wavePeriod: 11 });
  const amd = makeDailyBars('AMD', sessions, { startPrice: 140, drift: 0.0008, waveAmp: 0.022, wavePeriod: 11 });
  const thin = makeDailyBars('NEWCO', sessions.slice(-6), { startPrice: 50, drift: 0.001 });
  const nowMs = spy.at(-1).observedAtMs + 60_000;

  // Empty portfolio -> status 'empty', null risk numbers
  const empty = computePortfolioRisk({ equityUsd: 100_000, positions: [], barsBySymbol: {}, spyBars: spy, nowMs });
  assert.equal(empty.status, 'empty');
  assert.equal(empty.metrics.var_95_1d_usd, null);

  // Insufficient aligned history -> status 'unavailable', never 0% vol
  const unavail = computePortfolioRisk({
    equityUsd: 100_000,
    positions: [{ symbol: 'NEWCO', side: 'long', shares: 100, lastPrice: 50, marketValueUsd: 5000 }],
    barsBySymbol: { NEWCO: thin },
    spyBars: spy,
    nowMs,
  });
  assert.equal(unavail.status, 'unavailable');
  assert.equal(unavail.metrics.annualized_vol_pct, null);
  assert.deepEqual(unavail.excluded_symbols, ['NEWCO']);

  // Full + partial coverage with high correlation & concentration
  const partial = computePortfolioRisk({
    equityUsd: 100_000,
    positions: [
      { symbol: 'NVDA', side: 'long', shares: 250, lastPrice: 120, marketValueUsd: 30_000 },
      { symbol: 'AMD', side: 'long', shares: 70, lastPrice: 140, marketValueUsd: 9_800 },
      { symbol: 'NEWCO', side: 'long', shares: 100, lastPrice: 50, marketValueUsd: 5_000 },
    ],
    barsBySymbol: { NVDA: nvda, AMD: amd, NEWCO: thin },
    spyBars: spy,
    nowMs,
  });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.stale, false);
  assert.deepEqual(partial.excluded_symbols, ['NEWCO']);
  assert.equal(partial.covered_gross_usd, 39_800);
  assert.ok(partial.metrics.var_95_1d_usd > 0);
  assert.ok(partial.metrics.cvar_95_1d_usd >= partial.metrics.var_95_1d_usd, 'CVaR95 must be >= VaR95');
  assert.ok(partial.metrics.var_99_1d_usd >= partial.metrics.var_95_1d_usd, 'VaR99 must be >= VaR95');
  assert.ok(partial.metrics.var_95_5d_usd >= partial.metrics.var_95_1d_usd * 2.2);
  assert.ok(partial.metrics.portfolio_beta_spy !== null && partial.metrics.portfolio_beta_spy > 0.3);
  assert.equal(partial.stress_scenarios.length, 4);
  assert.ok(partial.stress_scenarios.find((s) => s.id === 'crash_10').estimatedPnlUsd < 0);
  assert.ok(partial.correlations.some((c) => c.a === 'NVDA' && c.b === 'AMD' && c.warning && c.correlation > 0.9));
  assert.ok(partial.warnings.some((w) => /concentration risk/i.test(w)));
  assert.ok(partial.warnings.some((w) => /High correlation/i.test(w)));
  assert.ok(partial.warnings.some((w) => /Excluded NEWCO/i.test(w)));
  assert.equal(partial.positions.find((p) => p.symbol === 'NEWCO').included, false);

  // Missing SPY benchmark -> beta null, stress_scenarios empty (never silently beta=1.0)
  const noSpy = computePortfolioRisk({
    equityUsd: 100_000,
    positions: [{ symbol: 'NVDA', side: 'long', shares: 100, lastPrice: 120, marketValueUsd: 12_000 }],
    barsBySymbol: { NVDA: nvda },
    spyBars: [],
    nowMs,
  });
  assert.equal(noSpy.status, 'ok');
  assert.equal(noSpy.metrics.portfolio_beta_spy, null);
  assert.equal(noSpy.stress_scenarios.length, 0);
  assert.ok(noSpy.warnings.some((w) => /SPY benchmark history unavailable/i.test(w)));

  // Stale stored bars (>7 days behind nowMs) -> stale: true, status 'stale', warning surfaced
  const stale = computePortfolioRisk({
    equityUsd: 100_000,
    positions: [{ symbol: 'NVDA', side: 'long', shares: 100, lastPrice: 120, marketValueUsd: 12_000 }],
    barsBySymbol: { NVDA: nvda },
    spyBars: spy,
    nowMs: nowMs + 14 * 86_400_000,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.status, 'stale');
  assert.ok(stale.warnings.some((w) => /old/i.test(w)));
});

test('8. News-to-Price event study: strictly causal baseline, positive vs negative abnormal returns, missing SPY honesty, and read-only routes/tools', async () => {
  const sessions = makeSessions('2026-07-01', 45);
  // Flat SPY benchmark
  const spy = makeDailyBars('SPY', sessions, { startPrice: 500, drift: 0, waveAmp: 0 });
  // Construct NVDA series: +5% jump on session 11 (after positive story arrives after session 10 close)
  // and -6% drop on session 26 (after negative story arrives after session 25 close)
  const nvda = sessions.map((sessionDate, i) => {
    let close = 100;
    if (i >= 11 && i < 26) close = 105;
    if (i >= 26) close = 98.7; // -6% from 105
    const observedAtMs = Date.parse(`${sessionDate}T21:00:00Z`);
    return { symbol: 'NVDA', sessionDate, open: close, high: close * 1.01, low: close * 0.99, close, volume: 2_000_000, observedAtMs };
  });
  const nowMs = nvda.at(-1).observedAtMs + 60_000;

  // Story 1: published before close on session 10, but RECEIVED after session 10 close -> causal eventMs = max(pub, rec) uses session 10 as baseline!
  const posStory = {
    id: 'st-pos-1',
    title: 'NVDA beats estimates and raises guidance on strong demand',
    summary: 'Record revenue quarter.',
    source: 'Reuters',
    category: 'markets',
    priority: 'breaking',
    publishedAtMs: Date.parse(`${sessions[10]}T19:00:00Z`),
    receivedAtMs: Date.parse(`${sessions[10]}T21:30:00Z`),
    tickers: ['NVDA'],
  };
  const negStory = {
    id: 'st-neg-1',
    title: 'NVDA faces export ban warning and investigation',
    summary: 'Cuts guidance.',
    source: 'Reuters',
    category: 'markets',
    priority: 'urgent',
    publishedAtMs: Date.parse(`${sessions[25]}T21:15:00Z`),
    receivedAtMs: Date.parse(`${sessions[25]}T21:16:00Z`),
    tickers: ['NVDA'],
  };
  // Future story after nowMs must be ignored
  const futureStory = {
    id: 'st-fut',
    title: 'NVDA surge tomorrow',
    summary: '',
    source: 'Reuters',
    category: 'markets',
    priority: 'normal',
    publishedAtMs: nowMs + 3_600_000,
    receivedAtMs: nowMs + 3_600_000,
    tickers: ['NVDA'],
  };

  const study = computeNewsEventStudy({
    stories: [posStory, negStory, futureStory],
    barsBySymbol: { NVDA: nvda },
    spyBars: spy,
    symbol: 'NVDA',
    nowMs,
  });
  assert.equal(study.matched_events, 2);
  assert.equal(study.benchmark_available, true);
  assert.equal(study.status, 'partial'); // <5 matched events -> honest partial
  const posGroup = study.by_sentiment.find((g) => g.key === 'positive');
  const negGroup = study.by_sentiment.find((g) => g.key === 'negative');
  assert.equal(posGroup.h1d.meanAbnormalPct, 5);
  assert.equal(negGroup.h1d.meanAbnormalPct, -6);
  // Check baselineDate on posStory was sessions[10] (strictly before receivedAtMs 21:30Z)
  assert.equal(study.recent_events.find((e) => e.storyId === 'st-pos-1').baselineDate, sessions[10]);

  // Missing SPY bars -> abnormal returns must be null (NEVER silently 0% benchmark!), while meanRawPct still populates
  const noSpyStudy = computeNewsEventStudy({
    stories: [posStory, negStory],
    barsBySymbol: { NVDA: nvda },
    spyBars: [],
    symbol: 'NVDA',
    nowMs,
  });
  assert.equal(noSpyStudy.benchmark_available, false);
  assert.equal(noSpyStudy.status, 'partial');
  assert.match(noSpyStudy.reason, /SPY benchmark bars missing/i);
  const posNoSpy = noSpyStudy.by_sentiment.find((g) => g.key === 'positive');
  assert.equal(posNoSpy.h1d.meanAbnormalPct, null);
  assert.equal(posNoSpy.h1d.meanRawPct, 5);

  // Full DB + HTTP route + Ask AI tool read-only smoke test
  await withDB(async (db) => {
    const req = async (method, path) => {
      const url = new URL(`https://newswire.test${path}`);
      const r = new Request(url, { method });
      const res = await handleTradingRoute(r, url.pathname, url, db, async (rq) => rq.json());
      assert.ok(res);
      return { status: res.status, data: await res.json() };
    };
    assert.equal(isTradingWriterRoute('/v1/trading/risk', 'GET'), false);
    assert.equal(isTradingWriterRoute('/v1/trading/event-study', 'GET'), false);

    // Empty DB GETs must stay strictly read-only
    const r0 = await req('GET', '/v1/trading/risk');
    assert.equal(r0.status, 200);
    assert.equal(r0.data.status, 'empty');
    const es0 = await req('GET', '/v1/trading/event-study?symbol=NVDA&days=180');
    assert.equal(es0.status, 200);
    assert.equal(es0.data.status, 'unavailable');
    const accCount = await db.prepare('SELECT COUNT(*) AS n FROM trading_accounts').first();
    assert.equal(accCount.n, 0, 'GET /v1/trading/risk must not create account row');

    // Seed bars + open paper position + recent tagged story, then verify DB risk & event-study + MCP tools
    const recentSessions = makeSessions('2026-10-01', 45);
    const recentSpy = makeDailyBars('SPY', recentSessions, { startPrice: 540, drift: 0.0005, waveAmp: 0.01 });
    const recentNvda = makeDailyBars('NVDA', recentSessions, { startPrice: 130, drift: 0.002, waveAmp: 0.02 });
    const seedNow = recentNvda.at(-1).observedAtMs;
    await ingestDailyBars(db, [...toIngestBars(recentSpy), ...toIngestBars(recentNvda)], seedNow);
    await placePaperOrder(db, { symbol: 'NVDA', side: 'buy', notional_usd: 9_000, reference_price: recentNvda.at(-1).close, nowMs: seedNow });
    await db.prepare(
      `INSERT INTO stories (id, external_id, title, summary, body, url, source, category, priority, published_at, received_at, tickers, tags, agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      'ev-1',
      'ext-ev-1',
      'NVDA beats revenue target on strong AI demand',
      'Upgrade follows earnings beat.',
      'Full earnings dispatch.',
      'https://example.com/nvda-ev1',
      'Reuters',
      'markets',
      'urgent',
      new Date(recentNvda[15].observedAtMs + 1_800_000).toISOString(),
      new Date(recentNvda[15].observedAtMs + 1_800_000).toISOString(),
      JSON.stringify(['NVDA']),
      JSON.stringify(['earnings']),
      'test-agent',
    ).run();

    const riskDb = await getTradingRisk(db, seedNow + 60_000);
    assert.equal(riskDb.status, 'ok');
    assert.ok(riskDb.metrics.var_95_1d_usd > 0);
    const esDb = await getNewsEventStudy(db, { symbol: 'NVDA', days: 180, nowMs: seedNow + 60_000 });
    assert.equal(esDb.matched_events, 1);

    const toolRisk = await runTool('portfolio_risk', {}, { DB: db });
    assert.match(toolRisk.title, /risk & stress report/i);
    assert.match(toolRisk.text, /1d VaR \(95%\)/);
    const toolStudy = await runTool('news_event_study', { symbol: 'NVDA', days: 180 }, { DB: db });
    assert.match(toolStudy.title, /NVDA news-to-price event study/i);
  });
});

test('9. Multi-symbol walk-forward portfolio backtester: zero look-ahead, slippage monotonicity, excluded symbols, concurrent cap & HTTP route', async () => {
  const sessions = makeSessions('2026-01-05', 140);
  const spy = makeDailyBars('SPY', sessions, { startPrice: 520, drift: 0.0005, waveAmp: 0.006, wavePeriod: 20 });
  const nvda = makeDailyBars('NVDA', sessions, { startPrice: 120, drift: 0.0022, waveAmp: 0.015, wavePeriod: 16, closeNearHigh: true });
  const amd = makeDailyBars('AMD', sessions, { startPrice: 140, drift: 0.0016, waveAmp: 0.014, wavePeriod: 19, closeNearHigh: true });
  const tsla = makeDailyBars('TSLA', sessions, { startPrice: 280, drift: -0.0012, waveAmp: 0.018, wavePeriod: 14 });
  const thin = makeDailyBars('THIN', sessions.slice(-10), { startPrice: 50, drift: 0.001 });

  const lowSlip = runPortfolioBacktest({
    symbols: ['NVDA', 'AMD', 'TSLA', 'THIN'],
    barsBySymbol: { NVDA: nvda, AMD: amd, TSLA: tsla, THIN: thin },
    benchmarkBars: spy,
    horizon: '5d',
    slippageBps: 2,
    maxConcurrentPositions: 2,
    warmupSessions: 40,
  });
  const highSlip = runPortfolioBacktest({
    symbols: ['NVDA', 'AMD', 'TSLA', 'THIN'],
    barsBySymbol: { NVDA: nvda, AMD: amd, TSLA: tsla, THIN: thin },
    benchmarkBars: spy,
    horizon: '5d',
    slippageBps: 40,
    maxConcurrentPositions: 2,
    warmupSessions: 40,
  });

  assert.deepEqual(lowSlip.symbols, ['NVDA', 'AMD', 'TSLA']);
  assert.deepEqual(lowSlip.excludedSymbols, ['THIN']);
  assert.equal(lowSlip.sessionsEvaluated, 100);
  assert.ok(lowSlip.totalTrades > 0, 'Expected multi-symbol portfolio trades');
  assert.ok(highSlip.finalEquityUsd < lowSlip.finalEquityUsd, 'Higher slippage must strictly reduce portfolio equity');
  assert.ok(lowSlip.equityCurve.every((p) => p.openPositions <= 2), 'Concurrent open positions must never exceed maxConcurrentPositions');
  assert.equal(lowSlip.symbolAttribution.length, 3);
  assert.ok(Number.isFinite(lowSlip.sharpeRatio) && Number.isFinite(lowSlip.sortinoRatio));

  // Strict PIT zero-look-ahead test: mutating prices AFTER session 90 must leave equityCurve[0..49] bit-for-bit identical!
  const mutatedNvda = nvda.map((b, i) => (i >= 95 ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b));
  const mutatedRun = runPortfolioBacktest({
    symbols: ['NVDA', 'AMD', 'TSLA'],
    barsBySymbol: { NVDA: mutatedNvda, AMD: amd, TSLA: tsla },
    benchmarkBars: spy,
    horizon: '5d',
    slippageBps: 2,
    maxConcurrentPositions: 2,
    warmupSessions: 40,
  });
  for (let i = 0; i < 50; i++) {
    assert.equal(mutatedRun.equityCurve[i].equity, lowSlip.equityCurve[i].equity, `Future mutation leaked into session idx ${i}`);
  }

  // HTTP POST /v1/trading/portfolio-backtest end-to-end check
  await withDB(async (db) => {
    const seedNow = nvda.at(-1).observedAtMs;
    await ingestDailyBars(db, [...toIngestBars(spy), ...toIngestBars(nvda), ...toIngestBars(amd)], seedNow);
    const url = new URL('https://newswire.test/v1/trading/portfolio-backtest');
    const req = new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbols: ['NVDA', 'AMD'], horizon: '5d', slippage_bps: 5, allow_short: true }),
    });
    const res = await handleTradingRoute(req, url.pathname, url, db, async (r) => r.json());
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.symbols, ['NVDA', 'AMD']);
    assert.ok(data.equityCurve.length > 50);
    assert.equal(data.symbolAttribution.length, 2);
  });
});


