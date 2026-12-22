import { addTradingSessions, nyDate, subtractTradingSessions } from '../quant/calendar';

export type TradingHorizon = '1d' | '5d' | '20d';
export const TRADING_HORIZONS: readonly TradingHorizon[] = ['1d', '5d', '20d'];
export const TRADING_HORIZON_DAYS: Record<TradingHorizon, number> = { '1d': 1, '5d': 5, '20d': 20 };

export type FactorName =
  | 'trend_momentum'
  | 'mean_reversion'
  | 'volume_flow'
  | 'relative_strength'
  | 'volatility_regime'
  | 'news_sentiment';

export const FACTOR_NAMES: readonly FactorName[] = [
  'trend_momentum',
  'mean_reversion',
  'volume_flow',
  'relative_strength',
  'volatility_regime',
  'news_sentiment',
];

export interface DailyBar {
  symbol: string;
  sessionDate: string; // YYYY-MM-DD (America/New_York trading date)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  observedAtMs: number;
  fetchedAtMs?: number;
  source?: string;
}

export interface TickerNewsSignal {
  id: string;
  publishedAtMs: number;
  receivedAtMs: number;
  /** Signed polarity in [-1, 1] */
  polarity: number;
  /** Materiality weight in [0, 1] */
  weight: number;
  title?: string;
}

export interface FactorBreakdown {
  name: FactorName;
  label: string;
  score: number | null; // [-1, +1] directional score; null = unavailable (never coerced to 0)
  weight: number;
  contribution: number;
  detail: string;
}

export interface StockMovementPrediction {
  symbol: string;
  horizon: TradingHorizon;
  decisionAt: string;
  targetSession: string;
  baselinePrice: number | null;
  baselineDate: string | null;
  baselineObservedAt: string | null;
  dataStatus: 'ok' | 'partial' | 'stale' | 'unavailable';
  action: 'BUY' | 'SHORT' | 'HOLD' | 'SKIP';
  probUp: number | null;
  expectedReturnPct: number | null;
  q10Pct: number | null;
  q50Pct: number | null;
  q90Pct: number | null;
  confidence: number | null;
  annualizedVolPct: number | null;
  atrPct: number | null;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
  suggestedPositionPct: number;
  factors: FactorBreakdown[];
  weights: Record<FactorName, number>;
  coverageRatio: number;
  rationale: string;
}

export function defaultFactorWeights(horizon: TradingHorizon): Record<FactorName, number> {
  if (horizon === '1d') {
    return {
      trend_momentum: 0.14,
      mean_reversion: 0.28,
      volume_flow: 0.20,
      relative_strength: 0.14,
      volatility_regime: 0.10,
      news_sentiment: 0.14,
    };
  }
  if (horizon === '20d') {
    return {
      trend_momentum: 0.34,
      mean_reversion: 0.08,
      volume_flow: 0.14,
      relative_strength: 0.26,
      volatility_regime: 0.10,
      news_sentiment: 0.08,
    };
  }
  // 5d balanced swing horizon
  return {
    trend_momentum: 0.24,
    mean_reversion: 0.18,
    volume_flow: 0.18,
    relative_strength: 0.20,
    volatility_regime: 0.10,
    news_sentiment: 0.10,
  };
}

const r4 = (v: number) => Math.round(v * 10000) / 10000;
const r2 = (v: number) => Math.round(v * 100) / 100;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function sma(values: number[], period: number): number | null {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return sum / period;
}

function sampleStd(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  let sq = 0;
  for (const v of values) sq += (v - mean) * (v - mean);
  return Math.sqrt(sq / (values.length - 1));
}

function computeRSI(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  const start = closes.length - period;
  for (let i = start; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss < 1e-12) return avgGain > 0 ? 100 : 50;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function computeATR(bars: DailyBar[], period = 14): number | null {
  if (bars.length < period + 1) return null;
  let trSum = 0;
  for (let i = bars.length - period; i < bars.length; i++) {
    const cur = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose),
    );
    trSum += tr;
  }
  return trSum / period;
}

/** Parkinson range-based daily volatility estimator (uses intraday high/low for cleaner vol estimate) */
function parkinsonVol(bars: DailyBar[], window: number): number | null {
  if (bars.length < window) return null;
  const slice = bars.slice(-window);
  let sum = 0;
  let valid = 0;
  for (const b of slice) {
    if (b.high > 0 && b.low > 0 && b.high >= b.low) {
      const hl = Math.log(b.high / b.low);
      sum += hl * hl;
      valid++;
    }
  }
  if (valid < Math.max(5, Math.floor(window * 0.7))) return null;
  return Math.sqrt(sum / (4 * Math.LN2 * valid));
}

export interface PredictOptions {
  symbol: string;
  horizon?: TradingHorizon;
  bars: DailyBar[];
  benchmarkBars?: DailyBar[];
  news?: TickerNewsSignal[];
  weights?: Partial<Record<FactorName, number>>;
  macroRegime?: 'calm' | 'elevated' | 'stress' | null;
  nowMs?: number;
  /** Set true inside historical walk-forward replay where bars end at historical date */
  historicalReplay?: boolean;
}

/**
 * Strictly point-in-time multi-factor stock movement predictor.
 * - Filters bars and news strictly to observedAt <= nowMs (never peeks ahead).
 * - Preserves unavailable/stale states explicitly (never silently fabricates 0s).
 * - Outputs calibrated P(up), return distribution [q10, q50, q90], stop/target levels, and factor attribution.
 */
export function predictStockMovement(options: PredictOptions): StockMovementPrediction {
  const symbol = String(options.symbol || '').trim().toUpperCase();
  const horizon: TradingHorizon = options.horizon ?? '5d';
  const nowMs = options.nowMs ?? Date.now();
  const decisionAt = new Date(nowMs).toISOString();
  const horizonDays = TRADING_HORIZON_DAYS[horizon];
  const baseWeights = { ...defaultFactorWeights(horizon), ...(options.weights ?? {}) };

  // Normalize weights to sum to 1
  const rawWSum = FACTOR_NAMES.reduce((s, f) => s + Math.max(0.01, baseWeights[f]), 0);
  const weights = Object.fromEntries(
    FACTOR_NAMES.map((f) => [f, r4(Math.max(0.01, baseWeights[f]) / rawWSum)]),
  ) as Record<FactorName, number>;

  // Strictly causal PIT bar filter & deduplication by sessionDate
  const barMap = new Map<string, DailyBar>();
  for (const b of options.bars) {
    if (
      b.observedAtMs <= nowMs &&
      Number.isFinite(b.open) && b.open > 0 &&
      Number.isFinite(b.high) && b.high > 0 &&
      Number.isFinite(b.low) && b.low > 0 &&
      Number.isFinite(b.close) && b.close > 0 &&
      b.high >= b.low
    ) {
      barMap.set(b.sessionDate, b);
    }
  }
  const bars = [...barMap.values()].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  const fallbackTarget = addTradingSessions(nyDate(nowMs), horizonDays).date;
  if (bars.length < 30) {
    return {
      symbol,
      horizon,
      decisionAt,
      targetSession: bars.length ? addTradingSessions(bars[bars.length - 1].sessionDate, horizonDays).date : fallbackTarget,
      baselinePrice: bars.length ? r4(bars[bars.length - 1].close) : null,
      baselineDate: bars.length ? bars[bars.length - 1].sessionDate : null,
      baselineObservedAt: bars.length ? new Date(bars[bars.length - 1].observedAtMs).toISOString() : null,
      dataStatus: 'unavailable',
      action: 'SKIP',
      probUp: null,
      expectedReturnPct: null,
      q10Pct: null,
      q50Pct: null,
      q90Pct: null,
      confidence: null,
      annualizedVolPct: null,
      atrPct: null,
      stopLossPrice: null,
      takeProfitPrice: null,
      suggestedPositionPct: 0,
      factors: FACTOR_NAMES.map((name) => ({ name, label: factorLabel(name), score: null, weight: weights[name], contribution: 0, detail: 'Insufficient daily bar history (<30 sessions)' })),
      weights,
      coverageRatio: 0,
      rationale: `Insufficient history for ${symbol} (${bars.length}/30 trading sessions required).`,
    };
  }

  const latest = bars[bars.length - 1];
  const targetSession = addTradingSessions(latest.sessionDate, horizonDays).date;

  // Temporal freshness check (skipped in historical walk-forward replay where nowMs == latest bar time)
  let isStale = false;
  if (!options.historicalReplay) {
    const twoSessionsBack = subtractTradingSessions(nyDate(nowMs), 2).date;
    if (latest.sessionDate < twoSessionsBack) {
      isStale = true;
    }
  }

  const closes = bars.map((b) => b.close);
  const logRets: number[] = [];
  for (let i = 1; i < closes.length; i++) logRets.push(Math.log(closes[i] / closes[i - 1]));

  const vol20Cc = sampleStd(logRets.slice(-20)) ?? 0.015;
  const vol60Cc = sampleStd(logRets.slice(-Math.min(60, logRets.length))) ?? vol20Cc;
  const vol20Pk = parkinsonVol(bars, 20);
  const dailyVol = Math.max(0.004, vol20Pk !== null ? 0.55 * vol20Cc + 0.45 * vol20Pk : vol20Cc);
  const annualizedVolPct = r2(dailyVol * Math.sqrt(252) * 100);
  const atr = computeATR(bars, 14) ?? (latest.close * dailyVol * 1.25);
  const atrPct = r2((atr / latest.close) * 100);

  // -------------------------------------------------------------------------
  // Factor 1: Trend & Risk-Adjusted Momentum (20d/60d return + SMA alignment)
  // -------------------------------------------------------------------------
  const sma20 = sma(closes, 20)!;
  const sma50 = sma(closes, Math.min(50, closes.length))!;
  const ret20 = Math.log(latest.close / closes[closes.length - 21]);
  const ret60 = closes.length >= 61 ? Math.log(latest.close / closes[closes.length - 61]) : ret20;
  const trendZ20 = ret20 / (dailyVol * Math.sqrt(20));
  const trendZ60 = ret60 / (dailyVol * Math.sqrt(Math.min(60, closes.length - 1)));
  const maSpread = (sma20 - sma50) / Math.max(sma50 * dailyVol * 4, 1e-6);
  const priceVsMa20 = (latest.close - sma20) / Math.max(sma20 * dailyVol * 3, 1e-6);
  const trendScore = clamp(Math.tanh(0.42 * trendZ20 + 0.28 * trendZ60 + 0.20 * maSpread + 0.10 * priceVsMa20), -1, 1);

  // -------------------------------------------------------------------------
  // Factor 2: Mean Reversion (RSI-14 + 5d stretch + Bollinger Z-score, trend-dampened)
  // -------------------------------------------------------------------------
  const rsi14 = computeRSI(closes, 14) ?? 50;
  const ret5 = Math.log(latest.close / closes[closes.length - 6]);
  const stretch5Z = ret5 / (dailyVol * Math.sqrt(5));
  const bbStd = sampleStd(closes.slice(-20)) ?? (latest.close * dailyVol);
  const bbZ = (latest.close - sma20) / Math.max(bbStd, 1e-6);
  // Dampen mean reversion when macro trend is extreme so we don't blindly fade breakouts/crashes
  const trendDamp = 1 - 0.45 * Math.abs(trendScore);
  const mrRaw = (50 - rsi14) / 28 - 0.45 * stretch5Z - 0.30 * bbZ;
  const meanRevScore = clamp(Math.tanh(mrRaw * 0.55) * trendDamp, -1, 1);

  // -------------------------------------------------------------------------
  // Factor 3: Volume & Accumulation Flow (Relative Volume Z × Close Location Value)
  // -------------------------------------------------------------------------
  const recentVols = bars.slice(-21).map((b) => b.volume).filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  let volumeScore: number | null = null;
  let volumeDetail = 'Volume unavailable';
  if (recentVols.length >= 10 && latest.volume !== null && latest.volume > 0) {
    const avgVol = recentVols.slice(0, -1).reduce((a, b) => a + b, 0) / Math.max(1, recentVols.length - 1);
    const relVol = latest.volume / Math.max(avgVol, 1);
    // 5-day weighted close location value (CLV): +1 near high, -1 near low
    let flowSum = 0;
    let wSum = 0;
    const slice5 = bars.slice(-5);
    for (let i = 0; i < slice5.length; i++) {
      const b = slice5[i];
      const range = Math.max(b.high - b.low, b.close * 1e-4);
      const clv = ((b.close - b.low) - (b.high - b.close)) / range;
      const w = (i + 1) * (b.volume && avgVol > 0 ? Math.min(2.5, b.volume / avgVol) : 1);
      flowSum += clv * w;
      wSum += w;
    }
    const weightedClv = wSum > 0 ? flowSum / wSum : 0;
    volumeScore = clamp(Math.tanh(weightedClv * (0.7 + 0.5 * Math.min(2.5, relVol))), -1, 1);
    volumeDetail = `Rel vol ${relVol.toFixed(2)}× · 5d accumulation ${weightedClv >= 0 ? '+' : ''}${(weightedClv * 100).toFixed(0)}%`;
  }

  // -------------------------------------------------------------------------
  // Factor 4: Cross-Sectional Relative Strength vs SPY Benchmark (Beta-Adjusted Alpha)
  // -------------------------------------------------------------------------
  let relStrengthScore: number | null = null;
  let relStrengthDetail = 'SPY benchmark bars unavailable';
  if (options.benchmarkBars && options.benchmarkBars.length >= 21 && symbol !== 'SPY') {
    const benchByDate = new Map<string, DailyBar>();
    for (const b of options.benchmarkBars) {
      if (b.observedAtMs <= nowMs && Number.isFinite(b.close) && b.close > 0) benchByDate.set(b.sessionDate, b);
    }
    const paired: Array<{ sRet: number; bRet: number }> = [];
    for (let i = Math.max(1, bars.length - 25); i < bars.length; i++) {
      const bCur = benchByDate.get(bars[i].sessionDate);
      const bPrev = benchByDate.get(bars[i - 1].sessionDate);
      if (bCur && bPrev) {
        paired.push({
          sRet: Math.log(bars[i].close / bars[i - 1].close),
          bRet: Math.log(bCur.close / bPrev.close),
        });
      }
    }
    if (paired.length >= 15) {
      const meanS = paired.reduce((a, p) => a + p.sRet, 0) / paired.length;
      const meanB = paired.reduce((a, p) => a + p.bRet, 0) / paired.length;
      let cov = 0;
      let varB = 0;
      for (const p of paired) {
        cov += (p.sRet - meanS) * (p.bRet - meanB);
        varB += (p.bRet - meanB) ** 2;
      }
      const beta = varB > 1e-10 ? clamp(cov / varB, 0.2, 2.5) : 1.0;
      const recent10 = paired.slice(-10);
      const excess10 = recent10.reduce((a, p) => a + (p.sRet - beta * p.bRet), 0);
      const excessZ = excess10 / (dailyVol * Math.sqrt(10));
      relStrengthScore = clamp(Math.tanh(excessZ * 0.75), -1, 1);
      relStrengthDetail = `10d beta-adj alpha ${excess10 >= 0 ? '+' : ''}${(excess10 * 100).toFixed(2)}% (β=${beta.toFixed(2)})`;
    }
  } else if (symbol === 'SPY') {
    // For SPY itself, use 10d vs 60d risk-adjusted trend persistence as self-strength
    const ret10 = Math.log(latest.close / closes[closes.length - 11]);
    relStrengthScore = clamp(Math.tanh((ret10 / (dailyVol * Math.sqrt(10))) * 0.5), -1, 1);
    relStrengthDetail = `Benchmark 10d move ${(ret10 * 100).toFixed(2)}%`;
  }

  // -------------------------------------------------------------------------
  // Factor 5: Volatility Regime (Short vs Long Vol Compression / Stress)
  // -------------------------------------------------------------------------
  const vol5 = sampleStd(logRets.slice(-5)) ?? dailyVol;
  const volRatio = vol5 / Math.max(vol60Cc, 0.004);
  // Calm compression slightly favors trend continuation; stress spike tilts cautious/defensive
  let volRegimeRaw = (1.0 - volRatio) * 0.65;
  if (options.macroRegime === 'stress') volRegimeRaw -= 0.45;
  else if (options.macroRegime === 'elevated') volRegimeRaw -= 0.15;
  else if (options.macroRegime === 'calm') volRegimeRaw += 0.12;
  const volRegimeScore = clamp(Math.tanh(volRegimeRaw), -1, 1);
  const volRegimeDetail = `5d/60d vol ratio ${volRatio.toFixed(2)}×${options.macroRegime ? ` · HMM ${options.macroRegime}` : ''}`;

  // -------------------------------------------------------------------------
  // Factor 6: Strictly PIT News & Catalyst Sentiment (Optional)
  // -------------------------------------------------------------------------
  let newsScore: number | null = null;
  let newsDetail = 'No recent ticker news';
  const eligibleNews = (options.news ?? []).filter(
    (n) => n.receivedAtMs <= nowMs && n.publishedAtMs <= nowMs && nowMs - n.publishedAtMs <= 7 * 86_400_000,
  );
  if (eligibleNews.length > 0) {
    const halfLifeHours = horizon === '1d' ? 12 : horizon === '5d' ? 48 : 120;
    const lambda = Math.LN2 / halfLifeHours;
    let num = 0;
    let den = 0;
    for (const n of eligibleNews) {
      const ageH = Math.max(0, (nowMs - n.publishedAtMs) / 3_600_000);
      const w = Math.max(0.1, n.weight) * Math.exp(-lambda * ageH);
      num += clamp(n.polarity, -1, 1) * w;
      den += w;
    }
    if (den > 0) {
      // Scale softly with article count so 1 minor mention stays modest
      const countScale = Math.min(1, Math.sqrt(eligibleNews.length / 2.5));
      newsScore = clamp(Math.tanh((num / den) * 1.35 * countScale), -1, 1);
      newsDetail = `${eligibleNews.length} PIT ${eligibleNews.length === 1 ? 'story' : 'stories'} · polarity ${newsScore >= 0 ? '+' : ''}${newsScore.toFixed(2)}`;
    }
  }

  // Combine available factors honestly without coercing unavailable factors to 0
  const rawFactors: Array<{ name: FactorName; score: number | null; detail: string }> = [
    { name: 'trend_momentum', score: r4(trendScore), detail: `20d ${(ret20 * 100).toFixed(1)}% · SMA20 ${latest.close >= sma20 ? 'above' : 'below'} (${r2(sma20)})` },
    { name: 'mean_reversion', score: r4(meanRevScore), detail: `RSI-14 ${rsi14.toFixed(0)} · 5d ${(ret5 * 100).toFixed(1)}% · BB z=${bbZ.toFixed(2)}` },
    { name: 'volume_flow', score: volumeScore !== null ? r4(volumeScore) : null, detail: volumeDetail },
    { name: 'relative_strength', score: relStrengthScore !== null ? r4(relStrengthScore) : null, detail: relStrengthDetail },
    { name: 'volatility_regime', score: r4(volRegimeScore), detail: volRegimeDetail },
    { name: 'news_sentiment', score: newsScore !== null ? r4(newsScore) : null, detail: newsDetail },
  ];

  let availableWeight = 0;
  let weightedSignal = 0;
  const factors: FactorBreakdown[] = [];
  for (const f of rawFactors) {
    const w = weights[f.name];
    if (f.score !== null) {
      availableWeight += w;
      weightedSignal += w * f.score;
    }
    factors.push({
      name: f.name,
      label: factorLabel(f.name),
      score: f.score,
      weight: w,
      contribution: f.score !== null ? r4(w * f.score) : 0,
      detail: f.detail,
    });
  }

  const coverageRatio = r4(availableWeight);
  // Normalize active signal and shrink modestly when coverage < 1
  const composite = availableWeight > 0 ? (weightedSignal / availableWeight) * (0.65 + 0.35 * availableWeight) : 0;

  // Factor agreement measures how consistently non-null factors point in the same direction
  const activeScores = factors.map((f) => f.score).filter((s): s is number => s !== null);
  const sameSign = activeScores.filter((s) => Math.sign(s) === Math.sign(composite) && Math.abs(s) >= 0.08).length;
  const agreement = activeScores.length > 0 ? sameSign / activeScores.length : 0;

  // Calibrated probability (conservatively bounded in [0.22, 0.78] — financial returns are noisy!)
  const probUp = r4(clamp(1 / (1 + Math.exp(-composite * 1.45)), 0.22, 0.78));

  // Calibrated horizon return distribution (realistic Sharpe-bounded drift + Student-t-scaled vol bands)
  const horizonVol = dailyVol * Math.sqrt(horizonDays);
  const maxDriftVolFrac = horizon === '1d' ? 0.22 : horizon === '5d' ? 0.32 : 0.42;
  const expectedLogRet = composite * horizonVol * maxDriftVolFrac;
  const expectedReturnPct = r2((Math.exp(expectedLogRet) - 1) * 100);
  const q10Log = expectedLogRet - 1.38 * horizonVol;
  const q50Log = expectedLogRet;
  const q90Log = expectedLogRet + 1.38 * horizonVol;

  const q10Pct = r2((Math.exp(q10Log) - 1) * 100);
  const q50Pct = r2((Math.exp(q50Log) - 1) * 100);
  const q90Pct = r2((Math.exp(q90Log) - 1) * 100);

  const confidence = r4(clamp(Math.abs(probUp - 0.5) * 2 * (0.5 + 0.5 * agreement) * coverageRatio, 0, 1));

  // Action gate: abstain (HOLD / SKIP) unless edge clears conviction threshold and data is fresh
  const dataStatus: StockMovementPrediction['dataStatus'] = isStale
    ? 'stale'
    : coverageRatio < 0.85
      ? 'partial'
      : 'ok';

  const buyThreshold = horizon === '1d' ? 0.56 : 0.555;
  const shortThreshold = 1 - buyThreshold;
  let action: StockMovementPrediction['action'] = 'HOLD';
  if (isStale) {
    action = 'SKIP';
  } else if (probUp >= buyThreshold && confidence >= 0.08) {
    action = 'BUY';
  } else if (probUp <= shortThreshold && confidence >= 0.08) {
    action = 'SHORT';
  }

  // ATR-based stop-loss and take-profit prices
  const stopMult = horizon === '1d' ? 1.5 : horizon === '5d' ? 2.0 : 2.8;
  const targetMult = horizon === '1d' ? 2.2 : horizon === '5d' ? 3.2 : 4.5;
  const stopDist = Math.min(latest.close * 0.12, Math.max(latest.close * 0.015, atr * stopMult));
  const targetDist = Math.min(latest.close * 0.25, Math.max(latest.close * 0.025, atr * targetMult));

  const stopLossPrice = action === 'BUY'
    ? r2(Math.max(0.01, latest.close - stopDist))
    : action === 'SHORT'
      ? r2(latest.close + stopDist)
      : null;
  const takeProfitPrice = action === 'BUY'
    ? r2(latest.close + targetDist)
    : action === 'SHORT'
      ? r2(Math.max(0.01, latest.close - targetDist))
      : null;

  // Volatility-targeted Quarter-Kelly position sizing (capped at 10% of equity)
  const edge = Math.abs(expectedLogRet);
  const variance = Math.max(1e-4, horizonVol * horizonVol);
  const quarterKelly = 0.25 * (edge / variance);
  const volTargetCap = clamp(0.012 / Math.max(dailyVol, 0.005), 0.02, 0.10);
  const suggestedPositionPct = action === 'BUY' || action === 'SHORT'
    ? r4(clamp(Math.min(quarterKelly, volTargetCap), 0.015, 0.10))
    : 0;

  // Concise human-readable rationale driven by top contributing factors
  const topDrivers = [...factors]
    .filter((f) => f.score !== null && Math.abs(f.contribution) > 0.01)
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, 2);
  const driverText = topDrivers.length
    ? topDrivers.map((d) => `${d.label} (${d.score! >= 0 ? '+' : ''}${d.score!.toFixed(2)})`).join(', ')
    : 'balanced factors';
  const rationale = isStale
    ? `Skipped: latest daily bar (${latest.sessionDate}) is stale.`
    : action === 'HOLD'
      ? `Neutral setup (P(up) ${(probUp * 100).toFixed(1)}%) — no actionable edge across ${driverText}.`
      : `${action} ${symbol} (${horizon}): P(up) ${(probUp * 100).toFixed(1)}%, exp ${expectedReturnPct >= 0 ? '+' : ''}${expectedReturnPct.toFixed(2)}%, driven by ${driverText}.`;

  return {
    symbol,
    horizon,
    decisionAt,
    targetSession,
    baselinePrice: r4(latest.close),
    baselineDate: latest.sessionDate,
    baselineObservedAt: new Date(latest.observedAtMs).toISOString(),
    dataStatus,
    action,
    probUp,
    expectedReturnPct,
    q10Pct,
    q50Pct,
    q90Pct,
    confidence,
    annualizedVolPct,
    atrPct,
    stopLossPrice,
    takeProfitPrice,
    suggestedPositionPct,
    factors,
    weights,
    coverageRatio,
    rationale,
  };
}

/**
 * Strictly causal Exponentiated-Gradient online weight update after a prediction settles.
 * Factors whose sign matched the realized return gain weight; wrong factors lose weight;
 * a 15% uniform fixed-share floor prevents weight collapse and enables regime recovery.
 */
export function updateFactorWeights(
  currentWeights: Record<FactorName, number>,
  factors: FactorBreakdown[],
  actualReturnPct: number,
  learningRate = 0.25,
  fixedShareFloor = 0.15,
): Record<FactorName, number> {
  if (!Number.isFinite(actualReturnPct) || Math.abs(actualReturnPct) < 0.05) {
    return { ...currentWeights };
  }
  const actualDir = actualReturnPct > 0 ? 1 : -1;
  const next: Record<FactorName, number> = { ...currentWeights };
  let sum = 0;
  for (const f of factors) {
    const w = Math.max(0.01, currentWeights[f.name] ?? (1 / FACTOR_NAMES.length));
    if (f.score === null || Math.abs(f.score) < 0.05) {
      next[f.name] = w;
    } else {
      // Bounded reward in [-1, +1]: aligned score earns positive reward, opposite earns penalty
      const alignment = clamp(f.score * actualDir, -1, 1);
      next[f.name] = w * Math.exp(learningRate * alignment);
    }
    sum += next[f.name];
  }
  const K = FACTOR_NAMES.length;
  let finalSum = 0;
  for (const name of FACTOR_NAMES) {
    const norm = next[name] / Math.max(sum, 1e-12);
    next[name] = (1 - fixedShareFloor) * norm + fixedShareFloor / K;
    finalSum += next[name];
  }
  for (const name of FACTOR_NAMES) next[name] = r4(next[name] / finalSum);
  return next;
}

export function factorLabel(name: FactorName): string {
  switch (name) {
    case 'trend_momentum': return 'Trend & Momentum';
    case 'mean_reversion': return 'Mean Reversion';
    case 'volume_flow': return 'Volume Flow';
    case 'relative_strength': return 'Relative Strength';
    case 'volatility_regime': return 'Volatility Regime';
    case 'news_sentiment': return 'News Sentiment';
  }
}
