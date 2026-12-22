import { Parser } from './htmlparser.mjs';

const skipped = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'select', 'textarea', 'button', 'object', 'canvas', 'math', 'video', 'audio', 'map']);
const inline = new Set(['a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr', 'img', 'picture', 'source', 'input', 'link', 'meta', 'nobr', 'center-inline']);
const voids = new Set(['br', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr', 'area', 'base', 'col', 'embed', 'param', 'track']);

const good = /article[-_]?(?:body|content|text)|story[-_]?(?:body|content|text)|post[-_]?(?:body|content|text)|entry[-_]?content|body[-_]?(?:content|copy|text)|main[-_]?content|rich[-_]?text|wysiwyg|prose|articlebody/i;
const fair = /article|story|post|entry|content|body|text|main|blog|news/i;
const bad = /comment|related|share|social|promo|sidebar|side-bar|foot|nav|menu|widget|newsletter|subscri|cookie|consent|banner|recommend|breadcrumb|popular|trending|most[-_]?read|outbrain|taboola|sponsor|advert|\bads?\b|[-_]ads?[-_]|modal|popup|pop-up|signup|sign-up|login|toolbar|pagination|pager|read[-_]?(?:more|next)|more[-_]|up[-_]?next|carousel|disclaimer|copyright|legal|paywall|masthead/i;
const meta = /byline|author|bio\b|caption|credit|dateline|timestamp|publish|\bdate\b|\btags?\b|topics?|kicker|eyebrow|headline|title|subtitle|\bdek\b|standfirst|summary|key[-_]?points|highlights/i;
const kinds = {
  comment: /comment|disqus|respond|\brepl(?:y|ies)\b|discussion|feedback|coral|livefyre|review/i,
  related: /related|recirc|recommend|read[-_ ]?(?:more|next|also)|more[-_ ]|up[-_ ]?next|popular|trending|most[-_ ]?read|latest|outbrain|taboola|teaser|\bcards?\b|carousel|also[-_]like|suggest/i,
  person: /author|\bbio\b|byline|contributor|profile/i,
  legal: /disclaim|disclosure|copyright|legal|footnote|terms|risk|foot/i,
  promo: /newsletter|subscri|sign[-_ ]?up|promo|\bcta\b|banner|paywall|modal|popup|advert|sponsor|\bads?\b|widget|donat/i,
  share: /share|social|follow/i,
};
const kindNames = Object.keys(kinds);
const markers = {
  comment: /^\W*(?:\d[\d,.]*\s+)?(?:comments?|replies|responses|thoughts on|reviews?)\b|leave a (?:reply|comment)|join the (?:conversation|discussion)|post a comment|comments? (?:are|policy)|^(?:kommentare?|commentaires?|comentarios?|commenti|comentários|yorumlar|комментарии|评论|留言)/i,
  related: /^\W*(?:related|recommended|read (?:more|next|also)|more (?:from|stories|news|on|in)|you (?:may|might)|see also|also (?:read|on)|up next|trending|most (?:read|popular|viewed)|latest|popular|recent (?:posts|articles)|don.t miss|previous|next (?:post|article)|keep reading|editor.?s.? picks)\b/i,
  end: /^\W*(?:about the author|share this|tags?\b|filed under|topics?\b|follow us|sign up|subscribe|newsletter|copyright|©|disclaimer|disclosure|footnotes?|references|sources?\b|contact)/i,
};
const chatter = /\breply\b|\bsays:|\bsaid:|\bpermalink\b|\breport\b|\blikes?\b|\bago\b|\bat \d{1,2}:\d\d|\d{1,2}:\d\d\s*(?:am|pm)/i;
const hiddenStyle = /display\s*:\s*none|visibility\s*:\s*hidden/i;

// Some sites send the whole page inside an XML envelope, which would otherwise read as one opaque string.
const envelope = /^\s*<\?xml[^>]*>\s*<\w+[^>]*>\s*<!\[CDATA\[(?=\s*<(?:!doctype|html))/i;

export function parseBlocks(html) {
  const doc = read(html, false);
  // Some pages keep all their text in <noscript> or in a <head> they never close.
  return doc.blocks.length ? doc : read(html, true);
}

function read(html, everywhere) {
  const ignored = tag => (everywhere ? skipped.has(tag) && tag !== 'noscript' : skipped.has(tag) || tag === 'head');
  const root = { tag: '#root', parent: null, depth: 0, key: '', good: 0, fair: 0, bad: 0, meta: 0, hidden: 0, body: 0, tags: 0, kids: new Map() };
  const nodes = [root], blocks = [], page = { title: '', description: '', ogType: '', ld: '', h1: '', lang: '' };
  let node = root, skip = 0, inTitle = false, ld = false, anchor = 0, block = null, pendingBreaks = 0, bold = 0;

  const flush = () => {
    if (!block) return;
    const text = block.text.replace(/\s+/g, ' ').trim();
    if (text) { block.text = text; blocks.push(block); }
    block = null;
  };
  const write = text => {
    if (!block) {
      if (!/\S/.test(text)) return;
      let owner = node;
      while (owner.parent && inline.has(owner.tag)) owner = owner.parent;
      block = { text: '', node: owner, link: 0, links: 0, bold: 0, inA: anchor > 0 };
    }
    const size = text.replace(/\s+/g, ' ').length;
    block.text += text;
    if (anchor) block.link += size;
    if (bold) block.bold += size;
  };
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (tag === 'meta') {
        const name = (attrs.property ?? attrs.name ?? '').toLowerCase(), value = attrs.content ?? '';
        if (name === 'og:title') page.title = value || page.title;
        else if (name === 'og:description' || (name === 'description' && !page.description)) page.description = value;
        else if (name === 'og:type') page.ogType = value.toLowerCase();
        return;
      }
      if (tag === 'html') page.lang = (attrs.lang ?? '').slice(0, 2).toLowerCase();
      if (tag === 'title' && !page.htmlTitle) { inTitle = true; page.htmlTitle = ''; }
      if (tag === 'script' && /ld\+json/i.test(attrs.type ?? '')) ld = true;
      if (ignored(tag)) { skip += 1; if (tag !== 'head') return; }
      if (tag === 'br') { pendingBreaks += 1; if (pendingBreaks >= 2) flush(); else if (block) block.text += ' '; return; }
      if (voids.has(tag)) { if (tag === 'hr') flush(); return; }
      if (!inline.has(tag)) flush();
      const key = `${attrs.class ?? ''} ${attrs.id ?? ''} ${attrs['data-component'] ?? ''} ${attrs['data-testid'] ?? attrs['data-test-id'] ?? ''}`.trim();
      const child = { tag, parent: node, depth: node.depth + 1, key, id: nodes.length,
        good: good.test(key) || /articlebody/i.test(attrs.itemprop ?? '') ? 1 : 0, fair: fair.test(key) ? 1 : 0, bad: bad.test(key) ? 1 : 0, meta: meta.test(key) ? 1 : 0,
        hidden: node.hidden || 'hidden' in attrs || attrs['aria-hidden'] === 'true' || hiddenStyle.test(attrs.style ?? '') ? 1 : 0,
        role: attrs.role ?? '', kind: kindNames.map(k => (kinds[k].test(key) ? 1 : 0)), kids: new Map(), nth: 0, chars: 0, linkChars: 0, count: 0, paraChars: 0, paras: 0, paraDirect: 0 };
      nodes.push(child);
      child.card = `${tag}.${(attrs.class ?? '').split(/\s+/)[0]}`;
      child.nth = (node.kids?.get(child.card) ?? 0) + 1;
      node.kids?.set(child.card, child.nth);
      node = child;
      if (tag === 'a') { anchor += 1; if (block) block.links += 1; }
      if (tag === 'b' || tag === 'strong') bold += 1;
    },
    ontext(text) {
      if (inTitle) { page.htmlTitle += text; return; }
      if (ld) { if (page.ld.length < 200000) page.ld += text; return; }
      if (skip) return;
      if (/\S/.test(text)) pendingBreaks = 0;
      write(text);
    },
    onclosetag(tag) {
      if (tag === 'title') inTitle = false;
      if (tag === 'script') ld = false;
      if (ignored(tag)) { skip = Math.max(0, skip - 1); if (tag !== 'head') return; }
      if (voids.has(tag)) return;
      if (!inline.has(tag)) { flush(); pendingBreaks = 0; }
      if (tag === 'a') anchor = Math.max(0, anchor - 1);
      if (tag === 'b' || tag === 'strong') bold = Math.max(0, bold - 1);
      if (node.parent && node.tag === tag) node = node.parent;
    },
  }, { decodeEntities: true, lowerCaseTags: true });
  parser.write(html.replace(envelope, ''));
  parser.end();
  flush();
  page.title = (page.title || page.htmlTitle || '').replace(/\s+/g, ' ').trim();
  return { page, blocks, nodes };
}

const cjk = /[぀-ヿ㐀-鿿豈-﫿฀-๿]/;
export const words = text => text.toLowerCase().match(/[぀-ヿ㐀-鿿豈-﫿฀-๿]|[\p{L}\p{N}]+/gu) ?? [];

const phrases = {
  subscribe: /subscrib|sign up|sign in|log ?in|newsletter|register|create (?:a|an) (?:free )?account|membership|inbox/i,
  related: /^(?:related|read (?:more|next|also)|more (?:from|on|stories|news)|see also|recommended|you (?:may|might)|up next|trending|most (?:read|popular)|latest|also read|don't miss|watch)\b/i,
  legal: /©|copyright|all rights reserved|cookie|privacy|terms of|consent|disclaimer|affiliate/i,
  share: /\bshare\b|facebook|twitter|linkedin|whatsapp|follow us|reddit|copy link|telegram|\bprint\b/i,
  byline: /^(?:by|written by|reported by|reporting by|writing by|editing by|from|story by|photo|image|credit|source)\b[:\s]/i,
  contact: /contact|@|phone|\btel\b|\bcall\b|media inquiries/i,
  time: /\b(?:19|20)\d\d\b|\d{1,2}:\d\d|\b(?:minutes?|hours?|days?) ago\b|min(?:ute)?s? read/i,
  ad: /^advertis|^ad$|sponsored|promoted|^\s*ad\b/i,
  comment: /\bcomments?\b|\brepl(?:y|ies)\b|join the conversation/i,
};
const phraseNames = Object.keys(phrases);
const tagIndex = { p: 1, li: 2, h1: 3, h2: 4, h3: 5, h4: 6, h5: 6, h6: 6, div: 7, section: 8, article: 8, main: 8, td: 9, th: 9, blockquote: 10, figcaption: 11, pre: 12, dt: 13, dd: 13, a: 14, header: 15, footer: 15, figure: 11, ul: 16, ol: 16, form: 17, body: 18 };
const areas = ['article', 'main', 'aside', 'footer', 'header', 'nav', 'form', 'figure', 'table', 'ul', 'ol', 'blockquote'];
const log = Math.log1p;

const names = [];
const add = (row, name, value) => { if (names.length === row.length) names.push(name); row.push(Number.isFinite(value) ? value : 0); };

export function features({ page, blocks }) {
  const n = blocks.length;
  if (!n) return [];
  const counts = new Map(), groups = new Map();
  const titleWords = new Set(words(page.title)), descriptionWords = new Set(words(page.description));
  let total = 0, totalLink = 0, h1 = -1;
  for (let i = 0; i < n; i += 1) {
    const b = blocks[i], t = b.text;
    b.chars = t.length;
    b.words = words(t);
    b.link = Math.min(b.link, b.chars);
    b.density = b.link / b.chars;
    b.stops = (t.match(/[.!?。！？।؟]["'”’)\]]?(?=\s|$)|[。！？]/g) ?? []).length;
    b.commas = (t.match(/[,，、،;:]/g) ?? []).length;
    b.para = b.density < 0.5 && (b.chars >= 80 || (b.chars >= 40 && b.stops > 0)) && b.stops > 0;
    counts.set(t, (counts.get(t) ?? 0) + 1);
    total += b.chars; totalLink += b.link;
    let signature = '';
    for (let e = b.node, k = 0; e && k < 3; e = e.parent, k += 1) signature += `${e.tag}.${e.key.split(/\s+/)[0] ?? ''}>`;
    b.signature = signature;
    const g = groups.get(signature) ?? { n: 0, chars: 0, link: 0, paras: 0, first: i, last: i };
    g.n += 1; g.chars += b.chars; g.link += b.link; g.paras += b.para ? 1 : 0; g.last = i;
    groups.set(signature, g);
    for (let e = b.node; e.parent; e = e.parent) { e.chars += b.chars; e.linkChars += b.link; e.count += 1; e.first ??= i; e.last = i; if (b.para) { e.paraChars += b.chars - b.link; e.paras += 1; } }
    if (h1 < 0 && inside(b.node, 'h1')) h1 = i;
  }
  let paraTotal = 0;
  for (const b of blocks) if (b.para) paraTotal += b.chars - b.link;
  // Tightest element that still holds most of the page's running text.
  let best = null, bestScore = -1;
  const seen = new Set();
  for (const b of blocks) {
    if (!b.para) continue;
    for (let e = b.node; e.parent; e = e.parent) {
      if (seen.has(e)) break;
      seen.add(e);
      const share = e.paraChars / (paraTotal || 1), purity = e.paraChars / (e.chars || 1);
      const score = share * (0.35 + purity) * (e.good ? 1.25 : 1) * (e.bad ? 0.6 : 1);
      if (score > bestScore) { bestScore = score; best = e; }
    }
  }
  const bestLine = new Set();
  for (let e = best; e; e = e.parent) bestLine.add(e);
  let firstPara = -1, lastPara = -1;
  for (let i = 0; i < n; i += 1) if (blocks[i].para && best && within(blocks[i].node, best)) { if (firstPara < 0) firstPara = i; lastPara = i; }

  const rows = [], last = { comment: -1, related: -1, end: -1 }, since = [], talk = [];
  for (let i = 0; i < n; i += 1) {
    const b = blocks[i];
    since.push({ ...last });
    if (b.words.length <= 9) for (const k of Object.keys(markers)) if (markers[k].test(b.text)) last[k] = i;
    talk.push(b.words.length <= 14 && chatter.test(b.text) ? 1 : 0);
  }
  const talkTotal = talk.reduce((x, y) => x + y, 0);
  let before = 0;
  for (let i = 0; i < n; i += 1) {
    const b = blocks[i], t = b.text, row = [], w = b.words;
    add(row, 'chars', b.chars); add(row, 'words', w.length); add(row, 'word_len', b.chars / (w.length || 1));
    add(row, 'density', b.density); add(row, 'links', b.links); add(row, 'bold', b.bold / b.chars); add(row, 'in_a', b.inA ? 1 : 0);
    add(row, 'stops', b.stops); add(row, 'stop_rate', b.stops / (w.length || 1)); add(row, 'commas', b.commas); add(row, 'ends', /[.!?。！？।؟]["'”’)\]]*$/.test(t) ? 1 : /[:：]$/.test(t) ? 2 : 0);
    add(row, 'upper', (t.match(/\p{Lu}/gu) ?? []).length / b.chars); add(row, 'digits', (t.match(/\d/g) ?? []).length / b.chars);
    add(row, 'symbols', (t.match(/[|»›→•·/{}<>=]/g) ?? []).length / b.chars); add(row, 'quote', /["“”«»]/.test(t) ? 1 : 0); add(row, 'cjk', cjk.test(t) ? 1 : 0);
    for (const name of phraseNames) add(row, `phrase_${name}`, phrases[name].test(t) ? 1 : 0);
    add(row, 'repeat', counts.get(t));
    let titleHit = 0, descriptionHit = 0; for (const x of w) { if (titleWords.has(x)) titleHit += 1; if (descriptionWords.has(x)) descriptionHit += 1; }
    add(row, 'title_overlap', titleHit / (w.length || 1)); add(row, 'title_cover', titleHit / (titleWords.size || 1)); add(row, 'description_overlap', descriptionHit / (w.length || 1)); add(row, 'description_cover', descriptionHit / (descriptionWords.size || 1));
    let tag = b.node; while (tag.parent && !(tag.tag in tagIndex)) tag = tag.parent;
    add(row, 'tag', tagIndex[tag.tag] ?? 0); add(row, 'depth', b.node.depth); add(row, 'hidden', b.node.hidden);
    const near = { good: 99, fair: 99, bad: 99, meta: 99 }, sum = { good: 0, fair: 0, bad: 0, meta: 0 }, hit = {};
    let level = 0, bestDistance = 99;
    for (let e = b.node; e.parent; e = e.parent, level += 1) {
      for (const k of ['good', 'fair', 'bad', 'meta']) if (e[k]) { sum[k] += 1; if (near[k] === 99) near[k] = level; }
      if (areas.includes(e.tag)) hit[e.tag] = 1;
      if (/complementary|navigation|banner|contentinfo|dialog/.test(e.role)) hit.role = 1;
      if (bestDistance === 99 && bestLine.has(e)) bestDistance = level;
    }
    for (const k of ['good', 'fair', 'bad', 'meta']) { add(row, `${k}_near`, near[k]); add(row, `${k}_sum`, sum[k]); }
    for (const a of areas) add(row, `in_${a}`, hit[a] ?? 0);
    add(row, 'in_role', hit.role ?? 0);
    add(row, 'pos', i / n); add(row, 'index', i); add(row, 'from_end', n - i); add(row, 'char_pos', before / total); before += b.chars;
    add(row, 'from_h1', h1 < 0 ? -999 : i - h1);
    const kindLevel = kindNames.map(() => 99);
    let repeat = 0, repeatLevel = 99, repeatShare = 0, repeatNth = 0, repeatParas = 0;
    for (let a = b.node, k = 0; a.parent; a = a.parent, k += 1) {
      a.kind.forEach((v, q) => { if (v && kindLevel[q] === 99) kindLevel[q] = k; });
      if (a.tag === 'p' || a.tag === 'td' || a.tag === 'tr' || a === b.node) continue;
      const peers = a.parent.kids.get(a.card) ?? 1;
      if (peers >= 3 && peers > repeat) { repeat = peers; repeatLevel = k; repeatShare = a.paraChars / (paraTotal || 1); repeatNth = a.nth; repeatParas = a.paras; }
    }
    kindNames.forEach((k, q) => add(row, `kind_${k}`, kindLevel[q]));
    for (const k of Object.keys(markers)) add(row, `since_${k}`, since[i][k] < 0 ? 9999 : i - since[i][k]);
    add(row, 'marker_heading', since[i].comment >= 0 && /^h\d$/.test(blocks[since[i].comment].node.tag) ? 1 : 0);
    add(row, 'card_peers', repeat); add(row, 'card_level', repeatLevel); add(row, 'card_share', repeatShare); add(row, 'card_nth', repeatNth); add(row, 'card_paras', repeatParas);
    let near5 = 0; for (let k = Math.max(0, i - 5); k <= Math.min(n - 1, i + 5); k += 1) near5 += talk[k];
    add(row, 'talk', near5); add(row, 'talk_page', talkTotal);
    let e = b.node;
    for (let k = 0; k < 4; k += 1) {
      add(row, `up${k}_chars`, log(e.chars ?? total)); add(row, `up${k}_density`, (e.linkChars ?? totalLink) / (e.chars || total)); add(row, `up${k}_count`, e.count ?? n);
      add(row, `up${k}_para_share`, (e.paraChars ?? paraTotal) / (paraTotal || 1)); add(row, `up${k}_purity`, (e.paraChars ?? paraTotal) / (e.chars || total));
      if (e.parent?.parent) e = e.parent;
    }
    add(row, 'best_in', best && within(b.node, best) ? 1 : 0); add(row, 'best_distance', bestDistance); add(row, 'best_share', bestScore);
    add(row, 'best_common', best ? (() => { let x = b.node; while (x.parent && !bestLine.has(x)) x = x.parent; return best.depth - x.depth; })() : 99);
    add(row, 'since_first', firstPara < 0 ? -999 : i - firstPara); add(row, 'until_last', lastPara < 0 ? -999 : lastPara - i);
    add(row, 'span_pos', lastPara > firstPara ? (i - firstPara) / (lastPara - firstPara) : 0);
    const g = groups.get(b.signature);
    add(row, 'group_n', g.n); add(row, 'group_chars', g.chars / g.n); add(row, 'group_density', g.link / g.chars); add(row, 'group_paras', g.paras / g.n); add(row, 'group_share', g.chars / total); add(row, 'group_pos', (i - g.first) / (g.last - g.first || 1));
    for (const d of [-3, -2, -1, 1, 2, 3]) {
      const o = blocks[i + d];
      add(row, `n${d}_chars`, o ? o.chars : -1); add(row, `n${d}_density`, o ? o.density : -1); add(row, `n${d}_para`, o ? (o.para ? 1 : 0) : -1);
      add(row, `n${d}_same`, o ? (o.node.parent === b.node.parent ? (o.signature === b.signature ? 2 : 1) : 0) : -1);
    }
    let windowText = 0, windowLink = 0, windowParas = 0;
    for (let k = Math.max(0, i - 6); k <= Math.min(n - 1, i + 6); k += 1) { windowText += blocks[k].chars; windowLink += blocks[k].link; windowParas += blocks[k].para ? 1 : 0; }
    add(row, 'win_density', windowLink / windowText); add(row, 'win_paras', windowParas); add(row, 'win_chars', log(windowText));
    add(row, 'page_blocks', n); add(row, 'page_chars', log(total)); add(row, 'page_density', totalLink / total); add(row, 'page_para_share', paraTotal / total);
    rows.push(row);
  }
  return rows;
}

function inside(node, tag) { for (let e = node; e; e = e.parent) if (e.tag === tag) return true; return false; }
function within(node, ancestor) { for (let e = node; e; e = e.parent) if (e === ancestor) return true; return false; }
export const featureNames = () => names;

const names2 = [];
const add2 = (row, name, value) => { if (names2.length === row.length) names2.push(name); row.push(Number.isFinite(value) ? value : 0); };
export const contextNames = () => names2;

// Second pass: the same block, seen with the first pass's opinion of everything around it.
export function contextRows({ blocks }, rows, probs) {
  const n = blocks.length, groups = new Map(), parents = new Map(), grand = new Map();
  const tally = (map, key, p, c) => { const g = map.get(key) ?? { p: 0, c: 0, n: 0, max: 0 }; g.p += p * c; g.c += c; g.n += 1; g.max = Math.max(g.max, p); map.set(key, g); };
  let mass = 0; const prefix = [0];
  for (let i = 0; i < n; i += 1) { const b = blocks[i], p = probs[i]; tally(groups, b.signature, p, b.chars); tally(parents, b.node.parent, p, b.chars); tally(grand, b.node.parent?.parent ?? null, p, b.chars); mass += p * b.chars; prefix.push(mass); }
  let top = 0, first = -1, last = -1; for (let i = 0; i < n; i += 1) { top = Math.max(top, probs[i]); if (probs[i] > 0.5) { if (first < 0) first = i; last = i; } }
  const previous = new Array(n).fill(-1), next = new Array(n).fill(-1);
  for (let i = 0, p = -1; i < n; i += 1) { previous[i] = p; if (probs[i] > 0.6) p = i; }
  for (let i = n - 1, p = -1; i >= 0; i -= 1) { next[i] = p; if (probs[i] > 0.6) p = i; }
  return rows.map((base, i) => {
    const row = [], b = blocks[i];
    add2(row, 'p', probs[i]);
    for (const d of [-4, -3, -2, -1, 1, 2, 3, 4]) add2(row, `p${d}`, probs[i + d] ?? -1);
    for (const [name, map, key] of [['group', groups, b.signature], ['parent', parents, b.node.parent], ['grand', grand, b.node.parent?.parent ?? null]]) {
      const g = map.get(key), rest = g.c - b.chars;
      add2(row, `${name}_mean`, g.p / g.c); add2(row, `${name}_rest`, rest > 0 ? (g.p - probs[i] * b.chars) / rest : -1); add2(row, `${name}_max`, g.max); add2(row, `${name}_n`, g.n); add2(row, `${name}_mass`, g.p / (mass || 1));
    }
    let a = 0, c = 0; for (let k = Math.max(0, i - 5); k <= Math.min(n - 1, i + 5); k += 1) { a += probs[k] * blocks[k].chars; c += blocks[k].chars; }
    add2(row, 'win_mean', a / c);
    let up = 0, upc = 0; for (let k = Math.max(0, i - 8); k < i; k += 1) { up += probs[k] * blocks[k].chars; upc += blocks[k].chars; } add2(row, 'before_mean', upc ? up / upc : -1);
    let dn = 0, dnc = 0; for (let k = i + 1; k <= Math.min(n - 1, i + 8); k += 1) { dn += probs[k] * blocks[k].chars; dnc += blocks[k].chars; } add2(row, 'after_mean', dnc ? dn / dnc : -1);
    add2(row, 'mass_before', prefix[i] / (mass || 1)); add2(row, 'mass', log(mass)); add2(row, 'top', top);
    add2(row, 'from_first', first < 0 ? -999 : i - first); add2(row, 'to_last', last < 0 ? -999 : last - i);
    add2(row, 'gap_before', previous[i] < 0 ? 999 : i - previous[i]); add2(row, 'gap_after', next[i] < 0 ? 999 : next[i] - i);
    for (const v of base) row.push(v);
    return row;
  });
}
