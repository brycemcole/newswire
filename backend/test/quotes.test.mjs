import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const source = (await build({ entryPoints: ['src/quotes.ts'], bundle: true, format: 'esm', write: false })).outputFiles[0].text;
const { candidates, resolve, shape, withOvernight } = await import(`data:text/javascript,${encodeURIComponent(source)}`);

test('articles link named companies and leave unrelated names unlinked', async t => {
  const listings = [
    ['000660.KS', 'SK Hynix Inc.'], ['ABDL.NS', 'Allied Blenders and Distillers Limited'],
    ['NVDA', 'Nvidia Corporation'], ['BAC', 'Bank of America Corporation'], ['AAPL', 'Apple Inc.'],
    ['UBS', 'UBS Group AG'], ['FDX', 'FedEx Corporation'], ['DJT', 'Trump Media & Technology Group Corp.'],
    ['CHCO', 'City Holding Company'],
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    quotes: listings.map(([symbol, longname]) => ({ symbol, longname, quoteType: 'EQUITY' })),
  }));
  for (const [title, symbols] of [
    ["SK Hynix Shares Fall as Solidigm's Potential US IPO Sours Mood", ['000660.KS']],
    ['Stocks Rise as Nvidia Jumps and Bank of America Gains', ['NVDA', 'BAC']],
    ['Allied Blenders and Distillers Extends Rally Amid Possible Sale', ['ABDL.NS']],
    ['Apple Shares Rise', ['AAPL']], ['UBS Shares Rise', ['UBS']],
    ['Bill Gates Says Trump Is Wrong', []], ['Trump Says Fed Should Cut After Wall Street Slides', []],
    ['City Reports Earnings', []],
  ]) {
    assert.deepEqual((await resolve(title)).map(mention => mention.symbol).sort(), [...symbols].sort(), title);
  }
});

test('abbreviated months are not company names', () => {
  const found = candidates('AI Top 20 for Nov 25: Nvidia, OpenAI and more');
  assert.ok(!found.includes('Nov'));
  assert.ok(!found.includes('Nov 25'));
  assert.ok(candidates('Nov. 25 Dec 3, 2026 Jan 9 Sept 12 roundup').every(phrase => !/^(?:nov|dec|jan|sept)/i.test(phrase)));
  assert.ok(candidates('Novartis rallies').includes('Novartis') && candidates('Marathon Digital rallies').includes('Marathon Digital'));
});

test('quote shape separates the regular session from after hours', () => {
  const period = (start, end) => ({ start, end });
  const chart = {
    meta: { symbol: 'NVDA', shortName: 'NVIDIA Corporation', currency: 'USD', fullExchangeName: 'NasdaqGS', regularMarketPrice: 110, previousClose: 100, regularMarketTime: 2000, hasPrePostMarketData: true,
      currentTradingPeriod: { pre: period(500, 1000), regular: period(1000, 2000), post: period(2000, 3000) } },
    timestamp: [600, 1000, 1500, 1990, 2100, 2500],
    indicators: { quote: [{ close: [99, 101, 105, 110, 111, 112] }] },
  };
  const post = shape(chart, 2600);
  assert.equal(post.state, 'post');
  assert.equal(post.changePercent, 10);
  assert.deepEqual(post.extended, { session: 'post', price: 112, change: 2, changePercent: 1.8182, time: new Date(2500000).toISOString() });
  assert.deepEqual(post.points, [101, 105, 110]);
  assert.deepEqual(post.extendedPoints, [111, 112]);
  const open = shape({ ...chart, meta: { ...chart.meta, regularMarketTime: 1500 } }, 1500);
  assert.equal(open.state, 'regular');
  assert.equal(open.extended, null);
  assert.equal(shape({ meta: { symbol: 'X' } }), null);
});

test('overnight trades attach as their own session without replacing the regular close', () => {
  const at = iso => Date.parse(iso);
  const base = { symbol: 'AAPL', name: 'Apple', currency: 'USD', exchange: 'NasdaqGS', state: 'closed', price: 100, change: 1, changePercent: 1, previousClose: 99,
    time: '2026-10-27T20:00:00.000Z', extended: { session: 'post', price: 101, change: 1, changePercent: 1, time: '2026-10-27T23:55:00.000Z' }, points: [], extendedPoints: [], url: '' };
  const now = at('2026-10-28T06:00:00Z');
  const night = withOvernight(base, { price: 102, time: '2026-10-28T05:58:00.123Z' }, now);
  assert.deepEqual(night.extended, { session: 'overnight', price: 102, change: 2, changePercent: 2, time: '2026-10-28T05:58:00.123Z' });
  assert.equal(night.price, 100);
  assert.equal(night.time, base.time);
  assert.equal(withOvernight(base, null, now), base, 'provider failure keeps the Yahoo quote');
  assert.equal(withOvernight(base, { price: 102, time: '2026-10-27T23:50:00Z' }, now), base, 'older than the after-hours print');
  assert.equal(withOvernight(base, { price: 102, time: '2026-10-28T09:00:00Z' }, at('2026-10-28T09:05:00Z')), base, 'pre-market trade is not overnight');
  assert.equal(withOvernight(base, { price: 102, time: '2026-10-28T00:30:00Z' }, at('2026-10-28T07:59:00Z')).extended.session, 'overnight');
  assert.equal(withOvernight({ ...base, state: 'regular' }, { price: 102, time: '2026-10-28T05:58:00Z' }, now).extended.session, 'post');
  assert.equal(withOvernight(base, { price: 102, time: '2026-10-24T07:59:00Z' }, at('2026-10-25T01:00:00Z')), base, 'Friday early-morning trade is stale by Saturday night');
  assert.equal(withOvernight(base, { price: 102, time: '2026-10-28T07:00:00Z' }, now), base, 'future trade time');
});

test('a failed Yahoo lookup is not cached as "no match"', async () => {
  const { resolve, quote } = await import(`data:text/javascript,${encodeURIComponent(source)}#cache`);
  const store = new Map();
  const realCaches = globalThis.caches;
  const realFetch = globalThis.fetch;
  globalThis.caches = { default: {
    match: async url => store.get(url)?.clone(),
    put: async (url, response) => { store.set(url, response); },
  } };
  let calls = 0;
  let healthy = false;
  globalThis.fetch = async url => {
    calls++;
    if (!healthy) return new Response('rate limited', { status: 429 });
    if (String(url).includes('/v1/finance/search')) return Response.json({ quotes: [{ symbol: 'NVDA', quoteType: 'EQUITY', longname: 'NVIDIA Corporation', shortname: 'NVIDIA Corp' }] });
    return Response.json({ chart: { result: [{ meta: { symbol: 'NVDA', regularMarketPrice: 110, previousClose: 100, regularMarketTime: Math.floor(Date.now() / 1000) } }] } });
  };
  try {
    assert.deepEqual(await resolve('Nvidia Jumps on Demand'), []);
    assert.equal(await quote('NVDA'), null);
    healthy = true;
    const mentions = await resolve('Nvidia Jumps on Demand');
    assert.deepEqual(mentions.map(item => item.symbol), ['NVDA']);
    assert.equal((await quote('NVDA'))?.price, 110);
    const before = calls;
    await resolve('Nvidia Jumps on Demand');
    assert.equal(calls, before, 'successful lookups are still cached');
  } finally {
    globalThis.caches = realCaches;
    globalThis.fetch = realFetch;
  }
});
