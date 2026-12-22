import { parseBlocks, features, contextRows } from './blocks.mjs';
import { tokens, buckets, lexicalRows } from './lexical.mjs';
import { topicRows } from './topic.mjs';
import { describe } from './rank.mjs';

const TYPES = { f32: Float32Array, i32: Int32Array, i16: Int16Array, u8: Uint8Array, i8: Int8Array };

// Header length, JSON header, then 4-byte aligned arrays. An i8 array carries one scale per row.
export function loadModel(bytes, kernel) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const size = new Uint32Array(buffer, 0, 1)[0], head = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, size)));
  const model = { ...head.config };
  for (const { name, type, at, length, scales } of head.arrays) {
    let value = new TYPES[type](buffer, 4 + size + at, length);
    if (scales) {
      const scale = new Float32Array(buffer, 4 + size + scales.at, scales.length), width = length / scales.length, small = value;
      value = new Float32Array(length);
      for (let r = 0, i = 0; r < scales.length; r += 1) for (let c = 0; c < width; c += 1, i += 1) value[i] = small[i] * scale[r];
    }
    const path = name.split('.');
    path.slice(0, -1).reduce((o, k) => (o[k] ??= {}), model)[path.at(-1)] = value;
  }
  return { ...model, rarity: Float32Array.from(model.rarity, v => v / 50), ...prepare(model, kernel) };
}

// Moves the networks and trees into WebAssembly memory once, and returns the functions that run them.
function prepare({ net, first, second, third, input, hidden: H, embedding: E, hashed, dilations, longest }, kernel) {
  const { exports: { memory, heap, run, forest } } = new WebAssembly.Instance(new WebAssembly.Module(kernel));
  const F = input.mean.length, W = F + 2 * E, nets = Object.values(net), dense = (W + 1) * H + dilations.length * (5 * H * H + 2 * H) + H + 1;
  let at = Math.ceil(heap() / 16) * 16;
  const claim = n => { const start = at; at = Math.ceil((at + n * 4) / 16) * 16; return start; };
  const weights = nets.map(() => claim(dense)), steps = claim(dilations.length), rows = claim(longest * W), a = claim(longest * H), b = claim(longest * H), out = claim(longest);
  const chunk = 256, widest = 256, table = claim(chunk * widest), totals = claim(chunk * 2);
  const place = m => ({ nodes: claim(m.feature.length * 3), values: claim(m.value.length), nodeStart: claim(m.nodes.length), leafStart: claim(m.leaves.length), trees: m.nodes.length - 1 });
  const firstAt = place(first), secondAt = place(second), thirdAt = place(third);
  memory.grow(Math.max(0, Math.ceil((at - memory.buffer.byteLength) / 65536)));
  const f = new Float32Array(memory.buffer);
  const ints = new Int32Array(memory.buffer), shorts = new Int16Array(memory.buffer), doubles = new Float64Array(memory.buffer);
  ints.set(dilations, steps / 4);
  for (const [m, to] of [[first, firstAt], [second, secondAt], [third, thirdAt]]) {
    for (let i = 0; i < m.feature.length; i += 1) {
      f[to.nodes / 4 + i * 3] = m.threshold[i];
      shorts.set([m.feature[i], m.left[i], m.right[i]], to.nodes / 2 + i * 6 + 2);
    }
    f.set(m.value, to.values / 4);
    ints.set(m.nodes, to.nodeStart / 4);
    ints.set(m.leaves, to.leafStart / 4);
  }
  const walk = (m, finish) => rows => {
    const out = new Float64Array(rows.length), width = rows[0].length;
    for (let k = 0; k < rows.length; k += chunk) {
      const n = Math.min(chunk, rows.length - k);
      for (let i = 0; i < n; i += 1) f.set(rows[k + i], table / 4 + i * width);
      doubles.fill(0, totals / 8, totals / 8 + n);
      forest(m.nodes, m.values, m.nodeStart, m.leafStart, m.trees, table, width, n, totals);
      for (let i = 0; i < n; i += 1) out[k + i] = finish(doubles[totals / 8 + i]);
    }
    return out;
  };
  nets.forEach((net, k) => {
    let to = weights[k] / 4;
    // stored by row; the kernel reads by column
    const matrix = (w, columns) => { for (let c = 0; c < columns; c += 1) for (let r = 0; r < H; r += 1) f[to++] = w[r * columns + c]; };
    const vector = v => { f.set(v, to); to += v.length; };
    matrix(net.inp.weight, W);
    vector(net.inp.bias);
    for (const { conv, ctx, mix } of Object.values(net.layer)) {
      for (let tap = 0; tap < 3; tap += 1) matrix(conv.taps.subarray(tap * H * H, (tap + 1) * H * H), H);
      matrix(ctx.weight, H);
      vector(conv.bias.map((v, r) => v + ctx.bias[r]));
      matrix(mix.weight, H);
      vector(mix.bias);
    }
    vector(net.out.weight);
    vector(net.out.bias);
  });
  const chance = z => 1 / (1 + Math.exp(-z)), network = (base, ids) => {
    const n = Math.min(base.length, longest), sum = new Float32Array(base.length), start = rows / 4;
    for (let i = 0; i < n; i += 1) for (let k = 0, o = start + i * W, row = base[i]; k < F; k += 1) {
      const v = row[k], z = ((v < 0 ? -Math.log1p(-v) : Math.log1p(v)) - input.mean[k]) / input.scale[k];
      f[o + k] = z > 5 ? 5 : z < -5 ? -5 : z;
    }
    nets.forEach((net, k) => {
      for (let i = 0; i < n; i += 1) for (let side = 0; side < 2; side += 1) {
        const list = ids[i][side], table = side ? net.near : net.text, o = start + i * W + F + side * E;
        f.fill(0, o, o + E);
        for (const id of list) for (let c = 0, s = (id % hashed) * E; c < E; c += 1) f[o + c] += table[s + c];
        if (list.length) for (let c = 0; c < E; c += 1) f[o + c] /= list.length;
      }
      run(weights[k], rows, W, n, steps, dilations.length, a, b, out);
      for (let i = 0; i < n; i += 1) sum[i] += chance(f[out / 4 + i]) / nets.length;
    });
    return sum;
  };
  return { network, firstTrees: walk(firstAt, chance), secondTrees: walk(secondAt, chance), thirdTrees: walk(thirdAt, z => z) };
}

function linear({ weight, bias }, ids, offset) {
  let sum = 0;
  for (const i of ids) sum += weight[offset + i];
  return Math.fround(Math.max(-9, Math.min(9, sum / Math.sqrt(Math.max(ids.length, 1)) + bias[offset / buckets])));
}

export function score(html, model) {
  const doc = parseBlocks(html);
  const base = features(doc).map(row => row.map(Math.fround)), n = base.length;
  if (!n) return { doc, probs: [], picked: new Set() };
  const ids = doc.blocks.map(tokens);
  const rows = lexicalRows(doc, base, ids.map(([text, near]) => [linear(model.words, text, 0), linear(model.words, near, buckets)]));
  const second = model.network(base, ids);
  const first = Float32Array.from(model.firstTrees(rows));
  const both = first.map((p, i) => (p + second[i]) / 2);
  const around = contextRows(doc, rows, both), topic = topicRows(doc, both, model.rarity);
  const probs = Float32Array.from(model.secondTrees(around.map((row, i) => [first[i], second[i], ...topic[i], ...row])));
  const options = describe(rows, topic, doc.blocks, first, second, probs, doc.blocks.map(b => b.words.length));
  if (!options.sets.length) return { doc, first, second, probs, picked: new Set() };
  const gains = model.thirdTrees(options.rows);
  // the first set is the plain expected-F1 choice; another has to be clearly better
  let best = 0;
  gains.forEach((v, i) => { if (v > gains[best]) best = i; });
  if (gains[best] <= gains[0] + .005) best = 0;
  const picked = new Set();
  options.sets[best].forEach((v, i) => { if (v) picked.add(i); });
  return { doc, first, second, probs, options, gains, picked };
}
