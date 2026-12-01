import assert from 'node:assert/strict';
import test from 'node:test';
import { pushAllowed, send } from '../../scripts/monitor/apns.mjs';

test('only news and price pushes are enabled by default', () => {
  assert.equal(pushAllowed('news', {}), true);
  assert.equal(pushAllowed('price', {}), true);
  for (const category of ['ops', 'circuit-breaker', 'unclassified', 'anything-new']) assert.equal(pushAllowed(category, {}), false);
});

test('categories can be enabled explicitly', () => {
  assert.equal(pushAllowed('ops', { NEWSWIRE_PUSH_CATEGORIES: 'news,ops' }), true);
});

test('a disallowed alert is suppressed without touching the connection', async () => {
  const client = { request() { throw new Error('must not send'); } };
  const result = await send(client, 'jwt', { token: 't' }, { aps: { alert: { title: 'Newswire Quant · CIRCUIT BREAKER', body: 'x' } } }, 'alert', 'circuit-breaker');
  assert.deepEqual(result, { status: 200, reason: 'suppressed' });
});
