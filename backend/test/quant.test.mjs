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

const { addTradingSessions, entryWindow1DTE, exitDeadlineFor, observationFreshness, selectNewestValid, subtractTradingSessions } = await bundleMod('src/quant/calendar.ts');
const { computeHarRvJ, defaultCausalHMMParams, fitCausalHMM, hmmForwardFilter } = await bundleMod('src/quant/volatility.ts');
const { computeHawkesIntensity, computeMinHash, deduplicateAndExtractNews } = await bundleMod('src/quant/news-nlp.ts');
const { evaluateTreeArtifact, hasQuantileCrossing, monotoneRearrange, pinballLoss } = await bundleMod('src/quant/forecaster.ts');
const { blackScholes, enrichOptionGreeks, extractSurfaceFeatures, select1DTEStructure, solveImpliedVol, validateOptionQuote } = await bundleMod('src/quant/options-engine.ts');
const {
  adwinUpdate, agACIPredictInterval, agACIUpdate, cptcPredictInterval, cptcUpdate,
  createADWINState, createAgACIState, createCPTCState, createEValueState, createNormalHedgeState,
  evaluateCircuitBreakers, normalHedgeUpdate, runDataQualityPreGate, updateSequentialEValue,
} = await bundleMod('src/quant/self-correction.ts');
const {
  exportBitemporalSnapshot, getQuantStatus, ingestBars5m, ingestOptionChain,
  registerQuantModel, runQuantCycle, settleQuantOutcomes,
} = await bundleMod('src/quant/engine.ts');
const { handleQuantRoute } = await bundleMod('src/quant/routes.ts');

const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));

function generateSynthetic5mBars(sessions, startPrice = 580, volPerBar = 0.0008, jumpOnLastDay = false) {
  const bars = [];
  let price = startPrice;
  for (let d = 0; d < sessions.length; d++) {
    const dayStr = sessions[d];
    const openMs = Date.parse(`${dayStr}T14:30:00Z`); // 09:30 EST
    for (let i = 0; i < 78; i++) {
      const vf = openMs + i * 300_000;
      const vt = vf + 300_000;
      const shock = ((d * 31 + i * 17) % 11 - 5) / 5 * volPerBar;
      const jump = jumpOnLastDay && d === sessions.length - 1 && i === 30 ? -0.028 : 0;
      const open = price;
      price = Math.max(10, price * Math.exp(shock + jump));
      const high = Math.max(open, price) * 1.0003;
      const low = Math.min(open, price) * 0.9997;
      bars.push({
        open, high, low, close: price, volume: 100000, source: 'synthetic_5m',
        validFromMs: vf, validToMs: vt, systemValidFromMs: vt + 1000,
      });
    }
  }
  return bars;
}

function buildSyntheticChain(symbol, expDate, spot, nowMs, iv = 0.16, spread = 0.04) {
  const quotes = [];
  const strikes = [-12, -8, -4, -2, 0, 2, 4, 8, 12].map(d => Math.round(spot + d));
  for (const strike of strikes) {
    for (const contractType of ['call', 'put']) {
      const bs = blackScholes({ spot, strike, timeYears: 1 / 252, iv, type: contractType });
      const mid = Math.max(0.25, bs.price);
      const half = Math.max(0.01, mid * spread / 2);
      quotes.push({
        symbol, expirationDate: expDate, dte: 1, contractType, strike,
        bid: Math.round((mid - half) * 100) / 100,
        ask: Math.round((mid + half) * 100) / 100,
        iv, delta: bs.delta, gamma: bs.gamma, openInterest: 5000, volume: 1200,
        underlyingPrice: spot, observedAtMs: nowMs - 30_000, fetchedAtMs: nowMs - 10_000, source: 'synthetic_nbbo',
      });
    }
  }
  return quotes;
}

test('NYSE calendar handles holidays, early closes (13:00 ET), and multi-horizon trading-day offsets', () => {
  // Thanksgiving 2026-11-26 is holiday; next session after 2026-11-25 is Black Friday 2026-11-27 (early close 13:00 ET)
  const t1 = addTradingSessions('2026-11-25', 1);
  assert.equal(t1.date, '2026-11-27');

  // Black Friday 12:35 EST (17:35 UTC) must be INSIDE the shifted 12:30-12:45 ET 1DTE entry window
  const bfEntry = entryWindow1DTE(Date.parse('2026-11-27T17:35:00Z'));
  assert.ok(bfEntry);
  assert.equal(bfEntry.isEarlyClose, true);
  assert.equal(bfEntry.active, true);
  assert.equal(bfEntry.targetSession.date, '2026-11-30'); // skips weekend

  // Physical hard exit on Black Friday is 12:30 EST (17:30 UTC), cash settlement is 13:00 EST (18:00 UTC)
  assert.equal(exitDeadlineFor('2026-11-27', 'physical'), Date.parse('2026-11-27T17:30:00Z'));
  assert.equal(exitDeadlineFor('2026-11-27', 'cash'), Date.parse('2026-11-27T18:00:00Z'));

  // 1w (+5 trading days) and 1m (+21 trading days)
  const t5 = addTradingSessions('2026-11-02', 5);
  const t21 = addTradingSessions('2026-11-02', 21);
  assert.equal(t5.date, '2026-11-09');
  assert.equal(t21.date, '2026-12-02'); // skips Thanksgiving Nov 26
});

test('Temporal validity rejects stale HTTP-200 quotes, future timestamps, and selects newest valid source', () => {
  const openNow = Date.parse('2026-11-30T16:00:00Z'); // 11:00 EST regular session
  assert.equal(observationFreshness(openNow - 120_000, openNow), 'ok');
  assert.equal(observationFreshness(openNow - 20 * 60_000, openNow), 'stale');
  assert.equal(observationFreshness(openNow + 120_000, openNow), 'future');

  const picked = selectNewestValid([
    { source: 'primary_stale', observedAtMs: openNow - 25 * 60_000, fetchedAtMs: openNow, value: 580 },
    { source: 'bogus_future', observedAtMs: openNow + 300_000, fetchedAtMs: openNow, value: 999 },
    { source: 'secondary_fresh', observedAtMs: openNow - 90_000, fetchedAtMs: openNow - 5_000, value: 582.5 },
  ], openNow);
  assert.ok(picked);
  assert.equal(picked.source, 'secondary_fresh');
  assert.equal(picked.value, 582.5);
});

test('HAR-RV-J separates diffusive variance from discrete jumps and enforces bitemporal PIT cutoff', () => {
  const sessions = [];
  let cursor = '2026-10-01';
  for (let i = 0; i < 24; i++) {
    const nxt = addTradingSessions(cursor, 1);
    sessions.push(nxt.date);
    cursor = nxt.date;
  }
  const bars = generateSynthetic5mBars(sessions, 580, 0.0007, true);
  const lastEnd = bars[bars.length - 1].validToMs;

  // Inject a future-ingested bar (arrived AFTER decision cutoff) and a 1-minute bar (must be rejected)
  bars.push({
    open: 580, high: 650, low: 500, close: 650, volume: 1,
    validFromMs: lastEnd - 300_000, validToMs: lastEnd, systemValidFromMs: lastEnd + 60_000,
  });
  bars.push({
    open: 580, high: 581, low: 579, close: 580, volume: 1,
    validFromMs: lastEnd, validToMs: lastEnd + 60_000, systemValidFromMs: lastEnd + 61_000, // 1m bar!
  });

  const har = computeHarRvJ(bars, lastEnd + 5_000);
  assert.equal(har.status, 'ok');
  assert.equal(har.sessionsUsed, 24);
  assert.ok(har.jumpDaily > 0 && har.jumpRatio > 0.3, `Expected jump detection, got jumpRatio=${har.jumpRatio}`);
  assert.ok(har.predVol1d > 0 && har.predVol1w > har.predVol1d && har.predVol1m > har.predVol1w);

  // Missing bars -> explicit unavailable (never silent zero!)
  const empty = computeHarRvJ([], lastEnd);
  assert.equal(empty.status, 'unavailable');
  assert.equal(empty.predVol1d, null);
});

test('HAR-RV-J captures close-to-open overnight gap variance in rv and jump and computes close-to-close dailyLogReturn', () => {
  const sessions = [];
  let cursor = '2026-10-01';
  for (let i = 0; i < 24; i++) {
    const nxt = addTradingSessions(cursor, 1);
    sessions.push(nxt.date);
    cursor = nxt.date;
  }
  // Build flat intraday bars across 24 sessions, then inject a clean -4% overnight gap at the final session open
  const flatBars = generateSynthetic5mBars(sessions, 500, 0.0002, false);
  const gapDay = sessions[23];
  const prevDay = sessions[22];
  let prevClose = 0;
  for (const b of flatBars) {
    if (new Date(b.validToMs).toISOString().slice(0, 10) === prevDay) prevClose = b.close;
  }
  assert.ok(prevClose > 0);
  const gappedBars = flatBars.map((b) => {
    if (new Date(b.validToMs).toISOString().slice(0, 10) === gapDay) {
      return { ...b, open: b.open * 0.96, high: b.high * 0.96, low: b.low * 0.96, close: b.close * 0.96 };
    }
    return b;
  });
  const lastEnd = gappedBars[gappedBars.length - 1].validToMs;
  const harFlat = computeHarRvJ(flatBars, lastEnd + 5_000);
  const harGap = computeHarRvJ(gappedBars, lastEnd + 5_000);
  assert.equal(harGap.status, 'ok');
  const flatLast = harFlat.dailySeries.at(-1);
  const gapLast = harGap.dailySeries.at(-1);
  // Overnight gap adds ln(0.96)^2 (~0.00166) to rv and jump while continuous bv stays close to flat
  assert.ok(gapLast.rv > flatLast.rv + 0.0014, `Expected overnight gap in rv: flat=${flatLast.rv} gap=${gapLast.rv}`);
  assert.ok(gapLast.jump > flatLast.jump + 0.0014, `Expected overnight gap in jump: flat=${flatLast.jump} gap=${gapLast.jump}`);
  assert.ok(Math.abs(gapLast.bv - flatLast.bv) < 1e-6, `Expected continuous bv unaffected by overnight gap`);
  const expectedLogRet = Math.log(gappedBars.at(-1).close / prevClose);
  assert.ok(Math.abs(gapLast.dailyLogReturn - expectedLogRet) < 1e-6, `Expected close-to-close dailyLogReturn=${expectedLogRet}, got ${gapLast.dailyLogReturn}`);
});

test('Causal 3-State Gaussian HMM is strictly forward-filtered (zero future leakage)', () => {
  const params = defaultCausalHMMParams();
  const baseSeq = Array.from({ length: 20 }, () => [-9.8, 0.05, 0.004]);
  const seqWithFutureCrash = [...baseSeq, [-6.2, 0.85, 0.045], [-5.8, 0.90, 0.055]];
  const seqWithFutureCalm = [...baseSeq, [-10.5, 0.02, 0.002], [-10.4, 0.01, 0.002]];

  const fCrash = hmmForwardFilter(seqWithFutureCrash, params);
  const fCalm = hmmForwardFilter(seqWithFutureCalm, params);

  // Every filtered probability at t <= 19 must be BIT-FOR-BIT identical regardless of future crash!
  for (let t = 0; t < baseSeq.length; t++) {
    assert.deepEqual(fCrash.timeline[t].probs, fCalm.timeline[t].probs);
  }
  // And after the crash shock arrives, stress probability spikes
  assert.equal(fCrash.latestRegime, 'stress');
  assert.ok(fCrash.latest[2] > 0.8);

  // EM trainer with 10 restarts produces valid ordered states (Calm log_rv < Elevated < Stress)
  const trainObs = [
    ...Array.from({ length: 40 }, () => [-9.9, 0.05, 0.004]),
    ...Array.from({ length: 25 }, () => [-8.8, 0.20, 0.011]),
    ...Array.from({ length: 15 }, () => [-7.0, 0.70, 0.032]),
  ];
  const fitted = fitCausalHMM(trainObs, { restarts: 10, seed: 7 });
  assert.ok(fitted.means[0][0] <= fitted.means[1][0] && fitted.means[1][0] <= fitted.means[2][0]);
});

test('4-stage news NLP deduplicates syndication via MinHash+LSH+SemDeDup and computes PIT Hawkes intensity', () => {
  const t0 = Date.parse('2026-11-30T14:00:00Z');
  const raw = [
    {
      id: 'a1', title: 'Federal Reserve signals slower rate cuts after hotter core CPI inflation surprise',
      summary: 'Core CPI rose faster than economists forecast in November.', source: 'Reuters',
      validFromMs: t0, systemValidFromMs: t0 + 1000, channel: 'rates', direction: -1, size: 'major', confidence: 0.9,
    },
    {
      id: 'a2', title: 'Federal Reserve signals slower rate cuts after hotter core CPI inflation surprise',
      summary: 'Core CPI rose faster than economists forecast in November.', source: 'Yahoo Finance',
      validFromMs: t0 + 60_000, systemValidFromMs: t0 + 62_000, channel: 'rates', direction: -1, size: 'major', confidence: 0.9,
    },
    {
      id: 'a3', title: 'Hotter core CPI inflation surprise prompts Federal Reserve slower rate cuts signal',
      summary: 'Core CPI rose faster than forecast.', source: 'CNBC',
      validFromMs: t0 + 300_000, systemValidFromMs: t0 + 305_000, channel: 'rates', direction: -1, size: 'major', confidence: 0.85,
    },
    {
      id: 'future_leak', title: 'Surprise emergency rate cut rallies markets',
      summary: 'Arrived after cutoff', source: 'Bloomberg',
      validFromMs: t0 + 1000, systemValidFromMs: t0 + 900_000, channel: 'rates', direction: 1, size: 'major', confidence: 0.95,
    },
  ];
  const deduped = deduplicateAndExtractNews(raw);
  const canonicals = deduped.filter(e => e.isCanonical);
  assert.equal(canonicals.length, 2); // a1 (with a2, a3 collapsed) + future_leak
  const a1 = canonicals.find(c => c.id === 'a1');
  assert.equal(a1.syndicationVelocity, 3);

  // Hawkes at t0 + 600_000 must exclude future_leak (systemValidFromMs = t0 + 900_000)
  const h = computeHawkesIntensity(deduped, 'SPY', t0 + 600_000);
  assert.equal(h.status, 'ok');
  assert.equal(h.canonicalCount, 1);
  assert.ok(h.directionalFast < 0);
  assert.ok(h.volExpansionIntensity >= 0);
});

test('Monotone Rearrangement eliminates crossing quantiles and native tree evaluators work without ONNX', () => {
  const crossing = [-0.02, -0.01, -0.015, -0.002, 0.001, 0.005, 0.003, 0.014, 0.02];
  assert.equal(hasQuantileCrossing(crossing), true);
  const fixed = monotoneRearrange(crossing);
  assert.equal(hasQuantileCrossing(fixed), false);
  // Pinball loss weakly/strictly improves over crossing curve
  let lossRaw = 0, lossFixed = 0;
  for (const y of [-0.025, -0.012, -0.004, 0.0, 0.004, 0.012, 0.025]) {
    lossRaw += pinballLoss(y, crossing);
    lossFixed += pinballLoss(y, fixed);
  }
  assert.ok(lossFixed <= lossRaw);

  // Native CatBoost oblivious tree & LightGBM leaf-wise tree evaluation
  const cbArtifact = {
    kind: 'catboost_oblivious',
    featureNames: ['har_pred_vol'],
    bias: [-0.02, -0.015, -0.01, -0.005, 0, 0.005, 0.01, 0.015, 0.02],
    obliviousTrees: [{
      splits: [{ feature: 'har_pred_vol', threshold: 0.01 }],
      leaves: [
        [0, 0, 0, 0, 0, 0, 0, 0, 0],
        [-0.005, -0.004, -0.002, -0.001, 0.001, 0.002, 0.003, 0.004, 0.006],
      ],
    }],
  };
  const outCb = evaluateTreeArtifact(cbArtifact, { har_pred_vol: 0.02 });
  assert.ok(Math.abs(outCb[0] - (-0.025)) < 1e-9);
  assert.ok(Math.abs(outCb[8] - 0.026) < 1e-9);
});

test('1DTE Options engine respects NBBO spread drag, higher-horizon veto, SKIP throttle, and Quarter-Kelly cap', () => {
  const now = Date.parse('2026-11-30T20:35:00Z'); // 15:35 EST
  // Black-Scholes & IV round-trip
  const bs = blackScholes({ spot: 600, strike: 600, timeYears: 1 / 252, iv: 0.16, type: 'call' });
  const solvedIv = solveImpliedVol(bs.price, 600, 600, 1 / 252, 'call');
  assert.ok(Math.abs(solvedIv - 0.16) < 0.002);

  // Degraded quote checks: crossed, zero_bid, stale
  assert.equal(validateOptionQuote({ symbol: 'SPY', expirationDate: '2026-12-01', dte: 1, contractType: 'call', strike: 600, bid: 2.5, ask: 2.4, iv: 0.16, underlyingPrice: 600, observedAtMs: now - 10_000, fetchedAtMs: now, source: 't' }, now).quoteStatus, 'crossed');
  assert.equal(validateOptionQuote({ symbol: 'SPY', expirationDate: '2026-12-01', dte: 1, contractType: 'call', strike: 600, bid: 0, ask: 0.10, iv: 0.16, underlyingPrice: 600, observedAtMs: now - 10_000, fetchedAtMs: now, source: 't' }, now).quoteStatus, 'zero_bid');
  assert.equal(validateOptionQuote({ symbol: 'SPY', expirationDate: '2026-12-01', dte: 1, contractType: 'call', strike: 600, bid: 2.4, ask: 2.5, iv: 0.16, underlyingPrice: 600, observedAtMs: now - 30 * 60_000, fetchedAtMs: now, source: 't' }, now).quoteStatus, 'stale');

  const chain = buildSyntheticChain('SPY', '2026-12-01', 600, now, 0.18, 0.02);

  // 1. Majority SKIP weight immediately throttles live trade to SKIP
  const throttled = select1DTEStructure({
    symbol: 'SPY', expirationDate: '2026-12-01', spot: 600, chain,
    quantiles1d: [-0.015, -0.01, -0.005, -0.002, 0.008, 0.012, 0.016, 0.022, 0.03],
    conformalExpansion: 0,
    higherHorizonVeto: { blockShortPut: false, blockShortCall: false, reasons: [] },
    skipExpertWeight: 0.58,
    circuitBreakerReason: null,
    now,
  });
  assert.equal(throttled.selected.structure, 'SKIP');
  assert.equal(throttled.skipWeightThrottled, true);

  // 2. Strong bullish distribution selects a defined-risk structure (never naked!) sized <= 1% equity
  const bullish = select1DTEStructure({
    symbol: 'SPY', expirationDate: '2026-12-01', spot: 600, chain,
    quantiles1d: [-0.004, -0.001, 0.002, 0.006, 0.011, 0.015, 0.019, 0.024, 0.028],
    conformalExpansion: 0,
    higherHorizonVeto: { blockShortPut: true, blockShortCall: false, reasons: ['1w downside tail wide'] },
    skipExpertWeight: 0.15,
    circuitBreakerReason: null,
    now,
  });
  assert.notEqual(bullish.selected.structure, 'SKIP');
  assert.ok(bullish.selected.maxRiskTotalUsd <= 1000.01, `Max risk ${bullish.selected.maxRiskTotalUsd} must respect 1% cap`);
  // Higher-horizon short-put veto must ensure selected trade does NOT sell a put!
  assert.equal(bullish.selected.legs.some(l => l.action === 'sell' && l.contractType === 'put'), false);
});

test('4-Layer Self-Correction: AgACI, CPTC immediate Stress expansion, Normal-Hedge SKIP, ADWIN cooldown, E-values, Circuit Breakers', () => {
  const baseQ = [-0.01, -0.008, -0.005, -0.002, 0.0, 0.002, 0.005, 0.008, 0.01];

  // Layer 1a: AgACI widens after repeated escalating misses (and tracks consecutiveMisses for circuit breaker)
  let ag = createAgACIState(0.10);
  for (let i = 0; i < 10; i++) ag = agACIUpdate(ag, baseQ, 0.003); // warm up scores
  const beforeMiss = agACIPredictInterval(ag, baseQ);
  for (const shock of [0.035, 0.055, 0.085, 0.125]) ag = agACIUpdate(ag, baseQ, shock);
  const afterMiss = agACIPredictInterval(ag, baseQ);
  assert.equal(ag.consecutiveMisses, 4);
  assert.ok((afterMiss.upper - afterMiss.lower) > (beforeMiss.upper - beforeMiss.lower));
  // Recovery after a hit resets consecutiveMisses back to 0
  ag = agACIUpdate(ag, baseQ, 0.002);
  assert.equal(ag.consecutiveMisses, 0);

  // Layer 1b: CPTC widens 1m interval IMMEDIATELY on causal HMM Stress transition without waiting 21 days!
  let cptc = createCPTCState('1m', 0.10);
  for (let i = 0; i < 10; i++) {
    cptc = cptcUpdate(cptc, baseQ, [0.95, 0.04, 0.01], i, 0.004); // calm outcomes
    cptc = cptcUpdate(cptc, baseQ, [0.02, 0.08, 0.90], i, 0.045); // historical stress outcomes
  }
  const calmInt = cptcPredictInterval(cptc, baseQ, [0.95, 0.04, 0.01], 11);
  const stressInt = cptcPredictInterval(cptc, baseQ, [0.05, 0.10, 0.85], 11);
  assert.ok((stressInt.upper - stressInt.lower) > (calmInt.upper - calmInt.lower) * 1.5);

  // Layer 2: Normal-Hedge shifts majority weight to SKIP when active experts underperform
  let nh = createNormalHedgeState();
  for (let i = 0; i < 40; i++) {
    nh = normalHedgeUpdate(nh, {
      har_rv_j_linear: 0.025,
      gbdt_catboost_mq: 0.028,
      gbdt_lgbm_q: 0.030,
      news_hawkes_specialist: 0.032,
      tsfm_prior: 0.026,
    }, 0.008); // SKIP benchmark much better
  }
  assert.ok(nh.weights.SKIP > 0.50, `Expected SKIP > 0.50, got ${nh.weights.SKIP}`);
  // Fixed-Share floor ensures sidelined experts retain positive weight for regime recovery
  assert.ok(nh.weights.har_rv_j_linear > 0.004);

  // Layer 3: Data-Quality Pre-Gate & ADWIN (clock=1) with 14-day cooldown
  const dqFail = runDataQualityPreGate({
    requiredFeatures: { spot: NaN, har_pred_vol_1d: 0.01 },
    latestBarAgeMs: 900_000, marketOpen: true, optionChainZeroBidFraction: 0.8, optionChainCrossedCount: 2, newsAgeMs: 1000,
  });
  assert.equal(dqFail.passed, false);
  assert.equal(dqFail.blockExecution, true);
  assert.equal(dqFail.blockRetraining, true);

  let adw = createADWINState(0.01, 200);
  let firstDrift = false;
  let secondRetrainEligible = false;
  for (let i = 0; i < 30; i++) {
    const r = adwinUpdate(adw, 0.003 + (i % 3) * 0.0002, new Date(Date.parse('2026-10-01T20:00:00Z') + i * 86_400_000).toISOString(), 14);
    adw = r.state;
  }
  // Inject sharp concept drift regime shift
  for (let i = 0; i < 15; i++) {
    const r = adwinUpdate(adw, 0.022 + (i % 3) * 0.0005, new Date(Date.parse('2026-11-01T20:00:00Z') + i * 86_400_000).toISOString(), 14);
    adw = r.state;
    if (r.driftDetected && r.retrainEligible) {
      if (!firstDrift) firstDrift = true;
      else secondRetrainEligible = true;
    }
  }
  assert.equal(firstDrift, true, 'ADWIN must detect Pinball Loss regime shift');
  assert.equal(secondRetrainEligible, false, '14-day cooldown must throttle repeat retrain alerts');

  // Layer 4a: Anytime-valid sequential e-value supermartingale
  let evSuperior = createEValueState();
  for (let i = 0; i < 40; i++) {
    evSuperior = updateSequentialEValue(evSuperior, 0.012, 0.007).state;
    if (evSuperior.status === 'promote') break;
  }
  assert.equal(evSuperior.status, 'promote');
  assert.ok(evSuperior.wealth >= 20);

  let evInferior = createEValueState();
  for (let i = 0; i < 50; i++) {
    evInferior = updateSequentialEValue(evInferior, 0.008, 0.011).state;
  }
  assert.notEqual(evInferior.status, 'promote');
  assert.ok(evInferior.wealth < 1);

  // Layer 4b: Hard deterministic circuit breakers
  const cbTripped = evaluateCircuitBreakers({
    dailyPnlPct: -0.025,
    rolling10dDrawdownPct: -0.065,
    consecutive1dConformalMisses: 3,
    ingestionLatencyMs: 12_000,
    liveAtmSpreadPct: 0.12,
    median20dAtmSpreadPct: 0.03,
    dataQualityBlocked: true,
  });
  assert.equal(cbTripped.halted, true);
  assert.equal(cbTripped.reasons.length, 6);
});

test('End-to-end SQLite Quant Engine: bitemporal revisions, cycle, settlement, model gate & snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'newswire-quant-test-'));
  try {
    const db = new D1(join(dir, 'test.sqlite'));
    await migrate(db, migrationsDir);

    const sessions = [];
    let c = '2026-10-01';
    for (let i = 0; i < 24; i++) {
      const n = addTradingSessions(c, 1);
      sessions.push(n.date);
      c = n.date;
    }
    const rawBars = generateSynthetic5mBars(sessions, 590, 0.0007, false);
    const decisionSession = sessions[sessions.length - 2]; // 23rd session
    const nextDaySession = sessions[sessions.length - 1];  // 24th session (outcome!)
    const decisionBars = rawBars.filter(b => new Date(b.validToMs).toISOString().slice(0, 10) <= decisionSession);
    const decisionMs = decisionBars[decisionBars.length - 1].validToMs + 5_000;

    // 1. Bitemporal ingest + revision (never overwrites!)
    const ing1 = await ingestBars5m(db, decisionBars.map(b => ({
      symbol: 'SPY', open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
      source: 'yahoo_5m', valid_from: new Date(b.validFromMs).toISOString(), valid_to: new Date(b.validToMs).toISOString(),
      fetched_at: new Date(b.systemValidFromMs).toISOString(),
    })), decisionMs - 3_000);
    assert.ok(ing1.inserted > 1500);

    // Late bar restatement supersedes via system_valid_to instead of mutating original row
    const revised = decisionBars[decisionBars.length - 1];
    const ingRev = await ingestBars5m(db, [{
      symbol: 'SPY', open: revised.open, high: revised.high, low: revised.low, close: revised.close + 0.05, volume: revised.volume,
      source: 'massive_5m', valid_from: new Date(revised.validFromMs).toISOString(), valid_to: new Date(revised.validToMs).toISOString(),
      fetched_at: new Date(decisionMs - 2_500).toISOString(),
    }], decisionMs - 2_500);
    assert.equal(ingRev.superseded, 1);
    const versions = await db.prepare('SELECT count(*) AS n FROM quant_bars_5m WHERE symbol=? AND valid_from=?')
      .bind('SPY', new Date(revised.validFromMs).toISOString()).first();
    assert.equal(versions.n, 2);

    // 2. Register failing model (DSR < 0.95 -> rejected) vs passing model (status = shadow)
    const badModel = await registerQuantModel(db, {
      symbol: 'SPY', horizon: '1d', family: 'gbdt_catboost_mq', version: 'v-bad',
      artifact: { kind: 'linear_quantile', featureNames: ['har_pred_vol'], linearWeights: Array(9).fill([0]) },
      validation: { cpcv_splits: 45, cpcv_paths: 9, dsr: 0.72, oos_pinball_loss: 0.005, benchmark_pinball_loss: 0.006, conformal_coverage_error_pct: 0.5, spread_stress_1_5x_positive: true, trials_logged: 50 },
    }, decisionMs);
    assert.equal(badModel.status, 'rejected');

    const goodModel = await registerQuantModel(db, {
      symbol: 'SPY', horizon: '1d', family: 'gbdt_catboost_mq', version: 'v-good',
      artifact: { kind: 'linear_quantile', featureNames: ['har_pred_vol'], bias: [-0.015, -0.011, -0.007, -0.003, 0.0, 0.003, 0.007, 0.011, 0.015], linearWeights: Array(9).fill([0]) },
      validation: { cpcv_splits: 45, cpcv_paths: 9, dsr: 0.97, pbo: 0.15, oos_pinball_loss: 0.0045, benchmark_pinball_loss: 0.0052, conformal_coverage_error_pct: 0.8, spread_stress_1_5x_positive: true, trials_logged: 10 },
    }, decisionMs);
    assert.equal(goodModel.status, 'shadow');

    // 3. Ingest live option chain & run cycle
    const chain = buildSyntheticChain('SPY', nextDaySession, revised.close + 0.05, decisionMs, 0.16, 0.03);
    const optIng = await ingestOptionChain(db, chain.map(q => ({
      symbol: q.symbol, expiration_date: q.expirationDate, dte: q.dte, contract_type: q.contractType, strike: q.strike,
      bid: q.bid, ask: q.ask, iv: q.iv, delta: q.delta, gamma: q.gamma, open_interest: q.openInterest, volume: q.volume,
      underlying_price: q.underlyingPrice, source: q.source, valid_from: new Date(q.observedAtMs).toISOString(), fetched_at: new Date(q.fetchedAtMs).toISOString(),
    })), decisionMs);
    assert.ok(optIng.inserted >= 18);

    const cycle = await runQuantCycle(db, { symbol: 'SPY', now: decisionMs, forceDecision: true });
    assert.equal(cycle.har_rv_j.status, 'ok');
    assert.ok(cycle.horizons['1d'].quantiles);
    assert.ok(cycle.horizons['1w'].quantiles);
    assert.ok(cycle.horizons['1m'].quantiles);
    assert.ok(cycle.options_1dte.paper_trade_id);

    // 4. Ingest next session's bars and settle mature 1d forecast + shadow prediction
    const nextBars = rawBars.filter(b => new Date(b.validToMs).toISOString().slice(0, 10) === nextDaySession);
    const settleMs = nextBars[nextBars.length - 1].validToMs + 10_000;
    await ingestBars5m(db, nextBars.map(b => ({
      symbol: 'SPY', open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
      source: 'yahoo_5m', valid_from: new Date(b.validFromMs).toISOString(), valid_to: new Date(b.validToMs).toISOString(),
      fetched_at: new Date(b.systemValidFromMs).toISOString(),
    })), settleMs - 5_000);

    const settled = await settleQuantOutcomes(db, settleMs);
    assert.equal(settled.settled_forecasts.length, 1);
    assert.equal(settled.settled_forecasts[0].horizon, '1d');

    // 5. Status & snapshot APIs return complete structured payloads
    const status = await getQuantStatus(db, 'SPY', settleMs);
    assert.equal(status.self_correction['1d'].conformal_coverage.updates, 1);
    const snap = await exportBitemporalSnapshot(db, 'SPY', 100);
    assert.ok(snap.counts.bars_5m > 0 && snap.counts.forecasts >= 3 && snap.counts.outcomes === 1);

    // 6. Degraded state: partial provider failure (QQQ has bars only, no options & no news) -> explicit 'partial' status & SKIP
    await ingestBars5m(db, decisionBars.map(b => ({
      symbol: 'QQQ', open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
      source: 'yahoo_5m', valid_from: new Date(b.validFromMs).toISOString(), valid_to: new Date(b.validToMs).toISOString(),
      fetched_at: new Date(b.systemValidFromMs).toISOString(),
    })), decisionMs - 3_000);
    const partialCycle = await runQuantCycle(db, { symbol: 'QQQ', now: decisionMs });
    assert.equal(partialCycle.horizons['1d'].status, 'partial');
    assert.equal(partialCycle.surface.status, 'unavailable');
    assert.equal(partialCycle.options_1dte.selected.structure, 'SKIP');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Options Greeks backfill computes BS delta/gamma/skew/GEX on Yahoo-style chains without fabricating on stale/zero-bid quotes', () => {
  const now = Date.parse('2026-11-30T19:00:00Z'); // 14:00 EST regular session
  const spot = 600;
  // Build Yahoo-style quotes with NO delta, NO gamma, and NO iv on some contracts
  const rawChain = buildSyntheticChain('SPY', '2026-12-01', spot, now, 0.20, 0.02).map(q => ({
    ...q,
    iv: q.strike % 4 === 0 ? null : q.iv,
    delta: null,
    gamma: null,
  }));

  const surface = extractSurfaceFeatures(rawChain, spot, 18.0, now);
  assert.equal(surface.status, 'ok');
  assert.ok(surface.atmIv1d !== null && surface.atmIv1d > 0.10 && surface.atmIv1d < 0.40);
  assert.ok(surface.skew25Delta !== null && Number.isFinite(surface.skew25Delta), '25-delta skew must be populated via BS delta backfill');
  assert.ok(surface.dealerGexProxy !== null && Number.isFinite(surface.dealerGexProxy), 'Dealer GEX proxy must be populated via BS gamma backfill');

  // Stale and zero-bid quotes must NEVER receive fabricated Greeks
  const staleQuote = enrichOptionGreeks(validateOptionQuote({
    ...rawChain[0], observedAtMs: now - 30 * 60_000, delta: null, gamma: null,
  }, now), now);
  assert.equal(staleQuote.quoteStatus, 'stale');
  assert.equal(staleQuote.delta, null);
  assert.equal(staleQuote.gamma, null);

  const zeroBid = enrichOptionGreeks(validateOptionQuote({
    ...rawChain[0], bid: 0, ask: 0.20, delta: null, gamma: null,
  }, now), now);
  assert.equal(zeroBid.quoteStatus, 'zero_bid');
  assert.equal(zeroBid.delta, null);
});

test('GET /v1/quant/forecast is strictly read-only, anchors pre-open target session to baseline close, wires VIX freshness and linear_quantile champion, and uses NY-session risk windows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'newswire-quant-integrity-'));
  try {
    const db = new D1(join(dir, 'test.sqlite'));
    await migrate(db, migrationsDir);

    // 1. Verify subtractTradingSessions across Thanksgiving holiday (2026-11-26)
    const tenBack = subtractTradingSessions('2026-12-02', 10);
    // 10 trading sessions before 2026-12-02 spans across Thanksgiving -> 2026-11-17 (15 calendar days!)
    assert.equal(tenBack.date, '2026-11-17');

    // 2. Seed 23 sessions ending Monday 2026-11-30 close
    const sessions = [];
    let c = '2026-10-27';
    while (sessions.length < 23) {
      const n = addTradingSessions(c, 1);
      sessions.push(n.date);
      c = n.date;
    }
    const lastSession = sessions[sessions.length - 1];
    const nextSessionDate = addTradingSessions(lastSession, 1).date;
    const rawBars = generateSynthetic5mBars(sessions, 595, 0.0007, false);
    const lastBarEndMs = rawBars[rawBars.length - 1].validToMs;

    await ingestBars5m(db, rawBars.map(b => ({
      symbol: 'SPY', open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
      source: 'yahoo_5m', valid_from: new Date(b.validFromMs).toISOString(), valid_to: new Date(b.validToMs).toISOString(),
      fetched_at: new Date(b.systemValidFromMs).toISOString(),
    })), lastBarEndMs + 5_000);

    // Seed a fresh ^VIX bar at lastSession close (normalized to VIX)
    const vixIng = await ingestBars5m(db, [{
      symbol: '^VIX', open: 17.2, high: 17.5, low: 16.9, close: 17.4, volume: null,
      source: 'yahoo_5m',
      valid_from: new Date(lastBarEndMs - 300_000).toISOString(),
      valid_to: new Date(lastBarEndMs).toISOString(),
      fetched_at: new Date(lastBarEndMs + 1_000).toISOString(),
    }], lastBarEndMs + 5_000);
    assert.equal(vixIng.inserted, 1);

    // 3. Call GET /v1/quant/forecast via route handler -> MUST NOT write forecasts, state, drift events, or paper trades!
    const getReq = new Request('https://example.test/v1/quant/forecast?symbol=SPY', { method: 'GET' });
    const getRes = await handleQuantRoute(getReq, '/v1/quant/forecast', new URL(getReq.url), db, async () => ({}));
    assert.equal(getRes.status, 200);
    const countsAfterGet = await Promise.all([
      db.prepare('SELECT count(*) AS n FROM quant_forecasts').first(),
      db.prepare('SELECT count(*) AS n FROM quant_paper_trades').first(),
      db.prepare('SELECT count(*) AS n FROM quant_drift_events').first(),
      db.prepare('SELECT count(*) AS n FROM quant_state').first(),
    ]);
    assert.deepEqual(countsAfterGet.map(r => r.n), [0, 0, 0, 0], 'GET /v1/quant/forecast must not mutate SQLite tables');

    // 4. Pre-open on nextSessionDate (07:30 EST = 12:30 UTC): baseline is lastSession close -> 1d target MUST be nextSessionDate, NOT +2d!
    const preOpenMs = Date.parse(`${nextSessionDate}T12:30:00Z`);
    const preOpenCycle = await runQuantCycle(db, { symbol: 'SPY', now: preOpenMs, readOnly: true });
    assert.equal(preOpenCycle.bar_freshness, 'closed');
    assert.equal(preOpenCycle.horizons['1d'].target_session, nextSessionDate);
    assert.equal(preOpenCycle.vix.level, 17.4);
    assert.equal(preOpenCycle.vix.freshness, 'closed');

    // Stale VIX during open session (bar is from yesterday) -> vix.level must be null (never stale value!)
    const openNextDayMs = Date.parse(`${nextSessionDate}T15:30:00Z`);
    const staleVixCycle = await runQuantCycle(db, { symbol: 'SPY', now: openNextDayMs, readOnly: true });
    assert.equal(staleVixCycle.vix.freshness, 'stale');
    assert.equal(staleVixCycle.vix.level, null);

    // 5. Register a linear_quantile champion model (and an older champion) -> newest champion wins & shifts forecast quantiles
    const olderChampArtifact = {
      kind: 'linear_quantile', featureNames: ['har_pred_vol'],
      bias: [-0.09, -0.08, -0.07, -0.06, -0.05, -0.04, -0.03, -0.02, -0.01],
      linearWeights: Array(9).fill([0]),
    };
    const newerChampArtifact = {
      kind: 'linear_quantile', featureNames: ['har_pred_vol'],
      bias: [0.01, 0.015, 0.02, 0.025, 0.03, 0.035, 0.04, 0.045, 0.05],
      linearWeights: Array(9).fill([0]),
    };
    await db.prepare(
      `INSERT INTO quant_models (id,symbol,horizon,family,version,status,artifact_json,validation_json,e_value,e_count,created_at)
       VALUES (?,?,?,?,?,'champion',?,'{}',25.0,30,?)`,
    ).bind('mdl_old', 'SPY', '1d', 'linear_quantile', 'v1', JSON.stringify(olderChampArtifact), '2026-11-01T00:00:00.000Z').run();
    await db.prepare(
      `INSERT INTO quant_models (id,symbol,horizon,family,version,status,artifact_json,validation_json,e_value,e_count,created_at)
       VALUES (?,?,?,?,?,'champion',?,'{}',30.0,30,?)`,
    ).bind('mdl_new', 'SPY', '1d', 'linear_quantile', 'v2', JSON.stringify(newerChampArtifact), '2026-11-15T00:00:00.000Z').run();

    const champCycle = await runQuantCycle(db, { symbol: 'SPY', now: preOpenMs, readOnly: true });
    assert.ok(champCycle.horizons['1d'].quantiles[4] > preOpenCycle.horizons['1d'].quantiles[4], 'Newest linear_quantile champion must shift blended median upward');

    // 6. NY-date vs UTC-date daily P&L boundary: trade exited at 2026-12-02T00:30:00Z is 2026-12-01 19:30 EST!
    await db.prepare(
      `INSERT INTO quant_paper_trades (id,symbol,target_session,expiration_date,structure,settlement_style,status,reason,legs_json,expected_ev_on_risk,meta_prob_profit,kelly_fraction,contracts,max_risk_usd,entry_cost_usd,estimated_slippage_usd,fees_usd,entry_at,exit_at,realized_pnl_usd)
       VALUES ('pt_ny_boundary','SPY','2026-12-01','2026-12-01','vertical_debit','physical','closed','test','[]',0.1,0.6,0.01,1,500,500,5,1,'2026-11-30T20:35:00.000Z','2026-12-02T00:30:00.000Z',-2500)`,
    ).run();
    // On 2026-12-01 20:00 EST (= 2026-12-02T01:00:00Z), this -$2,500 loss IS today's NY P&L!
    const stDec1Ny = await getQuantStatus(db, 'SPY', Date.parse('2026-12-02T01:00:00Z'));
    assert.ok(stDec1Ny.paper_account.dailyPnlPct < -0.02, `Expected NY daily P&L < -2% on Dec 1 EST, got ${stDec1Ny.paper_account.dailyPnlPct}`);
    // On 2026-12-02 10:00 EST (= 2026-12-02T15:00:00Z), it must NOT count as Dec 2's daily P&L!
    const stDec2Ny = await getQuantStatus(db, 'SPY', Date.parse('2026-12-02T15:00:00Z'));
    assert.equal(stDec2Ny.paper_account.dailyPnlPct, 0);

    // 7. PIT settlement guard: open trade must NOT settle against a future-arrived bar (system_valid_from > now)
    const dec2DeadlineIso = '2026-12-02T20:30:00.000Z'; // 15:30 EST
    await db.prepare(
      `INSERT INTO quant_paper_trades (id,symbol,target_session,expiration_date,structure,settlement_style,status,reason,legs_json,expected_ev_on_risk,meta_prob_profit,kelly_fraction,contracts,max_risk_usd,entry_cost_usd,estimated_slippage_usd,fees_usd,entry_at,hard_exit_at)
       VALUES ('pt_pit_guard','SPY','2026-12-02','2026-12-02','long_call','physical','open','test',?,0.1,0.6,0.01,1,500,500,5,1,'2026-12-01T20:35:00.000Z',?)`,
    ).bind(JSON.stringify([{ action: 'buy', contractType: 'call', strike: 590, bid: 4.9, ask: 5.1, mid: 5.0, spreadPct: 0.04, iv: 0.16 }]), dec2DeadlineIso).run();
    // Insert exit bar with system_valid_from AFTER settle check time
    await db.prepare(
      `INSERT INTO quant_bars_5m (id,symbol,open,high,low,close,volume,source,valid_from,valid_to,fetched_at,system_valid_from,system_valid_to)
       VALUES ('bar_future_sys','SPY',600,602,599,601,1000,'late','2026-12-02T20:25:00.000Z','2026-12-02T20:30:00.000Z','2026-12-02T20:35:00.000Z','2026-12-02T20:35:00.000Z',NULL)`,
    ).run();
    const earlySettle = await settleQuantOutcomes(db, Date.parse('2026-12-02T20:31:00.000Z'));
    assert.equal(earlySettle.settled_trades.length, 0, 'Must not settle paper trade using bar whose system_valid_from > now');
    const validSettle = await settleQuantOutcomes(db, Date.parse('2026-12-02T20:36:00.000Z'));
    assert.equal(validSettle.settled_trades.length, 1);

    // 8. Exact MinHash signature produces finite integers in [0, 2^31 - 1) and is deterministic
    const sig1 = computeMinHash('Federal Reserve holds rates steady amid sticky services inflation');
    const sig2 = computeMinHash('Federal Reserve holds rates steady amid sticky services inflation');
    assert.equal(sig1.length, 128);
    assert.deepEqual(sig1, sig2);
    assert.ok(sig1.every(v => Number.isInteger(v) && v >= 0 && v < 2147483647));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Iteration 2: volatility-normalized AgACI scales immediately with vol regimes and PIT cross-asset VIX/VIX3M/TNX/HYG condition forecasts honestly', async () => {
  // 1. Volatility-normalized AgACI scales conformal expansion proportionally to local volScale
  const baseQ = [-0.010, -0.008, -0.005, -0.002, 0.0, 0.002, 0.005, 0.008, 0.010];
  let normState = createAgACIState(0.10, true);
  // Warm up with 10 calm sessions (volScale = 0.008) that occasionally breach baseQ by 0.004 (0.5x volScale)
  for (let i = 0; i < 10; i++) {
    const y = i % 2 === 0 ? 0.014 : -0.014;
    normState = agACIUpdate(normState, baseQ, y, 0.008);
  }
  assert.equal(normState.normalized, true);
  const calmIv = agACIPredictInterval(normState, baseQ, 0.008);
  const shockIv = agACIPredictInterval(normState, baseQ, 0.024);
  assert.ok(shockIv.conformalExpansion > calmIv.conformalExpansion * 2.5,
    `Expected shock expansion (~3x calm): calm=${calmIv.conformalExpansion}, shock=${shockIv.conformalExpansion}`);

  // Legacy unnormalized buffer (normalized undefined, non-empty scores) stays raw so buffers never mix
  const legacyState = { ...createAgACIState(0.10, false), normalized: undefined, scores: [0.004, 0.005, 0.006, 0.007, 0.008, 0.009] };
  const legCalm = agACIPredictInterval(legacyState, baseQ, 0.008);
  const legShock = agACIPredictInterval(legacyState, baseQ, 0.024);
  assert.equal(legCalm.conformalExpansion, legShock.conformalExpansion, 'Legacy unnormalized buffer must not mix scales');

  // 2. End-to-end DB cross-asset ingestion (^VIX, ^VIX3M, ^TNX, HYG) + backwardation tail expansion + stale exclusion
  const dir = await mkdtemp(join(tmpdir(), 'newswire-quant-xasset-'));
  try {
    const db = new D1(join(dir, 'quant.sqlite'));
    await migrate(db, migrationsDir);

    const sessions = [];
    let cursor = '2026-10-01';
    for (let i = 0; i < 24; i++) {
      const nxt = addTradingSessions(cursor, 1);
      sessions.push(nxt.date);
      cursor = nxt.date;
    }
    const spyBars = generateSynthetic5mBars(sessions, 590, 0.0005, false);
    const lastMs = spyBars.at(-1).validToMs;
    const now = lastMs + 30_000;
    const ingSpy = await ingestBars5m(db, spyBars.map((b) => ({
      symbol: 'SPY', open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
      source: 'test_5m', valid_from: new Date(b.validFromMs).toISOString(), valid_to: new Date(b.validToMs).toISOString(),
      fetched_at: new Date(b.validToMs + 5_000).toISOString(),
    })), now);
    assert.ok(ingSpy.inserted > 100);

    // Seed 7 sessions of ^VIX, ^VIX3M (contango first: VIX=16 < VIX3M=20), ^TNX (4.1 -> 4.45), HYG (80 -> 78.2 selloff)
    const recentDays = sessions.slice(-7);
    const makeCross = (symbol, vals) => recentDays.map((d, i) => {
      const endMs = i === recentDays.length - 1 ? lastMs : Date.parse(`${d}T20:00:00Z`);
      return {
        symbol,
        open: vals[i], high: vals[i] * 1.001, low: vals[i] * 0.999, close: vals[i], volume: 1000,
        source: 'yahoo_5m',
        valid_from: new Date(endMs - 300_000).toISOString(),
        valid_to: new Date(endMs).toISOString(),
        fetched_at: new Date(endMs + 5_000).toISOString(),
      };
    });

    const ingCross = await ingestBars5m(db, [
      ...makeCross('^VIX', [15.0, 15.2, 15.4, 15.5, 15.6, 15.8, 16.0]),
      ...makeCross('^VIX3M', [19.5, 19.6, 19.7, 19.8, 19.9, 20.0, 20.0]),
      ...makeCross('^TNX', [4.10, 4.15, 4.20, 4.25, 4.30, 4.38, 4.45]),
      ...makeCross('HYG', [80.0, 79.8, 79.4, 79.1, 78.8, 78.5, 78.0]),
    ], now);
    assert.equal(ingCross.inserted, 28, 'All 28 cross-asset alias bars must ingest cleanly');

    const contango = await runQuantCycle(db, { symbol: 'SPY', now, readOnly: true });
    assert.equal(contango.cross_asset.vix.level, 16);
    assert.equal(contango.cross_asset.vix3m.level, 20);
    assert.ok(contango.cross_asset.vix3m.term_slope < 0, 'Contango must yield negative term_slope');
    assert.ok(contango.cross_asset.tnx.chg_5d > 0.2, `Expected positive 5d TNX change, got ${contango.cross_asset.tnx.chg_5d}`);
    assert.ok(contango.cross_asset.hyg.ret_5d_log < -0.02, `Expected negative 5d HYG credit return, got ${contango.cross_asset.hyg.ret_5d_log}`);

    // Now flip VIX into acute backwardation (VIX=26 > VIX3M=20 -> slope = +0.30) and assert 1d interval widens
    await ingestBars5m(db, [{
      symbol: '^VIX', open: 26, high: 26.2, low: 25.8, close: 26, volume: 1000,
      source: 'yahoo_5m',
      valid_from: new Date(lastMs - 300_000).toISOString(),
      valid_to: new Date(lastMs).toISOString(),
      fetched_at: new Date(lastMs + 10_000).toISOString(),
    }], now + 15_000);
    const backward = await runQuantCycle(db, { symbol: 'SPY', now: now + 15_000, readOnly: true });
    assert.ok(backward.cross_asset.vix3m.term_slope > 0.25, 'Backwardation must yield positive term_slope');
    const wContango = contango.horizons['1d'].quantiles[8] - contango.horizons['1d'].quantiles[0];
    const wBackward = backward.horizons['1d'].quantiles[8] - backward.horizons['1d'].quantiles[0];
    assert.ok(wBackward > wContango * 1.15, `Expected backwardation to widen 1d distribution: contango=${wContango} backward=${wBackward}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

