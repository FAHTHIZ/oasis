// Spend limits that last across sessions: a daily and a monthly cap on the
// estimated model cost of every OASIS run on this computer.
//
// --max-budget-usd caps one run. A cap per day or month needs a record that
// outlives the process, so each priced request adds its estimated cost to
// <config dir>/spend-ledger.json (mode 0600), keyed by local calendar day.
//
//   OASIS_DAILY_BUDGET_USD=5      stop sending paid requests once today's spend reaches $5
//   OASIS_MONTHLY_BUDGET_USD=40   the same for this calendar month
//   settings.json "spendLimits": { "dailyUsd": 5, "monthlyUsd": 40 } (user scope)
//   OASIS_SPEND_LEDGER=off        turn recording and the caps off
//
// Like Codex's /status spending warnings, the user is told once when 70% and
// once when 85% of a cap is used. At 100% a route that is not proven free
// (src/cost-policy.mjs routeCost) is refused before anything is sent, so a
// fallback chain moves on to a local or :free model and the session keeps
// working at no cost. The figures are estimates from the price catalogue,
// not a bill. Several processes may write at once; each write re-reads the
// file first, so a lost update is possible but rare and only affects counts.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigDirectory } from './config.mjs';

const VERSION = 1;
const KEEP_DAYS = 400;
export const SPEND_WARNING_LEVELS = Object.freeze([70, 85]);

let userSpendLimits = {};
/** Record the user-scope settings.spendLimits (settings.mjs calls this after loading). */
export function useSpendLimitSettings(limits) {
  userSpendLimits = limits && typeof limits === 'object' && !Array.isArray(limits) ? { ...limits } : {};
}

export function spendLedgerEnabled(env = process.env) {
  return !/^(?:0|off|false|no)$/i.test(String(env && env.OASIS_SPEND_LEDGER || ''));
}

export function spendLedgerPath(env = process.env) {
  return path.join(getConfigDirectory(env), 'spend-ledger.json');
}

function positiveUsd(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

/** The configured caps in dollars; 0 means no cap. The environment wins over settings. */
export function spendLimits({ env = process.env, settings } = {}) {
  const source = settings && typeof settings === 'object' ? (settings.spendLimits || {}) : userSpendLimits;
  return {
    dailyUsd: positiveUsd(env && env.OASIS_DAILY_BUDGET_USD, source && source.dailyUsd),
    monthlyUsd: positiveUsd(env && env.OASIS_MONTHLY_BUDGET_USD, source && source.monthlyUsd)
  };
}

const pad = (n) => String(n).padStart(2, '0');
/** Local calendar day, YYYY-MM-DD: a daily cap resets at the user's midnight. */
export function spendDay(now = Date.now()) {
  const date = new Date(now);
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function readLedger(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && data.version === VERSION && data.days && typeof data.days === 'object' && !Array.isArray(data.days)) return data;
  } catch { /* missing or unreadable: start fresh */ }
  return { version: VERSION, days: {} };
}

function writeLedger(file, data) {
  const days = Object.keys(data.days).sort();
  for (const day of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete data.days[day];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(data, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}

function totals(data, now) {
  const day = spendDay(now);
  const month = day.slice(0, 7);
  let monthUsd = 0;
  for (const [key, value] of Object.entries(data.days)) if (key.startsWith(month)) monthUsd += Math.max(0, Number(value) || 0);
  return { day, month, dayUsd: Math.max(0, Number(data.days[day]) || 0), monthUsd };
}

/** Today's and this month's recorded spend: { day, month, dayUsd, monthUsd }. */
export function readSpend({ env = process.env, now = Date.now() } = {}) {
  return totals(readLedger(spendLedgerPath(env)), now);
}

function crossedLevel(before, after, limit) {
  if (!(limit > 0)) return 0;
  let crossed = 0;
  for (const level of SPEND_WARNING_LEVELS) if (before < limit * level / 100 && after >= limit * level / 100) crossed = level;
  return crossed;
}

/**
 * Add `amount` dollars to today's spend. Returns the new totals and any
 * warnings for caps whose 70% or 85% mark this request crossed, or null when
 * the ledger is off or the amount is zero. Never throws.
 */
export function recordSpend(amount, { env = process.env, now = Date.now(), settings } = {}) {
  const delta = Math.max(0, Number(amount) || 0);
  if (!(delta > 0) || !spendLedgerEnabled(env)) return null;
  try {
    const file = spendLedgerPath(env);
    const data = readLedger(file);
    const before = totals(data, now);
    data.days[before.day] = before.dayUsd + delta;
    writeLedger(file, data);
    const after = totals(data, now);
    const limits = spendLimits({ env, settings });
    const warnings = [];
    const daily = crossedLevel(before.dayUsd, after.dayUsd, limits.dailyUsd);
    if (daily) warnings.push({ period: 'daily', level: daily, spentUsd: after.dayUsd, limitUsd: limits.dailyUsd });
    const monthly = crossedLevel(before.monthUsd, after.monthUsd, limits.monthlyUsd);
    if (monthly) warnings.push({ period: 'monthly', level: monthly, spentUsd: after.monthUsd, limitUsd: limits.monthlyUsd });
    return { ...after, limits, warnings };
  } catch { return null; }
}

const usd = (value) => '$' + (Number(value) || 0).toFixed(2);

export function spendWarningText(warning) {
  return '[spend] ' + warning.level + '% of the ' + warning.period + ' spend limit is used: about ' + usd(warning.spentUsd) + ' of ' + usd(warning.limitUsd) + ' (estimated). At the limit only free models are used.';
}

export class SpendLimitError extends Error {
  constructor({ period, spentUsd, limitUsd, model }) {
    super('The ' + period + ' spend limit is reached: about ' + usd(spentUsd) + ' of ' + usd(limitUsd) + ' (estimated), so ' + (model || 'this model') + ' was not sent anything. Free models (local, keyless or :free) still work. Raise or clear OASIS_' + (period === 'daily' ? 'DAILY' : 'MONTHLY') + '_BUDGET_USD or settings "spendLimits", or see `oasis spend`.');
    this.code = 'OASIS_SPEND_LIMIT';
    this.period = period;
    this.spentUsd = spentUsd;
    this.limitUsd = limitUsd;
    this.model = model || '';
  }
}

/**
 * Which cap is reached, or null. `isFree` is called only when a cap is
 * reached, so a free route never needs the price lookup otherwise.
 */
export function spendLimitReached({ env = process.env, now = Date.now(), settings } = {}) {
  if (!spendLedgerEnabled(env)) return null;
  const limits = spendLimits({ env, settings });
  if (!limits.dailyUsd && !limits.monthlyUsd) return null;
  const spent = readSpend({ env, now });
  if (limits.dailyUsd && spent.dayUsd >= limits.dailyUsd) return { period: 'daily', spentUsd: spent.dayUsd, limitUsd: limits.dailyUsd };
  if (limits.monthlyUsd && spent.monthUsd >= limits.monthlyUsd) return { period: 'monthly', spentUsd: spent.monthUsd, limitUsd: limits.monthlyUsd };
  return null;
}

/** Throws SpendLimitError when a cap is reached and the route is not free. */
export function assertSpendAvailable({ model = '', isFree = () => false, env = process.env, now = Date.now(), settings } = {}) {
  const reached = spendLimitReached({ env, now, settings });
  if (!reached) return null;
  if (isFree()) return null;
  throw new SpendLimitError({ ...reached, model });
}

/** Text for `oasis spend`. */
export function formatSpendReport({ env = process.env, now = Date.now(), settings } = {}) {
  const spent = readSpend({ env, now });
  const limits = spendLimits({ env, settings });
  const line = (label, value, limit) => '  ' + label.padEnd(11) + usd(value) + (limit ? ' of ' + usd(limit) + ' (' + Math.min(999, Math.round(value / limit * 100)) + '%)' : ' (no limit)');
  return [
    'Estimated model spend on this computer (all OASIS sessions):',
    line('Today', spent.dayUsd, limits.dailyUsd),
    line('This month', spent.monthUsd, limits.monthlyUsd),
    '',
    spendLedgerEnabled(env) ? 'Set limits with OASIS_DAILY_BUDGET_USD / OASIS_MONTHLY_BUDGET_USD or settings "spendLimits". Stored in ' + spendLedgerPath(env) + '.' : 'Recording is off (OASIS_SPEND_LEDGER=off).',
    'Figures are estimates from the price catalogue, not a bill.'
  ].join('\n') + '\n';
}

/** Clear the ledger (`oasis spend --reset`). Returns true when a file was removed. */
export function resetSpend(env = process.env) {
  try { fs.rmSync(spendLedgerPath(env)); return true; } catch { return false; }
}
