import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { D1, migrate } from '../node/server.mjs';

const bundleMod = async (entry) => {
  const out = await build({
    absWorkingDir: new URL('..', import.meta.url).pathname,
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
  });
  return import(`data:text/javascript,${encodeURIComponent(out.outputFiles[0].text)}`);
};

const {
  computeRotationSignals,
  draftDepositPick,
  getGateBenchmark,
  getGateFeed,
  getPaperLedger,
  getProactiveOverview,
  ingestThesisEvidence,
  labelGateItem,
  listRotationSignals,
  listTheses,
  logPaperCall,
  nextDepositDate,
  scoreGateStories,
  settlePaperLedger,
  storeRotationSignals,
  syncPortfolioContext,
  updateDepositPickStatus,
  upsertThesis,
} = await bundleMod('src/proactive/engine.ts');

const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));

async function withDB(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'newswire-proactive-'));
  const dbPath = join(dir, 'test.sqlite');
  try {
    const db = new D1(dbPath);
    await migrate(db, migrationsDir);
    await fn(db);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('1. Portfolio-aware gate scores holdings, watches, suppliers, peers, and Brain taste + one-tap label benchmark', async () => {
  await withDB(async (db) => {
    const nowMs = Date.parse('2026-12-07T15:00:00Z');
    await syncPortfolioContext(db, [
      { symbol: 'NVDA', shares: 10, market_value: 1400, weight: 0.6, observed_at: '2026-12-07T14:55:00Z' },
      { symbol: 'HOOD', shares: 25, market_value: 900, weight: 0.4, observed_at: '2026-12-07T14:55:00Z' },
    ], nowMs);

    await db.prepare(
      `INSERT INTO devices (token, environment, created_at, updated_at, stock_symbols, muted_topics, price_watches, live_activities, session_alerts)
       VALUES (?, 'production', ?, ?, '["NVDA","HOOD"]', '[]', '[{"id":"w1","symbol":"PLTR","direction":"below","target":55}]', '[]', '[]')`,
    ).bind('a'.repeat(64), '2026-12-07T14:00:00Z', '2026-12-07T14:00:00Z').run();

    const taste = {
      liked: [{ title: 'Blackwell datacenter rack power efficiency paper', category: 'AI' }],
      saved: [{ title: 'TSMC 2nm wafer yields beat expectations', category: 'Semiconductors' }],
      disliked: [{ title: 'Celebrity gossip retail drama', category: 'General' }],
    };

    const res = await scoreGateStories(db, [
      {
        id: 's-direct',
        title: 'Nvidia announces next-gen Blackwell datacenter ramp',
        source: 'Reuters',
        url: 'https://example.com/nvda-ramp',
        published_at: '2026-12-07T14:50:00Z',
        tickers: ['NVDA'],
        priority: 'urgent',
      },
      {
        id: 's-supplier',
        title: 'TSMC reports 2nm wafer yield breakthrough for AI accelerators',
        source: 'Bloomberg',
        url: 'https://example.com/tsmc-yield',
        published_at: '2026-12-07T14:51:00Z',
        tickers: ['TSM'],
        priority: 'normal',
      },
      {
        id: 's-watch',
        title: 'Palantir wins new defense analytics contract',
        source: 'WSJ',
        url: 'https://example.com/pltr-win',
        published_at: '2026-12-07T14:52:00Z',
        tickers: ['PLTR'],
        priority: 'normal',
      },
      {
        id: 's-unrelated',
        title: 'Local bakery expands pastry lineup in Midwest',
        source: 'Local',
        url: 'https://example.com/bakery',
        published_at: '2026-12-07T14:53:00Z',
        tickers: [],
        priority: 'normal',
      },
    ], taste, nowMs);

    assert.equal(res.scored, 4);
    assert.equal(res.ping_candidates.length, 3);

    const feed = await getGateFeed(db, 10, false);
    const direct = feed.find(i => i.story_id === 's-direct');
    const supplier = feed.find(i => i.story_id === 's-supplier');
    const watch = feed.find(i => i.story_id === 's-watch');
    assert.equal(direct.exposure_type, 'direct');
    assert.equal(direct.should_ping, true);
    assert.ok(direct.brain_affinity > 0);
    assert.equal(supplier.exposure_type, 'supplier');
    assert.equal(supplier.should_ping, true);
    assert.equal(watch.exposure_type, 'watch');
    assert.equal(watch.should_ping, true);

    await labelGateItem(db, direct.id, 'acted', 'Added on dip', nowMs);
    await labelGateItem(db, supplier.id, 'useful', null, nowMs);
    await labelGateItem(db, watch.id, 'noise', 'Already priced in', nowMs);

    const bench = await getGateBenchmark(db);
    assert.equal(bench.total_labeled, 3);
    assert.equal(bench.useful, 1);
    assert.equal(bench.acted, 1);
    assert.equal(bench.noise, 1);
    assert.equal(bench.signal_precision, 0.667);
    assert.equal(bench.ping_precision, 0.667);
  });
});

test('2. Thesis watch tracks one-line theses, scans headlines, and alerts when thesis is at risk', async () => {
  await withDB(async (db) => {
    const nowMs = Date.parse('2026-12-07T16:00:00Z');
    await upsertThesis(
      db,
      'NVDA',
      'Dominant AI GPU datacenter demand and CUDA moat',
      'Hyperscaler capex slowdown, export ban expansion, or gross margin compression',
      nowMs,
    );

    const scan = await ingestThesisEvidence(db, [
      {
        symbol: 'NVDA',
        headline: 'Commerce Department weighs broader AI chip export ban affecting datacenter GPUs',
        source: 'Reuters',
        url: 'https://example.com/nvda-ban',
        published_at: '2026-12-07T15:30:00Z',
      },
      {
        symbol: 'NVDA',
        headline: 'Cloud hyperscalers signal capex slowdown and gross margin pressure in 2027',
        source: 'Bloomberg',
        url: 'https://example.com/nvda-capex',
        published_at: '2026-12-07T15:40:00Z',
      },
    ], nowMs);

    assert.equal(scan.recorded, 2);
    assert.equal(scan.at_risk_alerts.length, 1);
    assert.equal(scan.at_risk_alerts[0].symbol, 'NVDA');

    const theses = await listTheses(db);
    assert.equal(theses.length, 1);
    assert.equal(theses[0].status, 'at_risk');
    assert.equal(theses[0].threat_count, 2);
    assert.equal(theses[0].recent_evidence.length, 2);
  });
});

test('3. Rotation radar rolls macro news into sector signals and flags unreacted ETFs only on fresh quotes', async () => {
  await withDB(async (db) => {
    const nowMs = Date.parse('2026-12-07T16:30:00Z');
    const signals = computeRotationSignals({
      headlines: [
        { title: 'Oil surges 5% after Middle East supply disruption near Hormuz', published_at: '2026-12-07T15:00:00Z' },
        { title: 'OPEC signals deeper crude output cut into Q1', published_at: '2026-12-07T15:20:00Z' },
      ],
      sectorQuotes: [
        { symbol: 'XLE', change_pct: 0.12, price: 91.5, observed_at: '2026-12-07T16:25:00Z' },
        { symbol: 'XLI', change_pct: -0.05, price: 135.2, observed_at: '2026-12-07T16:25:00Z' },
        // Stale quote must NOT trigger unreacted flag
        { symbol: 'XLY', change_pct: 0.0, price: 210.0, observed_at: '2026-12-04T20:00:00Z', stale: true },
      ],
      finvizFlows: [
        { sector_etf: 'XLE', insider_flow_bias: 'buying', institutional_flow_bias: 'accumulating', source: 'finviz', observed_at: '2026-12-07T16:20:00Z' },
      ],
      fetchedAtMs: nowMs - 10_000,
      nowMs,
    });

    const stored = await storeRotationSignals(db, signals);
    assert.ok(stored.stored >= 3);
    const xle = signals.find(s => s.sector_etf === 'XLE');
    const xly = signals.find(s => s.sector_etf === 'XLY');
    assert.equal(xle.direction, 'bullish');
    assert.equal(xle.price_unreacted, true);
    assert.equal(xle.insider_flow_bias, 'buying');
    assert.equal(xle.etf_status, 'fresh');
    assert.equal(xly.etf_status, 'stale');
    assert.equal(xly.price_unreacted, false);
  });
});

test('4 & 5. 1st/15th $10 deposit pick drafts manual Robinhood buy/rebalance and scores in Paper Ledger vs SPY over 1w/4w/12w', async () => {
  await withDB(async (db) => {
    const callMs = Date.parse('2026-12-07T16:00:00Z');
    assert.equal(nextDepositDate(callMs), '2026-12-15');
    assert.equal(nextDepositDate(Date.parse('2026-12-16T16:00:00Z')), '2027-01-01');

    await syncPortfolioContext(db, [
      { symbol: 'NVDA', shares: 5, market_value: 700, weight: 0.7 },
      { symbol: 'HOOD', shares: 10, market_value: 300, weight: 0.3 },
    ], callMs);
    await upsertThesis(db, 'NVDA', 'AI GPU leader', 'Export ban expansion', callMs);
    await ingestThesisEvidence(db, [
      { symbol: 'NVDA', headline: 'Export ban expansion hits AI chip shipments', source: 'Reuters', url: 'https://example.com/ban1', published_at: '2026-12-07T15:00:00Z', stance: 'threatens', strength: 0.85 },
    ], callMs);

    const pick = await draftDepositPick(db, {
      entry_price: 30.0,
      spy_entry_price: 600.0,
      price_observed_at: '2026-12-07T15:59:00Z',
      nowMs: callMs,
    });

    assert.equal(pick.deposit_date, '2026-12-15');
    assert.equal(pick.amount_usd, 10);
    assert.equal(pick.action, 'rebalance');
    assert.equal(pick.trim_symbol, 'NVDA');
    assert.equal(pick.symbol, 'HOOD');
    assert.equal(pick.execution_note, 'Place manually in Robinhood');

    const updated = await updateDepositPickStatus(db, pick.id, 'placed', callMs + 60_000);
    assert.equal(updated.status, 'placed');

    // Attempt premature settlement before 1w target close -> must NOT settle
    const early = await settlePaperLedger(db, {
      HOOD: { price: 33.0, observed_at: '2026-12-09T21:00:00Z' },
      SPY: { price: 606.0, observed_at: '2026-12-09T21:00:00Z' },
    }, Date.parse('2026-12-09T21:30:00Z'));
    assert.equal(early.horizons_settled, 0);

    // Settle after 1w target close (5 trading sessions after Mon 2026-12-07 is Mon 2026-12-14)
    const settle1w = await settlePaperLedger(db, {
      HOOD: { price: 33.0, observed_at: '2026-12-14T21:05:00Z' }, // +10%
      SPY: { price: 606.0, observed_at: '2026-12-14T21:05:00Z' },  // +1%
    }, Date.parse('2026-12-14T21:10:00Z'));
    assert.equal(settle1w.horizons_settled, 1);

    const ledger = await getPaperLedger(db);
    assert.equal(ledger.summary.total_calls, 1);
    assert.equal(ledger.summary.h1w.settled, 1);
    assert.equal(ledger.summary.h1w.win_rate, 1);
    assert.equal(ledger.summary.h1w.avg_alpha_pct, 9); // +10% - +1% = +9%
    assert.equal(ledger.summary.h4w.settled, 0);
    assert.equal(ledger.summary.h12w.settled, 0);

    // Verify overview aggregates all 5 pillars cleanly
    const overview = await getProactiveOverview(db, callMs);
    assert.equal(overview.portfolio.holdings_count, 2);
    assert.equal(overview.theses.length, 1);
    assert.equal(overview.picks.picks.length, 1);
    assert.equal(overview.ledger.entries.length, 1);
  });
});

test('6. Position sizing suppresses dust holdings ($4 AAOI), boosts core holdings (SPY/NVDA/ANT), dedupes headlines, and blocks bearish buys', async () => {
  await withDB(async (db) => {
    const nowMs = Date.parse('2026-12-07T16:00:00Z');
    await syncPortfolioContext(db, [
      { symbol: 'SPY', shares: 10, market_value: 6000, weight: 0.50 },
      { symbol: 'NVDA', shares: 25, market_value: 3500, weight: 0.29 },
      { symbol: 'ANT', shares: 50, market_value: 2500, weight: 0.209 },
      { symbol: 'AAOI', shares: 0.1, market_value: 4, weight: 0.0003 },
    ], nowMs);

    const scored = await scoreGateStories(db, [
      {
        id: 'dust-1',
        title: 'Applied Optoelectronics launches new 800G optical transceiver',
        source: 'Wire',
        url: 'https://example.com/aaoi-1',
        published_at: '2026-12-07T15:00:00Z',
        tickers: ['AAOI'],
      },
      {
        id: 'core-1',
        title: 'Nvidia faces Senate hearing and export scrutiny in Washington',
        source: 'Reuters',
        url: 'https://example.com/nvda-1',
        published_at: '2026-12-07T15:05:00Z',
        tickers: ['NVDA'],
      },
      {
        id: 'core-1-dup',
        title: 'Update: Nvidia faces Senate hearing and export scrutiny in Washington',
        source: 'Yahoo Finance',
        url: 'https://example.com/nvda-1-dup',
        published_at: '2026-12-07T15:06:00Z',
        tickers: ['NVDA'],
      },
    ], undefined, nowMs);

    const feed = await getGateFeed(db, 10, false);
    const aaoi = feed.find(i => i.story_id === 'dust-1');
    const nvda = feed.find(i => i.story_id === 'core-1');
    const dup = feed.find(i => i.story_id === 'core-1-dup');

    assert.equal(aaoi.should_ping, false);
    assert.match(aaoi.reason, /Tiny position: AAOI/);
    assert.equal(nvda.should_ping, true);
    assert.match(nvda.reason, /Core holding: NVDA/);
    assert.equal(dup, undefined);

    // Bearish NVDA headline must NOT cause draftDepositPick to draft BUY NVDA or BUY dust AAOI
    const pick = await draftDepositPick(db, { nowMs });
    assert.notEqual(pick.symbol, 'AAOI');
    assert.notEqual(pick.symbol, 'NVDA');
  });
});

test('7. Rotation radar returns all distinct (theme, sector) signals, deposit re-draft avoids duplicate ledger rows, and ledger settlement enforces backfill window & symmetric short alpha', async () => {
  await withDB(async (db) => {
    const nowMs = Date.parse('2026-12-07T16:30:00Z');
    const signals = computeRotationSignals({
      headlines: [
        { title: 'Oil surges 5% after Middle East supply disruption near Hormuz', published_at: '2026-12-07T15:00:00Z' },
        { title: 'OPEC signals deeper crude output cut into Q1', published_at: '2026-12-07T15:20:00Z' },
      ],
      sectorQuotes: [
        { symbol: 'XLE', change_pct: 0.12, price: 91.5, observed_at: '2026-12-07T16:25:00Z' },
        { symbol: 'XLI', change_pct: -0.05, price: 135.2, observed_at: '2026-12-07T16:25:00Z' },
        { symbol: 'XLY', change_pct: -0.10, price: 210.0, observed_at: '2026-12-07T16:25:00Z' },
      ],
      finvizFlows: [],
      fetchedAtMs: nowMs - 10_000,
      nowMs,
    });
    await storeRotationSignals(db, signals);

    // Must return ALL distinct sectors (not collapsed to 1 row by nonexistent title column!)
    const listed = await listRotationSignals(db, 20);
    assert.ok(listed.length >= 3, `Expected >= 3 rotation signals, got ${listed.length}`);
    assert.ok(listed.some(s => s.sector_etf === 'XLE'));
    assert.ok(listed.some(s => s.sector_etf === 'XLI'));
    assert.ok(listed.some(s => s.sector_etf === 'XLY'));

    // Re-drafting the same deposit_date must NOT create duplicate paper ledger entries
    await draftDepositPick(db, { deposit_date: '2026-12-15', amount_usd: 10, entry_price: 91.5, spy_entry_price: 600, price_observed_at: '2026-12-07T16:25:00Z', nowMs });
    await draftDepositPick(db, { deposit_date: '2026-12-15', amount_usd: 15, entry_price: 92.0, spy_entry_price: 601, price_observed_at: '2026-12-07T16:29:00Z', nowMs: nowMs + 60_000 });
    const afterRedraft = await getPaperLedger(db, 20);
    assert.equal(afterRedraft.entries.length, 1, 'Re-drafting same deposit_date must update existing unsettled ledger entry, not duplicate it');

    // Pending call whose entry window expired without a timely quote must become unavailable (never backfilled days later!)
    const pendingCall = await logPaperCall(db, {
      call_type: 'gate_signal', symbol: 'NVDA', direction: 'long', rationale: 'Pending call without timely quote',
      nowMs,
    });
    const lateSettle = await settlePaperLedger(db, {
      NVDA: { price: 150, observed_at: '2026-12-11T21:05:00Z' },
      SPY: { price: 610, observed_at: '2026-12-11T21:05:00Z' },
    }, Date.parse('2026-12-11T21:10:00Z'));
    assert.equal(lateSettle.entries_backfilled, 0);
    const pendingRow = await db.prepare('SELECT entry_status, entry_price FROM proactive_paper_ledger WHERE id = ?').bind(pendingCall.id).first();
    assert.equal(pendingRow.entry_status, 'unavailable');
    assert.equal(pendingRow.entry_price, null);

    // Short/avoid alpha: stock drops -10%, SPY drops -10% => 0% alpha (pure market beta, not +20% fake alpha!)
    const avoidCall = await logPaperCall(db, {
      call_type: 'thesis_alert', symbol: 'AMD', direction: 'avoid', rationale: 'Avoid AMD',
      entry_price: 100, spy_entry_price: 600, price_observed_at: '2026-12-07T16:25:00Z', nowMs,
    });
    await settlePaperLedger(db, {
      AMD: { price: 90, observed_at: '2026-12-14T21:05:00Z' },  // -10%
      SPY: { price: 540, observed_at: '2026-12-14T21:05:00Z' }, // -10%
    }, Date.parse('2026-12-14T21:10:00Z'));
    const avoidRow = await db.prepare('SELECT return_1w, spy_return_1w, alpha_1w FROM proactive_paper_ledger WHERE id = ?').bind(avoidCall.id).first();
    assert.equal(avoidRow.return_1w, 0.1);
    assert.equal(avoidRow.spy_return_1w, -0.1);
    assert.equal(avoidRow.alpha_1w, 0, 'Avoid call moving inline with SPY must have 0 excess alpha');
  });
});

test('plan fund codes read as names, never raw codes', async () => {
  const { readableSymbol, isPlanFundCode } = await bundleMod('src/proactive/engine.ts');
  assert.equal(readableSymbol('SP.500.INDEX.PL.CL.D'), 'S&P 500 Index Fund');
  assert.equal(readableSymbol('SP.SMALL.CP.IND.CL.D'), 'Small Cap Index Fund');
  assert.equal(readableSymbol('SP.INTL.INDEX.D'), 'International Index Fund');
  assert.equal(readableSymbol('XX.UNKNOWN.FUND.Z'), 'Plan fund');
  assert.equal(readableSymbol('NVDA'), 'NVDA');
  assert.equal(readableSymbol('BRK.B'), 'BRK.B');
  assert.equal(isPlanFundCode('BRK.B'), false);
});
