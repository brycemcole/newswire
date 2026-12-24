import {
  cleanHorizon,
  cleanTradingSymbol,
  closePaperPosition,
  getTradingPortfolio,
  ingestDailyBars,
  markPortfolioAndSettle,
  placePaperOrder,
  predictForSymbol,
  resetPaperAccount,
  runAutoTradeCycle,
  runSymbolBacktest,
  scanTradingSignals,
  TradingError,
  updateAccountSettings,
  type IngestDailyBarInput,
  type PlaceOrderInput,
} from './engine';
import { getTradingRisk } from './risk';
import { getNewsEventStudy } from './event-study';
import { runDbPortfolioBacktest } from './portfolio-backtest';
import { confirmedReportDate } from '../data';
import { nextDayForecast, nextDayScorecard, runNextDay } from './next-day';
import { yahooIntraday } from './intraday';
import { saveLessons } from './next-day-learner';
import { saveReactions, storyImpact } from './story-impact';

export function isTradingWriterRoute(path: string, method: string): boolean {
  if (!path.startsWith('/v1/trading/')) return false;
  if (method === 'GET') return false;
  return path === '/v1/trading/bars' || path === '/v1/trading/next-day/run' || path === '/v1/trading/next-day/learn';
}

export async function handleTradingRoute(
  request: Request,
  path: string,
  url: URL,
  db: D1Database,
  readBody: (req: Request) => Promise<unknown>,
): Promise<Response | null> {
  if (!path.startsWith('/v1/trading/')) return null;

  if (path === '/v1/trading/portfolio') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    return Response.json(await getTradingPortfolio(db));
  }

  if (path === '/v1/trading/risk') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    return Response.json(await getTradingRisk(db));
  }

  if (path === '/v1/trading/event-study') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const rawSym = url.searchParams.get('symbol');
    const symbol = rawSym && rawSym.trim() ? cleanTradingSymbol(rawSym) : null;
    const rawDays = Number(url.searchParams.get('days'));
    const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.floor(rawDays) : 120;
    return Response.json(await getNewsEventStudy(db, { symbol, days }));
  }

  if (path === '/v1/trading/predict') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const sym = cleanTradingSymbol(url.searchParams.get('symbol') ?? 'SPY');
    const horizon = cleanHorizon(url.searchParams.get('horizon'), '5d');
    const fetchMissing = url.searchParams.get('fetch') !== '0';
    return Response.json(await predictForSymbol(db, sym, { horizon, readOnly: true, fetchMissing }));
  }

  if (path === '/v1/trading/next-day' || path === '/v1/trading/next-day/scorecard') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    return Response.json(path.endsWith('/scorecard') ? await nextDayScorecard(db) : await nextDayForecast(db, cleanTradingSymbol(url.searchParams.get('symbol') ?? 'SPY'), { reportDate: confirmedReportDate }));
  }

  if (path === '/v1/trading/next-day/learn') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const [lessons, reactions] = [await saveLessons(db, Date.now(), yahooIntraday), await saveReactions(db, Date.now(), yahooIntraday)];
    return Response.json({ lessons, reactions });
  }

  if (path === '/v1/trading/story-impact') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const story = url.searchParams.get('story')?.slice(0, 80), symbol = url.searchParams.get('symbol');
    if (!story && !symbol) return Response.json({ error: { code: 'invalid_request', message: 'Give a story or a symbol' } }, { status: 400 });
    const impact = await storyImpact(db, story ? { story } : { symbol: cleanTradingSymbol(symbol) }, yahooIntraday, (s) => nextDayForecast(db, s, { reportDate: confirmedReportDate }));
    return impact ? Response.json(impact) : Response.json({ error: { code: 'no_story', message: 'No story to judge' } }, { status: 404 });
  }

  if (path === '/v1/trading/next-day/run') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request).catch(() => ({}))) as { symbols?: string[] };
    return Response.json(await runNextDay(db, { symbols: Array.isArray(body?.symbols) ? body.symbols : undefined, reportDate: confirmedReportDate }));
  }

  if (path === '/v1/trading/signals') {
    if (request.method !== 'GET') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const horizon = cleanHorizon(url.searchParams.get('horizon'), '5d');
    const rawSymbols = url.searchParams.get('symbols');
    const symbols = rawSymbols
      ? rawSymbols.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      : undefined;
    const fetchMissing = url.searchParams.get('fetch') !== '0';
    return Response.json(await scanTradingSignals(db, { symbols, horizon, fetchMissing }));
  }

  if (path === '/v1/trading/bars') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as { bars?: IngestDailyBarInput[] };
    if (!body || !Array.isArray(body.bars)) throw new TradingError('Expected { bars: [...] }');
    return Response.json(await ingestDailyBars(db, body.bars), { status: 201 });
  }

  if (path === '/v1/trading/orders') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as Partial<PlaceOrderInput>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TradingError('Expected order JSON body');
    return Response.json(await placePaperOrder(db, {
      symbol: cleanTradingSymbol(body.symbol),
      side: body.side as PlaceOrderInput['side'],
      shares: typeof body.shares === 'number' ? body.shares : undefined,
      notional_usd: typeof body.notional_usd === 'number' ? body.notional_usd : undefined,
      reference_price: typeof body.reference_price === 'number' ? body.reference_price : undefined,
      stop_loss_price: typeof body.stop_loss_price === 'number' ? body.stop_loss_price : null,
      take_profit_price: typeof body.take_profit_price === 'number' ? body.take_profit_price : null,
      target_exit_session: typeof body.target_exit_session === 'string' ? body.target_exit_session : null,
      source: 'manual',
      prediction_id: typeof body.prediction_id === 'string' ? body.prediction_id : null,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      fetchMissing: body.fetchMissing !== false,
    }), { status: 201 });
  }

  const closeMatch = /^\/v1\/trading\/positions\/([^/]+)\/close$/.exec(path);
  if (closeMatch) {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request).catch(() => ({}))) as { reason?: string };
    const sym = decodeURIComponent(closeMatch[1]);
    return Response.json(await closePaperPosition(db, sym, { reason: typeof body?.reason === 'string' ? body.reason : undefined }));
  }

  if (path === '/v1/trading/mark') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request).catch(() => ({}))) as { fetch?: boolean };
    return Response.json(await markPortfolioAndSettle(db, { fetchMissing: body?.fetch !== false }));
  }

  if (path === '/v1/trading/run') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request).catch(() => ({}))) as {
      symbols?: string[];
      horizon?: string;
      auto_trade?: boolean;
      allow_short?: boolean;
      fetch?: boolean;
    };
    return Response.json(await runAutoTradeCycle(db, {
      symbols: Array.isArray(body?.symbols) ? body.symbols : undefined,
      horizon: cleanHorizon(body?.horizon, '5d'),
      autoTrade: body?.auto_trade !== false,
      allowShort: body?.allow_short !== false,
      fetchMissing: body?.fetch !== false,
    }));
  }

  if (path === '/v1/trading/backtest') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as {
      symbol?: string;
      horizon?: string;
      initial_capital_usd?: number;
      slippage_bps?: number;
      max_position_pct?: number;
      allow_short?: boolean;
      fetch?: boolean;
    };
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TradingError('Expected backtest JSON body');
    return Response.json(await runSymbolBacktest(db, {
      symbol: cleanTradingSymbol(body.symbol ?? 'SPY'),
      horizon: cleanHorizon(body.horizon, '5d'),
      initial_capital_usd: typeof body.initial_capital_usd === 'number' ? body.initial_capital_usd : undefined,
      slippage_bps: typeof body.slippage_bps === 'number' ? body.slippage_bps : undefined,
      max_position_pct: typeof body.max_position_pct === 'number' ? body.max_position_pct : undefined,
      allow_short: body.allow_short !== false,
      fetchMissing: body.fetch !== false,
    }));
  }

  if (path === '/v1/trading/portfolio-backtest') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as {
      symbols?: string[];
      horizon?: string;
      initial_capital_usd?: number;
      slippage_bps?: number;
      max_position_pct?: number;
      max_gross_exposure?: number;
      max_concurrent_positions?: number;
      allow_short?: boolean;
    };
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TradingError('Expected portfolio backtest JSON body');
    return Response.json(await runDbPortfolioBacktest(db, {
      symbols: Array.isArray(body.symbols) ? body.symbols : undefined,
      horizon: cleanHorizon(body.horizon, '5d'),
      initial_capital_usd: typeof body.initial_capital_usd === 'number' ? body.initial_capital_usd : undefined,
      slippage_bps: typeof body.slippage_bps === 'number' ? body.slippage_bps : undefined,
      max_position_pct: typeof body.max_position_pct === 'number' ? body.max_position_pct : undefined,
      max_gross_exposure: typeof body.max_gross_exposure === 'number' ? body.max_gross_exposure : undefined,
      max_concurrent_positions: typeof body.max_concurrent_positions === 'number' ? body.max_concurrent_positions : undefined,
      allow_short: body.allow_short !== false,
    }));
  }

  if (path === '/v1/trading/settings') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request)) as {
      auto_trade_enabled?: boolean;
      halted?: boolean;
      max_position_pct?: number;
      max_gross_exposure?: number;
      slippage_bps?: number;
    };
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TradingError('Expected settings JSON body');
    return Response.json({ account: await updateAccountSettings(db, body) });
  }

  if (path === '/v1/trading/reset') {
    if (request.method !== 'POST') return Response.json({ error: { code: 'method_not_allowed', message: 'Method not allowed' } }, { status: 405 });
    const body = (await readBody(request).catch(() => ({}))) as { starting_cash_usd?: number };
    return Response.json(await resetPaperAccount(db, {
      starting_cash_usd: typeof body?.starting_cash_usd === 'number' ? body.starting_cash_usd : undefined,
    }));
  }

  return null;
}
