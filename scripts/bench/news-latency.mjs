import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ask, classifierIdentity } from '../monitor/jev.mjs';
import { acceptedTopic, classificationText, detailFor, detailQuestions, topicQuestion } from '../monitor/rules/headlines.mjs';
import { headlineVelocity } from '../monitor/headline-velocity.mjs';
import { pickAlert } from '../monitor/alert-review.mjs';

const archiveFile = process.argv.find(a => a.startsWith('--archive='))?.slice(10)
  ?? join(homedir(), '.config', 'newswire', 'raw-headlines.json');
const minConf = 0.7;

// Baseline (pre-fix) topic + priority definitions for apples-to-apples A/B replay.
const oldCriteria = { ...topicQuestion.topic.criteria };
delete oldCriteria['major-breaking'];
oldCriteria['executive-moves'] = 'A CEO, CFO, COO, CTO, president, or chair of a notable public or large private business being appointed, resigning, or ousted. Not sports clubs, teams, or athletes.';
const oldTopicQuestion = { topic: { ...topicQuestion.topic, criteria: oldCriteria } };

const oldPriorityCriteria = {
  ...detailQuestions.priority.criteria,
  breaking: 'Major, fast-moving news a New York-based US markets trader would want an immediate phone alert for: a market crash or circuit breaker, a Fed or US Treasury decision, major US economic data, a major war escalation with a concrete material economic or supply risk, a landmark US ruling with material financial consequences, or an event moving US stocks, Treasury yields, the dollar or oil right now. Routine military or diplomatic updates never qualify merely because they concern the US, NATO, Israel, Iran, Russia/Ukraine or China/Taiwan.',
};
const oldDetailFor = (item, topicChoice) => {
  const base = detailFor(item, topicChoice);
  return { ...base, priority: { ...base.priority, criteria: oldPriorityCriteria } };
};

// Old alert cadence: urgent (8) and breaking (10) push, with a hard 1-hour lockout on all pushes.
function oldPickAlert(story, last, now) {
  const imp = story.priority === 'breaking' ? 10 : story.priority === 'urgent' ? 8 : 0;
  if (imp < 8) return null;
  if (last && now - Date.parse(last.at) < 3600000) return null;
  if (last && now - Date.parse(last.at) < 86400000 && imp < last.importance) return null;
  return story;
}

async function classifyWith(item, tq, df) {
  const text = classificationText(item);
  const { topic } = await ask(text, tq);
  const onTopic = topic.confidence >= minConf && topic.choice !== 'off-topic';
  const answers = { topic, ...(onTopic ? await ask(text, df(item, topic.choice)) : {}) };
  const accepted = acceptedTopic(answers, { x: item.x, minimum: minConf });
  const priority = accepted
    ? (answers.format?.choice === 'feature' ? 'normal'
      : answers.priority?.confidence >= minConf ? answers.priority.choice
      : accepted === 'major-breaking' ? 'breaking' : 'normal')
    : null;
  return { topic: accepted, rawTopic: topic.choice, topicConf: topic.confidence, format: answers.format?.choice ?? null, priority, significance: answers.significance?.choice ?? null };
}

async function main() {
  const raw = JSON.parse(await readFile(archiveFile, 'utf8'));
  const records = Object.values(raw).filter(r => r && r.title && r.first_seen_at);

  // 1. Real breaking event replay: first 6 Buffett death headlines from Dec 1, 2026 (23:00Z+)
  const buffett = records
    .filter(r => /buffett/i.test(r.title) && /die|dies|died|passed away|dead/i.test(r.title) && Date.parse(r.first_seen_at) >= Date.parse('2026-12-01T23:00:00Z'))
    .sort((a, b) => Date.parse(a.first_seen_at) - Date.parse(b.first_seen_at));
  const seenPubs = new Set();
  const buffettSample = [];
  for (const item of buffett) {
    const key = `${item.publisher}:${item.title.slice(0, 40)}`;
    if (seenPubs.has(key)) continue;
    seenPubs.add(key);
    buffettSample.push(item);
    if (buffettSample.length >= 6) break;
  }

  // 2. Real non-breaking / routine / noise sample from the 2 hours prior (21:00Z - 23:00Z)
  const noisePool = records
    .filter(r => !/buffett/i.test(r.title) && !r.x && Date.parse(r.first_seen_at) >= Date.parse('2026-12-01T21:00:00Z') && Date.parse(r.first_seen_at) < Date.parse('2026-12-01T23:00:00Z'))
    .sort((a, b) => Date.parse(a.first_seen_at) - Date.parse(b.first_seen_at));
  const step = Math.max(1, Math.floor(noisePool.length / 15));
  const noiseSample = noisePool.filter((_, idx) => idx % step === 0).slice(0, 15);

  // Include the actual ExxonMobil guidance story that locked out pushes at 23:08Z
  const exxon = records.find(r => /ExxonMobil provides 2027 guidance/i.test(r.title));
  if (exxon) noiseSample.unshift(exxon);

  const eventOriginMs = buffettSample.length ? Math.min(...buffettSample.map(x => x.stamp)) : Date.now();
  const baselineResults = [];
  const candidateResults = [];

  for (const item of buffettSample) {
    const [base, cand] = await Promise.all([
      classifyWith(item, oldTopicQuestion, oldDetailFor),
      classifyWith(item, topicQuestion, detailFor),
    ]);
    const now = Date.parse(item.first_seen_at);
    const vel = headlineVelocity(item, records, { now });
    let candPriority = cand.priority;
    if (cand.topic && !item.x && cand.format === 'news' && cand.significance !== 'routine-company-update' && vel.highVelocity && candPriority === 'urgent') {
      candPriority = 'breaking';
    }
    baselineResults.push({ publisher: item.publisher, title: item.title.slice(0, 75), seen_after_s: Math.round((now - eventOriginMs) / 1000), ...base });
    candidateResults.push({ publisher: item.publisher, title: item.title.slice(0, 75), seen_after_s: Math.round((now - eventOriginMs) / 1000), velocity: vel.count, ...cand, priority: candPriority });
  }

  // Simulate push cadence on the breaking event with a prior urgent alert at 23:08:18Z (ExxonMobil)
  const priorUrgent = { at: '2026-12-01T23:08:18.345Z', importance: 8, title: 'ExxonMobil provides 2027 guidance and reaffirms 2030 plans' };
  let baseLast = null, candLast = null;
  let basePushes = 0, candPushes = 0;
  let baseFirstPublishS = null, candFirstPublishS = null;
  let baseFirstPushS = null, candFirstPushS = null;

  for (let i = 0; i < buffettSample.length; i++) {
    const now = Date.parse(buffettSample[i].first_seen_at);
    const b = baselineResults[i], c = candidateResults[i];
    if (now >= Date.parse(priorUrgent.at) && !baseLast) baseLast = priorUrgent;
    if (b.topic && baseFirstPublishS === null) baseFirstPublishS = b.seen_after_s;
    if (c.topic && candFirstPublishS === null) candFirstPublishS = c.seen_after_s;
    if (b.topic && oldPickAlert({ priority: b.priority, title: b.title }, baseLast, now)) {
      basePushes += 1;
      if (baseFirstPushS === null) baseFirstPushS = b.seen_after_s;
      baseLast = { at: new Date(now).toISOString(), importance: b.priority === 'breaking' ? 10 : 8, title: b.title };
    }
    if (c.topic && pickAlert([{ id: `c${i}`, priority: c.priority, title: c.title }], candLast, now)) {
      candPushes += 1;
      if (candFirstPushS === null) candFirstPushS = c.seen_after_s;
      candLast = { at: new Date(now).toISOString(), importance: c.priority === 'breaking' ? 10 : 8, title: c.title };
    }
  }

  // Evaluate noise/routine sample for push spam and false positives
  let baseNoiseAccepted = 0, candNoiseAccepted = 0;
  let baseNoisePushes = 0, candNoisePushes = 0;
  const noisePushedCand = [];
  for (const item of noiseSample) {
    const [base, cand] = await Promise.all([
      classifyWith(item, oldTopicQuestion, oldDetailFor),
      classifyWith(item, topicQuestion, detailFor),
    ]);
    if (base.topic) baseNoiseAccepted += 1;
    if (cand.topic) candNoiseAccepted += 1;
    if (base.topic && (base.priority === 'breaking' || base.priority === 'urgent')) baseNoisePushes += 1;
    if (cand.topic && cand.priority === 'breaking') {
      candNoisePushes += 1;
      noisePushedCand.push({ publisher: item.publisher, topic: cand.topic, title: item.title });
    }
  }

  console.log(JSON.stringify({
    classifier: classifierIdentity,
    breaking_event: {
      sample_size: buffettSample.length,
      baseline: { first_publish_s: baseFirstPublishS, first_push_s: baseFirstPushS, pushes: basePushes, accepted: baselineResults.filter(r => r.topic).length, details: baselineResults },
      candidate: { first_publish_s: candFirstPublishS, first_push_s: candFirstPushS, pushes: candPushes, accepted: candidateResults.filter(r => r.topic).length, details: candidateResults },
    },
    noise_sample: {
      sample_size: noiseSample.length,
      baseline: { accepted: baseNoiseAccepted, push_eligible: baseNoisePushes },
      candidate: { accepted: candNoiseAccepted, push_eligible: candNoisePushes, pushed: noisePushedCand },
    },
  }, null, 2));
}

main().catch(error => { console.error(error); process.exit(1); });
