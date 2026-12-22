export const buckets = 32768;

export function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  h ^= h >>> 15;
  return (h >>> 0) % buckets;
}

// Hashed words of a block, and hashed class/id words of the elements around it.
export function tokens(b) {
  const w = b.words, text = new Set(), near = new Set();
  const size = w.length < 3 ? 's' : w.length < 8 ? 'm' : w.length < 25 ? 'l' : 'x';
  for (const x of w.slice(0, 40)) text.add(hash(/^\d+$/.test(x) ? `#${x.length}` : x));
  for (let i = 0; i < Math.min(w.length - 1, 12); i += 1) text.add(hash(`${w[i]} ${w[i + 1]}`));
  text.add(hash(`^${size} ${w[0] ?? ''}`));
  text.add(hash(`$${size}`));
  if (w.length < 8) text.add(hash(`=${w.join(' ')}`));
  let e = b.node;
  for (let k = 0; e?.parent && k < 5; e = e.parent, k += 1) {
    const level = k < 2 ? 'a' : 'b';
    near.add(hash(`${level}<${e.tag}`));
    const parts = e.key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/);
    for (const x of new Set(parts)) if (x.length > 1 && x.length < 24) near.add(hash(`${level}.${x}`));
  }
  return [[...text], [...near]];
}

const names = [];
export const lexicalNames = () => names;

// scores: per block [text, class] log-odds from the linear models.
export function lexicalRows({ blocks }, rows, scores) {
  const groups = new Map(), parents = new Map(), n = blocks.length;
  const tally = (map, key, s, c) => {
    const g = map.get(key) ?? [0, 0, 0];
    g[0] += s[0] * c; g[1] += s[1] * c; g[2] += c;
    map.set(key, g);
  };
  blocks.forEach((b, i) => { tally(groups, b.signature, scores[i], b.chars); tally(parents, b.node.parent, scores[i], b.chars); });
  return rows.map((base, i) => {
    const row = [], b = blocks[i];
    const put = (name, value) => { if (names.length === row.length) names.push(name); row.push(Number.isFinite(value) ? value : 0); };
    put('text', scores[i][0]);
    put('class', scores[i][1]);
    put('text_class', scores[i][0] + scores[i][1]);
    for (const d of [-3, -2, -1, 1, 2, 3]) put(`text${d}`, scores[i + d]?.[0] ?? -9);
    for (const d of [-1, 1]) put(`class${d}`, scores[i + d]?.[1] ?? -9);
    const g = groups.get(b.signature), q = parents.get(b.node.parent);
    put('group_text', g[0] / g[2]);
    put('parent_text', q[0] / q[2]);
    put('parent_class', q[1] / q[2]);
    let a = 0, c = 0;
    for (let k = Math.max(0, i - 4); k <= Math.min(n - 1, i + 4); k += 1) { a += scores[k][0] * blocks[k].chars; c += blocks[k].chars; }
    put('win_text', a / c);
    for (const v of base) row.push(v);
    return row;
  });
}
