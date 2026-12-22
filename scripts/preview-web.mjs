import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname } from 'node:path';

const root = fileURLToPath(new URL('../web/', import.meta.url));
const sampleTickers = [['NVDA', 'SPY'], ['AAPL', 'QQQ'], ['MSFT'], ['XOM', 'USO'], ['JPM']];
const stories = Array.from({ length: 55 }, (_, index) => ({
  id: `preview-${index}`,
  external_id: `preview-${index}`,
  title: index === 0 ? '[TEST] Newest report — terminal delivery verified' : `[TEST] Research dispatch ${String(index + 1).padStart(2, '0')}`,
  summary: 'Synthetic UI test fixture. This report is not real news and is never uploaded to production.',
  body: index === 0
    ? '<p>A formatted <strong>synthetic</strong> report with <a href="https://example.com/filing">source link</a> and safe markup.</p><ul><li>First synthetic takeaway</li><li>Second verified bullet</li></ul><blockquote>Quoted synthetic note.</blockquote><script>window.__xss=1</script>'
    : 'A multiline test report.\nVerify readable detail text, a safe source link, category filters, and pagination.',
  source: index === 0 ? 'Reuters' : 'Preview / Fixtures',
  url: `https://example.com/story-${index}`,
  published_at: new Date(Date.now() - index * 60000).toISOString(),
  received_at: new Date().toISOString(),
  category: index % 2 ? 'markets' : 'technology',
  priority: index === 0 ? 'breaking' : 'normal',
  tickers: index % 2 ? sampleTickers[index % sampleTickers.length] : (index === 0 ? ['NVDA', 'SPY'] : []),
  tags: ['test-only'],
  agent: 'preview-agent',
}));

const syntheticQuotes = {
  SPY: { label: 'SPDR S&P 500 ETF', value: '598.42', change: 0.64 },
  QQQ: { label: 'Invesco QQQ Trust', value: '519.18', change: 1.12 },
  IWM: { label: 'iShares Russell 2000', value: '231.05', change: -0.38 },
  '^VIX': { label: 'CBOE Volatility Index', value: '15.42', change: -4.25 },
  '^TNX': { label: '10-Year Treasury Yield', value: '4.38', change: 0.45 },
  NVDA: { label: 'NVIDIA Corporation', value: '138.75', change: 2.84 },
  AAPL: { label: 'Apple Inc.', value: '246.10', change: 0.52 },
  MSFT: { label: 'Microsoft Corporation', value: '442.30', change: -0.21 },
  XOM: { label: 'Exxon Mobil Corp.', value: '116.80', change: 1.35 },
  JPM: { label: 'JPMorgan Chase & Co.', value: '248.60', change: 0.91 },
  TSLA: { label: 'Tesla, Inc.', value: '342.90', change: -1.75 },
  AMD: { label: 'Advanced Micro Devices', value: '154.80', change: 2.15 },
};

const syntheticSignals = (horizon = '5d') => {
  const nowIso = new Date().toISOString();
  const obsIso = new Date(Date.now() - 4 * 60000).toISOString();
  const mult = horizon === '1d' ? 0.45 : horizon === '20d' ? 2.1 : 1;
  const rows = [
    { symbol: 'NVDA', action: 'BUY', probUp: 0.684, exp: 2.42, q10: -3.1, q50: 2.4, q90: 8.1, conf: 0.61, px: 138.75, stop: 131.2, target: 150.8, status: 'ok', rationale: 'Strong 20d risk-adjusted trend, positive beta-adjusted alpha vs SPY, and bullish breaking wire sentiment.' },
    { symbol: 'AMD', action: 'BUY', probUp: 0.631, exp: 1.65, q10: -3.6, q50: 1.6, q90: 6.9, conf: 0.49, px: 154.80, stop: 146.9, target: 166.5, status: 'ok', rationale: 'Accumulation volume flow and positive relative strength in semiconductors.' },
    { symbol: 'TSLA', action: 'SHORT', probUp: 0.362, exp: -1.85, q10: -8.2, q50: -1.8, q90: 3.9, conf: 0.44, px: 342.90, stop: 363.4, target: 314.0, status: 'ok', rationale: 'Negative momentum stretch with elevated volatility ratio and distribution flow.' },
    { symbol: 'SPY', action: 'HOLD', probUp: 0.542, exp: 0.38, q10: -1.6, q50: 0.4, q90: 2.4, conf: 0.16, px: 598.42, stop: 586.0, target: 615.0, status: 'ok', rationale: 'Constructive calm volatility regime, below directional entry threshold.' },
    { symbol: 'MSFT', action: 'HOLD', probUp: 0.518, exp: 0.15, q10: -2.2, q50: 0.2, q90: 2.6, conf: 0.08, px: 442.30, stop: 430.5, target: 458.2, status: 'partial', rationale: 'Balanced signals with no recent ticker-specific catalyst coverage.' },
  ];
  return rows.map((r) => ({
    id: `pred_${r.symbol}_${horizon}_2026-12-29`,
    symbol: r.symbol,
    horizon,
    decisionAt: nowIso,
    targetSession: horizon === '1d' ? '2026-12-23' : horizon === '20d' ? '2027-01-21' : '2026-12-29',
    baselinePrice: r.px,
    baselineDate: '2026-12-22',
    baselineObservedAt: obsIso,
    dataStatus: r.status,
    action: r.action,
    probUp: r.probUp,
    expectedReturnPct: Math.round(r.exp * mult * 100) / 100,
    q10Pct: Math.round(r.q10 * mult * 100) / 100,
    q50Pct: Math.round(r.q50 * mult * 100) / 100,
    q90Pct: Math.round(r.q90 * mult * 100) / 100,
    confidence: r.conf,
    annualizedVolPct: 31.4,
    atrPct: 2.4,
    stopLossPrice: r.stop,
    takeProfitPrice: r.target,
    suggestedPositionPct: r.action === 'HOLD' ? 0 : 0.075,
    coverageRatio: r.status === 'partial' ? 0.78 : 1.0,
    rationale: r.rationale,
    factors: [
      { name: 'trend_momentum', label: 'Trend & Momentum', score: r.action === 'SHORT' ? -0.62 : 0.71, weight: 0.24, contribution: 0.17, detail: '20d +8.4% · SMA20 above' },
      { name: 'mean_reversion', label: 'Mean Reversion', score: r.action === 'SHORT' ? -0.24 : 0.18, weight: 0.18, contribution: 0.03, detail: 'RSI-14 58 · BB z=+0.74' },
      { name: 'volume_flow', label: 'Volume & Flow', score: r.action === 'SHORT' ? -0.51 : 0.64, weight: 0.18, contribution: 0.12, detail: 'Rel vol 1.38x · 5d accumulation +46%' },
      { name: 'relative_strength', label: 'Relative Strength vs SPY', score: r.action === 'SHORT' ? -0.55 : 0.69, weight: 0.20, contribution: 0.14, detail: '10d beta-adj alpha +3.12% (β=1.42)' },
      { name: 'volatility_regime', label: 'Volatility Regime', score: 0.22, weight: 0.10, contribution: 0.02, detail: '5d/60d vol ratio 0.84x · HMM calm' },
      { name: 'news_sentiment', label: 'PIT News Sentiment', score: r.status === 'partial' ? null : (r.action === 'SHORT' ? -0.35 : 0.58), weight: 0.10, contribution: 0.06, detail: r.status === 'partial' ? 'No recent ticker news' : '3 PIT stories · polarity +0.58' },
    ],
  }));
};

// Stateful in-memory synthetic paper desk for Playwright interaction verification
let paperState;
function resetSyntheticPaper(starting = 100000) {
  const now = Date.now();
  paperState = {
    account: {
      id: 'default',
      name: 'Newswire Paper Desk',
      starting_cash_usd: starting,
      cash_usd: starting - 13875,
      max_position_pct: 0.10,
      max_gross_exposure: 1.0,
      daily_loss_limit_pct: 0.03,
      max_drawdown_pct: 0.12,
      slippage_bps: 5,
      auto_trade_enabled: true,
      halted: false,
      halt_reason: null,
    },
    positions: starting === 100000 ? [
      {
        symbol: 'NVDA',
        side: 'long',
        shares: 70,
        avg_entry_price: 134.50,
        last_price: 138.75,
        last_price_at: new Date(now - 3 * 60000).toISOString(),
        price_status: 'ok',
        market_value_usd: 9712.50,
        unrealized_pnl_usd: 297.50,
        unrealized_pnl_pct: 3.16,
        stop_loss_price: 130.0,
        take_profit_price: 149.5,
        target_exit_session: '2026-12-29',
        opened_at: new Date(now - 2 * 86400000).toISOString(),
        rationale: 'Synthetic initial paper long',
      },
    ] : [],
    orders: starting === 100000 ? [
      {
        id: 'ord_seed_1',
        symbol: 'NVDA',
        side: 'buy',
        status: 'filled',
        filled_shares: 70,
        fill_price: 134.50,
        slippage_usd: 4.71,
        realized_pnl_usd: null,
        source: 'auto_signal',
        created_at: new Date(now - 2 * 86400000).toISOString(),
        filled_at: new Date(now - 2 * 86400000).toISOString(),
      },
    ] : [],
    realized_pnl_usd: starting === 100000 ? 412.40 : 0,
    closed_trades: starting === 100000 ? 4 : 0,
    wins: starting === 100000 ? 3 : 0,
    equity_curve: [
      { as_of: new Date(now - 4 * 86400000).toISOString(), equity_usd: starting },
      { as_of: new Date(now - 3 * 86400000).toISOString(), equity_usd: starting + 180 },
      { as_of: new Date(now - 2 * 86400000).toISOString(), equity_usd: starting + 412 },
      { as_of: new Date(now - 1 * 86400000).toISOString(), equity_usd: starting + 590 },
      { as_of: new Date(now).toISOString(), equity_usd: starting + (starting === 100000 ? 709.90 : 0) },
    ],
  };
  if (starting === 100000) paperState.account.cash_usd = 90997.40;
  else paperState.account.cash_usd = starting;
}
resetSyntheticPaper(100000);

function buildPortfolioPayload() {
  const posVal = paperState.positions.reduce((s, p) => s + p.market_value_usd, 0);
  const unreal = paperState.positions.reduce((s, p) => s + p.unrealized_pnl_usd, 0);
  const eq = Math.round((paperState.account.cash_usd + posVal) * 100) / 100;
  const retPct = Math.round(((eq - paperState.account.starting_cash_usd) / paperState.account.starting_cash_usd) * 10000) / 100;
  return {
    as_of: new Date().toISOString(),
    account: paperState.account,
    summary: {
      equity_usd: eq,
      cash_usd: Math.round(paperState.account.cash_usd * 100) / 100,
      positions_value_usd: Math.round(posVal * 100) / 100,
      total_return_pct: retPct,
      unrealized_pnl_usd: Math.round(unreal * 100) / 100,
      realized_pnl_usd: Math.round(paperState.realized_pnl_usd * 100) / 100,
      gross_exposure_pct: eq > 0 ? Math.round((posVal / eq) * 10000) / 100 : 0,
      open_positions: paperState.positions.length,
      closed_trades: paperState.closed_trades,
      win_rate_pct: paperState.closed_trades > 0 ? Math.round((paperState.wins / paperState.closed_trades) * 1000) / 10 : null,
      profit_factor: paperState.closed_trades > 0 ? 2.15 : null,
    },
    positions: paperState.positions,
    recent_orders: paperState.orders,
    equity_curve: paperState.equity_curve,
    scorecard: {
      '1d': { total: 14, settled: 12, directional_settled: 9, hit_rate_pct: 66.7, avg_brier: 0.2114 },
      '5d': { total: 18, settled: 11, directional_settled: 8, hit_rate_pct: 62.5, avg_brier: 0.2048 },
      '20d': { total: 6, settled: 2, directional_settled: 2, hit_rate_pct: 50.0, avg_brier: 0.2310 },
    },
  };
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const c of request) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

const authOk = (request) => request.headers.authorization === 'Bearer preview-only';

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1:8800');
  if (url.pathname.startsWith('/v1/')) {
    response.setHeader('Content-Type', 'application/json');
    if (!authOk(request)) {
      response.writeHead(401);
      response.end(JSON.stringify({ error: { message: 'Use preview-only for this local fixture server.' } }));
      return;
    }
    if (url.pathname === '/v1/stories') {
      const cat = url.searchParams.get('category');
      const prio = url.searchParams.get('priority');
      const ticker = url.searchParams.get('ticker');
      const q = url.searchParams.get('q');
      const filtered = stories.filter((s) =>
        (!cat || s.category === cat)
        && (!prio || s.priority === prio)
        && (!ticker || s.tickers.includes(ticker.toUpperCase()))
        && (!q || `${s.title} ${s.source} ${s.tickers.join(' ')}`.toLowerCase().includes(q.toLowerCase())),
      );
      const start = Number(url.searchParams.get('cursor') || 0);
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const page = filtered.slice(start, start + limit);
      response.end(JSON.stringify({ stories: page, next_cursor: start + limit < filtered.length ? String(start + limit) : null }));
      return;
    }
    if (url.pathname === '/v1/market-session') {
      const now = Date.now();
      response.end(JSON.stringify({
        as_of: new Date(now).toISOString(),
        phase: 'open',
        next_open: new Date(now + 18 * 3600000).toISOString(),
        close: new Date(now + 135 * 60000).toISOString(),
        sessions: [],
      }));
      return;
    }
    if (url.pathname === '/v1/data/quote') {
      const syms = (url.searchParams.get('symbols') || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
      const nowIso = new Date().toISOString();
      const rows = syms.map((sym) => {
        const q = syntheticQuotes[sym];
        if (!q) return { label: sym, symbol: sym, value: 'unavailable' };
        return { label: q.label, symbol: sym, value: q.value, change: q.change, date: nowIso, detail: `Synthetic fixture · current · observed ${nowIso}` };
      });
      response.end(JSON.stringify({ title: 'Quotes', source: 'Preview / Fixtures', url: 'https://example.com', as_of: nowIso, sections: [{ title: 'Quotes', rows }], text: '' }));
      return;
    }
    if (url.pathname === '/v1/data/stock/history') {
      const sym = (url.searchParams.get('symbol') || 'SPY').toUpperCase();
      const period = url.searchParams.get('period') || '1mo';
      const base = Number((syntheticQuotes[sym]?.value || '100').replace(/,/g, '')) || 100;
      const count = period === '1y' ? 30 : period === 'ytd' ? 24 : 20;
      const points = Array.from({ length: count }, (_, i) => {
        const d = new Date(Date.now() - (count - 1 - i) * 86400000).toISOString().slice(0, 10);
        const drift = (i / (count - 1) - 0.5) * 0.06;
        const wave = Math.sin(i * 0.7) * 0.015;
        return { x: d, value: Math.round(base * (1 + drift + wave) * 100) / 100 };
      });
      response.end(JSON.stringify({
        title: `${syntheticQuotes[sym]?.label || sym} (${sym})`,
        source: 'Preview / Fixtures',
        url: 'https://example.com',
        as_of: new Date().toISOString(),
        sections: [],
        chart: { label: `${sym} close`, unit: 'USD', points },
        text: '',
      }));
      return;
    }
    if (url.pathname === '/v1/extract') {
      const target = url.searchParams.get('url') || '';
      response.end(JSON.stringify({
        url: target,
        title: 'Extracted synthetic full report',
        author: 'Preview Desk',
        published: new Date().toISOString(),
        site: 'Preview Wire',
        description: 'Synthetic extracted article.',
        image: null,
        word_count: 42,
        paragraphs: [
          'First extracted paragraph from the synthetic reader fixture, verifying clean full-text expansion inside Newswire.',
          'Second extracted paragraph confirming typography, spacing, and metadata attribution.',
        ],
        text: 'First extracted paragraph.\n\nSecond extracted paragraph.',
      }));
      return;
    }
    if (url.pathname === '/v1/market-pulse') {
      const sym = (url.searchParams.get('symbol') || 'SPY').toUpperCase();
      const nowIso = new Date().toISOString();
      response.end(JSON.stringify({
        symbol: sym,
        as_of: nowIso,
        score: sym === 'XLE' ? 68 : 62,
        status: 'available',
        outlook: 'tailwinds',
        confidence: 'medium',
        summary: `Constructive ${sym} backdrop led by easing Treasury yields and strong AI semiconductor demand.`,
        coverage: { headline_stories: 84, matched_stories: 19, latest_headline_at: new Date(Date.now() - 8 * 60000).toISOString() },
        factors: [
          { factor: 'growth', points: 7.4, conflicting: false, evidence: [{ title: 'Cloud hyperscalers lift 2027 capex outlook', source: 'Reuters', reason: 'Strong demand signal' }] },
          { factor: 'rates', points: 4.8, conflicting: false, evidence: [{ title: 'Core inflation prints inline with consensus', source: 'WSJ', reason: 'Yield pressure easing' }] },
          { factor: 'energy', points: -2.1, conflicting: true, evidence: [{ title: 'Crude ticks higher on shipping reroutes', source: 'Bloomberg', reason: 'Input cost friction' }] },
          { factor: 'credit', points: 1.9, conflicting: false, evidence: [] },
        ],
      }));
      return;
    }
    if (url.pathname === '/v1/proactive/rotation') {
      const obs = new Date(Date.now() - 12 * 60000).toISOString();
      response.end(JSON.stringify({
        unreacted_count: 2,
        signals: [
          { macro_theme: 'AI Power & Grid Buildout', sector_etf: 'XLU', etf_change_pct: 0.14, price_unreacted: true, headline_count: 7, rationale: 'Utilities signing multi-GW datacenter power contracts while XLU remains flat.', etf_observed_at: obs },
          { macro_theme: 'Energy Supply Bottlenecks', sector_etf: 'XLE', etf_change_pct: 0.28, price_unreacted: true, headline_count: 5, rationale: 'Shipping reroutes and tight distillate inventories building faster than ETF price move.', etf_observed_at: obs },
          { macro_theme: 'Semiconductor Capex Acceleration', sector_etf: 'SMH', etf_change_pct: 2.35, price_unreacted: false, headline_count: 9, rationale: 'Broad chip rally already reflecting foundry guidance raise.', etf_observed_at: obs },
        ],
      }));
      return;
    }
    if (url.pathname === '/v1/quant/forecast') {
      const sym = (url.searchParams.get('symbol') || 'SPY').toUpperCase();
      const nowIso = new Date().toISOString();
      const barObs = new Date(Date.now() - 5 * 60000).toISOString();
      response.end(JSON.stringify({
        symbol: sym,
        as_of: nowIso,
        spot: Number((syntheticQuotes[sym]?.value || '598.42').replace(/,/g, '')) || 598.42,
        bar_freshness: 'ok',
        bar_observed_at: barObs,
        vix: { level: 15.42, observed_at: barObs, freshness: 'ok' },
        cross_asset: {
          vix: { level: 15.42, chg_1d_log: -0.041, chg_5d_log: -0.068, observed_at: barObs, freshness: 'ok' },
          vix3m: { level: 18.65, term_slope: -0.1732, observed_at: barObs, freshness: 'ok' },
          tnx: { level: 4.38, chg_5d: -0.07, observed_at: barObs, freshness: 'ok' },
          hyg: { level: 79.42, ret_5d_log: 0.0085, observed_at: barObs, freshness: 'ok' },
        },
        hmm: { probs: [0.74, 0.21, 0.05], regime: 'calm' },
        har_rv_j: { status: 'ok', sessions_used: 62, annualized_vol_1d_pct: 12.8, jump_ratio: 0.08 },
        surface: { status: 'ok', atm_iv_1d: 0.135, straddle_expected_move_pct: 0.68 },
        horizons: {
          '1d': { target_session: '2026-12-23', status: 'ok', quantiles: [-0.011, -0.008, -0.005, -0.002, 0.0018, 0.004, 0.007, 0.010, 0.013] },
          '1w': { target_session: '2026-12-29', status: 'ok', quantiles: [-0.025, -0.018, -0.010, -0.004, 0.0045, 0.011, 0.017, 0.024, 0.031] },
          '1m': { target_session: '2027-01-22', status: 'ok', quantiles: [-0.055, -0.041, -0.022, -0.008, 0.014, 0.028, 0.042, 0.058, 0.072] },
        },
        options_1dte: { entry_window_active: false, selected: { structure: 'SKIP', veto_reasons: ['Outside 1DTE entry window (14:45–15:45 ET)'] } },
      }));
      return;
    }
    if (url.pathname === '/v1/quant/status') {
      const sym = (url.searchParams.get('symbol') || 'SPY').toUpperCase();
      response.end(JSON.stringify({
        symbol: sym,
        as_of: new Date().toISOString(),
        self_correction: { '1d': { conformal_coverage: { method: 'AgACI', updates: 28, empirical_hit_rate: 0.893 }, adwin_drifts: 0 } },
      }));
      return;
    }
    if (url.pathname === '/v1/trading/signals') {
      const h = url.searchParams.get('horizon') || '5d';
      const signals = syntheticSignals(h);
      response.end(JSON.stringify({ as_of: new Date().toISOString(), horizon: h, scanned: signals.length, signals }));
      return;
    }
    if (url.pathname === '/v1/trading/predict') {
      const sym = (url.searchParams.get('symbol') || 'NVDA').toUpperCase();
      const h = url.searchParams.get('horizon') || '5d';
      const list = syntheticSignals(h);
      const found = list.find((s) => s.symbol === sym) || { ...list[0], symbol: sym, id: `pred_${sym}_${h}_2026-12-29` };
      response.end(JSON.stringify(found));
      return;
    }
    if (url.pathname === '/v1/trading/backtest' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const sym = String(body.symbol || 'NVDA').toUpperCase();
      const h = body.horizon || '5d';
      const curve = Array.from({ length: 45 }, (_, i) => {
        const date = new Date(Date.now() - (44 - i) * 86400000).toISOString().slice(0, 10);
        const eq = Math.round((100000 + i * 310 + Math.sin(i * 0.45) * 1450) * 100) / 100;
        const bh = Math.round((100000 + i * 210 + Math.cos(i * 0.38) * 1900) * 100) / 100;
        return { date, equity: eq, benchmarkEquity: bh, drawdownPct: Math.min(0, Math.round(Math.sin(i * 0.5) * 2.4 * 100) / 100) };
      });
      response.end(JSON.stringify({
        symbol: sym,
        horizon: h,
        startDate: curve[0].date,
        endDate: curve[curve.length - 1].date,
        sessionsEvaluated: curve.length,
        initialCapitalUsd: 100000,
        finalEquityUsd: curve[curve.length - 1].equity,
        totalReturnPct: 13.84,
        buyAndHoldReturnPct: 9.21,
        excessReturnPct: 4.63,
        cagrPct: 24.6,
        sharpeRatio: 1.82,
        sortinoRatio: 2.41,
        maxDrawdownPct: -4.18,
        totalTrades: 11,
        winRatePct: 63.6,
        profitFactor: 1.94,
        avgTradeReturnPct: 1.48,
        predictionStats: { evaluated: 40, directionalCalls: 19, directionalHitRatePct: 63.2, brierScore: 0.2085, alwaysUpBrierScore: 0.2442 },
        equityCurve: curve,
        trades: [
          { entryDate: curve[12].date, exitDate: curve[17].date, side: 'long', shares: 68.5, entryPrice: 129.4, exitPrice: 136.2, exitReason: 'take_profit', pnlUsd: 465.8, returnPct: 5.25, probUpAtEntry: 0.66 },
          { entryDate: curve[28].date, exitDate: curve[33].date, side: 'long', shares: 65.0, entryPrice: 134.8, exitPrice: 138.9, exitReason: 'horizon_exit', pnlUsd: 266.5, returnPct: 3.04, probUpAtEntry: 0.62 },
        ],
      }));
      return;
    }
    if (url.pathname === '/v1/trading/portfolio-backtest' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const syms = Array.isArray(body.symbols) && body.symbols.length ? body.symbols.map((s) => String(s).toUpperCase()) : ['NVDA', 'AAPL', 'MSFT', 'AMD', 'TSLA'];
      const h = body.horizon || '5d';
      const curve = Array.from({ length: 45 }, (_, i) => {
        const date = new Date(Date.now() - (44 - i) * 86400000).toISOString().slice(0, 10);
        const eq = Math.round((100000 + i * 365 + Math.sin(i * 0.42) * 1180) * 100) / 100;
        const bh = Math.round((100000 + i * 240 + Math.cos(i * 0.35) * 1550) * 100) / 100;
        return { date, equity: eq, benchmarkEquity: bh, drawdownPct: Math.min(0, Math.round(Math.sin(i * 0.48) * 1.9 * 100) / 100), openPositions: 2 + (i % 3) };
      });
      response.end(JSON.stringify({
        symbols: syms,
        excludedSymbols: [],
        horizon: h,
        startDate: curve[0].date,
        endDate: curve[curve.length - 1].date,
        sessionsEvaluated: curve.length,
        initialCapitalUsd: 100000,
        finalEquityUsd: curve[curve.length - 1].equity,
        totalReturnPct: 16.42,
        equalWeightBenchmarkPct: 10.58,
        excessReturnPct: 5.84,
        cagrPct: 28.4,
        sharpeRatio: 2.08,
        sortinoRatio: 2.76,
        maxDrawdownPct: -3.24,
        avgGrossExposurePct: 54.6,
        totalTrades: 26,
        winRatePct: 65.4,
        profitFactor: 2.18,
        avgTradeReturnPct: 1.62,
        symbolAttribution: syms.map((s, idx) => ({
          symbol: s,
          trades: 4 + (idx % 4),
          winRatePct: 58 + idx * 4,
          totalPnlUsd: Math.round((4800 - idx * 920) * 100) / 100,
          avgReturnPct: Math.round((2.4 - idx * 0.45) * 100) / 100,
          buyAndHoldPct: Math.round((14.2 - idx * 2.1) * 100) / 100,
        })),
        equityCurve: curve,
        trades: [
          { symbol: syms[0], entryDate: curve[10].date, exitDate: curve[15].date, side: 'long', shares: 92, entryPrice: 131.2, exitPrice: 138.6, exitReason: 'take_profit', pnlUsd: 680.8, returnPct: 5.64, probUpAtEntry: 0.68 },
          { symbol: syms[1] || syms[0], entryDate: curve[24].date, exitDate: curve[29].date, side: 'short', shares: 38, entryPrice: 349.0, exitPrice: 336.5, exitReason: 'horizon_exit', pnlUsd: 475.0, returnPct: 3.58, probUpAtEntry: 0.35 },
        ],
      }));
      return;
    }
    if (url.pathname === '/v1/trading/portfolio') {
      response.end(JSON.stringify(buildPortfolioPayload()));
      return;
    }
    if (url.pathname === '/v1/trading/risk') {
      const p = buildPortfolioPayload();
      const nowIso = new Date().toISOString();
      if (!p.positions.length) {
        response.end(JSON.stringify({
          as_of: nowIso,
          status: 'empty',
          stale: false,
          reason: 'No open paper positions to evaluate risk.',
          equity_usd: p.summary.equity_usd,
          covered_gross_usd: 0,
          excluded_symbols: [],
          aligned_sessions: 0,
          oldest_bar_observed_at: null,
          newest_bar_observed_at: null,
          metrics: { annualized_vol_pct: null, portfolio_beta_spy: null, net_exposure_pct: 0, gross_exposure_pct: 0, var_95_1d_usd: null, var_95_1d_pct: null, cvar_95_1d_usd: null, var_99_1d_usd: null, var_95_5d_usd: null, parametric_var_95_1d_usd: null, diversification_ratio: null },
          positions: [],
          correlations: [],
          stress_scenarios: [],
          warnings: [],
        }));
        return;
      }
      const gross = p.positions.reduce((s, x) => s + Math.abs(x.market_value_usd), 0);
      const eq = p.summary.equity_usd;
      const var95 = Math.round(gross * 0.031 * 100) / 100;
      const cvar95 = Math.round(var95 * 1.34 * 100) / 100;
      const var99 = Math.round(var95 * 1.52 * 100) / 100;
      const hasMulti = p.positions.length >= 2;
      response.end(JSON.stringify({
        as_of: nowIso,
        status: 'ok',
        stale: false,
        reason: null,
        equity_usd: eq,
        covered_gross_usd: Math.round(gross * 100) / 100,
        excluded_symbols: [],
        aligned_sessions: 64,
        oldest_bar_observed_at: new Date(Date.now() - 92 * 86400000).toISOString(),
        newest_bar_observed_at: new Date(Date.now() - 4 * 3600000).toISOString(),
        metrics: {
          annualized_vol_pct: Math.round((gross / eq) * 41.2 * 10) / 10,
          portfolio_beta_spy: Math.round((gross / eq) * 1.48 * 100) / 100,
          net_exposure_pct: Math.round((gross / eq) * 1000) / 10,
          gross_exposure_pct: Math.round((gross / eq) * 1000) / 10,
          var_95_1d_usd: var95,
          var_95_1d_pct: Math.round((var95 / eq) * 10000) / 100,
          cvar_95_1d_usd: cvar95,
          var_99_1d_usd: var99,
          var_95_5d_usd: Math.round(var95 * Math.sqrt(5) * 100) / 100,
          parametric_var_95_1d_usd: Math.round(var95 * 0.96 * 100) / 100,
          diversification_ratio: hasMulti ? 1.12 : 1.0,
        },
        positions: p.positions.map((pos) => ({
          symbol: pos.symbol,
          side: pos.side,
          signedWeightPct: Math.round((pos.market_value_usd / eq) * 1000) / 10,
          marketValueUsd: pos.market_value_usd,
          annualizedVolPct: pos.symbol === 'NVDA' ? 42.5 : 38.4,
          betaToSpy: pos.symbol === 'NVDA' ? 1.54 : 1.38,
          componentVar95Usd: Math.round(pos.market_value_usd * 0.03 * 100) / 100,
          riskSharePct: Math.round((pos.market_value_usd / gross) * 1000) / 10,
          sessionsAvailable: 64,
          included: true,
        })),
        correlations: hasMulti
          ? [{ a: p.positions[0].symbol, b: p.positions[1].symbol, correlation: 0.81, overlappingSessions: 64, warning: true }]
          : [],
        stress_scenarios: [
          { id: 'equity_selloff_5', label: 'Broad S&P −5% shock', spyShockPct: -5, volMultiplier: 1.5, estimatedPnlUsd: -Math.round(gross * 0.074 * 100) / 100, estimatedPortfolioPct: -Math.round((gross * 0.074 / eq) * 10000) / 100 },
          { id: 'crash_10', label: 'Severe −10% market drawdown', spyShockPct: -10, volMultiplier: 2.2, estimatedPnlUsd: -Math.round(gross * 0.148 * 100) / 100, estimatedPortfolioPct: -Math.round((gross * 0.148 / eq) * 10000) / 100 },
          { id: 'vol_spike', label: 'Rates +50bp / Growth −4%', spyShockPct: -4, volMultiplier: 1.8, estimatedPnlUsd: -Math.round(gross * 0.059 * 100) / 100, estimatedPortfolioPct: -Math.round((gross * 0.059 / eq) * 10000) / 100 },
          { id: 'rally_4', label: 'Broad +4% melt-up', spyShockPct: 4, volMultiplier: 1.2, estimatedPnlUsd: Math.round(gross * 0.059 * 100) / 100, estimatedPortfolioPct: Math.round((gross * 0.059 / eq) * 10000) / 100 },
        ],
        warnings: hasMulti
          ? [`High correlation (${p.positions[0].symbol}/${p.positions[1].symbol} r=0.81) reduces diversification.`]
          : [],
      }));
      return;
    }
    if (url.pathname === '/v1/trading/event-study') {
      const sym = (url.searchParams.get('symbol') || '').trim().toUpperCase() || null;
      const nowIso = new Date().toISOString();
      response.end(JSON.stringify({
        as_of: nowIso,
        symbol: sym,
        status: 'ok',
        reason: null,
        stories_examined: 84,
        matched_events: sym ? 12 : 34,
        benchmark_available: true,
        by_sentiment: [
          { key: 'positive', events: sym ? 6 : 15, h1d: { matched: 15, meanAbnormalPct: 1.42, medianAbnormalPct: 1.15, meanRawPct: 1.58, positiveRatePct: 73.3 }, h5d: { matched: 14, meanAbnormalPct: 2.86, medianAbnormalPct: 2.40, meanRawPct: 3.12, positiveRatePct: 71.4 }, h20d: { matched: 10, meanAbnormalPct: 4.15, medianAbnormalPct: 3.80, meanRawPct: 5.10, positiveRatePct: 70.0 } },
          { key: 'neutral', events: sym ? 3 : 11, h1d: { matched: 11, meanAbnormalPct: 0.11, medianAbnormalPct: 0.05, meanRawPct: 0.24, positiveRatePct: 54.5 }, h5d: { matched: 10, meanAbnormalPct: 0.28, medianAbnormalPct: 0.20, meanRawPct: 0.62, positiveRatePct: 50.0 }, h20d: { matched: 8, meanAbnormalPct: 0.45, medianAbnormalPct: 0.35, meanRawPct: 1.20, positiveRatePct: 50.0 } },
          { key: 'negative', events: sym ? 3 : 8, h1d: { matched: 8, meanAbnormalPct: -1.85, medianAbnormalPct: -1.60, meanRawPct: -1.72, positiveRatePct: 25.0 }, h5d: { matched: 8, meanAbnormalPct: -3.12, medianAbnormalPct: -2.90, meanRawPct: -2.75, positiveRatePct: 25.0 }, h20d: { matched: 6, meanAbnormalPct: -2.40, medianAbnormalPct: -2.10, meanRawPct: -1.55, positiveRatePct: 33.3 } },
        ],
        by_priority: [
          { key: 'breaking', events: sym ? 4 : 9, h1d: { matched: 9, meanAbnormalPct: 1.68, medianAbnormalPct: 1.40, meanRawPct: 1.82, positiveRatePct: 66.7 }, h5d: { matched: 8, meanAbnormalPct: 2.54, medianAbnormalPct: 2.10, meanRawPct: 2.95, positiveRatePct: 62.5 }, h20d: { matched: 6, meanAbnormalPct: 3.20, medianAbnormalPct: 2.85, meanRawPct: 4.10, positiveRatePct: 66.7 } },
          { key: 'urgent', events: sym ? 4 : 13, h1d: { matched: 13, meanAbnormalPct: 0.42, medianAbnormalPct: 0.31, meanRawPct: 0.56, positiveRatePct: 53.8 }, h5d: { matched: 12, meanAbnormalPct: 0.94, medianAbnormalPct: 0.80, meanRawPct: 1.25, positiveRatePct: 58.3 }, h20d: { matched: 9, meanAbnormalPct: 1.65, medianAbnormalPct: 1.40, meanRawPct: 2.30, positiveRatePct: 55.6 } },
          { key: 'normal', events: sym ? 4 : 12, h1d: { matched: 12, meanAbnormalPct: -0.18, medianAbnormalPct: -0.10, meanRawPct: -0.05, positiveRatePct: 41.7 }, h5d: { matched: 12, meanAbnormalPct: -0.25, medianAbnormalPct: -0.15, meanRawPct: 0.12, positiveRatePct: 41.7 }, h20d: { matched: 9, meanAbnormalPct: 0.15, medianAbnormalPct: 0.10, meanRawPct: 0.90, positiveRatePct: 44.4 } },
        ],
        by_source: [
          { key: 'Reuters', events: 16, h1d: { matched: 16, meanAbnormalPct: 0.95, medianAbnormalPct: 0.80, meanRawPct: 1.12, positiveRatePct: 62.5 }, h5d: { matched: 15, meanAbnormalPct: 1.72, medianAbnormalPct: 1.50, meanRawPct: 2.05, positiveRatePct: 66.7 }, h20d: { matched: 11, meanAbnormalPct: 2.40, medianAbnormalPct: 2.15, meanRawPct: 3.10, positiveRatePct: 63.6 } },
          { key: 'Bloomberg', events: 11, h1d: { matched: 11, meanAbnormalPct: 0.62, medianAbnormalPct: 0.50, meanRawPct: 0.78, positiveRatePct: 54.5 }, h5d: { matched: 10, meanAbnormalPct: 1.15, medianAbnormalPct: 0.95, meanRawPct: 1.48, positiveRatePct: 60.0 }, h20d: { matched: 7, meanAbnormalPct: 1.85, medianAbnormalPct: 1.60, meanRawPct: 2.55, positiveRatePct: 57.1 } },
        ],
        recent_events: [
          { storyId: 'ev-101', symbol: sym || 'NVDA', title: 'Hyperscaler rack-scale orders accelerate ahead of Q4 guidance', source: 'Reuters', priority: 'breaking', sentiment: 'positive', eventAt: new Date(Date.now() - 4 * 86400000).toISOString(), baselineDate: '2026-12-17', abnormal1dPct: 2.45, abnormal5dPct: 4.18, abnormal20dPct: null },
          { storyId: 'ev-102', symbol: sym || 'TSLA', title: 'Regulatory probe expands review of driver-assist telemetry', source: 'Bloomberg', priority: 'urgent', sentiment: 'negative', eventAt: new Date(Date.now() - 6 * 86400000).toISOString(), baselineDate: '2026-12-15', abnormal1dPct: -2.14, abnormal5dPct: -3.65, abnormal20dPct: null },
        ],
      }));
      return;
    }
    if (url.pathname === '/v1/trading/orders' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const sym = String(body.symbol || 'NVDA').toUpperCase();
      const side = body.side || 'buy';
      const refPx = Number((syntheticQuotes[sym]?.value || '120').replace(/,/g, '')) || 120;
      const fillPx = Math.round(refPx * (side === 'buy' || side === 'cover' ? 1.0005 : 0.9995) * 100) / 100;
      const shares = body.shares ? Number(body.shares) : Math.round((Number(body.notional_usd || 5000) / fillPx) * 100) / 100;
      const cost = fillPx * shares;
      if (side === 'buy' || side === 'short') {
        paperState.account.cash_usd = Math.round((paperState.account.cash_usd - cost) * 100) / 100;
        const existing = paperState.positions.find((p) => p.symbol === sym);
        if (existing) {
          existing.shares = Math.round((existing.shares + shares) * 100) / 100;
          existing.market_value_usd = Math.round(existing.shares * refPx * 100) / 100;
        } else {
          paperState.positions.push({
            symbol: sym,
            side: side === 'buy' ? 'long' : 'short',
            shares,
            avg_entry_price: fillPx,
            last_price: refPx,
            last_price_at: new Date().toISOString(),
            price_status: 'ok',
            market_value_usd: Math.round(shares * refPx * 100) / 100,
            unrealized_pnl_usd: 0,
            unrealized_pnl_pct: 0,
            stop_loss_price: body.stop_loss_price ?? null,
            take_profit_price: body.take_profit_price ?? null,
          });
        }
      }
      const ord = {
        id: `ord_${Date.now()}`,
        symbol: sym,
        side,
        status: 'filled',
        filled_shares: shares,
        fill_price: fillPx,
        slippage_usd: Math.round(Math.abs(fillPx - refPx) * shares * 100) / 100,
        realized_pnl_usd: null,
        source: 'manual',
        created_at: new Date().toISOString(),
        filled_at: new Date().toISOString(),
      };
      paperState.orders.unshift(ord);
      response.writeHead(201);
      response.end(JSON.stringify({ order: ord }));
      return;
    }
    const closeMatch = /^\/v1\/trading\/positions\/([^/]+)\/close$/.exec(url.pathname);
    if (closeMatch && request.method === 'POST') {
      const sym = decodeURIComponent(closeMatch[1]).toUpperCase();
      const idx = paperState.positions.findIndex((p) => p.symbol === sym);
      if (idx < 0) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: { message: `No open position in ${sym}` } }));
        return;
      }
      const pos = paperState.positions.splice(idx, 1)[0];
      paperState.account.cash_usd = Math.round((paperState.account.cash_usd + pos.market_value_usd) * 100) / 100;
      paperState.realized_pnl_usd = Math.round((paperState.realized_pnl_usd + pos.unrealized_pnl_usd) * 100) / 100;
      paperState.closed_trades += 1;
      if (pos.unrealized_pnl_usd > 0) paperState.wins += 1;
      const ord = {
        id: `ord_close_${Date.now()}`,
        symbol: sym,
        side: pos.side === 'long' ? 'sell' : 'cover',
        status: 'filled',
        filled_shares: pos.shares,
        fill_price: pos.last_price,
        slippage_usd: 3.1,
        realized_pnl_usd: pos.unrealized_pnl_usd,
        source: 'manual',
        created_at: new Date().toISOString(),
        filled_at: new Date().toISOString(),
      };
      paperState.orders.unshift(ord);
      response.end(JSON.stringify({ order: ord }));
      return;
    }
    if (url.pathname === '/v1/trading/run' && request.method === 'POST') {
      response.end(JSON.stringify({ scanned: 5, executed_orders: [], mark_and_settle: { settled_predictions: [], triggered_exits: [] } }));
      return;
    }
    if (url.pathname === '/v1/trading/mark' && request.method === 'POST') {
      response.end(JSON.stringify({ triggered_exits: [], settled_predictions: [] }));
      return;
    }
    if (url.pathname === '/v1/trading/settings' && request.method === 'POST') {
      const body = await readJsonBody(request);
      if (body.auto_trade_enabled !== undefined) paperState.account.auto_trade_enabled = Boolean(body.auto_trade_enabled);
      if (body.halted !== undefined) paperState.account.halted = Boolean(body.halted);
      if (typeof body.max_position_pct === 'number' && Number.isFinite(body.max_position_pct)) {
        paperState.account.max_position_pct = Math.max(0.01, Math.min(0.50, body.max_position_pct));
      }
      if (typeof body.max_gross_exposure === 'number' && Number.isFinite(body.max_gross_exposure)) {
        paperState.account.max_gross_exposure = Math.max(0.10, Math.min(1.50, body.max_gross_exposure));
      }
      if (typeof body.slippage_bps === 'number' && Number.isFinite(body.slippage_bps)) {
        paperState.account.slippage_bps = Math.max(0, Math.min(100, body.slippage_bps));
      }
      response.end(JSON.stringify({ account: paperState.account }));
      return;
    }
    if (url.pathname === '/v1/trading/reset' && request.method === 'POST') {
      const body = await readJsonBody(request);
      resetSyntheticPaper(Number(body.starting_cash_usd) || 100000);
      response.end(JSON.stringify({ ok: true, account: paperState.account }));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: { message: 'Not found' } }));
    return;
  }
  const path = resolve(root, `.${url.pathname === '/' ? '/index.html' : url.pathname}`);
  if (!path.startsWith(root)) { response.writeHead(403); response.end(); return; }
  try {
    response.setHeader('Content-Type', { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' }[extname(path)] || 'text/plain');
    response.end(await readFile(path));
  } catch { response.writeHead(404); response.end(); }
});

server.listen(Number(process.env.PREVIEW_PORT ?? 8800), '127.0.0.1', () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (process.send) process.send({ origin });
  else console.log(`Synthetic UI preview: ${origin} · token preview-only`);
});
