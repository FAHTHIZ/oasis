import test from 'node:test';
import assert from 'node:assert/strict';
import { runOasisGuide, listGuides, guideSections, searchGuides, guideUrl, terms } from '../src/oasis-guide.mjs';
import { SESSION_TOOL_NAMES, SESSION_READ_ONLY_TOOLS } from '../src/session-tools.mjs';
import { systemPrompt, compactSystemPrompt } from '../src/system-prompt.mjs';

const session = {
  config: { model: 'kilo-auto/free', modelProvider: 'kilo', keyless: true },
  toolDefinitions: [{ function: { name: 'read_file', description: 'Read a workspace file. Long detail.' } }],
  deferredTools: new Map([['git_push', { function: { name: 'git_push', description: 'Push the current branch.' } }]]),
  skillDescriptions: '- pdf: Read and fill PDFs.\n- docx: Word files.',
  root: '/work'
};

test('oasis_guide is a read-only session tool and both prompts point to it', () => {
  assert.ok(SESSION_TOOL_NAMES.has('oasis_guide'));
  assert.ok(SESSION_READ_ONLY_TOOLS.includes('oasis_guide'));
  assert.match(systemPrompt('/w', '', '', ''), /call oasis_guide/);
  assert.match(compactSystemPrompt('/w', '', '', ''), /call oasis_guide/);
});

test('the overview reports the live model, loaded and on-demand tools, and skills', async () => {
  const { text } = await runOasisGuide(session, {});
  assert.match(text, /You are OASIS \d+\.\d+\.\d+/);
  assert.match(text, /Model: kilo-auto\/free via kilo \(free, no key\)/);
  assert.match(text, /- read_file: Read a workspace file\./);
  assert.match(text, /load on first use[\s\S]*git_push/);
  assert.match(text, /Skills \(load_skill NAME\): pdf, docx/);
});

test('topics search tools, CLI commands and the shipped guides', async () => {
  const { text } = await runOasisGuide(session, { topic: 'telegram gateway' });
  assert.match(text, /oasis gateway telegram/);
  const fallback = await runOasisGuide(session, { topic: 'fallback check' });
  assert.match(fallback.text, /oasis fallback check/);
  const push = await runOasisGuide(session, { topic: 'push branch' });
  assert.match(push.text, /git_push: .*\(loads on first use\)/);
  const commands = await runOasisGuide(session, { topic: 'commands' });
  assert.ok(commands.text.length <= 9200, 'long lists are capped');
  const none = await runOasisGuide(session, { topic: 'zzqx-nothing-here' });
  assert.match(none.text, /Say so plainly instead of guessing/);
});

test('guides can be read whole or by section', async () => {
  assert.ok(listGuides().some((guide) => guide.name === 'CONFIGURATION'));
  const section = await runOasisGuide(session, { doc: 'configuration', section: 'APInex' });
  assert.match(section.text, /api\.apinex\.bond/);
  assert.equal(section.url, 'https://fahthiz.github.io/oasis/docs/configuration.html');
  const missing = await runOasisGuide(session, { doc: 'no-such-guide' });
  assert.match(missing.error, /No guide/);
  assert.ok(missing.guides.includes('USER-GUIDE'));
});

test('section splitting ignores headings inside code fences', () => {
  const sections = guideSections('# T\nintro\n## A\n```\n# not a heading\n```\n## B\nb');
  assert.deepEqual(sections.map((item) => item.heading), ['T', 'A', 'B']);
  assert.deepEqual(terms('How do I set up the Telegram gateway?'), ['telegram', 'gateway?'.replace('?', '')]);
  assert.equal(guideUrl('README'), 'https://fahthiz.github.io/oasis/docs/index.html');
  assert.ok(searchGuides('spend limits')[0].body.toLowerCase().includes('spend'));
});
