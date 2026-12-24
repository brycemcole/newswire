import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ask, classifierIdentity } from './jev.mjs';
import { patchStory, token } from './publish.mjs';
import { canonicalUrl, exactDuplicate, nearIdentical } from './headline-dedupe.mjs';
import { prefiltered, watchlistSignal } from './rules/headlines.mjs';
import { appendEvidence, readEvidence, withFileLock, writeJSONAtomically } from './evidence-store.mjs';
import { impactQuestions } from './impact-questions.mjs';
import { createHash } from 'node:crypto';

export { impactQuestions };

const config = join(homedir(), '.config', 'newswire');
const archiveFile = join(config, 'raw-headlines.json');
const verdictFile = join(config, 'impact-verdicts.json');
const headlineVerdictFile = join(config, 'headlines-verdicts.json');
const mirrorFile = join(config, 'story-mirror.json');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const origin = process.env.NEWSWIRE_URL ?? 'https://bryce-newswire.bryce-e19.workers.dev';
// Culture, local and lab-blog feeds never move the broad market; skipping them saves classifier calls.
const skipPublishers = /^(defector|aftermath|hell gate|flaming hydra|range media|the verge|404 media|hugging face|mistral|google deepmind|google ai blog|openai news|meta newsroom)/i;
const marketImpactTopics = new Set(['major-breaking', 'geopolitical-security', 'us-market-movers', 'company-outlook', 'credit-and-banking', 'tariffs', 'results', 'market-analysis', 'layoffs', 'dealmaking', 'ai-and-antitrust']);
// Price-recap and stock-pick clickbait never produces a forward broad-market impact.
const nonMovingFiller = /^(?:why .{1,60} stock (?:is|was) (?:up|down|moving|sliding|soaring|jumping|falling|surging)|here'?s why .{1,60} stock|\d+\s+(?:stocks?|reasons?|things?)\s+to\b)|\b(?:stock(?:s)? to (?:buy|watch|avoid)|should you buy)\b/i;

function headlineVerdictKey(item) {
  const publisher = String(item.publisher ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'feed';
  return `headlines:${publisher}:${createHash('sha256').update(String(item.guid ?? item.url)).digest('hex').slice(0, 24)}`;
}

export function impactQueuePriority(item, verdicts = {}) {
  const significance = verdicts[headlineVerdictKey(item)]?.significance;
  return significance === 'systemic-event' ? 0 : significance === 'material-company-event' ? 1 : significance === 'routine-company-update' ? 3 : 2;
}

export function impactPrefiltered(item, headlineVerdicts = {}) {
  if (prefiltered(item) || skipPublishers.test(item.publisher)) return true;
  const hv = headlineVerdicts[headlineVerdictKey(item)];
  if (hv) {
    if (!hv.topic || hv.significance === 'routine-company-update') return true;
    if (hv.format === 'feature' && hv.topic !== 'market-analysis') return true;
    if (!marketImpactTopics.has(hv.topic) && hv.significance !== 'systemic-event' && hv.priority !== 'breaking') return true;
    return false;
  }
  const text = `${item.title ?? ''} ${(item.summary ?? '').slice(0, 300)}`;
  return !watchlistSignal.test(text) || nonMovingFiller.test(item.title ?? '');
}

function validAnswer(answer, question) {
  return Boolean(answer && Object.hasOwn(question.criteria, answer.choice) && Number.isFinite(answer.confidence) && answer.confidence >= 0 && answer.confidence <= 1);
}

export async function classifyImpacts(options = {}) {
  return withFileLock(`${options.verdictFile ?? verdictFile}.processing`, () => classifyBatch(options));
}

async function classifyBatch({ limit = 25, maxAge = 48, now = Date.now(), post = true, archiveFile: archivePath = archiveFile, verdictFile: verdictPath = verdictFile, headlineVerdictFile: headlinePath = headlineVerdictFile, evidenceFile = `${archivePath}.evidence.jsonl`, classify = ask, deliver = null } = {}) {
  const archive = JSON.parse(await readFile(archivePath, 'utf8').catch(() => '{}'));
  const classifierVersion = createHash('sha256').update(JSON.stringify({ classifierIdentity, questions: impactQuestions })).digest('hex').slice(0, 12);
  const durable = new Map();
  const verdicts = JSON.parse(await readFile(verdictPath, 'utf8').catch(() => '{}'));
  const headlineVerdicts = JSON.parse(await readFile(headlinePath, 'utf8').catch(() => '{}'));
  const archiveEntries = Object.entries(archive);
  const durableEvents = await readEvidence(evidenceFile, { type: 'impact_classification', classifierVersion, ids: archiveEntries.map(([id]) => id) });
  for (const event of durableEvents) durable.set(event.id, event);
  for (const [id, event] of durable) {
    if (event.status === 'failure' || event.status === 'dead_letter') verdicts[id] = { at: event.classified_at, status: event.status, attempts: event.attempts ?? 1, retry_at: event.retry_at, classifier_version: classifierVersion };
    else verdicts[id] = { ...event.verdict, at: event.classified_at, status: event.status, classifier_version: event.classifier_version };
  }
  const seen = Object.values(verdicts).filter(v => v.title);
  const unclassified = ([id]) => !verdicts[id] || verdicts[id].classifier_version !== classifierVersion || verdicts[id].status === 'failure';
  const publicationCutoff = now - maxAge * 3600000;
  const eligible = Object.entries(archive).filter(([, item]) => Number.isFinite(item.stamp) && item.stamp <= now && item.stamp >= publicationCutoff);
  const waiting = eligible.filter(unclassified);
  const candidates = waiting.filter(([id]) => !verdicts[id]?.retry_at || Date.parse(verdicts[id].retry_at) <= now)
    .sort((a, b) => impactQueuePriority(a[1], headlineVerdicts) - impactQueuePriority(b[1], headlineVerdicts)
      || Date.parse(a[1].first_seen_at) - Date.parse(b[1].first_seen_at) || a[1].stamp - b[1].stamp);
  const expiredIds = Object.entries(archive).filter(([id, item]) => unclassified([id, item]) && Number.isFinite(item.stamp) && item.stamp < publicationCutoff).map(([id]) => id);
  const expired = expiredIds.length;
  const pending = candidates.slice(0, Math.max(limit * 4, 0));
  const failures = [], classifications = [];
  let calls = 0, skipped = 0, copies = 0, resolved = 0, consecutiveFailures = 0;
  for (const [id, item] of pending) {
    let classifiedAt = new Date().toISOString();
    if (impactPrefiltered(item, headlineVerdicts)) {
      const event = { type: 'impact_classification', id, status: 'skipped', classified_at: classifiedAt, classifier_version: classifierVersion, verdict: { at: classifiedAt, skip: true } };
      classifications.push(event); verdicts[id] = { ...event.verdict, status: event.status, classifier_version: classifierVersion }; skipped += 1; resolved += 1; continue;
    }
    if (seen.some(v => nearIdentical(item, v))) {
      const event = { type: 'impact_classification', id, status: 'duplicate', classified_at: classifiedAt, classifier_version: classifierVersion, verdict: { at: classifiedAt, copy: true } };
      classifications.push(event); verdicts[id] = { ...event.verdict, status: event.status, classifier_version: classifierVersion }; copies += 1; resolved += 1; continue;
    }
    if (calls >= limit) break;
    calls += 1;
    try {
      const text = `${item.title}\n${(item.summary ?? '').slice(0, 300)}`.trim();
      const marketAnswers = await classify(text, { market: impactQuestions.market });
      if (!validAnswer(marketAnswers?.market, impactQuestions.market)) throw new Error('Invalid impact classification');
      // An unsure market call counts as no effect; skip channel/size when neutral.
      const direction = marketAnswers.market.confidence < 0.5 ? 0 : marketAnswers.market.choice === 'lower' ? -1 : marketAnswers.market.choice === 'higher' ? 1 : 0;
      let channel = null, size = null, confidence = Math.round(marketAnswers.market.confidence * 100) / 100;
      if (direction !== 0) {
        const detailAnswers = validAnswer(marketAnswers?.channel, impactQuestions.channel) && validAnswer(marketAnswers?.size, impactQuestions.size)
          ? marketAnswers
          : await classify(text, { channel: impactQuestions.channel, size: impactQuestions.size });
        if (!validAnswer(detailAnswers?.channel, impactQuestions.channel) || !validAnswer(detailAnswers?.size, impactQuestions.size)) throw new Error('Invalid impact classification');
        channel = detailAnswers.channel.choice;
        size = detailAnswers.size.choice;
        confidence = Math.round(Math.min(marketAnswers.market.confidence, detailAnswers.channel.confidence) * 100) / 100;
      }
      classifiedAt = new Date().toISOString();
      const verdict = { at: classifiedAt, title: item.title, summary: item.summary ?? '', direction, channel, size, confidence };
      const event = { type: 'impact_classification', id, status: direction ? 'classified' : 'neutral', classified_at: classifiedAt, classifier_version: classifierVersion, verdict };
      classifications.push(event); verdicts[id] = { ...verdict, status: event.status, classifier_version: classifierVersion };
      seen.push(verdict);
      resolved += 1;
      consecutiveFailures = 0;
    } catch (error) {
      failures.push(`impacts: ${error.message}`);
      classifiedAt = new Date().toISOString();
      const attempts = (verdicts[id]?.attempts ?? 0) + 1;
      const event = { type: 'impact_classification', id, status: attempts >= 3 ? 'dead_letter' : 'failure', attempts,
        retry_at: new Date(now + 60000 * 2 ** (attempts - 1)).toISOString(), classified_at: classifiedAt,
        classifier_version: classifierVersion, error: 'Impact classification failed' };
      classifications.push(event);
      verdicts[id] = { at: classifiedAt, status: event.status, attempts, retry_at: event.retry_at, classifier_version: classifierVersion };
      consecutiveFailures += 1;
      if (consecutiveFailures >= 2) break;
      continue;
    }
  }
  await appendEvidence(evidenceFile, classifications);

  const latestClassifications = await readEvidence(evidenceFile, { type: 'impact_classification', classifierVersion, ids: archiveEntries.map(([id]) => id) });
  const deliveries = new Map((await readEvidence(evidenceFile, { type: 'impact_delivery', ids: latestClassifications.map(event => event.id) })).map(event => [event.id, event.status]));
  const impacts = [...latestClassifications].filter(event => event.status === 'classified' && deliveries.get(event.id) !== 'posted')
    .map(event => {
      const item = archive[event.id], verdict = event.verdict;
      if (!item || !verdict?.direction) return null;
      return { id: event.id, title: verdict.title.slice(0, 300), source: item.publisher.slice(0, 100), url: item.url, published_at: new Date(item.stamp).toISOString(),
        received_at: item.first_seen_at, classified_at: event.classified_at, classifier_version: event.classifier_version,
        direction: verdict.direction, channel: verdict.channel, size: verdict.size, confidence: verdict.confidence };
    }).filter(Boolean);
  let posted = 0;
  if (post && impacts.length) {
    for (let i = 0; i < impacts.length; i += 100) {
      const batch = impacts.slice(i, i + 100);
      try {
        const response = deliver ? await deliver(batch) : await fetch(new URL('/v1/market-pulse/impacts', origin), { method: 'POST', headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ impacts: batch }), signal: AbortSignal.timeout(20000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await appendEvidence(evidenceFile, batch.map(impact => ({ type: 'impact_delivery', id: impact.id, status: 'posted', delivered_at: new Date().toISOString() })));
        posted += batch.length;
      } catch (error) {
        failures.push(`impacts post: ${error.message}`);
        await appendEvidence(evidenceFile, batch.map(impact => ({ type: 'impact_delivery', id: impact.id, status: 'failed', attempted_at: new Date().toISOString(), error: String(error.message ?? error).slice(0, 500) })));
        break;
      }
    }
  }
  if (post && !deliver && classifications.length) {
    const mirror = JSON.parse(await readFile(mirrorFile, 'utf8').catch(() => 'null'));
    const stories = Array.isArray(mirror?.stories) ? mirror.stories : [];
    for (const event of classifications) {
      if (event.status !== 'classified' && !(event.status === 'neutral' && (event.verdict?.confidence ?? 0) >= 0.75)) continue;
      const item = archive[event.id];
      if (!item) continue;
      const link = canonicalUrl(item.url);
      const story = stories.find(s => uuid.test(String(s.id ?? '')) && ((link && canonicalUrl(s.url) === link) || exactDuplicate(item, s)));
      if (!story) continue;
      const currentTags = Array.isArray(story.tags) ? story.tags : [];
      const tag = event.status === 'classified' ? 'market-moving' : 'low-market-impact';
      const opposite = event.status === 'classified' ? 'low-market-impact' : 'market-moving';
      const nextTags = [...new Set([...currentTags.filter(t => t !== opposite), tag])].slice(0, 20);
      const downgrade = event.status === 'neutral' && story.priority === 'breaking';
      if (!downgrade && nextTags.length === currentTags.length && nextTags.every((t, i) => t === currentTags[i])) continue;
      await patchStory(story.id, { ...(downgrade ? { priority: 'normal' } : {}), tags: nextTags }).catch(error => failures.push(`impacts reconcile: ${error.message}`));
    }
  }
  const kept = Object.fromEntries(Object.entries(verdicts).filter(([, v]) => Date.parse(v.at) >= now - 7 * 86400000));
  await writeJSONAtomically(verdictPath, kept);
  return { calls, skipped, copies, moving: impacts.length, posted, backlog: Math.max(0, waiting.length - resolved - classifications.filter(e => e.status === 'dead_letter').length), expired, dead_letters: Object.values(verdicts).filter(v => v.status === 'dead_letter').length, failures };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = name => Number(process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1]);
  console.log(JSON.stringify(await classifyImpacts({ limit: arg('limit') || 25, maxAge: arg('max-age') || 48, post: !process.argv.includes('--dry-run') }), null, 2));
}
