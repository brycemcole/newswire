import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { day, marketSession } from '../../scripts/monitor/fetch.mjs';

const directory = await mkdtemp(join(tmpdir(), 'newswire-monitor-'));
const statePath = join(directory, 'state.json');
after(() => rm(directory, { recursive: true, force: true }));
process.env.NEWSWIRE_MONITOR_STATE = statePath;
const { load, save, mergeSave } = await import('../../scripts/monitor/state.mjs');

test('market session buckets follow New York hours', () => {
  const at = iso => marketSession(Date.parse(iso));
  assert.equal(at('2026-09-04T14:30:00Z'), 'open');
  assert.equal(at('2026-09-04T11:00:00Z'), 'premarket');
  assert.equal(at('2026-09-04T21:00:00Z'), 'afterhours');
  assert.equal(at('2026-09-04T03:00:00Z'), 'closed');
  assert.equal(at('2026-09-05T14:30:00Z'), 'closed');
  assert.equal(at('2026-09-08T14:30:00Z'), 'open');
});

test('day resolves the exchange-local session date', () => {
  assert.equal(day(Date.parse('2026-09-04T23:30:00Z'), 'America/New_York'), '2026-09-04');
  assert.equal(day(Date.parse('2026-09-04T23:30:00Z'), 'UTC'), '2026-09-04');
  assert.equal(day(Date.parse('2026-09-05T02:30:00Z'), 'America/New_York'), '2026-09-04');
});

test('state round-trips and drops entries older than three weeks', async () => {
  const recent = new Date().toISOString();
  const stale = new Date(Date.now() - 22 * 86400000).toISOString();
  await save({ keep: { at: recent, rule: 'markets' }, drop: { at: stale, rule: 'markets' } });
  const loaded = await load();
  assert.deepEqual(Object.keys(loaded), ['keep']);
  await Promise.all([
    mergeSave({ first: { at: recent, rule: 'markets' } }),
    mergeSave({ second: { at: recent, rule: 'rates' } }),
  ]);
  assert.deepEqual(await load(), {
    keep: { at: recent, rule: 'markets' },
    first: { at: recent, rule: 'markets' },
    second: { at: recent, rule: 'rates' },
  });
});

test('missing state file loads as empty', async () => {
  await rm(statePath, { force: true });
  assert.deepEqual(await load(), {});
});

test('digest summarize counts only fresh published events and skips digests', async () => {
  const { summarize } = await import('../../scripts/monitor/rules/digest.mjs');
  const now = Date.parse('2026-09-07T14:30:00Z');
  const entries = {
    fresh: { at: '2026-09-07T13:00:00Z', rule: 'markets' },
    older: { at: '2026-09-06T20:00:00Z', rule: 'fiscal' },
    stale: { at: '2026-09-05T09:00:00Z', rule: 'markets' },
    yesterdayDigest: { at: '2026-09-06T14:00:00Z', rule: 'digest' },
    future: { at: '2026-09-07T23:00:00Z', rule: 'rates' },
    corrupt: { at: 'not-a-date', rule: 'markets' },
  };
  assert.deepEqual(summarize(entries, now), { total: 2, counts: [['fiscal', 1], ['markets', 1]], latest: 'markets' });
  assert.deepEqual(summarize({}, now), { total: 0, counts: [], latest: null });
});

test('House monitor emits fresh disclosures with the original filing date and document link', async t => {
  const { run } = await import('../../scripts/monitor/rules/congress.mjs');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-22T12:00:00Z') });
  const zip = await readFile(new URL('./fixtures/house-disclosures.zip', import.meta.url));
  let healthy = false;
  t.mock.method(globalThis, 'fetch', async () => healthy ? new Response(zip) : new Response(null, { status: 503 }));
  const interrupted = await run();
  assert.deepEqual(interrupted.events, []);
  assert.match(interrupted.failures.join(' '), /503/);
  healthy = true;
  const { events, failures } = await run();
  assert.deepEqual(failures, []);
  assert.deepEqual(events.map(event => [event.url.split('/').at(-1), event.published_at]), [
    ['iso-us.pdf', '2026-08-21T12:00:00.000Z'],
    ['iso-eu.pdf', '2026-08-21T12:00:00.000Z'],
  ]);
});

test('Form 4 monitor publishes the combined sale and excludes grants and holdings', async t => {
  const { run } = await import('../../scripts/monitor/rules/insiders.mjs');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-22T12:00:00Z') });
  const transaction = (code, shares) => `<nonDerivativeTransaction><transactionCode>${code}</transactionCode>
    <transactionShares><value>${shares}</value></transactionShares>
    <transactionPricePerShare><value>20</value></transactionPricePerShare></nonDerivativeTransaction>`;
  const xml = '<rptOwnerName>Alex Lee</rptOwnerName>' + transaction('S', 60000) + transaction('S', 50000)
    + transaction('A', 300000) + '<nonDerivativeHolding><transactionShares>999999</transactionShares></nonDerivativeHolding>';
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/form4.xml')) return new Response(xml);
    const recent = url.endsWith('CIK0000320193.json') ? {
      form: ['4'], filingDate: ['2026-08-21'], accessionNumber: ['fixture-1'], primaryDocument: ['form4.xml'],
    } : { form: [] };
    return Response.json({ filings: { recent } });
  });
  const { events, failures } = await run();
  assert.deepEqual(failures, []);
  assert.equal(events.length, 1);
  assert.equal(events[0].title, 'Apple insider Alex Lee sells $2,200,000 of stock');
  assert.match(events[0].summary, /110,000 shares/);
  assert.deepEqual(events[0].tickers, ['AAPL']);
  assert.equal(events[0].published_at, '2026-08-21T12:00:00.000Z');
});

test('shipping flags chokepoint transit shifts against the prior 30 days', async () => {
  const { shifts } = await import('../../scripts/monitor/rules/shipping.mjs');
  const records = Array.from({ length: 37 }, (_, i) => ({ date: new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10), portname: 'Strait of Hormuz', n_total: i >= 30 ? 20 : 40, n_tanker: 10 }));
  const [event] = shifts([...records, ...records.map(r => ({ ...r, portname: 'Kerch Strait' }))]);
  assert.equal(event.title, 'Strait of Hormuz transits down 50% from their 30-day average');
  assert.equal(event.priority, 'urgent');
  assert.equal(shifts(records.map(r => ({ ...r, n_total: 40 }))).length, 0);
});

test('global flags overseas index and currency moves once per session bucket', async () => {
  const { indexEvents, currencyEvents } = await import('../../scripts/monitor/rules/global.mjs');
  const now = Date.parse('2026-10-06T07:00:00Z');
  const data = { price: 2400, previousClose: 2465, changePercent: -2.64, peakClose: 2700, troughClose: 2300, session: '2026-10-06', quotedAt: '2026-10-06T06:30:00Z' };
  const [event] = indexEvents({ symbol: '^KS11', name: 'KOSPI', place: 'Seoul', ticker: 'KOSPI' }, data, now);
  assert.equal(event.title, 'KOSPI drops 2.64% in Seoul trading');
  assert.equal(event.priority, 'urgent');
  assert.equal(event.key, 'global:^KS11:2026-10-06:down:2');
  assert.equal(indexEvents({ symbol: '^KS11', name: 'KOSPI', place: 'Seoul', ticker: 'KOSPI' }, { ...data, changePercent: 0.8 }, now).length, 0);
  assert.equal(indexEvents({ symbol: '^KS11', name: 'KOSPI', place: 'Seoul', ticker: 'KOSPI' }, data, now + 2 * 86400000).length, 0);
  const [fx] = currencyEvents({ symbol: 'JPY=X', name: 'Dollar-yen', ticker: 'USDJPY', move: 1, digits: 2 }, { ...data, price: 160.2, previousClose: 158, changePercent: 1.39 }, now);
  assert.equal(fx.title, 'Dollar strengthens 1.39% against the JPY to 160.20');
});
