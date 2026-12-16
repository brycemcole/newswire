import { duplicateMatches } from './headline-dedupe.mjs';

const defaultTrusted = new Set([
  'bloomberg', 'reuters', 'associated press', 'ap news', 'cnbc', 'financial times',
  'wall street journal', 'marketwatch', 'new york times', 'washington post',
  'bbc', 'cbs news', 'abc news', 'sky news', 'semafor', 'yahoo finance', 'seeking alpha',
  'federal reserve', 'bureau of economic analysis', 'european central bank', 'eia', 'sec',
]);

export function canonicalPublisher(name) {
  return String(name ?? '').replace(/^@/, '').trim().toLowerCase();
}

/**
 * Measures how many independent trusted publishers have reported the same event
 * within a rolling time window (default 10 minutes) relative to `now`.
 */
export function headlineVelocity(item, recentRaw, {
  windowMs = 10 * 60 * 1000,
  now = Date.now(),
  trusted = defaultTrusted,
} = {}) {
  const trustedSet = trusted instanceof Set
    ? trusted
    : new Set([...defaultTrusted, ...trusted.map(canonicalPublisher)]);
  const cutoff = now - windowMs;
  const pool = recentRaw.filter(other => {
    if (!other || other.x) return false;
    const seenAt = Date.parse(other.first_seen_at ?? '') || other.stamp;
    return Number.isFinite(seenAt) && seenAt >= cutoff && seenAt <= now + 60000
      && trustedSet.has(canonicalPublisher(other.publisher ?? other.source));
  });
  const matches = duplicateMatches(item, pool);
  const publishers = new Set();
  let earliestStamp = item.stamp;
  if (!item.x && trustedSet.has(canonicalPublisher(item.publisher ?? item.source))) {
    publishers.add(canonicalPublisher(item.publisher ?? item.source));
  }
  for (const { story } of matches) {
    const pub = canonicalPublisher(story.publisher ?? story.source);
    if (trustedSet.has(pub)) {
      publishers.add(pub);
      if (Number.isFinite(story.stamp) && story.stamp < earliestStamp) earliestStamp = story.stamp;
    }
  }
  return {
    count: publishers.size,
    publishers: [...publishers],
    earliestStamp,
    corroborated: publishers.size >= 2,
    highVelocity: publishers.size >= 3,
  };
}
