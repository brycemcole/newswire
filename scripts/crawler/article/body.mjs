import { readFileSync } from 'node:fs';
import { loadModel, score } from './model.mjs';

let model;

// The article's own text, one block per line, without menus, comments, related stories or notices.
export function articleBody(html) {
  model ??= loadModel(readFileSync(new URL('./model.bin', import.meta.url)), readFileSync(new URL('./kernel.wasm', import.meta.url)));
  const { doc, picked } = score(html, model);
  return doc.blocks.filter((_, i) => picked.has(i)).map(block => block.text).join('\n');
}
