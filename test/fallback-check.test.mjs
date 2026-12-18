import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFallbackChain, formatFallbackCheck } from '../src/fallback-check.mjs';
import { resolveFallbackConfig, parseFallbackChain } from '../src/fallback-chain.mjs';

const main = { configured: true, protocol: 'openai-compatible', baseURL: 'https://api.example.test/v1', model: 'main-model', apiKey: 'sk-main' };

test('every chain entry is probed; missing keys are skipped without a request', async () => {
  const seen = [];
  const probe = async (config) => {
    seen.push(config.model);
    if (config.model === 'gone') { const error = new Error('Provider connection test failed; configuration was not verified. HTTP 404 model not found'); error.status = 404; throw error; }
    if (config.model === 'shaky') return { ok: true, reliabilityWarning: true, toolCallsFromText: true };
    return { ok: true };
  };
  const results = await checkFallbackChain({ config: main, fallbackModel: 'backup,gone,shaky,groq:some-model', env: {}, probe });
  assert.deepEqual(results.map((item) => [item.id, item.role, item.status]), [
    ['main-model', 'main', 'ready'], ['backup', 'fallback', 'ready'], ['gone', 'fallback', 'failed'], ['shaky', 'fallback', 'warning'], ['groq:some-model', 'fallback', 'skipped']
  ]);
  assert.ok(!seen.includes('some-model'), 'a provider without a key is never contacted');
  assert.match(results[4].detail, /GROQ_API_KEY/);
  const text = formatFallbackCheck(results);
  assert.match(text, /2 of 4 fallback models are ready/);
  assert.match(text, /FAIL\s+fallback gone/);
});

test('an empty chain says so and points at free backups', async () => {
  const results = await checkFallbackChain({ config: main, fallbackModel: '', env: {}, probe: async () => ({ ok: true }) });
  assert.match(formatFallbackCheck(results), /No fallback models are set/);
  assert.match(formatFallbackCheck([]), /oasis connect/);
});

test('the keyless Kilo gateway is a usable fallback without a key', () => {
  const [entry] = parseFallbackChain('kilo:kilo-auto/free');
  const config = resolveFallbackConfig(entry, main, {});
  assert.equal(config.baseURL, 'https://api.kilo.ai/api/gateway');
  assert.equal(config.apiKey, '');
  assert.equal(config.keyless, true);
  // With a key it is an ordinary keyed route.
  const keyed = resolveFallbackConfig(entry, main, { KILO_API_KEY: 'kilo-test' });
  assert.equal(keyed.apiKey, 'kilo-test');
  assert.notEqual(keyed.keyless, true);
  // APInex needs its key.
  assert.equal(resolveFallbackConfig(parseFallbackChain('apinex:gpt-x')[0], main, {}), null);
});
