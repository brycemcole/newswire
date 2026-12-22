import {
  defaultFactorWeights,
  predictStockMovement,
  TRADING_HORIZON_DAYS,
  updateFactorWeights,
  type DailyBar,
  type FactorName,
  type TickerNewsSignal,
  type TradingHorizon,
} from './predictor';

export interface BacktestOptions {
  symbol: string;
  bars: DailyBar[];
  benchmarkBars?: DailyBar[];
  news?: TickerNewsSignal[];
  horizon?: TradingHorizon;
  initialCapitalUsd?: number;
  slippageBps?: number;
  maxPositionPct?: number;
  allowShort?: boolean;
  warmupSessions?: number;
  onlineLearning?: boolean;
}

export interface BacktestTrade {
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

export interface BacktestEquityPoint {
  date: string;
  equity: number;
  benchmarkEquity: number;
  drawdownPct: number;
}

export interface BacktestResult {
  symbol: string;
  horizon: TradingHorizon;
  startDate: string;
  endDate: string;
  sessionsEvaluated: number;
  initialCapitalUsd: number;
  finalEquityUsd: number;
  totalReturnPct: number;
  buyAndHoldReturnPct: number;
  excessReturnPct: number;
  cagrPct: number;
  sharpeRatio: number;
  sortinoRatio: number;
  maxDrawdownPct: number;
  totalTrades: number;
  winRatePct: number | null;
  profitFactor: number | null;
  avgTradeReturnPct: number | null;
  predictionStats: {
    evaluated: number;
    directionalCalls: number;
    directionalHitRatePct: number | null;
    brierScore: number | null;
    alwaysUpBrierScore: number | null;
  };
  finalWeights: Record<FactorName, number>;
  equityCurve: BacktestEquityPoint[];
  trades: BacktestTrade[];
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;

/**
 * Strictly causal walk-forward backtest engine.
 * - Signal on session t uses ONLY bars[0..t], benchmarkBars <= t, and news <= t.
 * - Execution occurs at session t+1 open (with explicit slippage bps), eliminating same-bar look-ahead.
 * - Stop-loss and take-profit trigger conservatively on intraday [low, high] of subsequent sessions.
 * - Online factor weights update strictly when a prior prediction's horizon matures (exitIdx <= t).
 */
export function runWalkForwardBacktest(options: BacktestOptions): BacktestResult {
  const symbol = String(options.symbol || '').trim().toUpperCase();
  const horizon: TradingHorizon = options.horizon ?? '5d';
  const holdDays = TRADING_HORIZON_DAYS[horizon];
  const initialCapitalUsd = Math.max(1000, options.initialCapitalUsd ?? 100_000);
  const slippageBps = Math.max(0, Math.min(200, options.slippageBps ?? 5));
  const maxPositionPct = Math.max(0.02, Math.min(1.0, options.maxPositionPct ?? 0.25));
  const allowShort = options.allowShort !== false;
  const onlineLearning = options.onlineLearning !== false;
  const warmup = Math.max(35, options.warmupSessions ?? 45);

  const bars = [...options.bars]
    .filter((b) => b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0 && b.high >= b.low)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  if (bars.length <= warmup + 2) {
    throw new Error(`Need at least ${warmup + 3} daily sessions for ${symbol} walk-forward backtest (got ${bars.length})`);
  }

  const benchSorted = [...(options.benchmarkBars ?? [])]
    .filter((b) => b.close > 0)
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));

  let cash = initialCapitalUsd;
  let weights = defaultFactorWeights(horizon);
  let openPos: {
    side: 'long' | 'short';
    shares: number;
    entryPrice: number;
    entryDate: string;
    entryIdx: number;
    maxExitIdx: number;
    stopLoss: number | null;
    takeProfit: number | null;
    probUp: number;
  } | null = null;

  let pendingOrder: {
    side: 'long' | 'short';
    sizePct: number;
    stopLoss: number | null;
    takeProfit: number | null;
    probUp: number;
  } | null = null;
  let pendingExit: BacktestTrade['exitReason'] | null = null;

  const pendingPredictions: Array<{
    targetIdx: number;
    baselinePrice: number;
    probUp: number;
    action: 'BUY' | 'SHORT' | 'HOLD' | 'SKIP';
    factors: ReturnType<typeof predictStockMovement>['factors'];
  }> = [];

  const trades: BacktestTrade[] = [];
  const equityCurve: BacktestEquityPoint[] = [];
  const dailyRets: number[] = [];

  const startPrice = bars[warmup].open;
  let peakEquity = initialCapitalUsd;
  let maxDrawdownPct = 0;
  let prevEquity = initialCapitalUsd;

  let predEvaluated = 0;
  let dirCalls = 0;
  let dirHits = 0;
  let brierSum = 0;
  let alwaysUpBrierSum = 0;

  const slipMult = (isBuy: boolean) => (isBuy ? 1 + slippageBps / 10000 : 1 - slippageBps / 10000);

  const closePosition = (exitDate: string, rawExitPrice: number, exitReason: BacktestTrade['exitReason']) => {
    if (!openPos) return;
    const fillPrice = rawExitPrice * slipMult(openPos.side === 'short');
    const pnlUsd = openPos.side === 'long'
      ? (fillPrice - openPos.entryPrice) * openPos.shares
      : (openPos.entryPrice - fillPrice) * openPos.shares;
    const notionalEntry = openPos.entryPrice * openPos.shares;
    const retPct = notionalEntry > 0 ? (pnlUsd / notionalEntry) * 100 : 0;

    if (openPos.side === 'long') {
      cash += fillPrice * openPos.shares;
    } else {
      // Short cash accounting: reserved notional returned plus realized pnl
      cash += notionalEntry + pnlUsd;
    }
    trades.push({
      entryDate: openPos.entryDate,
      exitDate,
      side: openPos.side,
      shares: r4(openPos.shares),
      entryPrice: r4(openPos.entryPrice),
      exitPrice: r4(fillPrice),
      exitReason,
      pnlUsd: r2(pnlUsd),
      returnPct: r2(retPct),
      probUpAtEntry: openPos.probUp,
    });
    openPos = null;
  };

  let benchCursor = 0;
  for (let t = warmup; t < bars.length; t++) {
    const bar = bars[t];
    const barMs = bar.observedAtMs;

    // 1. Execute any pending exit or entry scheduled from t-1 close at session t OPEN (zero look-ahead!)
    if (pendingExit && openPos) {
      closePosition(bar.sessionDate, bar.open, pendingExit);
      pendingExit = null;
    }
    if (pendingOrder && !openPos) {
      const fillPrice = bar.open * slipMult(pendingOrder.side === 'long');
      const targetNotional = Math.min(cash * 0.98, cash * Math.min(maxPositionPct, pendingOrder.sizePct * 2.5));
      const shares = targetNotional / fillPrice;
      if (shares > 0 && targetNotional >= 50) {
        cash -= targetNotional;
        openPos = {
          side: pendingOrder.side,
          shares,
          entryPrice: fillPrice,
          entryDate: bar.sessionDate,
          entryIdx: t,
          maxExitIdx: t + holdDays,
          stopLoss: pendingOrder.stopLoss,
          takeProfit: pendingOrder.takeProfit,
          probUp: pendingOrder.probUp,
        };
      }
      pendingOrder = null;
    }

    // 2. Check intraday stop-loss / take-profit / horizon exit on session t
    if (openPos && t >= openPos.entryIdx) {
      if (openPos.side === 'long') {
        if (openPos.stopLoss !== null && bar.low <= openPos.stopLoss) {
          closePosition(bar.sessionDate, Math.min(bar.open, openPos.stopLoss), 'stop_loss');
        } else if (openPos.takeProfit !== null && bar.high >= openPos.takeProfit) {
          closePosition(bar.sessionDate, Math.max(bar.open, openPos.takeProfit), 'take_profit');
        } else if (t >= openPos.maxExitIdx) {
          closePosition(bar.sessionDate, bar.close, 'horizon_exit');
        }
      } else {
        if (openPos.stopLoss !== null && bar.high >= openPos.stopLoss) {
          closePosition(bar.sessionDate, Math.max(bar.open, openPos.stopLoss), 'stop_loss');
        } else if (openPos.takeProfit !== null && bar.low <= openPos.takeProfit) {
          closePosition(bar.sessionDate, Math.min(bar.open, openPos.takeProfit), 'take_profit');
        } else if (t >= openPos.maxExitIdx) {
          closePosition(bar.sessionDate, bar.close, 'horizon_exit');
        }
      }
    }

    // 3. Settle any matured predictions whose targetIdx === t and update causal factor weights
    while (pendingPredictions.length && pendingPredictions[0].targetIdx <= t) {
      const p = pendingPredictions.shift()!;
      const actualRetPct = ((bar.close - p.baselinePrice) / p.baselinePrice) * 100;
      const y = actualRetPct > 0 ? 1 : 0;
      predEvaluated += 1;
      brierSum += (p.probUp - y) ** 2;
      alwaysUpBrierSum += (0.55 - y) ** 2;
      if (p.action === 'BUY' || p.action === 'SHORT') {
        dirCalls += 1;
        const correct = (p.action === 'BUY' && actualRetPct > 0) || (p.action === 'SHORT' && actualRetPct < 0);
        if (correct) dirHits += 1;
      }
      if (onlineLearning) {
        weights = updateFactorWeights(weights, p.factors, actualRetPct);
      }
    }

    // 4. Advance benchmark pointer strictly up to bar.sessionDate
    while (benchCursor < benchSorted.length && benchSorted[benchCursor].sessionDate <= bar.sessionDate) {
      benchCursor++;
    }

    // 5. Generate strictly causal prediction at session t close (for next-bar execution)
    if (t < bars.length - 1) {
      const pred = predictStockMovement({
        symbol,
        horizon,
        bars: bars.slice(0, t + 1),
        benchmarkBars: benchSorted.slice(0, benchCursor),
        news: options.news,
        weights,
        nowMs: barMs,
        historicalReplay: true,
      });

      if (pred.probUp !== null && pred.baselinePrice !== null) {
        pendingPredictions.push({
          targetIdx: t + holdDays,
          baselinePrice: pred.baselinePrice,
          probUp: pred.probUp,
          action: pred.action,
          factors: pred.factors,
        });

        // Signal flip schedules exit at t+1 open (and reversal entry if allowed) without reading bars[t+1]
        let willClose = false;
        if (openPos) {
          if ((openPos.side === 'long' && pred.action === 'SHORT') || (openPos.side === 'short' && pred.action === 'BUY')) {
            pendingExit = 'signal_flip';
            willClose = true;
          }
        }
        if (!openPos || willClose) {
          if (pred.action === 'BUY') {
            pendingOrder = {
              side: 'long',
              sizePct: pred.suggestedPositionPct,
              stopLoss: pred.stopLossPrice,
              takeProfit: pred.takeProfitPrice,
              probUp: pred.probUp,
            };
          } else if (pred.action === 'SHORT' && allowShort) {
            pendingOrder = {
              side: 'short',
              sizePct: pred.suggestedPositionPct,
              stopLoss: pred.stopLossPrice,
              takeProfit: pred.takeProfitPrice,
              probUp: pred.probUp,
            };
          }
        }
      }
    } else if (openPos) {
      closePosition(bar.sessionDate, bar.close, 'end_of_test');
    }

    // 6. Mark portfolio equity at session t close
    let posVal = 0;
    if (openPos) {
      if (openPos.side === 'long') {
        posVal = openPos.shares * bar.close;
      } else {
        const notional = openPos.shares * openPos.entryPrice;
        const unreal = (openPos.entryPrice - bar.close) * openPos.shares;
        posVal = notional + unreal;
      }
    }
    const equity = cash + posVal;
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((equity - peakEquity) / peakEquity) * 100 : 0;
    if (ddPct < maxDrawdownPct) maxDrawdownPct = ddPct;
    if (prevEquity > 0) dailyRets.push((equity - prevEquity) / prevEquity);
    prevEquity = equity;

    const benchmarkEquity = initialCapitalUsd * (bar.close / startPrice);
    equityCurve.push({
      date: bar.sessionDate,
      equity: r2(equity),
      benchmarkEquity: r2(benchmarkEquity),
      drawdownPct: r2(ddPct),
    });
  }

  const finalEquityUsd = equityCurve.at(-1)?.equity ?? initialCapitalUsd;
  const totalReturnPct = r2(((finalEquityUsd - initialCapitalUsd) / initialCapitalUsd) * 100);
  const buyAndHoldReturnPct = r2(((bars[bars.length - 1].close - startPrice) / startPrice) * 100);
  const excessReturnPct = r2(totalReturnPct - buyAndHoldReturnPct);

  const years = Math.max(1 / 252, equityCurve.length / 252);
  const cagrPct = r2((Math.pow(Math.max(0.01, finalEquityUsd / initialCapitalUsd), 1 / years) - 1) * 100);

  const meanDaily = dailyRets.length ? dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length : 0;
  const stdDaily = dailyRets.length > 1
    ? Math.sqrt(dailyRets.reduce((s, r) => s + (r - meanDaily) ** 2, 0) / (dailyRets.length - 1))
    : 0;
  const negRets = dailyRets.filter((r) => r < 0);
  const downsideDev = negRets.length > 1
    ? Math.sqrt(negRets.reduce((s, r) => s + r * r, 0) / negRets.length)
    : 0;
  const sharpeRatio = stdDaily > 1e-9 ? r2((meanDaily / stdDaily) * Math.sqrt(252)) : 0;
  const sortinoRatio = downsideDev > 1e-9 ? r2((meanDaily / downsideDev) * Math.sqrt(252)) : 0;

  const wins = trades.filter((tr) => tr.pnlUsd > 0);
  const losses = trades.filter((tr) => tr.pnlUsd < 0);
  const grossWin = wins.reduce((s, tr) => s + tr.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, tr) => s + tr.pnlUsd, 0));
  const winRatePct = trades.length ? r2((wins.length / trades.length) * 100) : null;
  const profitFactor = grossLoss > 0 ? r2(grossWin / grossLoss) : grossWin > 0 ? 99 : null;
  const avgTradeReturnPct = trades.length ? r2(trades.reduce((s, tr) => s + tr.returnPct, 0) / trades.length) : null;

  return {
    symbol,
    horizon,
    startDate: bars[warmup].sessionDate,
    endDate: bars[bars.length - 1].sessionDate,
    sessionsEvaluated: equityCurve.length,
    initialCapitalUsd,
    finalEquityUsd,
    totalReturnPct,
    buyAndHoldReturnPct,
    excessReturnPct,
    cagrPct,
    sharpeRatio,
    sortinoRatio,
    maxDrawdownPct: r2(maxDrawdownPct),
    totalTrades: trades.length,
    winRatePct,
    profitFactor,
    avgTradeReturnPct,
    predictionStats: {
      evaluated: predEvaluated,
      directionalCalls: dirCalls,
      directionalHitRatePct: dirCalls > 0 ? r2((dirHits / dirCalls) * 100) : null,
      brierScore: predEvaluated > 0 ? r4(brierSum / predEvaluated) : null,
      alwaysUpBrierScore: predEvaluated > 0 ? r4(alwaysUpBrierSum / predEvaluated) : null,
    },
    finalWeights: weights,
    equityCurve,
    trades: trades.slice(-50),
  };
}
