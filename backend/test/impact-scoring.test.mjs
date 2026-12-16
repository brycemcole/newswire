import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const { calculatePulse } = await import(`data:text/javascript,${encodeURIComponent((await build({ entryPoints: ['src/market-pulse.ts'], bundle: true, format: 'esm', write: false })).outputFiles[0].text)}`);
const asOf = '2026-10-13T14:00:00Z';
const report = impacts => calculatePulse([], asOf, 'SPY', false, { impacts });
const item = { id: 'one', title: 'Fed cuts rates by 25 basis points', source: 'Wire', url: 'https://example.com', published_at: '2026-10-13T12:00:00Z', received_at: '2026-10-13T12:01:00Z', classified_at: '2026-10-13T12:02:00Z', direction: 1, channel: 'rates', size: 'major', confidence: 0.9 };
test('repeated impact titles cannot amplify or rejuvenate the event', () => {
  const copies = Array.from({ length: 30 }, (_, i) => ({ ...item, id: `copy-${i}`, source: `Outlet ${i}`, received_at: '2026-10-13T13:59:00Z' }));
  const base = report([item]);
  assert.equal(base.status, 'available');
  assert.ok(base.score > 50);
  for (const impacts of [[...copies, item], [item, ...copies]]) {
    const repeated = report(impacts);
    assert.equal(repeated.score, base.score);
    assert.equal(repeated.components.news.classified, 31);
    assert.deepEqual(repeated.components.news.channels, base.components.news.channels);
  }
});
test('same-day midnight placeholders decay from receipt without reviving old dated articles', () => {
  const midnight = report([{ ...item, published_at: '2026-10-13T00:00:00Z' }]);
  const fresh = report([{ ...item, published_at: item.received_at }]);
  assert.equal(midnight.score, fresh.score);
  assert.equal(report([{ ...item, published_at: '2026-10-10T00:00:00Z' }]).score, null);
  assert.equal(report([{ ...item, classified_at: '2026-10-13T14:01:00Z' }]).score, null);
});
