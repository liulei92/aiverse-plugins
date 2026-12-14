'use strict';

/**
 * 积分刷新与每日签到（签到=Loomy 的每日首登，刷新每日赠送额度）。
 *
 * 语义照上游：first-login 对「当天首登」与「重复调用」都返回成功，
 * 所以判定只用调用前后的每日余额差——涨了才算领取，平了就是已领过。
 * 读不到前置余额就报 failed，不冒充 done。
 *
 * 按北京时间日去重（UTC+8，无夏令时）。批量执行带总预算，
 * 页面一次 ui.invoke 上限 60s，故留 5s 余量，超预算的账号标 skipped。
 */

const accounts = require('./accounts');
const loomy = require('./loomy');
const accountLock = require('./account-lock');

const CHECKIN_BUDGET_MS = 25 * 1000;
const BATCH_BUDGET_MS = 55 * 1000;
const RETRY_THROTTLE_MS = 30 * 60 * 1000;

const inFlight = new Set();
const lastAttemptAt = new Map();

/** 北京时间日期键。 */
function beijingDateKey(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600e3);
  return d.toISOString().slice(0, 10);
}

function today() {
  return beijingDateKey(Date.now());
}

/**
 * 单个账号刷新积分：读双钱包落库，返回给页面用。
 * 登录失效时抛带 signIn='expired' 的错，由调用方标失效。
 */
async function refreshPoints(account) {
  if (!account) throw new Error('账号不存在');
  return accountLock.run(account.uid, async () => {
  const points = await loomy.fetchPoints(account.session, {
    signal: AbortSignal.timeout(CHECKIN_BUDGET_MS),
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

/**
 * 单个账号签到：先读余额，调 first-login，再读一次，按差值判 claimed/done。
 * 返回 { outcome, credit, message }。
 */
async function checkinOne(account) {
  if (!account || !account.session) throw new Error('账号缺少登录态，请重新登录');
  return accountLock.run(account.uid, async () => {
  const read = async () => {
    const points = await loomy.fetchPoints(account.session, {
      signal: AbortSignal.timeout(CHECKIN_BUDGET_MS),
    });
    return points.dailyLeft;
  };

  let before;
  try {
    before = await read();
  } catch (e) {
    if (e && e.signIn === 'expired') throw e;
    // 没有前置读数就没有诚实的 claimed/done 判定，报 failed 而不是默认已领
    return { outcome: 'failed', credit: 0, message: `无法读取签到前余额，未执行每日刷新：${e.message}` };
  }

  let payload;
  try {
    payload = await loomy.firstLogin(account.session);
  } catch (e) {
    if (e && e.signIn === 'expired') throw e;
    return { outcome: 'failed', credit: 0, message: `每日积分刷新失败：${e.message}` };
  }

  let after = loomy.toNum(payload && payload.data && (payload.data.dailyBalance ?? (payload.data.data && payload.data.data.dailyBalance)));
  if (after == null) {
    try {
      after = await read();
    } catch (e) {
      after = before;
    }
  }

  const message = after != null ? `每日赠送积分已刷新（当前 ${after}）` : '每日赠送积分已刷新';
  if (before != null && after != null && after > before) {
    return { outcome: 'claimed', credit: after - before, message: `${message}；今日首登奖励 +${after - before}` };
  }
  return { outcome: 'done', credit: 0, message };
  });
}

/** 落签到结果：claimed/done 记当日已签，同时把积分刷一次。 */
async function applyCheckinResult(account, result) {
  await accounts.update((list) => {
    const current = accounts.find(list, account.uid);
    if (current && (result.outcome === 'claimed' || result.outcome === 'done')) {
      current.lastCheckinDate = today();
      current.checkinAt = Date.now();
      current.checkinCredit = result.credit || 0;
      current.valid = 'ok';
      current.checkedAt = Date.now();
      current.invalidAt = 0;
    }
  });
  const target = accounts.listAllCache().find((a) => String(a.uid) === String(account.uid));
  if (result.outcome === 'claimed' || result.outcome === 'done') {
    try {
      await refreshPoints(target || account);
    } catch (e) {
      // 签到已生效，积分刷新失败不回滚签到结论
    }
  }
  return result;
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

/**
 * 自动签到入口：按日去重、防重入、失败节流。
 * 钩子只有 app.started 与 agent.request.started，用户不聊天也不重启 App 时不会重试，
 * 所以页面文案不承诺「半小时后一定重试」。
 */
async function ensureDaily() {
  const list = (await accounts.listAll())
    .filter((a) => a.enabled !== false && a.valid !== 'invalid' && a.session && Number(a.cooldownUntil) <= Date.now());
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
      const result = await applyCheckinResult(account, await checkinOne(account));
      results.push({ uid: account.uid, outcome: result.outcome, message: result.message });
      accounts.log(
        result.outcome === 'failed' ? 'warn' : 'info',
        `自动签到 ${account.name || String(account.uid).slice(-4)}: ${result.message}`,
      );
    } catch (e) {
      const signIn = e && e.signIn === 'expired';
      if (signIn) {
        await accounts.update((all) => accounts.markInvalid(all, account.uid)).catch(() => {});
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
  creditTextOf,
  refreshPoints,
  checkinOne,
  applyCheckinResult,
  runWithBudget,
  ensureDaily,
};