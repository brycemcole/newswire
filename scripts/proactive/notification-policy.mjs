// Relevance scores and keyword-based thesis/filing changes belong in the feed.
// Only an upcoming, evidence-backed draft the owner can review earns a push.
const HOUR_MS = 3_600_000;

export function depositReviewNotification({ draft, nextDate, stories, forced = false, nowMs = Date.now() }) {
  if (forced || !draft || !/^(\d{4})-(\d{2})-(01|15)$/.test(nextDate ?? '') ||
      draft.deposit_date !== nextDate || !draft.id || !draft.symbol ||
      typeof draft.thesis_case !== 'string' || !draft.thesis_case.trim() ||
      !Array.isArray(draft.story_ids)) return null;

  const depositTime = Date.parse(`${nextDate}T12:00:00Z`);
  if (!Number.isFinite(depositTime) || depositTime < nowMs || depositTime - nowMs > 48 * HOUR_MS) return null;

  const evidence = stories.find(story => {
    if (!story?.id || !draft.story_ids.includes(story.id) || String(story.id).startsWith('arch_') ||
        typeof story.title !== 'string' || !story.title.trim() ||
        typeof story.source !== 'string' || !story.source.trim() || story.source.startsWith('@')) return false;
    const published = Date.parse(story.published_at);
    if (!Number.isFinite(published) || published > nowMs || nowMs - published > 6 * HOUR_MS) return false;
    try { return new URL(story.url).protocol === 'https:'; } catch { return false; }
  });
  if (!evidence) return null;

  const symbol = String(draft.symbol);
  return {
    id: draft.id,
    url: evidence.url,
    symbol,
    alert: {
      title: `Review your $10 draft · ${symbol}`,
      subtitle: `For ${nextDate} · no order placed`,
      body: `${evidence.source}: ${evidence.title}`.slice(0, 220),
    },
  };
}
