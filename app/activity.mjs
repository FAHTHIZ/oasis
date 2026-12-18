// Activity panel: the run timeline (tool-call trace) of the open chat.
//
// One section per message you sent; inside it every tool call in order, with
// its outcome, its duration and a bar on the turn's time axis (a waterfall,
// as in a tracing UI), plus a lane for the model's own requests. Filter by
// kind or failures, search, open a step to see its exact input and output,
// jump to it in the conversation, or export the trace as Markdown or JSON.
//
// Rendering is keyed by turn and step id and patched in place, so an open
// step, focus and scroll position survive live updates. The model lives in
// app/core/trace.mjs (pure, unit tested); this file is DOM only.

import { buildTrace, matchStep, TRACE_FILTERS, turnStatusLabel, traceToMarkdown, traceToJSON } from './core/trace.mjs';
import { formatDuration, mcpErrorText } from './core/timeline.mjs';

const state = { filter: 'all', query: '', open: new Set(), lanes: new Set(), collapsed: new Set(), follow: true, queued: false, deps: null, trace: null, ticker: 0 };
const turnEls = new Map();
const rowEls = new Map();

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const EMPTY_HINT = 'Every step OASIS takes shows up here: files it reads and edits, commands it runs, and how long each one took.';
const OUTCOME_TEXT = { ok: 'Done', failed: 'Failed', timed_out: 'Timed out', declined: 'Declined', blocked: 'Blocked', cancelled: 'Stopped', running: 'Running' };
const STATUS_CLASS = { ok: 'ok', failed: 'fail', timed_out: 'fail', declined: 'skip', blocked: 'skip', cancelled: 'skip', running: 'running' };

function dur(ms) { return ms === null || ms === undefined ? '' : (formatDuration(ms) || '<0.1s'); }

/**
 * deps: { entries(): display array, running(): boolean, timings(): live model
 * timing records, iconFor(kind): svg string, fillInspector(box, tool),
 * showInChat(id), copyText(text), toast(text), download(name, text),
 * title(): the chat's title, openActivity() }
 */
export function initActivity(deps) {
  state.deps = deps;
  const filters = $('activityFilters');
  filters.replaceChildren(...TRACE_FILTERS.map((item) => {
    const button = el('button', 'seg-btn', item.label);
    button.type = 'button';
    button.dataset.filter = item.id;
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(item.id === state.filter));
    button.addEventListener('click', () => { state.filter = item.id; for (const other of filters.children) other.setAttribute('aria-checked', String(other === button)); render(); });
    return button;
  }));
  $('activitySearch').addEventListener('input', (event) => { state.query = event.target.value; render(); });
  $('activityCopy').addEventListener('click', async () => {
    const ok = await deps.copyText(traceToMarkdown(currentTrace()));
    deps.toast(ok ? 'Trace copied as Markdown.' : 'Could not copy.');
  });
  $('activityDownload').addEventListener('click', () => {
    deps.download('oasis-trace-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json', JSON.stringify(traceToJSON(currentTrace()), null, 2));
  });
  const list = $('activityList');
  list.addEventListener('scroll', () => { state.follow = list.scrollTop + list.clientHeight >= list.scrollHeight - 24; }, { passive: true });
  list.addEventListener('keydown', onListKey);
  $('taskMeta').addEventListener('click', () => deps.openActivity());
  refreshActivity();
}

function currentTrace() {
  const { deps } = state;
  return buildTrace(deps.entries(), { running: deps.running(), timings: deps.timings(), now: Date.now() });
}

function visible() { const view = $('activityView'); return view && !view.hidden && !$('filesPanel').hidden; }

// Call after anything that changes the conversation; coalesced to one frame.
export function refreshActivity() {
  if (!state.deps || state.queued) return;
  state.queued = true;
  requestAnimationFrame(() => { state.queued = false; render(); });
}

// The tab badge: steps in the running turn, or failures in the last one.
function renderBadge(trace) {
  const count = $('activityCount');
  if (!count) return;
  const last = trace.turns.at(-1);
  if (!last) { count.textContent = ''; count.classList.remove('bad'); return; }
  if (last.status === 'running') { count.textContent = String(last.stats.steps || ''); count.classList.remove('bad'); return; }
  count.textContent = last.stats.failed ? String(last.stats.failed) : '';
  count.classList.toggle('bad', Boolean(last.stats.failed));
}

// The bar over the chat: which task this is, what it is doing now and what
// the latest message has done so far. Its summary opens the full timeline.
const BAR_WORDS = { running: 'Working', done: 'Done', issues: 'Done', error: 'Error', stopped: 'Stopped' };
function renderTaskBar(trace) {
  const bar = $('taskBar');
  if (!bar) return;
  const last = trace.turns.at(-1);
  if (!last) { bar.hidden = true; return; }
  bar.hidden = false;
  const title = state.deps.title();
  if ($('taskTitle').textContent !== title) { $('taskTitle').textContent = title; $('taskTitle').title = title; }
  const waiting = last.status === 'running' && last.steps.some((step) => step.outcome === 'running' && step.tool.waiting);
  // A step that failed along the way (a probe, a test run before the fix) is
  // normal agent work: the meta says "1 failed", the state still says Done.
  const status = waiting ? 'waiting' : last.status === 'issues' ? 'done' : last.status;
  bar.dataset.status = status;
  // While it runs the bar just says Working: what is happening right now is
  // already in the feed and in the status line over the message box, and a
  // third copy of "Thinking" up here read as noise (and lagged behind).
  const live = last.status === 'running' && !waiting;
  const stalled = live && Boolean(state.deps.stalled && state.deps.stalled());
  const word = waiting ? 'Needs you' : stalled ? 'Waiting on the model' : BAR_WORDS[last.status] || 'Done';
  bar.classList.toggle('stalled', stalled);
  if ($('taskStateText').textContent !== word) $('taskStateText').textContent = word;
  const parts = [];
  // Plan updates live in the Task plan card; stats.steps leaves them out.
  const shownSteps = last.stats.steps;
  if (shownSteps) parts.push(shownSteps + ' step' + (shownSteps === 1 ? '' : 's'));
  if (last.stats.failed) parts.push(last.stats.failed + ' failed');
  if (last.files.length) parts.push(last.files.length + ' file' + (last.files.length === 1 ? '' : 's') + ' changed');
  if (last.durationMs) parts.push(dur(last.durationMs));
  const meta = parts.join(' · ') || 'No steps yet';
  if ($('taskMeta').textContent !== meta) $('taskMeta').textContent = meta;
}

function render() {
  if (!state.deps) return;
  const trace = currentTrace();
  state.trace = trace;
  renderBadge(trace);
  renderTaskBar(trace);
  // Keep ticking once a second while a step runs, so bars and clocks move.
  const running = trace.turns.some((turn) => turn.status === 'running');
  if (running && !state.ticker) state.ticker = setInterval(() => refreshActivity(), 1000);
  if (!running && state.ticker) { clearInterval(state.ticker); state.ticker = 0; }
  if (!visible()) return;
  renderSummary(trace);
  const list = $('activityTurns');
  const scroller = $('activityList');
  const empty = $('activityEmpty');
  empty.hidden = trace.turns.some((turn) => turn.steps.length || turn.status === 'running');
  // Finished turns with no steps: OASIS answered without using any tools.
  empty.textContent = trace.turns.length ? 'No steps yet: OASIS answered without reading files or running anything. Steps show up here when it does.' : EMPTY_HINT;
  // Filters, search and export have nothing to act on until there are steps.
  $('activityTools').hidden = !empty.hidden;
  const seenTurns = new Set();
  let anyShown = false;
  for (const [position, turn] of trace.turns.entries()) {
    const key = 'turn:' + turn.entryIndex;
    seenTurns.add(key);
    let node = turnEls.get(key);
    if (!node) { node = turnElement(key); turnEls.set(key, node); }
    // Older turns start folded; the latest stays open unless you fold it.
    const latest = position === trace.turns.length - 1;
    const folded = state.collapsed.has(key) || (!latest && !state.collapsed.has('open:' + key) && !state.query && state.filter === 'all');
    const shown = patchTurn(node, turn, { folded });
    node.hidden = !shown;
    anyShown ||= shown;
    if (node.parentNode !== list || list.children[position] !== node) list.insertBefore(node, list.children[position] || null);
  }
  for (const [key, node] of turnEls) if (!seenTurns.has(key)) { node.remove(); turnEls.delete(key); }
  $('activityNoMatch').hidden = anyShown || !empty.hidden;
  if (state.follow && running) scroller.scrollTop = scroller.scrollHeight;
}

function renderSummary(trace) {
  const box = $('activitySummary');
  const last = trace.turns.at(-1);
  if (!last) { box.hidden = true; return; }
  box.hidden = false;
  box.dataset.status = last.status;
  const agentSteps = last.stats.agentSteps || 0;
  const parts = [
    ['Steps', String(last.stats.steps + agentSteps), agentSteps ? agentSteps + ' by agents' : '', agentSteps ? last.stats.steps + ' by OASIS, ' + agentSteps + ' by its agents' : ''],
    ['Failed', String(last.stats.failed)],
    ['Files', String(last.files.length)],
    ['Time', dur(last.durationMs) || '–']
  ];
  // "7.2k / 41" did not fit a narrow panel and was cut off. Sent tokens are
  // the headline; received ones go on a second, smaller line.
  if (last.stats.agents) parts.splice(2, 0, ['Agents', String(last.stats.agents), last.stats.agentsRunning ? last.stats.agentsRunning + ' working' : last.stats.agentTokens ? compact(last.stats.agentTokens) + ' tok' : '', last.stats.agentTokens ? 'Its agents used ' + last.stats.agentTokens.toLocaleString() + ' tokens' : '']);
  if (last.stats.tokensIn || last.stats.tokensOut) parts.push(['Tokens', compact(last.stats.tokensIn), compact(last.stats.tokensOut) + ' out', (last.stats.tokensIn || 0).toLocaleString() + ' sent, ' + (last.stats.tokensOut || 0).toLocaleString() + ' received' + (last.stats.agentTokens ? '; agents used ' + last.stats.agentTokens.toLocaleString() + ' more' : '')]);
  const head = el('div', 'activity-summary-head');
  const dot = el('span', 'status-dot');
  dot.setAttribute('aria-hidden', 'true');
  const waiting = last.status === 'running' && last.steps.some((step) => step.outcome === 'running' && step.tool.waiting);
  box.dataset.status = waiting ? 'waiting' : last.status;
  head.append(dot, el('strong', '', waiting ? 'Needs you' : turnStatusLabel(last.status)), el('span', 'activity-summary-sub', 'Latest message · ' + trace.totals.turns + ' in this chat'));
  const stats = el('dl', 'activity-stats');
  for (const [label, value, sub, title] of parts) {
    const cell = el('div', 'activity-stat' + (label === 'Failed' && last.stats.failed ? ' bad' : ''));
    const dd = el('dd', '', value);
    if (sub) dd.appendChild(el('span', 'activity-stat-sub', sub));
    if (title) cell.title = title;
    cell.append(el('dt', '', label), dd);
    stats.appendChild(cell);
  }
  box.replaceChildren(head, ...(last.now && last.now.length ? [nowStrip(last.now)] : []), stats);
}

// Right now, one line per actor: OASIS itself and each agent at work.
function nowStrip(lines) {
  const strip = el('ul', 'activity-now');
  strip.setAttribute('aria-label', 'Happening now');
  const nowMs = Date.now();
  // Between steps the chat's status line knows more than the trace does
  // ("Retrying", "Rate limited", "Waiting for gpt-5"): say the same thing here.
  const live = typeof state.deps.liveLabel === 'function' ? String(state.deps.liveLabel() || '') : '';
  for (const raw of lines.slice(0, 8)) {
    const line = raw.thinking && !raw.agent && live && !/^(Thinking|Responding)$/.test(live) ? { ...raw, text: live } : raw;
    const li = el('li', 'activity-now-line' + (line.waiting ? ' waiting' : '') + (line.thinking ? ' thinking' : ''));
    if (line.agent) li.style.setProperty('--lane', 'var(--lane-' + (((line.agent - 1) % 6) + 1) + ')');
    const who = el('span', 'activity-now-who', line.agent ? String(line.agent) : '');
    who.setAttribute('aria-hidden', 'true');
    const text = el('span', 'activity-now-text');
    text.append(el('strong', '', line.agent ? line.who : 'OASIS'), document.createTextNode(' ' + line.text));
    text.title = (line.agent ? line.who : 'OASIS') + ': ' + line.text;
    li.append(who, text, el('span', 'activity-now-since', line.since ? dur(Math.max(0, nowMs - line.since)) : ''));
    strip.appendChild(li);
  }
  return strip;
}

function compact(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n || 0); }

function turnElement(key) {
  const section = el('section', 'trace-turn');
  section.dataset.key = key;
  const head = el('button', 'trace-turn-head');
  head.type = 'button';
  head.innerHTML = '<span class="trace-chev" aria-hidden="true"></span><span class="trace-turn-index"></span><span class="trace-turn-title"></span><span class="trace-pill"></span><span class="trace-turn-dur"></span>';
  head.addEventListener('click', () => {
    const open = section.classList.contains('folded');
    if (open) { state.collapsed.delete(key); state.collapsed.add('open:' + key); } else { state.collapsed.add(key); state.collapsed.delete('open:' + key); }
    render();
  });
  const body = el('div', 'trace-turn-body');
  const ruler = el('div', 'trace-ruler');
  ruler.setAttribute('aria-hidden', 'true');
  const model = el('div', 'trace-model');
  const rows = el('ol', 'trace-rows');
  const files = el('p', 'trace-files');
  const error = el('p', 'trace-error');
  body.append(ruler, model, rows, files, error);
  section.append(head, body);
  return section;
}

function patchTurn(section, turn, { folded }) {
  const head = section.querySelector('.trace-turn-head');
  head.querySelector('.trace-turn-index').textContent = '#' + turn.index;
  const title = turn.prompt.split('\n')[0].trim() || 'Conversation';
  head.querySelector('.trace-turn-title').textContent = title;
  head.title = turn.prompt.slice(0, 400);
  const pill = head.querySelector('.trace-pill');
  pill.textContent = turn.status === 'running' ? (turn.steps.some((step) => step.outcome === 'running' && step.tool.waiting) ? 'Needs you' : 'Working') : turn.status === 'issues' ? turn.stats.failed + ' failed' : turnStatusLabel(turn.status);
  pill.dataset.status = turn.status;
  head.querySelector('.trace-turn-dur').textContent = [turn.stats.steps + (turn.stats.steps === 1 ? ' step' : ' steps'), dur(turn.durationMs)].filter(Boolean).join(' · ');
  head.setAttribute('aria-expanded', String(!folded));
  section.classList.toggle('folded', folded);
  section.dataset.status = turn.status;
  const steps = turn.steps.filter((step) => matchStep(step, state));
  const filtering = state.filter !== 'all' || state.query.trim();
  if (filtering && !steps.length) return false;
  if (folded) return true;
  // Time ruler: 0, half and the end of the turn.
  const ruler = section.querySelector('.trace-ruler');
  const total = turn.durationMs || 0;
  const axis = el('span', 'trace-axis');
  axis.append(...(total ? [0, 1].map((f) => { const tick = el('span', '', f === 0 ? '0s' : dur(total * f)); tick.style.left = f * 100 + '%'; return tick; }) : []));
  ruler.replaceChildren(axis);
  ruler.hidden = !total;
  // Model lane: one thin bar per model request.
  const model = section.querySelector('.trace-model');
  model.hidden = !turn.model.length;
  const lane = el('span', 'trace-axis');
  lane.append(...turn.model.map((span) => {
    const bar = el('span', 'trace-model-bar');
    bar.style.left = span.offset + '%';
    bar.style.width = span.width + '%';
    bar.title = 'Model request ' + span.step + ': ' + dur(span.durationMs) + (span.ttftMs !== null ? ', first token after ' + dur(span.ttftMs) : '') + (span.inputTokens || span.outputTokens ? ', ' + span.inputTokens + ' in / ' + span.outputTokens + ' out' : '') + (span.toolCalls ? ', asked for ' + span.toolCalls + ' tool call' + (span.toolCalls === 1 ? '' : 's') : '');
    return bar;
  }));
  // How long the model took in all, so a slow turn says where its time went
  // ("11 model requests · 7m 58s" next to steps that took a second).
  const modelMs = turn.model.reduce((sum, span) => sum + (Number(span.durationMs) || 0), 0);
  const modelLabel = turn.model.length + (turn.model.length === 1 ? ' model request' : ' model requests') + (modelMs >= 1000 ? ' · ' + dur(modelMs) : '');
  model.replaceChildren(el('span', 'trace-lane-label', modelLabel), lane);
  const rows = section.querySelector('.trace-rows');
  const wanted = steps.map((step) => rowFor(turn, step));
  const keep = new Set(wanted);
  for (const child of [...rows.children]) if (!keep.has(child)) child.remove();
  wanted.forEach((row, index) => { if (rows.children[index] !== row) rows.insertBefore(row, rows.children[index] || null); });
  const files = section.querySelector('.trace-files');
  files.hidden = !turn.files.length;
  files.textContent = turn.files.length ? 'Changed ' + turn.files.join(', ') + (turn.stats.added || turn.stats.removed ? ' · +' + turn.stats.added + ' −' + turn.stats.removed : '') : '';
  const error = section.querySelector('.trace-error');
  error.hidden = !turn.error;
  error.textContent = turn.error ? turn.error.split('\n')[0] : '';
  return true;
}

function rowFor(turn, step) {
  const key = turn.entryIndex + ':' + (step.id || step.startedAt);
  let row = rowEls.get(key);
  if (!row) {
    row = el('li', 'trace-row');
    row.dataset.key = key;
    const button = el('button', 'trace-step');
    button.type = 'button';
    button.innerHTML = '<span class="trace-kind" aria-hidden="true"></span><span class="trace-label"></span><span class="trace-mid"><span class="trace-target"></span><span class="trace-lines"></span></span><span class="trace-track" aria-hidden="true"><i></i></span><span class="trace-dur"></span>';
    button.addEventListener('click', () => toggleRow(row));
    const detail = el('div', 'trace-detail');
    detail.hidden = true;
    row.append(button, detail);
    rowEls.set(key, row);
  }
  row._step = step;
  const cls = STATUS_CLASS[step.outcome] || 'ok';
  row.className = 'trace-row ' + cls + ' kind-' + step.kind;
  const button = row.firstChild;
  const kind = button.querySelector('.trace-kind');
  if (kind.dataset.kind !== step.kind) { kind.dataset.kind = step.kind; kind.innerHTML = state.deps.iconFor(step.kind); }
  button.querySelector('.trace-label').textContent = step.label;
  const target = step.target && !step.label.includes(step.target) ? step.target : '';
  button.querySelector('.trace-target').textContent = target;
  // Edits say how much they changed, as the chat's "+8 −1" does.
  const lines = button.querySelector('.trace-lines');
  if (lines) {
    lines.replaceChildren(...(step.lines ? [el('span', step.lines.added ? 'add' : 'zero', '+' + step.lines.added), el('span', step.lines.removed ? 'del' : 'zero', '−' + step.lines.removed)] : []));
    lines.hidden = !step.lines;
  }
  // The narrow panel cuts the label and target short ("List ..."): hover shows them whole.
  button.title = target ? step.label + ' ' + target : step.label;
  const bar = button.querySelector('.trace-track i');
  bar.style.left = step.offset + '%';
  bar.style.width = step.width + '%';
  // Waiting for your approval is drawn as a hatched lead-in and left out of the run time.
  // A task step's agents ran while one of them waited: its time is wall time.
  const waited = step.waitedMs >= 1000 && step.durationMs && !(step.agents && step.agents.length) ? step.waitedMs : 0;
  bar.style.setProperty('--wait', waited ? Math.round(waited / step.durationMs * 100) + '%' : '0%');
  const ran = step.durationMs === null ? null : step.durationMs - waited;
  const durEl = button.querySelector('.trace-dur');
  durEl.textContent = step.outcome === 'running' ? (step.tool.waiting ? 'waiting' : dur(ran) || '…') : dur(ran);
  durEl.title = waited ? 'Ran ' + (dur(ran) || '<0.1s') + ' after waiting ' + dur(waited) + ' for your approval' : '';
  button.setAttribute('aria-expanded', String(state.open.has(row.dataset.key)));
  button.setAttribute('aria-label', step.label + (target ? ', ' + target : '') + (step.lines ? ', ' + step.lines.added + ' lines added, ' + step.lines.removed + ' removed' : '') + ', ' + OUTCOME_TEXT[step.outcome] + (ran !== null ? ', ' + (dur(ran) || 'under 0.1 seconds') : '') + (waited ? ', waited ' + dur(waited) + ' for approval' : ''));
  renderLanes(row, step);
  if (state.open.has(row.dataset.key)) fillDetail(row, step);
  return row;
}

const LANE_WORDS = { running: 'Working', waiting: 'Needs you', ok: 'Done', failed: 'Failed', cancelled: 'Stopped' };

// The agents a task step started, one swimlane each on the turn's time axis.
// Open a lane to see that agent's own steps and the start of its report.
function renderLanes(row, step) {
  let box = row.querySelector(':scope > .trace-agents');
  if (!step.agents || !step.agents.length) { if (box) box.remove(); return; }
  if (!box) { box = el('ol', 'trace-agents'); box.setAttribute('aria-label', 'Agents'); row.insertBefore(box, row.lastChild); }
  const keep = [];
  for (const agent of step.agents) {
    const key = row.dataset.key + '/' + agent.id;
    let lane = box.querySelector(':scope > li[data-key="' + CSS.escape(key) + '"]');
    if (!lane) {
      lane = el('li', 'trace-lane');
      lane.dataset.key = key;
      const head = el('button', 'trace-lane-head');
      head.type = 'button';
      head.innerHTML = '<span class="trace-lane-badge" aria-hidden="true"></span><span class="trace-lane-text"><span class="trace-lane-name"></span><span class="trace-lane-now"></span></span><span class="trace-track" aria-hidden="true"><i></i></span><span class="trace-dur"></span>';
      head.addEventListener('click', () => { if (state.lanes.has(key)) state.lanes.delete(key); else state.lanes.add(key); render(); });
      const body = el('div', 'trace-lane-body');
      lane.append(head, body);
    }
    keep.push(lane);
    const open = state.lanes.has(key);
    lane.className = 'trace-lane ' + (agent.outcome === 'ok' ? 'ok' : agent.outcome === 'failed' ? 'fail' : agent.outcome === 'cancelled' ? 'skip' : 'running') + (agent.waiting ? ' waiting' : '') + (open ? ' open' : '');
    lane.style.setProperty('--lane', 'var(--lane-' + (((agent.index - 1) % 6) + 1) + ')');
    const head = lane.firstChild;
    head.querySelector('.trace-lane-badge').textContent = String(agent.index);
    head.querySelector('.trace-lane-name').textContent = agent.description;
    const current = agent.steps.filter((item) => item.outcome === 'running').at(-1);
    const facts = [LANE_WORDS[agent.outcome] || 'Working'];
    if (agent.waiting) facts[0] = 'Needs you';
    else if (current) facts.push(current.label);
    else if (agent.activity && agent.outcome === 'running') facts.push(agent.activity);
    // What its last step came to ("✓ exit 0 · 3 passed"), so a finished lane
    // says more than "Done".
    // A command's result says more than the file read after it.
    const briefed = agent.steps.filter((item) => item.brief);
    const lastBrief = !current && ((briefed.filter((item) => item.kind === 'shell').at(-1) || briefed.at(-1) || {}).brief);
    if (lastBrief && !agent.waiting) facts.push(lastBrief);
    if (agent.outcome !== 'running' && agent.stepCount) facts.push(agent.stepCount + (agent.stepCount === 1 ? ' step' : ' steps'));
    if (agent.tokens) facts.push(compact(agent.tokens) + ' tokens');
    if (agent.branch) facts.push('on branch ' + agent.branch);
    head.querySelector('.trace-lane-now').textContent = facts.join(' · ');
    head.title = agent.description + '\n' + facts.join(' · ');
    const bar = head.querySelector('.trace-track i');
    bar.style.left = (agent.offset || 0) + '%';
    bar.style.width = (agent.width || 0) + '%';
    head.querySelector('.trace-dur').textContent = agent.outcome === 'running' ? (dur(agent.durationMs) || '…') : dur(agent.durationMs);
    head.setAttribute('aria-expanded', String(open));
    head.setAttribute('aria-label', 'Agent ' + agent.index + ', ' + agent.description + ', ' + facts.join(', ') + (agent.durationMs ? ', ' + dur(agent.durationMs) : ''));
    const body = lane.lastChild;
    body.hidden = !open;
    if (open) fillLane(body, agent);
  }
  [...box.children].forEach((child) => { if (!keep.includes(child)) child.remove(); });
  keep.forEach((lane, index) => { if (box.children[index] !== lane) box.insertBefore(lane, box.children[index] || null); });
}

function fillLane(body, agent) {
  const stamp = agent.steps.map((item) => item.outcome + (item.endedAt || '') + (item.brief || '')).join(',') + '|' + agent.detail.length + '|' + agent.status;
  if (body.dataset.stamp === stamp) {
    // Only the clocks moved: patch the running bars in place.
    body.querySelectorAll('.trace-sub').forEach((li, index) => { const item = agent.steps[index]; if (!item) return; const i = li.querySelector('.trace-track i'); i.style.left = item.offset + '%'; i.style.width = item.width + '%'; li.querySelector('.trace-dur').textContent = item.outcome === 'running' ? dur(item.durationMs) || '…' : dur(item.durationMs); });
    return;
  }
  body.dataset.stamp = stamp;
  const list = el('ol', 'trace-subs');
  for (const item of agent.steps) {
    const li = el('li', 'trace-sub ' + (STATUS_CLASS[item.outcome] || 'ok'));
    const kind = el('span', 'trace-kind');
    kind.setAttribute('aria-hidden', 'true');
    kind.innerHTML = state.deps.iconFor(item.kind);
    const label = el('span', 'trace-label', item.label);
    if (item.brief) label.append(el('span', 'trace-brief', ' · ' + item.brief));
    label.title = item.label + (item.brief ? ' · ' + item.brief : '');
    const lines = el('span', 'trace-lines');
    if (item.lines) { lines.append(el('span', 'add', '+' + item.lines.added), el('span', 'del', '−' + item.lines.removed)); }
    const track = el('span', 'trace-track');
    track.setAttribute('aria-hidden', 'true');
    const i = document.createElement('i');
    i.style.left = item.offset + '%';
    i.style.width = item.width + '%';
    track.appendChild(i);
    li.append(kind, label, lines, track, el('span', 'trace-dur', item.outcome === 'running' ? dur(item.durationMs) || '…' : dur(item.durationMs)));
    list.appendChild(li);
  }
  const parts = [];
  if (!agent.steps.length) parts.push(el('p', 'trace-lane-empty', agent.outcome === 'running' ? 'Starting…' : 'No steps recorded.'));
  else parts.push(list);
  if (agent.detail && agent.outcome !== 'running') {
    const report = el('p', 'trace-lane-report' + (agent.branch ? ' branch' : ''), agent.detail);
    parts.push(report);
  }
  if (agent.budget) parts.push(el('p', 'trace-lane-budget', agent.budget));
  body.replaceChildren(...parts);
}

function fillDetail(row, step) {
  const detail = row.lastChild;
  // Refill only when the step changed (output arrived, it finished).
  const stamp = [step.outcome, step.tool.content ? step.tool.content.length : 0, step.tool.live ? step.tool.live.length : 0, step.tool.fullContent ? 1 : 0].join(':');
  detail.hidden = false;
  if (detail.dataset.stamp === stamp) return;
  detail.dataset.stamp = stamp;
  const box = el('div', 'inspect');
  state.deps.fillInspector(box, step.tool);
  const actions = el('div', 'trace-actions');
  const meta = el('span', 'trace-meta', [OUTCOME_TEXT[step.outcome], step.startedAt ? 'started ' + new Date(step.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '', step.name].filter(Boolean).join(' · '));
  const jump = el('button', 'btn ghost small', 'Show in chat');
  jump.type = 'button';
  jump.addEventListener('click', () => state.deps.showInChat(step.id));
  actions.append(meta, jump);
  // A step that did not work says why first, before its arguments.
  const why = ['failed', 'timed_out', 'blocked', 'declined'].includes(step.outcome) ? stepWhy(step.tool) : '';
  // When the Error box would only repeat that sentence, leave it out.
  const errorBox = why ? box.querySelector('.inspect-pre.output.failed') : null;
  if (errorBox && errorBox.parentElement !== box && repeatsWhy(errorBox.textContent, why)) errorBox.parentElement.remove();
  detail.replaceChildren(...[actions, why ? el('p', 'trace-why' + (STATUS_CLASS[step.outcome] === 'fail' ? ' fail' : ''), why) : null, box].filter(Boolean));
}

// True when an Error box says only what the "why" line above it says.
export function repeatsWhy(output, why) {
  return Boolean(why) && String(output || '').replace(/^This step failed:\s*/, '').trim() === why;
}

// The first line of a step's error ("old_string and new_string are identical"),
// from a JSON result's error or reason, or plain text output.
export function stepWhy(tool = {}) {
  const raw = String(tool.fullContent || tool.content || '');
  let text = raw;
  // The result may be JSON followed by notes on later lines.
  for (const candidate of [raw, raw.split('\n')[0]]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object') { text = String(value.error || value.reason || value.message || value.stderr || mcpErrorText(value) || ''); break; }
    } catch { /* not JSON */ }
  }
  const quoted = text === raw && /"(?:error|reason)":"((?:[^"\\]|\\.)*)"/.exec(raw);
  if (quoted) { try { text = JSON.parse('"' + quoted[1] + '"'); } catch { text = quoted[1]; } }
  const line = text.split('\n').map((part) => part.trim()).find(Boolean) || '';
  return line.length > 300 ? line.slice(0, 297) + '…' : line;
}

function toggleRow(row) {
  const key = row.dataset.key;
  if (state.open.has(key)) { state.open.delete(key); row.lastChild.hidden = true; row.firstChild.setAttribute('aria-expanded', 'false'); return; }
  state.open.add(key);
  row.firstChild.setAttribute('aria-expanded', 'true');
  fillDetail(row, row._step);
}

// Up and Down move between steps and turn headers; Home and End jump.
function onListKey(event) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = [...$('activityList').querySelectorAll('.trace-turn:not([hidden]) .trace-turn-head, .trace-turn:not([hidden]):not(.folded) .trace-step')];
  if (!items.length) return;
  event.preventDefault();
  const index = items.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : event.key === 'ArrowDown' ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1);
  items[next].focus();
}

// Open the Activity panel on one step (from the conversation).
export function focusStep(id) {
  if (!state.trace) state.trace = currentTrace();
  for (const turn of state.trace.turns) {
    const step = turn.steps.find((item) => item.id === id);
    if (!step) continue;
    const key = 'turn:' + turn.entryIndex;
    state.collapsed.delete(key);
    state.collapsed.add('open:' + key);
    state.filter = 'all';
    state.query = '';
    $('activitySearch').value = '';
    for (const button of $('activityFilters').children) button.setAttribute('aria-checked', String(button.dataset.filter === 'all'));
    const rowKey = turn.entryIndex + ':' + (step.id || step.startedAt);
    state.open.add(rowKey);
    state.follow = false;
    render();
    const row = rowEls.get(rowKey);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1200);
      row.firstChild.focus({ preventScroll: true });
    }
    return true;
  }
  return false;
}

// A new chat: forget open rows and folds.
export function resetActivity() {
  state.open.clear();
  state.collapsed.clear();
  state.follow = true;
  for (const node of turnEls.values()) node.remove();
  turnEls.clear();
  rowEls.clear();
  refreshActivity();
}
