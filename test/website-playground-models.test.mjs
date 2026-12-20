import test from 'node:test';
import assert from 'node:assert/strict';
import { detectProvider, describeModel, modelCards, pickDefaultModel, classifyError, parseErrorBody, prettifyMath, PROVIDERS } from '../website/assets/playground-models.js';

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
  assert.equal(classifyError(500, 'boom').kind, 'busy');
  assert.equal(classifyError(418, 'teapot').kind, 'http');
});

test('Gemini: AQ. keys, wrapped errors, retired models and busy servers', () => {
  assert.equal(detectProvider('AQ.Ab1ExampleExampleExampleExample'), 'gemini');
  const body = '[{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite for the latest features.","status":"NOT_FOUND"}}]';
  const { message, type } = parseErrorBody(body);
  assert.equal(type, 'NOT_FOUND');
  assert.deepEqual(classifyError(404, message, type), { kind: 'model', suggest: 'gemini-3.5-flash-lite' });
  assert.equal(classifyError(503, 'This model is currently experiencing high demand.', 'UNAVAILABLE').kind, 'busy');
  assert.equal(parseErrorBody('plain text').message, 'plain text');
  const cards = modelCards({ data: ['models/gemini-2.5-flash', 'models/gemini-3.5-flash-lite', 'models/gemini-2.5-flash-preview-tts', 'models/gemini-embedding-2', 'models/gemini-3.8-live', 'models/lyria-4', 'models/gemma-4-31b-it'].map((id) => ({ id })) }, 'gemini');
  assert.deepEqual(cards.map((c) => c.id), ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemma-4-31b-it']);
  assert.equal(pickDefaultModel(cards, 'gemini'), 'gemini-3.5-flash-lite');
});

test('LaTeX in replies becomes readable text, prices and code stay as they are', () => {
  assert.equal(prettifyMath('runs in $O(\\sqrt{n})$ time for $n$ items'), 'runs in O(√n) time for n items');
  assert.equal(prettifyMath('$17 \\times 23 = 391$'), '17 × 23 = 391');
  assert.equal(prettifyMath('Costs $5 and $10 today'), 'Costs $5 and $10 today');
  assert.equal(prettifyMath('$$\\frac{a+b}{2} \\le x^{2}$$').trim(), '(a+b)/2 ≤ x²');
  assert.equal(prettifyMath('Use `$x^2$` here'), 'Use `$x^2$` here');
  assert.equal(prettifyMath('```\n$\\alpha$\n```'), '```\n$\\alpha$\n```');
});
