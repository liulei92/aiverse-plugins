<template>
  <aicode-group title="记录">
    <aicode-segmented v-model="tab" :options="tabs" />
    <div class="filter-row">
      <div class="filter-field">
        <span class="filter-label">账号</span>
        <aicode-select v-model="accountFilter" :options="accountOptions" />
      </div>
      <aicode-button compact class="filter-btn" :disabled="loading" @click="load(true)">
        {{ loading ? '刷新中…' : '刷新' }}
      </aicode-button>
    </div>
    <p v-if="error" class="aicode-error group-error">{{ error }}</p>
  </aicode-group>

  <aicode-group v-if="tab === 'checkin'" title="签到记录">
    <aicode-empty v-if="!filteredCheckin.length" text="暂无签到记录。" />
    <div v-for="(item, index) in filteredCheckin" :key="index" class="record-card">
      <div class="record-head">
        <span class="record-model">{{ item.accountName || '账号' }}</span>
        <span class="pill" :class="outcomeClass(item.outcome)">{{ outcomeLabel(item.outcome) }}</span>
        <span v-if="item.credit" class="pill ok">+{{ item.credit }}</span>
        <span v-if="item.streak" class="pill">连签 {{ item.streak }}</span>
        <span v-if="item.manual" class="pill">手动</span>
      </div>
      <div class="record-meta">
        <span>{{ fmtTime(item.at) }}</span>
        <span v-if="item.until">至 {{ fmtTime(item.until) }}</span>
      </div>
      <p v-if="item.message" class="record-message">{{ item.message }}</p>
    </div>
  </aicode-group>

  <aicode-group v-else title="额度包">
    <aicode-empty v-if="!filteredPackages.length" text="暂无额度包记录。" />
    <div v-for="(pkg, index) in filteredPackages" :key="index" class="record-card">
      <div class="record-head">
        <span class="record-model">{{ pkg.accountName }}</span>
        <span class="pill">{{ pkg.name || pkg.code || '额度包' }}</span>
        <span class="pill" :class="pkg.remain > 0 ? 'ok' : 'bad'">剩 {{ pkg.remain }} / {{ pkg.total }}</span>
      </div>
      <div class="record-meta">
        <span class="mono">{{ pkg.code }}</span>
        <span v-if="pkg.type">类型 {{ pkg.type }}</span>
        <span v-if="pkg.endAt">到期 {{ fmtTime(pkg.endAt) }}</span>
      </div>
    </div>
  </aicode-group>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { fmtTime, invoke, onPageVisible, outcomeClass, outcomeLabel, regionLabel, toast } from '../format';

interface CheckinEntry {
  day?: string;
  at: number;
  outcome: string;
  credit?: number;
  streak?: number;
  message?: string;
  until?: number;
  manual?: boolean;
  accountId?: string;
  accountName?: string;
}

interface PackageSummary {
  code: string;
  name: string;
  type: string;
  total: number;
  remain: number;
  used: number;
  endAt: number;
}

interface PackageRow extends PackageSummary {
  accountId: string;
  accountName: string;
}

interface AccountItem {
  id: string;
  name: string;
  uidSuffix: string;
  region: string;
}

const tab = ref('checkin');
const tabs = [
  { label: '签到', value: 'checkin' },
  { label: '额度包', value: 'packages' }
];
const checkin = ref<CheckinEntry[]>([]);
const packageRows = ref<PackageRow[]>([]);
const accounts = ref<AccountItem[]>([]);
const accountFilter = ref('');
const loading = ref(false);
const error = ref('');

const accountOptions = computed(() => [
  { label: '全部账号', value: '' },
  ...accounts.value.map((account) => ({
    label: `${account.name || `账号 ${account.uidSuffix}`}（${regionLabel(account.region)}）`,
    value: account.id
  }))
]);
const filteredCheckin = computed(() => {
  if (!accountFilter.value) return checkin.value;
  return checkin.value.filter((item) => item.accountId === accountFilter.value);
});
const filteredPackages = computed(() => {
  if (!accountFilter.value) return packageRows.value;
  return packageRows.value.filter((item) => item.accountId === accountFilter.value);
});

async function load(refresh = false): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const [records, quota, accountList] = await Promise.all([
      invoke<{ checkin: CheckinEntry[] }>('ui.records', { limit: 100 }),
      invoke<{ results: Array<{ id: string; name: string; quota: { packages?: PackageSummary[] } }> }>(
        'ui.quota',
        refresh ? { refresh: true } : {}
      ),
      invoke<{ accounts: AccountItem[] }>('ui.accounts')
    ]);
    checkin.value = records.checkin || [];
    accounts.value = accountList.accounts || [];
    if (accountFilter.value && !accounts.value.some((account) => account.id === accountFilter.value)) {
      accountFilter.value = '';
    }
    const rows: PackageRow[] = [];
    for (const item of quota.results || []) {
      for (const pkg of item.quota.packages || []) {
        rows.push({ ...pkg, accountId: item.id, accountName: item.name || '账号' });
      }
    }
    packageRows.value = rows;
    if (refresh) await toast('记录已刷新');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

const VISIBLE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
let lastVisibleRefreshAt = Date.now();
let stopVisible: (() => void) | null = null;

onMounted(() => {
  void load(false);
  stopVisible = onPageVisible(() => {
    if (Date.now() - lastVisibleRefreshAt < VISIBLE_REFRESH_INTERVAL_MS) return;
    lastVisibleRefreshAt = Date.now();
    void load(false);
  });
});

onUnmounted(() => {
  stopVisible?.();
});
</script>

<style scoped>
.filter-row {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  padding: 2px 12px 4px;
}

.filter-field {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.filter-label {
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
  line-height: 1.3;
}

.filter-btn {
  flex: none;
  min-height: 38px;
}

.group-error {
  padding: 0 12px 6px;
}

.record-card {
  margin: 0 12px 6px;
  padding: 6px 12px;
  border: 1px solid var(--aicode-subtle-border);
  border-radius: 10px;
  background: var(--aicode-card-surface);
}

.record-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.record-model {
  font-size: calc(12px * var(--aicode-font-scale));
  font-weight: 600;
  word-break: break-all;
}

.record-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  margin-top: 2px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(10.5px * var(--aicode-font-scale));
  line-height: 1.4;
}

.record-message {
  margin: 2px 0 0;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
  word-break: break-word;
}

.mono {
  font-family: var(--aicode-font-mono);
}
</style>
