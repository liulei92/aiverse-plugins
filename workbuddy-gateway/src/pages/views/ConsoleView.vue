<template>
  <div class="console-layout">
    <div class="console-content">
      <router-view />
    </div>
    <nav class="tabbar" aria-label="功能分区">
      <button
        v-for="tab in TABS"
        :key="tab.name"
        class="tab"
        :class="{ 'tab-active': current === tab.name }"
        type="button"
        :aria-current="current === tab.name ? 'page' : undefined"
        @click="go(tab.name)"
      >
        {{ tab.label }}
      </button>
    </nav>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { invoke } from '../format';
import { refreshGateway } from '../store';

const TABS = [
  { name: 'accounts', label: '账号' },
  { name: 'models', label: '模型' },
  { name: 'records', label: '记录' },
  { name: 'settings', label: '设置' },
  { name: 'logs', label: '日志' }
];

const route = useRoute();
const router = useRouter();
const current = computed(() => String(route.name || 'accounts'));

function go(name: string) {
  if (route.name !== name) void router.replace({ name });
}

onMounted(() => {
  void refreshGateway();
  void invoke('ui.state').catch(() => {});
});
</script>

<style scoped>
.console-layout {
  display: flex;
  flex-direction: column;
}

.console-content {
  display: flex;
  flex-direction: column;
  gap: var(--aicode-space-sm, 8px);
  /* tab 栏高 48px + 底部安全区 + 8px 间距，保证内容不被固定栏压住 */
  padding-bottom: calc(56px + env(safe-area-inset-bottom, 0px));
}

.tabbar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 55;
  display: flex;
  min-height: 48px;
  padding-bottom: env(safe-area-inset-bottom, 0px);
  border-top: 0.5px solid var(--aicode-subtle-border);
  background: var(--aicode-card-surface);
}

.tab {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 48px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--aicode-on-surface-variant);
  font: inherit;
  font-size: calc(11.5px * var(--aicode-font-scale, 1));
  font-weight: 500;
  cursor: pointer;
}

.tab-active {
  color: var(--aicode-primary);
  font-weight: 600;
}
</style>
