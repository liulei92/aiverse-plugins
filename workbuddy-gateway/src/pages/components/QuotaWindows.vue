<template>
  <div class="quota-block">
    <p v-if="error" class="aicode-error quota-error">{{ error }}</p>
    <p v-else-if="notice" class="quota-notice">{{ notice }}</p>
    <div v-else-if="!windows.length && loading" class="quota-skeleton" aria-hidden="true">
      <div v-for="n in 2" :key="n" class="qwin-skel">
        <div class="sk sk-head"></div>
        <div class="sk sk-bar"></div>
        <div class="sk sk-meta"></div>
      </div>
    </div>
    <div v-else-if="!windows.length" class="quota-empty">暂无额度数据</div>
    <div v-else class="quota-list" :class="{ refreshing: loading }">
      <div v-for="(win, index) in windows" :key="index" class="qwin">
        <div class="qwin-head">
          <span class="qwin-name">{{ win.name }}</span>
          <span v-if="win.refused" class="pill bad">已拒绝</span>
          <span v-else-if="win.aside" class="pill">仅展示</span>
          <span class="qwin-used">{{ fmtPercent(win.used) }}</span>
        </div>
        <div class="qbar"><div class="qbar-fill" :class="barClass(win)" :style="{ width: barWidth(win) }"></div></div>
        <div class="qwin-meta">
          <span v-if="win.display">{{ win.display }}</span>
          <span v-if="win.resetsAt">重置 {{ fmtIso(win.resetsAt) }}</span>
          <span v-if="win.runsOutAt">最早到期 {{ fmtIso(win.runsOutAt) }}{{ win.runsOut !== undefined ? `（${win.runsOut}）` : '' }}</span>
          <span v-if="win.outlasts">晚于周期重置 {{ win.outlasts }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { fmtPercent, fmtTime } from '../format';

interface QuotaWindow {
  name: string;
  used?: number;
  display: string;
  aside?: boolean;
  refused?: boolean;
  resetsAt?: string;
  runsOutAt?: string;
  runsOut?: number;
  outlasts?: number;
}

defineProps<{ windows: QuotaWindow[]; error?: string; notice?: string; loading?: boolean }>();

function fmtIso(value?: string): string {
  if (!value) return '—';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? fmtTime(ms) : value;
}

function barWidth(win: QuotaWindow): string {
  const used = typeof win.used === 'number' && Number.isFinite(win.used) ? win.used : 0;
  return `${Math.min(100, Math.max(0, used))}%`;
}

function barClass(win: QuotaWindow): string {
  if (win.refused) return 'bar-bad';
  if (win.aside) return 'bar-muted';
  const used = Number(win.used ?? 0);
  if (used >= 90) return 'bar-bad';
  if (used >= 70) return 'bar-warn';
  return 'bar-ok';
}
</script>

<style scoped>
.quota-block {
  margin-top: 5px;
}

.quota-error {
  margin: 0;
  font-size: calc(11.5px * var(--aicode-font-scale));
}

.quota-notice {
  margin: 0;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
  line-height: 1.4;
}

.quota-empty {
  color: var(--aicode-on-surface-variant);
  font-size: calc(11.5px * var(--aicode-font-scale));
}

.quota-skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.qwin-skel {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.sk-head {
  width: 46%;
  height: 11px;
}

.sk-bar {
  width: 100%;
  height: 4px;
  border-radius: 2px;
}

.sk-meta {
  width: 68%;
  height: 9px;
}

.quota-list {
  transition: opacity 0.18s ease;
}

.quota-list.refreshing {
  opacity: 0.55;
}

.qwin {
  margin-top: 5px;
}

.qwin:first-of-type {
  margin-top: 0;
}

.qwin-head {
  display: flex;
  align-items: center;
  gap: 5px;
}

.qwin-name {
  flex: 1;
  min-width: 0;
  font-size: calc(12px * var(--aicode-font-scale));
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qwin-used {
  flex: none;
  font-size: calc(11.5px * var(--aicode-font-scale));
  font-weight: 600;
}

.qbar {
  height: 4px;
  margin-top: 3px;
  border-radius: 2px;
  background: var(--aicode-surface-variant);
  overflow: hidden;
}

.qbar-fill {
  height: 100%;
  border-radius: 2px;
}

.bar-ok {
  background: var(--aicode-success, #1f8a4c);
}

.bar-warn {
  background: var(--aicode-warning, #a86a12);
}

.bar-bad {
  background: var(--aicode-error, #d2453d);
}

.bar-muted {
  background: var(--aicode-outline, #9a9aa6);
}

.qwin-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  margin-top: 2px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(10.5px * var(--aicode-font-scale));
  line-height: 1.4;
}
</style>
