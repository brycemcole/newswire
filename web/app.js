const $ = (selector) => document.querySelector(selector);
const STORAGE_SAVED = 'newswire:saved';
const STORAGE_TZ = 'newswire:tz';
const TIMEZONES = ['UTC', 'ET', 'Local'];
const MARKET_STRIP_SYMBOLS = [
  { query: 'SPY', label: 'SPY' },
  { query: 'QQQ', label: 'QQQ' },
  { query: 'IWM', label: 'IWM' },
  { query: '^VIX', label: 'VIX' },
  { query: '^TNX', label: '10Y' },
];

function loadSaved() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_SAVED) || '[]');
    return Array.isArray(raw) ? raw.filter((s) => s && typeof s.id === 'string' && typeof s.title === 'string') : [];
  } catch { return []; }
}
function persistSaved(items) {
  try { localStorage.setItem(STORAGE_SAVED, JSON.stringify(items.slice(0, 100))); } catch { /* ignore storage quota */ }
}
function loadTz() {
  try {
    const tz = localStorage.getItem(STORAGE_TZ);
    return TIMEZONES.includes(tz) ? tz : 'UTC';
  } catch { return 'UTC'; }
}

const state = {
  token: '',
  stories: [],
  saved: loadSaved(),
  tz: loadTz(),
  view: 'wire',
  cursor: null,
  category: '',
  ticker: '',
  q: '',
  priority: '',
  selected: null,
  inspectorMode: null, // 'story' | 'ticker' | null
  inspectedTicker: null,
  tickerPeriod: '1mo',
  returnStoryId: null,
  tickerGen: 0,
  extracted: Object.create(null),
  extracting: null,
  marketSession: null,
  marketQuotes: [],
  generation: 0,
  busy: false,
  loaded: false,
};

let poll;
let searchTimer;

function tzOption() {
  if (state.tz === 'UTC') return { timeZone: 'UTC' };
  if (state.tz === 'ET') return { timeZone: 'America/New_York' };
  return {};
}
function tzSuffix() {
  if (state.tz === 'UTC') return 'UTC';
  if (state.tz === 'ET') return 'ET';
  return 'Local';
}
const formatTime = (value) => new Date(value).toLocaleTimeString('en-GB', { ...tzOption(), hour: '2-digit', minute: '2-digit' });
const formatDate = (value, includeYear = false) => new Date(value).toLocaleDateString('en-GB', { ...tzOption(), day: '2-digit', month: 'short', ...(includeYear && { year: 'numeric' }) });
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const wireStopwords = new Set(['that', 'this', 'with', 'from', 'after', 'over', 'into', 'amid', 'about', 'their', 'they', 'will', 'would', 'could', 'says', 'said', 'than', 'more', 'have', 'been', 'what', 'when', 'where', 'which', 'while', 'report', 'reports', 'news']);
const primarySources = new Set([
  'reuters', 'bloomberg', 'bloomberg news', 'bloomberg markets',
  'wall street journal', 'the wall street journal', 'wsj',
  'financial times', 'ft', 'associated press', 'ap news', 'ap',
  'cnbc', 'marketwatch', 'new york times', 'the new york times', 'nyt',
  'semafor', 'axios', 'federal reserve', 'bureau of economic analysis',
  'european central bank', 'sec', 'eia',
]);
const lowSignalSources = new Set([
  'seeking alpha', 'motley fool', 'the motley fool', 'benzinga',
  'tipranks', 'zacks', 'investorplace', 'simply wall st',
  'pr newswire', 'globenewswire', 'business wire',
]);
const normSource = (source) => String(source || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function wireTitle(story) {
  let text = String(story.title || '').replace(/\s+/g, ' ').trim();
  const suffix = story.source ? ` - ${story.source}` : '';
  if (suffix && text.length > suffix.length + 12 && text.toLowerCase().endsWith(suffix.toLowerCase())) text = text.slice(0, -suffix.length).trim();
  text = text.replace(/^(?:UPDATE\s+\d+|WRAPUP\s+\d+|CORRECTED|REFILE|BRIEF|EXCLUSIVE|BREAKING|WATCH|LIVE(?:\s+UPDATES?)?|Here(?:'|’)?s\s+Why)\s*[-–—:]?\s*/i, (m) => (text.length - m.length >= 16 ? '' : m));
  text = text.replace(/\s*\((?:NASDAQ|NYSE|AMEX|OTC|TSX|LSE)\s*:\s*[A-Z]{1,5}(?:\.[A-Z])?\)/gi, '');
  text = text.replace(/\s*[-–—|]\s*(?:What Investors Need to Know|What to Know|Live Updates)$/i, '');
  return text.replace(/\s+/g, ' ').trim() || story.title;
}
function shortSource(source) {
  const map = { 'the wall street journal': 'WSJ', 'wall street journal': 'WSJ', 'financial times': 'FT', 'yahoo finance': 'Yahoo', 'the new york times': 'NYT', 'new york times': 'NYT', 'associated press': 'AP', 'ap news': 'AP', 'bloomberg news': 'Bloomberg', 'federal reserve': 'Fed', 'bureau of economic analysis': 'BEA', 'european central bank': 'ECB' };
  return map[String(source || '').trim().toLowerCase()] || source;
}
function storyKeywords(story) {
  return new Set(String(story.title || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !wireStopwords.has(w)));
}

// Strict allowlist HTML sanitizer matching API.md supported subset:
// p, br, h1-h6, ul/ol/li, blockquote, pre, hr, a (http/https only), strong/em/u/s/code
const ALLOWED_TAGS = new Set(['P', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'HR', 'A', 'STRONG', 'EM', 'U', 'S', 'CODE', 'B', 'I']);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'FORM', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'IMG', 'VIDEO', 'AUDIO']);
const VOID_TAGS = new Set(['BR', 'HR']);

function sanitizeNode(node) {
  if (node.nodeType === Node.TEXT_NODE) return escape(node.textContent || '');
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const tag = node.tagName.toUpperCase();
  if (DROP_TAGS.has(tag)) return '';
  const inner = Array.from(node.childNodes).map(sanitizeNode).join('');
  if (!ALLOWED_TAGS.has(tag)) return inner;
  if (VOID_TAGS.has(tag)) return `<${tag.toLowerCase()}>`;
  if (tag === 'A') {
    const rawHref = (node.getAttribute('href') || '').trim();
    const parsed = URL.canParse(rawHref) ? new URL(rawHref) : null;
    if (parsed && ['https:', 'http:'].includes(parsed.protocol)) {
      return `<a href="${escape(parsed.href)}" target="_blank" rel="noopener noreferrer">${inner || escape(parsed.href)}</a>`;
    }
    return inner;
  }
  const outTag = tag === 'B' ? 'strong' : tag === 'I' ? 'em' : tag.toLowerCase();
  return `<${outTag}>${inner}</${outTag}>`;
}

function renderBodyMarkup(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (!/<\/?[a-z][a-z0-9]*(?:\s[^>]*)?>/i.test(text)) {
    return `<div class="body plain">${escape(text)}</div>`;
  }
  const doc = new DOMParser().parseFromString(text, 'text/html');
  const html = Array.from(doc.body.childNodes).map(sanitizeNode).join('').trim();
  return html ? `<div class="body">${html}</div>` : '';
}

function isSaved(id) {
  return state.saved.some((s) => s.id === id);
}
function updateSavedBadge() {
  const countEl = $('#saved-count');
  if (!countEl) return;
  countEl.textContent = String(state.saved.length);
  countEl.hidden = state.saved.length === 0;
}
function toggleSaveStory(story) {
  if (!story) return;
  if (isSaved(story.id)) {
    state.saved = state.saved.filter((s) => s.id !== story.id);
  } else {
    state.saved = [story, ...state.saved.filter((s) => s.id !== story.id)].slice(0, 100);
  }
  persistSaved(state.saved);
  updateSavedBadge();
  render();
  if (state.inspectorMode === 'story' && state.selected === story.id) detail(story.id, 'save');
}

function activeStoryPool() {
  if (state.view === 'saved') {
    return state.saved.filter((s) => {
      if (state.priority && s.priority !== state.priority) return false;
      if (state.ticker && !(s.tickers || []).includes(state.ticker)) return false;
      if (state.q) {
        const hay = `${s.title} ${s.source} ${(s.tickers || []).join(' ')}`.toLowerCase();
        if (!hay.includes(state.q.toLowerCase())) return false;
      }
      return true;
    });
  }
  return state.stories;
}

function partitionStories(stories) {
  const filtered = Boolean(state.view === 'saved' || state.category || state.ticker || state.q || state.priority);
  if (filtered || stories.length < 3) return { top: [], wire: stories, ordered: stories };
  const now = Date.now();
  const todayKey = formatDate(now, true);
  const candidates = [];
  for (let idx = 0; idx < stories.length; idx++) {
    const story = stories[idx];
    const tags = story.tags || [];
    const routine = !tags.includes('systemic-event') && !tags.includes('material-company-event') && (tags.includes('routine-company-update') || tags.includes('feature'));
    if (routine) continue;
    const ageMs = Math.max(0, now - Date.parse(story.published_at));
    if (formatDate(story.published_at, true) !== todayKey && ageMs > 18 * 3600000) continue;
    const src = normSource(story.source);
    const primary = primarySources.has(src);
    const lowSignal = lowSignalSources.has(src);
    const isBreaking = story.priority === 'breaking';
    const isUrgent = story.priority === 'urgent';
    const isCorroborated = tags.includes('corroborated-velocity');
    const isSystemic = tags.includes('systemic-event');
    const isMarketMover = tags.includes('us-market-movers');
    const isMaterial = tags.includes('material-company-event');
    const qualifies =
      isBreaking ||
      (isUrgent && (!lowSignal || isCorroborated)) ||
      (isCorroborated && !lowSignal) ||
      (isMarketMover && primary) ||
      (isSystemic && primary && !tags.includes('feature'));
    if (!qualifies) continue;
    let weight = 0;
    if (isBreaking) weight += 12;
    else if (isUrgent) weight += 7;
    if (isCorroborated) weight += 4;
    if (isMarketMover) weight += 2.8;
    if (isSystemic) weight += 2.0;
    if (isMaterial && primary) weight += 0.8;
    const hours = ageMs / 3600000;
    const srcMult = primary ? 1.3 : lowSignal ? 0.35 : 0.75;
    const score = Math.pow(0.5, hours / 18) * Math.max(weight, 1) * srcMult;
    candidates.push({ story, score, idx });
  }
  candidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const top = [];
  const topWords = [];
  const topIds = new Set();
  for (const { story } of candidates) {
    if (top.length >= 5) break;
    const words = storyKeywords(story);
    const overlaps = words.size >= 3 && topWords.some((existing) => {
      if (existing.size < 3) return false;
      let shared = 0;
      for (const w of words) if (existing.has(w)) shared++;
      return shared >= 3 && shared / (existing.size + words.size - shared) >= 0.3;
    });
    if (overlaps) continue;
    top.push(story);
    topWords.push(words);
    topIds.add(story.id);
  }
  const wire = stories
    .filter((s) => !topIds.has(s.id))
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
  return { top, wire, ordered: [...top, ...wire] };
}
function orderedStories() { return partitionStories(activeStoryPool()).ordered; }

function notice(text, error = false) { $('#notice').textContent = text; $('#notice').className = error ? 'error' : ''; }
function status(text, normal = false, showLastCheck = false) {
  const label = $('#status');
  label.textContent = text;
  label.parentElement.hidden = normal;
  $('#updated').hidden = !showLastCheck || !$('#updated').textContent;
}
function checked() {
  $('#updated').textContent = `Last checked at ${formatTime(Date.now())} ${tzSuffix()}`;
  status('CONNECTED', true);
}

function query(cursor) {
  const params = new URLSearchParams({ limit: '50' });
  for (const key of ['category', 'ticker', 'q', 'priority']) if (state[key]) params.set(key, state[key]);
  if (cursor) params.set('cursor', cursor);
  return params;
}
async function apiFetch(path, signal = AbortSignal.timeout(20000)) {
  const response = await fetch(path, { headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store', signal });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error?.message || `Request failed (${response.status}).`);
  }
  return response.json();
}
async function request(cursor, signal = AbortSignal.timeout(45000)) {
  return apiFetch(`/v1/stories?${query(cursor)}`, signal);
}

function renderActiveFilters() {
  const el = $('#active-filters');
  if (!el) return;
  const chips = [];
  if (state.ticker) {
    chips.push(`<button type="button" class="filter-chip" data-clear-ticker="1">Ticker: ${escape(state.ticker)} ×</button>`);
  }
  el.innerHTML = chips.join('');
  el.hidden = chips.length === 0;
  $('#page-title').textContent = state.view === 'saved' ? 'Saved stories' : state.ticker ? `${state.ticker} news` : 'Latest news';
}

function renderRow(s, rank = null) {
  const stamp = rank !== null
    ? `<div class="stamp"><span class="rank ${s.priority !== 'normal' ? escape(s.priority) : ''}">${rank}</span><small>${formatTime(s.published_at)}</small></div>`
    : `<div class="stamp"><span class="${s.priority !== 'normal' ? escape(s.priority) : ''}">${formatTime(s.published_at)}</span><small>${escape(shortSource(s.source))}</small></div>`;
  const tickers = (s.tickers || []).slice(0, 4).map((t) => `<button type="button" class="ticker" data-ticker="${escape(t)}" title="Inspect ${escape(t)}">${escape(t)}</button>`).join('');
  const priority = s.priority !== 'normal' ? `<span class="${escape(s.priority)}">${escape(s.priority)}</span>` : '';
  const sourceInline = rank !== null ? `<span class="source-inline">${escape(shortSource(s.source))}</span>` : '';
  const category = s.category && s.category !== 'general' ? `<span class="category">${escape(s.category)}</span>` : '';
  const savedMark = isSaved(s.id) ? '<span class="saved-mark">Saved</span>' : '';
  return `<div class="story ${rank !== null ? 'top-story ' : ''}${state.selected === s.id ? 'selected' : ''}" role="button" tabindex="0" data-id="${escape(s.id)}">${stamp}<div class="story-main"><div class="story-title">${escape(wireTitle(s))}</div><div class="meta">${priority}${tickers}${sourceInline}${category}${savedMark}</div></div></div>`;
}

function render() {
  renderActiveFilters();
  updateSavedBadge();
  const pool = activeStoryPool();
  const { top, wire } = partitionStories(pool);
  const parts = [];
  if (top.length) {
    parts.push('<div class="section-bar"><span>Top Today</span><span>Ranked by impact</span></div>');
    parts.push(...top.map((s, i) => renderRow(s, i + 1)));
    if (wire.length) parts.push('<div class="section-bar"><span>Wire</span><span>Newest first</span></div>');
  }
  parts.push(...wire.map((s) => renderRow(s)));
  $('#stories').innerHTML = parts.join('');
  $('#load-more').hidden = state.view === 'saved' || !state.cursor;
  const count = pool.length;
  $('#count').textContent = state.view === 'saved'
    ? `${count} saved ${count === 1 ? 'story' : 'stories'}`
    : `${count} ${count === 1 ? 'story' : 'stories'} loaded`;
  $('#count').hidden = count === 0;
  if (state.view === 'saved') {
    notice(count ? '' : 'No saved stories yet. Press S or click Save on any headline.');
  } else if (state.loaded && !count) {
    notice(state.q || state.category || state.ticker || state.priority ? 'No stories match these filters.' : 'No stories yet.');
  }
}

function resetInspector() {
  state.inspectorMode = null;
  state.inspectedTicker = null;
  state.returnStoryId = null;
  const detailEl = $('#detail');
  detailEl.classList.remove('open');
  detailEl.innerHTML = '<div class="inspector-empty"><p>Select a headline to read the story, or click any ticker for live quotes and price history.</p></div>';
  renderMarketStrip();
}

async function requestPriority(priority, limit) {
  try {
    const params = new URLSearchParams({ limit: String(limit), priority });
    const payload = await apiFetch(`/v1/stories?${params}`, AbortSignal.timeout(15000));
    return payload.stories || [];
  } catch {
    return [];
  }
}

function formatCountdown(targetIso) {
  const diffMin = Math.round((Date.parse(targetIso) - Date.now()) / 60000);
  if (!Number.isFinite(diffMin) || diffMin <= 0) return '';
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function renderMarketStrip() {
  const pill = $('#session-pill');
  const strip = $('#market-strip');
  const quotesEl = $('#market-quotes');
  const metaEl = $('#market-meta');
  if (state.marketSession && pill) {
    const phase = state.marketSession.phase;
    let label = 'US Markets closed';
    if (phase === 'open') {
      const left = formatCountdown(state.marketSession.close);
      label = left ? `Market open · closes in ${left}` : 'Market open';
    } else if (phase === 'premarket') {
      const left = formatCountdown(state.marketSession.next_open);
      label = left ? `Pre-market · opens in ${left}` : 'Pre-market';
    } else {
      const left = formatCountdown(state.marketSession.next_open);
      label = left ? `Closed · opens in ${left}` : 'Market closed';
    }
    pill.className = `session-pill ${escape(phase)}`;
    pill.innerHTML = `<span class="dot" aria-hidden="true"></span><span>${escape(label)}</span>`;
    pill.hidden = false;
  } else if (pill) {
    pill.hidden = true;
  }

  if (!strip || !quotesEl) return;
  if (!state.marketQuotes.length) {
    strip.hidden = true;
    return;
  }
  quotesEl.innerHTML = state.marketQuotes.map((row) => {
    const meta = MARKET_STRIP_SYMBOLS.find((m) => m.query === row.symbol) || { query: row.symbol, label: row.symbol };
    const chg = typeof row.change === 'number' && Number.isFinite(row.change) ? row.change : null;
    const cls = chg === null ? 'flat' : chg > 0 ? 'up' : chg < 0 ? 'down' : 'flat';
    const chgText = chg === null ? '' : `${chg > 0 ? '+' : ''}${chg.toFixed(2)}%`;
    const stale = /stale/i.test(String(row.detail || ''));
    const active = state.inspectorMode === 'ticker' && state.inspectedTicker === row.symbol;
    return `<button type="button" class="quote-chip ${active ? 'active' : ''}" data-ticker="${escape(row.symbol)}" title="${escape(row.detail || row.label)}"><span class="sym">${escape(meta.label)}</span><span class="px">${escape(row.value)}</span>${chgText ? `<span class="chg ${cls}">${escape(chgText)}</span>` : ''}${stale ? '<span class="stale-tag">stale</span>' : ''}</button>`;
  }).join('');
  const latestObs = state.marketQuotes.map((r) => r.date).filter(Boolean).sort().at(-1);
  if (metaEl) {
    metaEl.textContent = latestObs ? `Observed ${formatTime(latestObs)} ${tzSuffix()}` : '';
  }
  strip.hidden = false;
}

async function refreshMarketStrip() {
  if (!state.token) return;
  const syms = MARKET_STRIP_SYMBOLS.map((m) => m.query).join(',');
  const [session, quotePayload] = await Promise.all([
    apiFetch('/v1/market-session', AbortSignal.timeout(10000)).catch(() => null),
    apiFetch(`/v1/data/quote?symbols=${encodeURIComponent(syms)}`, AbortSignal.timeout(12000)).catch(() => null),
  ]);
  if (session && typeof session.phase === 'string') state.marketSession = session;
  const rows = quotePayload?.sections?.[0]?.rows;
  if (Array.isArray(rows) && rows.length) {
    state.marketQuotes = rows.filter((r) => r && r.symbol && r.value && r.value !== 'unavailable');
  }
  renderMarketStrip();
}

async function load(older = false) {
  if (!state.token) return;
  if (state.view === 'saved') { render(); return; }
  if (older && (state.busy || !state.cursor || searchTimer !== undefined)) return;
  const generation = ++state.generation;
  poll?.abort();
  state.busy = true;
  $('#load-more').disabled = true;
  status('Refreshing…', !state.stories.length);
  notice(state.stories.length ? '' : 'Loading stories…');
  try {
    const includeDayTop = !older && !state.category && !state.ticker && !state.q && !state.priority;
    const [data, breaking, urgent] = await Promise.all([
      request(older ? state.cursor : null),
      includeDayTop ? requestPriority('breaking', 10) : Promise.resolve([]),
      includeDayTop ? requestPriority('urgent', 15) : Promise.resolve([]),
    ]);
    if (generation !== state.generation) return;
    if (older) {
      state.stories = [...state.stories, ...data.stories.filter((s) => !state.stories.some((existing) => existing.id === s.id))];
    } else {
      const cutoff = Date.now() - 24 * 3600000;
      const seen = new Set(data.stories.map((s) => s.id));
      const extras = [...breaking, ...urgent].filter((s) => Date.parse(s.published_at) >= cutoff && !seen.has(s.id) && seen.add(s.id));
      state.stories = [...data.stories, ...extras];
    }
    if (!older && state.inspectorMode === 'story' && state.selected && !state.stories.some((story) => story.id === state.selected)) {
      state.selected = null; resetInspector();
    }
    state.cursor = data.next_cursor;
    state.loaded = true;
    $('#new-stories').hidden = true;
    notice(''); render();
    if ($('#detail').classList.contains('open') && state.inspectorMode === 'story' && state.selected) detail(state.selected);
    checked();
  } catch (error) {
    if (generation === state.generation) {
      status('Couldn’t refresh stories', !state.stories.length, true);
      notice(error.message, true);
    }
  } finally {
    if (generation === state.generation) { state.busy = false; $('#load-more').disabled = false; }
  }
}

function closeDetail() {
  const id = state.selected;
  state.selected = null;
  resetInspector();
  render();
  document.querySelector(`#stories [data-id="${CSS.escape(id || '')}"]`)?.focus();
}

function detail(id, preserveAction = null) {
  const list = orderedStories();
  const s = list.find((story) => story.id === id) || state.stories.find((story) => story.id === id) || state.saved.find((story) => story.id === id);
  if (!s) return;
  const currentAction = $('#detail').contains(document.activeElement) ? document.activeElement.dataset.inspectorAction : null;
  preserveAction ||= currentAction;
  state.selected = id;
  state.inspectorMode = 'story';
  state.inspectedTicker = null;
  render();
  renderMarketStrip();
  const index = list.findIndex((story) => story.id === id);
  const posText = index >= 0 ? `${index + 1} of ${list.length} loaded` : 'Story';
  const controls = `<div class="report-controls"><button type="button" id="report-prev" data-inspector-action="previous" ${index <= 0 ? 'disabled' : ''}>← Previous</button><span id="report-position">${posText}</span><button type="button" id="report-next" data-inspector-action="next" ${index < 0 || index === list.length - 1 ? 'disabled' : ''}>Next →</button><button type="button" id="report-close" class="close-detail" data-inspector-action="close">Close</button></div>`;
  const url = URL.canParse(s.url) ? new URL(s.url) : null;
  const validUrl = url && ['https:', 'http:'].includes(url.protocol);
  const sourceLink = validUrl ? `<a class="source-link" href="${escape(url.href)}" target="_blank" rel="noopener noreferrer">Read original ↗</a>` : '';
  const tickersHtml = (s.tickers || []).length
    ? `<div class="report-tickers">${s.tickers.map((t) => `<button type="button" class="ticker" data-ticker="${escape(t)}">$${escape(t)}</button>`).join('')}</div>`
    : '';
  const saved = isSaved(s.id);
  const extracted = state.extracted[s.id];
  const isExtracting = state.extracting === s.id;
  const extractBtn = validUrl && !extracted?.paragraphs?.length
    ? `<button type="button" data-inspector-action="extract" ${isExtracting ? 'disabled' : ''}>${isExtracting ? 'Loading article…' : 'Load full article'}</button>`
    : '';
  const actionsHtml = `<div class="report-actions"><button type="button" data-inspector-action="save" class="${saved ? 'saved' : ''}">${saved ? '★ Saved' : '☆ Save'}</button>${extractBtn}</div>`;

  let extractedHtml = '';
  if (extracted?.error) {
    extractedHtml = `<div class="extract-status error">Couldn’t extract full text (${escape(extracted.error)}). Use the original source link below.</div>`;
  } else if (extracted?.paragraphs?.length) {
    const metaParts = [extracted.site, extracted.author, extracted.word_count ? `${extracted.word_count} words` : ''].filter(Boolean);
    extractedHtml = `<div class="extracted-meta">Extracted article${metaParts.length ? ` · ${escape(metaParts.join(' · '))}` : ''}</div><div class="body">${extracted.paragraphs.map((p) => `<p>${escape(p)}</p>`).join('')}</div>`;
  }

  const bodyHtml = renderBodyMarkup(s.body);
  const summaryHtml = s.summary ? `<p class="summary">${escape(s.summary)}</p>` : '';
  $('#detail').innerHTML = `${controls}<article class="report"><h2>${escape(s.title)}</h2><p class="byline">${escape(s.source)} · <time datetime="${escape(s.published_at)}">${escape(formatDate(s.published_at, true))} at ${escape(formatTime(s.published_at))} ${escape(tzSuffix())}</time>${s.priority !== 'normal' ? ` · <strong class="${escape(s.priority)}">${escape(s.priority)}</strong>` : ''}</p>${tickersHtml}${actionsHtml}${summaryHtml}${bodyHtml}${extractedHtml}<dl><dt>Reported by</dt><dd>${escape(s.agent)}</dd>${(s.tags || []).length ? `<dt>Tags</dt><dd>${s.tags.map(escape).join(', ')}</dd>` : ''}</dl>${sourceLink}</article>`;
  $('#detail').classList.add('open');
  $('#detail').scrollTop = 0;
  if (preserveAction) {
    const target = $(`[data-inspector-action="${preserveAction}"]`);
    (target && !target.disabled ? target : $('#report-close')).focus({ preventScroll: true });
  }
}

async function extractStory(id) {
  const s = orderedStories().find((x) => x.id === id) || state.stories.find((x) => x.id === id) || state.saved.find((x) => x.id === id);
  if (!s || !s.url || state.extracting === id) return;
  state.extracting = id;
  detail(id, 'extract');
  try {
    const result = await apiFetch(`/v1/extract?url=${encodeURIComponent(s.url)}`, AbortSignal.timeout(20000));
    state.extracted[id] = result;
  } catch (err) {
    state.extracted[id] = { error: err.message || 'unavailable' };
  } finally {
    if (state.extracting === id) state.extracting = null;
    if (state.inspectorMode === 'story' && state.selected === id) detail(id);
  }
}

function buildChartSvg(points, positive) {
  if (!Array.isArray(points) || points.length < 2) return '';
  const values = points.map((p) => Number(p.value)).filter(Number.isFinite);
  if (values.length < 2) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(max - min, 1e-6);
  const W = 340;
  const H = 128;
  const padY = 10;
  const coords = points.map((p, i) => {
    const x = (i / (points.length - 1)) * W;
    const y = padY + (1 - (p.value - min) / span) * (H - padY * 2);
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  });
  const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join(' ');
  const area = `${line} L${W} ${H} L0 ${H} Z`;
  const stroke = positive ? '#3ecf8e' : '#ff7777';
  const fill = positive ? 'rgba(62,207,142,0.14)' : 'rgba(255,119,119,0.14)';
  const [lx, ly] = coords[coords.length - 1];
  return `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Price history chart"><path d="${area}" fill="${fill}"/><path d="${line}" fill="none" stroke="${stroke}" stroke-width="1.8"/><circle cx="${lx}" cy="${ly}" r="3" fill="${stroke}"/></svg>`;
}

async function inspectTicker(symbol, period = state.tickerPeriod || '1mo') {
  const sym = String(symbol || '').trim().toUpperCase();
  if (!sym || !state.token) return;
  if (state.inspectorMode === 'story' && state.selected) state.returnStoryId = state.selected;
  state.inspectorMode = 'ticker';
  state.inspectedTicker = sym;
  state.tickerPeriod = period;
  const gen = ++state.tickerGen;
  renderMarketStrip();

  const backBtn = state.returnStoryId ? `<button type="button" data-inspector-action="back-story">← Story</button>` : '<span></span>';
  const topBar = `<div class="report-controls ticker-controls">${backBtn}<span class="ticker-head-title">${escape(sym)}</span><button type="button" id="report-close" class="close-detail" data-inspector-action="close">Close</button></div>`;
  $('#detail').innerHTML = `${topBar}<div class="ticker-panel"><p class="ticker-provenance">Loading ${escape(sym)} quote and history…</p></div>`;
  $('#detail').classList.add('open');
  $('#detail').scrollTop = 0;

  const [quoteRes, histRes, storiesRes] = await Promise.all([
    apiFetch(`/v1/data/quote?symbols=${encodeURIComponent(sym)}`, AbortSignal.timeout(12000)).catch(() => null),
    apiFetch(`/v1/data/stock/history?symbol=${encodeURIComponent(sym)}&period=${encodeURIComponent(period)}`, AbortSignal.timeout(12000)).catch(() => null),
    apiFetch(`/v1/stories?ticker=${encodeURIComponent(sym)}&limit=8`, AbortSignal.timeout(12000)).catch(() => null),
  ]);
  if (gen !== state.tickerGen || state.inspectorMode !== 'ticker' || state.inspectedTicker !== sym) return;

  const qRow = quoteRes?.sections?.[0]?.rows?.find((r) => r.symbol === sym) || quoteRes?.sections?.[0]?.rows?.[0] || null;
  const chg = typeof qRow?.change === 'number' && Number.isFinite(qRow.change) ? qRow.change : null;
  const stale = /stale/i.test(String(qRow?.detail || ''));
  const points = histRes?.chart?.points || [];
  const firstVal = points.length >= 2 ? points[0].value : null;
  const lastVal = points.length >= 2 ? points[points.length - 1].value : null;
  const periodRet = firstVal && lastVal ? ((lastVal - firstVal) / firstVal) * 100 : null;
  const positive = periodRet !== null ? periodRet >= 0 : (chg ?? 0) >= 0;
  const minVal = points.length ? Math.min(...points.map((p) => p.value)) : null;
  const maxVal = points.length ? Math.max(...points.map((p) => p.value)) : null;

  const periods = ['1mo', '3mo', '6mo', 'ytd', '1y'];
  const periodTabs = `<div class="period-tabs">${periods.map((p) => `<button type="button" data-ticker-period="${p}" class="${p === period ? 'selected' : ''}">${p}</button>`).join('')}</div>`;
  const chartBlock = points.length >= 2
    ? `<div class="chart-box"><div class="chart-header"><span>${escape(period.toUpperCase())} ${periodRet !== null ? `${periodRet >= 0 ? '+' : ''}${periodRet.toFixed(2)}%` : ''}</span><span>L ${minVal.toFixed(2)} · H ${maxVal.toFixed(2)}</span></div>${buildChartSvg(points, positive)}<div class="chart-axis"><span>${escape(points[0].x)}</span><span>${escape(points[points.length - 1].x)}</span></div></div>`
    : `<div class="chart-box"><p class="ticker-provenance">Price history unavailable for ${escape(sym)} (${escape(period)}).</p></div>`;

  const filterActive = state.ticker === sym;
  const filterBtn = `<button type="button" data-inspector-action="filter-ticker" data-filter-symbol="${escape(sym)}">${filterActive ? `Showing ${escape(sym)} wire (clear)` : `Filter wire by ${escape(sym)}`}</button>`;
  const predictBtn = `<button type="button" data-inspector-action="predict-ticker" data-predict-symbol="${escape(sym)}">Predict &amp; trade →</button>`;
  const related = Array.isArray(storiesRes?.stories) ? storiesRes.stories : [];
  const relatedHtml = related.length
    ? related.map((st) => `<button type="button" class="related-story" data-open-story="${escape(st.id)}"><strong>${escape(wireTitle(st))}</strong><small>${escape(shortSource(st.source))} · ${escape(formatDate(st.published_at))} ${escape(formatTime(st.published_at))} ${escape(tzSuffix())}</small></button>`).join('')
    : '<p class="ticker-provenance">No recent wire stories tagged with this ticker.</p>';

  // Store fetched ticker stories so clicking one can open it directly even if not in current page
  for (const st of related) {
    if (!state.stories.some((x) => x.id === st.id)) state.stories = [...state.stories, st];
  }

  const formatProvenance = (raw) => String(raw || '').replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (iso) => `${formatDate(iso)} ${formatTime(iso)} ${tzSuffix()}`);
  const priceHtml = qRow && qRow.value !== 'unavailable'
    ? `<div class="ticker-price-row"><span class="ticker-price">${escape(qRow.value)}</span>${chg !== null ? `<span class="ticker-change ${chg >= 0 ? 'up' : 'down'}">${chg > 0 ? '+' : ''}${chg.toFixed(2)}%</span>` : ''}</div><p class="ticker-provenance ${stale ? 'stale' : ''}">${escape(formatProvenance(qRow.detail || (qRow.date ? `Observed ${qRow.date}` : 'Source timestamp unavailable')))}</p>`
    : `<p class="ticker-provenance stale">Live quote unavailable for ${escape(sym)}.</p>`;

  $('#detail').innerHTML = `${topBar}<div class="ticker-panel"><div class="ticker-hero"><h2>${escape(sym)}</h2></div><p class="ticker-name">${escape(qRow?.label || histRes?.title || sym)}</p>${priceHtml}<div class="report-actions">${filterBtn}${predictBtn}</div>${periodTabs}${chartBlock}<div class="ticker-section-title">Wire headlines (${related.length})</div>${relatedHtml}</div>`;
}

$('#detail').onclick = (event) => {
  const tickerBtn = event.target.closest('[data-ticker]');
  if (tickerBtn) {
    inspectTicker(tickerBtn.dataset.ticker);
    return;
  }
  const periodBtn = event.target.closest('[data-ticker-period]');
  if (periodBtn && state.inspectedTicker) {
    inspectTicker(state.inspectedTicker, periodBtn.dataset.tickerPeriod);
    return;
  }
  const openStory = event.target.closest('[data-open-story]');
  if (openStory) {
    detail(openStory.dataset.openStory);
    return;
  }
  const actionEl = event.target.closest('[data-inspector-action]');
  const action = actionEl?.dataset.inspectorAction;
  if (!action) return;
  if (action === 'close') { closeDetail(); return; }
  if (action === 'back-story' && state.returnStoryId) { detail(state.returnStoryId); return; }
  if (action === 'predict-ticker') {
    const sym = actionEl.dataset.predictSymbol || '';
    if (sym && window.NewswireTerminal?.openPredictFor) window.NewswireTerminal.openPredictFor(sym);
    return;
  }
  if (action === 'filter-ticker') {
    const sym = actionEl.dataset.filterSymbol || '';
    state.ticker = state.ticker === sym ? '' : sym;
    state.view = 'wire';
    selectCategoryTab('');
    filterChanged();
    return;
  }
  if (action === 'save' && state.selected) {
    const s = orderedStories().find((x) => x.id === state.selected) || state.stories.find((x) => x.id === state.selected) || state.saved.find((x) => x.id === state.selected);
    toggleSaveStory(s);
    return;
  }
  if (action === 'extract' && state.selected) {
    extractStory(state.selected);
    return;
  }
  const list = orderedStories();
  const index = list.findIndex((story) => story.id === state.selected);
  if (action === 'previous' && index > 0) detail(list[index - 1].id, action);
  else if (action === 'next' && index >= 0 && index < list.length - 1) detail(list[index + 1].id, action);
};

$('#stories').onclick = (event) => {
  const tickerBtn = event.target.closest('[data-ticker]');
  if (tickerBtn) {
    event.stopPropagation();
    inspectTicker(tickerBtn.dataset.ticker);
    return;
  }
  const row = event.target.closest('[data-id]');
  if (row) detail(row.dataset.id);
};
$('#stories').onkeydown = (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('[data-id]');
  if (row && event.target === row) {
    event.preventDefault();
    detail(row.dataset.id);
  }
};
$('#market-quotes').onclick = (event) => {
  const chip = event.target.closest('[data-ticker]');
  if (chip) inspectTicker(chip.dataset.ticker);
};
$('#active-filters').onclick = (event) => {
  if (event.target.closest('[data-clear-ticker]')) {
    state.ticker = '';
    filterChanged();
  }
};

$('#connect').onclick = () => $('#settings').showModal();
$('#cancel').onclick = () => $('#settings').close();
$('#connection-form').onsubmit = (event) => {
  event.preventDefault();
  const token = $('#token').value.trim();
  if (!token) return;
  state.token = token;
  $('#updated').textContent = '';
  $('#token').value = '';
  $('#settings').close();
  $('#connect').textContent = 'Change token';
  filterChanged();
  refreshMarketStrip();
  window.NewswireTerminal?.onConnect?.();
};

function selectCategoryTab(category, isSavedTab = false) {
  $('#categories .selected')?.classList.remove('selected');
  if (isSavedTab) $('#saved-tab')?.classList.add('selected');
  else $(`#categories [data-category="${CSS.escape(category)}"]`)?.classList.add('selected');
}

function filterChanged() {
  clearTimeout(searchTimer);
  searchTimer = undefined;
  state.q = $('#search').value.trim();
  if (state.view === 'saved') {
    state.selected = null;
    resetInspector();
    render();
    return;
  }
  state.loaded = false;
  state.stories = [];
  state.cursor = null;
  state.selected = null;
  resetInspector();
  $('#new-stories').hidden = true;
  render();
  load();
}

$('#categories').onclick = (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.saved === '1') {
    state.view = 'saved';
    selectCategoryTab('', true);
    state.selected = null;
    resetInspector();
    render();
    return;
  }
  if (button.dataset.category === undefined) return;
  state.view = 'wire';
  state.category = button.dataset.category;
  selectCategoryTab(state.category, false);
  filterChanged();
};

$('#search').oninput = () => {
  clearTimeout(searchTimer);
  state.generation++;
  poll?.abort();
  searchTimer = setTimeout(filterChanged, 250);
};
$('#priority').onchange = () => { state.priority = $('#priority').value; filterChanged(); };
$('#refresh').onclick = () => {
  refreshMarketStrip();
  if (searchTimer === undefined) load();
  else filterChanged();
};
$('#load-more').onclick = () => load(true);
$('#new-stories').onclick = () => { window.scrollTo({ top: 0, behavior: 'instant' }); load(); };

$('#clock').onclick = () => {
  const idx = TIMEZONES.indexOf(state.tz);
  state.tz = TIMEZONES[(idx + 1) % TIMEZONES.length];
  try { localStorage.setItem(STORAGE_TZ, state.tz); } catch { /* ignore */ }
  tick();
  renderMarketStrip();
  render();
  if (state.inspectorMode === 'story' && state.selected) detail(state.selected);
  window.NewswireTerminal?.onTzChange?.();
};

function revealSelection() { document.querySelector(`#stories [data-id="${CSS.escape(state.selected || '')}"]`)?.scrollIntoView({ block: 'nearest' }); }

document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) || $('#settings').open) return;
  if (window.NewswireTerminal && window.NewswireTerminal.mode() !== 'wire') return;
  if (event.key === '/') { event.preventDefault(); $('#search').focus(); return; }
  if (event.key === 'Escape') { if ($('#detail').classList.contains('open')) closeDetail(); return; }
  if (event.key === 's' && state.selected) {
    const s = orderedStories().find((x) => x.id === state.selected);
    if (s) toggleSaveStory(s);
    return;
  }
  const list = orderedStories();
  if (!list.length || !['j', 'k', 'Enter', 'o'].includes(event.key)) return;
  const index = list.findIndex((story) => story.id === state.selected);
  if (event.key === 'Enter' || event.key === 'o') {
    if (state.selected && !$('#detail').classList.contains('open')) detail(state.selected);
    return;
  }
  const target = Math.max(0, Math.min(list.length - 1, index < 0 ? (event.key === 'j' ? 0 : list.length - 1) : index + (event.key === 'j' ? 1 : -1)));
  if (target === index) return;
  if ($('#detail').classList.contains('open')) detail(list[target].id); else { state.selected = list[target].id; render(); }
  revealSelection();
});

setInterval(async () => {
  if (!state.loaded || state.busy || poll || searchTimer !== undefined || document.hidden || state.view === 'saved') return;
  const generation = state.generation;
  const controller = new AbortController();
  poll = controller;
  try {
    const data = await request(null, AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]));
    if (generation !== state.generation) return;
    const newCount = data.stories.filter((s) => !state.stories.some((existing) => existing.id === s.id)).length;
    if (newCount) $('#new-stories').textContent = `Show ${newCount} new ${newCount === 1 ? 'story' : 'stories'}`;
    $('#new-stories').hidden = !newCount;
    checked();
  } catch {
    if (generation === state.generation) status('Connection lost. Retrying…', false, true);
  } finally { poll = undefined; }
}, 30000);

setInterval(() => {
  if (!document.hidden && state.token) refreshMarketStrip();
}, 60000);

function tick() {
  const nowStr = new Date().toLocaleTimeString('en-GB', tzOption());
  $('#clock').textContent = `${nowStr} ${tzSuffix()}`;
  const tzHead = $('#tz-head');
  if (tzHead) tzHead.textContent = tzSuffix();
}
tick();
setInterval(tick, 1000);
updateSavedBadge();
notice('Enter your access token to load the private feed.');

window.NewswireApp = {
  state,
  apiFetch,
  async apiPost(path, body, signal = AbortSignal.timeout(30000)) {
    const response = await fetch(path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${state.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body ?? {}),
      cache: 'no-store',
      signal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(payload?.error?.message || `Request failed (${response.status}).`);
    }
    return payload;
  },
  escape,
  formatTime,
  formatDate,
  tzSuffix,
  inspectTicker,
  openStory(id) {
    if (!id) return false;
    const found = state.stories.find((x) => x.id === id) || state.saved.find((x) => x.id === id);
    if (!found) return false;
    detail(id);
    return true;
  },
  openConnect() { $('#settings').showModal(); },
};
