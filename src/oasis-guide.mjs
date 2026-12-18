// oasis_guide: lets the agent look itself up instead of guessing.
//
// Weaker models often answer "can you do X?" or "how do I set up Y in OASIS?"
// from imagination: they invent flags, deny tools they have, or forget that a
// deferred tool exists. This tool answers from the running session (version,
// model, loaded and deferred tools, skills, MCP servers) and from the guides in
// docs/, the CLI help and the slash-command table, so the answer is real.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEBSITE = 'https://fahthiz.github.io/oasis/';
const MAX_RESULT_CHARS = 9000;

export const OASIS_GUIDE_DEFINITION = {
  type: 'function',
  function: {
    name: 'oasis_guide',
    description: 'Look up OASIS itself: what you are, which model and tools you have right now (including tools that load on demand), skills, MCP servers, CLI commands, slash commands and the user guides. Use it whenever the user asks what you can do, how OASIS works, or how to configure or use a feature, instead of guessing.',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'What to look up, e.g. "overview", "tools", "commands", "mcp servers", "routines", "fallback models", "gateways telegram". Default: overview.' },
        doc: { type: 'string', description: 'Read one guide by name, e.g. CONFIGURATION or USER-GUIDE. Use the list from the overview.' },
        section: { type: 'string', description: 'With doc: return only the section whose heading contains this text.' }
      },
      required: [],
      additionalProperties: false
    }
  }
};

let versionCache = null;
export function oasisVersion(root = PACKAGE_ROOT) {
  if (versionCache && root === PACKAGE_ROOT) return versionCache;
  let version = 'unknown';
  try { version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version || version; } catch { /* not installed from a package */ }
  if (root === PACKAGE_ROOT) versionCache = version;
  return version;
}

function firstSentence(text, limit = 140) {
  let line = String(text || '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/)[0];
  if (line.length > limit) line = line.slice(0, limit - 1).replace(/\s+\S*$/, '') + '…';
  return line;
}

// Guides in docs/ when running from a clone; npm installs leave docs/ out, so
// answers then point to the same pages on the website.
export function listGuides(docsDir = path.join(PACKAGE_ROOT, 'docs')) {
  if (!existsSync(docsDir)) return [];
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), prefix + entry.name + '/');
      else if (entry.name.endsWith('.md')) {
        const file = path.join(dir, entry.name);
        const text = readFileSync(file, 'utf8');
        const title = (/^#\s+(.+)$/m.exec(text) || [])[1] || entry.name;
        out.push({ name: prefix + entry.name.replace(/\.md$/, ''), title: title.trim(), file, text });
      }
    }
  };
  walk(docsDir, '');
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function guideUrl(name) {
  const page = name.toUpperCase() === 'README' ? 'index' : name.toLowerCase().replace(/[/_]/g, '-');
  return WEBSITE + 'docs/' + page + '.html';
}

// Splits Markdown into heading sections (## and ###), keeping fenced code intact.
export function guideSections(text) {
  const sections = [];
  let current = { heading: '', level: 1, lines: [] };
  let fenced = false;
  for (const line of String(text).split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = !fenced && /^(#{1,3})\s+(.+)$/.exec(line);
    if (match) {
      if (current.lines.join('').trim()) sections.push({ ...current, body: current.lines.join('\n').trim() });
      current = { heading: match[2].trim(), level: match[1].length, lines: [line] };
    } else current.lines.push(line);
  }
  if (current.lines.join('').trim()) sections.push({ ...current, body: current.lines.join('\n').trim() });
  return sections;
}

const STOP = new Set(['a', 'an', 'the', 'to', 'in', 'of', 'and', 'or', 'how', 'do', 'i', 'can', 'you', 'is', 'it', 'for', 'with', 'what', 'my', 'use', 'set', 'up', 'on', 'oasis', 'does', 'are']);
export function terms(query) {
  return [...new Set(String(query || '').toLowerCase().split(/[^a-z0-9_.-]+/).filter((word) => word.length > 1 && !STOP.has(word)))];
}

function score(text, words, headingWeight = 0, heading = '') {
  const body = text.toLowerCase();
  const head = heading.toLowerCase();
  let total = 0;
  for (const word of words) {
    const stem = word.length > 4 ? word.replace(/(?:ing|es|s)$/, '') : word;
    let hits = 0; let at = body.indexOf(stem);
    while (at >= 0 && hits < 8) { hits++; at = body.indexOf(stem, at + stem.length); }
    if (!hits) continue;
    total += 1 + Math.log2(1 + hits) + (head.includes(stem) ? headingWeight : 0);
  }
  return total;
}

function clip(text, limit) {
  const value = String(text);
  return value.length <= limit ? value : value.slice(0, limit).replace(/\s+\S*$/, '') + '\n[…shortened; narrow the topic, or read one section with oasis_guide doc and section]';
}

export function searchGuides(query, guides = listGuides(), { limit = 4 } = {}) {
  const words = terms(query);
  if (!words.length) return [];
  const hits = [];
  for (const guide of guides) {
    for (const section of guideSections(guide.text)) {
      const value = score(section.body, words, 3, section.heading);
      // Every word should appear somewhere; partial matches rank lower.
      const matched = words.filter((word) => section.body.toLowerCase().includes(word.length > 4 ? word.replace(/(?:ing|es|s)$/, '') : word)).length;
      if (value > 0) hits.push({ guide: guide.name, heading: section.heading, score: value * (matched / words.length), body: section.body });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function toolLine(tool) {
  const fn = tool && tool.function ? tool.function : tool;
  return '- ' + fn.name + ': ' + firstSentence(fn.description, 120);
}

export async function cliCommandLines(query = '') {
  let lines = [];
  try { lines = (await import('./cli-help.mjs')).helpText().split('\n').filter((line) => /^\s{2}oasis\b/.test(line)).map((line) => line.trim()); } catch { /* help unavailable */ }
  const words = terms(query);
  return words.length ? lines.filter((line) => words.some((word) => line.toLowerCase().includes(word))) : lines;
}

export async function slashCommandLines(query = '') {
  let entries = [];
  try { entries = Object.entries((await import('./slash.mjs')).BUILTIN_COMMANDS); } catch { /* not available in this build */ }
  const words = terms(query);
  const lines = entries.map(([name, text]) => '/' + name + ': ' + firstSentence(text, 110));
  return words.length ? lines.filter((line) => words.some((word) => line.toLowerCase().includes(word))) : lines;
}

// A map of the running session: identity, model and every tool it can reach.
export function sessionSnapshot(session = {}) {
  const config = session.config || {};
  const loaded = (session.toolDefinitions || []).map((tool) => tool.function || tool);
  const deferred = session.deferredTools ? [...session.deferredTools.values()].map((tool) => tool.function || tool) : [];
  const mcpServers = session.mcpClients ? [...session.mcpClients.keys()] : [];
  const skills = String(session.skillDescriptions || '').split('\n').map((line) => (/^- ([^\s:]+)/.exec(line) || [])[1]).filter(Boolean);
  return {
    version: oasisVersion(),
    model: config.model || '',
    provider: config.modelProvider || config.provider || config.apiStyle || '',
    baseUrl: config.baseUrl ? String(config.baseUrl).replace(/\/\/[^/@]*@/, '//') : '',
    keyless: Boolean(config.keyless),
    fallbackModel: session.fallbackModel || '',
    permissionMode: session.permissions && session.permissions.mode || session.permissionMode || '',
    workspace: session.root || '',
    loaded,
    deferred,
    mcpServers,
    mcpFailures: (session.mcpFailures || []).map((item) => item.name),
    skills,
    agents: session.agents ? Object.keys(session.agents) : []
  };
}

function overviewText(snapshot, guides) {
  const lines = [
    'You are OASIS ' + snapshot.version + ', an open-source, model-agnostic agent runtime. The model proposes; the runtime runs tools behind permission checks and checks results before a task counts as done.',
    '',
    'Right now:',
    '- Model: ' + (snapshot.model || 'not configured') + (snapshot.provider ? ' via ' + snapshot.provider : '') + (snapshot.keyless ? ' (free, no key)' : ''),
    ...(snapshot.fallbackModel ? ['- Fallback model: ' + snapshot.fallbackModel] : []),
    ...(snapshot.permissionMode ? ['- Permission mode: ' + snapshot.permissionMode] : []),
    ...(snapshot.workspace ? ['- Workspace: ' + snapshot.workspace] : []),
    '',
    'Tools you can call now (' + snapshot.loaded.length + '):',
    ...snapshot.loaded.map(toolLine),
    ''
  ];
  if (snapshot.deferred.length) {
    lines.push('Tools that load on first use (' + snapshot.deferred.length + '; call them directly or load them with tool_search):');
    lines.push(snapshot.deferred.map((tool) => tool.name).join(', '), '');
  }
  if (snapshot.mcpServers.length || snapshot.mcpFailures.length) lines.push('MCP servers: ' + (snapshot.mcpServers.join(', ') || 'none connected') + (snapshot.mcpFailures.length ? ' (failed: ' + snapshot.mcpFailures.join(', ') + ')' : ''), '');
  if (snapshot.skills.length) lines.push('Skills (load_skill NAME): ' + snapshot.skills.join(', '), '');
  if (snapshot.agents.length) lines.push('Subagent types (task subagent_type): ' + snapshot.agents.join(', '), '');
  lines.push(
    'Interfaces: terminal (oasis), one-shot runs (oasis -p), browser workspace (oasis web), desktop app, editors over ACP and the VS Code extension, chat gateways (Telegram, Slack, Discord and more), GitHub Actions, the Node SDK, MCP server mode and A2A.',
    '',
    'More: oasis_guide topic "commands" (CLI), topic "slash" (/commands), topic "tools", or any question such as "fallback models" or "telegram gateway". Read a whole guide with doc.',
    'Guides: ' + (guides.length ? guides.map((guide) => guide.name).join(', ') : 'not installed with this copy; see ' + WEBSITE + 'docs/'),
    'Website and playground: ' + WEBSITE
  );
  return lines.join('\n');
}

export async function runOasisGuide(session, args = {}) {
  const guides = listGuides();
  const snapshot = sessionSnapshot(session);
  if (args.doc) {
    const wanted = String(args.doc).replace(/\.md$/i, '').replace(/^docs\//i, '').toLowerCase();
    const guide = guides.find((item) => item.name.toLowerCase() === wanted) || guides.find((item) => item.name.toLowerCase().includes(wanted) || item.title.toLowerCase().includes(wanted));
    if (!guide && !guides.length) return { error: 'The guides are not installed with this copy of OASIS.', url: guideUrl(wanted.toUpperCase()), website: WEBSITE + 'docs/' };
    if (!guide) return { error: 'No guide named ' + args.doc + '.', guides: guides.map((item) => item.name), website: WEBSITE + 'docs/' };
    if (args.section) {
      const needle = String(args.section).toLowerCase();
      const sections = guideSections(guide.text);
      const index = sections.findIndex((item) => item.heading.toLowerCase().includes(needle));
      if (index < 0) return { guide: guide.name, error: 'No section matching ' + args.section + '.', sections: sections.map((item) => item.heading).filter(Boolean) };
      // Include subsections that belong to the heading.
      const parts = [sections[index].body];
      for (let i = index + 1; i < sections.length && sections[i].level > sections[index].level; i++) parts.push(sections[i].body);
      return { guide: guide.name, section: sections[index].heading, url: guideUrl(guide.name), text: clip(parts.join('\n\n'), MAX_RESULT_CHARS) };
    }
    const headings = guideSections(guide.text).map((item) => item.heading).filter(Boolean);
    return { guide: guide.name, title: guide.title, url: guideUrl(guide.name), ...(guide.text.length > MAX_RESULT_CHARS ? { sections: headings } : {}), text: clip(guide.text, MAX_RESULT_CHARS) };
  }
  const topic = String(args.topic || 'overview').trim();
  const lower = topic.toLowerCase();
  if (!lower || /^(overview|about|yourself|self|you|help|capabilities|what can you do)$/.test(lower)) return { text: overviewText(snapshot, guides) };
  if (/^(tools?|tool list|my tools)$/.test(lower)) {
    return { text: clip(['Tools you can call now:', ...snapshot.loaded.map(toolLine), '', 'Load on first use:', ...snapshot.deferred.map(toolLine)].join('\n'), MAX_RESULT_CHARS) };
  }
  if (/^(commands?|cli|cli commands)$/.test(lower)) return { text: clip('Run these in a terminal (tell the user; do not claim you ran them unless a tool did). Ask with a topic such as "gateway" to narrow the list.\n' + (await cliCommandLines()).join('\n'), MAX_RESULT_CHARS) };
  if (/^(slash|slash commands|\/commands?)$/.test(lower)) return { text: clip('Slash commands the user types in a session:\n' + (await slashCommandLines()).join('\n'), MAX_RESULT_CHARS) };

  const words = terms(topic);
  const tools = [...snapshot.loaded, ...snapshot.deferred].filter((tool) => words.some((word) => (tool.name + ' ' + tool.description).toLowerCase().includes(word)))
    .slice(0, 8).map((tool) => toolLine(tool) + (snapshot.deferred.includes(tool) ? ' (loads on first use)' : ''));
  const commands = (await cliCommandLines(topic)).slice(0, 8);
  const slash = (await slashCommandLines(topic)).slice(0, 6);
  const hits = searchGuides(topic, guides, { limit: 3 });
  const parts = [];
  if (tools.length) parts.push('Matching tools:\n' + tools.join('\n'));
  if (commands.length) parts.push('Matching CLI commands:\n' + commands.join('\n'));
  if (slash.length) parts.push('Matching slash commands:\n' + slash.map((line) => line).join('\n'));
  let budget = MAX_RESULT_CHARS - parts.join('\n\n').length;
  for (const hit of hits) {
    if (budget < 400) break;
    const block = 'From ' + hit.guide + (hit.heading ? ' › ' + hit.heading : '') + ' (' + guideUrl(hit.guide) + '):\n' + clip(hit.body, Math.min(3500, budget - 200));
    parts.push(block);
    budget -= block.length;
  }
  if (!parts.length) return { text: 'Nothing in the OASIS guides, tools or commands matches "' + topic + '". Say so plainly instead of guessing; the user can check ' + WEBSITE + 'docs/.', guides: guides.map((guide) => guide.name) };
  return { text: parts.join('\n\n') };
}
