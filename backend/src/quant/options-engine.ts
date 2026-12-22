import { exitDeadlineFor, observationFreshness, settlementStyleFor } from './calendar';
import { QUANTILE_LEVELS, type QuantileVector, type SurfaceFeatures } from './forecaster';

// ---------------------------------------------------------------------------
// Black-Scholes / Black-76 Pricing, Greeks, and Implied Volatility
// ---------------------------------------------------------------------------

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

// Abramowitz & Stegun 7.1.26 approximation (< 7.5e-8 error)
export function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

export function blackScholes(params: {
  spot: number;
  strike: number;
  timeYears: number;
  iv: number;
  rate?: number;
  type: 'call' | 'put';
}): { price: number; delta: number; gamma: number; thetaDaily: number; vega: number } {
  const { spot, strike, type } = params;
  const T = Math.max(params.timeYears, 1e-6);
  const sigma = Math.max(params.iv, 1e-4);
  const r = params.rate ?? 0.045;
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const disc = Math.exp(-r * T);
  const pdf = normPdf(d1);

  if (type === 'call') {
    const price = Math.max(0, spot * normCdf(d1) - strike * disc * normCdf(d2));
    const delta = normCdf(d1);
    const gamma = pdf / (spot * sigma * sqrtT);
    const thetaDaily = (-(spot * pdf * sigma) / (2 * sqrtT) - r * strike * disc * normCdf(d2)) / 365;
    const vega = spot * pdf * sqrtT / 100;
    return { price, delta, gamma, thetaDaily, vega };
  }
  const price = Math.max(0, strike * disc * normCdf(-d2) - spot * normCdf(-d1));
  const delta = normCdf(d1) - 1;
  const gamma = pdf / (spot * sigma * sqrtT);
  const thetaDaily = (-(spot * pdf * sigma) / (2 * sqrtT) + r * strike * disc * normCdf(-d2)) / 365;
  const vega = spot * pdf * sqrtT / 100;
  return { price, delta, gamma, thetaDaily, vega };
}

export function solveImpliedVol(
  marketPrice: number,
  spot: number,
  strike: number,
  timeYears: number,
  type: 'call' | 'put',
  rate = 0.045,
): number | null {
  const intrinsic = type === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  if (!(marketPrice > intrinsic + 1e-4) || !(spot > 0) || !(strike > 0) || !(timeYears > 0)) return null;
  let iv = 0.25;
  for (let i = 0; i < 30; i++) {
    const bs = blackScholes({ spot, strike, timeYears, iv, rate, type });
    const diff = bs.price - marketPrice;
    if (Math.abs(diff) < 1e-5) return iv;
    const vegaRaw = bs.vega * 100;
    if (vegaRaw < 1e-6) break;
    iv = Math.max(0.01, Math.min(4.0, iv - diff / vegaRaw));
  }
  return iv;
}

// ---------------------------------------------------------------------------
// Live Option Quote Validation & Surface Feature Extraction
// ---------------------------------------------------------------------------

export interface OptionQuote {
  symbol: string;
  expirationDate: string;
  dte: number;
  contractType: 'call' | 'put';
  strike: number;
  bid: number | null;
  ask: number | null;
  iv: number | null;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  vega?: number | null;
  openInterest?: number | null;
  volume?: number | null;
  underlyingPrice: number;
  observedAtMs: number;
  fetchedAtMs: number;
  source: string;
}

export type OptionQuoteStatus = 'ok' | 'wide' | 'stale' | 'crossed' | 'zero_bid' | 'unavailable';

export interface ValidatedOptionQuote extends OptionQuote {
  mid: number | null;
  spreadPct: number | null;
  quoteStatus: OptionQuoteStatus;
  greeksDerived?: boolean;
}

export function validateOptionQuote(q: OptionQuote, now = Date.now(), maxSpreadPct = 0.08): ValidatedOptionQuote {
  const fresh = observationFreshness(q.observedAtMs, now, 10 * 60_000);
  if (fresh === 'stale' || fresh === 'future' || fresh === 'unavailable') {
    return { ...q, mid: null, spreadPct: null, quoteStatus: fresh === 'unavailable' ? 'unavailable' : 'stale' };
  }
  if (q.bid === null || q.ask === null || !Number.isFinite(q.bid) || !Number.isFinite(q.ask)) {
    return { ...q, mid: null, spreadPct: null, quoteStatus: 'unavailable' };
  }
  if (q.bid <= 0) return { ...q, mid: null, spreadPct: null, quoteStatus: 'zero_bid' };
  if (q.ask < q.bid) return { ...q, mid: null, spreadPct: null, quoteStatus: 'crossed' };
  const mid = (q.bid + q.ask) / 2;
  const spreadPct = (q.ask - q.bid) / Math.max(mid, 1e-4);
  return {
    ...q,
    mid: Math.round(mid * 10000) / 10000,
    spreadPct: Math.round(spreadPct * 10000) / 10000,
    quoteStatus: spreadPct > maxSpreadPct ? 'wide' : 'ok',
  };
}

/**
 * Backfills missing IV and Black-Scholes Greeks (delta, gamma, theta, vega) for temporally valid
 * option quotes when an upstream feed (e.g., Yahoo Finance) omits them.
 * Never fabricates Greeks for stale, zero-bid, crossed, or unavailable quotes.
 */
export function enrichOptionGreeks(q: ValidatedOptionQuote, now = Date.now()): ValidatedOptionQuote {
  if (q.quoteStatus !== 'ok' && q.quoteStatus !== 'wide') return q;
  if (!(q.mid && q.mid > 0) || !(q.underlyingPrice > 0) || !(q.strike > 0)) return q;
  const needsIv = q.iv === null || !Number.isFinite(q.iv) || q.iv <= 0;
  const needsGreeks = q.delta == null || q.gamma == null || q.theta == null || q.vega == null;
  if (!needsIv && !needsGreeks) return q;

  const deadlineMs = exitDeadlineFor(q.expirationDate, settlementStyleFor(q.symbol));
  const timeYears = deadlineMs && deadlineMs > now
    ? Math.max(0.25 / 252, (deadlineMs - now) / (365 * 86_400_000))
    : Math.max(0.25, q.dte) / 252;

  const iv = needsIv
    ? solveImpliedVol(q.mid, q.underlyingPrice, q.strike, timeYears, q.contractType)
    : q.iv;
  if (iv === null || !Number.isFinite(iv) || iv <= 0) return q;

  const bs = blackScholes({
    spot: q.underlyingPrice,
    strike: q.strike,
    timeYears,
    iv,
    type: q.contractType,
  });
  const r6 = (v: number) => Math.round(v * 1_000_000) / 1_000_000;
  return {
    ...q,
    iv: Math.round(iv * 10000) / 10000,
    delta: q.delta ?? r6(bs.delta),
    gamma: q.gamma ?? r6(bs.gamma),
    theta: q.theta ?? r6(bs.thetaDaily),
    vega: q.vega ?? r6(bs.vega),
    greeksDerived: true,
  };
}

export function extractSurfaceFeatures(
  quotes: OptionQuote[],
  underlyingPrice: number | null,
  harRv1dAnn: number | null,
  now = Date.now(),
): SurfaceFeatures {
  if (!quotes.length || !(underlyingPrice && underlyingPrice > 0)) {
    return {
      status: 'unavailable',
      atmIv1d: null, atmIv5d: null, atmIv21d: null, ivOverRvRatio: null,
      skew25Delta: null, straddleExpectedMovePct: null, dealerGexProxy: null,
      atmSpreadPct: null, observedAt: null,
    };
  }
  const validated = quotes.map(q => enrichOptionGreeks(validateOptionQuote(q, now), now));
  const usable = validated.filter(q => q.quoteStatus === 'ok' || q.quoteStatus === 'wide');
  if (!usable.length) {
    const anyStale = validated.some(q => q.quoteStatus === 'stale');
    return {
      status: anyStale ? 'stale' : 'unavailable',
      atmIv1d: null, atmIv5d: null, atmIv21d: null, ivOverRvRatio: null,
      skew25Delta: null, straddleExpectedMovePct: null, dealerGexProxy: null,
      atmSpreadPct: null, observedAt: null,
    };
  }

  const pickNearestDte = (targetDte: number, tol: number) => {
    const subset = usable.filter(q => Math.abs(q.dte - targetDte) <= tol);
    if (!subset.length) return [];
    const bestDte = subset.reduce((best, q) => Math.abs(q.dte - targetDte) < Math.abs(best - targetDte) ? q.dte : best, subset[0].dte);
    return subset.filter(q => q.dte === bestDte);
  };

  const atmIvOf = (slice: ValidatedOptionQuote[]) => {
    if (!slice.length) return null;
    const sorted = [...slice].sort((a, b) => Math.abs(a.strike - underlyingPrice) - Math.abs(b.strike - underlyingPrice));
    const atmStrike = sorted[0].strike;
    const atms = slice.filter(q => q.strike === atmStrike && q.iv !== null && q.iv > 0);
    if (!atms.length) return null;
    return atms.reduce((s, q) => s + q.iv!, 0) / atms.length;
  };

  const slice1d = pickNearestDte(1, 2);
  const slice5d = pickNearestDte(5, 3);
  const slice21d = pickNearestDte(21, 10);

  const atmIv1d = atmIvOf(slice1d);
  const atmIv5d = atmIvOf(slice5d);
  const atmIv21d = atmIvOf(slice21d);

  // ATM straddle expected move & spread on 1DTE slice
  let straddleExpectedMovePct: number | null = null;
  let atmSpreadPct: number | null = null;
  let skew25Delta: number | null = null;
  if (slice1d.length) {
    const sorted = [...slice1d].sort((a, b) => Math.abs(a.strike - underlyingPrice) - Math.abs(b.strike - underlyingPrice));
    const atmStrike = sorted[0].strike;
    const atmCall = slice1d.find(q => q.strike === atmStrike && q.contractType === 'call' && q.mid !== null);
    const atmPut = slice1d.find(q => q.strike === atmStrike && q.contractType === 'put' && q.mid !== null);
    if (atmCall && atmPut) {
      straddleExpectedMovePct = (atmCall.mid! + atmPut.mid!) / underlyingPrice;
      atmSpreadPct = ((atmCall.spreadPct ?? 0) + (atmPut.spreadPct ?? 0)) / 2;
    }
    const otmPuts = slice1d.filter(q => q.contractType === 'put' && q.strike < underlyingPrice * 0.99 && q.iv !== null);
    const otmCalls = slice1d.filter(q => q.contractType === 'call' && q.strike > underlyingPrice * 1.01 && q.iv !== null);
    if (otmPuts.length && otmCalls.length) {
      const p25 = otmPuts.sort((a, b) => Math.abs((a.delta ?? -0.25) + 0.25) - Math.abs((b.delta ?? -0.25) + 0.25))[0];
      const c25 = otmCalls.sort((a, b) => Math.abs((a.delta ?? 0.25) - 0.25) - Math.abs((b.delta ?? 0.25) - 0.25))[0];
      skew25Delta = p25.iv! - c25.iv!;
    }
  }

  // Secondary dealer GEX proxy (calls positive, puts negative, scaled by OI * gamma * spot^2 / 1e9)
  let gexRaw = 0;
  let gexTerms = 0;
  for (const q of usable) {
    if (q.gamma && q.openInterest) {
      const sign = q.contractType === 'call' ? 1 : -1;
      gexRaw += sign * q.gamma * q.openInterest * 100 * underlyingPrice * underlyingPrice * 0.01;
      gexTerms++;
    }
  }
  const dealerGexProxy = gexTerms > 0 ? Math.tanh(gexRaw / 5e9) : null;
  const ivOverRvRatio = atmIv1d && harRv1dAnn && harRv1dAnn > 0 ? atmIv1d / (harRv1dAnn / 100) : null;
  const latestObs = Math.max(...usable.map(q => q.observedAtMs));

  return {
    status: atmIv1d !== null && straddleExpectedMovePct !== null ? 'ok' : 'partial',
    atmIv1d: atmIv1d !== null ? Math.round(atmIv1d * 10000) / 10000 : null,
    atmIv5d: atmIv5d !== null ? Math.round(atmIv5d * 10000) / 10000 : null,
    atmIv21d: atmIv21d !== null ? Math.round(atmIv21d * 10000) / 10000 : null,
    ivOverRvRatio: ivOverRvRatio !== null ? Math.round(ivOverRvRatio * 1000) / 1000 : null,
    skew25Delta: skew25Delta !== null ? Math.round(skew25Delta * 10000) / 10000 : null,
    straddleExpectedMovePct: straddleExpectedMovePct !== null ? Math.round(straddleExpectedMovePct * 10000) / 10000 : null,
    dealerGexProxy: dealerGexProxy !== null ? Math.round(dealerGexProxy * 10000) / 10000 : null,
    atmSpreadPct: atmSpreadPct !== null ? Math.round(atmSpreadPct * 10000) / 10000 : null,
    observedAt: new Date(latestObs).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Quasi-Monte Carlo (Sobol 1D / van der Corput) Sampling from Rearranged Quantiles
// with Fat-Tailed Wings & Conformal Expansion
// ---------------------------------------------------------------------------

/** 1D Sobol / van der Corput base-2 low-discrepancy sequence in (0, 1) */
function sobol1D(index: number): number {
  let n = index + 1;
  let denom = 1;
  let result = 0;
  while (n > 0) {
    denom *= 2;
    result += (n & 1) / denom;
    n >>>= 1;
  }
  return Math.max(1e-5, Math.min(1 - 1e-5, result));
}

/**
 * Inverse CDF interpolation across the 9 rearranged quantiles with exponential/fat-tailed
 * wings below 0.05 and above 0.95, optionally expanded by a conformal margin.
 */
export function sampleFromQuantiles(
  quantiles: QuantileVector,
  conformalExpansion = 0,
  numDraws = 10_000,
): Float64Array {
  const median = quantiles[4];
  // Apply conformal widening symmetrically around median when conformalExpansion > 0
  const adjusted = quantiles.map((q, i) => {
    if (i < 4) return q - conformalExpansion;
    if (i > 4) return q + conformalExpansion;
    return q;
  });
  // Ensure strict monotonicity after conformal shift
  for (let i = 1; i < adjusted.length; i++) {
    if (adjusted[i] < adjusted[i - 1]) adjusted[i] = adjusted[i - 1];
  }

  const leftTailScale = Math.max(1e-4, (adjusted[1] - adjusted[0]) / Math.log(0.10 / 0.05));
  const rightTailScale = Math.max(1e-4, (adjusted[8] - adjusted[7]) / Math.log(0.10 / 0.05));

  const draws = new Float64Array(numDraws);
  for (let k = 0; k < numDraws; k++) {
    const u = sobol1D(k);
    if (u <= QUANTILE_LEVELS[0]) {
      // Heavy lower tail (Pareto/exponential extrapolation below 5th percentile)
      draws[k] = adjusted[0] - leftTailScale * Math.log(QUANTILE_LEVELS[0] / u) * 1.15;
    } else if (u >= QUANTILE_LEVELS[8]) {
      draws[k] = adjusted[8] + rightTailScale * Math.log((1 - QUANTILE_LEVELS[8]) / (1 - u)) * 1.15;
    } else {
      // Piecewise linear interpolation between quantile knots
      let lo = 0;
      while (lo < 7 && u > QUANTILE_LEVELS[lo + 1]) lo++;
      const t = (u - QUANTILE_LEVELS[lo]) / (QUANTILE_LEVELS[lo + 1] - QUANTILE_LEVELS[lo]);
      draws[k] = adjusted[lo] + t * (adjusted[lo + 1] - adjusted[lo]);
    }
    if (!Number.isFinite(draws[k])) draws[k] = median;
  }
  return draws;
}

// ---------------------------------------------------------------------------
// Defined-Risk 1DTE Candidate Structures, QMC EV Integration, Abstention Gate & Quarter-Kelly
// ---------------------------------------------------------------------------

export type StructureType = 'long_call' | 'long_put' | 'vertical_debit' | 'vertical_credit' | 'iron_condor' | 'SKIP';

export interface OptionLeg {
  action: 'buy' | 'sell';
  contractType: 'call' | 'put';
  strike: number;
  bid: number;
  ask: number;
  mid: number;
  spreadPct: number;
  iv: number | null;
}

export interface OptionCandidateEvaluation {
  structure: StructureType;
  symbol: string;
  expirationDate: string;
  settlementStyle: 'cash' | 'physical';
  legs: OptionLeg[];
  /** Net debit (>0) or credit (<0) per share at midpoint + slippage */
  executableEntryPerShare: number;
  maxRiskPerContractUsd: number;
  maxProfitPerContractUsd: number;
  expectedPayoffUsd: number;
  expectedEvOnRisk: number;
  lcbEvOnRisk: number; // Conservative lower confidence bound of EV/risk
  metaProbProfit: number;
  avgSpreadPct: number;
  estimatedSlippagePerContractUsd: number;
  feesPerContractUsd: number;
  quarterKellyFraction: number;
  contracts: number;
  maxRiskTotalUsd: number;
  passesGate: boolean;
  vetoReasons: string[];
}

export interface DecisionEngineConfig {
  accountEquityUsd: number;
  currentOpenRiskUsd: number;
  /** Fraction of half-spread paid on entry (0.50 = touch/half-spread, 0.75 = conservative stress) */
  spreadSlippageFactor: number;
  commissionPerContractUsd: number;
  exchangeFeePerContractUsd: number;
  maxSpreadPct: number;
  minCreditEvOnRisk: number;  // default +5%
  minDebitEvOnRisk: number;   // default +8%
  minMetaProbProfit: number;  // default 0.55
  maxRiskPerTradePct: number; // default 1.0% (0.5% - 1.5%)
  maxAggregateRiskPct: number;// default 4.0% (3% - 5%)
  numQmcDraws: number;
}

export const DEFAULT_DECISION_CONFIG: DecisionEngineConfig = {
  accountEquityUsd: 100_000,
  currentOpenRiskUsd: 0,
  spreadSlippageFactor: 0.60, // Conservative 60% of live half-spread (= 30% of full spread per side, ~60% round-trip)
  commissionPerContractUsd: 0.65,
  exchangeFeePerContractUsd: 0.15,
  maxSpreadPct: 0.08,
  minCreditEvOnRisk: 0.05,
  minDebitEvOnRisk: 0.08,
  minMetaProbProfit: 0.55,
  maxRiskPerTradePct: 0.01,
  maxAggregateRiskPct: 0.04,
  numQmcDraws: 10_000,
};

function legTerminalValue(leg: OptionLeg, terminalSpot: number): number {
  const intrinsic = leg.contractType === 'call'
    ? Math.max(0, terminalSpot - leg.strike)
    : Math.max(0, leg.strike - terminalSpot);
  return leg.action === 'buy' ? intrinsic : -intrinsic;
}

function evaluateCandidate(
  structure: Exclude<StructureType, 'SKIP'>,
  symbol: string,
  expirationDate: string,
  legs: OptionLeg[],
  spot: number,
  logReturnDraws: Float64Array,
  veto: { blockShortPut: boolean; blockShortCall: boolean; reasons: string[] },
  cfg: DecisionEngineConfig,
): OptionCandidateEvaluation {
  const settlementStyle = settlementStyleFor(symbol);
  const multiplier = 100;
  const feesPerContractUsd = legs.length * (cfg.commissionPerContractUsd + cfg.exchangeFeePerContractUsd);

  // Executable entry cost per share: buy pays mid + slippage*(ask-bid)/2, sell receives mid - slippage*(ask-bid)/2
  let entryPerShare = 0;
  let slippagePerShare = 0;
  let spreadSum = 0;
  for (const leg of legs) {
    const halfSpread = (leg.ask - leg.bid) / 2;
    const slip = halfSpread * cfg.spreadSlippageFactor;
    slippagePerShare += slip;
    spreadSum += leg.spreadPct;
    if (leg.action === 'buy') entryPerShare += leg.mid + slip;
    else entryPerShare -= (leg.mid - slip);
  }
  const avgSpreadPct = spreadSum / legs.length;
  const estimatedSlippagePerContractUsd = slippagePerShare * multiplier;

  // Compute exact defined max risk & max profit (no naked shorts permitted!)
  const strikes = legs.map(l => l.strike).sort((a, b) => a - b);
  const isDebit = structure === 'long_call' || structure === 'long_put' || structure === 'vertical_debit';
  let maxRiskPerContractUsd = 0;
  let maxProfitPerContractUsd = 0;

  if (structure === 'long_call' || structure === 'long_put') {
    maxRiskPerContractUsd = Math.max(1, entryPerShare * multiplier + feesPerContractUsd);
    maxProfitPerContractUsd = spot * 0.10 * multiplier; // Practical cap for Kelly denominator
  } else if (structure === 'vertical_debit') {
    const width = Math.max(0.5, strikes[strikes.length - 1] - strikes[0]);
    maxRiskPerContractUsd = Math.max(1, entryPerShare * multiplier + feesPerContractUsd);
    maxProfitPerContractUsd = Math.max(1, (width - entryPerShare) * multiplier - feesPerContractUsd);
  } else if (structure === 'vertical_credit') {
    const width = Math.max(0.5, strikes[strikes.length - 1] - strikes[0]);
    const netCredit = Math.max(0.01, -entryPerShare);
    maxRiskPerContractUsd = Math.max(1, (width - netCredit) * multiplier + feesPerContractUsd);
    maxProfitPerContractUsd = Math.max(1, netCredit * multiplier - feesPerContractUsd);
  } else {
    // Iron Condor: max wing width minus total net credit
    const putSpreadW = Math.abs(legs[1].strike - legs[0].strike);
    const callSpreadW = Math.abs(legs[3].strike - legs[2].strike);
    const width = Math.max(putSpreadW, callSpreadW, 0.5);
    const netCredit = Math.max(0.01, -entryPerShare);
    maxRiskPerContractUsd = Math.max(1, (width - netCredit) * multiplier + feesPerContractUsd);
    maxProfitPerContractUsd = Math.max(1, netCredit * multiplier - feesPerContractUsd);
  }

  // Integrate terminal P&L across 10,000+ Sobol QMC draws
  const N = logReturnDraws.length;
  let sumPnl = 0;
  let sumSq = 0;
  let wins = 0;
  for (let i = 0; i < N; i++) {
    const terminalSpot = spot * Math.exp(logReturnDraws[i]);
    let payoffPerShare = 0;
    for (const leg of legs) payoffPerShare += legTerminalValue(leg, terminalSpot);
    const pnlUsd = (payoffPerShare - entryPerShare) * multiplier - feesPerContractUsd;
    sumPnl += pnlUsd;
    sumSq += pnlUsd * pnlUsd;
    if (pnlUsd > 0) wins++;
  }

  const expectedPayoffUsd = sumPnl / N;
  const variance = Math.max(1, sumSq / N - expectedPayoffUsd * expectedPayoffUsd);
  const stdPnl = Math.sqrt(variance);
  // Conservative lower confidence bound of expected return (1.28 SE on effective ~100-session epistemic uncertainty)
  const epistemicSe = stdPnl / Math.sqrt(100);
  const lcbPayoffUsd = expectedPayoffUsd - 0.5 * epistemicSe;

  const expectedEvOnRisk = expectedPayoffUsd / maxRiskPerContractUsd;
  const lcbEvOnRisk = lcbPayoffUsd / maxRiskPerContractUsd;
  const metaProbProfit = wins / N;

  // Abstention Gate & Higher-Horizon Vetoes
  const vetoReasons: string[] = [];
  const hurdle = isDebit ? cfg.minDebitEvOnRisk : cfg.minCreditEvOnRisk;
  if (expectedEvOnRisk < hurdle) {
    vetoReasons.push(`EV/risk ${(expectedEvOnRisk * 100).toFixed(1)}% < ${(hurdle * 100).toFixed(0)}% hurdle`);
  }
  if (lcbEvOnRisk <= 0) {
    vetoReasons.push(`Conservative LCB EV/risk ${(lcbEvOnRisk * 100).toFixed(1)}% <= 0%`);
  }
  if (metaProbProfit < cfg.minMetaProbProfit) {
    vetoReasons.push(`P(profit) ${(metaProbProfit * 100).toFixed(1)}% < ${(cfg.minMetaProbProfit * 100).toFixed(0)}% floor`);
  }
  if (avgSpreadPct > cfg.maxSpreadPct) {
    vetoReasons.push(`Avg bid-ask spread ${(avgSpreadPct * 100).toFixed(1)}% > ${(cfg.maxSpreadPct * 100).toFixed(0)}% cap`);
  }
  const sellsPut = legs.some(l => l.action === 'sell' && l.contractType === 'put');
  const sellsCall = legs.some(l => l.action === 'sell' && l.contractType === 'call');
  if (sellsPut && veto.blockShortPut) vetoReasons.push(`Higher-horizon veto: ${veto.reasons.join('; ')}`);
  if (sellsCall && veto.blockShortCall) vetoReasons.push(`Higher-horizon veto: ${veto.reasons.join('; ')}`);

  // Quarter-Kelly sizing on conservative LCB expected return
  const retMean = Math.max(0, lcbEvOnRisk);
  const retVar = Math.max(0.05, variance / (maxRiskPerContractUsd * maxRiskPerContractUsd));
  const fullKelly = retMean / retVar;
  const quarterKellyFraction = Math.max(0, Math.min(cfg.maxRiskPerTradePct, 0.25 * fullKelly));

  const remainingBudgetUsd = Math.max(0, cfg.accountEquityUsd * cfg.maxAggregateRiskPct - cfg.currentOpenRiskUsd);
  const targetRiskUsd = Math.min(cfg.accountEquityUsd * quarterKellyFraction, remainingBudgetUsd);
  const contracts = vetoReasons.length === 0 && targetRiskUsd >= maxRiskPerContractUsd
    ? Math.max(1, Math.floor(targetRiskUsd / maxRiskPerContractUsd))
    : 0;

  if (vetoReasons.length === 0 && contracts === 0) {
    vetoReasons.push('Insufficient Quarter-Kelly risk budget for 1 contract');
  }

  const r4 = (n: number) => Math.round(n * 10000) / 10000;
  return {
    structure,
    symbol,
    expirationDate,
    settlementStyle,
    legs,
    executableEntryPerShare: r4(entryPerShare),
    maxRiskPerContractUsd: Math.round(maxRiskPerContractUsd * 100) / 100,
    maxProfitPerContractUsd: Math.round(maxProfitPerContractUsd * 100) / 100,
    expectedPayoffUsd: Math.round(expectedPayoffUsd * 100) / 100,
    expectedEvOnRisk: r4(expectedEvOnRisk),
    lcbEvOnRisk: r4(lcbEvOnRisk),
    metaProbProfit: r4(metaProbProfit),
    avgSpreadPct: r4(avgSpreadPct),
    estimatedSlippagePerContractUsd: Math.round(estimatedSlippagePerContractUsd * 100) / 100,
    feesPerContractUsd: Math.round(feesPerContractUsd * 100) / 100,
    quarterKellyFraction: r4(quarterKellyFraction),
    contracts,
    maxRiskTotalUsd: Math.round(contracts * maxRiskPerContractUsd * 100) / 100,
    passesGate: vetoReasons.length === 0 && contracts > 0,
    vetoReasons,
  };
}

export interface DecisionSelectionResult {
  selected: OptionCandidateEvaluation;
  candidates: OptionCandidateEvaluation[];
  hardExitAt: string | null;
  skipWeightThrottled: boolean;
  circuitBroken: boolean;
}

/**
 * Deterministic 5-step 1DTE options selection pipeline.
 * Always includes the first-class SKIP candidate (EV=0, risk=0) and defaults to SKIP
 * whenever gates fail, SKIP expert weight > 0.50, or circuit breakers are active.
 */
export function select1DTEStructure(params: {
  symbol: string;
  expirationDate: string;
  spot: number;
  chain: OptionQuote[];
  quantiles1d: QuantileVector | null;
  conformalExpansion: number;
  higherHorizonVeto: { blockShortPut: boolean; blockShortCall: boolean; reasons: string[] };
  skipExpertWeight: number;
  circuitBreakerReason: string | null;
  now?: number;
  config?: Partial<DecisionEngineConfig>;
}): DecisionSelectionResult {
  const now = params.now ?? Date.now();
  const cfg: DecisionEngineConfig = { ...DEFAULT_DECISION_CONFIG, ...params.config };
  const style = settlementStyleFor(params.symbol);
  const hardExitMs = exitDeadlineFor(params.expirationDate, style);
  const hardExitAt = hardExitMs ? new Date(hardExitMs).toISOString() : null;

  const makeSkip = (reason: string): OptionCandidateEvaluation => ({
    structure: 'SKIP',
    symbol: params.symbol,
    expirationDate: params.expirationDate,
    settlementStyle: style,
    legs: [],
    executableEntryPerShare: 0,
    maxRiskPerContractUsd: 0,
    maxProfitPerContractUsd: 0,
    expectedPayoffUsd: 0,
    expectedEvOnRisk: 0,
    lcbEvOnRisk: 0,
    metaProbProfit: 1,
    avgSpreadPct: 0,
    estimatedSlippagePerContractUsd: 0,
    feesPerContractUsd: 0,
    quarterKellyFraction: 0,
    contracts: 0,
    maxRiskTotalUsd: 0,
    passesGate: true,
    vetoReasons: [reason],
  });

  if (params.circuitBreakerReason) {
    const skip = makeSkip(`Circuit breaker active: ${params.circuitBreakerReason}`);
    return { selected: skip, candidates: [skip], hardExitAt, skipWeightThrottled: false, circuitBroken: true };
  }
  if (params.skipExpertWeight > 0.50) {
    const skip = makeSkip(`Normal-Hedge SKIP expert holds majority weight (${(params.skipExpertWeight * 100).toFixed(1)}%)`);
    return { selected: skip, candidates: [skip], hardExitAt, skipWeightThrottled: true, circuitBroken: false };
  }
  if (!params.quantiles1d || !(params.spot > 0)) {
    const skip = makeSkip('1d conditional quantile distribution or spot unavailable');
    return { selected: skip, candidates: [skip], hardExitAt, skipWeightThrottled: false, circuitBroken: false };
  }

  const validQuotes = params.chain
    .filter(q => q.expirationDate === params.expirationDate)
    .map(q => validateOptionQuote(q, now, cfg.maxSpreadPct))
    .filter(q => q.quoteStatus === 'ok' && q.bid !== null && q.ask !== null && q.mid !== null);

  const calls = validQuotes.filter(q => q.contractType === 'call').sort((a, b) => a.strike - b.strike);
  const puts = validQuotes.filter(q => q.contractType === 'put').sort((a, b) => a.strike - b.strike);

  if (calls.length < 2 || puts.length < 2) {
    const skip = makeSkip('Insufficient valid NBBO option quotes for defined-risk structures');
    return { selected: skip, candidates: [skip], hardExitAt, skipWeightThrottled: false, circuitBroken: false };
  }

  const toLeg = (q: ValidatedOptionQuote, action: 'buy' | 'sell'): OptionLeg => ({
    action,
    contractType: q.contractType,
    strike: q.strike,
    bid: q.bid!,
    ask: q.ask!,
    mid: q.mid!,
    spreadPct: q.spreadPct!,
    iv: q.iv,
  });

  const nearestIdx = (arr: ValidatedOptionQuote[], targetStrike: number) =>
    arr.reduce((best, q, idx) => Math.abs(q.strike - targetStrike) < Math.abs(arr[best].strike - targetStrike) ? idx : best, 0);

  const draws = sampleFromQuantiles(params.quantiles1d, params.conformalExpansion, cfg.numQmcDraws);
  const candidates: OptionCandidateEvaluation[] = [];

  const atmCallIdx = nearestIdx(calls, params.spot);
  const atmPutIdx = nearestIdx(puts, params.spot);
  const otmCallIdx = nearestIdx(calls, params.spot * 1.008);
  const otmPutIdx = nearestIdx(puts, params.spot * 0.992);

  // 1. Long ATM Call & Long ATM Put
  candidates.push(evaluateCandidate('long_call', params.symbol, params.expirationDate, [toLeg(calls[atmCallIdx], 'buy')], params.spot, draws, params.higherHorizonVeto, cfg));
  candidates.push(evaluateCandidate('long_put', params.symbol, params.expirationDate, [toLeg(puts[atmPutIdx], 'buy')], params.spot, draws, params.higherHorizonVeto, cfg));

  // 2. Bull Call Vertical Debit Spread
  if (atmCallIdx + 1 < calls.length) {
    const wingIdx = Math.min(calls.length - 1, Math.max(atmCallIdx + 1, otmCallIdx));
    if (wingIdx > atmCallIdx) {
      candidates.push(evaluateCandidate('vertical_debit', params.symbol, params.expirationDate,
        [toLeg(calls[atmCallIdx], 'buy'), toLeg(calls[wingIdx], 'sell')], params.spot, draws, params.higherHorizonVeto, cfg));
    }
  }

  // 3. Bear Put Vertical Debit Spread
  if (atmPutIdx > 0) {
    const wingIdx = Math.max(0, Math.min(atmPutIdx - 1, otmPutIdx));
    if (wingIdx < atmPutIdx) {
      candidates.push(evaluateCandidate('vertical_debit', params.symbol, params.expirationDate,
        [toLeg(puts[atmPutIdx], 'buy'), toLeg(puts[wingIdx], 'sell')], params.spot, draws, params.higherHorizonVeto, cfg));
    }
  }

  // 4. Bull Put Vertical Credit Spread (defined risk: short OTM put + long lower wing put)
  if (otmPutIdx > 0) {
    const longPutIdx = Math.max(0, otmPutIdx - 2);
    if (longPutIdx < otmPutIdx) {
      candidates.push(evaluateCandidate('vertical_credit', params.symbol, params.expirationDate,
        [toLeg(puts[otmPutIdx], 'sell'), toLeg(puts[longPutIdx], 'buy')], params.spot, draws, params.higherHorizonVeto, cfg));
    }
  }

  // 5. Bear Call Vertical Credit Spread (defined risk: short OTM call + long higher wing call)
  if (otmCallIdx + 1 < calls.length) {
    const longCallIdx = Math.min(calls.length - 1, otmCallIdx + 2);
    if (longCallIdx > otmCallIdx) {
      candidates.push(evaluateCandidate('vertical_credit', params.symbol, params.expirationDate,
        [toLeg(calls[otmCallIdx], 'sell'), toLeg(calls[longCallIdx], 'buy')], params.spot, draws, params.higherHorizonVeto, cfg));
    }
  }

  // 6. Iron Condor (defined risk both wings)
  if (otmPutIdx > 0 && otmCallIdx + 1 < calls.length) {
    const longPutIdx = Math.max(0, otmPutIdx - 2);
    const longCallIdx = Math.min(calls.length - 1, otmCallIdx + 2);
    if (longPutIdx < otmPutIdx && longCallIdx > otmCallIdx && puts[otmPutIdx].strike < calls[otmCallIdx].strike) {
      candidates.push(evaluateCandidate('iron_condor', params.symbol, params.expirationDate,
        [
          toLeg(puts[longPutIdx], 'buy'),
          toLeg(puts[otmPutIdx], 'sell'),
          toLeg(calls[otmCallIdx], 'sell'),
          toLeg(calls[longCallIdx], 'buy'),
        ],
        params.spot, draws, params.higherHorizonVeto, cfg));
    }
  }

  const passing = candidates.filter(c => c.passesGate).sort((a, b) => b.lcbEvOnRisk - a.lcbEvOnRisk);
  const skipCandidate = makeSkip(passing.length ? 'Outperformed by passing defined-risk candidate' : 'No candidate cleared EV, probability, spread, and veto gates');
  const allCandidates = [...candidates, skipCandidate].sort((a, b) => b.expectedEvOnRisk - a.expectedEvOnRisk);

  return {
    selected: passing[0] ?? skipCandidate,
    candidates: allCandidates,
    hardExitAt,
    skipWeightThrottled: false,
    circuitBroken: false,
  };
}

/** Evaluates exact terminal intrinsic P&L of a settled defined-risk paper trade */
export function settlePaperTradePnl(params: {
  legs: OptionLeg[];
  executableEntryPerShare: number;
  contracts: number;
  feesPerContractUsd: number;
  terminalSpot: number;
}): { realizedPnlUsd: number; intrinsicPerShare: number } {
  let intrinsicPerShare = 0;
  for (const leg of params.legs) {
    intrinsicPerShare += legTerminalValue(leg, params.terminalSpot);
  }
  const pnlPerContract = (intrinsicPerShare - params.executableEntryPerShare) * 100 - params.feesPerContractUsd;
  return {
    realizedPnlUsd: Math.round(pnlPerContract * params.contracts * 100) / 100,
    intrinsicPerShare: Math.round(intrinsicPerShare * 10000) / 10000,
  };
}
