<template>
  <aicode-group title="模型目录">
    <aicode-info-row label="目录日期" :value="`${asOf || '—'} · 来源 ${sourceText}`" />
    <aicode-info-row label="模型" :value="`${filtered.length} / ${models.length} · 仅免费模型${freeOnly ? '开启' : '关闭'}`" />
    <div class="group-actions">
      <aicode-button compact :disabled="loading" @click="load(true)">{{ loading ? '刷新中…' : '刷新目录' }}</aicode-button>
    </div>
    <div class="filters">
      <aicode-segmented v-model="filter" :options="filterOptions" />
      <aicode-input v-model="keyword" placeholder="搜索模型名或 id" />
    </div>
    <p class="hint-text">无可用账号的区域不返回模型；关闭模型开关后，提供商列表不再返回该模型，请求也会被拒绝。</p>
    <p v-if="error" class="aicode-error group-error">{{ error }}</p>
  </aicode-group>

  <aicode-group title="模型">
    <aicode-empty v-if="!filtered.length && !loading" text="没有匹配的模型。可点「刷新目录」从 /v3/config 重新读取。" />
    <div v-if="filtered.length" class="model-list">
    <div v-for="model in filtered" :key="model.id" class="model-card" :class="{ disabled: model.disabled }">
      <div class="model-head">
        <span class="model-name">{{ model.name }}</span>
        <span class="pill">{{ regionLabel(model.region) }}</span>
        <span v-if="model.free" class="pill ok">免费</span>
        <span v-else-if="typeof model.rate === 'number'" class="pill">x{{ model.rate }}</span>
        <span v-if="model.custom" class="pill">企业自定义</span>
        <span v-if="model.messages" class="pill">Messages</span>
        <span v-if="model.disabled" class="pill bad">已停用</span>
        <aicode-switch
          class="model-switch"
          :model-value="model.disabled !== true"
          @update:modelValue="toggleModel(model, $event)"
        />
      </div>
      <div class="model-id mono">{{ model.id }}</div>
      <div class="model-meta">
        <span>上下文 {{ fmtTokens(model.context_length) }}</span>
        <span v-if="model.max_output_tokens">输出 {{ fmtTokens(model.max_output_tokens) }}</span>
        <span>{{ model.supports_vision ? '支持图片' : '仅文本' }}</span>
        <span v-if="typeof model.rate_was === 'number'">原价 x{{ model.rate_was }}</span>
      </div>
      <div v-if="model.reasoning_levels?.length" class="model-meta">
        <span>effort：{{ model.reasoning_levels.join(' / ') }}</span>
        <span v-if="model.default_effort">默认 {{ model.default_effort }}</span>
      </div>
    </div>
    </div>
  </aicode-group>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { fmtTokens, invoke, onPageVisible, regionLabel, toast } from '../format';

interface ModelItem {
  id: string;
  name: string;
  context_length?: number;
  max_output_tokens?: number;
  tool_call?: boolean;
  supports_vision?: boolean;
  supports_reasoning?: boolean;
  reasoning_levels?: string[];
  default_effort?: string;
  free?: boolean;
  rate?: number;
  rate_was?: number;
  region?: string;
  messages?: boolean;
  custom?: boolean;
  disabled?: boolean;
}

interface ModelsResponse {
  models: ModelItem[];
  asOf: string;
  freeOnly: boolean;
  sources?: Record<string, string>;
}

const models = ref<ModelItem[]>([]);
const asOf = ref('');
const freeOnly = ref(false);
const sources = ref<Record<string, string>>({});
const loading = ref(false);
const toggling = ref(false);
const error = ref('');
const filter = ref('all');
const keyword = ref('');
const filterOptions = [
  { label: '全部', value: 'all' },
  { label: '国内', value: 'cn' },
  { label: '国际', value: 'global' },
  { label: '免费', value: 'free' }
];

const sourceText = computed(() => {
  const entries = Object.entries(sources.value || {});
  if (!entries.length) return '无可用账号';
  return entries.map(([region, source]) => `${regionLabel(region)}：${source === 'live' ? '实时' : '快照兜底'}`).join(' · ');
});

const filtered = computed(() => {
  const text = keyword.value.trim().toLowerCase();
  return models.value.filter((model) => {
    if (filter.value === 'cn' && model.region !== 'cn') return false;
    if (filter.value === 'global' && model.region !== 'global') return false;
    if (filter.value === 'free' && model.free !== true) return false;
    if (text && !`${model.id} ${model.name}`.toLowerCase().includes(text)) return false;
    return true;
  });
});

async function toggleModel(model: ModelItem, enabled: boolean): Promise<void> {
  if (toggling.value) return;
  toggling.value = true;
  try {
    await invoke('ui.toggle_model', { id: model.id, enabled });
    model.disabled = !enabled;
    await toast(enabled ? `已启用 ${model.id}` : `已停用 ${model.id}`);
  } catch (e) {
    await toast(`操作失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    toggling.value = false;
  }
}

async function load(refresh = false): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const res = await invoke<ModelsResponse>('ui.models', refresh ? { refresh: true } : {});
    models.value = res.models || [];
    asOf.value = res.asOf || '';
    freeOnly.value = res.freeOnly === true;
    sources.value = res.sources || {};
    if (refresh) await toast(`已刷新 ${models.value.length} 个模型`);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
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
  justify-content: flex-end;
  padding: 4px 12px 6px;
}

.group-error {
  padding: 0 12px 6px;
}

.filters {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 2px 12px 6px;
}

.model-list {
  padding-top: 6px;
}

.model-card {
  margin: 0 12px 6px;
  padding: 7px 12px;
  border: 1px solid var(--aicode-subtle-border);
  border-radius: 10px;
  background: var(--aicode-card-surface);
}

.model-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.model-switch {
  margin-left: auto;
}

.hint-text {
  margin: 0;
  padding: 0 12px 4px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(10.5px * var(--aicode-font-scale));
  line-height: 1.35;
}

.model-card.disabled .model-name,
.model-card.disabled .model-id,
.model-card.disabled .model-meta {
  opacity: 0.55;
}

.model-name {
  font-size: calc(13px * var(--aicode-font-scale));
  font-weight: 600;
}

.model-id {
  margin-top: 1px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(10.5px * var(--aicode-font-scale));
  word-break: break-all;
}

.model-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  margin-top: 2px;
  color: var(--aicode-on-surface-variant);
  font-size: calc(11px * var(--aicode-font-scale));
}

.mono {
  font-family: var(--aicode-font-mono);
}
</style>
