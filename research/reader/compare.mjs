import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { isProbablyReaderable } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { extract } from 'webxtract';
import { words } from '../../scripts/crawler/article/blocks.mjs';
import { erase } from './erase.mjs';

async function signals(html) {
  const values = {};
  try { values.mozilla = Number(isProbablyReaderable(parseHTML(html).document)); }
  catch { values.mozilla = null; }
  try {
    const r = await extract(html);
    Object.assign(values, { webxtract: Number(r.isArticle), articleScore: r.isArticleConfidence, bodyScore: r.bodyConfidence });
  } catch { Object.assign(values, { webxtract: null, articleScore: null, bodyScore: null }); }
  return values;
}

const input = process.argv[2];
if (!input) throw new Error('Specify a manifest from corpus.py');
let n = 0;
for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
  const { role, source, key, file, reference } = JSON.parse(line);
  if (!['calibrate', 'eval'].includes(role)) continue;
  const b = readFileSync(file), html = (file.endsWith('.gz') ? gunzipSync(b) : b).toString('utf8');
  const row = { source, key, original: await signals(html) };
  if (role === 'eval') row.residual = await signals(erase(html, words(reference)).html);
  console.log(JSON.stringify(row));
  if (++n % 100 === 0) console.error(n, 'pages');
}
