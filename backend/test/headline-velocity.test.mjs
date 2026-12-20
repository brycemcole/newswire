import assert from 'node:assert/strict';
import test from 'node:test';
import { headlineVelocity } from '../../scripts/monitor/headline-velocity.mjs';
import { classificationCandidates } from '../../scripts/monitor/headline-selection.mjs';

const now = Date.parse('2026-12-01T23:12:00Z');

test('headlineVelocity counts distinct trusted publishers within 10m and ignores X / old items', () => {
  const raw = [
    { publisher: 'CNBC', title: 'Warren Buffett, the billionaire sage of investing, dies at age 96', stamp: now - 10 * 60000, first_seen_at: new Date(now - 9 * 60000).toISOString(), x: false },
    { publisher: 'CNBC', title: 'Warren Buffett, the billionaire sage of investing, dies at age 96', stamp: now - 8 * 60000, first_seen_at: new Date(now - 7 * 60000).toISOString(), x: false },
    { publisher: '@KobeissiLetter', title: 'BREAKING: Warren Buffett has passed away at the age of 96.', stamp: now - 7 * 60000, first_seen_at: new Date(now - 2 * 60000).toISOString(), x: true },
    { publisher: 'CBS News', title: 'Warren Buffett, legendary investor and billionaire, dies at age 96', stamp: now - 4 * 60000, first_seen_at: new Date(now - 1 * 60000).toISOString(), x: false },
    { publisher: 'Bloomberg', title: 'Warren Buffett, Oracle to Generations of Investors, Dies at 96', stamp: now - 6 * 60000, first_seen_at: new Date(now).toISOString(), x: false },
    { publisher: 'Yahoo Finance', title: 'Warren Buffett dies rumor from last week', stamp: now - 60 * 60000, first_seen_at: new Date(now - 60 * 60000).toISOString(), x: false },
  ];
  const v = headlineVelocity(raw[4], raw, { now });
  assert.equal(v.count, 3);
  assert.equal(v.corroborated, true);
  assert.equal(v.highVelocity, true);
  assert.deepEqual(v.publishers.sort(), ['bloomberg', 'cbs news', 'cnbc']);
});

test('classificationCandidates boosts multi-outlet high-velocity stories to the front of the batch', () => {
  const routine = Array.from({ length: 20 }, (_, i) => ({
    key: `r${i}`,
    item: { publisher: `Outlet${i}`, title: `Routine item ${i}`, stamp: now - i * 1000, x: false },
    velocity: { count: 1 },
  }));
  const breaking = {
    key: 'brk',
    item: { publisher: 'CBS News', title: 'Warren Buffett dies at 96', stamp: now - 30000, x: false },
    velocity: { count: 3, corroborated: true, highVelocity: true },
  };
  const selected = classificationCandidates([...routine, breaking], ['Bloomberg', 'CNBC'], 8);
  assert.equal(selected[0].key, 'brk');
  assert.equal(selected.length, 8);
});
