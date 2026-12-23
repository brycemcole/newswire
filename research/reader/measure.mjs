import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { articleText } from '../../scripts/crawler/sources.mjs';
import { words } from '../../scripts/crawler/article/blocks.mjs';
import { loadModel, score } from '../../scripts/crawler/article/model.mjs';
import { coverage, erase } from './erase.mjs';
import { evidence } from './evidence.mjs';

const asset = name => readFileSync(new URL('../../scripts/crawler/article/' + name, import.meta.url));
const model = loadModel(asset('model.bin'), asset('kernel.wasm'));

function f1(tokens, ref) {
  if (!ref.length) return null;
  const remaining = new Map();
  for (const w of ref) remaining.set(w, (remaining.get(w) ?? 0) + 1);
  let hit = 0;
  for (const w of tokens) {
    const count = remaining.get(w) ?? 0;
    if (count > 0) {
      hit++;
      remaining.set(w, count - 1);
    }
  }
  return 2 * hit / (tokens.length + ref.length);
}

function inspect(html) {
  const { body } = articleText(html);
  const result = score(html, model);
  const features = evidence(result, body);
  return { doc: result.doc, tokens: words(body), stats: { chars: body.length, features } };
}

function measure(row) {
  const file = readFileSync(row.file), raw = row.file.endsWith('.gz') ? gunzipSync(file) : file;
  if (createHash('sha256').update(raw).digest('hex') !== row.digest) throw new Error('Changed source file');
  const html = raw.toString('utf8'), original = inspect(html);
  const output = { original: original.stats };
  if (row.role === 'other') return output;
  if (row.role === 'calibrate') {
    const lead = original.tokens.slice(0, 100), tail = original.tokens.slice(100);
    if (tail.length >= 80) {
      const brief = inspect(erase(html, tail).html);
      if (brief.stats.chars >= 400 && f1(brief.tokens, lead) >= .8) output.brief = brief.stats;
    }
    return output;
  }
  const reference = row.role === 'fit' ? original.tokens : words(row.reference);
  output.words = reference.length;
  if (row.role === 'eval' || row.role === 'natural') output.f1 = f1(original.tokens, reference);
  if (row.role === 'natural') return { ...output, before: coverage(original.doc, reference) };
  if (reference.length < 5) return output;
  const edit = erase(html, reference);
  const residual = inspect(edit.html);
  return {
    ...output, before: coverage(original.doc, reference), after: coverage(residual.doc, reference),
    removed: edit.removed, deletedWords: edit.deletedWords, matchedWords: edit.matchedWords,
    residual: residual.stats,
  };
}

const [, , input, roles = 'fit,calibrate,eval,other'] = process.argv;
if (!input) throw new Error('Specify a manifest from corpus.py');
const accept = new Set(roles.split(','));
let n = 0;
for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
  const row = JSON.parse(line);
  const { source, key, kind, group, role } = row;
  if (!accept.has(role)) continue;
  let result;
  try { result = measure(row); }
  catch (err) {
    if (err.code === 'ENOENT' || err.message === 'Changed source file') throw err;
    result = { error: err.name };
  }
  console.log(JSON.stringify({ source, key, kind, group, role, ...result }));
  if (++n % 100 === 0) console.error(n, 'pages');
}
