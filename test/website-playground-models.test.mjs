import test from 'node:test';
import assert from 'node:assert/strict';
import { detectProvider, describeModel, modelCards, pickDefaultModel, classifyError, PROVIDERS } from '../website/assets/playground-models.js';

test('the playground detects the provider from the key prefix', () => {
  assert.equal(detectProvider('sk-apx0123456789'), 'apinex');
  assert.equal(detectProvider('sk-or-v1-abc'), 'openrouter');
  assert.equal(detectProvider('gsk_abc'), 'groq');
  assert.equal(detectProvider('AIzaSyA1234567890123456789012'), 'gemini');
  assert.equal(detectProvider('xai-abc'), 'xai');
  assert.equal(detectProvider('sk-ant-api03-abc'), 'anthropic');
  assert.equal(detectProvider('sk-proj-abc'), 'openai');
  assert.equal(detectProvider('hello'), '');
  assert.equal(detectProvider(''), '');
});

test('the playground ships no Kilo preset and no built-in key', () => {
  assert.ok(!('kilo' in PROVIDERS));
  for (const p of Object.values(PROVIDERS)) assert.ok(!('key' in p));
});

test('model cards carry family, tier and badges', () => {
  const opus = describeModel({ id: 'free/claude-opus-4.6', owned_by: 'openai' }, 'apinex');
  assert.equal(opus.family, 'Claude');
  assert.equal(opus.maker, 'Anthropic');
  assert.equal(opus.free, true);
  assert.ok(opus.tags.includes('strong'));
  const gem = describeModel('gemini-3.1-pro', 'apinex');
  assert.ok(!gem.tags.includes('fast'), 'gemini is not "mini"');
  const mm = describeModel('minimax-m3', 'apinex');
  assert.equal(mm.name, 'MiniMax M3');
  assert.ok(!mm.tags.includes('fast') && !mm.tags.includes('strong'));
  assert.equal(describeModel('deepseek-v4.1-flash-1214-uncensored', 'apinex').tools, false);
  const or = describeModel({ id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Meta: Llama 3.3 70B Instruct (free)', context_length: 131072, pricing: { prompt: '0', completion: '0' } }, 'openrouter');
  assert.equal(or.free, true);
  assert.equal(or.family, 'Llama');
  assert.equal(or.context, 131072);
});

test('cards are de-duplicated, filtered and a sensible default is chosen', () => {
  const cards = modelCards({ data: [{ id: 'gpt-4o-mini' }, { id: 'whisper-1' }, { id: 'gpt-4o-mini' }, { id: 'text-embedding-3-small' }] }, 'openai');
  assert.deepEqual(cards.map((c) => c.id), ['gpt-4o-mini']);
  const apx = modelCards({ data: [{ id: 'claude-opus-5.5' }, { id: 'free/glm-5.3-flash' }, { id: 'free/deepseek-v4.1-flash' }] }, 'apinex');
  assert.equal(apx[0].free, true);
  assert.equal(pickDefaultModel(apx, 'apinex'), 'free/deepseek-v4.1-flash');
  assert.equal(pickDefaultModel(apx, 'apinex', 'claude-opus-5.5'), 'claude-opus-5.5');
  assert.equal(pickDefaultModel(apx, 'apinex', 'gone-model'), 'free/deepseek-v4.1-flash');
});

test('endpoint errors are classified for the right recovery', () => {
  assert.deepEqual(classifyError(429, 'Rate limit exceeded. Max 5 requests per minute for this account. Retry in 59s.'), { kind: 'rate', retryAfter: 59 });
  assert.deepEqual(classifyError(400, 'Top up at least $7. Top up at https://apinex.bond/billing', 'billing_error'), { kind: 'billing', url: 'https://apinex.bond/billing' });
  assert.equal(classifyError(401, 'bad key').kind, 'auth');
  assert.equal(classifyError(400, 'This model does not support tools').kind, 'tools');
  assert.equal(classifyError(404, 'model not found').kind, 'model');
  assert.equal(classifyError(500, 'boom').kind, 'http');
});
