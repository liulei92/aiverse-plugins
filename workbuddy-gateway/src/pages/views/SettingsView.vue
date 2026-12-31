<template>
  <p v-if="error" class="aicode-error page-error">{{ error }}</p>

  <aicode-group title="访问密钥">
    <div class="key-row">
      <aicode-input v-model="apiKeyText" type="password" placeholder="未设置（任意 Key 放行）" />
      <aicode-button compact :disabled="!apiKeyText" @click="copyText(apiKeyText, '访问密钥')">复制</aicode-button>
    </div>
    <div class="group-actions">
      <aicode-button compact variant="primary" :disabled="saving" @click="generateKey">生成密钥</aicode-button>
      <aicode-button compact :disabled="saving || !state.apiKeyRequired" @click="clearKey">关闭校验</aicode-button>
    </div>
    <p class="hint-text">访问密钥为空时任意 Key 放行；宿主提供商里 Key 随便填一个，填了访问密钥时两边要一致。</p>
  </aicode-group>

  <aicode-group title="网络">
    <aicode-field label="监听端口">
      <aicode-input v-model="portText" placeholder="8957" />
    </aicode-field>
    <div class="switch-row">
      <div class="switch-text">
        <span class="switch-title">局域网访问</span>
        <span class="switch-sub">开启后监听 0.0.0.0，保存时会重启网关</span>
      </div>
      <aicode-switch v-model="lan" />
    </div>
  </aicode-group>

  <aicode-group title="路由与策略">
    <aicode-field label="调度策略">
      <aicode-select v-model="strategy" :options="strategyOptions" />
    </aicode-field>
    <p class="hint-text policy-hint">顺序按账号列表取号；轮转按区域依次轮到下一个账号；额度优先按最近查询到的剩余积分从多到少（未查过额度的账号排后）；临期优先按剩余积分最早到期的账号先用。额度优先/临期优先在选号时会节流刷新过期额度。会话粘性开启时，同一会话仍优先固定账号。</p>
    <div class="switch-row">
      <div class="switch-text">
        <span class="switch-title">会话粘性</span>
        <span class="switch-sub">同一会话尽量固定同一个账号</span>
      </div>
      <aicode-switch v-model="sessionSticky" />
    </div>
    <aicode-field label="单请求最多换号数">
      <aicode-input v-model="maxAccountsText" placeholder="3" />
    </aicode-field>
    <div class="switch-row">
      <div class="switch-text">
        <span class="switch-title">仅免费模型</span>
        <span class="switch-sub">只列出免费模型，付费模型请求在网关直接拒绝</span>
      </div>
      <aicode-switch v-model="freeOnly" />
    </div>
    <div class="switch-row">
      <div class="switch-text">
        <span class="switch-title">统计国内 deepseek-v4.1-flash 日 token</span>
        <span class="switch-sub">国内版默认只看 429 拒绝态；开启后按本机日志估算并参与路由</span>
      </div>
      <aicode-switch v-model="cnFlashEstimate" />
    </div>
    <div class="switch-row">
      <div class="switch-text">
        <span class="switch-title">统计国际版免费模型 token 窗口</span>
        <span class="switch-sub">国际版默认仅展示；开启后按本机日志估算（deepseek 50M/24h、kimi 25M/5h）并参与选号</span>
      </div>
      <aicode-switch v-model="aiFlashEstimate" />
    </div>
    <div class="switch-row">
      <div class="switch-text">
        <span class="switch-title">隐藏 Harness 名称</span>
        <span class="switch-sub">配置已保存，提示词改写尚未接入（后续版本生效）</span>
      </div>
      <aicode-switch v-model="hideHarnessName" />
    </div>
    <div class="group-actions">
      <aicode-button variant="primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存设置' }}</aicode-button>
    </div>
  </aicode-group>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { invoke, onPageVisible, toast } from '../format';

interface StateSnapshot {
  port: number;
  lan: boolean;
  apiKey: string;
  apiKeyRequired: boolean;
  strategy: string;
  sessionSticky: boolean;
  maxAccountsPerRequest: number;
  freeOnly: boolean;
  hideHarnessName: boolean;
  cnFlashEstimate: boolean;
  aiFlashEstimate: boolean;
}

const state = ref<StateSnapshot>({
  port: 8957,
  lan: false,
  apiKey: '',
  apiKeyRequired: false,
  strategy: 'order',
  sessionSticky: true,
  maxAccountsPerRequest: 3,
  freeOnly: false,
  hideHarnessName: false,
  cnFlashEstimate: false,
  aiFlashEstimate: false
});
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const portText = ref('8957');
const lan = ref(false);
const apiKeyText = ref('');
const strategy = ref('order');
const strategyOptions = [
  { label: '顺序', value: 'order' },
  { label: '轮转', value: 'roundrobin' },
  { label: '额度优先', value: 'credit' },
  { label: '临期优先', value: 'expiry' }
];
const sessionSticky = ref(true);
const maxAccountsText = ref('3');
const freeOnly = ref(false);
const hideHarnessName = ref(false);
const cnFlashEstimate = ref(false);
const aiFlashEstimate = ref(false);

function applyState(next: StateSnapshot): void {
  state.value = next;
  portText.value = String(next.port || 8957);
  lan.value = next.lan === true;
  apiKeyText.value = next.apiKey || '';
  strategy.value = next.strategy || 'order';
  sessionSticky.value = next.sessionSticky !== false;
  maxAccountsText.value = String(next.maxAccountsPerRequest || 3);
  freeOnly.value = next.freeOnly === true;
  hideHarnessName.value = next.hideHarnessName === true;
  cnFlashEstimate.value = next.cnFlashEstimate === true;
  aiFlashEstimate.value = next.aiFlashEstimate === true;
}

async function load(force = false): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const next = await invoke<StateSnapshot>('ui.state');
    // 有未保存改动时不覆盖用户草稿；保存成功后用 force 重新读入口径
    if (!force && isDirty()) return;
    applyState(next);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

function isDirty(): boolean {
  return (
    portText.value !== String(state.value.port || 8957) ||
    lan.value !== (state.value.lan === true) ||
    apiKeyText.value !== (state.value.apiKey || '') ||
    strategy.value !== (state.value.strategy || 'order') ||
    sessionSticky.value !== (state.value.sessionSticky !== false) ||
    maxAccountsText.value !== String(state.value.maxAccountsPerRequest || 3) ||
    freeOnly.value !== (state.value.freeOnly === true) ||
    hideHarnessName.value !== (state.value.hideHarnessName === true) ||
    cnFlashEstimate.value !== (state.value.cnFlashEstimate === true) ||
    aiFlashEstimate.value !== (state.value.aiFlashEstimate === true)
  );
}

async function save(): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    const port = Number(portText.value);
    const maxAccounts = Number(maxAccountsText.value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
    if (!Number.isInteger(maxAccounts) || maxAccounts < 1 || maxAccounts > 10) throw new Error('单请求最多换号数必须在 1-10 之间');
    const res = await invoke<StateSnapshot & { restarted?: boolean }>('ui.save_config', {
      port,
      lan: lan.value,
      strategy: strategy.value,
      sessionSticky: sessionSticky.value,
      maxAccountsPerRequest: maxAccounts,
      freeOnly: freeOnly.value,
      hideHarnessName: hideHarnessName.value,
      cnFlashEstimate: cnFlashEstimate.value,
      aiFlashEstimate: aiFlashEstimate.value
    });
    await toast(res.restarted ? '已保存并重启网关' : '已保存');
    await load(true);
  } catch (e) {
    await toast(`保存失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    saving.value = false;
  }
}

async function generateKey(): Promise<void> {
  try {
    const res = await invoke<{ apiKey: string; apiKeyRequired: boolean }>('ui.set_api_key', { mode: 'generate' });
    apiKeyText.value = res.apiKey || '';
    state.value.apiKey = res.apiKey || '';
    state.value.apiKeyRequired = res.apiKeyRequired;
    await toast('已生成访问密钥，复制后填进提供商');
  } catch (e) {
    await toast(`生成失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

async function clearKey(): Promise<void> {
  try {
    await invoke('ui.set_api_key', { mode: 'clear' });
    apiKeyText.value = '';
    state.value.apiKey = '';
    state.value.apiKeyRequired = false;
    await toast('已关闭访问校验（任意 Key 放行）');
  } catch (e) {
    await toast(`操作失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

async function copyText(text: string, label: string): Promise<void> {
  const value = String(text || '').trim();
  if (!value) return;
  try {
    await aicode.clipboard.write(value);
    await toast(`已复制${label}`);
  } catch {
    await toast('复制失败，请手动选择复制');
  }
}

let stopVisible: (() => void) | null = null;

onMounted(() => {
  void load();
  stopVisible = onPageVisible(() => {
    void load();
  });
});

onUnmounted(() => {
  stopVisible?.();
});
</script>

<style scoped>
.page-error {
  margin: 0;
  padding: 0 12px 6px;
}

.group-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 5px;
  padding: 4px 12px 8px;
}

.hint-text {
  margin: 0;
  padding: 2px 12px 8px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
  line-height: 1.45;
}

.policy-hint {
  padding-top: 0;
}

.key-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 12px 0;
}

.key-row :deep(.aicode-password-field) {
  flex: 1;
  min-width: 0;
}

.key-row > :deep(.aicode-input) {
  flex: 1;
  min-width: 0;
}

.key-row :deep(.aicode-input) {
  width: 100%;
}

.key-row :deep(.aicode-button) {
  flex: none;
  min-height: 38px;
}

.switch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-top: 1px solid var(--aicode-subtle-border);
}

.switch-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.switch-title {
  font-size: calc(12.5px * var(--aicode-font-scale));
  font-weight: 500;
}

.switch-sub {
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
  line-height: 1.4;
}
</style>
