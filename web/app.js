const $ = (selector) => document.querySelector(selector);
const state = { token: '', stories: [], cursor: null, category: '', q: '', priority: '', selected: null, generation: 0, busy: false, loaded: false };
let poll;
let searchTimer;
const formatTime = (value) => new Date(value).toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' });
const formatDate = (value, includeYear = false) => new Date(value).toLocaleDateString('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short', ...(includeYear && { year: 'numeric' }) });
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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
function partitionStories(stories) {
  const filtered = Boolean(state.category || state.q || state.priority);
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
function orderedStories() { return partitionStories(state.stories).ordered; }
function notice(text, error = false) { $('#notice').textContent = text; $('#notice').className = error ? 'error' : ''; }
function status(text, normal = false, showLastCheck = false) {
  const label = $('#status');
  label.textContent = text;
  label.parentElement.hidden = normal;
  $('#updated').hidden = !showLastCheck || !$('#updated').textContent;
}
function checked() {
  $('#updated').textContent = `Last checked at ${formatTime(Date.now())} UTC`;
  status('CONNECTED', true);
}
function query(cursor) {
  const params = new URLSearchParams({ limit: '50' });
  for (const key of ['category', 'q', 'priority']) if (state[key]) params.set(key, state[key]);
  if (cursor) params.set('cursor', cursor);
  return params;
}
async function request(cursor, signal = AbortSignal.timeout(45000)) {
  const response = await fetch(`/v1/stories?${query(cursor)}`, { headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store', signal });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error?.message || `Request failed (${response.status}).`);
  }
  return response.json();
}
function renderRow(s, rank = null) {
  const stamp = rank !== null
    ? `<div class="stamp"><span class="rank ${s.priority !== 'normal' ? escape(s.priority) : ''}">${rank}</span><small>${formatTime(s.published_at)}</small></div>`
    : `<div class="stamp"><span class="${s.priority !== 'normal' ? escape(s.priority) : ''}">${formatTime(s.published_at)}</span><small>${escape(shortSource(s.source))}</small></div>`;
  const tickers = (s.tickers || []).slice(0, 3).map((t) => `<span class="ticker">${escape(t)}</span>`).join('');
  const priority = s.priority !== 'normal' ? `<span class="${escape(s.priority)}">${escape(s.priority)}</span>` : '';
  const sourceInline = rank !== null ? `<span class="source-inline">${escape(shortSource(s.source))}</span>` : '';
  const category = s.category && s.category !== 'general' ? `<span class="category">${escape(s.category)}</span>` : '';
  return `<button class="story ${rank !== null ? 'top-story ' : ''}${state.selected === s.id ? 'selected' : ''}" data-id="${escape(s.id)}">${stamp}<div class="story-main"><div class="story-title">${escape(wireTitle(s))}</div><div class="meta">${priority}${tickers}${sourceInline}${category}</div></div></button>`;
}
function render() {
  const { top, wire } = partitionStories(state.stories);
  const parts = [];
  if (top.length) {
    parts.push('<div class="section-bar"><span>Top Today</span><span>Ranked by impact</span></div>');
    parts.push(...top.map((s, i) => renderRow(s, i + 1)));
    if (wire.length) parts.push('<div class="section-bar"><span>Wire</span><span>Newest first</span></div>');
  }
  parts.push(...wire.map((s) => renderRow(s)));
  $('#stories').innerHTML = parts.join('');
  $('#load-more').hidden = !state.cursor;
  const count = state.stories.length;
  $('#count').textContent = `${count} ${count === 1 ? 'story' : 'stories'} loaded`;
  $('#count').hidden = count === 0;
  if (state.loaded && !count) {
    notice(state.q || state.category || state.priority ? 'No stories match these filters.' : 'No stories yet.');
  }
}
function resetInspector() {
  const detail = $('#detail');
  detail.classList.remove('open');
  detail.innerHTML = '<div class="inspector-empty"><p>Select a headline to read the story.</p></div>';
}
async function requestPriority(priority, limit) {
  try {
    const params = new URLSearchParams({ limit: String(limit), priority });
    const response = await fetch(`/v1/stories?${params}`, { headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!response.ok) return [];
    const payload = await response.json();
    return payload.stories || [];
  } catch {
    return [];
  }
}
async function load(older = false) {
  if (!state.token || (older && (state.busy || !state.cursor || searchTimer !== undefined))) return;
  const generation = ++state.generation;
  poll?.abort();
  state.busy = true;
  $('#load-more').disabled = true;
  status('Refreshing…', !state.stories.length);
  notice(state.stories.length ? '' : 'Loading stories…');
  try {
    const includeDayTop = !older && !state.category && !state.q && !state.priority;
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
    if (!older && state.selected && !state.stories.some((story) => story.id === state.selected)) {
      state.selected = null; resetInspector();
    }
    state.cursor = data.next_cursor;
    state.loaded = true;
    $('#new-stories').hidden = true;
    notice(''); render();
    if ($('#detail').classList.contains('open') && state.selected) detail(state.selected);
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
  state.selected = null; resetInspector(); render();
  document.querySelector(`#stories [data-id="${CSS.escape(id || '')}"]`)?.focus();
}
function detail(id, preserveAction = null) {
  const list = orderedStories();
  const s = list.find((story) => story.id === id);
  if (!s) return;
  const currentAction = $('#detail').contains(document.activeElement) ? document.activeElement.dataset.inspectorAction : null;
  preserveAction ||= currentAction;
  state.selected = id; render();
  const index = list.findIndex((story) => story.id === id);
  const controls = `<div class="report-controls"><button id="report-prev" data-inspector-action="previous" ${index === 0 ? 'disabled' : ''}>← Previous</button><span id="report-position">${index + 1} of ${list.length} loaded</span><button id="report-next" data-inspector-action="next" ${index === list.length - 1 ? 'disabled' : ''}>Next →</button><button id="report-close" class="close-detail" data-inspector-action="close">Close</button></div>`;
  const url = URL.canParse(s.url) ? new URL(s.url) : null;
  const sourceLink = url && ['https:', 'http:'].includes(url.protocol) ? `<a href="${escape(url.href)}" target="_blank" rel="noopener noreferrer">Read original ↗</a>` : '';
  $('#detail').innerHTML = `${controls}<article class="report"><h2>${escape(s.title)}</h2><p class="byline">${escape(s.source)} · <time datetime="${escape(s.published_at)}">${escape(formatDate(s.published_at, true))} at ${escape(formatTime(s.published_at))} UTC</time>${s.priority !== 'normal' ? ` · <strong class="${escape(s.priority)}">${escape(s.priority)}</strong>` : ''}</p><p class="summary">${escape(s.summary)}</p><div class="body">${escape(s.body)}</div><dl><dt>Reported by</dt><dd>${escape(s.agent)}</dd>${s.tags.length ? `<dt>Tags</dt><dd>${s.tags.map(escape).join(', ')}</dd>` : ''}</dl>${sourceLink}</article>`;
  $('#detail').classList.add('open');
  $('#detail').scrollTop = 0;
  if (preserveAction) {
    const target = $(`[data-inspector-action="${preserveAction}"]`);
    (target && !target.disabled ? target : $('#report-close')).focus({ preventScroll: true });
  }
}
$('#detail').onclick = (event) => {
  const action = event.target.closest('[data-inspector-action]')?.dataset.inspectorAction;
  if (!action) return;
  const list = orderedStories();
  const index = list.findIndex((story) => story.id === state.selected);
  if (action === 'close') closeDetail();
  else if (action === 'previous' && index > 0) detail(list[index - 1].id, action);
  else if (action === 'next' && index < list.length - 1) detail(list[index + 1].id, action);
};
$('#stories').onclick = (event) => { const row = event.target.closest('[data-id]'); if (row) detail(row.dataset.id); };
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
};
function filterChanged() {
  clearTimeout(searchTimer);
  searchTimer = undefined;
  state.q = $('#search').value.trim();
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
  const button = event.target.closest('[data-category]');
  if (!button) return;
  state.category = button.dataset.category;
  $('#categories .selected').classList.remove('selected'); button.classList.add('selected'); filterChanged();
};
$('#search').oninput = () => {
  clearTimeout(searchTimer);
  state.generation++;
  poll?.abort();
  searchTimer = setTimeout(filterChanged, 250);
};
$('#priority').onchange = () => { state.priority = $('#priority').value; filterChanged(); };
$('#refresh').onclick = () => searchTimer === undefined ? load() : filterChanged();
$('#load-more').onclick = () => load(true);
$('#new-stories').onclick = () => { window.scrollTo({ top: 0, behavior: 'instant' }); load(); };
function revealSelection() { document.querySelector(`#stories [data-id="${CSS.escape(state.selected || '')}"]`)?.scrollIntoView({ block: 'nearest' }); }
document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) || $('#settings').open) return;
  if (event.key === '/') { event.preventDefault(); $('#search').focus(); return; }
  if (event.key === 'Escape') { if ($('#detail').classList.contains('open')) closeDetail(); return; }
  if (!state.stories.length || !['j', 'k', 'Enter', 'o'].includes(event.key)) return;
  const list = orderedStories();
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
  if (!state.loaded || state.busy || poll || searchTimer !== undefined || document.hidden) return;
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
function tick() { $('#clock').textContent = `${new Date().toLocaleTimeString('en-GB', { timeZone: 'UTC' })} UTC`; }
tick(); setInterval(tick, 1000);
notice('Enter your access token to load the private feed.');
