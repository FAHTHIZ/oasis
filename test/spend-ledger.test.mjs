import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordSpend, readSpend, spendLimits, spendDay, assertSpendAvailable, spendLimitReached, formatSpendReport, resetSpend, spendLedgerPath, SpendLimitError, spendWarningText } from '../src/spend-ledger.mjs';
import { recordBudgetSpend } from '../src/pricing.mjs';
import { fallbackReason, FALLBACK_REASON_TEXT } from '../src/fallback-chain.mjs';

async function scratch() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oasis-spend-'));
  return { dir, env: { OASIS_CONFIG_DIR: dir } };
}

test('spend adds up per local day and per month, in a private file', async () => {
  const { dir, env } = await scratch();
  try {
    const may3 = new Date(2026, 4, 3, 12).getTime();
    const may20 = new Date(2026, 4, 20, 9).getTime();
    const june1 = new Date(2026, 5, 1, 0, 30).getTime();
    recordSpend(0.5, { env, now: may3 });
    recordSpend(0.25, { env, now: may3 });
    recordSpend(1, { env, now: may20 });
    recordSpend(2, { env, now: june1 });
    assert.deepEqual(readSpend({ env, now: may20 }), { day: spendDay(may20), month: '2026-05', dayUsd: 1, monthUsd: 1.75 });
    assert.equal(readSpend({ env, now: june1 }).monthUsd, 2);
    assert.equal(recordSpend(0, { env, now: may3 }), null);
    if (process.platform !== 'win32') assert.equal(statSync(spendLedgerPath(env)).mode & 0o777, 0o600);
    assert.equal(resetSpend(env), true);
    assert.equal(readSpend({ env, now: may3 }).dayUsd, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('limits come from the environment first, then settings; nonsense is ignored', () => {
  assert.deepEqual(spendLimits({ env: { OASIS_DAILY_BUDGET_USD: '5' }, settings: { spendLimits: { dailyUsd: 9, monthlyUsd: 40 } } }), { dailyUsd: 5, monthlyUsd: 40 });
  assert.deepEqual(spendLimits({ env: { OASIS_DAILY_BUDGET_USD: '-1', OASIS_MONTHLY_BUDGET_USD: 'lots' }, settings: {} }), { dailyUsd: 0, monthlyUsd: 0 });
});

test('warnings fire once as 70% and 85% of a cap are crossed', async () => {
  const { dir, env } = await scratch();
  try {
    const limitEnv = { ...env, OASIS_DAILY_BUDGET_USD: '10' };
    const now = new Date(2026, 11, 18, 10).getTime();
    assert.deepEqual(recordSpend(6, { env: limitEnv, now }).warnings, []);
    const at72 = recordSpend(1.2, { env: limitEnv, now }).warnings;
    assert.deepEqual(at72.map((w) => [w.period, w.level]), [['daily', 70]]);
    assert.match(spendWarningText(at72[0]), /70% of the daily spend limit/);
    assert.deepEqual(recordSpend(0.1, { env: limitEnv, now }).warnings, []);
    // One big request past both marks reports the higher one.
    const big = { ...env, OASIS_MONTHLY_BUDGET_USD: '10' };
    assert.deepEqual(recordSpend(2, { env: big, now }).warnings.map((w) => w.level), [85]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a used-up cap refuses paid routes before sending but lets free ones through', async () => {
  const { dir, env } = await scratch();
  try {
    const limitEnv = { ...env, OASIS_DAILY_BUDGET_USD: '1' };
    const now = Date.now();
    assert.equal(assertSpendAvailable({ model: 'gpt', env: limitEnv, now }), null);
    recordSpend(1.5, { env: limitEnv, now });
    assert.equal(spendLimitReached({ env: limitEnv, now }).period, 'daily');
    assert.throws(() => assertSpendAvailable({ model: 'openai:gpt', env: limitEnv, now }), (error) => error instanceof SpendLimitError && error.code === 'OASIS_SPEND_LIMIT' && /daily spend limit is reached/.test(error.message));
    assert.equal(assertSpendAvailable({ model: 'kilo-auto/free', isFree: () => true, env: limitEnv, now }), null);
    // The fallback chain moves on instead of stopping the run.
    assert.equal(fallbackReason(new SpendLimitError({ period: 'daily', spentUsd: 1.5, limitUsd: 1 })), 'spend');
    assert.ok(FALLBACK_REASON_TEXT.spend);
    // Turning the ledger off turns the caps off.
    assert.equal(assertSpendAvailable({ env: { ...limitEnv, OASIS_SPEND_LEDGER: 'off' }, now }), null);
    assert.match(formatSpendReport({ env: limitEnv, now }), /Today\s+\$1\.50 of \$1\.00 \(150%\)/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('recordBudgetSpend records to the ledger and tells the user at a warning mark', async () => {
  const { dir, env } = await scratch();
  try {
    const session = { providerEnv: { ...env, OASIS_MONTHLY_BUDGET_USD: '1' }, hookMessages: [] };
    recordBudgetSpend(session, 0.8, { costKnown: true });
    assert.equal(readSpend({ env }).monthUsd, 0.8);
    assert.equal(session.hookMessages.length, 1);
    assert.match(session.hookMessages[0], /^\[spend\] 70% of the monthly spend limit/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
