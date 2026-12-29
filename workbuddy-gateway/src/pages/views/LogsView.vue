<template>
  <aicode-group title="日志">
    <aicode-segmented v-model="tab" :options="tabs" />
    <div class="group-actions">
      <aicode-button compact :disabled="loading" @click="load(true)">{{ loading ? '刷新中…' : '刷新日志' }}</aicode-button>
      <aicode-button compact variant="danger" @click="clearOpen = true">清空日志</aicode-button>
    </div>
    <p v-if="error" class="aicode-error group-error">{{ error }}</p>
    <p class="hint-text">日志不记录请求正文与凭据，错误文本已脱敏。</p>
  </aicode-group>

  <aicode-group v-if="tab === 'system'" title="系统日志">
    <aicode-empty v-if="!system.length" text="暂无系统日志。" />
    <div v-for="(entry, index) in system" :key="index" class="log-row">
      <span class="log-time">{{ fmtClock(entry.t) }}</span>
      <span class="pill" :class="levelClass(entry.level)">{{ entry.level }}</span>
      <span class="log-text">{{ entry.message }}</span>
    </div>
  </aicode-group>

  <aicode-group v-else title="请求日志">
    <aicode-empty v-if="!calls.length" text="暂无请求日志。" />
    <div v-for="(entry, index) in calls" :key="index" class="log-row">
      <span class="log-time">{{ fmtClock(entry.t) }}</span>
      <span class="pill" :class="statusClass(entry.status)">{{ entry.status === 499 ? '中断' : entry.status || '—' }}</span>
      <span class="log-text">
        <span class="mono">{{ entry.kind || 'call' }} · {{ entry.model || '—' }}</span>
        <span v-if="entry.account"> · 账号尾号 {{ entry.account }}</span>
        <span v-if="entry.ms"> · {{ fmtDuration(entry.ms) }}</span>
        <span v-if="entry.ttftMs"> · 首字 {{ fmtDuration(entry.ttftMs) }}</span>
        <span> · ↑{{ fmtTokens(entry.inputTokens) }} ↓{{ fmtTokens(entry.outputTokens) }} 缓存{{ fmtTokens(entry.cacheRead) }}</span>
        <span v-if="entry.switches"> · 换号 {{ entry.switches }}</span>
        <span v-if="entry.error" class="log-error"> · {{ entry.error }}</span>
      </span>
    </div>
  </aicode-group>

  <aicode-dialog
    v-model="clearOpen"
    title="清空日志"
    message="确认清空系统日志与请求日志？内存与 calls.jsonl 都会清空。"
    confirm-text="清空"
    cancel-text="取消"
    @confirm="clearLogs"
  />
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { fmtClock, fmtDuration, fmtTokens, invoke, onPageVisible, statusClass, toast } from '../format';

interface SystemEntry {
  t: number;
  level: string;
  message: string;
}

interface CallEntry {
  t?: number;
  kind?: string;
  model?: string;
  status?: number;
  ms?: number;
  ttftMs?: number;
  switches?: number;
  account?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheRead?: number | null;
  error?: string;
}

const tab = ref('system');
const tabs = [
  { label: '系统', value: 'system' },
  { label: '请求', value: 'calls' }
];
const system = ref<SystemEntry[]>([]);
const calls = ref<CallEntry[]>([]);
const loading = ref(false);
const error = ref('');
const clearOpen = ref(false);

function levelClass(level: string): string {
  if (level === 'error') return 'bad';
  if (level === 'warn') return 'warn';
  if (level === 'debug') return '';
  return 'ok';
}

async function load(refresh = false): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const res = await invoke<{ system: SystemEntry[]; calls: CallEntry[] }>('ui.logs', { limit: 150 });
    system.value = res.system || [];
    calls.value = res.calls || [];
    if (refresh) await toast('日志已刷新');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

async function clearLogs(): Promise<void> {
  clearOpen.value = false;
  try {
    await invoke('ui.clear_logs', {});
    system.value = [];
    calls.value = [];
    await toast('日志已清空');
  } catch (e) {
    await toast(`清空失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

let stopVisible: (() => void) | null = null;

onMounted(() => {
  void load(false);
  stopVisible = onPageVisible(() => {
    void load(false);
  });
});

onUnmounted(() => {
  stopVisible?.();
});
</script>

<style scoped>
.group-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 5px;
  padding: 4px 12px 6px;
}

.group-error {
  padding: 0 12px 6px;
}

.hint-text {
  margin: 0;
  padding: 0 12px 8px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
}

.log-row {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  padding: 4px 12px;
  border-top: 1px solid var(--aicode-subtle-border);
  font-size: calc(11px * var(--aicode-font-scale));
  line-height: 1.4;
}

.log-row:first-of-type {
  border-top: none;
}

.log-time {
  flex: none;
  color: var(--aicode-subtle-text);
  font-family: var(--aicode-font-mono);
  font-size: calc(10px * var(--aicode-font-scale));
  padding-top: 2px;
}

.log-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.log-error {
  color: var(--aicode-error);
  font-size: calc(10.5px * var(--aicode-font-scale));
  line-height: 1.4;
}

.mono {
  font-family: var(--aicode-font-mono);
}
</style>
