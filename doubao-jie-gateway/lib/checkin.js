'use strict';
const { ProviderError } = require('./errors');

const CAMPAIGN_SCENE = 'pc_incentive_task_mvp_v3';
const SIGNIN_TASK = 'daily_signin';
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/';

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function campaignGroup(launch) {
  return String(launch?.ug_campaign_info?.campaign_group_code ?? '').trim();
}

/** 只读解析签到活动详情。不发起任何领取写请求。 */
function readCheckin(detail) {
  const data = detail?.data ?? detail;
  const tasks = Array.isArray(data?.tasks) ? data.tasks
    : Array.isArray(data?.campaign_group?.tasks) ? data.campaign_group.tasks
      : [];
  const withDaily = tasks.filter((t) => t?.campaign_code && t?.daily_checkin);
  const task = withDaily.find((t) => t.campaign_code === SIGNIN_TASK) ?? withDaily[0];
  if (!task) return { found: false };
  const daily = task.daily_checkin;
  return {
    found: true,
    group: String(task.campaign_group_code ?? CAMPAIGN_SCENE),
    claimed: daily.checked_in_today === true,
    points: num(daily.reward?.reward_amount),
    streak: num(daily.continuous_days),
    lastDate: daily.last_checkin_date ? String(daily.last_checkin_date) : undefined,
    claimable: Number(task.task_status) === 2,
    status: Number(task.task_status),
  };
}

/** 只读查询账号签到状态。失败或未投放都返回可展示的失败状态，不抛错。 */
async function readCheckinState(session) {
  try {
    await session.ready();
    let group = campaignGroup(session.launch);
    if (!group) {
      try { group = campaignGroup(await session.json('/alice/user/launch', {})); } catch { /* 用默认组 */ }
    }
    if (!group) group = CAMPAIGN_SCENE;
    try {
      const state = readCheckin(await session.json(DETAIL_PATH, { campaign_group_code: group }));
      if (!state.found) return { outcome: 'inactive', message: '活动里没有每日签到任务' };
      if (state.claimed) {
        return { outcome: 'done', streak: state.streak, points: state.points, message: `今天已签到${state.streak ? `，连续 ${state.streak} 天` : ''}` };
      }
      if (!state.claimable) {
        return { outcome: 'ineligible', streak: state.streak, points: state.points, message: '今日签到暂不可领：豆包按账号投放这个活动，你的账号当前没被投放' };
      }
      return { outcome: 'ineligible', streak: state.streak, points: state.points, message: '今日未签。豆包把领取限死在电脑版客户端，请在那里点一下' };
    } catch (error) {
      if (error instanceof ProviderError && error.signIn) {
        return { outcome: 'failed', signIn: 'expired', message: `登录已失效：${error.message}` };
      }
      const text = String(error?.message || '');
      if (/campaign not found/i.test(text)) return { outcome: 'inactive', message: '这个账号当前没有投放签到活动' };
      return { outcome: 'failed', message: `查询签到状态失败：${text.slice(0, 240)}` };
    }
  } catch (error) {
    if (error instanceof ProviderError && error.signIn) return { outcome: 'failed', signIn: 'expired', message: `登录已失效：${error.message}` };
    return { outcome: 'failed', message: String(error?.message || error).slice(0, 300) };
  }
}

module.exports = { CAMPAIGN_SCENE, SIGNIN_TASK, DETAIL_PATH, campaignGroup, readCheckin, readCheckinState, _internal: { num, campaignGroup, readCheckin } };
