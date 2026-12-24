import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { freshForAlert, notify, wake } from './apns.mjs';
import { syncCalendar } from './calendar.mjs';
import { withFileLock } from './evidence-store.mjs';
import { patchStory, publish, recent, recordPublished } from './publish.mjs';
import { alertCadenceOpen, importance, minimumImportance, pickAlert, reviewAlerts, sameAlertEvent } from './alert-review.mjs';
import { classifierIdentity, classifierUsage } from './jev.mjs';
import { classifyImpacts } from './impacts.mjs';
import { load, mergeSave, statePath } from './state.mjs';
import * as crypto from './rules/crypto.mjs';
import * as congress from './rules/congress.mjs';
import * as contracts from './rules/contracts.mjs';
import * as disasters from './rules/disasters.mjs';
import * as earnings from './rules/earnings.mjs';
import * as equities from './rules/equities.mjs';
import * as fed from './rules/fed.mjs';
import * as fiscal from './rules/fiscal.mjs';
import * as global from './rules/global.mjs';
import * as headlines from './rules/headlines.mjs';
import * as household from './rules/household.mjs';
import * as infrastructure from './rules/infrastructure.mjs';
import * as insiders from './rules/insiders.mjs';
import * as macro from './rules/macro.mjs';
import * as markets from './rules/markets.mjs';
import * as policy from './rules/policy.mjs';
import * as rates from './rules/rates.mjs';
import * as sectors from './rules/sectors.mjs';
import * as shipping from './rules/shipping.mjs';
import * as trending from './rules/trending.mjs';
import * as treasury from './rules/treasury.mjs';
import * as volatility from './rules/volatility.mjs';

const rules = [markets, global, sectors, volatility, rates, equities, earnings, insiders, crypto, macro, fiscal, fed, treasury, household, congress, contracts, shipping, disasters, policy, infrastructure, trending, headlines];
const cooldown = { markets: 6, volatility: 12, rates: 12, equities: 12, crypto: 12, sectors: 6 };
const dryRun = process.argv.includes('--dry-run');
const seed = process.argv.includes('--seed');
const only = process.argv.find(argument => argument.startsWith('--only='))?.slice(7).split(',');
const exclude = process.argv.find(argument => argument.startsWith('--exclude='))?.slice(10).split(',');
const tier = process.argv.find(argument => argument.startsWith('--tier='))?.slice(7);
const noImpacts = process.argv.includes('--no-impacts');
const limit = Number(process.argv.find(argument => argument.startsWith('--limit='))?.slice(8) ?? 8);
const lookbackArg = process.argv.find(argument => argument.startsWith('--backfill-hours='));
const lookbackHours = lookbackArg === undefined ? undefined : Number(lookbackArg.slice(17));
const noNotify = process.argv.includes('--no-notify') || lookbackArg !== undefined;
if (lookbackArg !== undefined && (!Number.isFinite(lookbackHours) || lookbackHours < 1 || lookbackHours > 168 || only?.length !== 1 || only[0] !== 'headlines')) throw new Error('--backfill-hours=1..168 requires --only=headlines');

function externalId(key) {
  return `monitor:${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

const calendarSync = dryRun || seed || only ? Promise.resolve([]) : syncCalendar().catch(error => ["calendar: " + error.message]);
const selected = (only ? rules.filter(rule => only.includes(rule.id)) : rules).filter(rule => !exclude?.includes(rule.id));
const lockHeadlines = !dryRun && !seed && selected.some(rule => rule.id === 'headlines');
const headlinesLock = join(homedir(), '.config', 'newswire', 'headlines-publish.lock');
const withOptionalLock = action => (lockHeadlines ? withFileLock(headlinesLock, action, { timeoutMs: 90000 }) : action());

const { failures, candidates, fresh, published, alerts, proposed, review, stale } = await withOptionalLock(async () => {
  const settled = await Promise.allSettled(selected.map(rule => rule.id === 'headlines' ? rule.run({ lookbackHours, tier }) : rule.run()));
  const state = await load();
  const failures = [];
  const candidates = [];

  settled.forEach((entry, index) => {
    const rule = selected[index];
    if (entry.status === 'rejected') {
      failures.push(`${rule.id}: ${entry.reason?.message ?? entry.reason}`);
      return;
    }
    failures.push(...(entry.value.failures ?? []));
    for (const event of entry.value.events ?? []) candidates.push({ ...event, rule: rule.id });
  });

  const now = Date.now();
  const fresh = candidates.filter(event => {
    const previous = state[event.key];
    if (!previous) return true;
    const hours = cooldown[event.rule];
    return hours ? now - Date.parse(previous.at) >= hours * 3600000 : false;
  });

  const rank = { breaking: 0, urgent: 1, normal: 2 };
  fresh.sort((a, b) => rank[a.priority] - rank[b.priority]);
  const batch = fresh.slice(0, limit);

  const published = [];
  const stateUpdates = {};
  for (const event of seed ? [] : batch) {
    const story = {
      external_id: externalId(event.key),
      title: event.title.slice(0, 300),
      summary: event.summary.slice(0, 2000),
      body: (event.body ?? '').slice(0, 20000),
      source: event.source.slice(0, 100),
      url: event.url,
      image_url: event.image_url ?? '',
      published_at: event.published_at ?? new Date().toISOString(),
      category: event.category,
      priority: event.priority,
      tickers: event.tickers ?? [],
      tags: [...new Set(event.tags ?? [])].slice(0, 20),
      agent: 'newswire-monitor',
    };
    if (dryRun) {
      published.push({ ...event, story, result: 'dry-run' });
      continue;
    }
    try {
      const result = await publish(story);
      const savedStory = { ...story, id: result.id };
      stateUpdates[event.key] = state[event.key] = { at: new Date().toISOString(), rule: event.rule };
      published.push({ ...event, story: savedStory, result: result.duplicate ? 'duplicate' : 'new' });
      if (!result.duplicate) await recordPublished(savedStory).catch(error => failures.push(`mirror ${event.key}: ${error.message}`));
    } catch (error) {
      failures.push(`publish ${event.key}: ${error.message}`);
    }
  }

  const latestState = dryRun ? state : await load();
  const lastAlert = latestState['alert:last'] ?? state['alert:last'];
  // "new" only means the wire had not stored it; a story first seen today can describe yesterday.
  const stale = !noNotify ? published.filter(entry => entry.result === 'new' && importance(entry.story) >= minimumImportance && !freshForAlert(entry.story)).map(entry => entry.story) : [];
  const proposed = !noNotify ? published.filter(entry => {
    const score = importance(entry.story);
    return entry.result === 'new' && score >= minimumImportance && freshForAlert(entry.story) && alertCadenceOpen(lastAlert, Date.now(), score) && !sameAlertEvent(entry.story, lastAlert);
  }).map(entry => entry.story) : [];
  const review = proposed.length ? await reviewAlerts(proposed, await recent(6).catch(() => [])) : { approved: [], held: [], failures: [] };
  failures.push(...review.failures);
  if (!dryRun && review.held.length) {
    await Promise.all(review.held.filter(({ story, draft }) => draft && story?.id && story.priority === 'breaking').map(({ story }) =>
      patchStory(story.id, { priority: 'urgent' }).catch(error => failures.push(`hold demote ${story.id}: ${error.message}`))));
  }
  const chosen = pickAlert(review.approved.filter(story => freshForAlert(story)), lastAlert);
  const alerts = chosen ? [chosen] : [];
  // Warm the Worker's /v1/extract cache for notified and breaking/urgent stories so tapping an alert or
  // opening top stories hits a hot edge cache. Bounded to 2.5s before notify so alerts are never delayed.
  const toWarm = [...new Map([
    ...alerts,
    ...published.filter(entry => entry.result === 'new' && ['breaking', 'urgent'].includes(entry.story.priority)).map(entry => entry.story),
  ].filter(s => s?.url && /^https?:\/\//i.test(s.url)).map(s => [s.url, s.url])).values()].slice(0, 6);
  if (toWarm.length && !dryRun) {
    const origin = process.env.NEWSWIRE_URL ?? 'https://newswire-origin.brmkhe.com';
    const bearer = await import('./publish.mjs').then(m => m.token()).catch(() => null);
    if (bearer) {
      await Promise.allSettled(toWarm.map(link => {
        const u = new URL('/v1/extract', origin);
        u.searchParams.set('url', link);
        return fetch(u, { headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' }, signal: AbortSignal.timeout(2500) }).catch(() => {});
      }));
    }
  }
  failures.push(...await notify(alerts).catch(error => [`notify: ${error.message}`]));
  if (chosen && !dryRun) stateUpdates['alert:last'] = state['alert:last'] = { at: new Date().toISOString(), importance: importance(chosen), title: chosen.title };
  if (!noNotify && !alerts.length && published.some(entry => entry.result === 'new')) failures.push(...await wake().catch(error => [`wake: ${error.message}`]));

  if (seed) for (const event of candidates) if (!state[event.key]) stateUpdates[event.key] = state[event.key] = { at: new Date().toISOString(), rule: event.rule };
  if (!dryRun) await mergeSave(stateUpdates);
  return { failures, candidates, fresh, published, alerts, proposed, review, stale };
});

failures.push(...await calendarSync);

// Market-impact reads run after publishing so they never delay a story.
const impacts = dryRun || seed || noImpacts || lookbackArg !== undefined || (only && !only.includes('headlines')) ? null
  : await classifyImpacts().catch(error => ({ failures: [`impacts: ${error.message}`] }));
failures.push(...(impacts?.failures ?? []));

const report = {
  checked: selected.map(rule => rule.id),
  mode: seed ? 'seed' : dryRun ? 'dry-run' : 'publish',
  classifier: classifierIdentity,
  classifier_calls: classifierUsage(),
  impacts: impacts && { calls: impacts.calls, moving: impacts.moving, posted: impacts.posted, backlog: impacts.backlog },
  backfill_hours: lookbackHours ?? null,
  notifications: noNotify ? 'suppressed' : 'normal',
  alerts: { proposed: proposed.length, sent: alerts.length, held: review.held.map(({ story, draft }) => ({ title: story.title, draft })), too_old: stale.map(story => ({ title: story.title, source_published_at: story.published_at })) },
  candidates: candidates.length,
  fresh: fresh.length,
  published: published.filter(entry => entry.result === 'new').length,
  duplicates: published.filter(entry => entry.result === 'duplicate').length,
  suppressed: candidates.length - fresh.length,
  failures,
  state: dryRun ? 'not written' : statePath(),
  stories: published.map(entry => ({ rule: entry.rule, priority: entry.priority, result: entry.result, title: entry.title })),
};
console.log(JSON.stringify(report, null, 2));
if (failures.length && !published.length) process.exitCode = 1;
