import { getTradingPortfolio, loadDailyBars } from './engine';
import type { DailyBar } from './predictor';

export interface RiskPositionInput {
  symbol: string;
  side: 'long' | 'short';
  shares: number;
  lastPrice: number;
  marketValueUsd: number;
}

export interface PositionRiskBreakdown {
  symbol: string;
  side: 'long' | 'short';
  signedWeightPct: number;
  marketValueUsd: number;
  annualizedVolPct: number | null;
  betaToSpy: number | null;
  componentVar95Usd: number | null;
  riskSharePct: number | null;
  sessionsAvailable: number;
  included: boolean;
}

export interface CorrelationPair {
  a: string;
  b: string;
  correlation: number;
  overlappingSessions: number;
  warning: boolean;
}

export interface StressScenario {
  id: string;
  label: string;
  spyShockPct: number;
  volMultiplier: number;
  estimatedPnlUsd: number;
  estimatedPortfolioPct: number;
}

export interface PortfolioRiskReport {
  as_of: string;
  status: 'ok' | 'partial' | 'stale' | 'empty' | 'unavailable';
  stale: boolean;
  reason: string | null;
  equity_usd: number;
  covered_gross_usd: number;
  excluded_symbols: string[];
  aligned_sessions: number;
  oldest_bar_observed_at: string | null;
  newest_bar_observed_at: string | null;
  metrics: {
    annualized_vol_pct: number | null;
    portfolio_beta_spy: number | null;
    net_exposure_pct: number;
    gross_exposure_pct: number;
    var_95_1d_usd: number | null;
    var_95_1d_pct: number | null;
    cvar_95_1d_usd: number | null;
    var_99_1d_usd: number | null;
    var_95_5d_usd: number | null;
    parametric_var_95_1d_usd: number | null;
    diversification_ratio: number | null;
  };
  positions: PositionRiskBreakdown[];
  correlations: CorrelationPair[];
  stress_scenarios: StressScenario[];
  warnings: string[];
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;
const STALE_BAR_MS = 7 * 86_400_000;

function dailyReturnMap(bars: DailyBar[], nowMs: number): { map: Map<string, number>; oldestObs: number | null; newestObs: number | null } {
  const sorted = [...bars]
    .filter((b) => Number.isFinite(b.close) && b.close > 0 && b.observedAtMs <= nowMs)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  const map = new Map<string, number>();
  for (let i = 1; i < sorted.length; i++) {
    const r = (sorted[i].close - sorted[i - 1].close) / sorted[i - 1].close;
    if (Number.isFinite(r)) map.set(sorted[i].sessionDate, r);
  }
  return {
    map,
    oldestObs: sorted.length ? sorted[0].observedAtMs : null,
    newestObs: sorted.length ? sorted[sorted.length - 1].observedAtMs : null,
  };
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

function sampleStd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / (xs.length - 1));
}

function pearson(xs: number[], ys: number[]): number | null {
  if (xs.length < 15 || xs.length !== ys.length) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const den = Math.sqrt(vx * vy);
  return den > 1e-12 ? Math.max(-1, Math.min(1, cov / den)) : null;
}

function quantile(sortedAsc: number[], q: number): number {
  if (!sortedAsc.length) return 0;
  const idx = Math.max(0, Math.min(sortedAsc.length - 1, Math.floor(q * (sortedAsc.length - 1))));
  return sortedAsc[idx];
}

/**
 * Pure portfolio risk engine: Historical VaR/CVaR, Parametric VaR, SPY beta,
 * pairwise correlation matrix, marginal/component risk attribution, and macro stress tests.
 * Never fabricates 0% volatility, default beta 1.0, or 0 correlation when daily history is missing.
 */
export function computePortfolioRisk(input: {
  equityUsd: number;
  positions: RiskPositionInput[];
  barsBySymbol: Record<string, DailyBar[]>;
  spyBars: DailyBar[];
  nowMs?: number;
  minSessions?: number;
}): PortfolioRiskReport {
  const nowMs = input.nowMs ?? Date.now();
  const asOf = new Date(nowMs).toISOString();
  const minSessions = input.minSessions ?? 20;
  const equity = Math.max(0, input.equityUsd);

  const grossUsd = input.positions.reduce((s, p) => s + Math.abs(p.marketValueUsd), 0);
  const netUsd = input.positions.reduce((s, p) => s + (p.side === 'long' ? p.marketValueUsd : -p.marketValueUsd), 0);
  const grossExposurePct = equity > 0 ? r2((grossUsd / equity) * 100) : 0;
  const netExposurePct = equity > 0 ? r2((netUsd / equity) * 100) : 0;

  if (!input.positions.length || equity <= 0) {
    return {
      as_of: asOf,
      status: 'empty',
      stale: false,
      reason: 'No open paper positions to evaluate risk.',
      equity_usd: r2(equity),
      covered_gross_usd: 0,
      excluded_symbols: [],
      aligned_sessions: 0,
      oldest_bar_observed_at: null,
      newest_bar_observed_at: null,
      metrics: {
        annualized_vol_pct: null,
        portfolio_beta_spy: null,
        net_exposure_pct: 0,
        gross_exposure_pct: 0,
        var_95_1d_usd: null,
        var_95_1d_pct: null,
        cvar_95_1d_usd: null,
        var_99_1d_usd: null,
        var_95_5d_usd: null,
        parametric_var_95_1d_usd: null,
        diversification_ratio: null,
      },
      positions: [],
      correlations: [],
      stress_scenarios: [],
      warnings: [],
    };
  }

  const spyRet = dailyReturnMap(input.spyBars, nowMs);
  const retMaps = new Map<string, Map<string, number>>();
  const allObsTimes: number[] = [];
  const includedOldestTimes: number[] = [];
  const includedNewestTimes: number[] = [];
  const excluded: string[] = [];
  const includedPos: RiskPositionInput[] = [];

  for (const pos of input.positions) {
    const info = dailyReturnMap(input.barsBySymbol[pos.symbol] ?? [], nowMs);
    retMaps.set(pos.symbol, info.map);
    if (info.oldestObs !== null) allObsTimes.push(info.oldestObs);
    if (info.newestObs !== null) allObsTimes.push(info.newestObs);
    if (info.map.size >= minSessions) {
      includedPos.push(pos);
      if (info.oldestObs !== null) includedOldestTimes.push(info.oldestObs);
      if (info.newestObs !== null) includedNewestTimes.push(info.newestObs);
    } else {
      excluded.push(pos.symbol);
    }
  }

  // Intersect trading dates across all included positions
  let commonDates: string[] = [];
  if (includedPos.length > 0) {
    const firstMap = retMaps.get(includedPos[0].symbol)!;
    commonDates = [...firstMap.keys()].filter((d) => includedPos.every((p) => retMaps.get(p.symbol)!.has(d))).sort();
  }

  const oldestBarMs = (includedOldestTimes.length ? Math.min(...includedOldestTimes) : allObsTimes.length ? Math.min(...allObsTimes) : null);
  const newestBarMs = (includedNewestTimes.length ? Math.min(...includedNewestTimes) : allObsTimes.length ? Math.max(...allObsTimes) : null);
  const oldestBarObs = oldestBarMs !== null ? new Date(oldestBarMs).toISOString() : null;
  const newestBarObs = newestBarMs !== null ? new Date(newestBarMs).toISOString() : null;
  const stale = newestBarMs !== null && (nowMs - newestBarMs > STALE_BAR_MS);

  if (!includedPos.length || commonDates.length < minSessions) {
    return {
      as_of: asOf,
      status: 'unavailable',
      stale,
      reason: `Fewer than ${minSessions} aligned daily return sessions across open positions (${commonDates.length} found).`,
      equity_usd: r2(equity),
      covered_gross_usd: 0,
      excluded_symbols: input.positions.map((p) => p.symbol),
      aligned_sessions: commonDates.length,
      oldest_bar_observed_at: oldestBarObs,
      newest_bar_observed_at: newestBarObs,
      metrics: {
        annualized_vol_pct: null,
        portfolio_beta_spy: null,
        net_exposure_pct: netExposurePct,
        gross_exposure_pct: grossExposurePct,
        var_95_1d_usd: null,
        var_95_1d_pct: null,
        cvar_95_1d_usd: null,
        var_99_1d_usd: null,
        var_95_5d_usd: null,
        parametric_var_95_1d_usd: null,
        diversification_ratio: null,
      },
      positions: input.positions.map((p) => ({
        symbol: p.symbol,
        side: p.side,
        signedWeightPct: r2(((p.side === 'long' ? 1 : -1) * p.marketValueUsd / equity) * 100),
        marketValueUsd: r2(p.marketValueUsd),
        annualizedVolPct: null,
        betaToSpy: null,
        componentVar95Usd: null,
        riskSharePct: null,
        sessionsAvailable: retMaps.get(p.symbol)?.size ?? 0,
        included: false,
      })),
      correlations: [],
      stress_scenarios: [],
      warnings: ['Insufficient daily price history for VaR & correlation calculation.'],
    };
  }

  // Signed dollar exposure per included position
  const signedNotional = includedPos.map((p) => (p.side === 'long' ? p.marketValueUsd : -p.marketValueUsd));
  const coveredGrossUsd = includedPos.reduce((s, p) => s + Math.abs(p.marketValueUsd), 0);

  // Portfolio daily P&L series (USD) and return series (fraction of equity)
  const portDailyPnl: number[] = [];
  const portDailyRet: number[] = [];
  const assetRets: number[][] = includedPos.map(() => []);

  for (const d of commonDates) {
    let dayPnl = 0;
    for (let j = 0; j < includedPos.length; j++) {
      const r = retMaps.get(includedPos[j].symbol)!.get(d)!;
      assetRets[j].push(r);
      dayPnl += signedNotional[j] * r;
    }
    portDailyPnl.push(dayPnl);
    portDailyRet.push(dayPnl / equity);
  }

  const portDailyStd = sampleStd(portDailyRet);
  const annVolPct = r2(portDailyStd * Math.sqrt(252) * 100);

  // Historical VaR & CVaR (positive USD loss numbers)
  const sortedPnl = [...portDailyPnl].sort((a, b) => a - b);
  const q05 = quantile(sortedPnl, 0.05);
  const q01 = quantile(sortedPnl, 0.01);
  const var95Usd = r2(Math.max(0, -q05));
  const var99Usd = r2(Math.max(0, -q01));
  const tail05 = sortedPnl.filter((v) => v <= q05);
  const cvar95Usd = r2(Math.max(0, -mean(tail05.length ? tail05 : [q05])));
  const parametricVar95Usd = r2(Math.max(0, 1.64485 * portDailyStd * equity));
  const var955dUsd = r2(var95Usd * Math.sqrt(5));

  // Individual vol, SPY beta, and Euler Component VaR (cov(asset_pnl, port_pnl) / var(port_pnl) * paramVaR)
  const portPnlMean = mean(portDailyPnl);
  const portPnlVar = portDailyPnl.reduce((s, x) => s + (x - portPnlMean) ** 2, 0) / Math.max(1, portDailyPnl.length - 1);

  const posVols: number[] = [];
  const posBetas: Array<number | null> = [];
  const posCompVar: number[] = [];
  let weightedVolSum = 0;
  let betaWeightedSum = 0;
  let betaCoveredAbs = 0;

  for (let j = 0; j < includedPos.length; j++) {
    const rets = assetRets[j];
    const std = sampleStd(rets);
    posVols.push(std);
    weightedVolSum += Math.abs(signedNotional[j]) * std;

    // Beta to SPY over aligned dates where SPY also exists
    const pairedS: number[] = [];
    const pairedB: number[] = [];
    for (let k = 0; k < commonDates.length; k++) {
      const bRet = spyRet.map.get(commonDates[k]);
      if (bRet !== undefined) {
        pairedS.push(rets[k]);
        pairedB.push(bRet);
      }
    }
    let beta: number | null = null;
    if (pairedB.length >= 15) {
      const ms = mean(pairedS);
      const mb = mean(pairedB);
      let cov = 0;
      let vb = 0;
      for (let k = 0; k < pairedB.length; k++) {
        cov += (pairedS[k] - ms) * (pairedB[k] - mb);
        vb += (pairedB[k] - mb) ** 2;
      }
      if (vb > 1e-12) beta = r2(cov / vb);
    }
    posBetas.push(beta);
    if (beta !== null) {
      betaWeightedSum += (signedNotional[j] / equity) * beta;
      betaCoveredAbs += Math.abs(signedNotional[j]);
    }

    // Component VaR via covariance with portfolio P&L
    const pnlSeries = rets.map((r) => signedNotional[j] * r);
    const mAsset = mean(pnlSeries);
    let covPort = 0;
    for (let k = 0; k < pnlSeries.length; k++) covPort += (pnlSeries[k] - mAsset) * (portDailyPnl[k] - portPnlMean);
    covPort /= Math.max(1, pnlSeries.length - 1);
    const share = portPnlVar > 1e-12 ? covPort / portPnlVar : 1 / includedPos.length;
    posCompVar.push(r2(share * parametricVar95Usd));
  }

  const allBetasAvailable = posBetas.length > 0 && posBetas.every((b) => b !== null);
  const portBeta = allBetasAvailable && betaCoveredAbs > 0 ? r2(betaWeightedSum) : null;
  const divRatio = portDailyStd * equity > 1e-9 ? r2(weightedVolSum / (portDailyStd * equity)) : null;

  // Pairwise correlation matrix across included holdings
  const correlations: CorrelationPair[] = [];
  for (let i = 0; i < includedPos.length; i++) {
    for (let j = i + 1; j < includedPos.length; j++) {
      const corr = pearson(assetRets[i], assetRets[j]);
      if (corr !== null) {
        correlations.push({
          a: includedPos[i].symbol,
          b: includedPos[j].symbol,
          correlation: r4(corr),
          overlappingSessions: commonDates.length,
          warning: Math.abs(corr) >= 0.75,
        });
      }
    }
  }
  correlations.sort((a, b) => Math.abs(b.correlation) - Math.abs(a.correlation));

  // Stress scenarios only when empirical SPY beta is available (never fabricate default beta = 1.0)
  const scenarioDefs = [
    { id: 'equity_selloff_5', label: 'Broad S&P −5% shock', spyShockPct: -5, volMultiplier: 1.5 },
    { id: 'crash_10', label: 'Severe −10% market drawdown', spyShockPct: -10, volMultiplier: 2.2 },
    { id: 'vol_spike', label: 'Rates +50bp / Growth −4%', spyShockPct: -4, volMultiplier: 1.8 },
    { id: 'rally_4', label: 'Broad +4% melt-up', spyShockPct: 4, volMultiplier: 1.2 },
  ];
  const stressScenarios: StressScenario[] = allBetasAvailable
    ? scenarioDefs.map((sc) => {
        let estPnl = 0;
        for (let j = 0; j < includedPos.length; j++) {
          const moveFrac = (sc.spyShockPct / 100) * (posBetas[j] as number);
          estPnl += signedNotional[j] * moveFrac;
        }
        return {
          ...sc,
          estimatedPnlUsd: r2(estPnl),
          estimatedPortfolioPct: r2((estPnl / equity) * 100),
        };
      })
    : [];

  // Build position breakdown including any excluded positions transparently
  const posBreakdowns: PositionRiskBreakdown[] = [];
  const totalComp = posCompVar.reduce((a, b) => a + b, 0);
  const warnings: string[] = [];

  for (let j = 0; j < includedPos.length; j++) {
    const p = includedPos[j];
    const sharePct = Math.abs(totalComp) > 1e-6 ? r2((posCompVar[j] / totalComp) * 100) : null;
    if (sharePct !== null && sharePct >= 45 && includedPos.length >= 2) {
      warnings.push(`${p.symbol} contributes ${sharePct.toFixed(0)}% of total portfolio VaR (concentration risk).`);
    }
    posBreakdowns.push({
      symbol: p.symbol,
      side: p.side,
      signedWeightPct: r2((signedNotional[j] / equity) * 100),
      marketValueUsd: r2(p.marketValueUsd),
      annualizedVolPct: r2(posVols[j] * Math.sqrt(252) * 100),
      betaToSpy: posBetas[j],
      componentVar95Usd: posCompVar[j],
      riskSharePct: sharePct,
      sessionsAvailable: retMaps.get(p.symbol)?.size ?? 0,
      included: true,
    });
  }
  for (const sym of excluded) {
    const p = input.positions.find((x) => x.symbol === sym)!;
    posBreakdowns.push({
      symbol: p.symbol,
      side: p.side,
      signedWeightPct: r2(((p.side === 'long' ? 1 : -1) * p.marketValueUsd / equity) * 100),
      marketValueUsd: r2(p.marketValueUsd),
      annualizedVolPct: null,
      betaToSpy: null,
      componentVar95Usd: null,
      riskSharePct: null,
      sessionsAvailable: retMaps.get(p.symbol)?.size ?? 0,
      included: false,
    });
  }
  if (excluded.length) {
    warnings.push(`Excluded ${excluded.join(', ')} from VaR (<${minSessions} daily sessions stored).`);
  }
  if (!allBetasAvailable) {
    warnings.push('SPY benchmark history unavailable (<15 overlapping sessions); portfolio beta and market stress scenarios omitted.');
  }
  if (stale && newestBarObs) {
    const ageDays = Math.floor((nowMs - (newestBarMs ?? nowMs)) / 86_400_000);
    warnings.push(`Stored daily price history is ${ageDays}d old (latest included close ${newestBarObs.slice(0, 10)}); refresh market bars.`);
  }
  const highCorr = correlations.filter((c) => c.warning);
  if (highCorr.length) {
    warnings.push(`High correlation (${highCorr[0].a}/${highCorr[0].b} r=${highCorr[0].correlation.toFixed(2)}) reduces diversification.`);
  }

  const status: PortfolioRiskReport['status'] = excluded.length
    ? 'partial'
    : stale
      ? 'stale'
      : 'ok';
  const reason = excluded.length
    ? `Computed across ${includedPos.length}/${input.positions.length} positions.`
    : stale
      ? `Stored bars for at least one included holding are older than 7 days.`
      : null;

  return {
    as_of: asOf,
    status,
    stale,
    reason,
    equity_usd: r2(equity),
    covered_gross_usd: r2(coveredGrossUsd),
    excluded_symbols: excluded,
    aligned_sessions: commonDates.length,
    oldest_bar_observed_at: oldestBarObs,
    newest_bar_observed_at: newestBarObs,
    metrics: {
      annualized_vol_pct: annVolPct,
      portfolio_beta_spy: portBeta,
      net_exposure_pct: netExposurePct,
      gross_exposure_pct: grossExposurePct,
      var_95_1d_usd: var95Usd,
      var_95_1d_pct: r2((var95Usd / equity) * 100),
      cvar_95_1d_usd: cvar95Usd,
      var_99_1d_usd: var99Usd,
      var_95_5d_usd: var955dUsd,
      parametric_var_95_1d_usd: parametricVar95Usd,
      diversification_ratio: divRatio,
    },
    positions: posBreakdowns,
    correlations,
    stress_scenarios: stressScenarios,
    warnings,
  };
}

/** Read-only DB entry point for GET /v1/trading/risk */
export async function getTradingRisk(db: D1Database, nowMs = Date.now()): Promise<PortfolioRiskReport> {
  const portfolio = await getTradingPortfolio(db, nowMs);
  const positions: RiskPositionInput[] = portfolio.positions.map((p) => ({
    symbol: p.symbol,
    side: p.side === 'short' ? 'short' : 'long',
    shares: p.shares,
    lastPrice: p.last_price,
    marketValueUsd: p.market_value_usd,
  }));
  if (!positions.length) {
    return computePortfolioRisk({ equityUsd: portfolio.summary.equity_usd, positions: [], barsBySymbol: {}, spyBars: [], nowMs });
  }
  const uniqueSyms = [...new Set(positions.map((p) => p.symbol))];
  const [spyBars, ...loaded] = await Promise.all([
    loadDailyBars(db, 'SPY', 260),
    ...uniqueSyms.map((s) => loadDailyBars(db, s, 260)),
  ]);
  const barsBySymbol: Record<string, DailyBar[]> = {};
  uniqueSyms.forEach((s, i) => { barsBySymbol[s] = loaded[i]; });
  return computePortfolioRisk({
    equityUsd: portfolio.summary.equity_usd,
    positions,
    barsBySymbol,
    spyBars,
    nowMs,
  });
}
