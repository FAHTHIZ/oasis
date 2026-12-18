import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, splitProviderModel } from '../src/config.mjs';

const configPath = path.join(os.tmpdir(), 'oasis-no-config-' + process.pid, 'config.json');

test('provider:model is split only for registry providers and never for an Ollama tag', () => {
  assert.deepEqual(splitProviderModel('kilo:kilo-auto/free'), { provider: 'kilo', model: 'kilo-auto/free' });
  assert.deepEqual(splitProviderModel('groq:llama-3.3-70b-versatile'), { provider: 'groq', model: 'llama-3.3-70b-versatile' });
  assert.deepEqual(splitProviderModel('ollama:qwen3:8b'), { provider: 'ollama', model: 'qwen3:8b' });
  assert.equal(splitProviderModel('mistral:7b'), null);
  assert.equal(splitProviderModel('mistral:latest'), null);
  assert.equal(splitProviderModel('qwen3:8b'), null);
  assert.equal(splitProviderModel('gpt-6.1-mini'), null);
  assert.equal(splitProviderModel('nosuchprovider:model'), null);
});

test('--model kilo:… works with no setup and no key', async () => {
  const config = await loadConfig({ configPath, env: {}, model: 'kilo:kilo-auto/free' });
  assert.equal(config.baseURL, 'https://api.kilo.ai/api/gateway');
  assert.equal(config.model, 'kilo-auto/free');
  assert.equal(config.apiKey, '');
  assert.equal(config.configured, true);
  assert.equal(config.keyless, true);
  assert.equal(config.modelProvider, 'kilo');
});

test('a provider route uses only that provider\u2019s key', async () => {
  const env = { GROQ_API_KEY: 'gsk-test', OPENAI_API_KEY: 'sk-openai-must-not-leak', OASIS_API_KEY: 'sk-other' };
  const config = await loadConfig({ configPath, env, model: 'groq:llama-3.3-70b-versatile' });
  assert.equal(config.baseURL, 'https://api.groq.com/openai/v1');
  assert.equal(config.apiKey, 'gsk-test');
  assert.equal(config.configured, true);
  const missing = await loadConfig({ configPath, env: { OPENAI_API_KEY: 'sk-openai-must-not-leak' }, model: 'apinex:some-model' });
  assert.equal(missing.baseURL, 'https://api.apinex.bond/v1');
  assert.equal(missing.apiKey, '');
  assert.equal(missing.configured, false);
  assert.equal(missing.missingKeyEnv, 'APINEX_API_KEY');
});

test('OASIS_MODEL_PROVIDER routes a bare model, as the CLI sets it for child runs', async () => {
  const config = await loadConfig({ configPath, env: { OASIS_MODEL_PROVIDER: 'kilo' }, model: 'z-ai/glm-5.3:free' });
  assert.equal(config.baseURL, 'https://api.kilo.ai/api/gateway');
  assert.equal(config.model, 'z-ai/glm-5.3:free');
  await assert.rejects(loadConfig({ configPath, env: { OASIS_MODEL_PROVIDER: 'nope' }, model: 'x' }), /Unknown provider/);
});
