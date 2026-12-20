// Auto memory: durable notes the agent keeps across sessions.
//
// Ideas borrowed from two open-source projects:
// - OpenViking (volcengine/OpenViking): memory is a plain filesystem of Markdown
//   files grouped by category, with tiered loading. Each memory has a one-line
//   abstract (L0) that goes into the system prompt index, and a full body (L2)
//   that is read only when relevant.
// - agentmemory (rohitg00/agentmemory): BM25 recall of relevant memories for each
//   prompt under a token budget, secret and <private> redaction before anything
//   is written, deduplication by merging near-identical memories, and
//   strengthening memories that keep being recalled.
//
// Layout (all local, human-editable):
//   <config>/memory/user/<category>/<slug>.md        across all projects
//   <config>/memory/projects/<key>/<category>/<slug>.md  one workspace
//   each directory also gets MEMORY.md, a generated index of abstracts.
import { createHash } from 'node:crypto';
import { splitFrontMatter } from './frontmatter.mjs';
import { redactAuditValue } from './tool-kernel.mjs';
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { getConfigDirectory } from './config.mjs';
import MiniSearch from 'minisearch';
import stemmer from 'wink-porter2-stemmer';
import { replaceFileDurably } from './atomic-write.mjs';
import { beliefConflict } from './claim-conflict.mjs';

const MEMORY_CATEGORIES = ['preferences', 'project', 'decisions', 'lessons', 'people', 'reference'];

// What kind of knowledge a memory is, separate from where it is filed. The
// kinds are not interchangeable, so they are recalled differently:
//
//   instruction  how the user wants things done; holds until the user revises it
//   decision     a choice and its reason; worth revisiting as things change
//   fact         a claim about the project or the world; can be checked and go stale
//   procedure    how to do something (commands, steps); can stop working
//   experience   a lesson from what happened; context for judgement, not a rule
//   hypothesis   a belief not yet established; never recalled as fact, and
//                verifying it current with memory_verify promotes it to a fact
//   reference    a pointer to where something lives
//
// A hypothesis never supersedes or revises a fact, an instruction or a decision.
export const MEMORY_KINDS = Object.freeze(['instruction', 'decision', 'fact', 'procedure', 'experience', 'hypothesis', 'reference']);
const CATEGORY_KIND = { preferences: 'instruction', decisions: 'decision', lessons: 'experience', people: 'fact', reference: 'reference', project: 'fact' };
const HEDGE = /\b(?:might|may be|maybe|possibly|perhaps|probably|likely|unlikely|suspect(?:ed)?|hypothes[ie]s|unconfirmed|not (?:yet )?(?:verified|confirmed)|seems? to|appears? to|could be|i think|we think|guess)\b/i;
const PROCEDURE = /(?:^|\n)\s*(?:\d+[.)]|[-*])\s+\S|\b(?:to \w+(?: \w+){0,4}, (?:run|use|call|open|set)|steps?:|run `|then run|first run)\b/i;

/** The kind a memory is: the one given, or inferred from its category and wording. */
export function memoryKind(input = {}) {
  const given = String(input.kind || '').toLowerCase();
  if (MEMORY_KINDS.includes(given)) return given;
  const base = CATEGORY_KIND[input.category] || 'fact';
  const text = String(input.content || input.description || '');
  if ((base === 'fact' || base === 'experience') && HEDGE.test(text)) return 'hypothesis';
  if (base === 'fact' && PROCEDURE.test(text)) return 'procedure';
  return base;
}

// Instructions hold until revised; age alone does not make them stale.
// Decisions, facts, procedures, lessons and references are worth rechecking
// after the freshness window: circumstances change.
const STANDING_KINDS = new Set(['instruction']);
const KIND_HEADINGS = { instruction: 'Instructions', decision: 'Decisions', fact: 'Facts', procedure: 'Procedures', experience: 'Lessons', hypothesis: 'Hypotheses (not established)', reference: 'References' };
const MAX_MEMORIES = 500;
function memoryLimit(env = process.env) { return Math.min(MAX_MEMORIES, Math.max(5, Number(env.OASIS_MEMORY_LIMIT) || MAX_MEMORIES)); }
const MAX_BODY = 8000;
const INDEX_BUDGET_CHARS = 8000; // about 2000 tokens, the agentmemory default budget
const RECALL_BUDGET_CHARS = 4000;
const MAX_REVISIONS = 12;
const MAX_CONFLICTS = 5;

function parseRevisions(value) {
  if (!value) return [];
  try {
    const list = JSON.parse(String(value));
    return Array.isArray(list) ? list.filter((item) => item && typeof item === 'object' && typeof item.was === 'string').slice(-MAX_REVISIONS).map((item) => ({
      at: String(item.at || ''), was: String(item.was).slice(0, 400), now: String(item.now || '').slice(0, 400), reason: String(item.reason || '').slice(0, 200),
      ...(item.source ? { source: String(item.source).slice(0, 120) } : {}), ...(item.evidence ? { evidence: String(item.evidence).slice(0, 300) } : {})
    })) : [];
  } catch { return []; }
}

export function autoMemoryEnabled(settings = {}, env = process.env) {
  if (/^(0|false|off|no)$/i.test(String(env.OASIS_AUTO_MEMORY || ''))) return false;
  if (settings && settings.autoMemory === false) return false;
  return true;
}

// One project memory per repository, as in Claude Code: every subfolder and
// every git worktree of a repository shares it. Outside git, the folder
// itself is the project. Purely file-based (no git process).
export function memoryProjectRoot(root) {
  let dir = path.resolve(root);
  for (let i = 0; i < 64; i++) {
    const dotGit = path.join(dir, '.git');
    let info = null;
    try { info = statSync(dotGit); } catch { /* keep walking */ }
    if (info && info.isDirectory()) return dir;
    if (info && info.isFile()) {
      // A worktree or submodule: ".git" holds "gitdir: <main>/.git/worktrees/<name>".
      try {
        const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
        const gitdir = target ? path.resolve(dir, target[1].trim()) : '';
        const worktrees = gitdir.split(path.sep).lastIndexOf('worktrees');
        if (worktrees > 0 && path.basename(gitdir.split(path.sep).slice(0, worktrees).join(path.sep)) === '.git') return path.dirname(gitdir.split(path.sep).slice(0, worktrees).join(path.sep));
      } catch { /* treat as a normal folder */ }
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(root);
}

const projectKey = (dir) => createHash('sha256').update(dir).digest('hex').slice(0, 20);

export function memoryRoots(root, env = process.env) {
  const base = path.join(getConfigDirectory(env), 'memory');
  const repo = memoryProjectRoot(root);
  const project = path.join(base, 'projects', projectKey(repo));
  // Memory saved before this change was keyed by the exact folder; keep using
  // it if that is all there is, so nothing seems to be forgotten.
  const legacy = path.join(base, 'projects', projectKey(path.resolve(root)));
  if (legacy !== project && !existsSync(project) && existsSync(legacy)) return { user: path.join(base, 'user'), project: legacy };
  return { user: path.join(base, 'user'), project };
}

// ---------- privacy ----------
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAQ\.[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b(Bearer)\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\b((?:api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*)["']?[^\s"']{6,}/gi,
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@]+@/gi
];

export function redactSecrets(text) {
  let out = String(text || '').replace(/<private>[\s\S]*?<\/private>/gi, '[private]');
  out = String(redactAuditValue(out));
  let redacted = out !== String(text || '');
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix) => {
      redacted = true;
      return typeof prefix === 'string' && prefix && match.startsWith(prefix) ? prefix + '[redacted]' + (match.endsWith('@') ? '@' : '') : '[redacted]';
    });
  }
  return { text: out, redacted };
}

// ---------- files ----------
function slugify(name) {
  const slug = String(name || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return slug || 'memory-' + Date.now().toString(36);
}

function oneLine(text, max = 200) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function serialize(memory) {
  const meta = {
    name: memory.name,
    description: memory.description,
    category: memory.category,
    ...(memory.kind ? { kind: memory.kind } : {}),
    created: memory.created,
    updated: memory.updated,
    recalls: memory.recalls || 0,
    ...(memory.lastRecalled ? { lastRecalled: memory.lastRecalled } : {}),
    ...(memory.source ? { source: memory.source } : {}),
    ...(memory.verifiedAt ? { verifiedAt: memory.verifiedAt } : {}),
    ...(memory.verificationStatus ? { verificationStatus: memory.verificationStatus } : {}),
    ...(memory.verificationNote ? { verificationNote: memory.verificationNote } : {}),
    ...(memory.evidence ? { evidence: memory.evidence } : {}),
    ...(memory.supersedes && memory.supersedes.length ? { supersedes: memory.supersedes.join(' ') } : {}),
    ...(memory.supersededBy ? { supersededBy: memory.supersededBy } : {}),
    ...(memory.revisions && memory.revisions.length ? { revisions: JSON.stringify(memory.revisions.slice(-MAX_REVISIONS)) } : {})
  };
  const header = Object.entries(meta).map(([key, value]) => key + ': ' + (typeof value === 'number' ? value : JSON.stringify(String(value)))).join('\n');
  return '---\n' + header + '\n---\n' + String(memory.content || '').trim() + '\n';
}

function parse(source, file, scope) {
  const { data, body } = splitFrontMatter(source);
  const meta = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === null || typeof value === 'object') continue;
    meta[key] = key === 'recalls' && /^\d+$/.test(String(value)) ? Number(value) : String(value);
  }
  const content = body.trim();
  const category = MEMORY_CATEGORIES.includes(meta.category) ? meta.category : path.basename(path.dirname(file));
  return {
    name: meta.name || path.basename(file, '.md'),
    description: meta.description || oneLine(content, 160),
    category,
    // Notes saved before kinds existed get their category's kind; their
    // wording is not reinterpreted.
    kind: MEMORY_KINDS.includes(meta.kind) ? meta.kind : (CATEGORY_KIND[category] || 'fact'),
    created: meta.created || null,
    updated: meta.updated || meta.created || null,
    recalls: Number(meta.recalls) || 0,
    lastRecalled: meta.lastRecalled || null,
    source: meta.source || null,
    verifiedAt: meta.verifiedAt || null,
    verificationStatus: ['current', 'outdated', 'uncertain', 'unverified'].includes(meta.verificationStatus) ? meta.verificationStatus : 'unverified',
    verificationNote: meta.verificationNote || null,
    evidence: meta.evidence || null,
    supersedes: meta.supersedes ? String(meta.supersedes).split(/\s+/).filter(Boolean).slice(0, 10) : [],
    supersededBy: meta.supersededBy || null,
    revisions: parseRevisions(meta.revisions),
    content,
    scope,
    file,
    id: scope + ':' + category + '/' + path.basename(file, '.md')
  };
}

export async function listMemories(root, { env = process.env, scope = null } = {}) {
  const roots = memoryRoots(root, env);
  const all = [];
  for (const [name, dir] of Object.entries(roots)) {
    if (scope && scope !== name) continue;
    for (const category of MEMORY_CATEGORIES) {
      let entries = [];
      try { entries = await readdir(path.join(dir, category)); } catch { continue; }
      for (const entry of entries.filter((item) => item.endsWith('.md')).sort()) {
        const file = path.join(dir, category, entry);
        try {
          const info = await stat(file);
          if (!info.isFile() || info.size > 64 * 1024) continue;
          all.push(parse(await readFile(file, 'utf8'), file, name));
        } catch {}
        if (all.length >= MAX_MEMORIES * 2) return all;
      }
    }
  }
  return all;
}

async function atomicWrite(file, text) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await replaceFileDurably(file, text, { mode: 0o600 });
}

async function writeIndex(root, scope, env) {
  const dir = memoryRoots(root, env)[scope];
  const memories = await listMemories(root, { env, scope });
  if (!memories.length) { await rm(path.join(dir, 'MEMORY.md'), { force: true }).catch(() => {}); return; }
  const lines = ['# OASIS ' + scope + ' memory', '', 'Generated index. Edit or delete the files next to it; the index rebuilds on the next save.', ''];
  for (const category of MEMORY_CATEGORIES) {
    const group = memories.filter((memory) => memory.category === category);
    if (!group.length) continue;
    lines.push('## ' + category, '');
    for (const memory of group) lines.push('- [' + memory.name + '](' + category + '/' + path.basename(memory.file) + '): ' + memory.description);
    lines.push('');
  }
  await atomicWrite(path.join(dir, 'MEMORY.md'), lines.join('\n'));
}

// ---------- search (MiniSearch BM25+, Porter2 stemming) ----------
const STOP = new Set('a an and are as at be by for from has have i in is it its of on or that the this to was we were will with you your our not do does use using'.split(' '));

// The Porter2 stemmer's suffix regexes backtrack quadratically on long input
// (16,000 letters take over a second), and a pasted blob or minified line is
// one "word". The longest dictionary words have 45 letters, so longer tokens
// are kept verbatim; they still match themselves exactly.
const MAX_STEM_LENGTH = 48;

export function tokenize(text) {
  return (String(text || '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [])
    .filter((word) => word.length > 1 && !STOP.has(word))
    .map((word) => word.length <= MAX_STEM_LENGTH && /^[a-z]+$/.test(word) ? stemmer(word) : word);
}

export function rankMemories(memories, query, { limit = 5 } = {}) {
  const queryTerms = [...new Set(tokenize(query))];
  if (!queryTerms.length || !memories.length) return [];
  // Name and abstract weigh double: they are the curated summary.
  const index = new MiniSearch({ fields: ['name', 'description', 'content'], tokenize, processTerm: (term) => term });
  index.addAll(memories.map((memory, id) => ({ id, name: memory.name || '', description: memory.description || '', content: memory.content || '' })));
  const now = Date.now();
  return index.search(queryTerms.join(' '), { tokenize: (text) => text.split(' '), boost: { name: 2, description: 2 }, prefix: (term) => term.length >= 4, combineWith: 'OR' }).map((hit) => {
    const memory = memories[hit.id];
    // Gentle boosts: recently updated and frequently recalled memories rank higher.
    const updated = Date.parse(memory.updated || '') || 0;
    const ageDays = updated ? (now - updated) / 86400000 : 365;
    return { memory, score: hit.score * (1 + 0.2 * Math.exp(-ageDays / 30) + Math.min(0.2, 0.02 * (memory.recalls || 0))) };
  }).filter((item) => item.score > 0).sort((a, b2) => b2.score - a.score).slice(0, limit);
}

function similarity(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const term of left) if (right.has(term)) shared += 1;
  return shared / (left.size + right.size - shared);
}

// ---------- write ----------
const TIME_SENSITIVE_CATEGORIES = new Set(['project', 'decisions', 'lessons', 'reference']);
const MEMORY_STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

export function memoryFreshness(memory, now = Date.now()) {
  const category = String(memory && memory.category || '');
  if (!TIME_SENSITIVE_CATEGORIES.has(category)) return 'personal';
  // An instruction holds until it is revised, wherever it is filed.
  if (memory && STANDING_KINDS.has(memory.kind) && !['outdated', 'uncertain'].includes(memory.verificationStatus)) return 'personal';
  const status = String(memory && memory.verificationStatus || 'unverified');
  if (status === 'outdated') return 'outdated';
  if (status === 'uncertain') return 'uncertain';
  const updated = Date.parse(memory && memory.updated || '');
  const verified = Date.parse(memory && memory.verifiedAt || '');
  if (status === 'current' && Number.isFinite(verified) && Number.isFinite(updated) && verified >= updated) {
    return now - verified > MEMORY_STALE_AFTER_MS ? 'stale' : 'current';
  }
  if (Number.isFinite(updated) && now - updated > MEMORY_STALE_AFTER_MS) return 'stale';
  return 'unverified';
}

export async function verifyMemory(root, id, { status, evidence, env = process.env } = {}) {
  const memory = await findMemory(root, id, { env });
  if (!memory) throw new Error('No memory matches ' + id + '.');
  const normalized = String(status || '').trim().toLowerCase();
  if (!['current', 'outdated', 'uncertain'].includes(normalized)) {
    throw new Error('Memory verification status must be current, outdated, or uncertain.');
  }
  const note = oneLine(redactSecrets(evidence).text, 500);
  if (!note) throw new Error('Provide concise evidence for the verification decision.');
  const verifiedAt = new Date().toISOString();
  // A hypothesis checked and found true becomes a fact; found false, it
  // stays a hypothesis, refuted. Either way the history says so.
  const promoted = memory.kind === 'hypothesis' && normalized === 'current';
  const revisions = memory.kind === 'hypothesis' && normalized !== 'uncertain'
    ? [...(memory.revisions || []), { at: verifiedAt, was: oneLine(memory.content, 400), now: oneLine(memory.content, 400), reason: promoted ? 'hypothesis confirmed' : 'hypothesis refuted', evidence: note.slice(0, 300) }].slice(-MAX_REVISIONS)
    : memory.revisions;
  const updated = { ...memory, verifiedAt, verificationStatus: normalized, verificationNote: note, revisions, ...(promoted ? { kind: 'fact' } : {}) };
  await atomicWrite(memory.file, serialize(updated));
  return {
    id: memory.id,
    status: normalized,
    kind: updated.kind,
    ...(promoted ? { promoted: 'hypothesis confirmed: now a fact' } : {}),
    verifiedAt,
    evidence: note,
    freshness: memoryFreshness(updated)
  };
}

// ---------- belief revision ----------
// A note that contradicts what a memory says is a revision, not an addition.
// Appending it would leave both beliefs in one note ("the test command is npm
// test ... the test command is pnpm vitest"), and saving it under another name
// would leave the old one recalled next to the new. Instead:
//
//   same memory     the contradicted statements are replaced and kept in the
//                   memory's revision history (what it was, what it is now,
//                   why, from which session, on what evidence)
//   other memory    the old one is marked outdated and superseded by the new
//                   one, so it leaves the index and recall says what replaced it
//   entrenched      a memory verified current with memory_verify is not
//                   overturned by a bare assertion: without evidence (or
//                   replace=true) the save is refused, or the new memory is
//                   kept as uncertain next to it, and the agent is told to check
//   flip-flop       a revision back to a belief that was itself revised away is
//                   marked uncertain: the evidence keeps changing, verify it
//
// Conflicts are found sentence by sentence with src/claim-conflict.mjs:
// different figures or versions, negation, opposite words, and the same slot
// ("X is", "uses", "prefers") given a different value.

function statements(text) {
  return String(text || '').split(/(?<=[.!?])\s+|\n+/)
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter((line) => line.length >= 6 && !line.startsWith('#')).slice(0, 60);
}

/** Statements of a saved note that a new note contradicts: [{ was, now, reason, kind }]. */
export function beliefConflicts(oldText, newText) {
  const out = [];
  const fresh = statements(newText);
  for (const was of statements(oldText)) {
    if (fresh.includes(was)) continue;
    for (const now of fresh) {
      const conflict = beliefConflict(was, now);
      if (conflict) { out.push({ was, now, reason: conflict.reason, kind: conflict.kind }); break; }
    }
    if (out.length >= MAX_CONFLICTS) break;
  }
  return out;
}

/** Verified current (memory_verify) and not changed since: it takes evidence to overturn. */
function entrenched(memory) {
  if (!memory || memory.verificationStatus !== 'current') return false;
  const verified = Date.parse(memory.verifiedAt || '');
  const updated = Date.parse(memory.updated || '');
  return Number.isFinite(verified) && (!Number.isFinite(updated) || verified >= updated);
}

function removeStatement(content, statement) {
  const out = [];
  for (const line of String(content || '').split('\n')) {
    if (!line.includes(statement)) { out.push(line); continue; }
    const rest = line.replace(statement, '').replace(/\s{2,}/g, ' ');
    if (rest.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '').trim()) out.push(rest.trimEnd());
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const sameStatement = (a, b) => String(a || '').toLowerCase().replace(/\W+/g, ' ').trim() === String(b || '').toLowerCase().replace(/\W+/g, ' ').trim();

function verifiedOn(memory) {
  return String(memory.verifiedAt || '').slice(0, 10) || 'an earlier session';
}

export async function saveMemory(root, input = {}, { env = process.env, source = null } = {}) {
  const scope = input.scope === 'user' ? 'user' : 'project';
  const category = MEMORY_CATEGORIES.includes(input.category) ? input.category : (scope === 'user' ? 'preferences' : 'project');
  const name = oneLine(redactSecrets(input.name).text, 80);
  const description = oneLine(redactSecrets(input.description || input.content).text, 200);
  const cleaned = redactSecrets(String(input.content || input.description || '').slice(0, MAX_BODY));
  const evidence = oneLine(redactSecrets(input.evidence).text, 300) || null;
  const kind = memoryKind({ kind: input.kind, category, content: input.content || input.description });
  if (!name) throw new Error('A memory needs a short name.');
  if (!cleaned.text.trim()) throw new Error('A memory needs content.');
  const existing = await listMemories(root, { env, scope });
  const now = new Date().toISOString();
  const slug = slugify(name);
  const text = cleaned.text.trim();
  // Merge into an existing memory with the same name, or one that says nearly the same thing.
  let target = existing.find((memory) => path.basename(memory.file, '.md') === slug && memory.category === category)
    || existing.find((memory) => slugify(memory.name) === slug)
    || existing.find((memory) => similarity(memory.name + ' ' + memory.description, name + ' ' + description) >= 0.75);
  if (target) {
    const conflicts = input.replace ? [] : beliefConflicts(target.content, text);
    if (conflicts.length && entrenched(target) && !evidence) {
      return { action: 'conflict', id: target.id, file: target.file, redacted: cleaned.redacted, conflicts, entrenched: { verified: verifiedOn(target), evidence: target.verificationNote || null } };
    }
    // A hypothesis does not rewrite what is held as fact, instruction or decision.
    if (conflicts.length && kind === 'hypothesis' && target.kind !== 'hypothesis') {
      return { action: 'conflict', id: target.id, file: target.file, redacted: cleaned.redacted, conflicts, hypothesis: { against: target.kind } };
    }
    let body;
    if (conflicts.length) {
      let kept = target.content;
      for (const conflict of conflicts) kept = removeStatement(kept, conflict.was);
      body = !kept ? text : kept.includes(text) ? kept : (kept + '\n\n' + text).slice(-MAX_BODY);
    } else {
      body = target.content.includes(text) ? target.content
        : input.replace ? text
        : similarity(target.content, cleaned.text) >= 0.85 ? text
        : (target.content + '\n\n' + text).slice(-MAX_BODY);
    }
    if (body === target.content && (!input.description || description === target.description) && (!evidence || evidence === target.evidence)) return { action: 'unchanged', id: target.id, file: target.file, redacted: cleaned.redacted };
    const contentChanged = body !== target.content;
    const revisions = [...(target.revisions || [])];
    const flipped = conflicts.filter((conflict) => revisions.some((revision) => sameStatement(revision.was, conflict.now)));
    for (const conflict of conflicts) revisions.push({ at: now, was: conflict.was.slice(0, 400), now: conflict.now.slice(0, 400), reason: conflict.reason, ...(source ? { source } : {}), ...(evidence ? { evidence } : {}) });
    if (input.replace && contentChanged) revisions.push({ at: now, was: oneLine(target.content, 400), now: oneLine(body, 400), reason: 'replaced', ...(source ? { source } : {}), ...(evidence ? { evidence } : {}) });
    const merged = {
      ...target,
      description: input.description ? description : conflicts.length && conflicts.some((conflict) => target.description.includes(conflict.was.replace(/[.!?]$/, ''))) ? description : target.description,
      content: body,
      updated: now,
      source: source || target.source,
      evidence: evidence || (contentChanged ? null : target.evidence),
      revisions: revisions.slice(-MAX_REVISIONS),
      // An explicit kind wins; otherwise a merge keeps the note's kind.
      kind: MEMORY_KINDS.includes(String(input.kind || '').toLowerCase()) ? kind : target.kind,
      ...(contentChanged ? { verifiedAt: null, verificationStatus: 'unverified', verificationNote: null } : {}),
      ...(flipped.length ? { verificationStatus: 'uncertain', verificationNote: oneLine('This belief has gone back and forth: "' + flipped[0].now + '" was revised away before and is now back. Verify it against current evidence.', 500) } : {})
    };
    await atomicWrite(target.file, serialize(merged));
    await writeIndex(root, scope, env);
    return { action: 'updated', id: target.id, file: target.file, redacted: cleaned.redacted, ...(conflicts.length ? { revised: conflicts.map(({ was, now: is, reason }) => ({ was, now: is, reason })) } : {}), ...(flipped.length ? { flipflop: true } : {}) };
  }
  // A new memory that contradicts others: supersede them, unless they are
  // entrenched and this one comes without evidence.
  const rivals = rankMemories(existing.filter((memory) => memoryFreshness(memory) !== 'outdated'), name + ' ' + description + ' ' + text, { limit: 8 })
    .map(({ memory }) => ({ memory, conflicts: beliefConflicts(memory.content, text) }))
    .filter((item) => item.conflicts.length);
  const held = rivals.filter((item) => (entrenched(item.memory) && !evidence) || (kind === 'hypothesis' && item.memory.kind !== 'hypothesis'));
  const superseded = rivals.filter((item) => !held.includes(item));
  // Bounded memory (as in Hermes): a full store consolidates instead of
  // refusing. The least valuable note (outdated first, then stale and never
  // recalled) moves to .archive/, where it stays readable and restorable.
  let archived = null;
  if (existing.length >= memoryLimit(env)) {
    const victim = leastValuableMemory(existing.filter((memory) => !superseded.some((item) => item.memory === memory)));
    if (!victim) throw new Error('This memory store has ' + memoryLimit(env) + ' memories. Delete outdated ones first (oasis memory forget).');
    archived = await archiveMemory(root, victim, env);
  }
  const dir = path.join(memoryRoots(root, env)[scope], category);
  let file = path.join(dir, slug + '.md');
  for (let n = 2; await stat(file).then(() => true, () => false); n += 1) file = path.join(dir, slug + '-' + n + '.md');
  const id = scope + ':' + category + '/' + path.basename(file, '.md');
  const heldNote = held.length ? oneLine('Contradicts ' + held.map((item) => item.memory.id + (entrenched(item.memory) ? ' (verified current on ' + verifiedOn(item.memory) + ': ' : ' (a ' + item.memory.kind + ': ') + item.conflicts[0].reason + ')').join('; ') + '. Check which is right and mark the wrong one outdated with memory_verify.', 500) : null;
  await atomicWrite(file, serialize({ name, description, category, kind, created: now, updated: now, recalls: 0, source, evidence, verificationStatus: held.length ? 'uncertain' : 'unverified', verificationNote: heldNote, supersedes: superseded.map((item) => item.memory.id), content: cleaned.text }));
  for (const { memory, conflicts } of superseded) {
    const note = oneLine('Superseded by ' + id + ' on ' + now.slice(0, 10) + ': "' + conflicts[0].was + '" is now "' + conflicts[0].now + '" (' + conflicts[0].reason + ')' + (evidence ? '; evidence: ' + evidence : '') + '.', 500);
    try { await atomicWrite(memory.file, serialize({ ...memory, verificationStatus: 'outdated', verifiedAt: now, verificationNote: note, supersededBy: id })); } catch {}
  }
  await writeIndex(root, scope, env);
  return {
    action: 'created', id, kind, file, redacted: cleaned.redacted, ...(archived ? { archived } : {}),
    ...(superseded.length ? { superseded: superseded.map(({ memory, conflicts }) => ({ id: memory.id, was: conflicts[0].was, now: conflicts[0].now, reason: conflicts[0].reason })) } : {}),
    ...(held.length ? { contested: held.map(({ memory, conflicts }) => ({ id: memory.id, kind: memory.kind, verified: entrenched(memory) ? verifiedOn(memory) : null, was: conflicts[0].was, reason: conflicts[0].reason })) } : {})
  };
}

// How much a memory is worth keeping in a bounded store and in the prompt
// index: recalled, verified and recent notes rank high; outdated ones lowest.
function memoryValue(memory, now = Date.now()) {
  const freshness = memoryFreshness(memory, now);
  if (freshness === 'outdated') return -1000;
  const updated = Date.parse(memory && memory.updated || '') || 0;
  const ageDays = updated ? Math.max(0, (now - updated) / 86_400_000) : 365;
  let value = Math.min(40, 4 * (Number(memory && memory.recalls) || 0)) - Math.min(60, ageDays / 6);
  if (freshness === 'current') value += 15;
  if (freshness === 'stale') value -= 10;
  if (freshness === 'uncertain') value -= 5;
  if (memory && memory.scope === 'user') value += 5;
  return value;
}

function leastValuableMemory(memories, now = Date.now()) {
  let worst = null;
  let worstValue = Infinity;
  for (const memory of memories) {
    const value = memoryValue(memory, now);
    if (value < worstValue) { worst = memory; worstValue = value; }
  }
  return worst;
}

async function archiveMemory(root, memory, env) {
  const base = memoryRoots(root, env)[memory.scope];
  const target = path.join(base, '.archive', memory.category, path.basename(memory.file));
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await rename(memory.file, target);
  await writeIndex(root, memory.scope, env);
  return memory.id;
}

export async function findMemory(root, id, { env = process.env } = {}) {
  const memories = await listMemories(root, { env });
  const wanted = String(id || '').trim();
  return memories.find((memory) => memory.id === wanted)
    || memories.find((memory) => memory.id.endsWith(':' + wanted) || memory.id.endsWith('/' + wanted))
    || memories.find((memory) => memory.name.toLowerCase() === wanted.toLowerCase())
    || null;
}

export async function deleteMemory(root, id, { env = process.env } = {}) {
  const memory = await findMemory(root, id, { env });
  if (!memory) throw new Error('No memory matches ' + id + '. Use oasis memory list to see ids.');
  await rm(memory.file, { force: true });
  await writeIndex(root, memory.scope, env);
  return { deleted: memory.id, file: memory.file };
}

async function markRecalled(memories) {
  const now = new Date().toISOString();
  for (const memory of memories) {
    try { await atomicWrite(memory.file, serialize({ ...memory, recalls: (memory.recalls || 0) + 1, lastRecalled: now })); } catch {}
  }
}

// ---------- prompt integration ----------
// L0: the index of abstracts that goes into the system prompt.
export async function memoryIndexPrompt(root, { env = process.env, budget = INDEX_BUDGET_CHARS, compact = false } = {}) {
  const memories = await listMemories(root, { env });
  // Small windows get the one-sentence version of the same policy.
  const intro = compact ? 'Auto memory: save lasting preferences, corrections, decisions and non-obvious project facts with memory_save (never secrets or one-off details); look them up with memory_search, and verify a memory against the code before relying on it.' : [
    'Auto memory: memory_save (name, content; scope "user" for preferences that apply to every project) keeps notes for later sessions; memory_search finds them.',
    'Save preferences and corrections, decisions with their reason, non-obvious project facts and lessons from fixes that took several attempts; never secrets, one-off details or what the code already shows.',
    'Memories can be outdated: check them against the code before relying on them, and record what you found with memory_verify.'
  ].join(' ');
  if (!memories.length) return intro + '\nNo memories saved yet.';
  // Outdated notes stay searchable but leave the index; the rest are listed
  // most valuable first, so a tight budget drops the least useful ones.
  const now = Date.now();
  const outdated = memories.filter((memory) => memoryFreshness(memory, now) === 'outdated').length;
  const sorted = memories.filter((memory) => memoryFreshness(memory, now) !== 'outdated')
    .sort((a, b) => (b.scope === 'user') - (a.scope === 'user') || memoryValue(b, now) - memoryValue(a, now) || String(b.updated).localeCompare(String(a.updated)));
  // Grouped by kind, so a hypothesis is never read as an instruction or fact.
  // Budget is spent in value order across groups.
  const chosen = new Set();
  let used = 0;
  let omitted = outdated;
  const lineOf = (memory) => '- ' + memory.id + ' (' + memory.name + '): ' + memory.description;
  for (const memory of sorted) {
    const line = lineOf(memory);
    if (used + line.length > budget) { omitted += 1; continue; }
    chosen.add(memory);
    used += line.length + 1;
  }
  const lines = [];
  const kinds = new Set(sorted.filter((memory) => chosen.has(memory)).map((memory) => memory.kind || 'fact'));
  for (const kind of MEMORY_KINDS) {
    if (!kinds.has(kind)) continue;
    if (kinds.size > 1 || kind === 'hypothesis') lines.push(KIND_HEADINGS[kind] + ':');
    for (const memory of sorted) if (chosen.has(memory) && (memory.kind || 'fact') === kind) lines.push(lineOf(memory));
  }
  return intro + '\nSaved memories (one-line abstracts; read the full note with memory_search or memory_read when relevant):\n' + lines.join('\n') + (omitted ? '\n(' + omitted + ' more not shown; search for them with memory_search)' : '');
}

// L2: full bodies of the few memories most relevant to this prompt.
export async function recallForPrompt(root, prompt, { env = process.env, limit = 3, budget = RECALL_BUDGET_CHARS, exclude = new Set() } = {}) {
  if (String(prompt || '').trim().length < 8) return { text: '', ids: [] };
  const memories = (await listMemories(root, { env })).filter((memory) => !exclude.has(memory.id));
  const ranked = rankMemories(memories, prompt, { limit: limit * 2 });
  if (!ranked.length) return { text: '', ids: [] };
  const top = ranked[0].score;
  const chosen = ranked.filter((item) => item.score >= Math.max(0.2, top * 0.45)).slice(0, limit);
  if (!chosen.length) return { text: '', ids: [] };
  const per = Math.floor(budget / chosen.length);
  const blocks = chosen.map(({ memory }) => {
    const freshness = memoryFreshness(memory);
    const verification = memory.verifiedAt ? ' verified="' + String(memory.verifiedAt).slice(0, 10) + '"' : '';
    const note = (memory.verificationNote ? '\nVerification evidence: ' + memory.verificationNote : '') + (memory.evidence ? '\nEvidence when saved: ' + memory.evidence : '')
      + (memory.revisions && memory.revisions.length ? '\nRevised ' + memory.revisions.slice(-2).map((item) => String(item.at).slice(0, 10) + ': was "' + item.was.slice(0, 160) + '" (' + item.reason + ')').join('; ') : '');
    const staleWarning = ['stale', 'outdated', 'uncertain', 'unverified'].includes(freshness)
      ? '\nFreshness: ' + freshness + '. Verify against current evidence before relying on this note.'
      : '';
    const kindNote = memory.kind === 'hypothesis' ? '\nNot established: this is a hypothesis, not a fact. Test it before relying on it.'
      : memory.kind === 'experience' ? '\nA lesson from earlier work: context for judgement, not a rule.' : '';
    return '<memory id="' + memory.id + '" kind="' + (memory.kind || 'fact') + '" updated="' + String(memory.updated || '').slice(0, 10) + '" freshness="' + freshness + '"' + verification + '>\n' +
      memory.name + ': ' + (memory.content.length > per ? memory.content.slice(0, per) + '\n[truncated; memory_read ' + memory.id + ' for the rest]' : memory.content) +
      note + kindNote + staleWarning + '\n</memory>';
  });
  await markRecalled(chosen.map((item) => item.memory));
  return { text: '<recalled-memories note="Saved notes that may be relevant. They can be outdated; check against the code.">\n' + blocks.join('\n') + '\n</recalled-memories>', ids: chosen.map((item) => item.memory.id) };
}

// ---------- tools ----------
export const MEMORY_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'memory_save',
      description: 'Save or update a durable memory that later sessions will see (a preference, decision, project fact, or lesson). Near-duplicates are merged automatically; secrets are redacted. A note that contradicts a saved memory revises it: the old statement is replaced and kept in its history, or the other memory is marked superseded. A memory verified current is not overturned without evidence. Use replace=true to rewrite a memory that is wrong. from_finding saves a checked finding from the shared knowledge board with its provenance.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short title, e.g. "Test command" or "Prefers tabs"' },
          description: { type: 'string', description: 'One-line abstract shown in every future system prompt' },
          content: { type: 'string', description: 'The full note: the fact, and why it matters or how to apply it' },
          category: { type: 'string', enum: MEMORY_CATEGORIES },
          kind: { type: 'string', enum: MEMORY_KINDS, description: 'What kind of knowledge it is: instruction (how the user wants things done), decision, fact, procedure (how to do something), experience (a lesson), hypothesis (not yet established; never recalled as fact), reference. Inferred from category and wording when omitted' },
          scope: { type: 'string', enum: ['project', 'user'], description: 'project (default) or user for every project' },
          replace: { type: 'boolean', description: 'Replace the body instead of appending to it' },
          evidence: { type: 'string', description: 'What shows this is true: a file and line, a command and its result, a URL (max 300 characters). Needed to overturn a memory that was verified current' },
          from_finding: { type: 'string', description: 'Id (k_N) of a knowledge board finding to save; content defaults to the finding and its sources become the evidence' }
        },
        required: ['name'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_search',
      description: 'Search saved memories (keyword ranking) and return the best matches with their full text. Read-only.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, kind: { type: 'string', enum: MEMORY_KINDS, description: 'Only memories of this kind' }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'], additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_read',
      description: 'Read one memory by id (for example project:decisions/use-postgres) or name. Read-only.',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_verify',
      description: 'Record that you checked a saved memory against current evidence. Use current only when the claim was actually verified; use outdated when contradicted and uncertain when evidence is incomplete. Include a short evidence reference such as a file path, line range, or check result.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['current', 'outdated', 'uncertain'] },
          evidence: { type: 'string', description: 'Short evidence reference (max 500 characters)' }
        },
        required: ['id', 'status', 'evidence'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_delete',
      description: 'Delete a memory that is wrong or no longer useful.',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false }
    }
  }
];

// ---------- write approval (Hermes-style memory.write_approval) ----------
// "memoryWriteApproval": "ask" shows each model-initiated memory_save / memory_delete
// for approval; "queue" stores them as pending until /memory approve. User commands
// (/memory add, imports) are never gated.
export function memoryWriteApproval(settings = {}, env = process.env) {
  const fromEnv = String(env.OASIS_MEMORY_WRITE_APPROVAL || '').toLowerCase();
  if (['ask', 'queue', 'off'].includes(fromEnv)) return fromEnv;
  const value = String(settings && settings.memoryWriteApproval || '').toLowerCase();
  return ['ask', 'queue'].includes(value) ? value : 'off';
}

function pendingDir(env) { return path.join(getConfigDirectory(env), 'memory', 'pending'); }

async function queueMemoryWrite(root, op, args, { env = process.env, source = null } = {}) {
  const dir = pendingDir(env);
  await mkdir(dir, { recursive: true });
  const id = Date.now().toString(36) + '-' + createHash('sha256').update(JSON.stringify([op, args, Math.random()])).digest('hex').slice(0, 6);
  const clean = op === 'save' ? { ...args, content: redactSecrets(String(args.content || args.description || '').slice(0, MAX_BODY)).text } : { id: String(args.id || '') };
  await atomicWrite(path.join(dir, id + '.json'), JSON.stringify({ id, op, args: clean, root: path.resolve(root), source, created: new Date().toISOString() }, null, 2) + '\n');
  return id;
}

export async function listPendingMemoryWrites(root, { env = process.env, all = false } = {}) {
  let names = [];
  try { names = (await readdir(pendingDir(env))).filter((name) => name.endsWith('.json')).sort(); } catch { return []; }
  const items = [];
  for (const name of names) {
    try {
      const item = JSON.parse(await readFile(path.join(pendingDir(env), name), 'utf8'));
      if (all || item.root === path.resolve(root) || (item.op === 'save' && item.args.scope === 'user')) items.push(item);
    } catch {}
  }
  return items;
}

export function describeMemoryWrite(item) {
  if (item.op === 'delete') return 'delete memory ' + item.args.id;
  const a = item.args;
  return 'save ' + (a.scope === 'user' ? 'user' : 'project') + ' memory "' + oneLine(a.name, 80) + '"' + (a.category ? ' [' + a.category + ']' : '') + ': ' + oneLine(a.content || a.description, 300);
}

export async function resolvePendingMemoryWrite(root, id, approve, { env = process.env } = {}) {
  const items = await listPendingMemoryWrites(root, { env });
  const chosen = id === 'all' ? items : items.filter((item) => item.id === id || item.id.startsWith(String(id)));
  if (!chosen.length) throw new Error('No pending memory write matches ' + id + '. See /memory pending.');
  const results = [];
  for (const item of chosen) {
    let outcome = 'rejected';
    if (approve) {
      const done = item.op === 'delete' ? await deleteMemory(item.root, item.args.id, { env }) : await saveMemory(item.root, item.args, { env, source: item.source });
      outcome = item.op === 'delete' ? 'deleted ' + done.deleted : done.action + ' ' + done.id;
    }
    await rm(path.join(pendingDir(env), item.id + '.json'), { force: true });
    results.push({ id: item.id, outcome });
  }
  return results;
}

async function gateMemoryWrite(op, args, { root, env, session, approval, autoApprove }) {
  const mode = memoryWriteApproval(session && session.settings || {}, env);
  if (mode === 'off') return null;
  const source = session && session.sessionId || null;
  const item = { op, args: op === 'save' ? { ...args, content: redactSecrets(String(args.content || args.description || '')).text } : args };
  if (mode === 'ask' && typeof approval === 'function') {
    const ok = await approval('Allow the agent to ' + describeMemoryWrite(item) + '?\nMemories are loaded into future sessions. Turn this prompt off with "memoryWriteApproval": "off".', true);
    if (ok) return null;
    return { approved: false, message: 'The user did not approve this memory write. Do not retry it; continue the task.' };
  }
  // "queue", or "ask" without anyone to ask (headless, gateways without buttons).
  const id = await queueMemoryWrite(root, op, args, { env, source });
  return { queued: true, pending_id: id, message: 'Memory write queued for the user to review (/memory pending, /memory approve ' + id + '). Continue the task; do not assume it was saved.' };
}

function beliefFields(memory, revisions) {
  return {
    ...(memory.evidence ? { evidence: memory.evidence } : {}),
    ...(memory.supersedes && memory.supersedes.length ? { supersedes: memory.supersedes } : {}),
    ...(memory.supersededBy ? { superseded_by: memory.supersededBy } : {}),
    ...(memory.revisions && memory.revisions.length ? { revisions: memory.revisions.slice(-revisions) } : {})
  };
}

function saveNote(saved) {
  const notes = [];
  if (saved.redacted) notes.push('Secrets or <private> text were redacted before saving.');
  if (saved.action === 'conflict' && saved.hypothesis) notes.push('Not saved: this hypothesis contradicts ' + saved.id + ', a ' + saved.hypothesis.against + ': ' + saved.conflicts.map((item) => '"' + item.was + '" vs "' + item.now + '"').join('; ') + '. A hypothesis does not overwrite it. Save it under its own name, or test it and, if it holds, save it as a fact with evidence.');
  else if (saved.action === 'conflict') notes.push('Not saved: this contradicts ' + saved.id + ', which was verified current on ' + saved.entrenched.verified + (saved.entrenched.evidence ? ' (' + saved.entrenched.evidence + ')' : '') + ': ' + saved.conflicts.map((item) => '"' + item.was + '" vs "' + item.now + '"').join('; ') + '. Check which is right. If the memory is wrong, save again with evidence (what shows the new statement is true) or mark it outdated with memory_verify.');
  if (saved.revised) notes.push('Revised ' + saved.id + ': ' + saved.revised.map((item) => '"' + item.was + '" became "' + item.now + '" (' + item.reason + ')').join('; ') + '. The old statement is kept in its revision history.');
  if (saved.flipflop) notes.push('This reverses an earlier revision, so the memory is marked uncertain: verify it before relying on it.');
  if (saved.superseded) notes.push('Superseded ' + saved.superseded.map((item) => item.id + ' ("' + item.was + '", ' + item.reason + ')').join(', ') + ': marked outdated and linked to the new memory.');
  if (saved.contested) notes.push('Saved as uncertain: it contradicts ' + saved.contested.map((item) => item.id + (item.verified ? ' (verified current on ' + item.verified : ' (a ' + item.kind) + ', ' + item.reason + ')').join(', ') + '. Check which is right and memory_verify the wrong one as outdated; pass evidence to supersede a verified memory.');
  return notes.length ? notes.join(' ') : undefined;
}

// memory_save from a knowledge board finding: the finding's text and, when
// the runtime grounded it, its sources and corroboration as the evidence. A
// retracted or still-contested finding is not memory material yet.
async function fromFinding(args, session) {
  const id = String(args.from_finding || '').trim();
  const board = session && session.knowledgeBoard;
  const entry = board && Array.isArray(board.entries) ? board.entries.find((item) => item.id === id) : null;
  if (!entry) throw new Error('Unknown finding ' + id + ' on this session\'s knowledge board. knowledge_search lists the ids.');
  if (entry.retracted) throw new Error(id + ' was retracted; it is not something to remember.');
  const { contestsOf } = await import('./knowledge-board.mjs');
  const contests = contestsOf(board, entry);
  if (contests.length) throw new Error(id + ' is contested by ' + contests.map((item) => item.id).join(', ') + '. Resolve the dispute (retract the wrong side) before saving it.');
  const provenance = 'knowledge board ' + id + ' by ' + entry.author + ' (' + entry.status + (entry.corroboratedBy.length ? ', corroborated by ' + entry.corroboratedBy.map((item) => item.author).join(', ') : '') + (Number.isInteger(entry.independent) ? ', ' + entry.independent + ' independent source' + (entry.independent === 1 ? '' : 's') : '') + ')' + (entry.sources.length ? ': ' + entry.sources.slice(0, 3).join(' ') : '');
  return {
    ...args,
    content: String(args.content || '').trim() || entry.claim + (entry.detail ? '\n\n' + entry.detail : '') + (entry.sources.length ? '\n\nSources: ' + entry.sources.join(' ') : ''),
    ...(entry.status === 'grounded' && !args.evidence ? { evidence: provenance } : {})
  };
}

export async function runMemoryTool(name, args = {}, { root, env = process.env, session = null, approval = null, autoApprove = false } = {}) {
  if (name === 'memory_save' && args.from_finding) args = await fromFinding(args, session);
  if (name === 'memory_save' && !String(args.content || args.description || '').trim()) throw new Error('A memory needs content (or from_finding).');
  if (name === 'memory_save' || name === 'memory_delete') {
    const gated = await gateMemoryWrite(name === 'memory_save' ? 'save' : 'delete', args, { root, env, session, approval, autoApprove });
    if (gated) return gated;
  }
  if (name === 'memory_save') {
    const saved = await saveMemory(root, args, { env, source: session && session.sessionId || null });
    // A memory saved from a finding follows it: if the finding is later retracted, the memory is revised.
    if (args.from_finding && saved && saved.id && session && session.knowledgeBoard) {
      try { const { linkMemoryToFinding } = await import('./knowledge-board.mjs'); linkMemoryToFinding(session.knowledgeBoard, String(args.from_finding).trim(), saved.id, { root, env }); } catch {}
    }
    // A memory that restates claims from this session follows them too: a
    // page that later changes or a check that later fails revises it
    // (src/claim-ledger.mjs). Restating a claim the evidence did not back is
    // allowed, but said.
    let claimNote = '';
    let linkedClaims = [];
    if (saved && saved.id && session && Array.isArray(session.claimLog) && session.claimLog.length) {
      try {
        const { linkMemoryToClaims } = await import('./claim-ledger.mjs');
        linkedClaims = linkMemoryToClaims(session, saved.id, { content: String(args.content || args.description || ''), evidence: String(args.evidence || '') });
        const weak = session.claimLog.filter((claim) => linkedClaims.includes(claim.id) && ['unverified', 'contradicted', 'stale'].includes(claim.status));
        if (weak.length) claimNote = ' It restates ' + weak.map((claim) => claim.id + ' (' + claim.status + ')').join(', ') + ' from this session; save it as verified only once the evidence backs it.';
      } catch {}
    }
    const note = [saveNote(saved), claimNote.trim()].filter(Boolean).join(' ');
    return { ...saved, ...(linkedClaims.length ? { claims: linkedClaims } : {}), note: note || undefined };
  }
  if (name === 'memory_search') {
    const pool = (await listMemories(root, { env })).filter((memory) => !args.kind || memory.kind === args.kind);
    const ranked = rankMemories(pool, args.query, { limit: Math.min(20, Number(args.limit) || 5) });
    return { results: ranked.map(({ memory, score }) => ({
      id: memory.id, name: memory.name, kind: memory.kind, description: memory.description, updated: memory.updated,
      freshness: memoryFreshness(memory), verified_at: memory.verifiedAt || null,
      verification_status: memory.verificationStatus || 'unverified', verification_note: memory.verificationNote || null,
      source: memory.source || null, ...beliefFields(memory, 3), score: Math.round(score * 100) / 100, content: memory.content.slice(0, 3000)
    })) };
  }
  if (name === 'memory_read') {
    const memory = await findMemory(root, args.id, { env });
    if (!memory) throw new Error('No memory matches ' + args.id + '.');
    return {
      id: memory.id, name: memory.name, description: memory.description, category: memory.category, kind: memory.kind,
      updated: memory.updated, freshness: memoryFreshness(memory), verified_at: memory.verifiedAt || null,
      verification_status: memory.verificationStatus || 'unverified', verification_note: memory.verificationNote || null,
      source: memory.source || null, ...beliefFields(memory, MAX_REVISIONS), content: memory.content
    };
  }
  if (name === 'memory_verify') return await verifyMemory(root, args.id, { status: args.status, evidence: args.evidence, env });
  if (name === 'memory_delete') return await deleteMemory(root, args.id, { env });
  throw new Error('Unknown memory tool: ' + name);
}
