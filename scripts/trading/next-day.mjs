#!/usr/bin/env node
// Saves next-session forecasts before the outcome is known and scores the ones whose close has arrived.
// newswire-next-day.timer runs it after the close and before the open; repeats never overwrite a saved forecast.
//   node scripts/trading/next-day.mjs [--symbols=NVDA,AAPL]
// newswire-next-day-learn.timer runs it with --learn every five minutes, to learn from each finished hour and closed session.
import { token } from '../monitor/publish.mjs';

const origin = (process.env.NEWSWIRE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const symbols = process.argv.find((a) => a.startsWith('--symbols='))?.split('=')[1]?.split(',').map((s) => s.trim()).filter(Boolean);
const headers = { Authorization: `Bearer ${process.env.WRITER_TOKEN?.trim() || await token()}`, 'Content-Type': 'application/json' };

async function api(path, body) {
  const res = await fetch(`${origin}${path}`, { headers, method: body ? 'POST' : 'GET', ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(150000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

try {
  if (process.argv.includes('--learn')) {
    const { lessons, reactions } = await api('/v1/trading/next-day/learn', {});
    const hours = Math.max(0, ...Object.values(lessons));
    if (hours || reactions.stories || reactions.waiting) console.log(`[next-day] learned from ${hours} new hours and ${reactions.stories} stories, ${reactions.waiting} stocks waiting`);
    process.exit(0);
  }
  const run = await api('/v1/trading/next-day/run', symbols ? { symbols } : {});
  console.log(`[next-day] ${run.phase} for ${run.target_session}: saved ${run.saved.length}, skipped ${run.skipped.length}, scored ${run.settled.settled}, waiting ${run.settled.waiting}`);
  for (const s of run.skipped.filter((s) => s.reason !== 'Already saved')) console.log(`  ${s.symbol}: ${s.reason}`);
  const { all, judgeable, minimum_sessions } = await api('/v1/trading/next-day/scorecard');
  if (all.forecasts) console.log(`[next-day] ${all.forecasts} scored over ${all.sessions} sessions${judgeable ? '' : ` (${minimum_sessions} needed to judge)`}: ${(all.coverage * 100).toFixed(0)}% inside the 80% range, average miss ${all.average_miss_pct}% vs ${all.average_miss_no_change_pct}% for no change`);
} catch (error) {
  console.error('[next-day] failed:', error instanceof Error ? error.message : error);
  process.exit(1);
}
