import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:http2';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { token } from '../monitor/publish.mjs';
import { credentials, devices, send } from '../monitor/apns.mjs';

const origin = process.env.NEWSWIRE_URL ?? 'https://bryce-newswire.bryce-e19.workers.dev';
const stateFile = join(homedir(), '.config', 'newswire', 'smoke-state.json');
const hosts = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' };

export function publisherFreshness(body, now = Date.now()) {
  const receipts = body.stories.filter(story => Array.isArray(story.tags) && story.tags.includes('headlines'))
    .map(story => Date.parse(story.received_at)).filter(at => Number.isFinite(at) && at <= now);
  if (!receipts.length) return 'no valid publisher receipt in latest feed';
  const hours = (now - Math.max(...receipts)) / 3600000;
  return hours > 6 ? `publisher feed stale: latest receipt ${hours.toFixed(1)} hours ago` : null;
}

// The same requests the app makes on launch, the home outlook and the Research screen.
export const checks = [
  { name: 'Feed', path: '/v1/stories?limit=50', valid: body => Array.isArray(body.stories) && body.stories.length > 0 },
  { name: 'Publisher feed', path: '/v1/stories?tag=headlines&limit=50', valid: body => Array.isArray(body.stories), freshness: publisherFreshness },
  ...['SPY', 'QQQ', 'XLE', 'DAL'].map(symbol => ({ name: `Outlook ${symbol}`, path: `/v1/market-pulse?symbol=${symbol}&history=12`,
    valid: body => body.symbol === symbol && typeof body.status === 'string' && Array.isArray(body.history) })),
  ...['SPY', 'QQQ'].map(symbol => ({ name: `Research ${symbol}`, path: `/v1/research?symbol=${symbol}`,
    valid: body => body.symbol === symbol && body.performance && Array.isArray(body.agent?.board) && Array.isArray(body.agent?.questions) })),
];

export async function run(fetchImpl = fetch, selected = checks) {
  const bearer = await token();
  const results = [];
  for (const check of selected) {
    const started = Date.now();
    try {
      const response = await fetchImpl(new URL(check.path, origin), { headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      const body = await response.json().catch(() => null);
      const ms = Date.now() - started;
      const error = !response.ok ? `HTTP ${response.status}${body?.error?.message ? `: ${body.error.message}` : ''}` : !body || !check.valid(body) ? 'unexpected response shape' : check.freshness?.(body) ?? (ms > 10000 ? `slow: ${ms} ms` : null);
      results.push({ name: check.name, ok: !error, ms, ...(error ? { error } : {}) });
    } catch (error) {
      results.push({ name: check.name, ok: false, ms: Date.now() - started, error: error.name === 'TimeoutError' ? 'timed out after 20 s' : error.message });
    }
  }
  return results;
}

async function alert(title, body) {
  const bearer = await token();
  const jwt = await credentials();
  const targets = await devices(bearer);
  for (const [environment, host] of Object.entries(hosts)) {
    const group = targets.filter(device => device.environment === environment);
    if (!group.length) continue;
    const client = connect(host);
    await Promise.all(group.map(device => send(client, jwt, device, { aps: { alert: { title, body }, sound: 'default' } })));
    client.close();
  }
}

// Outlook and Research routes read thousands of D1 rows per request. Every run checks the feed and one of those routes in
// rotation, so each is still verified every 30 minutes without spending the free D1 read allowance.
export const heavyChecks = checks.slice(2);

// Require two consecutive failures of a check before alerting so a single transient timeout does not flap.
export function evaluateAlerts(previous = {}, results = [], knownChecks = checks, now = new Date().toISOString()) {
  const latest = { ...(previous.checks ?? {}) };
  for (const result of results) {
    const priorStreak = latest[result.name]?.streak ?? 0;
    latest[result.name] = {
      ok: result.ok,
      error: result.error,
      at: now,
      streak: result.ok ? 0 : priorStreak + 1,
    };
  }
  const known = new Set(knownChecks.map(check => check.name));
  const failing = Object.entries(latest).filter(([name, result]) => known.has(name) && !result.ok).map(([name]) => name);
  const alerted = Object.entries(latest).filter(([name, result]) => known.has(name) && !result.ok && (result.streak ?? 1) >= 2).map(([name]) => name);
  const beforeAlerted = previous.alerted ?? previous.failing ?? [];
  let notification = null;
  if (alerted.join('|') !== beforeAlerted.join('|')) {
    if (alerted.length) {
      notification = {
        title: 'Newswire is failing',
        body: alerted.map(name => `${name}: ${latest[name].error}`).join('\n').slice(0, 400),
      };
    } else if (beforeAlerted.length) {
      notification = {
        title: 'Newswire recovered',
        body: 'All app requests are working again.',
      };
    }
  }
  return { failing, alerted, checks: latest, notification };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const noAlert = process.argv.includes('--no-alert');
  const previous = JSON.parse(await readFile(stateFile, 'utf8').catch(() => 'null')) ?? {};
  const full = process.argv.includes('--all');
  const turn = Number.isInteger(previous.turn) ? previous.turn : 0;
  const selected = full ? checks : [...checks.slice(0, 2), heavyChecks[turn % heavyChecks.length]];
  const results = await run(fetch, selected);
  const failed = results.filter(result => !result.ok);
  console.log(JSON.stringify({ at: new Date().toISOString(), failed: failed.length, results }));
  const now = new Date().toISOString();
  const next = evaluateAlerts(previous, results, checks, now);
  // Persist state before sending APNs alerts so a disk/ENOSPC failure cannot resend the same alert every five minutes.
  await mkdir(join(homedir(), '.config', 'newswire'), { recursive: true, mode: 0o700 });
  const temporary = `${stateFile}.tmp`;
  await writeFile(temporary, JSON.stringify({
    failing: next.failing,
    alerted: noAlert ? [] : next.alerted,
    checks: next.checks,
    turn: full ? turn : turn + 1,
    at: now,
  }), { mode: 0o600 });
  try { await rename(temporary, stateFile); }
  catch (error) { await unlink(temporary).catch(() => {}); throw error; }
  if (!noAlert && next.notification) {
    await alert(next.notification.title, next.notification.body).catch(error => console.error(`alert failed: ${error.message}`));
  }
  if (failed.length) process.exitCode = 1;
}
