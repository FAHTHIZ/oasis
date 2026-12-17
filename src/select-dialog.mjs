// Claude Code-style select dialog for permission prompts: arrow keys or j/k move, Enter
// accepts, digits pick directly, y/n/a answer at once, Esc declines. Keys come from the
// Confirmation and Select keybinding contexts, so keybindings.json can rebind them.
import { truncateColumns } from './text-cursor.mjs';
import { KeyDecoder } from './line-editor.mjs';
import { loadKeybindings, resolveBinding, actionEffect } from './keybindings.mjs';

/**
 * options: [{ label, value, hotkey? }]. Resolves to the chosen option's value, or the
 * value of the option with hotkey 'no' (or null) when declined or aborted.
 */
/**
 * collapse: { rows, summary(chosen) } replaces the dialog, and the `rows`
 * terminal rows printed just above it (the question), with one summary line
 * once answered, so an answered approval leaves a single line in the
 * scrollback instead of the whole prompt. Only used when everything still
 * fits on screen; otherwise the cursor could not reach the first row.
 */
export function selectDialog({ input = process.stdin, output = process.stdout, options, initial = 0, context = 'Confirmation', env = process.env, color = true, signal = null, keybindings = undefined, collapse = null } = {}) {
  const items = (options || []).filter(Boolean);
  const declined = (items.find((item) => item.hotkey === 'no') || { value: null }).value;
  const byHotkey = (name) => items.find((item) => item.hotkey === name);
  return new Promise((resolve) => {
    if (!items.length) { resolve(declined); return; }
    const bindings = keybindings === undefined ? (() => { try { return loadKeybindings(env); } catch { return null; } })() : keybindings;
    const decoder = new KeyDecoder();
    const wasRaw = Boolean(input.isRaw);
    let index = Math.min(Math.max(0, initial), items.length - 1);
    let drawn = 0;
    let done = false;
    const paint = (t, on) => (color && on ? '\x1b[36m' + t + '\x1b[39m' : t);
    // One terminal row per option: a label that wrapped would throw off the
    // row count used to redraw in place.
    const fit = (text) => truncateColumns(String(text).replace(/[\r\n\t]+/g, ' '), Math.max(10, (Number(output.columns) || 80) - 1));
    // A list taller than the terminal (a gateway's 400+ models in /model)
    // printed every row and scrolled the question away. Long lists show a
    // window that follows the cursor, and typing filters them.
    const screenRowsAtStart = Number(output.rows) || 24;
    const windowSize = Math.max(3, Math.min(items.length, screenRowsAtStart - 4));
    const scrolling = items.length > windowSize;
    const filterable = scrolling && context !== 'Confirmation';
    let query = '';
    let top = 0;
    const visible = () => {
      if (!query) return items.map((item, i) => ({ item, i }));
      const needle = query.toLowerCase();
      return items.map((item, i) => ({ item, i })).filter(({ item }) => item.hotkey === 'no' || String(item.label).toLowerCase().includes(needle));
    };
    let shown = visible();
    const draw = () => {
      let out = drawn ? '\x1b[' + drawn + 'A\r' : '\r';
      if (!scrolling) {
        items.forEach((item, i) => { out += '\x1b[2K' + paint(fit((i === index ? '❯ ' : '  ') + (i + 1) + '. ' + item.label), i === index) + '\r\n'; });
        out += '\x1b[2K' + (color ? '\x1b[2m' : '') + fit('Enter to confirm · Esc to cancel') + (color ? '\x1b[22m' : '');
        output.write(out);
        drawn = items.length;
        return;
      }
      const at = Math.max(0, shown.findIndex((row) => row.i === index));
      if (at < top) top = at;
      if (at >= top + windowSize) top = at - windowSize + 1;
      top = Math.max(0, Math.min(top, Math.max(0, shown.length - windowSize)));
      for (let row = 0; row < windowSize; row++) {
        const entry = shown[top + row];
        out += '\x1b[2K' + (entry ? paint(fit((entry.i === index ? '❯ ' : '  ') + (entry.i + 1) + '. ' + entry.item.label), entry.i === index) : '') + '\r\n';
      }
      const real = shown.filter((row) => row.item.hotkey !== 'no').length;
      const total = items.filter((item) => item.hotkey !== 'no').length;
      const position = (query ? 'filter "' + query + '": ' + real + ' of ' + total : (Math.min(top + windowSize, shown.length) - top ? (top + 1) + '-' + Math.min(top + windowSize, shown.length) + ' of ' + shown.length : ''));
      out += '\x1b[2K' + (color ? '\x1b[2m' : '') + fit(position + ' · ' + (filterable ? 'type to filter · ' : '') + '↑↓ move · Enter to confirm · Esc to cancel') + (color ? '\x1b[22m' : '');
      output.write(out);
      drawn = windowSize;
    };
    const refilter = () => {
      shown = visible();
      // Stay on the current row if it still matches; otherwise (or when only
      // Cancel was left matching) go to the first real match.
      const real = shown.filter((row) => row.item.hotkey !== 'no');
      if (!real.some((row) => row.i === index)) index = real.length ? real[0].i : (shown.length ? shown[0].i : index);
      top = 0;
      draw();
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      input.off('data', onData);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { input.setRawMode(wasRaw); } catch {}
      input.pause();
      const chosen = items.find((item) => item.value === value);
      const above = collapse && Number.isInteger(collapse.rows) && collapse.rows >= 0 ? collapse.rows : -1;
      const screenRows = Number(output.rows) || 0;
      const summary = above >= 0 && typeof collapse.summary === 'function' ? String(collapse.summary(chosen) || '') : '';
      if (summary && screenRows && above + drawn + 1 < screenRows) {
        // Up over the option rows and the question, clear to the end of the screen.
        output.write('\r\x1b[' + (drawn + above) + 'A\x1b[J' + (color ? '\x1b[2m' : '') + summary + (color ? '\x1b[22m' : '') + '\r\n');
      } else {
        // The cursor is on the footer line: go up over the option rows and
        // clear them, so a long picker (such as /model's 400+ models) leaves
        // one "→ choice" line in the scrollback instead of its last window.
        const up = drawn && screenRows && drawn + 1 < screenRows ? '\x1b[' + drawn + 'A\x1b[J' : '\x1b[2K';
        output.write('\r' + up + (chosen ? (color ? '\x1b[2m' : '') + '→ ' + chosen.label + (color ? '\x1b[22m' : '') : '') + '\r\n');
      }
      resolve(value);
    };
    const step = (delta) => {
      if (!scrolling) { index = (index + delta + items.length) % items.length; return; }
      if (!shown.length) return;
      const at = Math.max(0, shown.findIndex((row) => row.i === index));
      index = shown[(at + delta + shown.length) % shown.length].i;
    };
    const act = (effect) => {
      if (effect === 'next') { step(1); draw(); }
      else if (effect === 'previous') { step(-1); draw(); }
      else if (effect === 'accept') { if (!scrolling || shown.some((row) => row.i === index)) finish(items[index].value); }
      else if (effect === 'no') { if (query) { query = ''; refilter(); } else finish(declined); }
      else { const item = byHotkey(effect); if (item) finish(item.value); }
    };
    const onKey = (key) => {
      if (done) return;
      if (key.name === 'ctrlC') { finish(declined); return; }
      // Typing narrows a long list; digits are part of model names there.
      if (filterable && (key.name === 'char' || key.name === 'paste') && key.text && !/[\x00-\x1f\x7f]/.test(key.text)) { query += key.text.trim() ? key.text : ''; refilter(); return; }
      if (filterable && key.name === 'backspace' && query) { query = query.slice(0, -1); refilter(); return; }
      const stroke = key.stroke || (key.name === 'char' ? key.text : '');
      const bound = bindings && stroke ? resolveBinding(bindings, context, stroke) : null;
      const effect = bound && bound.action ? actionEffect(bound.action) : null;
      if (effect && effect.dialog) { act(effect.dialog); return; }
      if (bound && bound.action === 'app:interrupt') { finish(declined); return; }
      if (key.name === 'char' && /^[1-9]$/.test(key.text) && Number(key.text) <= items.length) { finish(items[Number(key.text) - 1].value); return; }
      if (!bindings) {
        if (key.name === 'down') act('next');
        else if (key.name === 'up') act('previous');
        else if (key.name === 'enter') act('accept');
        else if (key.name === 'escape') act('no');
      }
    };
    const onData = (chunk) => { for (const key of decoder.feed(chunk.toString('utf8'))) onKey(key); };
    const onAbort = () => finish(declined);
    if (signal) { if (signal.aborted) { resolve(declined); return; } signal.addEventListener('abort', onAbort, { once: true }); }
    try { input.setRawMode(true); } catch {}
    input.setEncoding && input.setEncoding('utf8');
    input.on('data', onData);
    input.resume();
    draw();
  });
}

/**
 * Options for the no-argument /model, /theme and /color pickers. Returns
 * { context, options, initial } or null when the command takes no picker.
 */
export async function pickerFor(command, { session = null, env = process.env, settings = null, root = null } = {}) {
  const cancel = { label: 'Cancel', value: null, hotkey: 'no' };
  if (command === 'resume') {
    // Bare /resume (and oasis -r without an ID) in a terminal: pick a saved
    // chat with the arrow keys instead of typing /resume NUMBER.
    if (!root) return null;
    const { listSessions } = await import('./sessions.mjs');
    const { sessionAge, RESUME_LIST_LIMIT } = await import('./slash.mjs');
    const saved = (await listSessions(root, { env }).catch(() => [])).filter((item) => !item.archived).slice(0, RESUME_LIST_LIMIT);
    if (!saved.length) return null;
    const options = saved.map((item) => ({ label: sessionAge(item.updatedAt).padEnd(9) + String(item.title || '(untitled)').replace(/\s+/g, ' ').trim() + '  [' + (item.model || 'unknown model') + ']', value: item.id }));
    return { context: 'Select', options: [...options, cancel], initial: 0 };
  }
  if (command === 'model') {
    const { MODEL_ALIASES, modelAllowed } = await import('./model-aliases.mjs');
    const current = session && session.config ? session.config.model : '';
    const allowed = session && session.availableModels;
    // Add what the provider actually serves (bounded wait; the picker still opens if it is slow).
    let served = [];
    if (session && session.config && !/^(0|false)$/i.test(String(env.OASIS_MODEL_PICKER_FETCH || ''))) {
      const { listProviderModels } = await import('./provider-models.mjs');
      const listed = await listProviderModels(session.config, { env: session.providerEnv || env, cwd: session.root, timeoutMs: 2500 }).catch(() => ({ models: null }));
      const { isLikelyChatModel } = await import('./provider-models.mjs');
      served = (listed.models || []).filter(isLikelyChatModel);
    }
    // Claude aliases mean nothing to other providers unless ANTHROPIC_DEFAULT_*_MODEL maps them.
    const mapsAliases = Object.keys(env).some((name) => /^ANTHROPIC_DEFAULT_\w+_MODEL$/.test(name) && env[name]);
    // Even when the model list could not be fetched: picking "opus" would send the
    // literal name to an OpenAI-compatible server.
    const aliases = session && session.config && session.config.protocol && !['anthropic', 'bedrock', 'vertex', 'foundry'].includes(session.config.protocol) && !mapsAliases ? [] : MODEL_ALIASES;
    const names = [...new Set([...(current ? [current] : []), ...aliases, ...(allowed || []), ...served])]
      .filter((name) => modelAllowed(name, allowed, { env, protocol: session && session.config && session.config.protocol, ...((session && session.modelPolicy) || {}) }));
    // Nothing to choose between (the provider listed no models): the plain
    // /model reply, which says how to type a name, is more useful.
    if (names.length <= 1 && !aliases.length) return null;
    const options = names.map((name) => ({ label: name + (name === current ? ' (current)' : ''), value: name }));
    return { context: 'ModelPicker', options: [...options, cancel], initial: Math.max(0, names.indexOf(current)) };
  }
  if (command === 'presets') {
    // Bare /presets in a terminal: pick a saved slot to send (1-9, 0 for 10).
    const { loadPresets } = await import('./presets.mjs');
    const slots = await loadPresets(env);
    const options = slots.map((text, index) => (text ? { label: String(index + 1).padStart(2) + '  ' + text.replace(/\s+/g, ' ').trim().slice(0, 70), value: String(index + 1) } : null)).filter(Boolean);
    if (!options.length) return null;
    return { context: 'PresetPicker', options: [...options, cancel], initial: 0 };
  }
  if (command === 'theme') {
    const themes = await import('./themes.mjs');
    const list = themes.listThemes({ env, plugins: (settings && settings.pluginThemeSources) || [] });
    const preference = themes.themePreference({ env, settings });
    const options = list.map((theme) => ({ label: theme.id + (theme.name !== theme.id ? ' — ' + theme.name : '') + (theme.id === preference ? ' (current)' : ''), value: theme.id }));
    return { context: 'ThemePicker', options: [...options, cancel], initial: Math.max(0, list.findIndex((theme) => theme.id === preference)) };
  }
  if (command === 'rewind') {
    // Double Esc / bare /rewind: pick a turn, then what to restore (as in Claude Code).
    const { listCheckpoints } = await import('./checkpoints.mjs');
    const turns = session ? listCheckpoints(session).slice(0, 15) : [];
    if (!turns.length) return null;
    const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);
    const options = turns.map((turn) => ({ label: clip(String(turn.prompt || '').replace(/\s+/g, ' '), 60) + (turn.files.length ? ' · ' + clip(turn.files.slice(0, 3).join(', ') + (turn.files.length > 3 ? ' +' + (turn.files.length - 3) : ''), 40) : ' · no file changes'), value: String(turn.number), files: turn.files.length, prompt: String(turn.prompt || '') }));
    return { context: 'Select', options: [...options, cancel], initial: 0 };
  }
  if (command === 'rewind-mode') {
    return { context: 'Select', options: [
      { label: 'Restore code and conversation', value: '' },
      { label: 'Restore conversation only', value: 'chat' },
      { label: 'Restore code only', value: 'code' },
      cancel
    ], initial: 0 };
  }
  if (command === 'color') {
    const { PROMPT_COLORS, getPromptColor } = await import('./terminal-ui.mjs');
    const current = getPromptColor && getPromptColor();
    const names = [...Object.keys(PROMPT_COLORS), 'random', 'default'];
    return { context: 'Select', options: [...names.map((name) => ({ label: name + (name === current ? ' (current)' : ''), value: name })), cancel], initial: Math.max(0, names.indexOf(current)) };
  }
  return null;
}
