#!/usr/bin/env node
// Builds the OASIS website from website/ and docs/ into a static folder.
//
//   node scripts/build-website.mjs [--out DIR]   (default: website/dist)
//
// Hand-written pages live in website/pages/*.html. Each starts with a comment
// block of "key: value" lines (title, description, nav) followed by the page
// body. Every Markdown guide in docs/ becomes a page under docs/, with links
// between guides rewritten to the generated pages and links to other
// repository files pointed at GitHub. CHANGELOG.md becomes changelog.html.
// Numbers on the Systems page (modules, lines, tests, providers, skills) are
// counted from the checkout at build time, so they cannot drift from the code.
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Marked } from 'marked';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'https://github.com/FAHTHIZ/oasis';
const BLOB = `${REPO}/blob/main/`;
const TREE = `${REPO}/tree/main/`;

export function slugify(text) {
  return String(text).toLowerCase().trim()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z]+;|&#\d+;/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// docs/USER-GUIDE.md -> docs/user-guide.html, docs/development/BENCHMARKS.md -> docs/development-benchmarks.html
export function docPagePath(repoPath) {
  const rel = repoPath.replace(/^docs\//, '').replace(/\.md$/i, '');
  if (rel.toLowerCase() === 'readme') return 'docs/index.html';
  return `docs/${rel.toLowerCase().replace(/[/_]/g, '-')}.html`;
}

function relativeHref(fromPage, toPage) {
  const from = path.posix.dirname(fromPage);
  let rel = path.posix.relative(from, toPage);
  if (!rel) rel = path.posix.basename(toPage);
  return rel;
}

// Rewrites a Markdown link found in `sourceFile` (repo-relative) for the page `page`.
export function rewriteHref(href, sourceFile, page, docSet) {
  if (!href || /^(?:[a-z]+:|#|\/\/)/i.test(href)) return href;
  const [target, hash] = href.split('#');
  if (!target) return href;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), target));
  if (resolved.startsWith('..')) return href;
  const anchor = hash ? `#${hash}` : '';
  if (docSet.has(resolved)) return relativeHref(page, docPagePath(resolved)) + anchor;
  if (resolved === 'CHANGELOG.md') return relativeHref(page, 'changelog.html') + anchor;
  const isDir = !path.posix.extname(resolved) || resolved.endsWith('/');
  return (isDir ? TREE : BLOB) + resolved.replace(/\/$/, '') + anchor;
}

function markdownRenderer({ sourceFile, page, docSet }) {
  const marked = new Marked({ gfm: true });
  const seen = new Map();
  marked.use({
    renderer: {
      heading({ tokens, depth, text }) {
        const inner = this.parser.parseInline(tokens);
        let id = slugify(text);
        const count = seen.get(id) || 0;
        seen.set(id, count + 1);
        if (count) id = `${id}-${count}`;
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${inner}</h${depth}>\n`;
      },
      link({ href, title, tokens }) {
        const inner = this.parser.parseInline(tokens);
        const out = rewriteHref(href, sourceFile, page, docSet);
        const external = /^https?:/i.test(out);
        return `<a href="${escapeHtml(out)}"${title ? ` title="${escapeHtml(title)}"` : ''}${external ? ' rel="noopener"' : ''}>${inner}</a>`;
      },
      image({ href, title, text }) {
        let src = href;
        if (!/^(?:[a-z]+:|\/\/)/i.test(href)) {
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), href));
          src = `${REPO}/raw/main/${resolved}`;
        }
        return `<img src="${escapeHtml(src)}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ''} loading="lazy">`;
      },
      code({ text, lang }) {
        if (lang === 'mermaid') return `<pre class="mermaid">${escapeHtml(text)}</pre>\n`;
        const language = (lang || '').split(/\s/)[0];
        return `<div class="code"><pre><code${language ? ` class="language-${escapeHtml(language)}"` : ''}>${escapeHtml(text)}</code></pre><button class="copy" type="button" aria-label="Copy code">Copy</button></div>\n`;
      },
      table(token) {
        const html = marked.Renderer.prototype.table.call(this, token);
        return `<div class="table-wrap">${html}</div>`;
      }
    }
  });
  return (markdown) => {
    // README-style <picture> and <p align> wrappers are kept; relative src/srcset point at GitHub.
    const fixed = markdown.replace(/(src|srcset)="(?!https?:|#|data:)([^"]+)"/g, (_, attr, value) => {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), value));
      return `${attr}="${REPO}/raw/main/${resolved}"`;
    });
    return marked.parse(fixed);
  };
}

// Reads docs/README.md into navigation groups, in the order the index lists them.
export function docNavigation(indexMarkdown, docSet) {
  const groups = [];
  let current = null;
  const listed = new Set();
  for (const line of indexMarkdown.split('\n')) {
    const heading = /^##\s+(.+)/.exec(line);
    if (heading) {
      const title = heading[1].trim();
      current = /policy|records|start here/i.test(title) ? null : { title, items: [] };
      if (current) groups.push(current);
      continue;
    }
    if (!current || !/^\s*-\s+\[/.test(line)) continue;
    const link = /^\s*-\s+\[([^\]]+)\]\(([^)#]+)(?:#[^)]*)?\)/.exec(line);
    if (!link) continue;
    const resolved = path.posix.normalize(path.posix.join('docs', link[2]));
    if (!docSet.has(resolved) || listed.has(resolved)) continue;
    listed.add(resolved);
    current.items.push({ title: link[1], file: resolved });
  }
  const rest = [...docSet].filter((file) => !listed.has(file) && file !== 'docs/README.md').sort();
  if (rest.length) groups.push({ title: 'More', items: rest.map((file) => ({ title: path.posix.basename(file, '.md').replace(/[-_]/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()), file })) });
  return groups;
}

const NAV = [
  ['index.html', 'Home'],
  ['playground.html', 'Playground'],
  ['systems.html', 'Systems'],
  ['use-cases.html', 'Use cases'],
  ['install.html', 'Install'],
  ['docs/index.html', 'Docs'],
  ['changelog.html', 'Changelog']
];

function layout({ page, title, description, body, active, wide = false, extraHead = '', scripts = [] }) {
  const base = relativeHref(page, 'index.html').replace(/index\.html$/, '') || './';
  const href = (target) => relativeHref(page, target);
  const nav = NAV.map(([target, label]) => `<a href="${href(target)}"${active === target ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  const fullTitle = title === 'OASIS' ? 'OASIS — the open agent runtime for any model' : `${title} · OASIS`;
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
${extraHead}
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(fullTitle)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:title" content="${escapeHtml(fullTitle)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:image" content="${REPO}/raw/main/assets/social-preview.png">
<meta name="theme-color" content="#0B0F0C">
<link rel="icon" href="${base}assets/oasis-icon.svg" type="image/svg+xml">
<link rel="preload" href="${base}assets/fonts/geist.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${base}assets/site.css">
<script>try{const t=localStorage.getItem('oasis-site-theme');if(t)document.documentElement.dataset.theme=t;else if(matchMedia('(prefers-color-scheme: light)').matches)document.documentElement.dataset.theme='light'}catch{}</script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="header-inner">
    <a class="brand" href="${href('index.html')}" aria-label="OASIS home"><img src="${base}assets/oasis-icon.svg" alt="" width="28" height="28"><span>OASIS</span></a>
    <button class="menu-toggle" type="button" aria-expanded="false" aria-controls="site-nav" aria-label="Menu"><span></span><span></span></button>
    <nav id="site-nav" class="site-nav" aria-label="Main">${nav}</nav>
    <div class="header-actions">
      <button class="theme-toggle" type="button" aria-label="Switch between light and dark theme"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg></button>
      <a class="gh" href="${REPO}" rel="noopener" aria-label="OASIS on GitHub"><svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg><span>GitHub</span></a>
    </div>
  </div>
</header>
<main id="main"${wide ? ' class="wide"' : ''}>
${body}
</main>
<footer class="site-footer">
  <div class="footer-inner">
    <div class="footer-brand"><img src="${base}assets/oasis-icon.svg" alt="" width="24" height="24"><div><strong>OASIS</strong><span>Plan. Act. Verify.</span></div></div>
    <nav aria-label="Footer">
      <div><h2>Product</h2><a href="${href('playground.html')}">Playground</a><a href="${href('install.html')}">Install</a><a href="${href('use-cases.html')}">Use cases</a><a href="${href('systems.html')}">Systems</a></div>
      <div><h2>Learn</h2><a href="${href('docs/index.html')}">Documentation</a><a href="${href(docPagePath('docs/USER-GUIDE.md'))}">User guide</a><a href="${href(docPagePath('docs/ARCHITECTURE.md'))}">Architecture</a><a href="${href(docPagePath('docs/FAQ.md'))}">FAQ</a></div>
      <div><h2>Project</h2><a href="${REPO}" rel="noopener">GitHub</a><a href="${REPO}/releases" rel="noopener">Releases</a><a href="${href('changelog.html')}">Changelog</a><a href="${BLOB}SECURITY.md" rel="noopener">Security policy</a></div>
    </nav>
    <p class="fine">Apache-2.0. OASIS is the runtime around a model you choose; results depend on that model. Built from the <a href="${REPO}" rel="noopener">main branch</a>.</p>
  </div>
</footer>
<script src="${base}assets/site.js" defer></script>
${scripts.map((src) => `<script type="module" src="${base}${src}"></script>`).join('\n')}
</body>
</html>
`;
}

function parsePage(source) {
  const match = /^<!--([\s\S]*?)-->\s*/.exec(source);
  const meta = {};
  if (match) {
    for (const line of match[1].split('\n')) {
      const pair = /^\s*([a-z-]+):\s*(.*)$/i.exec(line);
      if (pair) meta[pair[1].toLowerCase()] = pair[2].trim();
    }
  }
  return { meta, body: match ? source.slice(match[0].length) : source };
}

async function listFiles(dir, filter = () => true) {
  const out = [];
  async function walk(current) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') await walk(full); } else if (filter(full)) out.push(full);
    }
  }
  if (existsSync(dir)) await walk(dir);
  return out;
}

async function countLines(files) {
  let total = 0;
  for (const file of files) {
    const text = await fs.readFile(file, 'utf8');
    total += text.split('\n').length;
  }
  return total;
}

export async function collectStats(root = ROOT) {
  const src = await listFiles(path.join(root, 'src'), (f) => f.endsWith('.mjs'));
  const tests = await listFiles(path.join(root, 'test'), (f) => f.endsWith('.test.mjs'));
  const docs = await listFiles(path.join(root, 'docs'), (f) => f.endsWith('.md'));
  const skills = existsSync(path.join(root, 'skills')) ? (await fs.readdir(path.join(root, 'skills'), { withFileTypes: true })).filter((d) => d.isDirectory()).length : 0;
  let providers = 0;
  let providerList = [];
  try {
    const registry = await import(pathToFileURL(path.join(root, 'src/provider-registry.mjs')).href);
    providerList = Object.values(registry.BUILTIN_PROVIDERS).map((p) => ({ id: p.id, label: p.label || p.id, local: Boolean(p.local), gateway: Boolean(p.gateway), keyless: Boolean(p.keyless), protocol: p.protocol }));
    providers = providerList.length;
  } catch { /* counted as zero */ }
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  return {
    version: pkg.version,
    modules: src.length,
    lines: await countLines(src),
    testFiles: tests.length,
    docs: docs.length,
    skills,
    providers,
    providerList
  };
}

// Parses the "Main components" table of docs/ARCHITECTURE.md into systems.
export function architectureSystems(markdown) {
  const section = markdown.split(/^## Main components\s*$/m)[1]?.split(/^## /m)[0] || '';
  const rows = [];
  for (const line of section.split('\n')) {
    if (!line.startsWith('|') || /^\|\s*-/.test(line) || /^\|\s*Area\s*\|/.test(line)) continue;
    const cells = line.slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
    if (cells.length < 3) continue;
    const files = [...cells[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    rows.push({ area: cells[0], files, text: cells.slice(2).join(' | ') });
  }
  return rows;
}

function format(n) {
  return Number(n).toLocaleString('en-US');
}

async function copyDir(from, to) {
  if (!existsSync(from)) return;
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name);
    const b = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDir(a, b); else await fs.copyFile(a, b);
  }
}

async function copyAssets(out) {
  const assets = path.join(out, 'assets');
  await copyDir(path.join(ROOT, 'website/assets'), assets);
  await fs.mkdir(path.join(assets, 'fonts'), { recursive: true });
  for (const font of ['geist.woff2', 'jetbrains-mono.woff2', 'OFL-geist.txt', 'OFL-jetbrains-mono.txt']) {
    await fs.copyFile(path.join(ROOT, 'app/fonts', font), path.join(assets, 'fonts', font));
  }
  for (const file of ['oasis-icon.svg', 'oasis-logo.svg', 'fen.svg', 'fen-blink.svg', 'oasis-architecture.svg']) {
    await fs.copyFile(path.join(ROOT, 'assets', file), path.join(assets, file));
  }
  await copyDir(path.join(ROOT, 'assets/screenshots'), path.join(assets, 'screenshots'));
  await fs.mkdir(path.join(assets, 'art'), { recursive: true });
  for (const name of await fs.readdir(path.join(ROOT, 'assets/readme'))) {
    if (/^(card|icon|pipeline|providers|quickstart|hero|stats|orbit|architecture)/.test(name)) await fs.copyFile(path.join(ROOT, 'assets/readme', name), path.join(assets, 'art', name));
  }
  await fs.mkdir(path.join(assets, 'demo'), { recursive: true });
  for (const file of ['oasis-real-model-demo.mp4', 'oasis-web-real-model-demo.mp4']) {
    await fs.copyFile(path.join(ROOT, 'assets/demo', file), path.join(assets, 'demo', file));
  }
  await fs.mkdir(path.join(assets, 'vendor'), { recursive: true });
  await fs.copyFile(path.join(ROOT, 'node_modules/marked/lib/marked.esm.js'), path.join(assets, 'vendor/marked.esm.js'));
  await fs.copyFile(path.join(ROOT, 'node_modules/dompurify/dist/purify.es.mjs'), path.join(assets, 'vendor/purify.es.mjs'));
  // Syntax highlighting for code in playground replies; loaded only when a reply has code.
  await fs.copyFile(path.join(ROOT, 'node_modules/@highlightjs/cdn-assets/es/highlight.min.js'), path.join(assets, 'vendor/highlight.min.js'));
}

function systemsMarkup(systems, stats) {
  const cards = systems.map((row, index) => {
    const files = row.files.map((file) => {
      const clean = file.replace(/\/$/, '');
      const url = (/\.[a-z]+$/i.test(clean) ? BLOB : TREE) + clean;
      return `<a href="${url}" rel="noopener"><code>${escapeHtml(file)}</code></a>`;
    }).join(' ');
    const text = row.text.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => `<a href="${escapeHtml(rewriteHref(href, 'docs/ARCHITECTURE.md', 'systems.html', new Set(['docs/' + href.split('#')[0]])))}">${label}</a>`);
    return `<article class="system" id="${slugify(row.area)}" data-filter="${escapeHtml((row.area + ' ' + row.files.join(' ') + ' ' + row.text).toLowerCase())}">
  <div class="system-head"><span class="system-num">${String(index + 1).padStart(2, '0')}</span><h3>${escapeHtml(row.area)}</h3></div>
  <p>${text}</p>
  <div class="system-files">${files}</div>
</article>`;
  }).join('\n');
  const providers = stats.providerList.map((p) => `<li><code>${escapeHtml(p.id)}</code><span>${escapeHtml(p.label)}</span>${p.keyless ? '<em class="tag tag-free">no key</em>' : p.local ? '<em class="tag">local</em>' : p.gateway ? '<em class="tag">gateway</em>' : ''}</li>`).join('');
  return { cards, providers };
}

export async function buildWebsite({ out = path.join(ROOT, 'website/dist') } = {}) {
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(path.join(out, 'docs'), { recursive: true });
  await copyAssets(out);

  const docFiles = (await listFiles(path.join(ROOT, 'docs'), (f) => f.endsWith('.md'))).map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort();
  const docSet = new Set(docFiles);
  const indexMarkdown = await fs.readFile(path.join(ROOT, 'docs/README.md'), 'utf8');
  const groups = docNavigation(indexMarkdown, docSet);
  const stats = await collectStats();
  const systems = architectureSystems(await fs.readFile(path.join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8'));
  const written = [];

  // Documentation pages.
  for (const file of docFiles) {
    const page = docPagePath(file);
    const markdown = await fs.readFile(path.join(ROOT, file), 'utf8');
    const html = markdownRenderer({ sourceFile: file, page, docSet })(markdown);
    const titleMatch = /^#\s+(.+)$/m.exec(markdown);
    const title = titleMatch ? titleMatch[1].replace(/[`*]/g, '').trim() : path.basename(file, '.md');
    const firstPara = markdown.split('\n\n').find((block) => block.trim() && !block.startsWith('#') && !block.startsWith('<') && !block.startsWith('|') && !block.startsWith('```')) || '';
    const description = firstPara.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const sidebar = groups.map((group) => `<div class="doc-group"><h2>${escapeHtml(group.title)}</h2>${group.items.map((item) => `<a href="${relativeHref(page, docPagePath(item.file))}"${item.file === file ? ' aria-current="page"' : ''}>${escapeHtml(item.title)}</a>`).join('')}</div>`).join('');
    const body = `<div class="docs-layout">
<aside class="doc-sidebar" aria-label="Documentation">
  <label class="doc-search"><span class="sr-only">Filter guides</span><input type="search" placeholder="Filter guides" data-doc-filter></label>
  <a class="doc-home"${file === 'docs/README.md' ? ' aria-current="page"' : ''} href="${relativeHref(page, 'docs/index.html')}">Documentation home</a>
  ${sidebar}
</aside>
<article class="prose doc">
${html}
<p class="doc-source"><a href="${BLOB}${file}" rel="noopener">Edit or view this page on GitHub</a></p>
</article>
<nav class="doc-toc" aria-label="On this page"><h2>On this page</h2><div data-toc></div></nav>
</div>`;
    const hasMermaid = html.includes('class="mermaid"');
    await fs.writeFile(path.join(out, page), layout({ page, title, description: description || 'OASIS documentation', body, active: 'docs/index.html', wide: true, scripts: hasMermaid ? ['assets/mermaid.js'] : [] }));
    written.push(page);
  }

  // Changelog.
  {
    const page = 'changelog.html';
    const markdown = await fs.readFile(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
    const html = markdownRenderer({ sourceFile: 'CHANGELOG.md', page, docSet })(markdown);
    const body = `<div class="page-intro narrow"><p class="eyebrow">Release history</p><h1>Changelog</h1><p class="lede">Every user-facing change, grouped by version. The newest work is under Unreleased.</p></div><article class="prose changelog narrow">${html.replace(/^<h1[\s\S]*?<\/h1>/, '')}</article>`;
    await fs.writeFile(path.join(out, page), layout({ page, title: 'Changelog', description: 'User-facing change history for OASIS, grouped by version.', body, active: page }));
    written.push(page);
  }

  // Hand-written pages with build-time stats.
  const { cards, providers } = systemsMarkup(systems, stats);
  const replacements = {
    '{{version}}': stats.version,
    '{{modules}}': format(stats.modules),
    '{{lines}}': format(stats.lines),
    '{{linesK}}': `${Math.round(stats.lines / 1000)}k`,
    '{{testFiles}}': format(stats.testFiles),
    '{{docs}}': format(stats.docs),
    '{{skills}}': format(stats.skills),
    '{{providers}}': format(stats.providers),
    '{{systemsCount}}': format(systems.length),
    '{{systemCards}}': cards,
    '{{providerList}}': providers,
    '{{repo}}': REPO
  };
  for (const file of (await fs.readdir(path.join(ROOT, 'website/pages'))).filter((f) => f.endsWith('.html')).sort()) {
    const { meta, body } = parsePage(await fs.readFile(path.join(ROOT, 'website/pages', file), 'utf8'));
    let filled = body;
    for (const [key, value] of Object.entries(replacements)) filled = filled.split(key).join(value);
    const scripts = meta.scripts ? meta.scripts.split(/\s*,\s*/).filter(Boolean) : [];
    await fs.writeFile(path.join(out, file), layout({ page: file, title: meta.title || 'OASIS', description: meta.description || '', body: filled, active: meta.nav || file, wide: meta.wide === 'true', scripts, extraHead: file === '404.html' ? '<base href="/oasis/">' : '' }));
    written.push(file);
  }

  // The retired browser app lived at /app; send old bookmarks to the playground.
  await fs.mkdir(path.join(out, 'app'), { recursive: true });
  await fs.writeFile(path.join(out, 'app/index.html'), '<!doctype html><meta charset="utf-8"><title>OASIS</title><meta http-equiv="refresh" content="0; url=../playground.html"><link rel="canonical" href="../playground.html"><p>The browser app now runs on your own computer (<code>oasis web</code>). Try the <a href="../playground.html">playground</a>.</p>\n');
  await fs.writeFile(path.join(out, '.nojekyll'), '');
  await fs.writeFile(path.join(out, 'stats.json'), JSON.stringify({ ...stats, systems: systems.length, builtAt: undefined }, null, 2) + '\n');
  return { out, pages: written, stats };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const at = process.argv.indexOf('--out');
  const out = at > 0 ? path.resolve(process.argv[at + 1]) : undefined;
  const result = await buildWebsite(out ? { out } : {});
  console.log(`Built ${result.pages.length} pages into ${path.relative(process.cwd(), result.out) || '.'}`);
}
