import { nyDate, type QuantHorizon } from './calendar';

export interface Bar5m {
  validFromMs: number;
  validToMs: number;
  systemValidFromMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number | null;
  source?: string;
}

export interface DailyRVPoint {
  sessionDate: string;
  barCount: number;
  rv: number;          // Total daily realized variance (sum of squared 5m log returns)
  bv: number;          // Bipower variation (continuous proxy)
  continuous: number;  // C_t = RV_t - J_t
  jump: number;        // J_t = max(RV_t - BV_t, 0)
  jumpRatio: number;   // J_t / max(RV_t, eps)
  dailyLogReturn: number;
  absReturn: number;
  lastBarEndMs: number;
}

export interface HarRvJResult {
  status: 'ok' | 'partial' | 'unavailable';
  reason?: string;
  computedAt: string;
  latestBarEndAt: string | null;
  sessionsUsed: number;
  rvDaily: number | null;
  bvDaily: number | null;
  continuousDaily: number | null;
  jumpDaily: number | null;
  jumpRatio: number | null;
  continuousWeekly: number | null;
  continuousMonthly: number | null;
  /** Predicted horizon realized volatility (std dev of log return, non-annualized) */
  predVol1d: number | null;
  predVol1w: number | null;
  predVol1m: number | null;
  /** Annualized volatility (%) */
  annualizedVol1dPct: number | null;
  dailySeries: DailyRVPoint[];
}

const SQRT_252 = Math.sqrt(252);
const EPS = 1e-12;

/**
 * Computes daily HAR-RV-J components strictly from 5-minute intraday bars (never 1m/tick,
 * preventing 30-80% microstructure noise inflation) using point-in-time filtering:
 * only bars with validToMs <= decisionMs and systemValidFromMs <= decisionMs - lagMarginMs enter.
 */
export function computeHarRvJ(
  bars: Bar5m[],
  decisionMs: number,
  options: { lagMarginMs?: number; minBarsPerDay?: number } = {},
): HarRvJResult {
  const lagMarginMs = options.lagMarginMs ?? 2_000;
  const minBarsPerDay = options.minBarsPerDay ?? 12; // >= 1 hour of 5m bars
  const computedAt = new Date(decisionMs).toISOString();

  // Strict bitemporal PIT filter & 5-minute bar interval check
  const pitBars = bars
    .filter(b =>
      Number.isFinite(b.close) && b.close > 0 &&
      Number.isFinite(b.open) && b.open > 0 &&
      Number.isFinite(b.validFromMs) && Number.isFinite(b.validToMs) &&
      Number.isFinite(b.systemValidFromMs) &&
      b.validToMs > b.validFromMs &&
      b.validToMs - b.validFromMs >= 240_000 && b.validToMs - b.validFromMs <= 360_000 &&
      b.validToMs <= decisionMs &&
      b.systemValidFromMs <= decisionMs - lagMarginMs,
    )
    .sort((a, b) => a.validFromMs - b.validFromMs || b.systemValidFromMs - a.systemValidFromMs);

  // Deduplicate by validFromMs keeping the latest active system version known before cutoff
  const deduped: Bar5m[] = [];
  for (const b of pitBars) {
    if (!deduped.length || deduped[deduped.length - 1].validFromMs !== b.validFromMs) {
      deduped.push(b);
    }
  }

  if (!deduped.length) {
    return {
      status: 'unavailable',
      reason: 'No valid 5-minute bars available before decision cutoff',
      computedAt,
      latestBarEndAt: null,
      sessionsUsed: 0,
      rvDaily: null, bvDaily: null, continuousDaily: null, jumpDaily: null, jumpRatio: null,
      continuousWeekly: null, continuousMonthly: null,
      predVol1d: null, predVol1w: null, predVol1m: null, annualizedVol1dPct: null,
      dailySeries: [],
    };
  }

  const byDay = new Map<string, Bar5m[]>();
  for (const b of deduped) {
    const day = nyDate(b.validFromMs);
    const list = byDay.get(day);
    if (list) list.push(b);
    else byDay.set(day, [b]);
  }

  const dailySeries: DailyRVPoint[] = [];
  const days = [...byDay.keys()].sort();
  let prevSessionClose: number | null = null;
  for (const day of days) {
    const list = byDay.get(day)!;
    if (list.length < minBarsPerDay) {
      if (list.length > 0 && Number.isFinite(list[list.length - 1].close) && list[list.length - 1].close > 0) {
        prevSessionClose = list[list.length - 1].close;
      }
      continue;
    }
    const rets: number[] = [];
    for (let i = 1; i < list.length; i++) {
      // Skip gaps larger than 20 minutes inside session so overnight/halt gaps don't distort intraday BV
      if (list[i].validFromMs - list[i - 1].validFromMs > 20 * 60_000) continue;
      const r = Math.log(list[i].close / list[i - 1].close);
      if (Number.isFinite(r)) rets.push(r);
    }
    if (rets.length < minBarsPerDay - 1) {
      prevSessionClose = list[list.length - 1].close;
      continue;
    }

    // Scale intraday RV to a full 78-bar (6.5h) regular session if partial day,
    // and include close-to-open overnight gap variance in total RV (while BV stays continuous intraday).
    const scaleFactor = Math.max(1, 78 / rets.length);
    const rawRv = rets.reduce((s, r) => s + r * r, 0);
    let rawBv = 0;
    for (let i = 1; i < rets.length; i++) {
      rawBv += Math.abs(rets[i]) * Math.abs(rets[i - 1]);
    }
    const overnightRet = prevSessionClose !== null ? Math.log(list[0].open / prevSessionClose) : 0;
    const overnightVar = Number.isFinite(overnightRet) ? overnightRet * overnightRet : 0;
    const bvScaled = (Math.PI / 2) * (rets.length / Math.max(1, rets.length - 1)) * rawBv * scaleFactor;
    const rv = Math.max(EPS, rawRv * scaleFactor + overnightVar);
    const bv = Math.max(EPS, bvScaled);
    const jump = Math.max(rv - bv, 0);
    const continuous = Math.max(EPS, rv - jump);
    const dailyLogReturn = prevSessionClose !== null
      ? Math.log(list[list.length - 1].close / prevSessionClose)
      : Math.log(list[list.length - 1].close / list[0].open);
    prevSessionClose = list[list.length - 1].close;

    dailySeries.push({
      sessionDate: day,
      barCount: list.length,
      rv,
      bv,
      continuous,
      jump,
      jumpRatio: jump / rv,
      dailyLogReturn: Number.isFinite(dailyLogReturn) ? dailyLogReturn : 0,
      absReturn: Number.isFinite(dailyLogReturn) ? Math.abs(dailyLogReturn) : 0,
      lastBarEndMs: list[list.length - 1].validToMs,
    });
  }

  if (!dailySeries.length) {
    return {
      status: 'unavailable',
      reason: `No sessions met minimum ${minBarsPerDay} 5-minute bar threshold`,
      computedAt,
      latestBarEndAt: new Date(deduped[deduped.length - 1].validToMs).toISOString(),
      sessionsUsed: 0,
      rvDaily: null, bvDaily: null, continuousDaily: null, jumpDaily: null, jumpRatio: null,
      continuousWeekly: null, continuousMonthly: null,
      predVol1d: null, predVol1w: null, predVol1m: null, annualizedVol1dPct: null,
      dailySeries: [],
    };
  }

  const latest = dailySeries[dailySeries.length - 1];
  const last5 = dailySeries.slice(-5);
  const last21 = dailySeries.slice(-21);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

  const cD = latest.continuous;
  const cW = avg(last5.map(d => d.continuous));
  const cM = avg(last21.map(d => d.continuous));
  const jD = latest.jump;

  // Empirical HAR-RV-J weights (Andersen-Bollerslev-Diebold 2007):
  // Continuous diffusive components persist strongly across d/w/m; discrete jumps have ~0 next-day persistence.
  const longRunVar = (0.16 / SQRT_252) ** 2; // 16% annualized anchor
  const predVar1d = Math.max(EPS, 0.05 * longRunVar + 0.35 * cD + 0.35 * cW + 0.23 * cM + 0.02 * jD);
  const predVar1wDaily = Math.max(EPS, 0.10 * longRunVar + 0.18 * cD + 0.37 * cW + 0.34 * cM + 0.01 * jD);
  const predVar1mDaily = Math.max(EPS, 0.20 * longRunVar + 0.08 * cD + 0.22 * cW + 0.50 * cM);

  const predVol1d = Math.sqrt(predVar1d);
  const predVol1w = Math.sqrt(predVar1wDaily * 5);
  const predVol1m = Math.sqrt(predVar1mDaily * 21);

  return {
    status: dailySeries.length >= 21 ? 'ok' : 'partial',
    reason: dailySeries.length >= 21 ? undefined : `Warm-up: ${dailySeries.length}/21 daily RV sessions available`,
    computedAt,
    latestBarEndAt: new Date(latest.lastBarEndMs).toISOString(),
    sessionsUsed: dailySeries.length,
    rvDaily: latest.rv,
    bvDaily: latest.bv,
    continuousDaily: cD,
    jumpDaily: jD,
    jumpRatio: latest.jumpRatio,
    continuousWeekly: cW,
    continuousMonthly: cM,
    predVol1d,
    predVol1w,
    predVol1m,
    annualizedVol1dPct: Math.round(predVol1d * SQRT_252 * 10000) / 100,
    dailySeries,
  };
}

export function horizonPredVol(har: HarRvJResult, horizon: QuantHorizon): number | null {
  return horizon === '1d' ? har.predVol1d : horizon === '1w' ? har.predVol1w : har.predVol1m;
}

// ---------------------------------------------------------------------------
// Strictly Causal 3-State Gaussian Hidden Markov Model
// States: 0 = Calm/Trending, 1 = Elevated/Mean-Reverting, 2 = Stress/Jump
// CRITICAL LEAKAGE RULE: Inference uses ONLY Forward Algorithm recursion p(z_t | y_{1:t}).
// Never Viterbi or Forward-Backward smoothing during live or backtest evaluation.
// ---------------------------------------------------------------------------

export interface CausalHMMParams {
  /** Initial state distribution pi[0..2] */
  pi: [number, number, number];
  /** Transition matrix A[i][j] = P(z_t = j | z_{t-1} = i) */
  A: [[number, number, number], [number, number, number], [number, number, number]];
  /** Diagonal Gaussian emission means per state: [log_rv, jump_ratio, abs_return] */
  means: [[number, number, number], [number, number, number], [number, number, number]];
  /** Diagonal Gaussian emission variances per state */
  vars: [[number, number, number], [number, number, number], [number, number, number]];
  /** Training standardization stats */
  featureMean: [number, number, number];
  featureStd: [number, number, number];
  logLikelihood?: number;
  trainedSessions?: number;
}

export const REGIME_LABELS = ['calm', 'elevated', 'stress'] as const;
export type RegimeLabel = typeof REGIME_LABELS[number];

/** Sensible domain-calibrated prior parameters before 60+ daily sessions exist for EM fitting */
export function defaultCausalHMMParams(): CausalHMMParams {
  return {
    pi: [0.65, 0.25, 0.10],
    A: [
      [0.92, 0.07, 0.01],
      [0.10, 0.82, 0.08],
      [0.03, 0.17, 0.80],
    ],
    means: [
      [-0.75, -0.35, -0.55], // Calm: low log_rv, low jump_ratio, low abs_return
      [0.25, 0.10, 0.20],    // Elevated
      [1.45, 0.90, 1.35],    // Stress/Jump
    ],
    vars: [
      [0.55, 0.60, 0.55],
      [0.65, 0.80, 0.70],
      [1.10, 1.25, 1.20],
    ],
    // Typical SPY log(daily RV), jump_ratio, |daily log return|
    featureMean: [-9.2, 0.15, 0.0075],
    featureStd: [1.1, 0.18, 0.0075],
  };
}

export function hmmObservationFromRV(point: Pick<DailyRVPoint, 'rv' | 'jumpRatio' | 'absReturn'>): [number, number, number] {
  return [Math.log(Math.max(point.rv, EPS)), point.jumpRatio, point.absReturn];
}

function logGaussianDiag(x: [number, number, number], mean: [number, number, number], variance: [number, number, number]): number {
  let lp = 0;
  for (let d = 0; d < 3; d++) {
    const v = Math.max(variance[d], 1e-4);
    const diff = x[d] - mean[d];
    lp += -0.5 * (Math.log(2 * Math.PI * v) + (diff * diff) / v);
  }
  return lp;
}

function standardizeObs(raw: [number, number, number], params: CausalHMMParams): [number, number, number] {
  return [
    (raw[0] - params.featureMean[0]) / Math.max(params.featureStd[0], 1e-6),
    (raw[1] - params.featureMean[1]) / Math.max(params.featureStd[1], 1e-6),
    (raw[2] - params.featureMean[2]) / Math.max(params.featureStd[2], 1e-6),
  ];
}

/**
 * Single strictly causal forward step:
 *   p(z_t = j | y_{1:t}) \propto p(y_t | z_t = j) * sum_i p(z_{t-1} = i | y_{1:t-1}) * A[i][j]
 */
export function hmmForwardStep(
  prior: [number, number, number] | null,
  rawObs: [number, number, number],
  params: CausalHMMParams,
): { probs: [number, number, number]; logEvidence: number; regime: RegimeLabel } {
  const x = standardizeObs(rawObs, params);
  const predicted: [number, number, number] = prior
    ? [
        prior[0] * params.A[0][0] + prior[1] * params.A[1][0] + prior[2] * params.A[2][0],
        prior[0] * params.A[0][1] + prior[1] * params.A[1][1] + prior[2] * params.A[2][1],
        prior[0] * params.A[0][2] + prior[1] * params.A[1][2] + prior[2] * params.A[2][2],
      ]
    : [...params.pi];

  const logJoint: [number, number, number] = [0, 0, 0];
  let maxLog = -Infinity;
  for (let j = 0; j < 3; j++) {
    const lp = Math.log(Math.max(predicted[j], 1e-12)) + logGaussianDiag(x, params.means[j], params.vars[j]);
    logJoint[j] = lp;
    if (lp > maxLog) maxLog = lp;
  }

  let sumExp = 0;
  const unnorm: [number, number, number] = [0, 0, 0];
  for (let j = 0; j < 3; j++) {
    unnorm[j] = Math.exp(logJoint[j] - maxLog);
    sumExp += unnorm[j];
  }

  const probs: [number, number, number] = [
    unnorm[0] / sumExp,
    unnorm[1] / sumExp,
    unnorm[2] / sumExp,
  ];
  const logEvidence = maxLog + Math.log(sumExp);
  const bestIdx = probs[2] >= probs[1] && probs[2] >= probs[0] ? 2 : probs[1] >= probs[0] ? 1 : 0;
  return { probs, logEvidence, regime: REGIME_LABELS[bestIdx] };
}

/**
 * Strictly causal forward filter across a chronological observation array.
 * Output at index t depends ONLY on observations[0..t] — never on observations[t+1..T-1].
 */
export function hmmForwardFilter(
  observations: [number, number, number][],
  params: CausalHMMParams,
): {
  timeline: Array<{ probs: [number, number, number]; regime: RegimeLabel }>;
  latest: [number, number, number];
  latestRegime: RegimeLabel;
  meanStateDurations: [number, number, number];
} {
  if (!observations.length) {
    return {
      timeline: [],
      latest: [...params.pi],
      latestRegime: 'calm',
      meanStateDurations: [
        1 / Math.max(1e-4, 1 - params.A[0][0]),
        1 / Math.max(1e-4, 1 - params.A[1][1]),
        1 / Math.max(1e-4, 1 - params.A[2][2]),
      ],
    };
  }
  const timeline: Array<{ probs: [number, number, number]; regime: RegimeLabel }> = [];
  let prior: [number, number, number] | null = null;
  for (const obs of observations) {
    const step = hmmForwardStep(prior, obs, params);
    timeline.push({ probs: step.probs, regime: step.regime });
    prior = step.probs;
  }
  const last = timeline[timeline.length - 1];
  return {
    timeline,
    latest: last.probs,
    latestRegime: last.regime,
    meanStateDurations: [
      Math.round((1 / Math.max(1e-4, 1 - params.A[0][0])) * 10) / 10,
      Math.round((1 / Math.max(1e-4, 1 - params.A[1][1])) * 10) / 10,
      Math.round((1 / Math.max(1e-4, 1 - params.A[2][2])) * 10) / 10,
    ],
  };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Fits a 3-state diagonal Gaussian HMM via Baum-Welch EM across 10 random restarts
 * STRICTLY on a historical training fold (never including validation/test observations).
 * States are canonically ordered by increasing log_rv mean (0=Calm, 1=Elevated, 2=Stress).
 */
export function fitCausalHMM(
  rawObservations: [number, number, number][],
  options: { restarts?: number; maxIter?: number; seed?: number } = {},
): CausalHMMParams {
  if (rawObservations.length < 30) return defaultCausalHMMParams();
  const restarts = options.restarts ?? 10;
  const maxIter = options.maxIter ?? 40;
  const rand = mulberry32(options.seed ?? 42);
  const T = rawObservations.length;

  const featureMean: [number, number, number] = [0, 0, 0];
  for (const obs of rawObservations) for (let d = 0; d < 3; d++) featureMean[d] += obs[d] / T;
  const featureStd: [number, number, number] = [0, 0, 0];
  for (const obs of rawObservations) for (let d = 0; d < 3; d++) featureStd[d] += (obs[d] - featureMean[d]) ** 2 / Math.max(1, T - 1);
  for (let d = 0; d < 3; d++) featureStd[d] = Math.max(Math.sqrt(featureStd[d]), 1e-5);

  const X: [number, number, number][] = rawObservations.map(obs => [
    (obs[0] - featureMean[0]) / featureStd[0],
    (obs[1] - featureMean[1]) / featureStd[1],
    (obs[2] - featureMean[2]) / featureStd[2],
  ]);

  let best: CausalHMMParams | null = null;
  let bestLL = -Infinity;

  for (let r = 0; r < restarts; r++) {
    let pi: [number, number, number] = [0.5, 0.3, 0.2];
    let A: [[number, number, number], [number, number, number], [number, number, number]] = [
      [0.85 + 0.1 * rand(), 0.08, 0.02],
      [0.10, 0.78 + 0.1 * rand(), 0.08],
      [0.05, 0.15, 0.75 + 0.1 * rand()],
    ];
    for (let i = 0; i < 3; i++) {
      const s = A[i][0] + A[i][1] + A[i][2];
      A[i] = [A[i][0] / s, A[i][1] / s, A[i][2] / s];
    }
    const baseOffsets = [-0.9, 0.1, 1.2];
    let means: [[number, number, number], [number, number, number], [number, number, number]] = [
      [baseOffsets[0] + (rand() - 0.5) * 0.6, (rand() - 0.5) * 0.5, baseOffsets[0] + (rand() - 0.5) * 0.6],
      [baseOffsets[1] + (rand() - 0.5) * 0.6, (rand() - 0.5) * 0.5, baseOffsets[1] + (rand() - 0.5) * 0.6],
      [baseOffsets[2] + (rand() - 0.5) * 0.6, 0.4 + (rand() - 0.5) * 0.5, baseOffsets[2] + (rand() - 0.5) * 0.6],
    ];
    let vars: [[number, number, number], [number, number, number], [number, number, number]] = [
      [0.7, 0.7, 0.7],
      [0.8, 0.8, 0.8],
      [1.1, 1.1, 1.1],
    ];

    let ll = -Infinity;
    for (let iter = 0; iter < maxIter; iter++) {
      // Forward pass (scaled)
      const alpha: [number, number, number][] = Array.from({ length: T }, () => [0, 0, 0]);
      const scale: number[] = new Array(T).fill(1);
      const emit: [number, number, number][] = Array.from({ length: T }, () => [0, 0, 0]);

      for (let t = 0; t < T; t++) {
        const logE = [
          logGaussianDiag(X[t], means[0], vars[0]),
          logGaussianDiag(X[t], means[1], vars[1]),
          logGaussianDiag(X[t], means[2], vars[2]),
        ];
        const mE = Math.max(...logE);
        emit[t] = [Math.exp(logE[0] - mE), Math.exp(logE[1] - mE), Math.exp(logE[2] - mE)];
        if (t === 0) {
          alpha[0] = [pi[0] * emit[0][0], pi[1] * emit[0][1], pi[2] * emit[0][2]];
        } else {
          for (let j = 0; j < 3; j++) {
            alpha[t][j] = (alpha[t - 1][0] * A[0][j] + alpha[t - 1][1] * A[1][j] + alpha[t - 1][2] * A[2][j]) * emit[t][j];
          }
        }
        const c = alpha[t][0] + alpha[t][1] + alpha[t][2] + 1e-300;
        scale[t] = c * Math.exp(mE);
        alpha[t] = [alpha[t][0] / c, alpha[t][1] / c, alpha[t][2] / c];
      }

      const newLL = scale.reduce((acc, s) => acc + Math.log(Math.max(s, 1e-300)), 0);

      // Backward pass (ONLY inside historical EM parameter estimation on the training fold!)
      const beta: [number, number, number][] = Array.from({ length: T }, () => [1, 1, 1]);
      for (let t = T - 2; t >= 0; t--) {
        for (let i = 0; i < 3; i++) {
          beta[t][i] = A[i][0] * emit[t + 1][0] * beta[t + 1][0]
            + A[i][1] * emit[t + 1][1] * beta[t + 1][1]
            + A[i][2] * emit[t + 1][2] * beta[t + 1][2];
        }
        const bSum = beta[t][0] + beta[t][1] + beta[t][2] + 1e-300;
        beta[t] = [beta[t][0] / bSum, beta[t][1] / bSum, beta[t][2] / bSum];
      }

      const gamma: [number, number, number][] = Array.from({ length: T }, () => [0, 0, 0]);
      const xiSum: [[number, number, number], [number, number, number], [number, number, number]] = [
        [1e-3, 1e-3, 1e-3], [1e-3, 1e-3, 1e-3], [1e-3, 1e-3, 1e-3],
      ];
      for (let t = 0; t < T; t++) {
        const g = [alpha[t][0] * beta[t][0], alpha[t][1] * beta[t][1], alpha[t][2] * beta[t][2]];
        const gSum = g[0] + g[1] + g[2] + 1e-300;
        gamma[t] = [g[0] / gSum, g[1] / gSum, g[2] / gSum];
        if (t < T - 1) {
          let xTot = 0;
          const xMat: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
          for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
              const v = alpha[t][i] * A[i][j] * emit[t + 1][j] * beta[t + 1][j];
              xMat[i][j] = v;
              xTot += v;
            }
          }
          xTot += 1e-300;
          for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) xiSum[i][j] += xMat[i][j] / xTot;
        }
      }

      // M-step with variance floor and Dirichlet transition smoothing
      pi = [Math.max(1e-3, gamma[0][0]), Math.max(1e-3, gamma[0][1]), Math.max(1e-3, gamma[0][2])];
      const piSum = pi[0] + pi[1] + pi[2];
      pi = [pi[0] / piSum, pi[1] / piSum, pi[2] / piSum];

      for (let i = 0; i < 3; i++) {
        const rowSum = xiSum[i][0] + xiSum[i][1] + xiSum[i][2];
        A[i] = [xiSum[i][0] / rowSum, xiSum[i][1] / rowSum, xiSum[i][2] / rowSum];
      }

      for (let j = 0; j < 3; j++) {
        let wSum = 1e-6;
        const m: [number, number, number] = [0, 0, 0];
        for (let t = 0; t < T; t++) {
          const w = gamma[t][j];
          wSum += w;
          for (let d = 0; d < 3; d++) m[d] += w * X[t][d];
        }
        means[j] = [m[0] / wSum, m[1] / wSum, m[2] / wSum];
        const v: [number, number, number] = [0, 0, 0];
        for (let t = 0; t < T; t++) {
          const w = gamma[t][j];
          for (let d = 0; d < 3; d++) v[d] += w * (X[t][d] - means[j][d]) ** 2;
        }
        vars[j] = [Math.max(0.15, v[0] / wSum), Math.max(0.15, v[1] / wSum), Math.max(0.15, v[2] / wSum)];
      }

      if (Math.abs(newLL - ll) < 1e-4) {
        ll = newLL;
        break;
      }
      ll = newLL;
    }

    if (Number.isFinite(ll) && ll > bestLL) {
      bestLL = ll;
      // Sort states canonically by log_rv mean: 0=Calm, 1=Elevated, 2=Stress
      const order = [0, 1, 2].sort((a, b) => means[a][0] - means[b][0]);
      best = {
        pi: [pi[order[0]], pi[order[1]], pi[order[2]]],
        A: [
          [A[order[0]][order[0]], A[order[0]][order[1]], A[order[0]][order[2]]],
          [A[order[1]][order[0]], A[order[1]][order[1]], A[order[1]][order[2]]],
          [A[order[2]][order[0]], A[order[2]][order[1]], A[order[2]][order[2]]],
        ],
        means: [means[order[0]], means[order[1]], means[order[2]]],
        vars: [vars[order[0]], vars[order[1]], vars[order[2]]],
        featureMean,
        featureStd,
        logLikelihood: Math.round(ll * 100) / 100,
        trainedSessions: T,
      };
    }
  }

  return best ?? defaultCausalHMMParams();
}
