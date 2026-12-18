// `oasis fallback check`: is every model in the fallback chain ready right now?
//
// `oasis doctor` lists the chain and which entries lack a key, but a backup
// that was withdrawn, renamed, ran out of credit or never supported tool calls
// only shows up when the main model fails, which is the worst time to find
// out. This sends each entry (and the main model) the same inert tool-call
// probe `oasis connect` uses, in parallel, and reports one line per model.
// The probe tool is never executed. Hermes Agent's `hermes fallback check`
// motivated the command.

import { parseFallbackChain, resolveFallbackConfig } from './fallback-chain.mjs';
import { briefFailure } from './provider-errors.mjs';

/**
 * Probe the main model and every fallback entry.
 * Returns [{ id, role: 'main' | 'fallback', status: 'ready' | 'warning' | 'failed' | 'skipped', detail, ms }].
 */
export async function checkFallbackChain({ config, fallbackModel = '', env = process.env, probe, timeoutMs = 30000, includeMain = true } = {}) {
  if (typeof probe !== 'function') probe = (await import('./agent-request.mjs')).testProviderConnection;
  const chain = parseFallbackChain(fallbackModel);
  const targets = [];
  if (includeMain && config && config.configured !== false && config.model) targets.push({ id: config.model, role: 'main', config });
  for (const entry of chain) {
    const resolved = resolveFallbackConfig(entry, config || {}, env);
    targets.push({ id: entry.id, role: 'fallback', config: resolved, entry });
  }
  return Promise.all(targets.map(async (target) => {
    if (!target.config) {
      const { getProvider } = await import('./provider-registry.mjs');
      const preset = target.entry && target.entry.provider ? getProvider(target.entry.provider, { env }) : null;
      return { id: target.id, role: target.role, status: 'skipped', detail: preset ? 'no key: set ' + preset.keyEnv.join(' or ') : 'not usable with the current provider', ms: 0 };
    }
    const started = Date.now();
    try {
      const result = await probe({ protocol: target.config.protocol, baseURL: target.config.baseURL, model: target.config.model, apiKey: target.config.apiKey || '' }, { timeoutMs });
      const ms = Date.now() - started;
      if (result && result.reliabilityWarning) return { id: target.id, role: target.role, status: 'warning', detail: 'answered, but tool calls may be unreliable (' + (result.toolCallsFromText ? 'call written as text' : 'needed a second try') + ')', ms };
      return { id: target.id, role: target.role, status: 'ready', detail: 'made a valid tool call', ms };
    } catch (error) {
      const message = String(error && error.message || error).replace(/^Provider connection test failed; configuration was not verified\.\s*/, '');
      return { id: target.id, role: target.role, status: 'failed', detail: briefFailure(message, error && (error.status || error.statusCode)) || message.slice(0, 200), ms: Date.now() - started };
    }
  }));
}

const MARK = { ready: 'ok  ', warning: 'warn', failed: 'FAIL', skipped: 'skip' };

export function formatFallbackCheck(results) {
  if (!results.length) return 'No model is configured and no fallback models are set. Run `oasis connect`, then add backups with --fallback-model or fallbackModel in settings.\n';
  const width = Math.min(48, Math.max(...results.map((item) => item.id.length)));
  const lines = results.map((item) => '  ' + MARK[item.status] + '  ' + (item.role === 'main' ? 'main     ' : 'fallback ') + item.id.padEnd(width) + '  ' + item.detail + (item.ms ? ' (' + (item.ms / 1000).toFixed(1) + 's)' : ''));
  const fallbacks = results.filter((item) => item.role === 'fallback');
  const ready = fallbacks.filter((item) => item.status === 'ready' || item.status === 'warning').length;
  const summary = !fallbacks.length
    ? 'No fallback models are set: when the main model fails, the run stops. `oasis models free --apply` adds free backups.'
    : ready + ' of ' + fallbacks.length + ' fallback model' + (fallbacks.length === 1 ? ' is' : 's are') + ' ready.' + (ready < fallbacks.length ? ' Remove or replace the others in fallbackModel.' : '');
  return 'Fallback chain check (an inert tool-call probe; nothing was executed):\n' + lines.join('\n') + '\n\n' + summary + '\n';
}
