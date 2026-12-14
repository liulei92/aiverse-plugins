'use strict';

/**
 * 每日签到与积分刷新。
 *
 * 语义照 magpie：按北京时间日去重（per-account lastCheckinDate），单号 25s 预算，
 * 失败不谎报成功、由后续钩子事件重试。
 *
 * 钩子只有 app.started 与 agent.request.started 两个：用户不聊天、App 也不重启时不会重试，
 * 所以页面文案不承诺「半小时后一定重试」。
 */

const accounts = require('./accounts');
const dumate = require('./dumate');
const pointsUsage = require('./points');
const calllog = require('./logs');
const accountLock = require('./account-lock');

const CHECKIN_BUDGET_MS = 25 * 1000;
// 页面一次 ui.invoke 上限 60s，批量任务留 5s 余量
const BATCH_BUDGET_MS = 55 * 1000;
const RETRY_THROTTLE_MS = 30 * 60 * 1000;

const inFlight = new Set();
const lastAttemptAt = new Map();

async function withAccountLock(account, operation) {
  const release = await accountLock.acquire(account.uid, { timeoutMs: 30000 });
  try {
    const current = accounts.find(accounts.listAll(), account.uid);
    if (!current) throw new Error('账号不存在');
    if (!Array.isArray(current.cookies) || !current.cookies.length) throw new Error('账号缺少凭据，请重新登录');
    return await operation(current);
  } finally {
    release();
  }
}

/** 北京时间的日期键（Asia/Shanghai 无夏令时，固定 UTC+8）。 */
function beijingDateKey(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function today() {
  return beijingDateKey(Date.now());
}

/** 跑单个账号的签到，落库并返回结果。单号硬超时 25s（页面一次 ui.invoke 只有 60s）。 */
async function checkinOne(account) {
  if (!account) throw new Error('账号不存在');
  return withAccountLock(account, async (current) => {
    const startedAt = Date.now();
    const result = await dumate.checkin(current.cookies, {
      signal: AbortSignal.timeout(CHECKIN_BUDGET_MS),
    });
    const elapsed = Date.now() - startedAt;
    if (elapsed > CHECKIN_BUDGET_MS) {
      accounts.log('warn', `账号 ${String(current.uid).slice(-4)} 签到耗时 ${elapsed}ms，超过单号预算`);
    }

    await accounts.update((list) => {
      const target = accounts.find(list, current.uid);
      if (!target) return;
      if (result.outcome === 'claimed' || result.outcome === 'done') {
        target.lastCheckinDate = today();
        target.checkinAt = Date.now();
        target.valid = 'ok';
        target.checkedAt = Date.now();
        target.invalidAt = 0;
      }
    });
    return result;
  });
}

/** 刷新单个账号的积分（credit 调度与页面展示共用）。同样卡单号 25s。 */
async function refreshPoints(account) {
  if (!account) throw new Error('账号不存在');
  return withAccountLock(account, async (current) => {
    const points = await dumate.fetchPoints(current.cookies, {
      signal: AbortSignal.timeout(CHECKIN_BUDGET_MS),
    });
    const usageEvent = await accounts.update((list) => {
      const target = accounts.find(list, current.uid);
      if (!target) return null;
      target.credit = points.credit;
      target.creditText = `剩余 ${points.credit}（已用 ${points.used}/${points.total}）`;
      target.creditAt = Date.now();
      target.otherPools = points.otherPools || {};
      target.futurePoints = Number(points.futurePoints) || 0;
      if (points.checkinDone) target.lastCheckinDate = today();
      target.valid = 'ok';
      target.checkedAt = Date.now();
      target.invalidAt = 0;
      return pointsUsage.applySnapshot(target, points);
    });
    if (usageEvent) calllog.push(usageEvent);
    return points;
  });
}

/**
 * 批量跑任务，带总预算。
 *
 * 页面一次 ui.invoke 上限 60s，所以总预算默认 55s：超预算的账号直接标 skipped，
 * 不拖到宿主先超时。单项的耗时由调用方自己的 signal 控制。
 */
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

/**
 * 每日自动签到 + 积分刷新。
 *
 * 幂等且并发安全：同一账号同时只会跑一个任务；失败后 30 分钟内不重复尝试。
 * 钩子事件里直接 await 会把钩子拖住，调用方按需自行决定是否等待。
 */
async function ensureDaily() {
  const list = accounts.listAll().filter((a) => a.enabled !== false && a.valid !== 'invalid');
  const day = today();
  const results = [];
  for (const account of list) {
    const key = String(account.uid);
    if (inFlight.has(key)) continue;
    if (account.lastCheckinDate === day) continue;
    const attempted = lastAttemptAt.get(key) || 0;
    if (Date.now() - attempted < RETRY_THROTTLE_MS) continue;

    inFlight.add(key);
    lastAttemptAt.set(key, Date.now());
    try {
      const result = await checkinOne(account);
      results.push({ uid: account.uid, outcome: result.outcome, message: result.message });
      accounts.log(
        result.outcome === 'failed' ? 'warn' : 'info',
        `自动签到 ${account.name || String(account.uid).slice(-4)}: ${result.message}`,
      );
      if (result.outcome === 'claimed' || result.outcome === 'done') {
        try {
          await refreshPoints(account);
        } catch (e) {
          accounts.log('warn', `签到后刷新积分失败：${e.message}`);
        }
      }
    } catch (e) {
      const signIn = e && e.signIn === 'expired';
      if (signIn) {
        await accounts.update((all) => {
          const target = accounts.find(all, account.uid);
          if (!target) return;
          target.valid = 'invalid';
          target.checkedAt = Date.now();
          target.invalidAt = Date.now();
        });
      }
      results.push({ uid: account.uid, outcome: 'failed', message: e.message });
      accounts.log('warn', `自动签到失败 ${account.name || String(account.uid).slice(-4)}: ${e.message}`);
    } finally {
      inFlight.delete(key);
    }
  }
  return results;
}

module.exports = {
  CHECKIN_BUDGET_MS,
  BATCH_BUDGET_MS,
  RETRY_THROTTLE_MS,
  beijingDateKey,
  today,
  checkinOne,
  refreshPoints,
  ensureDaily,
  runWithBudget,
  _lastAttemptAt: lastAttemptAt,
};