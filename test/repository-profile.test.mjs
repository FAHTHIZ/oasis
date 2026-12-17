import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('repository identity, package keywords and GitHub topics are aligned', async () => {
  const [metadata, packageText] = await Promise.all([
    read('../.github/scripts/apply-repository-metadata.mjs'),
    read('../package.json')
  ]);
  const pkg = JSON.parse(packageText);
  const topicMatch = metadata.match(/const topics = (\[[\s\S]*?\]);/);
  assert.ok(topicMatch, 'repository topic list must be declared in the metadata workflow');
  const topics = JSON.parse(topicMatch[1]);
  assert.equal(topics.length, 20, 'GitHub topics should use the supported limit without duplicates');
  assert.equal(new Set(topics).size, topics.length);
  for (const topic of ['agent-runtime', 'general-purpose-agent', 'multi-agent', 'model-agnostic', 'computer-use', 'mcp', 'ollama', 'open-source']) {
    assert.ok(topics.includes(topic), 'Missing repository topic: ' + topic);
  }
  for (const retired of ['claude-code-alternative', 'ai-coding-agent', 'coding-agent']) assert.ok(!topics.includes(retired), 'Retired coding-only topic: ' + retired);
  assert.ok(metadata.includes('model-agnostic agent platform and runtime'));
  assert.ok(metadata.includes("homepage: ''"), 'The repository About homepage should stay empty; GitHub is the project home.');
  assert.ok(!metadata.includes('OASIS_PUBLIC_URL'), 'Repository metadata must not depend on a separate website URL.');
  assert.ok(pkg.keywords.length <= 20);
  assert.equal(new Set(pkg.keywords).size, pkg.keywords.length);
  assert.ok(pkg.keywords.includes('general-purpose-agent'));
  assert.ok(pkg.keywords.includes('agent-runtime'));
  assert.ok(pkg.description.includes('model-agnostic agent platform and runtime'));
  assert.equal(pkg.homepage, 'https://github.com/FAHTHIZ/oasis#readme');
});

test('issue-template contact links point to live support, releases and private security reporting', async () => {
  const config = await read('../.github/ISSUE_TEMPLATE/config.yml');
  assert.ok(config.includes('https://github.com/FAHTHIZ/oasis/security/advisories/new'));
  assert.ok(config.includes('https://github.com/FAHTHIZ/oasis/discussions'));
  assert.ok(config.includes('https://github.com/FAHTHIZ/oasis/releases'));
  assert.ok(config.includes('https://fahthiz.github.io/oasis/'));
  assert.ok(!config.includes('https://fahthiz.github.io/oasis/app/'), 'Issue templates must not link to the retired standalone browser app.');
  assert.ok(!config.includes('docs/USER_GUIDE.md'));
});

test('contributor policies exist outside the installable npm package', async () => {
  const [pkgText, contributing, security, support, changelog] = await Promise.all([
    read('../package.json'), read('../CONTRIBUTING.md'),
    read('../SECURITY.md'), read('../SUPPORT.md'), read('../CHANGELOG.md')
  ]);
  const pkg = JSON.parse(pkgText);
  assert.ok(contributing.includes('npm run check'));
  assert.ok(security.includes('private vulnerability reporting'));
  assert.ok(support.includes('oasis doctor'));
  assert.ok(changelog.includes('## [0.2.0] (published as 1.1.0)'));
  assert.ok(!pkg.files.includes('CONTRIBUTING.md'));
  assert.ok(!pkg.files.includes('SECURITY.md'));
});

test('CLI help and onboarding messages do not link to removed documentation', async () => {
  const cli = (await read('../src/cli.mjs')) + (await read('../src/cli-help.mjs'));
  assert.ok(cli.includes('Docs: https://github.com/FAHTHIZ/oasis#readme'));
  assert.ok(cli.includes('Guide: https://github.com/FAHTHIZ/oasis#install'));
  // Links into docs/ must name a file that is in the repository.
  const { existsSync } = await import('node:fs');
  for (const [, doc] of cli.matchAll(/github\.com\/FAHTHIZ\/oasis\/blob\/main\/(docs\/[\w./-]+\.md)/g)) assert.ok(existsSync(new URL('../' + doc, import.meta.url)), 'CLI links to missing ' + doc);
  // Every README anchor the CLI links to is a real heading.
  const readme = await read('../README.md');
  const anchors = new Set(readme.split('\n').filter((line) => /^#{1,6} /.test(line)).map((line) => line.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-')));
  for (const [, anchor] of cli.matchAll(/github\.com\/FAHTHIZ\/oasis#([\w-]+)/g)) if (anchor !== 'readme') assert.ok(anchors.has(anchor), 'README has no heading for #' + anchor);
});
