// OASIS playground: a chat app and small agent loop in the browser.
//
// Visitors paste a key; detectProvider() works out which provider it belongs
// to, the provider's /models list becomes model cards, and a sensible default
// model is picked. Chats are saved in localStorage like sessions in any chat
// app. Requests go straight from the browser to the provider. In agent mode the
// model gets a few browser-side tools; after the final answer a verify step
// compares every cited link with the pages a tool opened, the same idea as the
// evidence ledger in the OASIS runtime.
import { marked } from './vendor/marked.esm.js';
import DOMPurify from './vendor/purify.es.mjs';
import { PROVIDERS, detectProvider, describeModel, modelCards, pickDefaultModel, classifyError, parseErrorBody, formatContext, prettifyMath } from './playground-models.js';

const SYSTEM_AGENT = `You are OASIS, an agent that checks its work with tools before it answers.
- Call tools whenever they give a better answer than memory: calculate for every number you compute, date_diff and get_time for dates, search_wikipedia then read_wikipedia for facts.
- Before the final answer, compare it with the tool results. Say plainly what you could not check.
- Cite the exact page URL that read_wikipedia returned. Never invent a source you did not open.
- Answer directly and briefly in Markdown, like a helpful colleague. Do not label your steps ("Plan:", "Act:", "Verify:").
- Write maths in plain text or Unicode (17 × 23 = 391), not LaTeX.`;
const SYSTEM_CHAT = 'You are OASIS, a helpful assistant. Answer clearly and concisely in Markdown. Write maths in plain text or Unicode, not LaTeX. Say so when you are not sure.';

const TOOLS = [
  { type: 'function', function: { name: 'calculate', description: 'Evaluate an arithmetic expression exactly. Supports + - * / % ^, parentheses, and sqrt, abs, round, floor, ceil, min, max, log, ln, sin, cos, tan, pi, e. Percent: write 18.5/100*x.', parameters: { type: 'object', properties: { expression: { type: 'string', description: 'For example (2749300 * 18.5) / 100' } }, required: ['expression'] } } },
  { type: 'function', function: { name: 'date_diff', description: 'Whole days between two dates (YYYY-MM-DD), and the weekday of each.', parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } } },
  { type: 'function', function: { name: 'get_time', description: 'The current date and time, optionally in an IANA time zone such as Asia/Dhaka.', parameters: { type: 'object', properties: { time_zone: { type: 'string' } } } } },
  { type: 'function', function: { name: 'search_wikipedia', description: 'Search Wikipedia. Returns up to 5 article titles with snippets.', parameters: { type: 'object', properties: { query: { type: 'string' }, language: { type: 'string', description: 'Wikipedia language code, default en' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'read_wikipedia', description: 'Open one Wikipedia article and return its summary and its URL. Cite this URL.', parameters: { type: 'object', properties: { title: { type: 'string' }, language: { type: 'string' } }, required: ['title'] } } },
  { type: 'function', function: { name: 'text_stats', description: 'Count words, characters, sentences and lines in a text.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } }
];

// ---------- Safe arithmetic (no eval) ----------
const FUNCS = { sqrt: Math.sqrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil, log: Math.log10, ln: Math.log, sin: Math.sin, cos: Math.cos, tan: Math.tan, min: Math.min, max: Math.max, exp: Math.exp };
const CONSTS = { pi: Math.PI, e: Math.E };
export function calculate(expression) {
  const src = String(expression).replace(/,(?=\d{3}\b)/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/\*\*/g, '^');
  let i = 0;
  const peek = () => { while (src[i] === ' ') i++; return src[i]; };
  const fail = (msg) => { throw new Error(msg + ' at position ' + (i + 1)); };
  function primary() {
    const c = peek();
    if (c === '(') { i++; const v = expr(); if (peek() !== ')') fail('Missing )'); i++; return v; }
    if (c === '-') { i++; return -power(); }
    if (c === '+') { i++; return power(); }
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i));
    if (num) { i += num[0].length; let v = Number(num[0]); if (peek() === '%') { i++; v /= 100; } return v; }
    const name = /^[a-z_]\w*/i.exec(src.slice(i));
    if (name) {
      i += name[0].length;
      const id = name[0].toLowerCase();
      if (id in CONSTS) return CONSTS[id];
      if (!(id in FUNCS)) fail('Unknown name "' + name[0] + '"');
      if (peek() !== '(') fail('Expected ( after ' + id);
      i++;
      const args = [];
      if (peek() !== ')') { args.push(expr()); while (peek() === ',') { i++; args.push(expr()); } }
      if (peek() !== ')') fail('Missing )');
      i++;
      return FUNCS[id](...args);
    }
    return fail('Unexpected "' + (c || 'end') + '"');
  }
  function power() { const base = primary(); if (peek() === '^') { i++; return base ** power(); } return base; }
  function term() {
    let v = power();
    for (;;) {
      const c = peek();
      if (c === '*') { i++; v *= power(); } else if (c === '/') { i++; v /= power(); } else if (c === '%') { i++; v %= power(); } else return v;
    }
  }
  function expr() {
    let v = term();
    for (;;) { const c = peek(); if (c === '+') { i++; v += term(); } else if (c === '-') { i++; v -= term(); } else return v; }
  }
  const value = expr();
  if (peek() !== undefined) fail('Unexpected "' + peek() + '"');
  if (!Number.isFinite(value)) throw new Error('The result is not a finite number');
  return Number.isInteger(value) ? value : Number(value.toPrecision(15));
}

// ---------- Tools ----------
const opened = new Set(); // URLs a tool actually fetched in this chat
const normalizeUrl = (url) => {
  try {
    const u = new URL(String(url).replace(/[).,;:!?\]]+$/, ''));
    const host = u.hostname.replace(/^www\./, '').replace(/\.m\.wikipedia\.org$/, '.wikipedia.org');
    return (host + decodeURIComponent(u.pathname).replace(/ /g, '_').replace(/\/$/, '')).toLowerCase();
  } catch { return String(url).toLowerCase(); }
};
const wikiLang = (lang) => (/^[a-z-]{2,12}$/i.test(lang || '') ? lang.toLowerCase() : 'en');

async function runTool(name, args, signal) {
  switch (name) {
    case 'calculate': return { expression: args.expression, result: calculate(args.expression) };
    case 'date_diff': {
      const parse = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d).trim()); if (!m) throw new Error('Use YYYY-MM-DD: ' + d); return Date.UTC(+m[1], +m[2] - 1, +m[3]); };
      const a = parse(args.from), b = parse(args.to);
      const day = (t) => new Date(t).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      return { from: args.from, to: args.to, days: Math.round((b - a) / 86400000), from_weekday: day(a), to_weekday: day(b) };
    }
    case 'get_time': {
      const zone = args.time_zone || Intl.DateTimeFormat().resolvedOptions().timeZone;
      const now = new Date();
      return { time_zone: zone, local: now.toLocaleString('en-US', { timeZone: zone, dateStyle: 'full', timeStyle: 'long' }), iso_utc: now.toISOString() };
    }
    case 'search_wikipedia': {
      const lang = wikiLang(args.language);
      const url = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&format=json&origin=*&srlimit=5&srsearch=${encodeURIComponent(args.query)}`;
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error('Wikipedia search failed: HTTP ' + res.status);
      const data = await res.json();
      return { query: args.query, results: (data.query?.search || []).map((r) => ({ title: r.title, snippet: r.snippet.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&') })) };
    }
    case 'read_wikipedia': {
      const lang = wikiLang(args.language);
      const res = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(String(args.title).replace(/ /g, '_'))}?redirect=true`, { signal });
      if (res.status === 404) return { error: 'No article named "' + args.title + '". Search first.' };
      if (!res.ok) throw new Error('Wikipedia returned HTTP ' + res.status);
      const data = await res.json();
      const pageUrl = data.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(data.title.replace(/ /g, '_'))}`;
      opened.add(normalizeUrl(pageUrl));
      opened.add(normalizeUrl(`https://${lang}.wikipedia.org/wiki/${String(args.title).replace(/ /g, '_')}`));
      return { title: data.title, url: pageUrl, description: data.description || '', summary: data.extract || '' };
    }
    case 'text_stats': {
      const text = String(args.text || '');
      return { words: (text.match(/\S+/g) || []).length, characters: text.length, characters_no_spaces: text.replace(/\s/g, '').length, sentences: (text.match(/[^.!?]+[.!?]+/g) || []).length, lines: text ? text.split(/\r?\n/).length : 0 };
    }
    default: throw new Error('Unknown tool ' + name);
  }
}

// ---------- Storage ----------
const SETTINGS_KEY = 'oasis-playground-v2';
const KEYS_KEY = 'oasis-playground-keys';
const SESSIONS_KEY = 'oasis-playground-sessions';
const NOTOOLS_KEY = 'oasis-playground-notools';
const UNAVAILABLE_KEY = 'oasis-playground-unavailable';
const RECENT_KEY = 'oasis-playground-recent';
const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } }
};

const $ = (id) => (typeof document === 'undefined' ? null : document.getElementById(id));
let els = {};
let settings = {};
let memoryKeys = {};
let sessions = [];
let current = null; // the open session, or null for a new draft
let controller = null;
let lastRequest = null;
let codeTab = 'oasis';
let attachments = [];
let modelFilter = 'all';
const cardCache = {}; // preset -> cards
const loading = {};
let noTools = new Set();
let unavailable = new Set();
let retryTimer = null;

const DEFAULTS = { preset: '', base: {}, model: {}, mode: 'agent', temp: '0.3', max: '4096', steps: '8', stream: true, autoretry: true, system: '', remember: true };
const presetId = () => settings.preset || '';
const preset = () => PROVIDERS[presetId()] || null;
const baseURL = () => String((settings.base[presetId()] || preset()?.base || '')).trim().replace(/\/+$/, '');
const apiKey = (id = presetId()) => (memoryKeys[id] ?? store.get(KEYS_KEY, {})[id] ?? '').trim();
const currentModel = () => settings.model[presetId()] || '';
const connected = () => Boolean(preset() && baseURL() && (preset().keyless || apiKey()));
const cardFor = (id) => (cardCache[presetId()] || []).find((c) => c.id === id) || describeModel(id, presetId());
const mode = () => settings.mode === 'chat' ? 'chat' : 'agent';
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const mask = (k) => (k.length > 10 ? k.slice(0, 6) + '…' + k.slice(-4) : '••••');

function saveSettings() { store.set(SETTINGS_KEY, settings); }
function setKey(id, key) {
  memoryKeys[id] = key;
  const saved = store.get(KEYS_KEY, {});
  if (settings.remember && key) saved[id] = key; else delete saved[id];
  store.set(KEYS_KEY, saved);
}

function saveSessions() {
  sessions.sort((a, b) => b.updated - a.updated);
  while (!store.set(SESSIONS_KEY, sessions) && sessions.length > 1) sessions.pop(); // storage full: drop the oldest
  renderSessionList();
}

// ---------- Rendering helpers ----------
marked.setOptions({ gfm: true, breaks: false });
const renderMarkdown = (text) => DOMPurify.sanitize(marked.parse(prettifyMath(text || '')), { ADD_ATTR: ['target'] });
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function icon(path) { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '15'); s.setAttribute('height', '15'); s.setAttribute('aria-hidden', 'true'); const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('fill', 'currentColor'); p.setAttribute('d', path); s.append(p); return s; }
const ICONS = {
  copy: 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12zm3 4H8a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11z',
  redo: 'M17.6 6.4A8 8 0 1 0 19.7 14h-2.1a6 6 0 1 1-1.4-6.2L13 11h7V4z',
  edit: 'M3 17.2V21h3.8L17.8 9.9l-3.7-3.7zM20.7 7a1 1 0 0 0 0-1.4l-2.3-2.3a1 1 0 0 0-1.4 0l-1.8 1.8 3.7 3.7z',
  trash: 'M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z',
  check: 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z'
};
function iconButton(name, label, fn) { const b = el('button', 'pg-mini'); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label); b.append(icon(ICONS[name])); b.addEventListener('click', fn); return b; }
async function copyToClipboard(text, button) {
  try { await navigator.clipboard.writeText(text); } catch { /* ignore */ }
  if (button) { button.classList.add('done'); setTimeout(() => button.classList.remove('done'), 1200); }
}
// Follow a streaming reply only while the reader is at the bottom; once they
// scroll up to read, leave them there and offer a "Jump to latest" button.
const distanceFromBottom = () => els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight;
function scrollDown(force = false) {
  if (force || distanceFromBottom() < 120) els.log.scrollTop = els.log.scrollHeight;
  updateJump();
}
function updateJump() {
  if (els.jump) els.jump.hidden = distanceFromBottom() < 240;
}
let hljsLoad = null;
function highlight(root) {
  const blocks = [...root.querySelectorAll('pre code')].filter((c) => !c.dataset.hl);
  if (!blocks.length) return;
  hljsLoad ||= import('./vendor/highlight.min.js').then((m) => m.default || m).catch(() => null);
  hljsLoad.then((hljs) => {
    if (!hljs) return;
    for (const code of blocks) {
      if (!code.isConnected || code.dataset.hl) continue;
      code.dataset.hl = '1';
      const lang = /language-([\w+-]+)/.exec(code.className)?.[1];
      try {
        const out = lang && hljs.getLanguage(lang) ? hljs.highlight(code.textContent, { language: lang }) : hljs.highlightAuto(code.textContent);
        code.innerHTML = out.value;
        code.classList.add('hljs');
        const tag = code.closest('.code')?.querySelector('.code-lang');
        if (tag && !tag.textContent && out.language) tag.textContent = out.language;
      } catch { /* leave it plain */ }
    }
  });
}
function addCodeCopy(root) {
  queueMicrotask(() => highlight(root));
  for (const pre of root.querySelectorAll('pre')) {
    if (pre.parentElement.classList.contains('code')) continue;
    const wrap = el('div', 'code');
    const head = el('div', 'code-head');
    const lang = /language-([\w+-]+)/.exec(pre.querySelector('code')?.className || '')?.[1] || '';
    const b = el('button', 'copy', 'Copy'); b.type = 'button';
    head.append(el('span', 'code-lang', lang), b);
    pre.replaceWith(wrap);
    wrap.append(head, pre);
  }
}
function avatar(node, card) {
  node.textContent = (card.family || '?').slice(0, 1).toUpperCase();
  node.style.setProperty('--avatar', card.color || 'var(--accent)');
}
function badges(card) {
  const row = el('span', 'pg-badges');
  if (card.free) row.append(el('span', 'pg-badge free', 'free'));
  for (const t of card.tags) row.append(el('span', 'pg-badge ' + t, t === 'strong' ? 'strongest' : t));
  if (card.tools === false || noTools.has(presetId() + '|' + card.id)) row.append(el('span', 'pg-badge notools', 'no tools'));
  if (card.context) row.append(el('span', 'pg-badge', formatContext(card.context)));
  return row;
}

// ---------- Connection and models ----------
function updateHeader() {
  const p = preset();
  const model = currentModel();
  const card = model ? cardFor(model) : null;
  if (card) {
    avatar(els.modelAvatar, card);
    els.modelName.textContent = card.name;
    els.modelSub.textContent = [p?.short || p?.label, card.family !== card.name.split(' ')[0] ? card.family : card.maker, card.free ? 'free' : ''].filter(Boolean).join(' · ');
  } else {
    els.modelAvatar.textContent = '?';
    els.modelAvatar.style.removeProperty('--avatar');
    els.modelName.textContent = connected() ? 'Choose a model' : 'No model yet';
    els.modelSub.textContent = connected() ? (p.short || p.label) : 'Connect a provider first';
  }
  const ok = connected();
  els.connDot.dataset.state = ok ? 'ok' : 'off';
  els.connName.textContent = p ? (p.short || p.label) : 'Not connected';
  const count = (cardCache[presetId()] || []).length;
  els.connSub.textContent = !p ? 'Add a key to start' : p.keyless ? (count ? count + ' models · no key' : 'No key needed') : apiKey() ? [count ? count + ' models' : 'Loading models…', 'key ' + mask(apiKey())].join(' · ') : 'Key needed';
  els.onboard.hidden = ok;
  els.starters.hidden = !ok;
  els.emptyTitle.textContent = ok ? 'What should OASIS work on?' : 'Connect a model to start';
  updateStatus();
  updateCode();
}

function updateStatus(text, state = 'idle') {
  els.status.dataset.state = state;
  if (text) { els.statusText.textContent = text; return; }
  if (!connected()) { els.statusText.textContent = 'Not connected'; els.status.dataset.state = 'error'; return; }
  const card = currentModel() ? cardFor(currentModel()) : null;
  els.statusText.textContent = (card ? card.name : 'No model') + (mode() === 'agent' ? (card && noTools.has(presetId() + '|' + card.id) ? ' · chat only' : ' · agent with tools') : ' · chat');
}

async function loadModels({ force = false } = {}) {
  const id = presetId();
  const p = preset();
  if (!p || !baseURL()) return [];
  if (!p.keyless && !apiKey()) return [];
  if (cardCache[id] && !force) return cardCache[id];
  if (loading[id]) return loading[id];
  loading[id] = (async () => {
    try {
      const headers = apiKey() ? { Authorization: 'Bearer ' + apiKey() } : {};
      const res = await fetch(p.models || baseURL() + '/models', { headers });
      if (res.status === 401 || res.status === 403) throw Object.assign(new Error('The provider refused this key.'), { kind: 'auth' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const cards = modelCards(await res.json(), id);
      cardCache[id] = cards;
      const chosen = pickDefaultModel(cards, id, settings.model[id]);
      if (chosen && chosen !== settings.model[id]) { settings.model[id] = chosen; saveSettings(); }
      return cards;
    } catch (error) {
      cardCache[id] = cardCache[id] || [];
      if (error.kind === 'auth') showDetect(els.detect, 'The provider refused this key. Check that it is complete and active.', 'error');
      return [];
    } finally {
      delete loading[id];
      updateHeader();
      if (els.modelsDlg.open) renderModelGrid();
    }
  })();
  return loading[id];
}

function showDetect(node, text, state = '') { node.textContent = text; node.dataset.state = state; }

async function connectWithKey(key, { from = 'settings' } = {}) {
  key = key.trim();
  const note = from === 'onboard' ? els.onboardDetect : els.detect;
  if (!key) return false;
  const found = detectProvider(key);
  if (found === 'anthropic') { showDetect(note, 'That is an Anthropic key. Anthropic does not accept requests from web pages; use it in the OASIS terminal app, or use Claude models through APInex or OpenRouter here.', 'error'); return false; }
  const target = found || (presetId() && !PROVIDERS[presetId()].keyless ? presetId() : '');
  if (!target) { showDetect(note, 'Could not tell which provider this key is for. Pick the provider in Settings.', 'warn'); openSettings(); els.key.value = key; return false; }
  settings.preset = target;
  saveSettings();
  setKey(target, key);
  showDetect(note, (found ? 'Detected ' : 'Using ') + PROVIDERS[target].label + '. Loading models…', 'busy');
  els.preset.value = target;
  els.key.value = key;
  updateHeader();
  const cards = await loadModels({ force: true });
  if (cards.length) showDetect(note, 'Connected to ' + PROVIDERS[target].label + ': ' + cards.length + ' models' + (cards.some((c) => c.free) ? ', ' + cards.filter((c) => c.free).length + ' marked free' : '') + '.', 'ok');
  else if (note.dataset.state !== 'error') showDetect(note, 'Saved. The model list did not load; you can still type a model id.', 'warn');
  renderSavedKeys();
  return true;
}

function usePreset(id) {
  settings.preset = id;
  saveSettings();
  els.preset.value = id;
  els.key.value = apiKey(id);
  els.base.value = settings.base[id] || '';
  els.base.placeholder = PROVIDERS[id]?.base || 'https://your-endpoint.example/v1';
  els.baseField.hidden = !(id === 'custom' || settings.base[id]);
  updateHeader();
  loadModels();
}

// ---------- Model picker ----------
function openModels() {
  if (!connected()) { openSettings(); return; }
  els.modelsDlg.showModal();
  els.modelsSearch.value = '';
  renderModelGrid();
  loadModels();
  setTimeout(() => els.modelsSearch.focus(), 0);
}
function chooseModel(id) {
  settings.model[presetId()] = id;
  const recent = store.get(RECENT_KEY, []).filter((r) => r !== presetId() + '|' + id);
  recent.unshift(presetId() + '|' + id);
  store.set(RECENT_KEY, recent.slice(0, 12));
  saveSettings();
  updateHeader();
  if (els.modelsDlg.open) els.modelsDlg.close();
}
function renderModelGrid() {
  const cards = cardCache[presetId()] || [];
  const q = els.modelsSearch.value.trim().toLowerCase();
  const recent = store.get(RECENT_KEY, []).filter((r) => r.startsWith(presetId() + '|')).map((r) => r.slice(presetId().length + 1));
  let list = cards;
  if (modelFilter === 'free') list = list.filter((c) => c.free);
  else if (modelFilter === 'recent') list = recent.map((id) => cards.find((c) => c.id === id) || describeModel(id, presetId()));
  else if (modelFilter !== 'all') list = list.filter((c) => c.tags.includes(modelFilter));
  if (q) list = list.filter((c) => [c.id, c.name, c.family, c.maker, ...c.tags, c.free ? 'free' : ''].join(' ').toLowerCase().includes(q));
  els.modelsCount.textContent = loading[presetId()] ? 'Loading…' : `${list.length} of ${cards.length} · ${preset()?.short || preset()?.label || ''}`;
  els.modelGrid.textContent = '';
  if (!list.length) {
    els.modelGrid.append(el('p', 'pg-grid-empty', loading[presetId()] ? 'Loading models…' : cards.length ? 'No model matches. Type its id below to use it anyway.' : 'This provider did not list its models. Type a model id below.'));
    return;
  }
  const active = currentModel();
  let lastFamily = '';
  for (const card of list) {
    if (modelFilter === 'all' && !q && card.family !== lastFamily && cards.length > 12) { els.modelGrid.append(el('h3', 'pg-grid-group', card.family + (card.maker && card.maker !== card.family ? ' · ' + card.maker : ''))); lastFamily = card.family; }
    const b = el('button', 'pg-card' + (card.id === active ? ' active' : ''));
    b.type = 'button';
    b.setAttribute('role', 'option');
    b.setAttribute('aria-selected', String(card.id === active));
    b.dataset.id = card.id;
    const head = el('span', 'pg-card-head');
    const av = el('span', 'pg-avatar'); avatar(av, card);
    const names = el('span', 'pg-card-names');
    names.append(el('strong', '', card.name), el('code', '', card.id));
    head.append(av, names);
    if (card.id === active) head.append(icon(ICONS.check));
    b.append(head, badges(card));
    if (card.description || card.price) b.append(el('span', 'pg-card-desc', [card.description, card.price].filter(Boolean).join(' · ')));
    b.addEventListener('click', () => chooseModel(card.id));
    els.modelGrid.append(b);
  }
}

// ---------- Settings dialog ----------
function openSettings() {
  els.preset.value = presetId() || 'apinex';
  els.key.value = apiKey(els.preset.value);
  els.base.value = settings.base[els.preset.value] || '';
  els.base.placeholder = PROVIDERS[els.preset.value]?.base || 'https://your-endpoint.example/v1';
  els.baseField.hidden = !(els.preset.value === 'custom' || settings.base[els.preset.value]);
  renderSavedKeys();
  if (!els.settingsDlg.open) els.settingsDlg.showModal();
}
function renderSavedKeys() {
  const saved = { ...store.get(KEYS_KEY, {}), ...Object.fromEntries(Object.entries(memoryKeys).filter(([, v]) => v)) };
  els.savedKeys.textContent = '';
  const ids = Object.keys(saved).filter((id) => PROVIDERS[id] && saved[id]);
  if (!ids.length) return;
  els.savedKeys.append(el('span', 'pg-saved-title', 'Your keys'));
  for (const id of ids) {
    const row = el('div', 'pg-saved-row' + (id === presetId() ? ' active' : ''));
    const use = el('button', 'link-btn', PROVIDERS[id].short || PROVIDERS[id].label); use.type = 'button';
    use.addEventListener('click', () => { usePreset(id); openSettings(); });
    row.append(use, el('code', '', mask(saved[id])));
    const forget = el('button', 'link-btn pg-danger', 'Forget'); forget.type = 'button';
    forget.addEventListener('click', () => { delete memoryKeys[id]; const s = store.get(KEYS_KEY, {}); delete s[id]; store.set(KEYS_KEY, s); delete cardCache[id]; if (id === presetId()) els.key.value = ''; renderSavedKeys(); updateHeader(); });
    row.append(forget);
    els.savedKeys.append(row);
  }
}

// ---------- Sessions ----------
const titleFrom = (text) => { const t = String(text).replace(/\s+/g, ' ').trim(); return t.length > 60 ? t.slice(0, 57) + '…' : t || 'New chat'; };
function dayGroup(ts) {
  const d = new Date(ts), now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= start) return 'Today';
  if (ts >= start - 86400000) return 'Yesterday';
  if (ts >= start - 6 * 86400000) return 'Previous 7 days';
  if (ts >= start - 29 * 86400000) return 'Previous 30 days';
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}
function renderSessionList() {
  const q = els.search.value.trim().toLowerCase();
  els.sessions.textContent = '';
  const list = sessions.filter((s) => !q || s.title.toLowerCase().includes(q) || s.messages.some((m) => typeof m.content === 'string' && m.content.toLowerCase().includes(q)));
  if (!list.length) { els.sessions.append(el('p', 'pg-sessions-empty', q ? 'No chat matches.' : 'Your chats appear here. They are saved in this browser.')); return; }
  let group = '';
  for (const s of list) {
    const g = dayGroup(s.updated);
    if (g !== group) { els.sessions.append(el('h3', 'pg-sessions-group', g)); group = g; }
    const row = el('div', 'pg-session' + (current && current.id === s.id ? ' active' : ''));
    const open = el('button', 'pg-session-open', s.title); open.type = 'button'; open.title = s.title;
    open.addEventListener('click', () => { openSession(s.id); closeNav(); });
    const rename = iconButton('edit', 'Rename', () => renameSession(s, row, open));
    const del = iconButton('trash', 'Delete', () => deleteSession(s.id));
    row.append(open, rename, del);
    els.sessions.append(row);
  }
}
function renameSession(s, row, open) {
  const input = el('input', 'pg-rename'); input.value = s.title; input.setAttribute('aria-label', 'Chat name');
  row.replaceChild(input, open);
  input.focus(); input.select();
  const done = (save) => { if (save && input.value.trim()) { s.title = input.value.trim().slice(0, 80); saveSessions(); } else renderSessionList(); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  input.addEventListener('blur', () => done(true));
}
function deleteSession(id) {
  const s = sessions.find((x) => x.id === id);
  if (!s || !confirm('Delete "' + s.title + '"?')) return;
  sessions = sessions.filter((x) => x.id !== id);
  if (current && current.id === id) newChat();
  saveSessions();
}
function newChat() {
  if (controller) controller.abort();
  current = null;
  opened.clear();
  lastRequest = null;
  attachments = [];
  renderAttachments();
  renderConversation();
  renderSessionList();
  updateCode();
  els.input.focus();
}
function openSession(id) {
  if (controller) controller.abort();
  current = sessions.find((s) => s.id === id) || null;
  opened.clear();
  for (const m of current?.messages || []) if (m.role === 'tool') { try { const v = JSON.parse(m.content); if (v.url) opened.add(normalizeUrl(v.url)); } catch { /* not JSON */ } }
  renderConversation();
  renderSessionList();
  updateCode();
  if (current) history.replaceState(null, '', '#chat-' + current.id);
}
function ensureSession(firstText) {
  if (current) return current;
  current = { id: uid(), title: titleFrom(firstText), created: Date.now(), updated: Date.now(), messages: [] };
  sessions.unshift(current);
  history.replaceState(null, '', '#chat-' + current.id);
  return current;
}
function touch() { if (current) { current.updated = Date.now(); saveSessions(); } }

// ---------- Conversation view ----------
function clearLog() { for (const n of [...els.log.children]) if (n !== els.empty) n.remove(); }
function renderConversation() {
  clearLog();
  const msgs = current?.messages || [];
  els.empty.hidden = msgs.length > 0;
  const results = new Map(msgs.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content]));
  const lastUser = msgs.map((m) => m.role).lastIndexOf('user');
  msgs.forEach((m, index) => {
    if (m.role === 'user') addUser(m, index);
    else if (m.role === 'assistant') {
      if (m.meta?.reasoning) { const t = addEvent('think', 'Thinking · ' + m.meta.reasoning.trim().split(/\s+/).length + ' words'); t.body.className = 'ev-body thinking'; t.body.textContent = m.meta.reasoning; }
      if (m.content) { const v = addAssistant(); v.content.classList.remove('cursor'); v.content.innerHTML = renderMarkdown(m.content); addCodeCopy(v.content); finishAssistant(v, m, index > lastUser && index === lastAssistantIndex(msgs)); }
      for (const call of m.tool_calls || []) {
        const out = results.get(call.id) || '';
        let args = {}; try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* partial */ }
        let failed = ''; try { failed = JSON.parse(out).error || ''; } catch { /* plain */ }
        const ev = addEvent('tool', failed ? call.function.name + ' failed: ' + failed : `${call.function.name}(${Object.values(args).map((v) => JSON.stringify(v)).join(', ').slice(0, 90)})`, 'tool');
        let pretty = out; try { pretty = JSON.stringify(JSON.parse(out), null, 2); } catch { /* plain */ }
        ev.body.append(el('pre', '', pretty));
      }
      if (m.meta?.verify) renderVerify(m.meta.verify);
    }
  });
  scrollDown(true);
}
const lastAssistantIndex = (msgs) => { for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant' && msgs[i].content) return i; return -1; };

function addUser(m, index) {
  els.empty.hidden = true;
  const wrap = el('div', 'msg msg-user');
  if (m.files?.length) { const row = el('div', 'pg-file-chips'); for (const f of m.files) row.append(el('span', 'pg-file-chip', f.name)); wrap.append(row); }
  if (m.images?.length) { const row = el('div', 'pg-images'); for (const src of m.images) { const img = el('img'); img.src = src; img.alt = 'Attached image'; img.loading = 'lazy'; row.append(img); } wrap.append(row); }
  if ((m.display ?? m.content) && typeof (m.display ?? m.content) === 'string') wrap.append(el('div', 'bubble', m.display ?? m.content));
  const actions = el('div', 'msg-actions');
  actions.append(iconButton('copy', 'Copy', (e) => copyToClipboard(m.display ?? m.content, e.currentTarget)), iconButton('edit', 'Edit and resend', () => editFrom(index)));
  wrap.append(actions);
  els.log.append(wrap);
  scrollDown(true);
}
function addEvent(kind, title, cls = '') {
  const d = el('details', 'event ' + cls);
  const s = el('summary');
  s.append(el('span', 'ev-kind', kind), el('span', 'ev-title', title));
  const body = el('div', 'ev-body');
  d.append(s, body);
  els.log.append(d);
  scrollDown();
  return { d, s, body, setTitle: (t) => { s.querySelector('.ev-title').textContent = t; } };
}
function addAssistant() {
  els.empty.hidden = true;
  const wrap = el('div', 'msg msg-assistant');
  const content = el('div', 'content prose cursor');
  const foot = el('div', 'msg-foot');
  wrap.append(content, foot);
  els.log.append(wrap);
  return { wrap, content, foot };
}
function finishAssistant(view, m, isLast) {
  view.foot.textContent = '';
  const actions = el('div', 'msg-actions');
  actions.append(iconButton('copy', 'Copy answer', (e) => copyToClipboard(m.content, e.currentTarget)));
  if (isLast) actions.append(iconButton('redo', 'Regenerate', () => regenerate()));
  view.foot.append(actions);
  const meta = el('div', 'msg-meta');
  const bits = [];
  if (m.meta?.model) bits.push(cardFor(m.meta.model).name);
  if (m.meta?.seconds) bits.push(m.meta.seconds + 's');
  if (m.meta?.tokensIn || m.meta?.tokensOut) bits.push(`${(m.meta.tokensIn || 0).toLocaleString()} in · ${(m.meta.tokensOut || 0).toLocaleString()} out`);
  if (m.meta?.tools) bits.push(m.meta.tools + ' tool ' + (m.meta.tools === 1 ? 'call' : 'calls'));
  for (const b of bits) meta.append(el('span', '', b));
  view.foot.append(meta);
}
function addError(title, detail, actions = [], { link } = {}) {
  const card = el('div', 'error-card');
  card.append(el('strong', '', title));
  if (detail) card.append(el('p', '', detail));
  const row = el('div', 'actions');
  if (link) { const a = el('a', 'btn btn-primary btn-sm', link.label); a.href = link.href; a.target = '_blank'; a.rel = 'noopener'; row.append(a); }
  for (const [label, fn] of actions) { const b = el('button', 'btn btn-ghost btn-sm', label); b.type = 'button'; b.addEventListener('click', () => { card.remove(); fn(); }); row.append(b); }
  if (row.children.length) card.append(row);
  els.log.append(card);
  scrollDown(true);
  return card;
}

// ---------- Verify step ----------
function verifyAnswer(text, toolLog) {
  const urls = [...new Set([...String(text).matchAll(/\bhttps?:\/\/[^\s<>()"'\]]+/g)].map((m) => m[0].replace(/[).,;:!?\]]+$/, '')))];
  const cited = urls.map((url) => ({ url, opened: opened.has(normalizeUrl(url)) }));
  const calcResults = toolLog.filter((t) => t.name === 'calculate' && t.ok).map((t) => t.result.result);
  return { cited, calcResults, toolsUsed: toolLog.length };
}
function renderVerify(check) {
  const unopened = check.cited.filter((c) => !c.opened);
  if (!check.cited.length && !check.toolsUsed) return;
  const title = !check.cited.length
    ? `${check.toolsUsed} tool ${check.toolsUsed === 1 ? 'call' : 'calls'}; no links cited`
    : unopened.length ? `${unopened.length} of ${check.cited.length} cited ${check.cited.length === 1 ? 'link was' : 'links were'} never opened` : (check.cited.length === 1 ? 'The cited link was opened by a tool' : `All ${check.cited.length} cited links were opened by a tool`);
  const ev = addEvent('verify', title, 'verify' + (unopened.length ? ' warn' : ''));
  const ul = el('ul');
  for (const c of check.cited) { const li = el('li'); li.append(el('span', '', (c.opened ? 'Opened: ' : 'Not opened, treat as unverified: '))); const a = el('a', '', c.url); a.href = c.url; a.rel = 'noopener'; a.target = '_blank'; li.append(a); ul.append(li); }
  if (check.calcResults.length) ul.append(el('li', '', 'Numbers computed by calculate: ' + check.calcResults.join(', ')));
  if (!ul.children.length) ul.append(el('li', '', 'Nothing to check against: the answer cites no links.'));
  ev.body.append(ul);
  if (unopened.length) ev.d.open = true;
}

// ---------- Requests ----------
class EndpointError extends Error {
  constructor(message, status, info) { super(message); this.status = status; Object.assign(this, info); }
}
const wire = (m) => {
  const out = { role: m.role, content: m.content ?? '' };
  if (m.tool_calls) out.tool_calls = m.tool_calls;
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  return out;
};
function requestBody(messages, useTools) {
  const body = { model: currentModel(), messages, temperature: Number(settings.temp), max_tokens: Number(settings.max) || 4096 };
  if (useTools) { body.tools = TOOLS; body.tool_choice = 'auto'; }
  if (settings.stream) { body.stream = true; if (preset()?.usage) body.stream_options = { include_usage: true }; }
  return body;
}

async function send(body, onDelta, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey()) headers.Authorization = 'Bearer ' + apiKey();
  if (presetId() === 'openrouter') { headers['HTTP-Referer'] = location.origin + location.pathname; headers['X-Title'] = 'OASIS playground'; }
  lastRequest = { url: baseURL() + '/chat/completions', body };
  updateCode();
  let res;
  try {
    res = await fetch(baseURL() + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new EndpointError('The browser could not reach ' + new URL(baseURL()).host + '. The endpoint may block requests from web pages (CORS), or the network is offline.', 0, { kind: 'network' });
  }
  if (!res.ok) {
    let text = '';
    try { text = await res.text(); } catch { /* ignore */ }
    const { message, type } = parseErrorBody(text);
    const info = classifyError(res.status, message, type);
    if (!info.retryAfter && res.headers.get('retry-after')) info.retryAfter = Math.ceil(Number(res.headers.get('retry-after'))) || 0;
    throw new EndpointError(String(message || res.statusText).slice(0, 500), res.status, info);
  }
  const ctype = res.headers.get('content-type') || '';
  if (!body.stream || !ctype.includes('event-stream')) {
    const data = await res.json();
    if (data.error) { const msg = data.error.message || JSON.stringify(data.error); throw new EndpointError(msg, 200, classifyError(200, msg, data.error.type)); }
    const msg = data.choices?.[0]?.message || {};
    const result = { content: msg.content || '', reasoning: msg.reasoning || msg.reasoning_content || '', toolCalls: msg.tool_calls || [], usage: data.usage, model: data.model, finish: data.choices?.[0]?.finish_reason };
    onDelta(result);
    return result;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const result = { content: '', reasoning: '', toolCalls: [], usage: null, model: '', finish: '' };
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(payload); } catch { continue; }
      if (chunk.error) { const msg = chunk.error.message || JSON.stringify(chunk.error); throw new EndpointError(msg, 200, classifyError(200, msg, chunk.error.type)); }
      if (chunk.model) result.model = chunk.model;
      if (chunk.usage) result.usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) result.finish = choice.finish_reason;
      const d = choice.delta || {};
      if (d.content) result.content += d.content;
      if (d.reasoning || d.reasoning_content) result.reasoning += d.reasoning || d.reasoning_content;
      for (const tc of d.tool_calls || []) {
        const at = tc.index ?? result.toolCalls.length;
        const slot = result.toolCalls[at] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.function.name += tc.function.name;
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
        if (tc.extra_content) slot.extra_content = tc.extra_content;
      }
      onDelta(result);
    }
  }
  result.toolCalls = result.toolCalls.filter(Boolean);
  return result;
}

// ---------- The loop ----------
function systemPrompt(useTools) {
  const base = useTools ? SYSTEM_AGENT : SYSTEM_CHAT;
  const extra = settings.system.trim();
  const today = new Date().toLocaleDateString('en-CA');
  return base + `\nToday is ${today}.` + (extra ? '\n\nInstructions from the user:\n' + extra : '');
}

async function run(text) {
  if (!connected()) { addError('Connect a model first', 'Paste an API key above, or use the free Pollinations model.', [['Open settings', openSettings]]); return; }
  if (!currentModel()) { openModels(); return; }
  const docs = attachments.filter((f) => !f.image), pics = attachments.filter((f) => f.image);
  const files = docs.map((f) => ({ name: f.name, size: f.size }));
  const textPart = text + docs.map((f) => `\n\n<file name="${f.name}">\n${f.text}\n</file>`).join('');
  const content = pics.length ? [{ type: 'text', text: textPart || 'Describe this image.' }, ...pics.map((f) => ({ type: 'image_url', image_url: { url: f.image } }))] : textPart;
  if (pics.length && !cardFor(currentModel()).tags.includes('vision')) toast(cardFor(currentModel()).name + ' may not read images. If it fails, pick a model marked Vision.');
  const session = ensureSession(text || attachments.map((f) => f.name).join(', '));
  const msg = { role: 'user', content, display: text, ...(files.length ? { files } : {}), ...(pics.length ? { images: pics.map((f) => f.image) } : {}) };
  session.messages.push(msg);
  attachments = [];
  renderAttachments();
  touch();
  addUser(msg, session.messages.length - 1);
  recoveries = 0;
  await loop();
}

function editFrom(index) {
  if (controller || !current) return;
  const m = current.messages[index];
  current.messages = current.messages.slice(0, index);
  touch();
  renderConversation();
  els.input.value = m.display ?? m.content;
  autosize();
  els.input.focus();
}
async function regenerate() {
  if (controller || !current) return;
  const lastUser = current.messages.map((m) => m.role).lastIndexOf('user');
  if (lastUser < 0) return;
  current.messages = current.messages.slice(0, lastUser + 1);
  touch();
  renderConversation();
  await loop();
}

async function loop({ forceChat = false } = {}) {
  const session = current;
  const model = currentModel();
  const toolKey = presetId() + '|' + model;
  const useTools = mode() === 'agent' && !forceChat && !noTools.has(toolKey) && cardFor(model).tools !== false;
  const system = systemPrompt(useTools);
  controller = new AbortController();
  setBusy(true);
  const started = performance.now();
  const toolLog = [];
  const maxSteps = Math.max(1, Math.min(16, Number(settings.steps) || 8));
  let totalIn = 0, totalOut = 0;
  try {
    for (let step = 1; step <= maxSteps; step++) {
      updateStatus(step === 1 ? `Asking ${cardFor(model).name}…` : `Step ${step}: ${cardFor(model).name} is working…`, 'busy');
      const view = addAssistant();
      let thinking = null;
      const result = await send(requestBody([{ role: 'system', content: system }, ...session.messages.map(wire)], useTools && step < maxSteps), (partial) => {
        if (partial.reasoning) {
          thinking ||= addEvent('think', 'Thinking…');
          thinking.body.className = 'ev-body thinking';
          thinking.body.textContent = partial.reasoning;
          thinking.setTitle('Thinking · ' + partial.reasoning.trim().split(/\s+/).length + ' words');
          if (view.wrap.previousSibling !== thinking.d) els.log.insertBefore(thinking.d, view.wrap);
        }
        if (partial.content) view.content.innerHTML = renderMarkdown(partial.content);
        scrollDown();
      }, controller.signal);
      view.content.classList.remove('cursor');
      if (result.usage) { totalIn += result.usage.prompt_tokens || 0; totalOut += result.usage.completion_tokens || 0; }
      const calls = result.toolCalls.filter((c) => c.function?.name);
      const assistantMsg = { role: 'assistant', content: result.content || '' };
      // Gemini 3 rejects the next request unless each tool call keeps its thought signature (extra_content).
      if (calls.length) assistantMsg.tool_calls = calls.map((c, n) => ({ id: c.id || `call_${step}_${n}`, type: 'function', function: { name: c.function.name, arguments: c.function.arguments || '{}' }, ...(c.extra_content ? { extra_content: c.extra_content } : {}) }));
      if (result.reasoning) assistantMsg.meta = { reasoning: result.reasoning.slice(0, 6000) };
      session.messages.push(assistantMsg);
      if (calls.length) {
        if (!result.content) view.wrap.remove(); else { addCodeCopy(view.content); }
        for (const call of assistantMsg.tool_calls) {
          let args = {};
          let output;
          const ev = addEvent('tool', call.function.name + '(…)', 'tool');
          try {
            args = JSON.parse(call.function.arguments || '{}');
            ev.setTitle(`${call.function.name}(${Object.values(args).map((v) => JSON.stringify(v)).join(', ').slice(0, 90)})`);
            const value = await runTool(call.function.name, args, controller.signal);
            output = JSON.stringify(value);
            toolLog.push({ name: call.function.name, ok: true, result: value });
            ev.body.append(el('pre', '', JSON.stringify(value, null, 2)));
          } catch (error) {
            if (error.name === 'AbortError') throw error;
            output = JSON.stringify({ error: error.message });
            toolLog.push({ name: call.function.name, ok: false, error: error.message });
            ev.setTitle(call.function.name + ' failed: ' + error.message);
            ev.body.append(el('pre', '', error.message));
          }
          session.messages.push({ role: 'tool', tool_call_id: call.id, content: output });
        }
        touch();
        continue;
      }
      // A final answer.
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      assistantMsg.meta = { ...(assistantMsg.meta || {}), model: result.model || model, seconds, tokensIn: totalIn, tokensOut: totalOut, tools: toolLog.length };
      if (!result.content) {
        view.wrap.remove();
        addError('The model returned an empty reply', result.reasoning ? 'It only produced reasoning. Raise "Max output tokens" in Settings, or pick another model.' : 'Try again, or pick another model.', [['Try again', regenerate], ['Choose another model', openModels]]);
      } else {
        addCodeCopy(view.content);
        finishAssistant(view, assistantMsg, true);
        if (useTools) { assistantMsg.meta.verify = verifyAnswer(result.content, toolLog); renderVerify(assistantMsg.meta.verify); }
        for (const old of els.log.querySelectorAll('.msg-assistant .pg-mini[title="Regenerate"]')) if (!view.wrap.contains(old)) old.remove();
        recoveries = 0;
      }
      touch();
      updateStatus();
      return;
    }
    addError('Stopped after ' + maxSteps + ' steps', 'The agent was still calling tools. Raise "Max agent steps" in Settings or ask a narrower question.', [['Continue', () => loop()]]);
  } catch (error) {
    for (const n of els.log.querySelectorAll('.msg-assistant .content.cursor')) if (!n.textContent.trim()) n.closest('.msg').remove();
    if (error.name === 'AbortError') { if (session === current) addError('Stopped', 'You stopped this reply.', [['Regenerate', regenerate]]); updateStatus(); return; }
    touch();
    handleError(error, { useTools, toolKey });
  } finally {
    setBusy(false);
    controller = null;
    for (const node of els.log.querySelectorAll('.cursor')) node.classList.remove('cursor');
  }
}

// Automatic recovery: a retired model or a busy server should not stop the
// conversation. Each user turn gets a few silent attempts before the error
// card appears; the visitor sees a short note of what OASIS switched to.
let recoveries = 0;
function nextModel(exclude) {
  const cards = (cardCache[presetId()] || []).filter((c) => !exclude.has(c.id) && !unavailable.has(presetId() + '|' + c.id));
  return cards.length ? pickDefaultModel(cards, presetId(), '') : '';
}
function switchModel(id, note) {
  settings.model[presetId()] = id;
  saveSettings();
  updateHeader();
  toast(note);
}
let toastTimer = null;
function toast(text) {
  let node = document.getElementById('pg-toast');
  if (!node) { node = el('div', 'pg-toast'); node.id = 'pg-toast'; node.setAttribute('role', 'status'); document.body.append(node); }
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 6000);
}
function recover(error) {
  if (recoveries >= 3) return false;
  const model = currentModel();
  if (error.kind === 'model') {
    unavailable.add(presetId() + '|' + model); store.set(UNAVAILABLE_KEY, [...unavailable]);
    const listed = new Set((cardCache[presetId()] || []).map((c) => c.id));
    const to = error.suggest && listed.has(error.suggest) && error.suggest !== model ? error.suggest : nextModel(new Set([model]));
    if (!to) return false;
    recoveries++;
    switchModel(to, `${cardFor(model).name} is not available on this key, so OASIS switched to ${cardFor(to).name}.`);
    setTimeout(regenerate, 0);
    return true;
  }
  if (error.kind === 'busy' && settings.autoretry) {
    recoveries++;
    if (recoveries === 1) { countdown(4, error.message, 'busy'); return true; }
    const to = nextModel(new Set([model]));
    if (!to) return false;
    switchModel(to, `${cardFor(model).name} is busy right now, so OASIS switched to ${cardFor(to).name}.`);
    setTimeout(regenerate, 0);
    return true;
  }
  return false;
}

function handleError(error, { useTools, toolKey }) {
  updateStatus('Request failed', 'error');
  if (recover(error)) return;
  const p = preset();
  const retry = ['Try again', regenerate];
  const other = ['Choose another model', openModels];
  const toFree = presetId() !== 'pollinations' ? [['Use free Pollinations', () => { usePreset('pollinations'); regenerate(); }]] : [];
  switch (error.kind) {
    case 'tools':
      if (useTools) {
        noTools.add(toolKey); store.set(NOTOOLS_KEY, [...noTools]);
        addError('This model does not take tools', 'Switched this model to plain chat and retried. ' + error.message).classList.add('info');
        setTimeout(regenerateChat, 0);
        return;
      }
      addError('The endpoint returned an error', error.message, [retry, other]);
      return;
    case 'rate': {
      const wait = error.retryAfter || 20;
      if (settings.autoretry && wait <= 90) { countdown(wait, error.message); return; }
      addError('Rate limited', error.message, [retry, other, ...toFree]);
      return;
    }
    case 'billing':
      addError('Your ' + (p?.short || p?.label || 'provider') + ' account needs credit for this model', error.message, [other, ...toFree], error.url ? { link: { label: 'Open billing', href: error.url } } : (p?.keyUrl ? { link: { label: 'Open ' + (p.short || p.label), href: p.keyUrl } } : {}));
      return;
    case 'auth':
      addError('The provider refused the key', error.message || 'Check the key and that it belongs to this provider.', [['Open settings', openSettings], retry]);
      return;
    case 'model':
      addError('That model is not available', error.message, [other, retry]);
      return;
    case 'busy':
      addError('The provider is busy', error.message + ' This is usually temporary.', [retry, other, ...toFree]);
      return;
    case 'network':
      addError('Could not reach the provider', error.message + ' OASIS itself has no such limit: run it from your terminal with the command under Code.', [retry, ...toFree]);
      return;
    default:
      addError('The provider returned an error' + (error.status ? ' (HTTP ' + error.status + ')' : ''), error.message, [retry, other, ...toFree]);
  }
}
async function regenerateChat() {
  const lastUser = current.messages.map((m) => m.role).lastIndexOf('user');
  current.messages = current.messages.slice(0, lastUser + 1);
  await loop({ forceChat: true });
}
function countdown(seconds, message, why = 'rate') {
  const label = why === 'busy' ? 'Provider busy, retrying in ' : 'Rate limited, retrying in ';
  const card = addError(label + seconds + 's', message, [['Retry now', () => { clearInterval(retryTimer); regenerate(); }], ['Cancel', () => { clearInterval(retryTimer); updateStatus(); }]]);
  const title = card.querySelector('strong');
  let left = seconds;
  clearInterval(retryTimer);
  retryTimer = setInterval(() => {
    left -= 1;
    if (!card.isConnected) { clearInterval(retryTimer); return; }
    title.textContent = label + left + 's';
    updateStatus('Retrying in ' + left + 's…', 'busy');
    if (left <= 0) { clearInterval(retryTimer); card.remove(); regenerate(); }
  }, 1000);
}

function setBusy(busy) {
  els.send.classList.toggle('stop', busy);
  els.send.setAttribute('aria-label', busy ? 'Stop' : 'Send');
  els.send.innerHTML = busy ? '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>' : '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 4l7 7-1.4 1.4L13 7.8V20h-2V7.8l-4.6 4.6L5 11z"/></svg>';
}

// ---------- Attachments ----------
const MAX_FILE = 200 * 1024;
const MAX_IMAGE = 20 * 1024 * 1024;
// Images are scaled down to 1568 px on the long side and stored as JPEG data
// URLs, so a chat with a few pictures still fits in localStorage.
async function readImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1568 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}
async function addFiles(fileList) {
  for (const file of fileList) {
    if (/^image\//.test(file.type)) {
      if (file.size > MAX_IMAGE) { addError(file.name + ' is too large', 'Attach images up to 20 MB.'); continue; }
      try { const url = await readImage(file); attachments.push({ name: file.name || 'image.png', size: Math.round(url.length * 0.75), image: url }); }
      catch { addError('Could not read ' + (file.name || 'that image'), 'Try a PNG, JPEG, WebP or GIF file.'); }
      continue;
    }
    if (file.size > MAX_FILE) { addError(file.name + ' is too large', 'Attach text files up to 200 KB. For larger projects, install OASIS and run it in the folder.'); continue; }
    const text = await file.text();
    if (/\u0000/.test(text.slice(0, 2000))) { addError(file.name + ' is not a text file', 'The playground reads text and code files only.'); continue; }
    attachments.push({ name: file.name, size: file.size, text });
  }
  renderAttachments();
}
function renderAttachments() {
  els.attachments.textContent = '';
  els.attachments.hidden = !attachments.length;
  attachments.forEach((f, i) => {
    const chip = el('span', 'pg-file-chip' + (f.image ? ' has-thumb' : ''));
    if (f.image) { const img = el('img'); img.src = f.image; img.alt = ''; chip.append(img); }
    chip.append(el('span', '', f.name + ' · ' + Math.max(1, Math.round(f.size / 1024)) + ' KB'));
    const x = el('button', '', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Remove ' + f.name);
    x.addEventListener('click', () => { attachments.splice(i, 1); renderAttachments(); });
    chip.append(x);
    els.attachments.append(chip);
  });
}

// ---------- Code view ----------
const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
function updateCode() {
  if (!els.codeText) return;
  const p = preset() || PROVIDERS.apinex;
  const lastUser = [...(current?.messages || [])].reverse().find((m) => m.role === 'user');
  const prompt = lastUser ? (lastUser.display ?? lastUser.content) : 'Summarize the README in this folder';
  const model = currentModel() || 'MODEL_ID';
  const keyVar = p.keyEnv || 'API_KEY';
  let text = '';
  if (codeTab === 'oasis') {
    const lines = ['# Install once', 'curl -fsSL https://raw.githubusercontent.com/FAHTHIZ/oasis/main/scripts/install.sh | sh', ''];
    if (p.provider) {
      lines.push(`export ${keyVar}=your-key`, '# In the folder you want it to work in:', `oasis --model ${p.provider}:${model} -p ${shellQuote(prompt)}`, '', '# Or interactively:', `oasis --model ${p.provider}:${model}`);
    } else {
      lines.push(`export OASIS_BASE_URL=${baseURL() || 'https://your-endpoint/v1'}`, 'export OASIS_PROTOCOL=openai-compatible');
      if (!p.keyless) lines.push('export OASIS_API_KEY=your-key');
      lines.push(`oasis --model ${model} -p ${shellQuote(prompt)}`);
      if (p.keyless) lines.push('', '# Or save it once (it is detected as keyless):', `oasis connect ${baseURL()}`);
    }
    text = lines.join('\n');
  } else if (codeTab === 'curl') {
    const body = lastRequest?.body || { model, messages: [{ role: 'user', content: prompt }] };
    const slim = { ...body, messages: body.messages.slice(-4), ...(body.tools ? { tools: `[${body.tools.length} tools]` } : {}) };
    text = `curl ${baseURL() || p.base}/chat/completions \\\n  -H 'Content-Type: application/json' \\\n${!p.keyless ? `  -H "Authorization: Bearer $${keyVar}" \\\n` : ''}  -d ${shellQuote(JSON.stringify(slim, null, 2))}`;
  } else {
    text = `// Any OpenAI-compatible client works. Plain fetch:
const res = await fetch('${baseURL() || p.base}/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json'${!p.keyless ? ", Authorization: 'Bearer ' + process.env." + keyVar : ''} },
  body: JSON.stringify({
    model: '${model}',
    messages: [{ role: 'user', content: ${JSON.stringify(prompt)} }]
  })
});
const data = await res.json();
console.log(data.choices[0].message.content);

// Or the OASIS SDK, with tools, permissions and verification:
// import { createSession } from 'oasis-oss';  (see docs/interfaces.html)`;
  }
  els.codeText.textContent = text;
}

// ---------- Export and import ----------
function download(name, text, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function exportMarkdown() {
  if (!current?.messages.length) { addError('Nothing to export yet', 'Start a chat first.'); return; }
  const lines = ['# ' + current.title, '', `Provider: ${preset()?.label || ''} · Model: ${currentModel()}`, ''];
  for (const m of current.messages) {
    if (m.role === 'user') lines.push('## You', '', m.display ?? m.content, '');
    else if (m.role === 'assistant') { if (m.content) lines.push('## OASIS' + (m.meta?.model ? ' (' + m.meta.model + ')' : ''), '', m.content, ''); for (const c of m.tool_calls || []) lines.push(`> tool call: \`${c.function.name}(${c.function.arguments})\``, ''); }
    else if (m.role === 'tool') lines.push('```json', m.content.slice(0, 2000), '```', '');
  }
  download(current.title.replace(/[^\w\- ]+/g, '').trim().slice(0, 50).replace(/\s+/g, '-').toLowerCase() + '.md' || 'oasis-chat.md', lines.join('\n'), 'text/markdown');
}

// ---------- Wiring ----------
function autosize() { els.input.style.height = 'auto'; els.input.style.height = Math.min(240, els.input.scrollHeight) + 'px'; }
function closeNav() { els.nav.classList.remove('open'); els.scrim.hidden = true; }

function init() {
  els = {
    nav: $('pg-nav'), scrim: $('pg-scrim'), navOpen: $('pg-nav-open'), navClose: $('pg-nav-close'), newBtn: $('pg-new'), search: $('pg-search'), sessions: $('pg-sessions'),
    conn: $('pg-conn'), connDot: $('pg-conn-dot'), connName: $('pg-conn-name'), connSub: $('pg-conn-sub'),
    modelBtn: $('pg-model-btn'), modelAvatar: $('pg-model-avatar'), modelName: $('pg-model-name'), modelSub: $('pg-model-sub'),
    codeBtn: $('pg-code-btn'), code: $('pg-code'), codeText: $('pg-code-text'), exportBtn: $('pg-export'), settingsBtn: $('pg-settings-btn'),
    log: $('pg-log'), empty: $('pg-empty'), emptyTitle: $('pg-empty-title'), onboard: $('pg-onboard'), onboardForm: $('pg-onboard-form'), onboardKey: $('pg-onboard-key'), onboardDetect: $('pg-onboard-detect'), useFree: $('pg-use-free'), starters: $('pg-starters'),
    form: $('pg-form'), input: $('pg-input'), send: $('pg-send'), status: $('pg-status'), statusText: $('pg-status-text'), file: $('pg-file'), attachments: $('pg-attachments'), mic: $('pg-mic'), jump: $('pg-jump'),
    modelsDlg: $('pg-models-dlg'), modelsSearch: $('pg-models-search'), modelsCount: $('pg-models-count'), modelGrid: $('pg-model-grid'), filters: $('pg-models-filters'), customForm: $('pg-custom-model-form'), customModel: $('pg-custom-model'), modelsRefresh: $('pg-models-refresh'),
    settingsDlg: $('pg-settings-dlg'), preset: $('pg-preset'), key: $('pg-key'), detect: $('pg-detect'), base: $('pg-base'), baseField: $('pg-base-field'), remember: $('pg-remember'), savedKeys: $('pg-saved-keys'),
    system: $('pg-system'), temp: $('pg-temp'), tempOut: $('pg-temp-out'), max: $('pg-max'), steps: $('pg-steps'), stream: $('pg-stream'), autoretry: $('pg-autoretry'),
    exportAll: $('pg-export-all'), importFile: $('pg-import'), clearAll: $('pg-clear-all')
  };
  settings = { ...DEFAULTS, ...store.get(SETTINGS_KEY, {}) };
  settings.base ||= {}; settings.model ||= {};
  // Carry over the old playground's settings once.
  const old = store.get('oasis-playground', null);
  if (old && !store.get(SETTINGS_KEY, null)) { if (old.preset && PROVIDERS[old.preset]) settings.preset = old.preset; if (old.model && old.preset) settings.model[old.preset] = old.model; if (old.mode) settings.mode = old.mode; }
  if (settings.preset && !PROVIDERS[settings.preset]) settings.preset = '';
  if (!settings.preset) { const saved = store.get(KEYS_KEY, {}); settings.preset = Object.keys(saved).find((id) => PROVIDERS[id] && saved[id]) || ''; }
  sessions = store.get(SESSIONS_KEY, []).filter((s) => s && s.id && Array.isArray(s.messages));
  noTools = new Set(store.get(NOTOOLS_KEY, []));
  unavailable = new Set(store.get(UNAVAILABLE_KEY, []));

  for (const [id, p] of Object.entries(PROVIDERS)) { const o = el('option', '', p.label); o.value = id; els.preset.append(o); }
  els.remember.checked = settings.remember !== false;
  els.system.value = settings.system || '';
  els.temp.value = settings.temp; els.tempOut.textContent = settings.temp;
  els.max.value = settings.max; els.steps.value = settings.steps;
  els.stream.checked = settings.stream !== false; els.autoretry.checked = settings.autoretry !== false;
  const modeInput = document.querySelector(`input[name="pg-mode"][value="${mode()}"]`); if (modeInput) modeInput.checked = true;

  // Query string: ?q=prompt&provider=apinex&model=id
  const params = new URLSearchParams(location.search);
  if (params.get('provider') && PROVIDERS[params.get('provider')]) settings.preset = params.get('provider');
  if (params.get('model') && settings.preset) settings.model[settings.preset] = params.get('model');

  const hashId = /^#chat-(.+)$/.exec(location.hash)?.[1];
  if (hashId && sessions.some((s) => s.id === hashId)) openSession(hashId); else renderConversation();
  renderSessionList();
  updateHeader();
  loadModels();

  // Sidebar
  els.newBtn.addEventListener('click', () => { newChat(); closeNav(); });
  els.search.addEventListener('input', renderSessionList);
  els.navOpen.addEventListener('click', () => { els.nav.classList.add('open'); els.scrim.hidden = false; });
  els.navClose.addEventListener('click', closeNav);
  els.scrim.addEventListener('click', closeNav);
  els.conn.addEventListener('click', openSettings);

  // Header
  els.modelBtn.addEventListener('click', openModels);
  for (const r of document.querySelectorAll('input[name="pg-mode"]')) r.addEventListener('change', () => { settings.mode = r.value; saveSettings(); updateStatus(); });
  els.settingsBtn.addEventListener('click', openSettings);
  els.exportBtn.addEventListener('click', exportMarkdown);
  els.codeBtn.addEventListener('click', () => { const open = els.code.hidden; els.code.hidden = !open; els.codeBtn.setAttribute('aria-expanded', String(open)); updateCode(); });
  for (const tab of document.querySelectorAll('[data-code-tab]')) tab.addEventListener('click', () => { codeTab = tab.dataset.codeTab; for (const t of document.querySelectorAll('[data-code-tab]')) t.setAttribute('aria-selected', String(t === tab)); updateCode(); });

  // Onboarding
  els.onboardKey.addEventListener('input', () => { const id = detectProvider(els.onboardKey.value); showDetect(els.onboardDetect, id === 'anthropic' ? 'Anthropic key: not usable from a web page.' : id ? 'Looks like ' + PROVIDERS[id].label + '.' : els.onboardKey.value.trim() ? 'Unknown prefix; you can pick the provider in Settings.' : '', id && id !== 'anthropic' ? 'ok' : ''); });
  els.onboardForm.addEventListener('submit', async (e) => { e.preventDefault(); if (await connectWithKey(els.onboardKey.value, { from: 'onboard' })) { els.onboardKey.value = ''; els.input.focus(); } });
  els.useFree.addEventListener('click', () => { usePreset('pollinations'); els.input.focus(); });
  for (const b of document.querySelectorAll('[data-starter]')) b.addEventListener('click', () => {
    if (b.dataset.mode) { settings.mode = b.dataset.mode; saveSettings(); const r = document.querySelector(`input[name="pg-mode"][value="${b.dataset.mode}"]`); if (r) r.checked = true; }
    els.input.value = b.textContent; els.form.requestSubmit();
  });

  // Composer
  els.input.addEventListener('input', autosize);
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); els.form.requestSubmit(); }
    if (e.key === 'ArrowUp' && !els.input.value && current) { const i = current.messages.map((m) => m.role).lastIndexOf('user'); if (i >= 0) { e.preventDefault(); editFrom(i); } }
  });
  els.input.addEventListener('paste', (e) => { const files = [...(e.clipboardData?.files || [])]; if (files.length) { e.preventDefault(); addFiles(files); } });
  els.form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (controller) { controller.abort(); return; }
    const text = els.input.value.trim();
    if (!text && !attachments.length) return;
    els.input.value = '';
    autosize();
    run(text);
  });
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (Speech && els.mic) {
    els.mic.hidden = false;
    let rec = null;
    els.mic.addEventListener('click', () => {
      if (rec) { rec.stop(); return; }
      rec = new Speech();
      rec.lang = navigator.language || 'en-US'; rec.interimResults = true; rec.continuous = false;
      const before = els.input.value ? els.input.value.replace(/\s*$/, ' ') : '';
      rec.onresult = (e) => { els.input.value = before + [...e.results].map((r) => r[0].transcript).join(''); autosize(); };
      rec.onerror = (e) => { if (e.error !== 'aborted' && e.error !== 'no-speech') toast('Voice input stopped: ' + (e.error === 'not-allowed' ? 'the microphone is blocked for this site.' : e.error)); };
      rec.onend = () => { rec = null; els.mic.classList.remove('live'); els.mic.setAttribute('aria-pressed', 'false'); els.input.focus(); };
      els.mic.classList.add('live'); els.mic.setAttribute('aria-pressed', 'true');
      rec.start();
    });
  }
  els.log.addEventListener('scroll', updateJump, { passive: true });
  els.jump?.addEventListener('click', () => { els.log.scrollTo({ top: els.log.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); });
  els.file.addEventListener('change', () => { addFiles([...els.file.files]); els.file.value = ''; });
  const main = document.querySelector('.pg-main');
  main.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); main.classList.add('drop'); } });
  main.addEventListener('dragleave', (e) => { if (!main.contains(e.relatedTarget)) main.classList.remove('drop'); });
  main.addEventListener('drop', (e) => { e.preventDefault(); main.classList.remove('drop'); addFiles([...e.dataTransfer.files]); });

  // Model dialog
  els.modelsSearch.addEventListener('input', renderModelGrid);
  els.modelsSearch.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); els.modelGrid.querySelector('.pg-card')?.click(); } });
  for (const b of els.filters.querySelectorAll('[data-filter]')) b.addEventListener('click', () => { modelFilter = b.dataset.filter; for (const x of els.filters.querySelectorAll('[data-filter]')) x.setAttribute('aria-pressed', String(x === b)); renderModelGrid(); });
  els.customForm.addEventListener('submit', (e) => { e.preventDefault(); const id = els.customModel.value.trim(); if (id) { chooseModel(id); els.customModel.value = ''; } });
  els.modelsRefresh.addEventListener('click', () => { loadModels({ force: true }); renderModelGrid(); });

  // Settings dialog
  for (const dlg of [els.modelsDlg, els.settingsDlg]) {
    dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-close]')) dlg.close(); });
  }
  els.settingsDlg.addEventListener('close', () => { updateHeader(); });
  els.key.addEventListener('input', () => {
    const id = detectProvider(els.key.value);
    if (id && id !== 'anthropic' && id !== els.preset.value) { els.preset.value = id; els.base.placeholder = PROVIDERS[id].base; }
    showDetect(els.detect, id === 'anthropic' ? 'Anthropic key: Anthropic blocks requests from web pages. Use Claude through APInex or OpenRouter here.' : id ? 'Detected ' + PROVIDERS[id].label + '.' : '', id === 'anthropic' ? 'error' : id ? 'ok' : '');
  });
  els.key.addEventListener('change', () => { if (els.key.value.trim()) connectWithKey(els.key.value); });
  els.preset.addEventListener('change', () => usePreset(els.preset.value));
  els.base.addEventListener('change', () => { const v = els.base.value.trim(); if (v) settings.base[presetId()] = v; else delete settings.base[presetId()]; saveSettings(); delete cardCache[presetId()]; updateHeader(); loadModels(); });
  els.remember.addEventListener('change', () => { settings.remember = els.remember.checked; saveSettings(); for (const [id, k] of Object.entries({ ...store.get(KEYS_KEY, {}), ...memoryKeys })) setKey(id, k); renderSavedKeys(); });
  els.system.addEventListener('input', () => { settings.system = els.system.value; saveSettings(); });
  els.temp.addEventListener('input', () => { els.tempOut.textContent = els.temp.value; settings.temp = els.temp.value; saveSettings(); });
  for (const [node, keyName] of [[els.max, 'max'], [els.steps, 'steps']]) node.addEventListener('change', () => { settings[keyName] = node.value; saveSettings(); });
  for (const [node, keyName] of [[els.stream, 'stream'], [els.autoretry, 'autoretry']]) node.addEventListener('change', () => { settings[keyName] = node.checked; saveSettings(); });
  els.exportAll.addEventListener('click', () => download('oasis-playground-chats.json', JSON.stringify({ version: 2, exported: new Date().toISOString(), sessions }, null, 2), 'application/json'));
  els.importFile.addEventListener('change', async () => {
    const file = els.importFile.files[0]; els.importFile.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const incoming = (Array.isArray(data) ? data : data.sessions || []).filter((s) => s && s.id && Array.isArray(s.messages));
      const have = new Set(sessions.map((s) => s.id));
      sessions.push(...incoming.filter((s) => !have.has(s.id)));
      saveSessions();
      alert('Imported ' + incoming.filter((s) => !have.has(s.id)).length + ' chats.');
    } catch { alert('That file is not an OASIS playground export.'); }
  });
  els.clearAll.addEventListener('click', () => { if (sessions.length && confirm('Delete all ' + sessions.length + ' chats from this browser?')) { sessions = []; saveSessions(); newChat(); } });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); openModels(); }
    else if (mod && e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); newChat(); }
    else if (e.key === 'Escape' && controller && !els.modelsDlg.open && !els.settingsDlg.open) controller.abort();
    else if (e.key === '/' && document.activeElement === document.body) { e.preventDefault(); els.input.focus(); }
  });
  window.addEventListener('storage', (e) => { if (e.key === SESSIONS_KEY) { sessions = store.get(SESSIONS_KEY, []); if (current) current = sessions.find((s) => s.id === current.id) || null; renderSessionList(); } });

  if (params.get('q')) { els.input.value = params.get('q'); autosize(); }
  if (!connected()) setTimeout(() => els.onboardKey.focus(), 50); else els.input.focus();
}

if (typeof document !== 'undefined') init();
