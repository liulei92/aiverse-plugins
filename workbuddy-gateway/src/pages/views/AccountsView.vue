<template>
  <aicode-group title="网关状态">
    <aicode-row
      title="WorkBuddy 网关"
      :subtitle="subtitle"
      :badge="gatewayStatus.running ? '运行中' : '未启动'"
      :badge-kind="gatewayStatus.running ? 'enabled' : ''"
      :chevron="false"
    />
    <aicode-divider />
    <aicode-info-row label="本机地址" :value="baseUrl" />
    <aicode-info-row label="局域网地址" :value="gatewayStatus.lanUrl || (gatewayStatus.lan ? '监听中，未取得地址' : '未开启')" />
    <aicode-info-row label="账号数" :value="`${gatewayStatus.accounts} 个（启用 ${gatewayStatus.enabled ?? gatewayStatus.accounts}）`" />
    <aicode-divider />
    <div class="group-actions split">
      <span class="version-label">版本 {{ gatewayStatus.version || '—' }}</span>
      <div class="group-buttons">
        <aicode-button compact @click="copyBaseUrl">复制地址</aicode-button>
        <aicode-button compact :disabled="gatewayLoading" @click="refreshAll">{{ loading ? '刷新中…' : '刷新' }}</aicode-button>
        <aicode-button v-if="!gatewayStatus.running" compact variant="primary" :disabled="gatewayLoading" @click="startGateway">启动网关</aicode-button>
        <aicode-button v-else compact variant="danger" :disabled="gatewayLoading" @click="stopGateway">停止网关</aicode-button>
      </div>
    </div>
    <p v-if="gatewayError" class="aicode-error group-error">{{ gatewayError }}</p>
    <p v-else-if="gatewayStatus.error" class="aicode-error group-error">{{ gatewayStatus.error }}</p>
    <p class="hint-text">同账号不要多端同时用：桌面端与插件各持一个 refresh token 会互相顶掉；页面登录/导入会刷新凭证并踢掉原工具。</p>
  </aicode-group>

  <aicode-group title="账号">
    <div class="group-actions split">
      <div class="action-group">
        <aicode-button compact variant="primary" @click="openAdd">添加账号</aicode-button>
        <aicode-button compact :disabled="!exportableCount" @click="openExport">导出</aicode-button>
      </div>
      <div class="action-group">
        <aicode-button compact :disabled="checkinBatchRunning || !accounts.length" @click="startCheckin()">
          {{ checkinBatchRunning ? '签到中…' : '全部签到' }}
        </aicode-button>
        <aicode-button compact :disabled="quotaLoading || anyQuotaRefreshing || !accounts.length" @click="loadQuota(true)">
          {{ quotaLoading ? '额度中…' : '刷新额度' }}
        </aicode-button>
      </div>
    </div>
    <p v-if="error" class="aicode-error group-error">{{ error }}</p>
    <p v-if="exportPath" class="hint-text">已导出凭证（{{ exportTargetName }}）：{{ exportPath }}</p>
    <aicode-empty v-if="initialized && !accounts.length && !loading" text="还没有账号。点「添加账号」用设备码登录、粘贴凭证或 API Key 接入。" />
    <div v-if="!initialized || (loading && !accounts.length)" class="account-skeleton" aria-hidden="true">
      <div v-for="n in 2" :key="n" class="account-card skeleton-card">
        <div class="sk sk-title"></div>
        <div class="sk sk-sub"></div>
        <div class="sk sk-line"></div>
      </div>
    </div>
    <div v-for="account in accounts" :key="account.id" class="account-card" :class="{ collapsed: isCollapsed(account) }">
      <div class="account-head">
        <div class="account-title" @click="toggleCollapse(account)">
          <span class="account-name">{{ account.name || `账号 ${account.uidSuffix}` }}</span>
          <span class="pill">{{ regionLabel(account.region) }}</span>
          <span class="pill">{{ kindLabel(account.kind) }}</span>
          <span v-if="account.invalid" class="pill bad">登录失效</span>
          <span v-if="!account.enabled" class="pill warn">已停用</span>
        </div>
        <aicode-switch :model-value="account.enabled" @update:modelValue="toggleAccount(account, $event)" />
        <button
          class="collapse-btn"
          type="button"
          :aria-expanded="!isCollapsed(account)"
          :aria-label="isCollapsed(account) ? '展开' : '收起'"
          @click="toggleCollapse(account)"
        >
          <svg :class="{ rotated: isCollapsed(account) }" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
      </div>
      <div class="account-body" :class="{ open: !isCollapsed(account) }" :aria-hidden="isCollapsed(account)" :inert="isCollapsed(account)">
        <div class="account-body-inner">
          <div class="account-meta">
            <span>尾号 {{ account.uidSuffix }}</span>
            <span v-if="account.enterpriseName">企业 {{ account.enterpriseName }}</span>
            <span>{{ account.kind === 'api_key' ? 'API Key 账号' : `凭据到期 ${fmtTime(account.expiresAt)}` }}</span>
            <span>最近登录 {{ fmtAgo(account.lastLoginAt) }}</span>
            <span v-if="quotaOf(account)?.plan" class="pill">{{ quotaOf(account)?.plan }}</span>
          </div>
          <quota-windows :windows="quotaOf(account)?.windows || []" :error="quotaOf(account)?.error" :notice="quotaOf(account)?.notice" :loading="isQuotaBusy(account.id)" />
          <div class="account-actions">
            <aicode-button compact :disabled="isQuotaBusy(account.id)" @click="refreshQuotaOne(account)">刷新</aicode-button>
            <aicode-button compact :disabled="isCheckinBusy(account.id)" @click="startCheckin(account.id)">
              {{ isCheckinBusy(account.id) ? '签到中…' : '签到' }}
            </aicode-button>
            <span v-if="account.checkin" class="checkin-inline" :title="account.checkin.message || ''">
              <span class="checkin-label">今日签到</span>
              <span class="pill" :class="outcomeClass(account.checkin.outcome)">{{ outcomeLabel(account.checkin.outcome) }}</span>
              <span v-if="account.checkin.credit" class="checkin-credit">+{{ account.checkin.credit }}</span>
            </span>
            <aicode-button compact class="more-btn" @click="openOrder(account)">更多</aicode-button>
          </div>
        </div>
      </div>
    </div>
  </aicode-group>

  <aicode-bottom-sheet v-model="sheetOpen" title="添加账号">
    <div class="sheet-body">
      <aicode-segmented v-model="addTab" :options="addTabs" />
      <template v-if="addTab === 'login'">
        <aicode-field label="区域">
          <aicode-select v-model="region" :options="regionOptions" />
        </aicode-field>
        <div class="btn-row">
          <aicode-button variant="primary" :disabled="busy" @click="startLogin">
            {{ busy ? '发起中…' : loginSession ? '重新发起登录' : '开始登录' }}
          </aicode-button>
          <aicode-button v-if="loginSession" :disabled="busy" @click="cancelLogin">取消登录</aicode-button>
        </div>
        <div v-if="loginSession" class="sheet-block">
          <div class="hint-text">状态：{{ loginStatusLabel(loginSession.status) }} · 区域：{{ regionLabel(loginSession.region) }} · 剩余约 {{ loginRemainText(loginSession) }}</div>
          <div class="url-box">{{ loginSession.authUrl }}</div>
          <div class="btn-row wrap">
            <aicode-button compact variant="primary" @click="openAuthUrl">打开授权页</aicode-button>
            <aicode-button compact @click="copyText(loginSession.authUrl, '授权链接')">复制链接</aicode-button>
            <aicode-button compact :disabled="busy" @click="checkLoginNow">立即检查</aicode-button>
          </div>
          <p v-if="loginSession.error" class="aicode-error">{{ loginSession.error }}</p>
        </div>
        <p v-if="loginFeedback" class="aicode-error">{{ loginFeedback }}</p>
        <p class="hint-text">开始登录会用系统浏览器打开授权页；授权完成后由后台轮询 auth/token 与 login/account，自动保存账号，无需重复点击。浏览器没弹出时可点上方「打开授权页」或复制链接。</p>
      </template>
      <template v-else-if="addTab === 'import'">
        <aicode-field label="区域">
          <aicode-select v-model="importRegion" :options="importRegionOptions" />
        </aicode-field>
        <aicode-field label="登录凭证">
          <aicode-textarea v-model="importText" placeholder="粘贴一份或多份登录凭证（导出文本直接粘贴）" />
        </aicode-field>
        <div class="btn-row">
          <aicode-button variant="primary" :disabled="busy" @click="importAccount">{{ busy ? '导入中…' : '导入' }}</aicode-button>
        </div>
        <pre v-if="importFeedback" class="feedback">{{ importFeedback }}</pre>
        <p class="hint-text">批量导入支持「导出」复制的文本，或多份凭证用空行 / --- 分隔；「全部」按凭证内容自动识别区域。导入前会先用凭证刷新一次（会踢掉原工具）；加密的 5.6+ 桌面文件无法读取，请改用登录。</p>
      </template>
      <template v-else>
        <aicode-field label="区域">
          <aicode-select v-model="apiRegion" :options="regionOptions" />
        </aicode-field>
        <aicode-field label="API Key">
          <aicode-input v-model="apiKey" placeholder="ck_… / pt_…" />
        </aicode-field>
        <div class="btn-row">
          <aicode-button variant="primary" :disabled="busy" @click="addApiKey">{{ busy ? '添加中…' : '添加 API Key 账号' }}</aicode-button>
        </div>
        <p v-if="keyFeedback" class="aicode-error">{{ keyFeedback }}</p>
        <p class="hint-text">API Key 账号不续期、不能读额度与签到；仅 ck_/pt_ 前缀会拉取实时模型目录。</p>
      </template>
    </div>
  </aicode-bottom-sheet>

  <aicode-bottom-sheet v-model="exportSheetOpen" title="导出凭证">
    <div class="sheet-body">
      <div class="drawer-section">
        <div class="drawer-label">范围</div>
        <div class="btn-row wrap start">
          <aicode-button compact :variant="exportScope === 'all' ? 'primary' : undefined" :disabled="busy || !scopeCount('all')" @click="exportScope = 'all'">
            全部（{{ scopeCount('all') }}）
          </aicode-button>
          <aicode-button compact :variant="exportScope === 'cn' ? 'primary' : undefined" :disabled="busy || !scopeCount('cn')" @click="exportScope = 'cn'">
            国内（{{ scopeCount('cn') }}）
          </aicode-button>
          <aicode-button compact :variant="exportScope === 'global' ? 'primary' : undefined" :disabled="busy || !scopeCount('global')" @click="exportScope = 'global'">
            国外（{{ scopeCount('global') }}）
          </aicode-button>
        </div>
      </div>
      <div class="btn-row">
        <aicode-button compact variant="primary" :disabled="busy || !scopeCount(exportScope)" @click="copyScopedCredentials(exportScope)">
          {{ busy ? '导出中…' : '导出' }}
        </aicode-button>
      </div>
      <p class="hint-text">先选范围，再点「导出」，内容会复制到剪贴板，可直接粘贴到另一版本的「添加账号 → 导入」。API Key 账号不包含在内。</p>
    </div>
  </aicode-bottom-sheet>

  <aicode-bottom-sheet v-model="orderSheetOpen" :title="orderTarget ? (orderTarget.name || `账号 ${orderTarget.uidSuffix}`) : '账号操作'">
    <div class="sheet-body">
      <div class="drawer-section">
        <div class="drawer-label">排序</div>
        <div class="drawer-grid four">
          <aicode-button compact :disabled="busy" @click="moveAccount('top')">置顶</aicode-button>
          <aicode-button compact :disabled="busy" @click="moveAccount('up')">上移</aicode-button>
          <aicode-button compact :disabled="busy" @click="moveAccount('down')">下移</aicode-button>
          <aicode-button compact :disabled="busy" @click="moveAccount('bottom')">置底</aicode-button>
        </div>
      </div>
      <div class="drawer-section">
        <div class="drawer-label">凭证</div>
        <div class="drawer-grid two">
          <aicode-button compact :disabled="!orderTarget" @click="orderTarget && copyCredentials(orderTarget)">复制凭证</aicode-button>
          <aicode-button compact :disabled="!orderTarget" @click="orderTarget && exportCredentials(orderTarget)">导出凭证</aicode-button>
        </div>
      </div>
      <div class="drawer-section">
        <aicode-button compact variant="danger" :disabled="!orderTarget" @click="orderTarget && askRemove(orderTarget)">删除账号</aicode-button>
      </div>
      <p class="hint-text">顺序即账号池选号顺序；会话粘性与冷却仍在选号时生效。</p>
    </div>
  </aicode-bottom-sheet>

  <aicode-dialog
    v-model="removeOpen"
    title="删除账号"
    :message="removeTarget ? `确认删除账号「${removeTarget.name || removeTarget.uidSuffix}」？凭据会从密钥存储移除，不可恢复。` : ''"
    confirm-text="删除"
    cancel-text="取消"
    :confirm-disabled="removing"
    @confirm="removeConfirmed"
  />
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  fmtAgo,
  fmtTime,
  invoke,
  kindLabel,
  onPageVisible,
  outcomeClass,
  outcomeLabel,
  regionLabel,
  toast
} from '../format';
import { gatewayError, gatewayLoading, gatewayStatus, refreshGateway } from '../store';
import QuotaWindows from '../components/QuotaWindows.vue';

interface AccountItem {
  id: string;
  uidSuffix: string;
  name: string;
  nickname: string;
  region: string;
  domain: string;
  enterpriseName: string;
  kind: string;
  enabled: boolean;
  invalid: boolean;
  expiresAt: number;
  refreshExpiresAt: number;
  lastLoginAt: number;
  order: number;
  hasRefresh: boolean;
  hasKey: boolean;
  collapsed?: boolean;
  checkin?: { outcome: string; credit?: number; message?: string; day?: string; at?: number };
}

interface QuotaWindow {
  name: string;
  used?: number;
  display: string;
  amount?: number;
  limit?: number;
  unit?: string;
  aside?: boolean;
  refused?: boolean;
  resetsAt?: string;
  runsOutAt?: string;
  runsOut?: number;
  outlasts?: number;
}

interface QuotaResult {
  plan: string;
  windows: QuotaWindow[];
  error?: string;
  notice?: string;
  signIn?: string;
}

interface LoginSnapshot {
  sessionId: string;
  region: string;
  status: string;
  authUrl: string;
  startedAt: number;
  expiresAt: number;
  account?: { name?: string };
  error?: string;
}

interface CheckinResult {
  id: string;
  name: string;
  region: string;
  outcome: string;
  credit?: number;
  message?: string;
}

interface CheckinJob {
  jobId: string;
  batch: boolean;
  ids: string[];
  running: boolean;
  total: number;
  completed: number;
  results: CheckinResult[];
  error?: string;
}

const accounts = ref<AccountItem[]>([]);
const initialized = ref(false);
const collapsedIds = ref<Record<string, boolean>>({});
const quotas = ref<Record<string, QuotaResult>>({});
const loading = ref(false);
const quotaLoading = ref(false);
const quotaRefreshingIds = ref<Record<string, boolean>>({});
const anyQuotaRefreshing = computed(() => Object.keys(quotaRefreshingIds.value).length > 0);
const error = ref('');
const exportPath = ref('');
const exportTargetName = ref('');

const sheetOpen = ref(false);
const addTab = ref('login');
const addTabs = [
  { label: '登录', value: 'login' },
  { label: '导入', value: 'import' },
  { label: 'API Key', value: 'apiKey' }
];
const regionOptions = [
  { label: '国内版（WorkBuddy）', value: 'cn' },
  { label: '国际版（WorkBuddy AI）', value: 'global' }
];
const importRegionOptions = [{ label: '全部（自动识别）', value: 'all' }, ...regionOptions];
const region = ref('cn');
const importRegion = ref('all');
const apiRegion = ref('cn');
const importText = ref('');
const apiKey = ref('');
const busy = ref(false);
const loginSession = ref<LoginSnapshot | null>(null);
const loginFeedback = ref('');
const importFeedback = ref('');
const keyFeedback = ref('');
let loginTimer: number | null = null;

const orderSheetOpen = ref(false);
const orderTarget = ref<AccountItem | null>(null);
const exportSheetOpen = ref(false);
const exportScope = ref<'all' | 'cn' | 'global'>('all');

function openExport(): void {
  exportScope.value = 'all';
  exportSheetOpen.value = true;
}
const removeOpen = ref(false);
const removeTarget = ref<AccountItem | null>(null);
const removing = ref(false);

const checkinJobs = ref<CheckinJob[]>([]);
const checkinPendingIds = ref<Record<string, boolean>>({});
const checkinBatchPending = ref(false);
const watchedCheckinJobs = new Set<string>();
let checkinTimer: number | null = null;

const checkinBatchRunning = computed(
  () => checkinBatchPending.value || checkinJobs.value.some((job) => job.batch)
);
const checkinBusyIds = computed(() => {
  const ids: Record<string, boolean> = { ...checkinPendingIds.value };
  for (const job of checkinJobs.value) {
    for (const id of job.ids || []) ids[id] = true;
  }
  return ids;
});

function isCheckinBusy(id: string): boolean {
  return checkinBusyIds.value[id] === true;
}

const subtitle = computed(() => {
  if (gatewayError.value) return '状态获取失败';
  if (gatewayLoading.value) return '正在读取网关状态…';
  return gatewayStatus.value.running ? '本地网关正在监听' : '';
});
const baseUrl = computed(() => (gatewayStatus.value.port > 0 ? `http://127.0.0.1:${gatewayStatus.value.port}/v1` : '—'));

function scopeCount(scope: string): number {
  return accounts.value.filter((account) => account.kind !== 'api_key' && (scope === 'all' || account.region === scope)).length;
}

const exportableCount = computed(() => scopeCount('all'));

async function copyBaseUrl(): Promise<void> {
  const value = baseUrl.value;
  if (!value || value === '—') return;
  try {
    await aicode.clipboard.write(value);
    await toast('已复制本机地址');
  } catch {
    await toast('复制失败');
  }
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function loginStatusLabel(status: string): string {
  if (status === 'pending') return '等待授权';
  if (status === 'done') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'cancelled') return '已取消';
  return status;
}

function loginRemainText(session: LoginSnapshot): string {
  const ms = Math.max(0, session.expiresAt - Date.now());
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

async function loadAccounts(): Promise<void> {
  error.value = '';
  try {
    const res = await invoke<{ accounts: AccountItem[] }>('ui.accounts');
    accounts.value = res.accounts || [];
    collapsedIds.value = {};
    gatewayStatus.value.accounts = accounts.value.length;
    gatewayStatus.value.enabled = accounts.value.filter((item) => item.enabled).length;
  } catch (e) {
    error.value = msg(e);
  } finally {
    initialized.value = true;
  }
}

function markQuotaBusy(id: string, busy: boolean): void {
  const next = { ...quotaRefreshingIds.value };
  if (busy) next[id] = true;
  else delete next[id];
  quotaRefreshingIds.value = next;
}

function isQuotaBusy(id: string): boolean {
  return quotaRefreshingIds.value[id] === true;
}

async function fetchQuotaOne(account: AccountItem, refresh: boolean): Promise<void> {
  const res = await invoke<{ results: Array<{ id: string; quota: QuotaResult }> }>(
    'ui.quota',
    refresh ? { id: account.id, refresh: true } : { id: account.id }
  );
  const item = (res.results || [])[0];
  if (item) quotas.value = { ...quotas.value, [item.id]: item.quota };
}

async function refreshQuotaOne(account: AccountItem): Promise<void> {
  if (isQuotaBusy(account.id)) return;
  markQuotaBusy(account.id, true);
  try {
    await fetchQuotaOne(account, true);
  } catch (e) {
    await toast(`刷新额度失败：${msg(e)}`);
  } finally {
    markQuotaBusy(account.id, false);
  }
}

async function loadQuota(refresh = false): Promise<void> {
  if (quotaLoading.value || anyQuotaRefreshing.value) return;
  const list = accounts.value;
  if (!list.length) {
    quotas.value = {};
    return;
  }
  quotaLoading.value = true;
  try {
    await Promise.all(
      list.map(async (account) => {
        markQuotaBusy(account.id, true);
        try {
          await fetchQuotaOne(account, refresh);
        } catch {
          // 单个账号失败不阻塞其他账号
        } finally {
          markQuotaBusy(account.id, false);
        }
      })
    );
  } finally {
    quotaLoading.value = false;
  }
}

async function refreshAll(): Promise<void> {
  loading.value = true;
  try {
    await refreshGateway();
    await loadAccounts();
  } finally {
    loading.value = false;
  }
  void loadQuota();
}

async function startGateway(): Promise<void> {
  try {
    await invoke('tools.start', {});
    await toast('网关已启动');
    await refreshAll();
  } catch (e) {
    await toast(`启动失败：${msg(e)}`);
  }
}

async function stopGateway(): Promise<void> {
  try {
    await invoke('tools.stop', {});
    await toast('网关已停止');
    await refreshAll();
  } catch (e) {
    await toast(`停止失败：${msg(e)}`);
  }
}

function quotaOf(account: AccountItem): QuotaResult | undefined {
  return quotas.value[account.id];
}

function isCollapsed(account: AccountItem): boolean {
  const manual = collapsedIds.value[account.id];
  if (manual !== undefined) return manual;
  if (typeof account.collapsed === 'boolean') return account.collapsed;
  return account.enabled === false;
}

async function toggleCollapse(account: AccountItem): Promise<void> {
  const next = !isCollapsed(account);
  collapsedIds.value = { ...collapsedIds.value, [account.id]: next };
  account.collapsed = next;
  try {
    await invoke('ui.set_collapsed', { id: account.id, collapsed: next });
  } catch (e) {
    collapsedIds.value = { ...collapsedIds.value, [account.id]: !next };
    account.collapsed = !next;
    await toast(`保存折叠状态失败：${msg(e)}`);
  }
}

function openAdd(): void {
  addTab.value = 'login';
  loginSession.value = null;
  loginFeedback.value = '';
  importFeedback.value = '';
  keyFeedback.value = '';
  importText.value = '';
  apiKey.value = '';
  stopLoginTimer();
  sheetOpen.value = true;
}

function stopLoginTimer(): void {
  if (loginTimer !== null) {
    clearInterval(loginTimer);
    loginTimer = null;
  }
}

function ensureLoginTimer(): void {
  if (loginTimer !== null) return;
  loginTimer = window.setInterval(() => {
    void pollLogin();
  }, 1000);
}

async function startLogin(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  loginFeedback.value = '';
  stopLoginTimer();
  try {
    const snapshot = await invoke<LoginSnapshot>('ui.login_start', { region: region.value });
    loginSession.value = snapshot;
    if (snapshot.status === 'pending') {
      ensureLoginTimer();
      if (snapshot.authUrl) void openAuthUrl();
    }
  } catch (e) {
    loginFeedback.value = msg(e);
  } finally {
    busy.value = false;
  }
}

async function pollLogin(force = false): Promise<void> {
  const session = loginSession.value;
  if (!session) return;
  try {
    const next = await invoke<LoginSnapshot | null>('ui.login_poll', {
      sessionId: session.sessionId,
      ...(force ? { force: true } : {})
    });
    if (!next) return;
    loginSession.value = next;
    if (next.status === 'done') {
      stopLoginTimer();
      await toast(`已添加账号：${next.account?.name || '新账号'}`);
      await finishAdd();
    } else if (next.status === 'failed' || next.status === 'cancelled') {
      stopLoginTimer();
      if (next.status === 'failed') loginFeedback.value = next.error || '登录失败';
    }
  } catch (e) {
    loginFeedback.value = msg(e);
  }
}

async function checkLoginNow(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await pollLogin(true);
  } finally {
    busy.value = false;
  }
}

async function resumeLogin(): Promise<void> {
  try {
    const snapshot = await invoke<LoginSnapshot | null>('ui.login_poll', {});
    if (snapshot && snapshot.status === 'pending') {
      loginSession.value = snapshot;
      addTab.value = 'login';
      sheetOpen.value = true;
      ensureLoginTimer();
    }
  } catch {
    // 没有未完成的登录时忽略
  }
}

async function finishAdd(): Promise<void> {
  sheetOpen.value = false;
  loginSession.value = null;
  loginFeedback.value = '';
  importFeedback.value = '';
  keyFeedback.value = '';
  await refreshAll();
}

async function cancelLogin(): Promise<void> {
  const session = loginSession.value;
  stopLoginTimer();
  if (session) {
    try {
      await invoke('ui.login_cancel', { sessionId: session.sessionId });
    } catch {
      // 取消失败不影响页面清理
    }
  }
  loginSession.value = null;
}

async function openAuthUrl(): Promise<void> {
  const url = loginSession.value?.authUrl;
  if (!url) return;
  try {
    await aicode.ui.openUrl(url);
  } catch {
    await toast('打开授权页失败，可复制链接到浏览器打开');
  }
}

async function copyText(text: string, label: string): Promise<void> {
  if (!text) return;
  try {
    await aicode.clipboard.write(text);
    await toast(`已复制${label}`);
  } catch {
    await toast('复制失败，请长按选择复制');
  }
}

async function importAccount(): Promise<void> {
  if (busy.value) return;
  const text = importText.value.trim();
  if (!text) {
    importFeedback.value = '请先粘贴登录凭证';
    return;
  }
  busy.value = true;
  importFeedback.value = '';
  try {
    const res = await invoke<{
      ok: boolean;
      results: Array<{ type: string; name?: string; updated?: boolean; error?: string }>;
    }>('ui.import_credentials', { text, region: importRegion.value });
    const results = res.results || [];
    const added = results
      .filter((item) => item.type === 'success' && !item.updated)
      .map((item) => `已添加：${item.name || '新账号'}`);
    const updated = results
      .filter((item) => item.type === 'success' && item.updated)
      .map((item) => `已更新：${item.name || '新账号'}`);
    const errors = results.filter((item) => item.type === 'failed').map((item) => item.error || '导入失败');
    importFeedback.value = [...added, ...updated, ...errors].join('\n');
    if (res.ok) {
      importText.value = '';
      await toast(`已导入 ${added.length + updated.length} 个账号`);
      await finishAdd();
    }
  } catch (e) {
    importFeedback.value = msg(e);
  } finally {
    busy.value = false;
  }
}

async function addApiKey(): Promise<void> {
  if (busy.value) return;
  const key = apiKey.value.trim();
  if (!key) {
    keyFeedback.value = '请填写 API Key';
    return;
  }
  busy.value = true;
  keyFeedback.value = '';
  try {
    const res = await invoke<{ ok: boolean; account?: { name?: string } }>('ui.add_api_key', {
      key,
      region: apiRegion.value
    });
    await toast(`已添加：${res.account?.name || 'API Key 账号'}`);
    apiKey.value = '';
    await finishAdd();
  } catch (e) {
    keyFeedback.value = msg(e);
  } finally {
    busy.value = false;
  }
}

async function toggleAccount(account: AccountItem, enabled: boolean): Promise<void> {
  try {
    await invoke('ui.toggle_account', { id: account.id, enabled });
    account.enabled = enabled;
    await toast(enabled ? '已启用账号' : '已停用账号');
    await refreshGateway();
  } catch (e) {
    await toast(`操作失败：${msg(e)}`);
  }
}

async function copyCredentials(account: AccountItem): Promise<void> {
  try {
    const res = await invoke<{ text: string }>('ui.copy_credentials', { id: account.id });
    await aicode.clipboard.write(res.text);
    await toast('登录凭证已复制');
  } catch (e) {
    await toast(`复制失败：${msg(e)}`);
  }
}

async function copyScopedCredentials(scope: string): Promise<void> {
  if (busy.value || !scopeCount(scope)) return;
  busy.value = true;
  try {
    const res = await invoke<{ ok: boolean; text: string; count: number; skipped: string[] }>(
      'ui.copy_credentials',
      { scope }
    );
    await aicode.clipboard.write(res.text);
    exportSheetOpen.value = false;
    const skipped = res.skipped && res.skipped.length ? `，跳过 ${res.skipped.length} 个凭据异常账号` : '';
    await toast(`已复制 ${res.count} 个账号的凭证${skipped}`);
  } catch (e) {
    await toast(`导出失败：${msg(e)}`);
  } finally {
    busy.value = false;
  }
}

async function exportCredentials(account: AccountItem): Promise<void> {
  try {
    const res = await invoke<{ path: string }>('ui.export_credentials', { id: account.id });
    exportPath.value = res.path;
    exportTargetName.value = account.name || account.uidSuffix;
    orderSheetOpen.value = false;
    await toast('凭证已导出（0600 权限）');
  } catch (e) {
    await toast(`导出失败：${msg(e)}`);
  }
}

function openOrder(account: AccountItem): void {
  orderTarget.value = account;
  orderSheetOpen.value = true;
}

async function moveAccount(direction: string): Promise<void> {
  const target = orderTarget.value;
  if (!target || busy.value) return;
  busy.value = true;
  try {
    await invoke('ui.move_account', { id: target.id, direction });
    orderSheetOpen.value = false;
    await loadAccounts();
  } catch (e) {
    await toast(`调整失败：${msg(e)}`);
  } finally {
    busy.value = false;
  }
}

function askRemove(account: AccountItem): void {
  orderSheetOpen.value = false;
  removeTarget.value = account;
  removeOpen.value = true;
}

async function removeConfirmed(): Promise<void> {
  const target = removeTarget.value;
  removeOpen.value = false;
  if (!target || removing.value) return;
  removing.value = true;
  try {
    await invoke('ui.remove_account', { id: target.id });
    await toast('账号已删除');
    await refreshAll();
  } catch (e) {
    await toast(`删除失败：${msg(e)}`);
  } finally {
    removing.value = false;
  }
}

function stopCheckinTimer(): void {
  if (checkinTimer !== null) {
    clearInterval(checkinTimer);
    checkinTimer = null;
  }
}

function ensureCheckinTimer(): void {
  if (checkinTimer !== null) return;
  checkinTimer = window.setInterval(() => {
    void pollCheckin();
  }, 1200);
}

function trackCheckinJob(job: CheckinJob): void {
  watchedCheckinJobs.add(job.jobId);
  const rest = checkinJobs.value.filter((item) => item.jobId !== job.jobId);
  checkinJobs.value = job.running ? [...rest, job] : rest;
}

async function startCheckin(id?: string): Promise<void> {
  if (id) {
    if (isCheckinBusy(id)) return;
    checkinPendingIds.value = { ...checkinPendingIds.value, [id]: true };
  } else {
    if (checkinBatchRunning.value) return;
    if (accounts.value.length && accounts.value.every((account) => isCheckinBusy(account.id))) {
      await toast('账号都在签到中');
      return;
    }
    checkinBatchPending.value = true;
  }
  try {
    const job = await invoke<CheckinJob>('ui.checkin', id ? { id } : {});
    if (job.running) {
      trackCheckinJob(job);
      ensureCheckinTimer();
    } else if ((job.results || []).length) {
      await handleCheckinDone([job]);
    }
  } catch (e) {
    await toast(`签到失败：${msg(e)}`);
  } finally {
    if (id) {
      const next = { ...checkinPendingIds.value };
      delete next[id];
      checkinPendingIds.value = next;
    } else {
      checkinBatchPending.value = false;
    }
  }
}

async function pollCheckin(): Promise<void> {
  try {
    const res = await invoke<{ jobs: CheckinJob[] }>('ui.checkin_status', {});
    const all = res.jobs || [];
    checkinJobs.value = all.filter((job) => job.running);
    const finished: CheckinJob[] = [];
    for (const jobId of [...watchedCheckinJobs]) {
      const job = all.find((item) => item.jobId === jobId);
      if (job && job.running) continue;
      watchedCheckinJobs.delete(jobId);
      if (job) finished.push(job);
    }
    if (finished.length) await handleCheckinDone(finished);
    if (!watchedCheckinJobs.size) stopCheckinTimer();
  } catch (e) {
    stopCheckinTimer();
    checkinJobs.value = [];
    await toast(`读取签到状态失败：${msg(e)}`);
  }
}

async function handleCheckinDone(jobs: CheckinJob[]): Promise<void> {
  const results = jobs.flatMap((job) => job.results || []);
  const claimed = results.filter((item) => item.outcome === 'claimed').length;
  const done = results.filter((item) => item.outcome === 'done').length;
  const inactive = results.filter((item) => item.outcome === 'inactive').length;
  const failed = results.filter((item) => item.outcome === 'failed' || item.outcome === 'ineligible').length;
  const parts = [`领取 ${claimed}`, `已签 ${done}`];
  if (inactive) parts.push(`未开放 ${inactive}`);
  if (failed) parts.push(`失败 ${failed}`);
  await toast(`签到完成：${parts.join('、')}`);
  await refreshAll();
}

const VISIBLE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
let lastVisibleRefreshAt = Date.now();
let stopVisible: (() => void) | null = null;

onMounted(() => {
  void refreshAll().then(() => resumeLogin());
  stopVisible = onPageVisible(() => {
    if (Date.now() - lastVisibleRefreshAt < VISIBLE_REFRESH_INTERVAL_MS) return;
    lastVisibleRefreshAt = Date.now();
    void refreshAll();
  });
});

onUnmounted(() => {
  stopVisible?.();
  stopLoginTimer();
  stopCheckinTimer();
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

.group-actions.split {
  align-items: center;
  justify-content: space-between;
}

.action-group {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.group-buttons {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 5px;
}

.version-label {
  flex: none;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
}

.group-error {
  padding: 0 12px 6px;
}

.hint-text {
  margin: 0;
  padding: 2px 12px 8px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11.5px * var(--aicode-font-scale));
  line-height: 1.45;
}

.account-card {
  margin: 0 12px 8px;
  padding: 8px 12px;
  border: 1px solid var(--aicode-subtle-border);
  border-radius: 10px;
  background: var(--aicode-card-surface);
  animation: account-card-in 0.18s ease both;
}

@keyframes account-card-in {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.account-body {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.22s ease;
}

.account-body.open {
  grid-template-rows: 1fr;
}

.account-body-inner {
  min-height: 0;
  overflow: hidden;
}

.skeleton-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  animation: none;
}

.sk-title {
  width: 42%;
  height: 13px;
}

.sk-sub {
  width: 62%;
  height: 10px;
}

.sk-line {
  width: 100%;
  height: 4px;
  border-radius: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .account-card,
  .account-body {
    animation: none;
    transition: none;
  }
}

.account-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.account-title {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
  cursor: pointer;
}

.collapse-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 14px;
  background: transparent;
  color: var(--aicode-on-surface-variant);
  cursor: pointer;
}

.collapse-btn:active {
  background: var(--aicode-surface-variant);
}

.collapse-btn svg {
  width: 16px;
  height: 16px;
  transition: transform 0.15s ease;
}

.collapse-btn svg.rotated {
  transform: rotate(-90deg);
}

.account-name {
  font-size: calc(13.5px * var(--aicode-font-scale));
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.account-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  margin-top: 3px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
  line-height: 1.4;
}

.account-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 6px;
}

.checkin-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 60%;
  overflow: hidden;
  white-space: nowrap;
}

.checkin-label {
  color: var(--aicode-on-surface-variant);
  font-size: calc(10.5px * var(--aicode-font-scale));
}

.checkin-credit {
  color: var(--aicode-success, #1f8a4c);
  font-size: calc(10.5px * var(--aicode-font-scale));
  font-weight: 600;
}

.more-btn {
  margin-left: auto;
}

.sheet-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 2px 2px 6px;
}

.sheet-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.btn-row {
  display: flex;
  gap: 5px;
  align-items: center;
  justify-content: flex-end;
}

.btn-row.start {
  justify-content: flex-start;
}

.btn-row.wrap {
  flex-wrap: wrap;
}

.drawer-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.drawer-label {
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
}

.drawer-grid {
  display: grid;
  gap: 5px;
}

.drawer-grid.four {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.drawer-grid.two {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.drawer-grid :deep(.aicode-button) {
  width: 100%;
  padding: 0 6px;
}

.url-box {
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--aicode-surface-variant);
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
  word-break: break-all;
  line-height: 1.4;
}

.feedback {
  margin: 0;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--aicode-surface-variant);
  font-size: calc(11.5px * var(--aicode-font-scale));
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
