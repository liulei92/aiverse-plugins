'use strict';

/**
 * 积分刷新。
 *
 * 只读两个钱包（每日 / 永久）落库给页面与调度用；登录失效时抛带
 * signIn='expired' 的错，由调用方标失效。批量执行带总预算，页面一次
 * ui.invoke 上限 60s，故留 5s 余量，超预算的账号标 skipped。
 */

const accounts = require('./accounts');
const loomy = require('./loomy');
const accountLock = require('./account-lock');

const POINTS_TIMEOUT_MS = 25 * 1000;
const BATCH_BUDGET_MS = 55 * 1000;

/**
 * 单个账号刷新积分：读双钱包落库，返回给页面用。
 * 登录失效时抛带 signIn='expired' 的错，由调用方标失效。
 */
async function refreshPoints(account) {
  if (!account) throw new Error('账号不存在');
  return accountLock.run(account.uid, async () => {
  const points = await loomy.fetchPoints(account.session, {
    signal: AbortSignal.timeout(POINTS_TIMEOUT_MS),
  });
  await accounts.update((list) => {
    const target = accounts.find(list, account.uid);
    if (!target) return;
    target.credit = points.available;
    target.creditDaily = points.dailyLeft;
    target.creditPermanent = points.permanentLeft;
    target.creditAt = Date.now();
    target.creditText = creditTextOf(points);
    target.valid = 'ok';
    target.checkedAt = Date.now();
    target.invalidAt = 0;
  });
  return {
    credit: points.available,
    daily: points.dailyLeft,
    permanent: points.permanentLeft,
    text: creditTextOf(points),
    raw: points.raw,
  };
  });
}

function creditTextOf(points) {
  if (points.available === null || points.available === undefined) return '';
  const parts = [`可用 ${points.available}`];
  if (points.dailyLeft != null) parts.push(`每日 ${points.dailyLeft}`);
  if (points.permanentLeft != null) parts.push(`永久 ${points.permanentLeft}`);
  return parts.join(' · ');
}

/** 批量跑任务，带总预算；超预算的账号标 skipped。 */
async function runWithBudget(items, run, budgetMs) {
  const list = Array.isArray(items) ? items : [];
  const budget = Number(budgetMs) > 0 ? Number(budgetMs) : BATCH_BUDGET_MS;
  const startedAt = Date.now();
  const results = [];
  for (const item of list) {
    if (Date.now() - startedAt >= budget) {
      results.push({
        uid: item && item.uid,
        name: (item && item.name) || '',
        ok: false,
        outcome: 'skipped',
        message: '已跳过：本批耗时超预算，稍后自动重试',
      });
      continue;
    }
    results.push(await run(item));
  }
  return results;
}

module.exports = {
  POINTS_TIMEOUT_MS,
  BATCH_BUDGET_MS,
  creditTextOf,
  refreshPoints,
  runWithBudget,
};
