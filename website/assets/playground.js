// OASIS playground: a small agent loop in the browser.
//
// Requests go directly from the browser to the chosen OpenAI-compatible
// endpoint. The default is the Kilo Gateway, whose free models answer without
// a key. In agent mode the model gets a few browser-side tools; after the final
// answer a verify step compares every cited link with the pages a tool opened,
// the same idea as the evidence ledger in the OASIS runtime.
import { marked } from './vendor/marked.esm.js';
import DOMPurify from './vendor/purify.es.mjs';

const PRESETS = {
  kilo: { label: 'Kilo Gateway', base: 'https://api.kilo.ai/api/gateway', model: 'kilo-auto/free', keyless: true, provider: 'kilo', usage: true },
  pollinations: { label: 'Pollinations', base: 'https://text.pollinations.ai/openai', model: 'openai', keyless: true, models: 'https://text.pollinations.ai/models' },
  apinex: { label: 'APInex', base: 'https://api.apinex.bond/v1', model: '', provider: 'apinex', keyEnv: 'APINEX_API_KEY', usage: true },
  openrouter: { label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: 'openrouter/free', provider: 'openrouter', keyEnv: 'OPENROUTER_API_KEY', usage: true },
  openai: { label: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-6.1-mini', provider: 'openai', keyEnv: 'OPENAI_API_KEY', usage: true },
  groq: { label: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', provider: 'groq', keyEnv: 'GROQ_API_KEY' },
  custom: { label: 'Custom endpoint', base: '', model: '', keyEnv: 'OASIS_API_KEY' }
};

const SYSTEM_AGENT = `You are OASIS, an agent that plans, acts and verifies.
Work in three visible stages:
1. Plan: one or two short sentences on how you will answer.
2. Act: call tools whenever they give a better answer than memory. Use calculate for every number you compute and date_diff for dates. Use search_wikipedia then read_wikipedia for facts, and cite the exact page URL that read_wikipedia returned.
3. Verify: before answering, check the answer against the tool results. Say plainly what you could not verify.
Keep the final answer short and use Markdown. Never invent a source you did not open.`;
const SYSTEM_CHAT = 'You are OASIS, a helpful assistant. Answer clearly and concisely in Markdown. Say so when you are not sure.';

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
const opened = new Set(); // URLs a tool actually fetched this conversation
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

// ---------- State and settings ----------
const $ = (id) => (typeof document === 'undefined' ? null : document.getElementById(id));
const els = {
  preset: $('pg-preset'), base: $('pg-base'), baseField: $('pg-base-field'), key: $('pg-key'), keyHint: $('pg-key-hint'), remember: $('pg-remember'), rememberField: $('pg-remember-field'),
  model: $('pg-model'), models: $('pg-models'), refresh: $('pg-refresh'), system: $('pg-system'), temp: $('pg-temp'), tempOut: $('pg-temp-out'), max: $('pg-max'), steps: $('pg-steps'), stream: $('pg-stream'),
  tools: $('pg-tools-box'), log: $('pg-log'), empty: $('pg-empty'), form: $('pg-form'), input: $('pg-input'), send: $('pg-send'), status: $('pg-status'), statusText: $('pg-status-text'),
  codeBtn: $('pg-code-btn'), code: $('pg-code'), codeText: $('pg-code-text'), clear: $('pg-clear'), exportBtn: $('pg-export')
};
const SETTINGS_KEY = 'oasis-playground';
const KEYS_KEY = 'oasis-playground-keys';
const memoryKeys = {};
let history = [];
let controller = null;
let lastRequest = null;
let codeTab = 'oasis';

const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage off */ } }
};
const mode = () => document.querySelector('input[name="pg-mode"]:checked').value;
const preset = () => PRESETS[els.preset.value] || PRESETS.kilo;
const baseURL = () => (els.preset.value === 'custom' ? els.base.value.trim() : (els.base.value.trim() || preset().base)).replace(/\/+$/, '');
const apiKey = () => els.key.value.trim();

function saveSettings() {
  store.set(SETTINGS_KEY, { preset: els.preset.value, base: els.base.value, model: els.model.value, mode: mode(), temp: els.temp.value, max: els.max.value, steps: els.steps.value, stream: els.stream.checked, system: els.system.value, systemEdited: els.system.dataset.edited === '1' });
  const key = apiKey();
  memoryKeys[els.preset.value] = key;
  const saved = store.get(KEYS_KEY, {});
  if (els.remember.checked && key) saved[els.preset.value] = key; else delete saved[els.preset.value];
  store.set(KEYS_KEY, saved);
}

function applyPreset(initial = false) {
  const p = preset();
  els.baseField.hidden = false;
  els.base.placeholder = p.base || 'https://your-endpoint.example/v1';
  if (!initial) { els.base.value = els.preset.value === 'custom' ? '' : ''; els.model.value = p.model; }
  els.base.readOnly = false;
  const saved = store.get(KEYS_KEY, {});
  els.key.value = memoryKeys[els.preset.value] ?? saved[els.preset.value] ?? '';
  els.remember.checked = Boolean(saved[els.preset.value]);
  els.keyHint.textContent = p.keyless ? 'optional' : 'required';
  els.key.placeholder = p.keyless ? 'Not needed for free models' : (p.label + ' API key');
  els.models.innerHTML = '';
  updateStatus();
  updateCode();
  if (!initial) loadModels();
}

function updateStatus(text, state = 'idle') {
  els.status.dataset.state = state;
  if (text) { els.statusText.textContent = text; return; }
  const p = preset();
  els.statusText.textContent = (p.keyless && !apiKey() ? 'Free, no key · ' : (apiKey() ? 'Your key · ' : 'Needs a key · ')) + (p.label) + ' · ' + (els.model.value || 'pick a model');
}

async function loadModels() {
  const p = preset();
  const base = baseURL();
  if (!base) return;
  els.refresh.textContent = 'Loading…';
  try {
    const headers = apiKey() ? { Authorization: 'Bearer ' + apiKey() } : {};
    const res = await fetch(p.models || base + '/models', { headers });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    let list = Array.isArray(data) ? data : (data.data || data.models || []);
    let ids = list.map((m) => ({ id: m.id || m.name, label: m.name || m.description || '', free: m.isFree === true || /:free$|\/free$/.test(m.id || '') }));
    if (els.preset.value === 'kilo' && !apiKey()) ids = ids.filter((m) => m.free);
    ids.sort((a, b) => Number(b.free) - Number(a.free) || String(a.id).localeCompare(String(b.id)));
    els.models.innerHTML = '';
    for (const m of ids.slice(0, 400)) {
      const option = document.createElement('option');
      option.value = m.id;
      option.label = (m.free ? 'free · ' : '') + (m.label && m.label !== m.id ? m.label : m.id);
      els.models.append(option);
    }
    els.refresh.textContent = ids.length + ' models';
  } catch {
    els.refresh.textContent = 'Refresh list';
  }
}

// ---------- Rendering ----------
marked.setOptions({ gfm: true, breaks: false });
const renderMarkdown = (text) => DOMPurify.sanitize(marked.parse(text || ''), { ADD_ATTR: ['target'] });
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function scrollDown() { els.log.scrollTop = els.log.scrollHeight; }
function hideEmpty() { els.empty.hidden = true; }

function addUser(text) {
  hideEmpty();
  const wrap = el('div', 'msg msg-user');
  wrap.append(el('div', 'bubble', text));
  els.log.append(wrap);
  scrollDown();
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
  const wrap = el('div', 'msg msg-assistant');
  const content = el('div', 'content prose cursor');
  const meta = el('div', 'msg-meta');
  wrap.append(content, meta);
  els.log.append(wrap);
  return { wrap, content, meta };
}
function addError(title, detail, actions = []) {
  const card = el('div', 'error-card');
  card.append(el('strong', '', title));
  if (detail) card.append(el('p', '', detail));
  if (actions.length) {
    const row = el('div', 'actions');
    for (const [label, fn] of actions) { const b = el('button', 'btn btn-ghost btn-sm', label); b.type = 'button'; b.addEventListener('click', fn); row.append(b); }
    card.append(row);
  }
  els.log.append(card);
  scrollDown();
}

// ---------- Requests ----------
function requestBody(messages, useTools) {
  const body = { model: els.model.value.trim() || preset().model, messages, temperature: Number(els.temp.value), max_tokens: Number(els.max.value) || 2048 };
  if (useTools) { body.tools = TOOLS; body.tool_choice = 'auto'; }
  if (els.stream.checked) { body.stream = true; if (preset().usage) body.stream_options = { include_usage: true }; }
  return body;
}

class EndpointError extends Error {
  constructor(message, status, kind) { super(message); this.status = status; this.kind = kind; }
}

async function send(body, onDelta, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey()) headers.Authorization = 'Bearer ' + apiKey();
  lastRequest = { url: baseURL() + '/chat/completions', body };
  updateCode();
  let res;
  try {
    res = await fetch(baseURL() + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new EndpointError('The browser could not reach ' + new URL(baseURL()).host + '. The endpoint may block requests from web pages (CORS), or the network is offline.', 0, 'network');
  }
  if (!res.ok) {
    let text = '';
    try { text = await res.text(); } catch { /* ignore */ }
    let message = text;
    try { const j = JSON.parse(text); message = j.error?.message || j.message || j.error || text; } catch { /* plain text */ }
    throw new EndpointError(String(message || res.statusText).slice(0, 400), res.status, res.status === 401 || res.status === 403 ? 'auth' : res.status === 429 ? 'rate' : res.status === 402 ? 'credits' : 'http');
  }
  const type = res.headers.get('content-type') || '';
  if (!body.stream || !type.includes('event-stream')) {
    const data = await res.json();
    if (data.error) throw new EndpointError(data.error.message || JSON.stringify(data.error), 200, 'http');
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
      if (chunk.error) throw new EndpointError(chunk.error.message || JSON.stringify(chunk.error), 200, 'http');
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
      }
      onDelta(result);
    }
  }
  result.toolCalls = result.toolCalls.filter(Boolean);
  return result;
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
    : unopened.length ? `${unopened.length} of ${check.cited.length} cited ${check.cited.length === 1 ? 'link was' : 'links were'} never opened` : `All ${check.cited.length} cited ${check.cited.length === 1 ? 'link was' : 'links were'} opened by a tool`;
  const ev = addEvent('verify', title, 'verify' + (unopened.length ? ' warn' : ''));
  const ul = el('ul');
  for (const c of check.cited) { const li = el('li'); li.append(el('span', '', (c.opened ? 'Opened: ' : 'Not opened, treat as unverified: '))); const a = el('a', '', c.url); a.href = c.url; a.rel = 'noopener'; a.target = '_blank'; li.append(a); ul.append(li); }
  if (check.calcResults.length) ul.append(el('li', '', 'Numbers computed by calculate: ' + check.calcResults.join(', ')));
  if (!ul.children.length) ul.append(el('li', '', 'Nothing to check against: the answer cites no links.'));
  ev.body.append(ul);
  if (unopened.length) ev.d.open = true;
}

// ---------- The loop ----------
async function run(prompt) {
  const useTools = mode() === 'agent';
  const system = els.system.value.trim() || (useTools ? SYSTEM_AGENT : SYSTEM_CHAT);
  history.push({ role: 'user', content: prompt });
  addUser(prompt);
  controller = new AbortController();
  setBusy(true);
  const started = performance.now();
  const toolLog = [];
  const maxSteps = Math.max(1, Math.min(16, Number(els.steps.value) || 8));
  let totalIn = 0, totalOut = 0;
  try {
    for (let step = 1; step <= maxSteps; step++) {
      updateStatus(`Step ${step}: asking ${els.model.value || preset().model}…`, 'busy');
      const view = addAssistant();
      let thinking = null;
      const result = await send(requestBody([{ role: 'system', content: system }, ...history], useTools && step < maxSteps), (partial) => {
        if (partial.reasoning) {
          thinking ||= addEvent('think', 'Thinking…');
          thinking.body.className = 'ev-body thinking';
          thinking.body.textContent = partial.reasoning;
          thinking.setTitle('Thinking · ' + partial.reasoning.trim().split(/\s+/).length + ' words');
          if (thinking.d.parentElement === els.log && view.wrap.previousSibling !== thinking.d) els.log.insertBefore(thinking.d, view.wrap);
        }
        if (partial.content) view.content.innerHTML = renderMarkdown(partial.content);
        scrollDown();
      }, controller.signal);
      view.content.classList.remove('cursor');
      if (result.usage) { totalIn += result.usage.prompt_tokens || 0; totalOut += result.usage.completion_tokens || 0; }
      if (!result.content) view.content.remove();
      const calls = result.toolCalls.filter((c) => c.function?.name);
      history.push({ role: 'assistant', content: result.content || '', ...(calls.length ? { tool_calls: calls.map((c, n) => ({ id: c.id || `call_${step}_${n}`, type: 'function', function: { name: c.function.name, arguments: c.function.arguments || '{}' } })) } : {}) });
      if (calls.length) {
        const assistantMsg = history[history.length - 1];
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
          history.push({ role: 'tool', tool_call_id: call.id, content: output });
        }
        continue;
      }
      // A final answer.
      if (!result.content) {
        addError('The model returned an empty reply', result.reasoning ? 'It only produced reasoning. Raise "Max output tokens" in Advanced, or pick another model.' : 'Try again, or pick another model from the list.');
      }
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const bits = [`${seconds}s`];
      if (result.model) bits.push(result.model);
      if (totalIn || totalOut) bits.push(`${totalIn.toLocaleString()} in · ${totalOut.toLocaleString()} out tokens`);
      if (toolLog.length) bits.push(`${toolLog.length} tool ${toolLog.length === 1 ? 'call' : 'calls'}`);
      for (const b of bits) view.meta.append(el('span', '', b));
      if (useTools && result.content) renderVerify(verifyAnswer(result.content, toolLog));
      updateStatus();
      return;
    }
    addError('Stopped after ' + maxSteps + ' steps', 'The agent was still calling tools. Raise "Max agent steps" in Advanced or ask a narrower question.');
  } catch (error) {
    if (error.name === 'AbortError') { addError('Stopped', 'You stopped this request.'); updateStatus(); return; }
    history.pop();
    handleError(error, prompt);
  } finally {
    setBusy(false);
    controller = null;
    for (const node of els.log.querySelectorAll('.cursor')) node.classList.remove('cursor');
  }
}

function handleError(error, prompt) {
  updateStatus('Request failed', 'error');
  const p = preset();
  const retry = ['Try again', () => run(prompt)];
  const toKilo = ['Use the free Kilo Gateway', () => { els.preset.value = 'kilo'; applyPreset(); saveSettings(); run(prompt); }];
  const toPollinations = ['Try Pollinations instead', () => { els.preset.value = 'pollinations'; applyPreset(); saveSettings(); run(prompt); }];
  const toFreeModel = ['Switch to kilo-auto/free', () => { els.model.value = 'kilo-auto/free'; saveSettings(); run(prompt); }];
  if (error.kind === 'auth') {
    const free = p.keyless && !apiKey();
    addError(free ? 'This model needs a key' : 'The endpoint refused the key', free ? 'Only models marked free work without a key. Pick one from the list, or paste a key.' : (error.message || 'Check the key and that it belongs to this endpoint.'), free ? [toFreeModel] : [retry, toKilo]);
  } else if (error.kind === 'rate') {
    addError('Rate limited', 'Free tiers allow a few requests at a time. Wait a moment, or pick another free model. ' + (error.message ? '(' + error.message + ')' : ''), els.preset.value === 'kilo' ? [retry, toPollinations] : [retry, toKilo]);
  } else if (error.kind === 'credits') {
    addError('Out of credit on this endpoint', error.message, [toKilo]);
  } else if (error.kind === 'network') {
    addError('Could not reach the endpoint', error.message + (p.keyless ? '' : ' OASIS itself has no such limit: run it from your terminal with the command under Code.'), els.preset.value === 'kilo' ? [retry, toPollinations] : [retry, toKilo]);
  } else {
    addError('The endpoint returned an error' + (error.status ? ' (HTTP ' + error.status + ')' : ''), error.message, [retry, toKilo]);
  }
}

function setBusy(busy) {
  els.send.classList.toggle('stop', busy);
  els.send.setAttribute('aria-label', busy ? 'Stop' : 'Send');
  els.send.innerHTML = busy ? '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>' : '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 4l7 7-1.4 1.4L13 7.8V20h-2V7.8l-4.6 4.6L5 11z"/></svg>';
  els.input.disabled = busy;
}

// ---------- Code view ----------
const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
function updateCode() {
  const p = preset();
  const lastUser = [...history].reverse().find((m) => m.role === 'user')?.content || 'Summarize the README in this folder';
  const model = els.model.value.trim() || p.model || 'MODEL_ID';
  const keyVar = p.keyEnv || 'API_KEY';
  let text = '';
  if (codeTab === 'oasis') {
    const lines = ['# Install once', 'curl -fsSL https://raw.githubusercontent.com/FAHTHIZ/oasis/main/scripts/install.sh | sh', ''];
    if (p.provider) {
      if (!p.keyless || apiKey()) lines.push(`export ${p.provider === 'kilo' ? 'KILO_API_KEY' : keyVar}=your-key`);
      lines.push('# In the folder you want it to work in:', `oasis --model ${p.provider}:${model} -p ${shellQuote(lastUser)}`);
      lines.push('', '# Or interactively, with a free backup model:', `oasis --model ${p.provider}:${model} --fallback-model kilo:kilo-auto/free`);
    } else {
      lines.push(`export OASIS_BASE_URL=${baseURL() || 'https://your-endpoint/v1'}`, `export OASIS_PROTOCOL=openai-compatible`);
      if (!p.keyless || apiKey()) lines.push('export OASIS_API_KEY=your-key');
      lines.push(`oasis --model ${model} -p ${shellQuote(lastUser)}`);
      if (p.keyless) lines.push('', '# Or save it once (it is detected as keyless):', `oasis connect ${baseURL()}`);
    }
    text = lines.join('\n');
  } else if (codeTab === 'curl') {
    const body = lastRequest?.body || { model, messages: [{ role: 'user', content: lastUser }] };
    const slim = { ...body, messages: body.messages.slice(-4), ...(body.tools ? { tools: `[${body.tools.length} tools]` } : {}) };
    text = `curl ${baseURL()}/chat/completions \\\n  -H 'Content-Type: application/json' \\\n${apiKey() || !p.keyless ? `  -H "Authorization: Bearer $${keyVar}" \\\n` : ''}  -d ${shellQuote(JSON.stringify(slim, null, 2))}`;
  } else {
    text = `// Any OpenAI-compatible client works. Plain fetch:
const res = await fetch('${baseURL()}/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json'${apiKey() || !p.keyless ? ", Authorization: 'Bearer ' + process.env." + keyVar : ''} },
  body: JSON.stringify({
    model: '${model}',
    messages: [{ role: 'user', content: ${JSON.stringify(lastUser)} }]
  })
});
const data = await res.json();
console.log(data.choices[0].message.content);

// Or the OASIS SDK, with tools, permissions and verification:
// import { createSession } from 'oasis-oss';  (see docs/interfaces.html)`;
  }
  els.codeText.textContent = text;
}

// ---------- Export ----------
function exportMarkdown() {
  const lines = ['# OASIS playground conversation', '', `Endpoint: ${baseURL()} · Model: ${els.model.value}`, ''];
  for (const m of history) {
    if (m.role === 'user') lines.push('## You', '', m.content, '');
    else if (m.role === 'assistant') { if (m.content) lines.push('## OASIS', '', m.content, ''); for (const c of m.tool_calls || []) lines.push(`> tool call: \`${c.function.name}(${c.function.arguments})\``, ''); }
    else if (m.role === 'tool') lines.push('```json', m.content.slice(0, 2000), '```', '');
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'oasis-playground.md';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- Wiring ----------
function init() {
  const s = store.get(SETTINGS_KEY, {});
  if (s.preset && PRESETS[s.preset]) els.preset.value = s.preset;
  els.base.value = s.base || '';
  els.model.value = s.model || preset().model;
  if (s.mode) { const r = document.querySelector(`input[name="pg-mode"][value="${s.mode}"]`); if (r) r.checked = true; }
  if (s.temp) els.temp.value = s.temp;
  els.tempOut.textContent = els.temp.value;
  if (s.max) els.max.value = s.max;
  if (s.steps) els.steps.value = s.steps;
  if (typeof s.stream === 'boolean') els.stream.checked = s.stream;
  const syncSystem = () => { if (els.system.dataset.edited !== '1') els.system.value = mode() === 'agent' ? SYSTEM_AGENT : SYSTEM_CHAT; els.tools.hidden = mode() !== 'agent'; };
  if (s.systemEdited && s.system) { els.system.value = s.system; els.system.dataset.edited = '1'; }
  syncSystem();
  applyPreset(true);
  loadModels();

  els.preset.addEventListener('change', () => { applyPreset(); saveSettings(); });
  for (const input of [els.base, els.model, els.key]) input.addEventListener('change', () => { saveSettings(); updateStatus(); updateCode(); if (input !== els.model) loadModels(); });
  els.model.addEventListener('input', () => { updateStatus(); updateCode(); });
  els.remember.addEventListener('change', saveSettings);
  els.refresh.addEventListener('click', loadModels);
  els.temp.addEventListener('input', () => { els.tempOut.textContent = els.temp.value; });
  for (const input of [els.temp, els.max, els.steps, els.stream]) input.addEventListener('change', saveSettings);
  els.system.addEventListener('input', () => { els.system.dataset.edited = '1'; saveSettings(); });
  for (const r of document.querySelectorAll('input[name="pg-mode"]')) r.addEventListener('change', () => { syncSystem(); saveSettings(); });

  const autosize = () => { els.input.style.height = 'auto'; els.input.style.height = Math.min(220, els.input.scrollHeight) + 'px'; };
  els.input.addEventListener('input', autosize);
  els.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); els.form.requestSubmit(); } });
  els.form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (controller) { controller.abort(); return; }
    const text = els.input.value.trim();
    if (!text) return;
    if (!preset().keyless && !apiKey()) { addError(preset().label + ' needs an API key', 'Paste your key in Settings, or switch to a free endpoint.', [['Use the free Kilo Gateway', () => { els.preset.value = 'kilo'; applyPreset(); saveSettings(); }]]); return; }
    if (els.preset.value === 'custom' && !baseURL()) { addError('Add a base URL', 'For example https://api.example.com/v1'); return; }
    els.input.value = '';
    autosize();
    run(text);
  });
  for (const b of document.querySelectorAll('[data-starter]')) b.addEventListener('click', () => { els.input.value = b.textContent; if (b.textContent.includes('Wikipedia') || b.textContent.includes('%')) { const r = document.querySelector('input[name="pg-mode"][value="agent"]'); r.checked = true; syncSystem(); } els.form.requestSubmit(); });
  els.clear.addEventListener('click', () => { if (controller) controller.abort(); history = []; opened.clear(); lastRequest = null; for (const n of [...els.log.children]) if (n !== els.empty) n.remove(); els.empty.hidden = false; updateStatus(); updateCode(); });
  els.exportBtn.addEventListener('click', exportMarkdown);
  els.codeBtn.addEventListener('click', () => { const open = els.code.hidden; els.code.hidden = !open; els.codeBtn.setAttribute('aria-expanded', String(open)); updateCode(); });
  for (const tab of document.querySelectorAll('[data-code-tab]')) tab.addEventListener('click', () => { codeTab = tab.dataset.codeTab; for (const t of document.querySelectorAll('[data-code-tab]')) t.setAttribute('aria-selected', String(t === tab)); updateCode(); });
  const side = document.querySelector('.pg-side');
  const toggle = document.querySelector('.pg-settings-toggle');
  toggle.addEventListener('click', () => { const open = !side.classList.contains('open'); side.classList.toggle('open', open); toggle.setAttribute('aria-expanded', String(open)); });
  const params = new URLSearchParams(location.search);
  if (params.get('q')) { els.input.value = params.get('q'); autosize(); }
}

if (typeof document !== "undefined") init();
