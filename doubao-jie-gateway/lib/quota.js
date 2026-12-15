'use strict';
/**
 * 额度：把豆包工作的订阅概况翻译成 magpie 的 usage 结构。
 *
 * 这是「积分兑换出来用」的关键一环：magpie 的账号卡片、`magpie quota`
 * 和网关的 /v1/magpie/quotas 都读这个返回值，路由也能据此在账号之间挑选，
 * 所以 amount / limit 必须给真实计数，不能拿百分比糊过去。
 */
const { DoubaoSession } = require('./doubao-work');
const { ProviderError } = require('./errors');
const { readCheckin, campaignGroup, CAMPAIGN_SCENE, DETAIL_PATH } = require('./checkin');
const accountsLib = require('./accounts');

function num(value) {
  if (value === undefined || value === null || value === '') return undefined
  const result = Number(typeof value === 'string' ? value.replaceAll(',', '') : value)
  return Number.isFinite(result) && result >= 0 ? result : undefined
}

function iso(value) {
  const n = num(value)
  if (!n) return undefined
  return new Date(n < 1e12 ? n * 1000 : n).toISOString()
}

const SECTIONS = [
  ['window_limit_section', '订阅额度'],
  ['incentive_quota_section', '活动赠送'],
  ['enterprise_window_limit_section', '企业额度'],
]

function normalizeQuota(overview, summary, user, checkin, cards) {
  const sections = SECTIONS.filter(([key]) => (summary?.[key]?.window_limit_groups?.length ?? 0) > 0)
  const subscription = overview?.current_subscription || summary?.current_subscription
  // 30 天赠送订阅：能读到这个标记才说得清「你已经有赠送权益」。
  // 以前完全不读，界面看起来像没订阅。
  const gifted = overview?.is_membership_gift === true || overview?.data?.is_membership_gift === true

  const windows = []
  // 判断「这个池用光了，但别的池还有余量」时不能只看 usage_exhausted：
  // 实测有的账号活动赠送额度已经 1600/1600（已用 100%），但服务端仍返回
  // usage_exhausted: false。只看这个标志会让 magpie 拿满格的赠送池当总体进度，
  // 界面上显示「几乎用尽」，而订阅额度其实还剩八成 —— issue #20。
  const exhaustedOf = (key) => {
    const section = summary[key]
    if (!section) return false
    if (section.usage_exhausted === true) return true
    // 退一步按窗口实际用量判断：任意一个窗口用满就算这个池尽力了
    for (const group of section.window_limit_groups || []) {
      for (const window of group.window_limits || []) {
        const used = num(window.used_amount)
        const limit = num(window.total_amount)
        if (used !== undefined && limit !== undefined && limit > 0 && used >= limit) return true
        if (num(window.used_percent) === 100) return true
      }
    }
    return false
  }
  for (const [key, label] of sections) {
    const section = summary[key]
    // 另一类额度池还有余量时，这个池耗尽不算账号不可用
    const alternative = sections.some(([other]) => other !== key && !exhaustedOf(other))
    for (const group of section.window_limit_groups) {
      const limits = group.window_limits || []
      for (const [index, window] of limits.entries()) {
        const amount = num(window.used_amount)
        const limit = num(window.total_amount)
        const used = num(window.used_percent)
        const end = iso(window.end_time)
        const fmt = (value) => value.toLocaleString('en-US')
        // 有总量就显示「已用 / 上限」。used_percent 几乎恒存在（赠送套餐恒为 0），
        // 先判它会永远走百分比分支，把 500 的上限藏起来。
        const hasCounts = amount !== undefined && limit !== undefined
        windows.push({
          name: `${group.feature_group_name || label}${limits.length > 1 ? ` · 窗口${window.window_type ?? index + 1}` : ''}`,
          ...(used === undefined ? {} : { used }),
          ...(amount === undefined ? {} : { amount }),
          ...(limit === undefined ? {} : { limit }),
          unit: '积分',
          // 服务端用 less_than_one_percent 表示「不足 1%」，直接采纳而不是自己算
          ...(window.less_than_one_percent === true ? { usedNote: '不足 1%' } : {}),
          display: hasCounts ? `${fmt(amount)} / ${fmt(limit)} 积分` : '服务端未提供计数',
          // 活动赠送额度到期不会补，用 runsOutAt；订阅额度用 resetsAt
          ...(end ? (key === 'incentive_quota_section'
            ? { runsOutAt: end, ...(hasCounts ? { runsOut: Math.max(0, limit - amount) } : {}) }
            : { resetsAt: end }) : {}),
          aside: exhaustedOf(key) && alternative,
        })
      }
    }
  }

  windows.push(...cardWindows(cards))

  const unsupported = ['package_entitlement_groups', 'quota_package_entitlement_groups', 'enterprise_package_entitlement_groups']
    .some((key) => (summary?.[key]?.length ?? 0) > 0)

  return {
    plan: planLabel(subscription, gifted),
    user,
    ...(subscription?.end_time ? { until: iso(subscription.end_time) } : {}),
    windows: [...windows, ...(checkin ? checkinWindow(checkin) ?? [] : [])],
    ...(unsupported ? { error: '账号含额外额度包，其字段尚未验证；这里只显示服务端已识别的窗口。' } : {}),
  }
}

/** 套餐名；赠送订阅加个标记，免得看着像没订阅 */
function planLabel(subscription, gifted) {
  const base = subscription?.display?.short_name || subscription?.display?.product_name || '豆包工作'
  if (!gifted) return base
  return base.includes('赠送') ? base : `${base}（赠送）`
}

/**
 * 把活动赠送卡做成额度窗口。
 *
 * `/alice/commerce/marketing/card/list/` 里的卡不在 overview 里。免费体验账号
 * 常常只有这里存在额度，不读的话界面显示「暂无额度」，实际是有卡的。
 */
function cardWindows(cards) {
  const list = cards?.data?.cards ?? cards?.cards ?? []
  if (!Array.isArray(list) || !list.length) return []
  return list.map((card) => {
    const track = card.track_params || {}
    const remain = num(track.card_balance)
    const validDays = num(track.valid_days)
    const end = card.expire_time ? iso(Date.parse(card.expire_time)) : undefined
    return {
      name: `${card.source_display_text || '活动赠送'} · ${card.card_key || '额度卡'}`,
      ...(remain === undefined ? {} : { amount: remain }),
      unit: '次',
      ...(end ? { runsOutAt: end } : {}),
      ...(validDays === undefined ? {} : { note: `${validDays} 天有效` }),
      display: remain === undefined ? '服务端未提供计数' : `剩 ${remain} 次`,
      ...(card.usable_on_current_device === false ? { aside: true, usedNote: '当前设备不可用' } : {}),
    }
  })
}

/**
 * 把签到状态做成一个额度窗口。
 *
 * 只做展示，不代签：
 *   - 已签 → 「今日已签 · 连续 N 天」+ usedNote「已领取」
 *   - 未签 → 「今日未签 · 可领 N 额度」+ usedNote「请去豆包电脑版签」
 *
 * 为什么不代签：Web 侧那条路被服务端拒（710010702），而且失败写入会吃掉
 * 当天额度且不可回滚——比签不上更糟。所以宁可让用户多点一下。
 *
 * 状态本身是真查的：读 /alice/ug/campaign/v3/detail/ 里 signin 任务的
 * checked_in_today 与 task_status。查不到就不显示这个窗口，不猜。
 */
function checkinWindow(state) {
  if (!state?.found) return undefined
  const note = state.claimed
    ? `今日已签${state.streak ? ` · 连续 ${state.streak} 天` : ''}`
    : `今日未签${state.points ? ` · 可领 ${state.points} 额度` : ''}`
  return [{
    name: `每日签到（${note}）`,
    ...(state.streak !== undefined ? { streak: state.streak } : {}),
    ...(state.points !== undefined ? { credit: state.points } : {}),
    usedNote: state.claimed ? '已领取' : '请去豆包电脑版签',
  }]
}

const _internal = { num, iso }

/** 只读读取账号签到原始状态，用于额度窗口展示。 */
async function readCheckinForQuota(session) {
  try {
    let group = campaignGroup(session.launch);
    if (!group) {
      try { group = campaignGroup(await session.json('/alice/user/launch', {})); } catch { /* 用默认组 */ }
    }
    if (!group) group = CAMPAIGN_SCENE;
    return readCheckin(await session.json(DETAIL_PATH, { campaign_group_code: group }));
  } catch { return undefined; }
}

/** 单个会话的只读额度汇总。任一瞬时失败都不让整块额度变成「暂时无法获取」。 */
async function fetchQuota(session, options = {}) {
  try {
    await session.ready();
    const settleDelayMs = options.settleDelayMs ?? 400;
    const settle = async (path, body) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { return await session.json(path, body); }
        catch (error) {
          if (error instanceof ProviderError && error.signIn) throw error;
          if (attempt === 1) return undefined;
          if (settleDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
        }
      }
      return undefined;
    };
    const summary = await settle('/alice/commerce/sale/subscription/quota/summary/', { product_line: 'membership' });
    if (!summary || typeof summary !== 'object' || !Object.keys(summary).length) return { error: '额度汇总暂时取不到，稍后会自动重试', windows: [] };
    const overview = await settle('/alice/commerce/sale/subscription/overview/', { product_line: 'membership' });
    const balance = await settle('/alice/commerce/sale/subscription/quota_balance/detail/', { product_line: 'membership' });
    const cards = await settle('/alice/commerce/marketing/card/list/', { status_in: [1, 2, 3, 4], with_limit_status: true });
    const checkin = await readCheckinForQuota(session);
    const normalized = normalizeQuota(overview ?? {}, summary, session.name, checkin, cards);
    const remaining = num(balance?.total_remaining_amount);
    if (remaining !== undefined) normalized.remainingCredit = remaining;
    return normalized;
  } catch (error) {
    if (error instanceof ProviderError && error.signIn) {
      return { error: '豆包登录态已失效，请重新登录账号', signIn: 'expired', windows: [] };
    }
    return { error: String(error?.message || error).slice(0, 300), windows: [] };
  }
}

/** 按账号凭据做额度查询，校验 UID 后再取额度。 */
async function fetchAccountQuota(account, options = {}) {
  const session = new DoubaoSession(account.cookies, options);
  try {
    const identity = await session.ready();
    if (String(identity.uid) !== String(account.uid)) {
      return { error: 'Cookie 对应的账号 UID 与保存记录不匹配', windows: [] };
    }
    const quota = await fetchQuota(session, options);
    if (quota && !quota.error && quota.remainingCredit !== undefined && Number.isFinite(Number(quota.remainingCredit))) {
      await accountsLib.update((list) => { const item = accountsLib.find(list, account.uid); if (!item) return false; item.credit = Number(quota.remainingCredit); item.creditAt = Date.now(); item.creditText = `剩余 ${item.credit}`; return true; }).catch(() => {});
    }
    return quota;
  } catch (error) {
    if (error instanceof ProviderError && error.signIn) {
      return { error: '豆包登录态已失效，请重新登录账号', signIn: 'expired', windows: [] };
    }
    return { error: String(error?.message || error).slice(0, 300), windows: [] };
  }
}

/** tools.quota / ui.quota 共用：uid 存在查单账号，否则查全部账号。 */
async function complete(body = {}, options = {}) {
  const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
  const all = accountsLib.listAll();
  if (uid) {
    const account = accountsLib.find(accountsLib.listAll(), uid);
    if (!account) throw new ProviderError(`账号不存在：${uid}`, 404, 'unknown_account');
    const quota = account.valid === 'invalid' ? { error: '账号登录态已失效', windows: [] } : account.enabled === false ? { error: '账号已停用', windows: [] } : await fetchAccountQuota(account, options);
    return { account: { ...accountsLib.publicView(account), quota } };
  }
  const accounts = [];
  for (const account of all) {
    accounts.push({
      ...accountsLib.publicView(account),
      quota: await fetchAccountQuota(account, options),
    });
  }
  return { accounts };
}

function resetForTest() {
}

module.exports = { normalizeQuota, cardWindows, checkinWindow, fetchQuota, fetchAccountQuota, complete, resetForTest, _internal: { num, iso, readCheckinForQuota } };
