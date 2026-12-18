import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildWebsite, docPagePath, rewriteHref, slugify, architectureSystems } from '../scripts/build-website.mjs';

test('doc paths map onto flat website pages', () => {
  assert.equal(docPagePath('docs/README.md'), 'docs/index.html');
  assert.equal(docPagePath('docs/USER-GUIDE.md'), 'docs/user-guide.html');
  assert.equal(docPagePath('docs/development/BENCHMARKS.md'), 'docs/development-benchmarks.html');
  assert.equal(slugify('Plan. Act. Verify!'), 'plan-act-verify');
});

test('Markdown links become site pages or GitHub source links', () => {
  const docs = new Set(['docs/CONFIGURATION.md', 'docs/README.md']);
  assert.equal(rewriteHref('CONFIGURATION.md#model-providers', 'docs/USER-GUIDE.md', 'docs/user-guide.html', docs), 'configuration.html#model-providers');
  assert.equal(rewriteHref('../CHANGELOG.md', 'docs/FAQ.md', 'docs/faq.html', docs), '../changelog.html');
  assert.match(rewriteHref('../src/cli.mjs', 'docs/FAQ.md', 'docs/faq.html', docs), /^https:\/\/github\.com\/FAHTHIZ\/oasis\/blob\/main\/src\/cli\.mjs$/);
  assert.equal(rewriteHref('https://example.com', 'docs/FAQ.md', 'docs/faq.html', docs), 'https://example.com');
  assert.equal(rewriteHref('#top', 'docs/FAQ.md', 'docs/faq.html', docs), '#top');
});

test('architecture systems are read from the architecture guide', async () => {
  const markdown = await readFile(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
  const systems = architectureSystems(markdown);
  assert.ok(systems.length >= 10, 'expected the core systems to be listed');
});

test('the website builds and every internal link and anchor resolves', { timeout: 120_000 }, async () => {
  const out = await mkdtemp(path.join(tmpdir(), 'oasis-site-'));
  try {
    const result = await buildWebsite({ out });
    for (const page of ['index.html', 'playground.html', 'systems.html', 'use-cases.html', 'install.html', 'changelog.html', '404.html', 'docs/index.html', 'docs/architecture.html', 'docs/configuration.html', '.nojekyll']) {
      await stat(path.join(out, page));
    }
    assert.ok(result.stats.modules > 50);
    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (full.endsWith('.html')) files.push(full);
      }
    };
    await walk(out);
    const html = new Map();
    for (const file of files) html.set(file, await readFile(file, 'utf8'));
    const ids = new Map([...html].map(([file, text]) => [file, new Set([...text.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))]));
    const problems = [];
    for (const [file, text] of html) {
      assert.ok(!/\{\{(?:version|modules|lines|linesK|testFiles|docs|skills|providers|systemsCount|systemCards|providerList|repo)\}\}/.test(text), path.relative(out, file) + ' has an unreplaced template token');
      for (const [, raw] of text.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
        const url = raw.replace(/&amp;/g, '&');
        if (/^(?:[a-z]+:|\/)/i.test(url)) continue;
        const [target, hash] = url.split('#');
        const clean = target.split('?')[0];
        const resolved = clean ? path.resolve(path.dirname(file), clean) : file;
        try { await stat(resolved); } catch { problems.push(path.relative(out, file) + ' -> ' + url); continue; }
        if (hash && resolved.endsWith('.html') && !ids.get(resolved)?.has(decodeURIComponent(hash))) problems.push(path.relative(out, file) + ' -> ' + url + ' (anchor)');
      }
    }
    assert.deepEqual(problems, []);

    const { calculate } = await import(pathToFileURL(path.join(out, 'assets/playground.js')).href);
    assert.equal(calculate('(18.5/100) * 2,749,300'), 508620.5);
    assert.equal(calculate('2^10 - 24'), 1000);
    assert.throws(() => calculate('process.exit()'));
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
