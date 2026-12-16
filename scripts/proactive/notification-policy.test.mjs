import { test } from 'node:test';
import assert from 'node:assert/strict';
import { depositReviewNotification as decide } from './notification-policy.mjs';

const nextDate = '2026-12-15';
const nowMs = Date.parse('2026-12-14T16:00:00Z');
const draft = {
  id: 'd1', deposit_date: nextDate, symbol: 'TEST', thesis_case: 'Review confirmed catalyst.',
  story_ids: ['s1'],
};
const story = {
  id: 's1', title: 'Synthetic catalyst', source: 'Synthetic source',
  published_at: '2026-12-14T15:00:00Z', url: 'https://example.com/report',
};
function candidate(options = {}) { return decide({ draft, stories: [story], nextDate, nowMs, ...options }); }

test('one evidence-backed upcoming draft gives a review alert without a trade instruction', () => {
  const output = candidate();
  assert.equal(output.id, 'd1');
  assert.equal(output.url, story.url);
  assert.match(output.alert.title, /^Review/);
  assert.match(output.alert.subtitle, /no order placed/);
  assert.match(output.alert.body, /Synthetic catalyst/);
});
test('scores alone, generic fallback drafts, and unrelated stories never page', () => {
  assert.equal(candidate({ draft: { score: 100, reason: 'Core holding' } }), null);
  assert.equal(candidate({ draft: { ...draft, story_ids: [] } }), null);
  assert.equal(candidate({ stories: [{ ...story, id: 's2' }] }), null);
});
test('stale, missing, or future observation dates are not treated as fresh', () => {
  for (const published_at of [undefined, '2026-12-13T10:00:00Z', '2026-12-14T17:00:00Z']) {
    assert.equal(candidate({ stories: [{ ...story, published_at }] }), null);
  }
});
test('past, too-early, manually rerun, and unrelated deposit dates stay silent', () => {
  assert.equal(candidate({ forced: true }), null);
  assert.equal(candidate({ nowMs: Date.parse('2026-12-15T14:00:00Z') }), null);
  assert.equal(candidate({ nowMs: Date.parse('2026-12-11T14:00:00Z') }), null);
  assert.equal(candidate({ nextDate: '2026-12-14' }), null);
});
