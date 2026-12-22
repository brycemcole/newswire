import { loadModel, score } from './model.mjs';

const file = async name => new Uint8Array(await (await fetch(new URL(name, import.meta.url))).arrayBuffer());
const model = Promise.all([file('./model.bin'), file('./kernel.wasm')]).then(([bytes, kernel]) => loadModel(bytes, kernel));

const above = (node, tag, reach) => {
  for (let e = node, k = 0; e && k <= reach; e = e.parent, k += 1) if (e.tag === tag) return e;
  return null;
};

// The article as the reader shows it: no headline, bullets on list items, and one line per table row.
export async function paragraphs(html) {
  const { doc, picked } = score(html, await model), title = doc.page.title, items = new Set(), lines = [];
  let row = null;
  doc.blocks.forEach(({ node, text }, i) => {
    if (!picked.has(i) || above(node, 'h1', Infinity) || (/^h\d$/.test(node.tag) && text.length > 20 && title.includes(text))) return;
    const tr = above(node, 'tr', 3), item = above(node, 'li', 2);
    if (tr && tr === row) { lines[lines.length - 1] += ` · ${text}`; return; }
    row = tr;
    lines.push(item && !items.has(item) ? `• ${text}` : text);
    items.add(item);
  });
  return lines;
}
