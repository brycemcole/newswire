import { HORIZON_TRADING_DAYS, type QuantHorizon } from './calendar';
import { EXPERT_NAMES, type ExpertName, type QuantileVector } from './forecaster';

// ---------------------------------------------------------------------------
// Layer 1: Online Uncertainty Self-Calibration (AgACI + CPTC + tau-DACI)
// ---------------------------------------------------------------------------

export interface ConformalInterval {
  method: 'AgACI' | 'CPTC_tauDACI';
  nominalAlpha: number;
  lower: number;
  upper: number;
  /** Non-negative margin added symmetrically beyond base [q05, q95] */
  conformalExpansion: number;
  activeStates?: number[];
  delayToMemoryRatio: number | null;
}

/** 21 log-spaced ACI step sizes in [0.002, 0.25] for AgACI (eliminates manual gamma tuning) */
export const AGACI_GAMMAS: readonly number[] = Array.from({ length: 21 }, (_, i) =>
  Math.round(0.002 * Math.pow(0.25 / 0.002, i / 20) * 100000) / 100000,
);

export interface AgACIState {
  nominalAlpha: number;
  /** When true, nonconformity scores are normalized by local volatility anchor (Iteration 2) */
  normalized?: boolean;
  /** Per-gamma adaptive miscoverage rate alpha_{k,t} */
  alphas: number[];
  /** Per-gamma BOA/exponential weights for lower & upper bounds independently */
  lowerWeights: number[];
  upperWeights: number[];
  /** Sliding buffer of recent CQR nonconformity scores */
  scores: number[];
  totalUpdates: number;
  hits: number;
  consecutiveMisses: number;
}

export function createAgACIState(nominalAlpha = 0.10, normalized = true): AgACIState {
  const K = AGACI_GAMMAS.length;
  return {
    nominalAlpha,
    normalized,
    alphas: new Array(K).fill(nominalAlpha),
    lowerWeights: new Array(K).fill(1 / K),
    upperWeights: new Array(K).fill(1 / K),
    scores: [],
    totalUpdates: 0,
    hits: 0,
    consecutiveMisses: 0,
  };
}

function empiricalQuantile(sortedAsc: number[], q: number): number {
  if (!sortedAsc.length) return 0;
  const clamped = Math.max(0, Math.min(1, q));
  const idx = Math.ceil(clamped * (sortedAsc.length + 1)) - 1;
  return sortedAsc[Math.max(0, Math.min(sortedAsc.length - 1, idx))];
}

function pinball1D(y: number, qHat: number, level: number): number {
  const diff = y - qHat;
  return diff >= 0 ? level * diff : (level - 1) * diff;
}

function effectiveVolScale(state: AgACIState, volScale?: number | null): { useNorm: boolean; scale: number } {
  const validVol = typeof volScale === 'number' && Number.isFinite(volScale) && volScale > 1e-4;
  // Never mix raw and normalized scores in a non-empty legacy buffer
  const useNorm = Boolean((state.normalized === true || (state.normalized === undefined && state.scores.length === 0)) && validVol);
  return { useNorm, scale: useNorm ? Math.max(1e-4, volScale as number) : 1 };
}

export function agACIPredictInterval(
  state: AgACIState,
  baseQuantiles: QuantileVector,
  volScale?: number | null,
): ConformalInterval {
  const baseLo = baseQuantiles[0];
  const baseHi = baseQuantiles[8];
  if (state.scores.length < 5) {
    return {
      method: 'AgACI',
      nominalAlpha: state.nominalAlpha,
      lower: baseLo,
      upper: baseHi,
      conformalExpansion: 0,
      delayToMemoryRatio: null,
    };
  }
  const { scale } = effectiveVolScale(state, volScale);
  const sorted = [...state.scores].sort((a, b) => a - b);
  let aggLo = 0;
  let aggHi = 0;
  let wLoSum = 0;
  let wHiSum = 0;
  for (let k = 0; k < AGACI_GAMMAS.length; k++) {
    const qLevel = 1 - Math.max(0.005, Math.min(0.5, state.alphas[k]));
    const radius = empiricalQuantile(sorted, qLevel) * scale;
    aggLo += state.lowerWeights[k] * (baseLo - radius);
    aggHi += state.upperWeights[k] * (baseHi + radius);
    wLoSum += state.lowerWeights[k];
    wHiSum += state.upperWeights[k];
  }
  const lower = Math.min(baseQuantiles[4], aggLo / Math.max(wLoSum, 1e-12));
  const upper = Math.max(baseQuantiles[4], aggHi / Math.max(wHiSum, 1e-12));
  const conformalExpansion = Math.max(0, Math.max(baseLo - lower, upper - baseHi));
  return {
    method: 'AgACI',
    nominalAlpha: state.nominalAlpha,
    lower: Math.round(lower * 1_000_000) / 1_000_000,
    upper: Math.round(upper * 1_000_000) / 1_000_000,
    conformalExpansion: Math.round(conformalExpansion * 1_000_000) / 1_000_000,
    delayToMemoryRatio: null,
  };
}

/** Updates AgACI strictly after outcome y settles */
export function agACIUpdate(
  state: AgACIState,
  baseQuantiles: QuantileVector,
  realizedY: number,
  volScale?: number | null,
): AgACIState {
  const baseLo = baseQuantiles[0];
  const baseHi = baseQuantiles[8];
  const { useNorm, scale } = effectiveVolScale(state, volScale);
  const pred = agACIPredictInterval(state, baseQuantiles, useNorm ? scale : undefined);
  const hit = realizedY >= pred.lower && realizedY <= pred.upper;
  const sorted = [...state.scores].sort((a, b) => a - b);

  const nextAlphas = [...state.alphas];
  const nextLoW = [...state.lowerWeights];
  const nextHiW = [...state.upperWeights];
  // Scale-consistent exponential-weights step size
  const eta = useNorm ? 0.15 / Math.max(scale, 1e-4) : 8.0;

  if (sorted.length >= 5) {
    let sumLo = 0;
    let sumHi = 0;
    for (let k = 0; k < AGACI_GAMMAS.length; k++) {
      const qLevel = 1 - Math.max(0.005, Math.min(0.5, state.alphas[k]));
      const radius = empiricalQuantile(sorted, qLevel) * scale;
      const loK = baseLo - radius;
      const hiK = baseHi + radius;
      const errK = realizedY < loK || realizedY > hiK ? 1 : 0;
      // Canonical ACI recursion per expert k
      nextAlphas[k] = Math.max(0.005, Math.min(0.50, state.alphas[k] + AGACI_GAMMAS[k] * (state.nominalAlpha - errK)));
      // Independent pinball-loss weighting of lower (alpha/2) and upper (1 - alpha/2) bounds
      const lossLo = pinball1D(realizedY, loK, state.nominalAlpha / 2);
      const lossHi = pinball1D(realizedY, hiK, 1 - state.nominalAlpha / 2);
      nextLoW[k] = state.lowerWeights[k] * Math.exp(-Math.min(50, eta * lossLo));
      nextHiW[k] = state.upperWeights[k] * Math.exp(-Math.min(50, eta * lossHi));
      sumLo += nextLoW[k];
      sumHi += nextHiW[k];
    }
    const K = AGACI_GAMMAS.length;
    for (let k = 0; k < K; k++) {
      // Fixed-share 2% floor keeps diverse gamma experts responsive
      nextLoW[k] = 0.98 * (nextLoW[k] / Math.max(sumLo, 1e-12)) + 0.02 / K;
      nextHiW[k] = 0.98 * (nextHiW[k] / Math.max(sumHi, 1e-12)) + 0.02 / K;
    }
  }

  // CQR nonconformity score: positive when y falls outside base [q05, q95], negative when inside
  const rawScore = Math.max(baseLo - realizedY, realizedY - baseHi);
  const score = useNorm ? rawScore / scale : rawScore;
  const scores = [...state.scores, score].slice(-250);

  return {
    nominalAlpha: state.nominalAlpha,
    normalized: useNorm,
    alphas: nextAlphas,
    lowerWeights: nextLoW,
    upperWeights: nextHiW,
    scores,
    totalUpdates: state.totalUpdates + 1,
    hits: state.hits + (hit ? 1 : 0),
    consecutiveMisses: hit ? 0 : state.consecutiveMisses + 1,
  };
}

// ---------------------------------------------------------------------------
// CPTC (NeurIPS 2025) + tau-DACI (Sept 2026) for Multi-Step Horizons (1w, 1m)
// Maintains per-HMM-state score buffers & tau interleaved phase streams.
// Forms live intervals via minimal causal state union so Stress transitions
// widen 1w/1m bounds IMMEDIATELY rather than waiting 5–21 days for outcomes.
// ---------------------------------------------------------------------------

export interface CPTCState {
  horizon: QuantHorizon;
  tau: number;
  nominalAlpha: number;
  /** Nonconformity score buffer per HMM state z in {0, 1, 2} */
  stateScores: [number[], number[], number[]];
  /** Adaptive miscoverage level per HMM state and interleaved phase stream [z][phase] */
  phaseAlphas: [number[], number[], number[]];
  /** Residual squared series for Delay-to-Memory ratio r = tau / L */
  recentSqResiduals: number[];
  totalUpdates: number;
  hits: number;
}

export function createCPTCState(horizon: QuantHorizon, nominalAlpha = 0.10): CPTCState {
  const tau = HORIZON_TRADING_DAYS[horizon];
  return {
    horizon,
    tau,
    nominalAlpha,
    stateScores: [[], [], []],
    phaseAlphas: [
      new Array(tau).fill(nominalAlpha),
      new Array(tau).fill(nominalAlpha),
      new Array(tau).fill(nominalAlpha),
    ],
    recentSqResiduals: [],
    totalUpdates: 0,
    hits: 0,
  };
}

/** Computes dimensionless Delay-to-Memory Ratio r = tau / L, L = -1 / ln(phi) */
export function delayToMemoryRatio(tau: number, sqResiduals: number[]): number | null {
  if (sqResiduals.length < 15) return null;
  const mean = sqResiduals.reduce((a, b) => a + b, 0) / sqResiduals.length;
  let num = 0;
  let den = 0;
  for (let i = 1; i < sqResiduals.length; i++) {
    num += (sqResiduals[i] - mean) * (sqResiduals[i - 1] - mean);
    den += (sqResiduals[i - 1] - mean) ** 2;
  }
  if (den <= 1e-18) return null;
  const phi = Math.max(0.05, Math.min(0.995, num / den));
  const L = -1 / Math.log(phi);
  return Math.round((tau / L) * 1000) / 1000;
}

export function cptcPredictInterval(
  state: CPTCState,
  baseQuantiles: QuantileVector,
  causalHmmProbs: [number, number, number],
  stepIndex: number,
): ConformalInterval {
  const baseLo = baseQuantiles[0];
  const baseHi = baseQuantiles[8];
  const targetMass = 1 - state.nominalAlpha;

  // Minimal state subset Z'_t whose causal probabilities sum to >= 1 - alpha
  const ranked = [0, 1, 2].sort((a, b) => causalHmmProbs[b] - causalHmmProbs[a]);
  const activeStates: number[] = [];
  let mass = 0;
  for (const z of ranked) {
    activeStates.push(z);
    mass += causalHmmProbs[z];
    if (mass >= targetMass) break;
  }

  const phase = ((stepIndex % state.tau) + state.tau) % state.tau;
  // Default regime fallback multipliers if a rare Stress state buffer is still warming up
  const warmupExpansion = [0, 0.0025 * Math.sqrt(state.tau), 0.0075 * Math.sqrt(state.tau)];

  let unionLo = baseLo;
  let unionHi = baseHi;
  for (const z of activeStates) {
    const buf = state.stateScores[z];
    const alphaZ = state.phaseAlphas[z][phase] ?? state.nominalAlpha;
    const radius = buf.length >= 5
      ? empiricalQuantile([...buf].sort((a, b) => a - b), 1 - Math.max(0.005, Math.min(0.5, alphaZ)))
      : warmupExpansion[z];
    unionLo = Math.min(unionLo, baseLo - radius);
    unionHi = Math.max(unionHi, baseHi + radius);
  }

  const conformalExpansion = Math.max(0, Math.max(baseLo - unionLo, unionHi - baseHi));
  return {
    method: 'CPTC_tauDACI',
    nominalAlpha: state.nominalAlpha,
    lower: Math.round(unionLo * 1_000_000) / 1_000_000,
    upper: Math.round(unionHi * 1_000_000) / 1_000_000,
    conformalExpansion: Math.round(conformalExpansion * 1_000_000) / 1_000_000,
    activeStates,
    delayToMemoryRatio: delayToMemoryRatio(state.tau, state.recentSqResiduals),
  };
}

/** Updates CPTC + tau-DACI strictly when the delayed outcome settles at t + tau */
export function cptcUpdate(
  state: CPTCState,
  baseQuantiles: QuantileVector,
  originHmmProbs: [number, number, number],
  stepIndex: number,
  realizedY: number,
): CPTCState {
  const pred = cptcPredictInterval(state, baseQuantiles, originHmmProbs, stepIndex);
  const hit = realizedY >= pred.lower && realizedY <= pred.upper;
  const score = Math.max(baseQuantiles[0] - realizedY, realizedY - baseQuantiles[8]);
  const dominantZ = originHmmProbs[2] >= originHmmProbs[1] && originHmmProbs[2] >= originHmmProbs[0]
    ? 2 : originHmmProbs[1] >= originHmmProbs[0] ? 1 : 0;
  const phase = ((stepIndex % state.tau) + state.tau) % state.tau;

  const stateScores: [number[], number[], number[]] = [
    [...state.stateScores[0]],
    [...state.stateScores[1]],
    [...state.stateScores[2]],
  ];
  stateScores[dominantZ].push(score);
  if (stateScores[dominantZ].length > 250) stateScores[dominantZ].shift();

  const phaseAlphas: [number[], number[], number[]] = [
    [...state.phaseAlphas[0]],
    [...state.phaseAlphas[1]],
    [...state.phaseAlphas[2]],
  ];
  const gamma = 0.03;
  const err = hit ? 0 : 1;
  phaseAlphas[dominantZ][phase] = Math.max(
    0.005,
    Math.min(0.50, phaseAlphas[dominantZ][phase] + gamma * (state.nominalAlpha - err)),
  );

  const resid = realizedY - baseQuantiles[4];
  const recentSqResiduals = [...state.recentSqResiduals, resid * resid].slice(-200);

  return {
    ...state,
    stateScores,
    phaseAlphas,
    recentSqResiduals,
    totalUpdates: state.totalUpdates + 1,
    hits: state.hits + (hit ? 1 : 0),
  };
}

// ---------------------------------------------------------------------------
// Layer 2: Delayed-Feedback Expert Reweighting (Normal-Hedge + Fixed-Share + SKIP)
// ---------------------------------------------------------------------------

export interface NormalHedgeState {
  weights: Record<ExpertName, number>;
  cumulativeRegret: Record<ExpertName, number>;
  eta: number;
  fixedShare: number;
  updates: number;
}

export function createNormalHedgeState(): NormalHedgeState {
  const K = EXPERT_NAMES.length;
  const weights = {} as Record<ExpertName, number>;
  const cumulativeRegret = {} as Record<ExpertName, number>;
  for (const name of EXPERT_NAMES) {
    // Give SKIP a conservative initial 15% benchmark weight; split rest across active experts
    weights[name] = name === 'SKIP' ? 0.15 : 0.85 / (K - 1);
    cumulativeRegret[name] = 0;
  }
  return { weights, cumulativeRegret, eta: 18.0, fixedShare: 0.03, updates: 0 };
}

/**
 * Updates expert weights strictly upon outcome settlement at t + tau.
 * Every active expert is scored by its realized Pinball Loss; SKIP is scored at
 * the zero-edge benchmark loss (so if models perform worse than zero-edge baseline,
 * SKIP naturally absorbs majority weight and throttles live risk to zero).
 */
export function normalHedgeUpdate(
  state: NormalHedgeState,
  expertLosses: Partial<Record<ExpertName, number>>,
  skipBenchmarkLoss: number,
): NormalHedgeState {
  const losses: Record<ExpertName, number> = {} as Record<ExpertName, number>;
  let weightedLoss = 0;
  let activeW = 0;
  for (const name of EXPERT_NAMES) {
    const l = name === 'SKIP' ? skipBenchmarkLoss : expertLosses[name];
    if (l !== undefined && Number.isFinite(l)) {
      losses[name] = l;
      weightedLoss += state.weights[name] * l;
      activeW += state.weights[name];
    }
  }
  if (activeW <= 1e-12) return state;
  const meanLoss = weightedLoss / activeW;

  const nextWeights = { ...state.weights };
  const nextRegret = { ...state.cumulativeRegret };
  let total = 0;
  for (const name of EXPERT_NAMES) {
    if (losses[name] !== undefined) {
      const instRegret = meanLoss - losses[name]; // positive = expert beat ensemble average
      nextRegret[name] = state.cumulativeRegret[name] + instRegret;
      nextWeights[name] = state.weights[name] * Math.exp(-state.eta * (losses[name] - meanLoss));
    }
    total += nextWeights[name];
  }

  // Fixed-Share mixing preserves a small uniform floor so sidelined defensive experts recover fast
  const K = EXPERT_NAMES.length;
  for (const name of EXPERT_NAMES) {
    const norm = nextWeights[name] / Math.max(total, 1e-12);
    nextWeights[name] = Math.round(((1 - state.fixedShare) * norm + state.fixedShare / K) * 100000) / 100000;
  }
  // Renormalize to exact 1.0
  const finalSum = EXPERT_NAMES.reduce((s, n) => s + nextWeights[n], 0);
  for (const name of EXPERT_NAMES) nextWeights[name] = Math.round((nextWeights[name] / finalSum) * 100000) / 100000;

  return {
    ...state,
    weights: nextWeights,
    cumulativeRegret: nextRegret,
    updates: state.updates + 1,
  };
}

// ---------------------------------------------------------------------------
// Layer 3: Data-Quality Pre-Gate, Covariate Drift (PSI/Wasserstein/JS),
//          Exact ADWIN (clock=1) Concept Drift, & Cooldown-Throttled Attribution
// ---------------------------------------------------------------------------

export interface DataQualityCheckInput {
  requiredFeatures: Record<string, number>;
  latestBarAgeMs: number | null;
  marketOpen: boolean;
  optionChainZeroBidFraction: number | null;
  optionChainCrossedCount: number;
  newsAgeMs: number | null;
}

export interface DataQualityVerdict {
  passed: boolean;
  blockExecution: boolean;
  blockRetraining: boolean;
  issues: string[];
}

/**
 * Data-Quality Pre-Gate: catches null/NaN required features, stale exchange timestamps,
 * zero-bid/crossed option chains, or dropped feeds. Failure halts execution AND blocks retraining.
 */
export function runDataQualityPreGate(input: DataQualityCheckInput): DataQualityVerdict {
  const issues: string[] = [];
  for (const [key, val] of Object.entries(input.requiredFeatures)) {
    if (!Number.isFinite(val)) issues.push(`Missing/NaN required feature: ${key}`);
  }
  if (input.latestBarAgeMs === null) {
    issues.push('No valid 5-minute market bars available');
  } else if (input.marketOpen && input.latestBarAgeMs > 10 * 60_000) {
    issues.push(`Stale market bars during open session (${Math.round(input.latestBarAgeMs / 1000)}s old)`);
  }
  if (input.optionChainCrossedCount > 0) {
    issues.push(`Detected ${input.optionChainCrossedCount} crossed option quotes (ask < bid)`);
  }
  if (input.optionChainZeroBidFraction !== null && input.optionChainZeroBidFraction > 0.65) {
    issues.push(`High zero-bid option chain ratio (${(input.optionChainZeroBidFraction * 100).toFixed(0)}%)`);
  }
  if (input.newsAgeMs !== null && input.newsAgeMs > 48 * 3600_000) {
    issues.push(`News feed stale (${Math.round(input.newsAgeMs / 3600_000)}h since last event)`);
  }
  const critical = issues.some(msg =>
    msg.includes('Missing/NaN') || msg.includes('No valid 5-minute') || msg.includes('Stale market') || msg.includes('crossed'),
  );
  return {
    passed: issues.length === 0,
    blockExecution: critical,
    blockRetraining: issues.length > 0,
    issues,
  };
}

/** Population Stability Index (PSI) across 10 quantile bins of reference distribution */
export function computePSI(reference: number[], current: number[], bins = 10): number | null {
  if (reference.length < 20 || current.length < 10) return null;
  const sortedRef = [...reference].sort((a, b) => a - b);
  const edges: number[] = [-Infinity];
  for (let i = 1; i < bins; i++) edges.push(sortedRef[Math.floor((i * sortedRef.length) / bins)]);
  edges.push(Infinity);

  const hist = (xs: number[]) => {
    const counts = new Array(bins).fill(0);
    for (const x of xs) {
      let b = bins - 1;
      for (let i = 0; i < bins; i++) {
        if (x >= edges[i] && x < edges[i + 1]) { b = i; break; }
      }
      counts[b]++;
    }
    return counts.map(c => Math.max(1e-4, c / xs.length));
  };
  const p = hist(reference);
  const q = hist(current);
  let psi = 0;
  for (let i = 0; i < bins; i++) psi += (q[i] - p[i]) * Math.log(q[i] / p[i]);
  return Math.round(psi * 10000) / 10000;
}

/** 1D Wasserstein-1 (Earth Mover's) distance between two empirical samples */
export function computeWasserstein1D(reference: number[], current: number[]): number | null {
  if (reference.length < 5 || current.length < 5) return null;
  const a = [...reference].sort((x, y) => x - y);
  const b = [...current].sort((x, y) => x - y);
  const M = 100;
  let sum = 0;
  for (let i = 0; i < M; i++) {
    const u = (i + 0.5) / M;
    const qa = a[Math.min(a.length - 1, Math.floor(u * a.length))];
    const qb = b[Math.min(b.length - 1, Math.floor(u * b.length))];
    sum += Math.abs(qa - qb);
  }
  return Math.round((sum / M) * 100000) / 100000;
}

/** Jensen-Shannon Divergence in [0, ln(2)] */
export function computeJSDivergence(reference: number[], current: number[], bins = 10): number | null {
  if (reference.length < 20 || current.length < 10) return null;
  const sortedRef = [...reference].sort((a, b) => a - b);
  const edges: number[] = [-Infinity];
  for (let i = 1; i < bins; i++) edges.push(sortedRef[Math.floor((i * sortedRef.length) / bins)]);
  edges.push(Infinity);
  const dist = (xs: number[]) => {
    const counts = new Array(bins).fill(0);
    for (const x of xs) {
      let b = bins - 1;
      for (let i = 0; i < bins; i++) {
        if (x >= edges[i] && x < edges[i + 1]) { b = i; break; }
      }
      counts[b]++;
    }
    return counts.map(c => Math.max(1e-6, c / xs.length));
  };
  const p = dist(reference), q = dist(current);
  let js = 0;
  for (let i = 0; i < bins; i++) {
    const m = 0.5 * (p[i] + q[i]);
    js += 0.5 * (p[i] * Math.log(p[i] / m) + q[i] * Math.log(q[i] / m));
  }
  return Math.round(js * 10000) / 10000;
}

/**
 * Exact ADWIN (Adaptive Windowing, clock=1 for daily settled outcomes).
 * Detects statistically significant upward shift in settled Pinball Loss using
 * Bifet & Gavalda's Bernstein/Hoeffding split cut bound.
 */
export interface ADWINState {
  delta: number;
  window: number[];
  maxWindow: number;
  lastDriftAt: string | null;
  lastRetrainAlertAt: string | null;
  driftCount: number;
}

export function createADWINState(delta = 0.01, maxWindow = 250): ADWINState {
  return { delta, window: [], maxWindow, lastDriftAt: null, lastRetrainAlertAt: null, driftCount: 0 };
}

export function adwinUpdate(
  state: ADWINState,
  value: number,
  nowIso: string,
  cooldownDays = 14,
): {
  state: ADWINState;
  driftDetected: boolean;
  retrainEligible: boolean;
  oldMean: number | null;
  newMean: number | null;
} {
  if (!Number.isFinite(value)) {
    return { state, driftDetected: false, retrainEligible: false, oldMean: null, newMean: null };
  }
  let win = [...state.window, value];
  if (win.length > state.maxWindow) win = win.slice(-state.maxWindow);

  let driftDetected = false;
  let oldMean: number | null = null;
  let newMean: number | null = null;
  let cutIndex = -1;

  const n = win.length;
  if (n >= 16) {
    const prefix = new Float64Array(n + 1);
    const prefixSq = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      prefix[i + 1] = prefix[i] + win[i];
      prefixSq[i + 1] = prefixSq[i] + win[i] * win[i];
    }
    const totalMean = prefix[n] / n;
    const totalVar = Math.max(1e-10, prefixSq[n] / n - totalMean * totalMean);
    let minVal = Infinity;
    let maxVal = -Infinity;
    for (let i = 0; i < n; i++) {
      if (win[i] < minVal) minVal = win[i];
      if (win[i] > maxVal) maxVal = win[i];
    }
    const rangeR = Math.max(1e-6, maxVal - minVal);
    const deltaPrime = state.delta / Math.log(Math.max(n, 2));

    for (let split = 8; split <= n - 8; split++) {
      const n0 = split;
      const n1 = n - split;
      const mu0 = prefix[split] / n0;
      const mu1 = (prefix[n] - prefix[split]) / n1;
      // Only flag degradation (recent loss mu1 > historical loss mu0)
      if (mu1 <= mu0) continue;
      const var0 = Math.max(0, prefixSq[split] / n0 - mu0 * mu0);
      const var1 = Math.max(0, (prefixSq[n] - prefixSq[split]) / n1 - mu1 * mu1);
      // Pooled within-segment variance (avoids step-jump inflating total variance)
      const pooledVar = Math.max(1e-10, (n0 * var0 + n1 * var1) / n);
      const mHarmonic = 1 / (1 / n0 + 1 / n1);
      const epsCut = Math.sqrt((2 / mHarmonic) * pooledVar * Math.log(2 / deltaPrime))
        + ((2 * rangeR) / (3 * mHarmonic)) * Math.log(2 / deltaPrime);
      if (mu1 - mu0 >= epsCut) {
        driftDetected = true;
        oldMean = Math.round(mu0 * 100000) / 100000;
        newMean = Math.round(mu1 * 100000) / 100000;
        cutIndex = split;
        break;
      }
    }
  }

  if (driftDetected && cutIndex > 0) {
    win = win.slice(cutIndex);
  }

  const lastAlertMs = state.lastRetrainAlertAt ? Date.parse(state.lastRetrainAlertAt) : 0;
  const nowMs = Date.parse(nowIso);
  const cooldownMs = cooldownDays * 86_400_000;
  const retrainEligible = driftDetected && (!lastAlertMs || nowMs - lastAlertMs >= cooldownMs);

  return {
    state: {
      ...state,
      window: win,
      lastDriftAt: driftDetected ? nowIso : state.lastDriftAt,
      lastRetrainAlertAt: retrainEligible ? nowIso : state.lastRetrainAlertAt,
      driftCount: state.driftCount + (driftDetected ? 1 : 0),
    },
    driftDetected,
    retrainEligible,
    oldMean,
    newMean,
  };
}

/** Residual feature attribution (lightweight SHAP proxy for top drivers of recent high residuals) */
export function attributeResidualDrivers(
  rows: Array<{ features: Record<string, number>; residualAbs: number }>,
  topK = 5,
): Array<{ feature: string; residualCorrelation: number; meanWhenHighError: number }> {
  if (rows.length < 10) return [];
  const featureNames = Object.keys(rows[0].features);
  const ys = rows.map(r => r.residualAbs);
  const yMean = ys.reduce((a, b) => a + b, 0) / ys.length;
  const yThreshold = [...ys].sort((a, b) => a - b)[Math.floor(ys.length * 0.8)];

  const scored: Array<{ feature: string; residualCorrelation: number; meanWhenHighError: number }> = [];
  for (const fname of featureNames) {
    const pairs = rows
      .map(r => ({ x: r.features[fname], y: r.residualAbs }))
      .filter(p => Number.isFinite(p.x));
    if (pairs.length < 10) continue;
    const xMean = pairs.reduce((s, p) => s + p.x, 0) / pairs.length;
    let sxy = 0, sxx = 0, syy = 0;
    let hiSum = 0, hiN = 0;
    for (const p of pairs) {
      sxy += (p.x - xMean) * (p.y - yMean);
      sxx += (p.x - xMean) ** 2;
      syy += (p.y - yMean) ** 2;
      if (p.y >= yThreshold) { hiSum += p.x; hiN++; }
    }
    if (sxx <= 1e-12 || syy <= 1e-12) continue;
    const corr = sxy / Math.sqrt(sxx * syy);
    scored.push({
      feature: fname,
      residualCorrelation: Math.round(corr * 1000) / 1000,
      meanWhenHighError: hiN ? Math.round((hiSum / hiN) * 10000) / 10000 : 0,
    });
  }
  return scored.sort((a, b) => Math.abs(b.residualCorrelation) - Math.abs(a.residualCorrelation)).slice(0, topK);
}

// ---------------------------------------------------------------------------
// Layer 4: Anytime-Valid Sequential E-Value Shadow Promotion & Hard Circuit Breakers
// ---------------------------------------------------------------------------

export interface SequentialEValueState {
  wealth: number; // E_T = prod e_t, starts at 1.0
  count: number;
  /** Predictable running stats for ONS/GRAPA bet fraction lambda_t */
  sumDiff: number;
  sumSqDiff: number;
  status: 'testing' | 'promote' | 'reject';
}

export function createEValueState(): SequentialEValueState {
  return { wealth: 1.0, count: 0, sumDiff: 0, sumSqDiff: 0, status: 'testing' };
}

/**
 * Updates the anytime-valid forecast-dominance e-value supermartingale comparing
 * Shadow Challenger Pinball Loss vs Champion Pinball Loss.
 * Under H0 (challenger <= champion), E[e_t | F_{t-1}] <= 1, permitting continuous
 * daily checking with strict Type-I error <= alpha (promote at E_T >= 1/alpha = 20).
 */
export function updateSequentialEValue(
  state: SequentialEValueState,
  championLoss: number,
  challengerLoss: number,
  options: { scale?: number; alpha?: number; minSamplesForReject?: number } = {},
): { state: SequentialEValueState; eFactor: number } {
  const scale = options.scale ?? 0.005; // typical daily pinball loss scale
  const threshold = 1 / (options.alpha ?? 0.05); // 20.0 for alpha=0.05
  const minSamplesForReject = options.minSamplesForReject ?? 30;

  // Normalized loss improvement d_t in [-0.95, 0.95]; positive means challenger beat champion
  const d = Math.max(-0.95, Math.min(0.95, (championLoss - challengerLoss) / Math.max(scale, 1e-6)));

  // Predictable bet fraction lambda_t using ONLY prior observations (F_{t-1}-measurable!)
  let lambda = 0.25;
  if (state.count >= 3) {
    const prevMean = state.sumDiff / state.count;
    const prevVar = Math.max(0.04, state.sumSqDiff / state.count);
    lambda = Math.max(0.0, Math.min(0.50, prevMean / prevVar));
    // Keep small exploratory bet if prior mean is near 0 so early noise doesn't freeze wealth forever
    if (lambda < 0.05 && state.count < 15) lambda = 0.15;
  }

  const eFactor = Math.max(0.05, 1 + lambda * d);
  const wealth = Math.round(state.wealth * eFactor * 100000) / 100000;
  const count = state.count + 1;
  const sumDiff = state.sumDiff + d;
  const sumSqDiff = state.sumSqDiff + d * d;

  let status: SequentialEValueState['status'] = state.status;
  if (status === 'testing') {
    if (wealth >= threshold) status = 'promote';
    else if (count >= minSamplesForReject && wealth <= 0.05) status = 'reject';
  }

  return {
    state: { wealth, count, sumDiff, sumSqDiff, status },
    eFactor: Math.round(eFactor * 100000) / 100000,
  };
}

// ---------------------------------------------------------------------------
// Hard Deterministic Circuit Breakers (Independent of every ML layer)
// ---------------------------------------------------------------------------

export interface CircuitBreakerInput {
  dailyPnlPct: number;               // e.g. -0.021 = -2.1%
  rolling10dDrawdownPct: number;     // e.g. -0.062 = -6.2%
  consecutive1dConformalMisses: number;
  ingestionLatencyMs: number | null;
  liveAtmSpreadPct: number | null;
  median20dAtmSpreadPct: number | null;
  dataQualityBlocked: boolean;
}

export interface CircuitBreakerVerdict {
  halted: boolean;
  reasons: string[];
}

export function evaluateCircuitBreakers(input: CircuitBreakerInput): CircuitBreakerVerdict {
  const reasons: string[] = [];
  if (input.dailyPnlPct <= -0.02) {
    reasons.push(`Daily P&L ${(input.dailyPnlPct * 100).toFixed(2)}% hit -2.0% hard stop`);
  }
  if (input.rolling10dDrawdownPct <= -0.06) {
    reasons.push(`10-day rolling drawdown ${(input.rolling10dDrawdownPct * 100).toFixed(2)}% hit -6.0% hard stop`);
  }
  if (input.consecutive1dConformalMisses >= 3) {
    reasons.push(`${input.consecutive1dConformalMisses} consecutive 1d conformal interval misses (>= 3)`);
  }
  if (input.ingestionLatencyMs !== null && input.ingestionLatencyMs > 10_000) {
    reasons.push(`Ingestion latency ${(input.ingestionLatencyMs / 1000).toFixed(1)}s exceeds 10s ceiling`);
  }
  if (
    input.liveAtmSpreadPct !== null &&
    input.median20dAtmSpreadPct !== null &&
    input.median20dAtmSpreadPct > 0 &&
    input.liveAtmSpreadPct > 3 * input.median20dAtmSpreadPct
  ) {
    reasons.push(`Live ATM bid-ask spread ${(input.liveAtmSpreadPct * 100).toFixed(2)}% > 3x 20d median (${(input.median20dAtmSpreadPct * 100).toFixed(2)}%)`);
  }
  if (input.dataQualityBlocked) {
    reasons.push('Data-quality pre-gate failed');
  }
  return { halted: reasons.length > 0, reasons };
}
