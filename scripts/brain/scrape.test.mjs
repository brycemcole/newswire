import assert from 'node:assert/strict';
import test from 'node:test';

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { capForRanking, chooseBalanced, plainPost, ruleRank } from './scrape.mjs';

test('a scraper run during a model outage publishes only fresh relevant source text and survives restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'newswire-brain-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, 'state.json');
  const posts = join(directory, 'posts.jsonl');
  const run = (...args) => promisify(execFile)(process.execPath,
    ['--import', './fixtures/scrape-outage.mjs', 'scrape.mjs', '--only=semafor', ...args], {
      cwd: import.meta.dirname, timeout: 10000,
      env: { NEWSWIRE_URL: 'https://fixture.invalid', NEWSWIRE_WRITER_TOKEN: 'fixture-only',
        BRAIN_RANK_MODEL: 'fixture-ranker', BRAIN_WRITE_MODEL: 'fixture-writer', BRAIN_SCRAPE_STATE: state, BRAIN_CHECK_POSTS: posts },
    });
  const preview = await run('--dry-run');
  assert.match(preview.stdout, /Cloudflare dashboard outage/);
  await assert.rejects(readFile(state), { code: 'ENOENT' });
  await assert.rejects(readFile(posts), { code: 'ENOENT' });

  await run();
  const first = await readFile(posts, 'utf8');
  const batch = JSON.parse(first).posts;
  assert.equal(batch.length, 1);
  const [post] = batch;
  assert.equal(post.source_url, 'https://fixture.invalid/incident');
  assert.equal(post.source, 'Semafor');
  assert.match(post.body, /Not summarized/);
  assert.match(post.body, /keyword rules/);
  assert.match(post.summary, /^Engineers are investigating.*\.$/);
  assert.ok(post.summary.length <= 450);
  assert.ok(post.priority < 8, 'An unsummarized fallback must stay below the push threshold');

  await run();
  assert.equal(await readFile(posts, 'utf8'), first, 'Restart must not resubmit the story');
});

test('chooseBalanced enforces paper and source quotas', () => {
  const items = [
    { kind: 'paper', source: 'arXiv', title: 'paper 1' },
    { kind: 'paper', source: 'arXiv', title: 'paper 2' },
    { kind: 'news', source: 'Semafor', title: 'news 1' },
    { kind: 'news', source: 'Semafor', title: 'news 2' },
    { kind: 'news', source: 'Semafor', title: 'news 3' },
    { kind: 'tech', source: 'Lobsters', title: 'tech 1' },
  ];
  const chosen = chooseBalanced(items, 5, { maxPapers: 1, maxPerSource: 2 });
  assert.deepEqual(chosen.map(item => item.title), ['paper 1', 'news 1', 'news 2', 'tech 1']);
});

test('chooseBalanced drops the same story from another source', () => {
  const items = [
    { kind: 'markets', source: 'Yahoo Finance', title: 'Iran offers UN deal to reopen Hormuz after cease-fire collapsed' },
    { kind: 'news', source: 'Semafor', title: 'Iran offers a seven-day plan to reopen the Strait of Hormuz' },
    { kind: 'tech', source: 'Lobsters', title: 'A new local database tool ships today' },
  ];
  const chosen = chooseBalanced(items, 3);
  assert.deepEqual(chosen.map(item => item.source), ['Yahoo Finance', 'Lobsters']);
});

test('capForRanking bounds each source and the total paper pool', () => {
  const items = [
    ...Array.from({ length: 5 }, (_, index) => ({ kind: 'paper', source: 'arXiv', title: `paper ${index}` })),
    ...Array.from({ length: 4 }, (_, index) => ({ kind: 'news', source: 'Semafor', title: `news ${index}` })),
    { kind: 'tech', source: 'Lobsters', title: 'tool' },
  ];
  const capped = capForRanking(items, 2, 3);
  assert.equal(capped.filter(item => item.kind === 'paper').length, 3);
  assert.equal(capped.filter(item => item.source === 'Semafor').length, 2);
  assert.equal(capped.filter(item => item.source === 'Lobsters').length, 1);
});

test('rule-ranked items get a guessed category and are marked', () => {
  const [security, paper, markets, tech] = ruleRank([
    { title: 'Critical exploit found in popular VPN', kind: 'link' },
    { title: 'Scaling laws for sparse models', kind: 'paper' },
    { title: 'Nvidia shares fall after earnings', kind: 'news' },
    { title: 'New Rust release', kind: 'link' },
  ], {});
  assert.deepEqual([security.category, paper.category, markets.category], ['Security', 'AI', 'Markets']);
  assert.ok(security.ruled && paper.ruled && markets.ruled);
  assert.equal(tech.category, 'Tech');
});

test('plain posts use the source text, never push, and say they were not summarized', () => {
  const post = plainPost({ key: 'hn:1', kind: 'link', title: 'Cloudflare dashboard outage hits EU customers', abstract: '', url: 'https://example.com/a', source: 'example.com', note: '420 points on Hacker News', category: 'Security', score: 9.4, ruled: true },
    { text: 'Cloudflare reported degraded dashboard and API access in Europe. Engineers are investigating. ' + 'More detail follows. '.repeat(40), from: 'page' });
  assert.equal(post.title, 'Cloudflare dashboard outage hits EU customers');
  assert.match(post.summary, /^Cloudflare reported degraded dashboard and API access in Europe\. Engineers are investigating\./);
  assert.ok(post.summary.length <= 450);
  assert.equal(post.priority, 7);
  assert.match(post.body, /Not summarized/);
  assert.match(post.body, /keyword rules/);
  assert.equal(plainPost({ title: 'No text', abstract: '', score: 9 }, null), null);
});
