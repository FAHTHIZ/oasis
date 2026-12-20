import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecretText, findSecretsInText } from '../src/secret-shield.mjs';
import { redactApprovalSecrets } from '../src/approval-language.mjs';

// A made-up key in Google AI Studio's newer "AQ." format (not a real key).
const FAKE = 'AQ.Zq8Lm3Tr7Vn2Kp9Ws4Hd6Jf1Bg5Cx0Ny7Ru3Ei8Ot2Ua6Mz';

test('Google AQ. keys are hidden like AIza keys', () => {
  const text = 'export GEMINI_API_KEY=' + FAKE + ' and then run oasis';
  assert.ok(!redactSecretText(text).includes(FAKE));
  assert.ok(!redactSecretText('my key is ' + FAKE).includes(FAKE));
  assert.ok(findSecretsInText('key ' + FAKE).length >= 1);
  assert.ok(!redactApprovalSecrets('curl -H "x-goog-api-key: ' + FAKE + '"').includes(FAKE));
  // Ordinary text that merely starts with AQ. is left alone.
  assert.equal(redactSecretText('AQ.1 is the first question'), 'AQ.1 is the first question');
});
