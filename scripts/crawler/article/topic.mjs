import { hash, buckets } from './lexical.mjs';
import { words } from './blocks.mjs';

const names = [];
export const topicNames = () => names;
const reader = new Set(['you', 'your', 'yours']), writer = new Set(['i', 'my', 'me']), house = new Set(['we', 'our', 'us']);

// Numbers every distinct run of four words, so repeats can be counted without building strings.
function fourWordRuns(blocks) {
  const ids = new Map(), pairs = new Map(), runs = new Map(), count = [];
  const number = (map, key) => { let id = map.get(key); if (id === undefined) { id = map.size; map.set(key, id); } return id; };
  const found = blocks.map(({ words: w }) => {
    const word = w.map(x => number(ids, x)), pair = [], run = [];
    for (let k = 0; k + 2 <= word.length; k += 1) pair.push(number(pairs, word[k] * 2 ** 26 + word[k + 1]));
    for (let k = 0; k + 4 <= word.length; k += 1) { const id = number(runs, pair[k] * 2 ** 26 + pair[k + 2]); run.push(id); count[id] = (count[id] ?? 0) + 1; }
    return run;
  });
  return { found, count };
}

// How much a block shares its subject with the text already believed to be the article. rarity: how unusual each hashed word is.
export function topicRows({ page, blocks }, probs, rarity) {
  const n = blocks.length, core = new Float64Array(buckets), rest = new Float64Array(buckets), { found, count } = fourWordRuns(blocks);
  const items = blocks.map((b, i) => {
    const ids = [...new Set(b.words.slice(0, 80).map(hash))];
    let weight = 0, you = 0, me = 0, we = 0, copied = 0, sampled = 0;
    for (const id of ids) { core[id] += probs[i]; rest[id] += 1 - probs[i]; weight += rarity[id]; }
    for (const w of b.words) { if (reader.has(w)) you += 1; else if (writer.has(w)) me += 1; else if (house.has(w)) we += 1; }
    for (let k = 0; k + 4 <= Math.min(b.words.length, 60); k += 2) { sampled += 1; if (count[found[i][k]] > 1) copied += 1; }
    const size = b.words.length || 1;
    return { ids, weight, you: you / size, me: me / size, we: we / size, copied: sampled ? copied / sampled : 0 };
  });
  const title = [...new Set(words(page.title).map(hash))], titleWeight = title.reduce((sum, id) => sum + rarity[id], 0);
  const voice = { you: 0, me: 0, we: 0, mass: 1e-9 };
  items.forEach((x, i) => { const m = probs[i] * blocks[i].words.length; voice.you += x.you * m; voice.me += x.me * m; voice.we += x.we * m; voice.mass += m; });
  const cover = (x, test) => { let hit = 0; for (const id of x.ids) if (test(id)) hit += rarity[id]; return x.weight ? hit / x.weight : 0; };
  // shared words with the four blocks on either side, from where each word was last seen
  const seen = new Int32Array(buckets).fill(-9), before = [], after = [];
  for (let i = 0; i < n; i += 1) { before[i] = cover(items[i], id => i - seen[id] <= 4); for (const id of items[i].ids) seen[id] = i; }
  seen.fill(n + 9);
  for (let i = n - 1; i >= 0; i -= 1) { after[i] = cover(items[i], id => seen[id] - i <= 4); for (const id of items[i].ids) seen[id] = i; }
  const covers = items.map((x, i) => cover(x, id => core[id] - probs[i] > .5));
  return items.map((x, i) => {
    const row = [], own = new Set(x.ids), put = (name, value) => { if (names.length === row.length) names.push(name); row.push(Number.isFinite(value) ? value : 0); };
    put('rarity', x.ids.length ? x.weight / x.ids.length : 0);
    put('core_cover', covers[i]);
    put('core_cover3', cover(x, id => core[id] - probs[i] > 2.5));
    put('rest_cover', cover(x, id => rest[id] - (1 - probs[i]) > .5));
    put('before_cover', before[i]);
    put('after_cover', after[i]);
    put('title_rare', titleWeight ? title.reduce((sum, id) => sum + (own.has(id) ? rarity[id] : 0), 0) / titleWeight : 0);
    put('copied', x.copied);
    put('you', x.you); put('me', x.me); put('we', x.we);
    put('page_you', voice.you / voice.mass); put('page_me', voice.me / voice.mass); put('page_we', voice.we / voice.mass);
    let sum = 0, size = 0;
    for (let k = Math.max(0, i - 3); k <= Math.min(n - 1, i + 3); k += 1) { sum += covers[k] * blocks[k].chars; size += blocks[k].chars; }
    put('core_cover_near', sum / size);
    return row;
  });
}
