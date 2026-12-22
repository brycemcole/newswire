import {
  defaultFactorWeights,
  predictStockMovement,
  TRADING_HORIZON_DAYS,
  updateFactorWeights,
  type DailyBar,
  type FactorName,
  type TradingHorizon,
} from './predictor';
import { cleanHorizon, cleanTradingSymbol, loadDailyBars, TradingError } from './engine';

export interface PortfolioBacktestOptions {
  symbols: string[];
  barsBySymbol: Record<string, DailyBar[]>;
  benchmarkBars?: DailyBar[];
  horizon?: TradingHorizon;
  initialCapitalUsd?: number;
  slippageBps?: number;
  maxPositionPct?: number;
  maxGrossExposure?: number;
  maxConcurrentPositions?: number;
  allowShort?: boolean;
  warmupSessions?: number;
  onlineLearning?: boolean;
}

export interface PortfolioBacktestTrade {
  symbol: string;
  entryDate: string;
  exitDate: string;
  side: 'long' | 'short';
  shares: number;
  entryPrice: number;
  exitPrice: number;
  exitReason: 'take_profit' | 'stop_loss' | 'horizon_exit' | 'signal_flip' | 'end_of_test';
  pnlUsd: number;
  returnPct: number;
  probUpAtEntry: number;
}

export interface SymbolAttribution {
  symbol: string;
  trades: number;
  winRatePct: number | null;
  totalPnlUsd: number;
  avgReturnPct: number | null;
  buyAndHoldPct: number;
}

export interface PortfolioBacktestResult {
  symbols: string[];
  excludedSymbols: string[];
  horizon: TradingHorizon;
  startDate: string;
  endDate: string;
  sessionsEvaluated: number;
  initialCapitalUsd: number;
  finalEquityUsd: number;
  totalReturnPct: number;
  equalWeightBenchmarkPct: number;
  excessReturnPct: number;
  cagrPct: number;
  sharpeRatio: number;
  sortinoRatio: number;
  maxDrawdownPct: number;
  avgGrossExposurePct: number;
  totalTrades: number;
  winRatePct: number | null;
  profitFactor: number | null;
  avgTradeReturnPct: number | null;
  finalWeights: Record<FactorName, number>;
  symbolAttribution: SymbolAttribution[];
  equityCurve: Array<{
    date: string;
    equity: number;
    benchmarkEquity: number;
    drawdownPct: number;
    openPositions: number;
  }>;
  trades: PortfolioBacktestTrade[];
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;

/**
 * Strictly causal Multi-Symbol Walk-Forward Portfolio Backtester.
 * Evaluates a shared-capital portfolio across multiple tickers simultaneously:
 * - Signals at close of session t use ONLY bars <= t; entries and signal-flip exits fill at t+1 open.
 * - Enforces shared cash, short collateral, per-position cap, gross exposure cap, and max concurrent positions.
 * - Adapts shared Exponentiated-Gradient factor weights strictly as prior predictions mature.
 */
export function runPortfolioBacktest(options: PortfolioBacktestOptions): PortfolioBacktestResult {
  const horizon: TradingHorizon = options.horizon ?? '5d';
  const holdDays = TRADING_HORIZON_DAYS[horizon];
  const initialCapitalUsd = Math.max(1000, options.initialCapitalUsd ?? 100_000);
  const slippageBps = Math.max(0, Math.min(200, options.slippageBps ?? 5));
  const maxPositionPct = Math.max(0.02, Math.min(0.50, options.maxPositionPct ?? 0.20));
  const maxGrossExposure = Math.max(0.10, Math.min(1.50, options.maxGrossExposure ?? 1.0));
  const maxConcurrent = Math.max(1, Math.min(20, options.maxConcurrentPositions ?? 6));
  const allowShort = options.allowShort !== false;
  const onlineLearning = options.onlineLearning !== false;
  const warmup = Math.max(35, options.warmupSessions ?? 45);

  const requested = [...new Set(options.symbols.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))];
  const cleanMap = new Map<string, Map<string, DailyBar>>();
  const included: string[] = [];
  const excluded: string[] = [];

  for (const sym of requested) {
    const valid = [...(options.barsBySymbol[sym] ?? [])]
      .filter((b) => b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0 && b.high >= b.low)
      .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
    if (valid.length >= warmup + 3) {
      included.push(sym);
      cleanMap.set(sym, new Map(valid.map((b) => [b.sessionDate, b])));
    } else {
      excluded.push(sym);
    }
  }

  if (included.length < 1) {
    throw new TradingError(`Need at least 1 symbol with ${warmup + 3}+ daily sessions for portfolio backtest`);
  }

  // Intersect trading sessions across included symbols so every rebalance date has synchronized prices
  const firstMap = cleanMap.get(included[0])!;
  const commonDates = [...firstMap.keys()]
    .filter((d) => included.every((s) => cleanMap.get(s)!.has(d)))
    .sort();

  if (commonDates.length <= warmup + 2) {
    throw new TradingError(`Need at least ${warmup + 3} aligned sessions across ${included.join(', ')} (got ${commonDates.length})`);
  }

  const alignedBars: Record<string, DailyBar[]> = {};
  for (const sym of included) {
    const m = cleanMap.get(sym)!;
    alignedBars[sym] = commonDates.map((d) => m.get(d)!);
  }
  const benchSorted = [...(options.benchmarkBars ?? [])]
    .filter((b) => b.close > 0)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  interface OpenPosition {
    symbol: string;
    side: 'long' | 'short';
    shares: number;
    entryPrice: number;
    entryDate: string;
    entryIdx: number;
    maxExitIdx: number;
    stopLoss: number | null;
    takeProfit: number | null;
    probUp: number;
  }

  let cash = initialCapitalUsd;
  let weights = defaultFactorWeights(horizon);
  const openPositions = new Map<string, OpenPosition>();
  let pendingExits: Array<{ symbol: string; reason: PortfolioBacktestTrade['exitReason'] }> = [];
  let pendingEntries: Array<{
    symbol: string;
    side: 'long' | 'short';
    sizePct: number;
    stopLoss: number | null;
    takeProfit: number | null;
    probUp: number;
  }> = [];

  const pendingPreds: Array<{
    symbol: string;
    targetIdx: number;
    baselinePrice: number;
    factors: ReturnType<typeof predictStockMovement>['factors'];
  }> = [];

  const trades: PortfolioBacktestTrade[] = [];
  const equityCurve: PortfolioBacktestResult['equityCurve'] = [];
  const dailyRets: number[] = [];
  let grossExposureSum = 0;

  // Equal-weight buy-and-hold shares acquired at warmup session open
  const bhWeight = initialCapitalUsd / included.length;
  const bhShares: Record<string, number> = {};
  for (const sym of included) {
    bhShares[sym] = bhWeight / alignedBars[sym][warmup].open;
  }

  let peakEquity = initialCapitalUsd;
  let maxDrawdownPct = 0;
  let prevEquity = initialCapitalUsd;

  const slipMult = (isBuy: boolean) => (isBuy ? 1 + slippageBps / 10000 : 1 - slippageBps / 10000);

  const computeEquity = (t: number, useOpen = false): { equity: number; gross: number } => {
    let posEq = 0;
    let gross = 0;
    for (const pos of openPositions.values()) {
      const bar = alignedBars[pos.symbol][t];
      const px = useOpen ? bar.open : bar.close;
      gross += pos.shares * px;
      if (pos.side === 'long') {
        posEq += pos.shares * px;
      } else {
        // Short collateral = entryPrice * shares; unrealized = (entryPrice - px) * shares
        posEq += pos.shares * (2 * pos.entryPrice - px);
      }
    }
    return { equity: cash + posEq, gross };
  };

  const closePos = (symbol: string, exitDate: string, rawPrice: number, exitReason: PortfolioBacktestTrade['exitReason']) => {
    const pos = openPositions.get(symbol);
    if (!pos) return;
    const fillPrice = rawPrice * slipMult(pos.side === 'short');
    const pnlUsd = pos.side === 'long'
      ? (fillPrice - pos.entryPrice) * pos.shares
      : (pos.entryPrice - fillPrice) * pos.shares;
    const costBasis = pos.entryPrice * pos.shares;
    const retPct = costBasis > 0 ? (pnlUsd / costBasis) * 100 : 0;
    if (pos.side === 'long') {
      cash += fillPrice * pos.shares;
    } else {
      cash += costBasis + pnlUsd;
    }
    trades.push({
      symbol: pos.symbol,
      entryDate: pos.entryDate,
      exitDate,
      side: pos.side,
      shares: r4(pos.shares),
      entryPrice: r4(pos.entryPrice),
      exitPrice: r4(fillPrice),
      exitReason,
      pnlUsd: r2(pnlUsd),
      returnPct: r2(retPct),
      probUpAtEntry: pos.probUp,
    });
    openPositions.delete(symbol);
  };

  for (let t = warmup; t < commonDates.length; t++) {
    const date = commonDates[t];

    // 1a. Execute queued signal-flip exits at session t open
    for (const ex of pendingExits) {
      if (openPositions.has(ex.symbol)) {
        closePos(ex.symbol, date, alignedBars[ex.symbol][t].open, ex.reason);
      }
    }
    pendingExits = [];

    // 1b. Execute queued entries at session t open within cash & gross caps
    for (const ord of pendingEntries) {
      if (openPositions.has(ord.symbol) || openPositions.size >= maxConcurrent) continue;
      const { equity, gross } = computeEquity(t, true);
      const maxGrossRoom = Math.max(0, equity * maxGrossExposure - gross);
      const targetNotional = Math.min(equity * Math.min(ord.sizePct, maxPositionPct), maxGrossRoom, cash * 0.995);
      if (targetNotional < 250) continue;
      const fillPrice = alignedBars[ord.symbol][t].open * slipMult(ord.side === 'long');
      if (!(fillPrice > 0)) continue;
      const shares = targetNotional / fillPrice;
      const cost = shares * fillPrice;
      if (cost > cash) continue;
      cash -= cost;
      openPositions.set(ord.symbol, {
        symbol: ord.symbol,
        side: ord.side,
        shares,
        entryPrice: fillPrice,
        entryDate: date,
        entryIdx: t,
        maxExitIdx: t + holdDays,
        stopLoss: ord.stopLoss,
        takeProfit: ord.takeProfit,
        probUp: ord.probUp,
      });
    }
    pendingEntries = [];

    // 2. Conservative intraday stop-loss / take-profit & horizon exits
    for (const pos of [...openPositions.values()]) {
      if (t < pos.entryIdx) continue;
      const bar = alignedBars[pos.symbol][t];
      if (pos.side === 'long') {
        const hitStop = pos.stopLoss !== null && bar.low <= pos.stopLoss;
        const hitTarget = pos.takeProfit !== null && bar.high >= pos.takeProfit;
        if (hitStop) closePos(pos.symbol, date, Math.min(bar.open, pos.stopLoss!), 'stop_loss');
        else if (hitTarget) closePos(pos.symbol, date, Math.max(bar.open, pos.takeProfit!), 'take_profit');
        else if (t >= pos.maxExitIdx) closePos(pos.symbol, date, bar.close, 'horizon_exit');
      } else {
        const hitStop = pos.stopLoss !== null && bar.high >= pos.stopLoss;
        const hitTarget = pos.takeProfit !== null && bar.low <= pos.takeProfit;
        if (hitStop) closePos(pos.symbol, date, Math.max(bar.open, pos.stopLoss!), 'stop_loss');
        else if (hitTarget) closePos(pos.symbol, date, Math.min(bar.open, pos.takeProfit!), 'take_profit');
        else if (t >= pos.maxExitIdx) closePos(pos.symbol, date, bar.close, 'horizon_exit');
      }
    }

    // 3. Settle matured predictions and adapt shared online weights strictly post-realization
    for (let i = pendingPreds.length - 1; i >= 0; i--) {
      const pp = pendingPreds[i];
      if (pp.targetIdx === t) {
        const actualPct = ((alignedBars[pp.symbol][t].close - pp.baselinePrice) / pp.baselinePrice) * 100;
        if (onlineLearning) {
          weights = updateFactorWeights(weights, pp.factors, actualPct, 0.14);
        }
        pendingPreds.splice(i, 1);
      }
    }

    // 4. Mark portfolio & equal-weight benchmark at session t close
    const { equity, gross } = computeEquity(t, false);
    const bhEquity = included.reduce((s, sym) => s + bhShares[sym] * alignedBars[sym][t].close, 0);
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((equity - peakEquity) / peakEquity) * 100 : 0;
    if (ddPct < maxDrawdownPct) maxDrawdownPct = ddPct;
    if (t > warmup && prevEquity > 0) dailyRets.push((equity - prevEquity) / prevEquity);
    prevEquity = equity;
    grossExposureSum += equity > 0 ? (gross / equity) * 100 : 0;

    equityCurve.push({
      date,
      equity: r2(equity),
      benchmarkEquity: r2(bhEquity),
      drawdownPct: r2(ddPct),
      openPositions: openPositions.size,
    });

    // 5. Generate strictly causal signals at close of session t for t+1 open execution
    if (t < commonDates.length - 1) {
      const benchSlice = benchSorted.filter((b) => b.sessionDate <= date);
      const candidates: Array<{
        symbol: string;
        side: 'long' | 'short';
        score: number;
        sizePct: number;
        stopLoss: number | null;
        takeProfit: number | null;
        probUp: number;
      }> = [];

      for (const sym of included) {
        const barSlice = alignedBars[sym].slice(0, t + 1);
        const nowMs = barSlice[barSlice.length - 1].observedAtMs;
        const pred = predictStockMovement({
          symbol: sym,
          horizon,
          bars: barSlice,
          benchmarkBars: benchSlice,
          nowMs,
          weights,
        });
        if (pred.probUp !== null && pred.baselinePrice !== null) {
          pendingPreds.push({
            symbol: sym,
            targetIdx: t + holdDays,
            baselinePrice: pred.baselinePrice,
            factors: pred.factors,
          });
        }

        const existing = openPositions.get(sym);
        if (existing) {
          if (
            (existing.side === 'long' && pred.action === 'SHORT') ||
            (existing.side === 'short' && pred.action === 'BUY')
          ) {
            pendingExits.push({ symbol: sym, reason: 'signal_flip' });
          }
        } else if (
          (pred.action === 'BUY' || (allowShort && pred.action === 'SHORT')) &&
          pred.probUp !== null &&
          pred.confidence !== null &&
          pred.expectedReturnPct !== null
        ) {
          candidates.push({
            symbol: sym,
            side: pred.action === 'BUY' ? 'long' : 'short',
            score: pred.confidence * Math.abs(pred.expectedReturnPct),
            sizePct: Math.min(maxPositionPct, Math.max(0.05, pred.suggestedPositionPct * 2)),
            stopLoss: pred.stopLossPrice,
            takeProfit: pred.takeProfitPrice,
            probUp: pred.probUp,
          });
        }
      }

      // Rank strongest signals first so shared capital goes to highest-conviction opportunities
      candidates.sort((a, b) => b.score - a.score);
      pendingEntries = candidates.map((c) => ({
        symbol: c.symbol,
        side: c.side,
        sizePct: c.sizePct,
        stopLoss: c.stopLoss,
        takeProfit: c.takeProfit,
        probUp: c.probUp,
      }));
    }
  }

  // Close remaining positions at final session close
  const lastIdx = commonDates.length - 1;
  const lastDate = commonDates[lastIdx];
  for (const sym of [...openPositions.keys()]) {
    closePos(sym, lastDate, alignedBars[sym][lastIdx].close, 'end_of_test');
  }

  const finalEquity = cash;
  const finalBh = included.reduce((s, sym) => s + bhShares[sym] * alignedBars[sym][lastIdx].close, 0);
  const totalReturnPct = ((finalEquity - initialCapitalUsd) / initialCapitalUsd) * 100;
  const bhReturnPct = ((finalBh - initialCapitalUsd) / initialCapitalUsd) * 100;
  const years = Math.max(1 / 252, equityCurve.length / 252);
  const cagrPct = (Math.pow(Math.max(finalEquity, 1) / initialCapitalUsd, 1 / years) - 1) * 100;

  const meanR = dailyRets.length ? dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length : 0;
  const stdR = dailyRets.length > 1
    ? Math.sqrt(dailyRets.reduce((a, b) => a + (b - meanR) ** 2, 0) / (dailyRets.length - 1))
    : 0;
  const downRets = dailyRets.filter((r) => r < 0);
  const downStd = downRets.length > 1
    ? Math.sqrt(downRets.reduce((a, b) => a + b * b, 0) / downRets.length)
    : 0;
  const sharpe = stdR > 1e-9 ? (meanR / stdR) * Math.sqrt(252) : 0;
  const sortino = downStd > 1e-9 ? (meanR / downStd) * Math.sqrt(252) : sharpe;

  const wins = trades.filter((tr) => tr.pnlUsd > 0);
  const losses = trades.filter((tr) => tr.pnlUsd <= 0);
  const grossWin = wins.reduce((s, tr) => s + tr.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, tr) => s + tr.pnlUsd, 0));

  const symbolAttribution: SymbolAttribution[] = included.map((sym) => {
    const st = trades.filter((tr) => tr.symbol === sym);
    const sw = st.filter((tr) => tr.pnlUsd > 0).length;
    const pnl = st.reduce((s, tr) => s + tr.pnlUsd, 0);
    const startPx = alignedBars[sym][warmup].open;
    const endPx = alignedBars[sym][lastIdx].close;
    return {
      symbol: sym,
      trades: st.length,
      winRatePct: st.length ? r2((sw / st.length) * 100) : null,
      totalPnlUsd: r2(pnl),
      avgReturnPct: st.length ? r2(st.reduce((s, tr) => s + tr.returnPct, 0) / st.length) : null,
      buyAndHoldPct: r2(((endPx - startPx) / startPx) * 100),
    };
  }).sort((a, b) => b.totalPnlUsd - a.totalPnlUsd);

  return {
    symbols: included,
    excludedSymbols: excluded,
    horizon,
    startDate: commonDates[warmup],
    endDate: lastDate,
    sessionsEvaluated: equityCurve.length,
    initialCapitalUsd: r2(initialCapitalUsd),
    finalEquityUsd: r2(finalEquity),
    totalReturnPct: r2(totalReturnPct),
    equalWeightBenchmarkPct: r2(bhReturnPct),
    excessReturnPct: r2(totalReturnPct - bhReturnPct),
    cagrPct: r2(cagrPct),
    sharpeRatio: r2(sharpe),
    sortinoRatio: r2(sortino),
    maxDrawdownPct: r2(maxDrawdownPct),
    avgGrossExposurePct: equityCurve.length ? r2(grossExposureSum / equityCurve.length) : 0,
    totalTrades: trades.length,
    winRatePct: trades.length ? r2((wins.length / trades.length) * 100) : null,
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : (grossWin > 0 ? 99 : null),
    avgTradeReturnPct: trades.length ? r2(trades.reduce((s, tr) => s + tr.returnPct, 0) / trades.length) : null,
    finalWeights: weights,
    symbolAttribution,
    equityCurve,
    trades,
  };
}

/** DB entry point for POST /v1/trading/portfolio-backtest */
export async function runDbPortfolioBacktest(
  db: D1Database,
  options: {
    symbols?: string[];
    horizon?: TradingHorizon;
    initial_capital_usd?: number;
    slippage_bps?: number;
    max_position_pct?: number;
    max_gross_exposure?: number;
    max_concurrent_positions?: number;
    allow_short?: boolean;
  },
): Promise<PortfolioBacktestResult> {
  const defaultBasket = ['NVDA', 'AAPL', 'MSFT', 'AMD', 'TSLA', 'META'];
  const rawList = options.symbols?.length ? options.symbols : defaultBasket;
  const cleaned = [...new Set(rawList.map((s) => cleanTradingSymbol(s)))].slice(0, 12);
  const horizon = cleanHorizon(options.horizon, '5d');

  const [spyBars, ...loaded] = await Promise.all([
    loadDailyBars(db, 'SPY', 400),
    ...cleaned.map((s) => loadDailyBars(db, s, 400)),
  ]);
  const barsBySymbol: Record<string, DailyBar[]> = {};
  cleaned.forEach((s, i) => { barsBySymbol[s] = loaded[i]; });

  return runPortfolioBacktest({
    symbols: cleaned,
    barsBySymbol,
    benchmarkBars: spyBars,
    horizon,
    initialCapitalUsd: options.initial_capital_usd,
    slippageBps: options.slippage_bps,
    maxPositionPct: options.max_position_pct,
    maxGrossExposure: options.max_gross_exposure,
    maxConcurrentPositions: options.max_concurrent_positions,
    allowShort: options.allow_short,
  });
}
