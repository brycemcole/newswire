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
};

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
