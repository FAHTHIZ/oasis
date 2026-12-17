import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { SPRITE_PATH, buildSprite, usedIcons } from '../scripts/vendor-icons.mjs';
import { icon, kindIcon, KIND_ICONS } from '../app/core/icons.mjs';

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

test('the Lucide sprite holds exactly the icons the app references', async () => {
  const sprite = await readFile(SPRITE_PATH, 'utf8');
  const ids = [...sprite.matchAll(/<symbol id="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids, await usedIcons(root));
  for (const name of Object.values(KIND_ICONS)) assert.ok(ids.includes(name), name);
});

test('the committed sprite matches lucide-static (run node scripts/vendor-icons.mjs)', { skip: !existsSync(new URL('../node_modules/lucide-static/package.json', import.meta.url)) }, async () => {
  assert.equal(await readFile(SPRITE_PATH, 'utf8'), await buildSprite(await usedIcons(root), root));
});

test('the app draws no hand-made inline SVG icons', async () => {
  for (const file of ['../app/index.html', '../app/main.mjs', '../app/activity.mjs']) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /<svg[^>]*viewBox/, file + ' has an inline SVG icon; use icon() or the Lucide sprite');
  }
});

test('icon() references the sprite and refuses odd names', () => {
  assert.equal(icon('copy'), '<svg class="icon" aria-hidden="true" focusable="false"><use href="icons/lucide.svg#copy"/></svg>');
  assert.match(icon('x', 'small'), /class="icon small"/);
  assert.match(kindIcon('shell'), /#square-terminal"/);
  assert.match(kindIcon('nope'), /#wrench"/);
  assert.throws(() => icon('"><script>'));
});

// Regression: the message Copy button called icon(name) with a variable, the
// sprite generator never saw "copy", and the button rendered as an empty box.
test('icon() is only called with a literal name (or a plugin icon), so the sprite has every icon', async () => {
  const { readFile } = await import('node:fs/promises');
  const main = await readFile(new URL('../app/main.mjs', import.meta.url), 'utf8');
  const dynamic = [...main.matchAll(/\bicon\(([^'")][^)]*)\)/g)].map((m) => m[1]).filter((arg) => arg !== 'plugin.icon' && !arg.startsWith('SUGGESTION_ICONS['));
  assert.deepEqual(dynamic, []);
  // The suggestion icons are picked from a list; each must be in the sprite too.
  const sprite = await readFile(new URL('../app/icons/lucide.svg', import.meta.url), 'utf8');
  for (const list of main.matchAll(/SUGGESTION_ICONS = [^;]+;/g)) for (const [, name] of list[0].matchAll(/'([a-z0-9-]+)'/g)) assert.ok(sprite.includes('id="' + name + '"'), name);
  assert.ok((await usedIcons()).includes('copy'));
});
