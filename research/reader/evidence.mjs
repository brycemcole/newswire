import { words } from '../../scripts/crawler/article/blocks.mjs';

function overlap(anchor, seen) {
  const unique = new Set(words(anchor).filter(w => w.length >= 4));
  let matches = 0;
  for (const w of unique) if (seen.has(w)) matches++;
  return matches / (unique.size || 1);
}

// All features are available from one unmodified score() result.
export function evidence({ doc, probs, first, second, picked }, body) {
  let expected = 0, hit = 0, count = 0, prose = 0, linked = 0, agreement = 0, peak = 0;
  const seen = new Set(), support = [];
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i], size = b.words.length, p = probs[i];
    peak = Math.max(peak, p);
    expected += p * size;
    if (!picked.has(i)) continue;
    hit += p * size;
    count += size;
    linked += size * b.density;
    agreement += size * Math.abs(first[i] - second[i]);
    if (b.para) {
      prose += size;
      // Limit a single prominent block's ability to stand in for corroborating paragraphs.
      support.push(Math.min(40, size) * Math.min(p, first[i], second[i]));
      for (const word of b.words) seen.add(word);
    }
  }
  const corroborated = support.reduce((s, v) => s + v, 0) - Math.max(0, ...support);
  return {
    length: Math.log1p(body.length), peak, expectedF1: 2 * hit / (count + expected || 1),
    certainty: hit / (count || 1), disagreement: agreement / (count || 1),
    prose: prose / (count || 1), links: linked / (count || 1), corroborated: Math.log1p(corroborated),
    title: overlap(doc.page.title, seen), summary: overlap(doc.page.description, seen),
  };
}
