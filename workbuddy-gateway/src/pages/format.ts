export function invoke<T = unknown>(handler: string, args?: Record<string, unknown>): Promise<T> {
  if (typeof aicode === 'undefined' || typeof aicode.invoke !== 'function') {
    return Promise.reject(new Error('请在 AiVerse 中打开'));
  }
  return aicode.invoke<T>(handler, args);
}

export async function toast(message: string): Promise<void> {
  try {
    if (typeof aicode !== 'undefined' && typeof aicode.toast === 'function') await aicode.toast(message);
  } catch {
    // Toast 失败不影响主流程
  }
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function fmtTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtClock(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtAgo(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
}

export function fmtDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function fmtPercent(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value >= 100) return '100%';
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

export function fmtTokens(value?: number | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (Math.abs(value) >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
  return String(value);
}

export function regionLabel(region?: string): string {
  if (region === 'global') return '国际';
  if (region === 'cn') return '国内';
  return region || '—';
}

export function kindLabel(kind?: string): string {
  if (kind === 'api_key') return 'API Key';
  if (kind === 'imported') return '导入';
  if (kind === 'oauth') return '登录';
  return kind || '—';
}

export function outcomeLabel(outcome?: string): string {
  if (outcome === 'claimed') return '已领取';
  if (outcome === 'done') return '已签';
  if (outcome === 'inactive') return '活动未开放';
  if (outcome === 'ineligible') return '不可签';
  if (outcome === 'failed') return '失败';
  return outcome || '—';
}

export function outcomeClass(outcome?: string): string {
  if (outcome === 'claimed') return 'ok';
  if (outcome === 'done') return 'ok';
  if (outcome === 'inactive') return '';
  if (outcome === 'ineligible') return 'warn';
  if (outcome === 'failed') return 'bad';
  return '';
}

export function statusClass(status?: number): string {
  const code = Number(status);
  if (!Number.isFinite(code) || code === 0) return '';
  if (code >= 400) return 'bad';
  if (code === 499) return 'warn';
  return 'ok';
}

/**
 * 页面重新可见时触发回调：宿主 ui.lifecycle 事件 + visibilitychange 兜底。
 * 两个来源可能同时到达，按 500ms 去重；返回清理函数，在 onUnmounted 中调用。
 */
export function onPageVisible(callback: () => void): () => void {
  let lastAt = 0;
  const trigger = () => {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    if (now - lastAt < 500) return;
    lastAt = now;
    callback();
  };
  document.addEventListener('visibilitychange', trigger);
  let offLifecycle: (() => void) | null = null;
  if (typeof aicode !== 'undefined' && aicode.events && typeof aicode.events.on === 'function') {
    offLifecycle = aicode.events.on((event) => {
      if (!event || event.name !== 'ui.lifecycle') return;
      const payload = event.payload as { visible?: boolean } | null | undefined;
      if (payload && payload.visible === true) trigger();
    });
  }
  return () => {
    document.removeEventListener('visibilitychange', trigger);
    if (offLifecycle) offLifecycle();
  };
}
