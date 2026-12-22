import { featureNames } from './blocks.mjs';
import { topicNames } from './topic.mjs';

const cuts = [.05, .1, .2, .3, .4, .5, .6, .7, .8, .9, .95].map(Math.fround);
const columns = ['density', 'para', 'text', 'class', 'since_comment', 'since_related', 'since_end', 'card_peers', 'best_in', 'in_article', 'talk'], topical = ['core_cover', 'copied', 'you'];

// The block set with the highest expected word F1, given each block's probability.
export function select(probs, sizes) {
  const order = Array.from(probs, (_, i) => i).sort((a, b) => probs[b] - probs[a] || a - b);
  let expected = 0, hit = 0, taken = 0, best = -1, cut = 0;
  for (const i of order) expected += probs[i] * sizes[i];
  order.forEach((i, k) => { hit += probs[i] * sizes[i]; taken += sizes[i]; const f = 2 * hit / (taken + expected + 1e-9); if (f > best) { best = f; cut = k; } });
  const mask = new Uint8Array(probs.length);
  for (let k = 0; k <= cut; k += 1) mask[order[k]] = 1;
  return mask;
}

function candidates(p, pn, s) {
  const n = p.length, base = select(p, s), out = [base, select(p.map((v, i) => (v + pn[i]) / 2), s), ...cuts.map(t => Uint8Array.from(p, v => (v >= t ? 1 : 0)))];
  const at = [];
  base.forEach((v, i) => { if (v) at.push(i); });
  out.push(Uint8Array.from(p, (v, i) => (i >= at[0] && i <= at.at(-1) && v >= Math.fround(.03) ? 1 : 0)));
  const jumps = at.slice(1).map((to, k) => { let words = 0; for (let i = at[k] + 1; i < to; i += 1) words += s[i]; return { from: at[k], to, words }; });
  for (const { from, to, words } of jumps.sort((a, b) => b.words - a.words).slice(0, 3)) {
    if (words > 0) out.push(base.map((v, i) => (v && i <= from ? 1 : 0)), base.map((v, i) => (v && i >= to ? 1 : 0)));
  }
  const seen = new Set();
  return out.filter(m => { const key = m.join(''); if (!key.includes('1') || seen.has(key)) return false; seen.add(key); return n > 0; });
}

// Every candidate extraction of a page, with one row of measurements each.
export function describe(rows, topic, blocks, p1, pn, p, s) {
  const names = featureNames(), offset = rows[0].length - names.length, n = p.length;
  const read = columns.map(k => (k === 'text' ? i => rows[i][0] : k === 'class' ? i => rows[i][1] : k === 'para' ? i => (blocks[i].para ? 1 : 0)
    : (c => (k.startsWith('since_') ? i => (rows[i][c] < 9999 ? 1 : 0) : i => rows[i][c]))(offset + names.indexOf(k))));
  const extra = topical.map(k => topicNames().indexOf(k)), E = Array.from({ length: n }, (_, i) => [...read.map(f => f(i)), ...extra.map(c => topic[i][c])]);
  const sum = f => { let t = 0; for (let i = 0; i < n; i += 1) t += f(i); return t; };
  const total = sum(i => s[i]), gold = sum(i => p[i] * s[i]), core = Uint8Array.from(p, v => (v >= Math.fround(.9) ? 1 : 0)), lastCore = core.lastIndexOf(1);
  const high = Math.fround(.2), low = Math.fround(.8);
  const page = [Math.log1p(total), n, gold / total, Math.max(...p), sum(i => (p[i] > high && p[i] < low ? s[i] : 0)) / (gold + 1), sum(i => (core[i] ? s[i] : 0)) / (gold + 1),
    sum(i => Math.abs(p[i] - pn[i]) * s[i]) / (gold + 1), sum(i => Math.abs(p[i] - p1[i]) * s[i]) / (gold + 1)];
  const group = inside => {
    let w = 0, count = 0, a = 0, b = 0, c = 0, late = 0;
    const mean = new Array(columns.length + topical.length).fill(0);
    for (let i = 0; i < n; i += 1) {
      if (!inside(i)) continue;
      w += s[i]; count += 1; a += p[i] * s[i]; b += p1[i] * s[i]; c += pn[i] * s[i];
      if (i > lastCore) late += s[i];
      for (let k = 0; k < mean.length; k += 1) mean[k] += E[i][k] * s[i];
    }
    return w ? [w / (gold + 1), count, a / w, b / w, c / w, ...mean.map(v => v / w), late / w] : [0, 0, ...new Array(4 + mean.length).fill(-1)];
  };
  const masses = [p, p1, pn].map(q => sum(i => q[i] * s[i]));
  const expected = m => [p, p1, pn].map((q, k) => 2 * sum(i => (m[i] ? q[i] * s[i] : 0)) / (sum(i => (m[i] ? s[i] : 0)) + masses[k] + 1e-9));
  const sets = candidates(p, pn, s), first = sets[0], top = expected(first)[0], firstWords = sum(i => (first[i] ? s[i] : 0));
  return { sets, rows: sets.map(m => {
    const words = sum(i => (m[i] ? s[i] : 0)), a = m.indexOf(1), b = m.lastIndexOf(1), f = expected(m);
    let span = 0, least = 1, most = 0;
    for (let i = 0; i < n; i += 1) { if (i >= a && i <= b) span += s[i]; if (m[i]) least = Math.min(least, p[i]); else most = Math.max(most, p[i]); }
    return [...page, ...f, f[0] - top, words / (gold + 1), words / (firstWords + 1), Math.log1p(words), words / (span + 1), least, most, a / n, b / n,
      ...group(i => m[i] && !core[i]), ...group(i => !m[i] && p[i] > Math.fround(.05)), ...group(i => m[i] && !first[i]), ...group(i => first[i] && !m[i])];
  }) };
}
