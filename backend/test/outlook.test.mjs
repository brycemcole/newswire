import test from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from '../node/server.mjs';
import { OutlookBroker, OutlookError } from '../src/outlook.ts';

const sampleOutlook = {
  headline: 'Stocks lean higher into a light week',
  deck: 'Futures are firmer and volatility is muted ahead of inflation data.',
  body: '**Expect a modest upward drift.** [1]\n\n## What is driving it\n\nFutures are firmer [1].',
  tone: 'bullish',
  symbols: ['SPY', 'QQQ', '$NVDA'],
  sources: [{ title: 'Newswire data', url: 'https://example.com/data' }],
  provider: 'ChatGPT',
  model: 'gpt-5.4',
  generated_at: '2026-12-01T14:00:00.000Z',
  valid_until: '2026-12-01T21:00:00.000Z',
  pulse_as_of: '2026-12-01T13:55:00.000Z',
};

test('OutlookBroker runs queued -> claimed -> progress -> persisted result and scrubs access_token', async () => {
  const db = new D1(':memory:');
  const broker = new OutlookBroker();

  // Start a worker claim in background so worker is marked available.
  const claimPromise = broker.claim(2000);
  const requested = await broker.request(db, {
    model: 'gpt-5.4',
    web_search: true,
    reasoning: true,
    portfolio_context: 'Held: SPY, NVDA',
    access_token: 'secret-ephemeral-token',
  });

  assert.equal(requested.worker_available, true);
  assert.ok(requested.job);
  assert.equal('access_token' in requested.job, false);

  const claimed = await claimPromise;
  assert.ok(claimed.job);
  assert.equal(claimed.job.id, requested.job.id);
  assert.equal(claimed.job.access_token, 'secret-ephemeral-token');
  assert.equal(claimed.job.model, 'gpt-5.4');

  // Public status never exposes access_token and shows running state.
  const mid = await broker.status(db);
  assert.equal(mid.job.status, 'running');
  assert.equal('access_token' in mid.job, false);

  // Deduplicates concurrent request when force is not set.
  const dup = await broker.request(db, { model: 'other' });
  assert.equal(dup.job.id, claimed.job.id);

  // Stream progress.
  broker.progress({
    id: claimed.job.id,
    activity: 'Searching the web…',
    thinking: 'Checking futures and yields.',
    streaming_text: '```outlook\n{"headline":"Draft"}\n```',
  });
  const prog = await broker.status(db);
  assert.equal(prog.job.activity, 'Searching the web…');
  assert.equal(prog.job.thinking, 'Checking futures and yields.');
  assert.ok(prog.job.progress_log.includes('Searching the web…'));

  // Complete job and verify persistence.
  const saved = await broker.result(db, { id: claimed.job.id, outlook: sampleOutlook });
  assert.equal(saved.accepted, true);
  assert.deepEqual(saved.outlook.symbols, ['SPY', 'QQQ', 'NVDA']);

  const after = await broker.status(db);
  assert.equal(after.job, null);
  assert.equal(after.outlook.headline, sampleOutlook.headline);
  assert.equal(after.outlook.generated_at, sampleOutlook.generated_at);
  assert.equal(after.outlook.valid_until, sampleOutlook.valid_until);
  assert.equal(after.outlook.pulse_as_of, sampleOutlook.pulse_as_of);
});

test('OutlookBroker preserves previous outlook on failure and recovers on retry', async () => {
  const db = new D1(':memory:');
  const broker = new OutlookBroker();

  await broker.result(db, { outlook: sampleOutlook });

  const claim1 = broker.claim(2000);
  const req1 = await broker.request(db, {});
  const claimed1 = await claim1;
  await broker.result(db, { id: claimed1.job.id, error: 'Upstream timeout' });

  const failed = await broker.status(db);
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.error, 'Upstream timeout');
  assert.equal(failed.outlook.headline, sampleOutlook.headline);

  // Retry succeeds and clears failure.
  const claim2 = broker.claim(2000);
  await broker.request(db, {});
  const claimed2 = await claim2;
  const updated = { ...sampleOutlook, headline: 'Updated call after recovery', generated_at: '2026-12-01T16:00:00.000Z' };
  await broker.result(db, { id: claimed2.job.id, outlook: updated });

  const recovered = await broker.status(db);
  assert.equal(recovered.job, null);
  assert.equal(recovered.outlook.headline, 'Updated call after recovery');
  assert.notEqual(req1.job.id, claimed2.job.id);
});

test('OutlookBroker rejects invalid outlook payloads', async () => {
  const db = new D1(':memory:');
  const broker = new OutlookBroker();
  await assert.rejects(() => broker.result(db, { outlook: { headline: '', body: 'x' } }), OutlookError);
});

test('OutlookBroker persists self-trigger metadata and fast-outlook trigger engine fires on threshold crossings', async () => {
  const { evaluateTrigger } = await import('../../scripts/outlook/fast-outlook.mjs');
  const db = new D1(':memory:');
  const broker = new OutlookBroker();

  const withTriggers = {
    ...sampleOutlook,
    benchmark_symbol: 'SPY',
    benchmark_change_pct: -0.5,
    benchmark_observed_at: '2026-12-01T14:00:00.000Z',
    trigger_step_pct: 0.5,
    trigger_down_pct: -1.0,
    trigger_up_pct: 0.0,
    trigger_reason: 'initial',
    trigger_note: 'Re-checks at -1.00% or 0.00%.',
  };
  await broker.result(db, { outlook: withTriggers });
  const saved = (await broker.status(db)).outlook;
  assert.equal(saved.benchmark_symbol, 'SPY');
  assert.equal(saved.trigger_down_pct, -1.0);
  assert.equal(saved.trigger_up_pct, 0.0);

  const t1 = new Date('2026-12-01T14:10:00.000Z');
  // Within band -> skip
  const quiet = evaluateTrigger({ previous: saved, benchmark: { symbol: 'SPY', quote: { changePercent: -0.7 } }, stories: [], now: t1 });
  assert.equal(quiet.shouldRun, false);

  // Crossed down threshold (-1.05% <= -1.00%) -> fire
  const down = evaluateTrigger({ previous: saved, benchmark: { symbol: 'SPY', quote: { changePercent: -1.05 } }, stories: [], now: t1 });
  assert.equal(down.shouldRun, true);
  assert.equal(down.reason, 'down_threshold_crossed');

  // Crossed up threshold (+0.05% >= 0.00%) -> fire
  const up = evaluateTrigger({ previous: saved, benchmark: { symbol: 'SPY', quote: { changePercent: 0.05 } }, stories: [], now: t1 });
  assert.equal(up.shouldRun, true);
  assert.equal(up.reason, 'up_threshold_crossed');

  // Cooldown prevents double-firing 30 seconds after generation
  const tooSoon = evaluateTrigger({ previous: saved, benchmark: { symbol: 'SPY', quote: { changePercent: -1.2 } }, stories: [], now: new Date('2026-12-01T14:00:30.000Z') });
  assert.equal(tooSoon.shouldRun, false);
});
