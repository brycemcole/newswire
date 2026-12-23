import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { loadModel, score } from '../../scripts/crawler/article/model.mjs';
import { evidence } from './evidence.mjs';

const asset = name => readFileSync(new URL('../../scripts/crawler/article/' + name, import.meta.url));
const model = loadModel(asset('model.bin'), asset('kernel.wasm'));
const { weights, cut } = JSON.parse(readFileSync(new URL('./policies.json', import.meta.url))).policies.paired;
const files = process.argv.slice(2);
if (!files.length) throw new Error('Pass one or more saved HTML or HTML.gz files');
for (const [index, file] of files.entries()) {
  const bytes = readFileSync(file);
  const html = (file.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8');
  const result = score(html, model);
  const body = result.doc.blocks.filter((_, i) => result.picked.has(i)).map(b => b.text).join('\n').slice(0, 200000);
  const features = evidence(result, body);
  const margin = Object.entries(weights).reduce((s, [name, weight]) => s + weight * features[name], 0) - cut;
  const status = body.length < 400 ? 'below length cutoff' : margin < 0 ? 'review' : 'unflagged';
  console.log(JSON.stringify({ index, status, chars: body.length, margin, features }));
}
