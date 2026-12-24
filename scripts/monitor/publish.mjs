import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { withFileLock } from './evidence-store.mjs';

const proactiveTriggerFile = join(homedir(), '.config', 'newswire', 'proactive-trigger.json');
const PROACTIVE_DEBOUNCE_MS = 45_000;

async function triggerProactiveAgent() {
  if (process.platform !== 'linux' || process.env.NEWSWIRE_SKIP_PROACTIVE_TRIGGER) return;
  try {
    const now = Date.now();
    const prev = JSON.parse(await readFile(proactiveTriggerFile, 'utf8').catch(() => 'null'));
    if (prev && Number.isFinite(prev.at) && now - prev.at < PROACTIVE_DEBOUNCE_MS) return;
    await mkdir(join(homedir(), '.config', 'newswire'), { recursive: true, mode: 0o700 });
    await writeFile(proactiveTriggerFile, JSON.stringify({ at: now }), { mode: 0o600 }).catch(() => {});
    spawn('systemctl', ['--user', 'start', '--no-block', 'newswire-proactive.service'], {
      stdio: 'ignore',
      detached: true,
    }).unref();
  } catch {}
}

const origin = process.env.NEWSWIRE_URL ?? 'https://bryce-newswire.bryce-e19.workers.dev';

let cached;
export async function token() {
  if (cached) return cached;
  if (process.env.NEWSWIRE_WRITER_TOKEN) return (cached = process.env.NEWSWIRE_WRITER_TOKEN.trim());
  const value = (await readFile(join(homedir(), '.config', 'newswire', 'writer-token'), 'utf8')).trim();
  if (!value) throw new Error('Writer token file is empty');
  return (cached = value);
}

export async function publish(story) {
  const url = new URL('/v1/stories', origin);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('HTTPS required');
  const bearer = await token();
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
    let response;
    try {
      response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify(story), signal: AbortSignal.timeout(20000) });
    } catch (error) {
      lastError = error;
      continue;
    }
    const payload = await response.json().catch(() => ({}));
    if (response.ok) {
      const duplicate = Boolean(payload.duplicate);
      if (!duplicate) triggerProactiveAgent();
      return { duplicate, id: payload.story?.id };
    }
    if (response.status < 500 && response.status !== 429) throw new Error(`${response.status} ${payload.error?.message ?? 'ingest failed'}`);
    lastError = new Error(`${response.status} ${payload.error?.message ?? 'ingest failed'}`);
  }
  throw lastError ?? new Error('Ingest failed');
}

export async function patchStory(id, patch) {
  const url = new URL(`/v1/stories/${encodeURIComponent(id)}`, origin);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('HTTPS required');
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status} ${payload.error?.message ?? 'patch failed'}`);
  if (payload.story?.id) {
    await withFileLock(mirrorFile, async () => {
      const mirror = JSON.parse(await readFile(mirrorFile, 'utf8').catch(() => 'null')) ?? {};
      const stories = new Map((mirror.stories ?? []).map(item => [item.id, item]));
      const prev = stories.get(payload.story.id);
      if (prev) {
        stories.set(payload.story.id, { ...prev, priority: payload.story.priority, tags: payload.story.tags ?? prev.tags });
        await writeMirror({ ...mirror, stories: [...stories.values()] });
      }
    }).catch(() => {});
  }
  return payload.story;
}

const mirrorFile = join(homedir(), '.config', 'newswire', 'story-mirror.json');
const FULL_SYNC_MS = 3600000;
const OVERLAP_MS = 2 * 3600000;

async function fetchStories(since, maxPages) {
  const stories = [];
  let cursor;
  for (let page = 0; page < maxPages; page += 1) {
    const url = new URL('/v1/stories', origin);
    url.searchParams.set('limit', '100');
    url.searchParams.set('since', new Date(since).toISOString());
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`recent stories ${response.status}`);
    const payload = await response.json();
    stories.push(...(payload.stories ?? []).map(story => ({ id: story.id, title: story.title, summary: story.summary ?? '', source: story.source, url: story.url, published_at: story.published_at, received_at: story.received_at, priority: story.priority, tags: story.tags })));
    cursor = payload.next_cursor;
    if (!cursor) return stories;
  }
  throw new Error(`recent stories exceeded ${maxPages * 100}; dedupe history incomplete`);
}

async function writeMirror(payload) {
  await mkdir(join(homedir(), '.config', 'newswire'), { recursive: true, mode: 0o700 });
  const temporary = `${mirrorFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, JSON.stringify(payload), { mode: 0o600 });
  try { await rename(temporary, mirrorFile); }
  catch (error) { await unlink(temporary).catch(() => {}); throw error; }
}

// Immediately record a newly published story into the local mirror so back-to-back runs
// (e.g., Tier-1 fast wire followed by Tier-2 broad sweep) see it without waiting on D1.
export async function recordPublished(story) {
  if (!story?.id && !story?.url) return;
  const entry = {
    id: story.id ?? story.external_id ?? story.url,
    title: story.title,
    summary: story.summary ?? '',
    source: story.source,
    url: story.url,
    published_at: story.published_at ?? new Date().toISOString(),
    received_at: story.received_at ?? new Date().toISOString(),
    priority: story.priority ?? 'normal',
    tags: story.tags ?? [],
  };
  await withFileLock(mirrorFile, async () => {
    const mirror = JSON.parse(await readFile(mirrorFile, 'utf8').catch(() => 'null')) ?? {};
    const stories = new Map((mirror.stories ?? []).map(item => [item.id, item]));
    stories.set(entry.id, entry);
    await writeMirror({ ...mirror, stories: [...stories.values()] });
  });
}

// The wire is mirrored on this host so the minute-by-minute dedupe pass reads local data. Each run asks D1 only for the last
// two hours of stories; a full resync every hour picks up retractions and late backfills.
export async function recent(hours, maxPages = 20) {
  const now = Date.now(), wanted = now - hours * 3600000;
  const mirror = JSON.parse(await readFile(mirrorFile, 'utf8').catch(() => 'null')) ?? {};
  const incremental = Number.isFinite(mirror.fullAt) && Number.isFinite(mirror.coveredFrom) && mirror.coveredFrom <= wanted && now - mirror.fullAt < FULL_SYNC_MS && now >= mirror.fullAt;
  const fetched = incremental
    ? await fetchStories(Math.max(wanted, now - OVERLAP_MS), maxPages)
    : await fetchStories(wanted, maxPages);
  return withFileLock(mirrorFile, async () => {
    const current = JSON.parse(await readFile(mirrorFile, 'utf8').catch(() => 'null')) ?? {};
    const stories = new Map((incremental ? current.stories ?? [] : []).map(story => [story.id, story]));
    for (const story of fetched) stories.set(story.id, story);
    // Preserve any locally-recorded stories from the last 5 minutes that D1 may not have returned yet.
    for (const story of current.stories ?? []) {
      if (!stories.has(story.id) && Date.parse(story.received_at ?? '') >= now - 5 * 60000) stories.set(story.id, story);
    }
    const state = incremental ? { ...current, stories: [...stories.values()] } : { fullAt: now, coveredFrom: wanted, stories: [...stories.values()] };
    const keep = state.stories.filter(story => Date.parse(story.published_at) >= wanted);
    await writeMirror({ ...state, stories: keep });
    return keep.sort((a, b) => (a.published_at < b.published_at ? 1 : -1));
  });
}
