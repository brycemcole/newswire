import { Parser } from '../../scripts/crawler/article/htmlparser.mjs';
import { words } from '../../scripts/crawler/article/blocks.mjs';

const protectedTags = new Set(['head', 'title', 'h1', 'script', 'style', 'template', 'noscript', 'svg', 'iframe', 'textarea', 'canvas', 'object', 'math', 'button', 'select']);

// Text offsets refer to the original string. HTML entities can split a single text node into many callbacks.
function leaves(html) {
  const nodes = [];
  let depth = 0;
  const parser = new Parser({
    onopentag(name) { if (protectedTags.has(name)) depth++; },
    onclosetag(name) { if (protectedTags.has(name)) depth = Math.max(0, depth - 1); },
    ontext(text) {
      if (depth) return;
      const start = parser.startIndex, end = parser.endIndex + 1;
      const previous = nodes.at(-1);
      if (previous && previous.end === start) {
        previous.text += text;
        previous.end = end;
      } else nodes.push({ start, end, text });
    },
  }, { decodeEntities: true });
  parser.end(html);
  return nodes;
}

function grams(tokens, n = 5) {
  const out = [];
  for (let i = 0; i <= tokens.length - n; i++) out.push(tokens.slice(i, i + n).join(' '));
  return out;
}

// Count distinct reference phrases present in the actual extractor input, including repeated copies in sidebars.
export function coverage(doc, reference) {
  const target = new Set(grams(reference));
  const body = doc.blocks.filter(b => {
    for (let e = b.node; e; e = e.parent) if (e.tag === 'h1') return false;
    return true;
  }).flatMap(b => b.words);
  const seen = new Set(grams(body));
  let hits = 0;
  for (const phrase of target) if (seen.has(phrase)) hits++;
  return target.size ? hits / target.size : 0;
}

export function erase(html, reference) {
  const spans = leaves(html), tokens = [];
  for (const s of spans) {
    s.from = tokens.length;
    for (const w of words(s.text)) tokens.push(w);
    s.to = tokens.length;
  }
  const hit = new Uint8Array(tokens.length), target = new Set(grams(reference));
  grams(tokens).forEach((phrase, i) => { if (target.has(phrase)) hit.fill(1, i, i + 5); });
  let at = 0, removed = 0, deletedWords = 0, matchedWords = 0;
  const keep = [];
  for (const { from, to, start, end } of spans) {
    if (from === to) continue;
    let hits = 0;
    for (let i = from; i < to; i++) hits += hit[i];
    if (hits * 2 < to - from) continue;
    keep.push(html.slice(at, start), ' ');
    at = end;
    removed++;
    deletedWords += to - from;
    matchedWords += hits;
  }
  keep.push(html.slice(at));
  return { html: keep.join(''), removed, deletedWords, matchedWords };
}
