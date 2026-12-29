import type { QuantHorizon } from './calendar';
import type { HawkesFeatures } from './news-nlp';
import { horizonPredVol, type HarRvJResult, type RegimeLabel } from './volatility';

export const QUANTILE_LEVELS = [0.05, 0.10, 0.20, 0.35, 0.50, 0.65, 0.80, 0.90, 0.95] as const;
export type QuantileVector = [number, number, number, number, number, number, number, number, number];

export const EXPERT_NAMES = [
  'har_rv_j_linear',
  'gbdt_catboost_mq',
  'gbdt_lgbm_q',
  'news_hawkes_specialist',
  'tsfm_prior',
  'SKIP',
] as const;
export type ExpertName = typeof EXPERT_NAMES[number];

// Student-t(df=5) standardized quantiles (variance=1) for fat-tailed financial return baselines
const STUDENT_T5_Z: QuantileVector = [-1.561, -1.143, -0.713, -0.317, 0.0, 0.317, 0.713, 1.143, 1.561];

// ---------------------------------------------------------------------------
// Chernozhukov, Fernandez-Val & Galichon (2010) Monotone Rearrangement
// Sorts raw quantile estimates across quantile levels so q05 <= q10 <= ... <= q95.
// Proven to weakly reduce (and strictly reduce whenever crossing occurs) L^p error.
// ---------------------------------------------------------------------------

export function monotoneRearrange(raw: readonly number[]): QuantileVector {
  if (raw.length !== QUANTILE_LEVELS.length) {
    throw new Error(`Expected ${QUANTILE_LEVELS.length} quantiles, got ${raw.length}`);
  }
  const sorted = [...raw].map(v => (Number.isFinite(v) ? v : 0)).sort((a, b) => a - b);
  return sorted as unknown as QuantileVector;
}

export function hasQuantileCrossing(raw: readonly number[]): boolean {
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] < raw[i - 1] - 1e-12) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Proper Scoring Rules: Pinball Loss & Winkler Interval Score
// ---------------------------------------------------------------------------

export function pinballLoss(y: number, quantiles: readonly number[], levels: readonly number[] = QUANTILE_LEVELS): number {
  let total = 0;
  for (let i = 0; i < levels.length; i++) {
    const q = quantiles[i];
    const tau = levels[i];
    const diff = y - q;
    total += diff >= 0 ? tau * diff : (tau - 1) * diff;
  }
  return total / levels.length;
}

export function winklerScore(y: number, lower: number, upper: number, alpha = 0.10): number {
  const width = Math.max(0, upper - lower);
  if (y < lower) return width + (2 / alpha) * (lower - y);
  if (y > upper) return width + (2 / alpha) * (y - upper);
  return width;
}

// ---------------------------------------------------------------------------
// Lightweight Native Tree-Ensemble Evaluator (Zero ONNX TreeEnsemble RAM Bloat)
// Supports exported JSON trees from Colab Pro+ CatBoost MultiQuantile (oblivious)
// and LightGBM Quantile (leaf-wise) models with sub-millisecond CPU inference.
// ---------------------------------------------------------------------------

export interface ObliviousTree {
  /** Split conditions per depth layer: feature name and threshold (x > threshold -> bit 1) */
  splits: Array<{ feature: string; threshold: number }>;
  /** 2^depth leaves; each leaf is a 9-element quantile delta vector */
  leaves: number[][];
}

export interface LeafWiseNode {
  leaf_value?: number;
  split_feature?: string;
  threshold?: number;
  default_left?: boolean;
  left_child?: LeafWiseNode;
  right_child?: LeafWiseNode;
}

export interface TreeModelArtifact {
  kind: 'catboost_oblivious' | 'lightgbm_quantile' | 'linear_quantile';
  featureNames: string[];
  /** Optional base bias per quantile (9 elements) */
  bias?: number[];
  /** CatBoost oblivious trees outputting 9 quantiles simultaneously */
  obliviousTrees?: ObliviousTree[];
  /** LightGBM per-quantile tree forests (9 forests, one per quantile level) */
  lgbmForests?: LeafWiseNode[][];
  /** Linear quantile weights (9 rows x featureNames.length) for 1m Ridge/ElasticNet fallback */
  linearWeights?: number[][];
  scale?: number;
  /** Optional multiplicative volatility anchor (e.g. 'har_pred_vol') for heteroskedastic residual quantile models */
  multiplyByFeature?: string;
}

function evalLeafWiseNode(node: LeafWiseNode, features: Record<string, number>): number {
  let cur: LeafWiseNode | undefined = node;
  let guard = 0;
  while (cur && guard++ < 64) {
    if (cur.leaf_value !== undefined) return cur.leaf_value;
    const x: number = cur.split_feature ? features[cur.split_feature] : NaN;
    const goLeft: boolean = !Number.isFinite(x)
      ? (cur.default_left ?? true)
      : x <= (cur.threshold ?? 0);
    cur = goLeft ? cur.left_child : cur.right_child;
  }
  return 0;
}

export type ArtifactModelFamily = 'gbdt_catboost_mq' | 'gbdt_lgbm_q' | 'linear_quantile';

export function evaluateTreeArtifactSafe(
  artifact: TreeModelArtifact,
  features: Record<string, number>,
): QuantileVector | null {
  let mult: number | null = null;
  if (artifact.multiplyByFeature) {
    const rawMult = features[artifact.multiplyByFeature];
    if (!Number.isFinite(rawMult) || rawMult <= 0) return null;
    mult = rawMult;
  }

  const out = new Array<number>(QUANTILE_LEVELS.length).fill(0);
  if (artifact.bias && artifact.bias.length === QUANTILE_LEVELS.length) {
    for (let q = 0; q < QUANTILE_LEVELS.length; q++) out[q] = artifact.bias[q];
  }
  const scale = artifact.scale ?? 1;

  if (artifact.kind === 'catboost_oblivious' && artifact.obliviousTrees) {
    for (const tree of artifact.obliviousTrees) {
      let leafIdx = 0;
      for (let d = 0; d < tree.splits.length; d++) {
        const sp = tree.splits[d];
        const x = features[sp.feature];
        if (Number.isFinite(x) && x > sp.threshold) leafIdx |= (1 << d);
      }
      const leaf = tree.leaves[leafIdx];
      if (leaf && leaf.length === QUANTILE_LEVELS.length) {
        for (let q = 0; q < QUANTILE_LEVELS.length; q++) out[q] += scale * leaf[q];
      }
    }
  } else if (artifact.kind === 'lightgbm_quantile' && artifact.lgbmForests) {
    for (let q = 0; q < Math.min(QUANTILE_LEVELS.length, artifact.lgbmForests.length); q++) {
      let sum = 0;
      for (const root of artifact.lgbmForests[q]) sum += evalLeafWiseNode(root, features);
      out[q] += scale * sum;
    }
  } else if (artifact.kind === 'linear_quantile' && artifact.linearWeights) {
    for (let q = 0; q < Math.min(QUANTILE_LEVELS.length, artifact.linearWeights.length); q++) {
      const w = artifact.linearWeights[q];
      let dot = 0;
      for (let i = 0; i < Math.min(w.length, artifact.featureNames.length); i++) {
        const x = features[artifact.featureNames[i]];
        if (Number.isFinite(x)) dot += w[i] * x;
      }
      out[q] += scale * dot;
    }
  }

  if (mult !== null) {
    for (let q = 0; q < QUANTILE_LEVELS.length; q++) out[q] *= mult;
  }

  return monotoneRearrange(out);
}

export function evaluateTreeArtifact(
  artifact: TreeModelArtifact,
  features: Record<string, number>,
): QuantileVector {
  const res = evaluateTreeArtifactSafe(artifact, features);
  if (res === null) {
    throw new Error(
      `Missing or invalid multiplyByFeature '${artifact.multiplyByFeature}' for ${artifact.kind} artifact`,
    );
  }
  return res;
}

export function evaluateFamilyArtifact(
  family: ArtifactModelFamily | string,
  artifact: TreeModelArtifact,
  features: Record<string, number>,
  fallbackVol?: number | null,
): QuantileVector | null {
  const raw = evaluateTreeArtifactSafe(artifact, features);
  if (raw === null) return null;
  if (family === 'gbdt_lgbm_q') {
    const harPredVol = features.har_pred_vol;
    const anchorVol = Number.isFinite(harPredVol) && harPredVol > 0
      ? harPredVol
      : (fallbackVol !== null && fallbackVol !== undefined && Number.isFinite(fallbackVol) && fallbackVol > 0
        ? fallbackVol
        : null);
    if (anchorVol !== null) {
      // Asymmetric anti-collapse floor anchored to pure realized vol (har_pred_vol, not VRP-inflated effectiveVol)
      // to preserve learned downside skew and avoid widening healthy LightGBM tails.
      const minLowerHalfWidth = anchorVol * 0.65 * STUDENT_T5_Z[8];
      const minUpperHalfWidth = anchorVol * 0.55 * STUDENT_T5_Z[8];
      const median = raw[4];
      const guarded = raw.map((v, i) => {
        if (i === 0) return Math.min(v, median - minLowerHalfWidth);
        if (i === 8) return Math.max(v, median + minUpperHalfWidth);
        return v;
      });
      return monotoneRearrange(guarded);
    }
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Feature Vector & Multi-Horizon Quantile Forecaster
// ---------------------------------------------------------------------------

export interface SurfaceFeatures {
  status: 'ok' | 'partial' | 'stale' | 'unavailable';
  atmIv1d: number | null;
  atmIv5d: number | null;
  atmIv21d: number | null;
  ivOverRvRatio: number | null;
  skew25Delta: number | null;
  straddleExpectedMovePct: number | null;
  dealerGexProxy: number | null;
  atmSpreadPct: number | null;
  observedAt: string | null;
}

export interface CatalystFeatures {
  hasScheduledMacroWithin24h: boolean;
  hasScheduledEarningsWithin24h: boolean;
  catalystCount24h: number;
  /** Realized macro surprise score [-1, 1] from last 24h */
  macroSurpriseScore: number;
}

export interface TsfmPriorInput {
  status: 'ok' | 'stale' | 'unavailable';
  modelName: string; // e.g. 'chronos-2-120m'
  observedAt: string | null;
  predVol: number | null;
  quantiles: QuantileVector | null;
}

export interface ForecastFeatureInput {
  symbol: string;
  horizon: QuantHorizon;
  decisionAt: string;
  har: HarRvJResult;
  hmmProbs: [number, number, number];
  hmmRegime: RegimeLabel;
  hawkes: HawkesFeatures;
  surface: SurfaceFeatures;
  catalyst: CatalystFeatures;
  /** Optional 5-day / 21-day momentum & cross-asset signals */
  momentum5d?: number | null;
  momentum21d?: number | null;
  vixLevel?: number | null;
  vixChg1d?: number | null;
  vixChg5d?: number | null;
  vixTermSlope?: number | null;
  tnxChg5d?: number | null;
  hygRet5d?: number | null;
  tsfmPrior?: TsfmPriorInput | null;
  /** Optional Colab-trained artifacts loaded from quant_models */
  artifacts?: Partial<Record<'gbdt_catboost_mq' | 'gbdt_lgbm_q' | 'linear_quantile', TreeModelArtifact>>;
}

export interface HorizonForecastOutput {
  horizon: QuantHorizon;
  dataStatus: 'ok' | 'partial' | 'stale' | 'unavailable';
  componentsStatus: {
    harRvJ: HarRvJResult['status'];
    optionsSurface: SurfaceFeatures['status'];
    newsHawkes: HawkesFeatures['status'];
    tsfmPrior: 'ok' | 'stale' | 'unavailable';
  };
  features: Record<string, number>;
  expertPredictions: Partial<Record<ExpertName, QuantileVector>>;
  rawBlendedQuantiles: QuantileVector | null;
  quantiles: QuantileVector | null;
  crossedBeforeRearrangement: boolean;
  predictedVol: number | null;
  /** Probability of negative tail exceeding 2% (used for cross-horizon vetoes) */
  downsideTailWidth: number | null;
}

/**
 * Builds the flat numeric feature map used by local experts and Colab GBDT artifacts.
 * Missing optional features stay NaN (native GBDT missing routing), NEVER silently coerced to 0
 * when distinguishing unavailable from neutral matters.
 */
export function buildFeatureVector(input: ForecastFeatureInput): Record<string, number> {
  const predVol = horizonPredVol(input.har, input.horizon);
  const horizonDays = input.horizon === '1d' ? 1 : input.horizon === '1w' ? 5 : 21;
  const ivHorizon = input.horizon === '1d'
    ? (input.surface.atmIv1d ? input.surface.atmIv1d / Math.sqrt(252) : null)
    : input.horizon === '1w'
      ? (input.surface.atmIv5d ? input.surface.atmIv5d * Math.sqrt(5 / 252) : null)
      : (input.surface.atmIv21d ? input.surface.atmIv21d * Math.sqrt(21 / 252) : null);
  const vixHorizon = typeof input.vixLevel === 'number' && Number.isFinite(input.vixLevel) && input.vixLevel > 0
    ? (input.vixLevel / 100) * Math.sqrt(horizonDays / 252)
    : null;
  const ivAnchor = ivHorizon && Number.isFinite(ivHorizon) && ivHorizon > 1e-4 ? ivHorizon : vixHorizon;
  // Iteration-2 forward-looking IV-blended volatility anchor (0.55 HAR-RV-J + 0.45 implied vol)
  const volAnchor = predVol !== null
    ? (ivAnchor !== null ? 0.55 * predVol + 0.45 * ivAnchor : predVol)
    : NaN;

  const hawkesDir = input.horizon === '1d'
    ? input.hawkes.directionalFast
    : input.horizon === '1w'
      ? input.hawkes.directionalMedium
      : input.hawkes.directionalSlow;

  return {
    har_pred_vol: predVol ?? NaN,
    vol_anchor: volAnchor,
    har_rv_daily: input.har.rvDaily ?? NaN,
    har_continuous_daily: input.har.continuousDaily ?? NaN,
    har_continuous_weekly: input.har.continuousWeekly ?? NaN,
    har_continuous_monthly: input.har.continuousMonthly ?? NaN,
    har_jump_ratio: input.har.jumpRatio ?? NaN,
    hmm_p_calm: input.hmmProbs[0],
    hmm_p_elevated: input.hmmProbs[1],
    hmm_p_stress: input.hmmProbs[2],
    hawkes_dir: input.hawkes.status === 'ok' ? hawkesDir : NaN,
    hawkes_vol_expand: input.hawkes.status === 'ok' ? input.hawkes.volExpansionIntensity : NaN,
    hawkes_attention: input.hawkes.status === 'ok' ? input.hawkes.attentionCluster : NaN,
    opt_atm_iv_1d: input.surface.atmIv1d ?? NaN,
    opt_atm_iv_5d: input.surface.atmIv5d ?? NaN,
    opt_atm_iv_21d: input.surface.atmIv21d ?? NaN,
    opt_iv_over_rv: input.surface.ivOverRvRatio ?? NaN,
    opt_skew_25d: input.surface.skew25Delta ?? NaN,
    opt_straddle_move: input.surface.straddleExpectedMovePct ?? NaN,
    opt_dealer_gex: input.surface.dealerGexProxy ?? NaN,
    catalyst_macro_24h: input.catalyst.hasScheduledMacroWithin24h ? 1 : 0,
    catalyst_earnings_24h: input.catalyst.hasScheduledEarningsWithin24h ? 1 : 0,
    catalyst_macro_surprise: input.catalyst.macroSurpriseScore,
    mom_5d: input.momentum5d ?? NaN,
    mom_21d: input.momentum21d ?? NaN,
    vix_level: input.vixLevel ?? NaN,
    vix_chg_1d: input.vixChg1d ?? NaN,
    vix_chg_5d: input.vixChg5d ?? NaN,
    vix_term_slope: input.vixTermSlope ?? NaN,
    tnx_chg_5d: input.tnxChg5d ?? NaN,
    hyg_ret_5d: input.hygRet5d ?? NaN,
    tsfm_pred_vol: input.tsfmPrior?.status === 'ok' ? (input.tsfmPrior.predVol ?? NaN) : NaN,
  };
}

function buildStudentTQuantiles(meanLogRet: number, scaleVol: number, skewTilt = 0): QuantileVector {
  const sigma = Math.max(1e-4, scaleVol);
  const raw = STUDENT_T5_Z.map((z) => {
    // Negative skew adjustment: widens left tail slightly in stressed/skewed regimes
    const asym = z < 0 ? 1 + Math.max(0, -skewTilt) * 0.25 : 1 + Math.max(0, skewTilt) * 0.15;
    const val = meanLogRet + z * sigma * asym;
    return Math.round(val * 1_000_000) / 1_000_000;
  });
  return monotoneRearrange(raw);
}

/**
 * Generates multi-horizon conditional return quantiles from all available experts,
 * blends them using Normal-Hedge expert weights (excluding unavailable experts and SKIP from density blend),
 * and enforces Monotone Rearrangement.
 */
export function forecastMultiHorizon(
  input: ForecastFeatureInput,
  expertWeights: Partial<Record<ExpertName, number>>,
): HorizonForecastOutput {
  const features = buildFeatureVector(input);
  const baseVol = horizonPredVol(input.har, input.horizon);
  const tsfmStatus = input.tsfmPrior?.status ?? 'unavailable';
  const componentsStatus = {
    harRvJ: input.har.status,
    optionsSurface: input.surface.status,
    newsHawkes: input.hawkes.status,
    tsfmPrior: tsfmStatus,
  };

  // Required backbone check: never invent a forecast if HAR-RV-J is unavailable or non-positive/non-finite
  if (input.har.status === 'unavailable' || !(baseVol !== null && Number.isFinite(baseVol) && baseVol > 0)) {
    return {
      horizon: input.horizon,
      dataStatus: 'unavailable',
      componentsStatus,
      features,
      expertPredictions: {},
      rawBlendedQuantiles: null,
      quantiles: null,
      crossedBeforeRearrangement: false,
      predictedVol: null,
      downsideTailWidth: null,
    };
  }

  // Horizon-specific drift & volatility conditioning (empirical reality: drift is tiny vs vol!)
  const stressMult = 1 + 0.35 * input.hmmProbs[2] + 0.12 * input.hmmProbs[1];
  const catalystMult = (input.catalyst.hasScheduledMacroWithin24h || input.catalyst.hasScheduledEarningsWithin24h)
    ? (input.horizon === '1d' ? 1.25 : 1.08)
    : 1.0;
  // Subtle GEX dampening (Cboe Jan 2025: positive GEX slightly dampens RV, negative GEX modestly adds)
  const gexAdj = Number.isFinite(features.opt_dealer_gex) ? 1 - Math.max(-0.08, Math.min(0.05, features.opt_dealer_gex * 0.05)) : 1.0;
  // VIX term-structure backwardation (VIX > VIX3M) signals acute near-term shock risk -> widen tails up to +15%
  const termMult = Number.isFinite(features.vix_term_slope) && features.vix_term_slope > 0
    ? 1 + Math.min(0.15, features.vix_term_slope * 0.8)
    : 1.0;
  const creditSkewPenalty = Number.isFinite(features.hyg_ret_5d) && features.hyg_ret_5d < -0.012
    ? -Math.min(0.20, Math.abs(features.hyg_ret_5d) * 5)
    : 0;
  const baseSkewTilt = Number.isFinite(features.opt_skew_25d) ? -Math.max(-0.5, Math.min(0.5, features.opt_skew_25d)) : -0.15 * input.hmmProbs[2];
  const skewTilt = Math.max(-0.6, Math.min(0.5, baseSkewTilt + creditSkewPenalty));

  // Blend HAR-RV-J with live options implied move (if fresh), falling back to fresh VIX if options surface is absent
  const optVolHorizon = input.horizon === '1d'
    ? (input.surface.atmIv1d ? input.surface.atmIv1d / Math.sqrt(252) : null)
    : input.horizon === '1w'
      ? (input.surface.atmIv5d ? input.surface.atmIv5d * Math.sqrt(5 / 252) : null)
      : (input.surface.atmIv21d ? input.surface.atmIv21d * Math.sqrt(21 / 252) : null);

  const vixHorizonVol = Number.isFinite(features.vix_level) && features.vix_level > 0
    ? (features.vix_level / 100) * Math.sqrt((input.horizon === '1d' ? 1 : input.horizon === '1w' ? 5 : 21) / 252)
    : null;

  const harConditioned = baseVol * stressMult * catalystMult * gexAdj * termMult;
  const effectiveVol = optVolHorizon && Number.isFinite(optVolHorizon) && optVolHorizon > 0
    ? 0.55 * harConditioned + 0.45 * optVolHorizon
    : vixHorizonVol !== null
      ? 0.60 * harConditioned + 0.40 * vixHorizonVol
      : harConditioned;

  const expertPredictions: Partial<Record<ExpertName, QuantileVector>> = {};

  // Expert 1: HAR-RV-J + Regularized Linear Drift (uses registered linear_quantile champion when present)
  const linearDriftScale = input.horizon === '1d' ? 0.0004 : input.horizon === '1w' ? 0.0012 : 0.0035;
  const momSignal = input.horizon === '1m'
    ? (Number.isFinite(features.mom_21d) ? Math.tanh(features.mom_21d * 8) : 0)
    : (Number.isFinite(features.mom_5d) ? Math.tanh(features.mom_5d * 12) : 0);
  const macroSignal = input.catalyst.macroSurpriseScore * (input.horizon === '1d' ? 0.0012 : 0.002);
  if (input.artifacts?.linear_quantile) {
    const q = evaluateFamilyArtifact('linear_quantile', input.artifacts.linear_quantile, features, effectiveVol);
    if (q !== null) expertPredictions.har_rv_j_linear = q;
  } else {
    expertPredictions.har_rv_j_linear = buildStudentTQuantiles(
      linearDriftScale * (0.25 + 0.5 * momSignal) + macroSignal,
      effectiveVol,
      skewTilt,
    );
  }

  // Expert 2: CatBoost MultiQuantile (Colab artifact if loaded, else monotone-regularized shallow proxy)
  if (input.artifacts?.gbdt_catboost_mq) {
    const q = evaluateFamilyArtifact('gbdt_catboost_mq', input.artifacts.gbdt_catboost_mq, features, effectiveVol);
    if (q !== null) expertPredictions.gbdt_catboost_mq = q;
  } else {
    const hawkesNudge = Number.isFinite(features.hawkes_dir) ? features.hawkes_dir * effectiveVol * 0.14 : 0;
    const volExpand = Number.isFinite(features.hawkes_vol_expand) ? 1 + Math.max(-0.15, Math.min(0.25, features.hawkes_vol_expand * 0.2)) : 1;
    expertPredictions.gbdt_catboost_mq = buildStudentTQuantiles(
      hawkesNudge + macroSignal * 0.8,
      effectiveVol * volExpand,
      skewTilt - 0.08 * input.hmmProbs[2],
    );
  }

  // Expert 3: LightGBM Quantile with Monotone Tail-Width Constraint (non-decreasing in HAR-RV & catalyst)
  if (input.artifacts?.gbdt_lgbm_q) {
    const q = evaluateFamilyArtifact('gbdt_lgbm_q', input.artifacts.gbdt_lgbm_q, features, effectiveVol);
    if (q !== null) expertPredictions.gbdt_lgbm_q = q;
  } else {
    const ivRvMeanRev = Number.isFinite(features.opt_iv_over_rv) && features.opt_iv_over_rv > 1.25 ? 0.94 : 1.04;
    expertPredictions.gbdt_lgbm_q = buildStudentTQuantiles(
      macroSignal * 0.6 + linearDriftScale * 0.2,
      effectiveVol * ivRvMeanRev,
      skewTilt,
    );
  }

  // Expert 4: News Hawkes Specialist (only active if Hawkes news status is 'ok')
  if (input.hawkes.status === 'ok') {
    const hDir = Number.isFinite(features.hawkes_dir) ? features.hawkes_dir : 0;
    const hVol = Number.isFinite(features.hawkes_vol_expand) ? features.hawkes_vol_expand : 0;
    expertPredictions.news_hawkes_specialist = buildStudentTQuantiles(
      hDir * effectiveVol * 0.25,
      effectiveVol * (1 + Math.max(-0.2, Math.min(0.35, hVol * 0.3))),
      skewTilt + hDir * 0.1,
    );
  }

  // Expert 5: Chronos-2 TSFM Volatility & Covariate Prior (only when fresh)
  if (input.tsfmPrior?.status === 'ok' && input.tsfmPrior.quantiles) {
    expertPredictions.tsfm_prior = monotoneRearrange(input.tsfmPrior.quantiles);
  }

  // Weighted quantile blend across all active non-SKIP experts
  const activeNames = (Object.keys(expertPredictions) as ExpertName[]).filter(n => n !== 'SKIP' && expertPredictions[n]);
  if (activeNames.length === 0) {
    return {
      horizon: input.horizon,
      dataStatus: 'unavailable',
      componentsStatus,
      features,
      expertPredictions,
      rawBlendedQuantiles: null,
      quantiles: null,
      crossedBeforeRearrangement: false,
      predictedVol: null,
      downsideTailWidth: null,
    };
  }
  let weightSum = 0;
  const normalizedWeights = new Map<ExpertName, number>();
  for (const name of activeNames) {
    const w = Math.max(1e-4, expertWeights[name] ?? (1 / activeNames.length));
    normalizedWeights.set(name, w);
    weightSum += w;
  }

  const rawBlend = new Array<number>(QUANTILE_LEVELS.length).fill(0);
  for (const name of activeNames) {
    const w = normalizedWeights.get(name)! / weightSum;
    const qVec = expertPredictions[name]!;
    for (let i = 0; i < QUANTILE_LEVELS.length; i++) rawBlend[i] += w * qVec[i];
  }
  const roundedRaw = rawBlend.map(v => Math.round(v * 1_000_000) / 1_000_000) as unknown as QuantileVector;
  const crossed = hasQuantileCrossing(roundedRaw);
  const quantiles = monotoneRearrange(roundedRaw);

  // Aggregate status reflects ALL components honestly
  const anyPartial = input.har.status === 'partial' || input.surface.status !== 'ok' || input.hawkes.status !== 'ok';
  const dataStatus: HorizonForecastOutput['dataStatus'] = anyPartial ? 'partial' : 'ok';

  return {
    horizon: input.horizon,
    dataStatus,
    componentsStatus,
    features,
    expertPredictions,
    rawBlendedQuantiles: roundedRaw,
    quantiles,
    crossedBeforeRearrangement: crossed,
    predictedVol: Math.round(effectiveVol * 1_000_000) / 1_000_000,
    downsideTailWidth: Math.round((quantiles[4] - quantiles[1]) * 1_000_000) / 1_000_000,
  };
}

/**
 * Cross-horizon conditioning check: blocks short-put / credit-spread 1DTE structures
 * when 1w or 1m 10th-percentile downside tail widens sharply relative to baseline.
 */
export function higherHorizonVeto(
  forecast1w: HorizonForecastOutput | null,
  forecast1m: HorizonForecastOutput | null,
): { blockShortPut: boolean; blockShortCall: boolean; reasons: string[] } {
  const reasons: string[] = [];
  let blockShortPut = false;
  let blockShortCall = false;

  if (forecast1w?.quantiles) {
    const q10 = forecast1w.quantiles[1];
    const q90 = forecast1w.quantiles[7];
    if (q10 <= -0.032) {
      blockShortPut = true;
      reasons.push(`1w 10th-percentile downside tail wide (${(q10 * 100).toFixed(2)}%)`);
    }
    if (q90 >= 0.035) {
      blockShortCall = true;
      reasons.push(`1w 90th-percentile upside tail wide (+${(q90 * 100).toFixed(2)}%)`);
    }
  }
  if (forecast1m?.quantiles) {
    const q10 = forecast1m.quantiles[1];
    if (q10 <= -0.065) {
      blockShortPut = true;
      reasons.push(`1m 10th-percentile downside tail wide (${(q10 * 100).toFixed(2)}%)`);
    }
  }
  return { blockShortPut, blockShortCall, reasons };
}
