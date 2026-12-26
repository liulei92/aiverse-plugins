<template>
  <div class="aicode-page">
    <header v-if="showHeader" class="aicode-page-header">
      <aicode-icon-button label="返回" @click="close">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="19" y1="12" x2="5" y2="12"></line>
          <polyline points="12 19 5 12 12 5"></polyline>
        </svg>
      </aicode-icon-button>
      <h1 class="aicode-page-title">WorkBuddy 网关</h1>
    </header>
    <main class="page-content">
      <router-view />
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { AicodePageContext } from '@jieapi/plugin-sdk/page';

// 插件配置页由宿主提供顶栏，页面不再画 header。
const ctx = ref<AicodePageContext | null>(null);
const showHeader = computed(() => !!ctx.value && ctx.value.pageId !== 'config');

onMounted(async () => {
  const context = await aicode.context();
  if ('overlayId' in context) return;
  ctx.value = context;
});

async function close() {
  await aicode.ui.close();
}
</script>

<style>
* {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  padding: 0;
}

body {
  background: var(--aicode-page-bg);
  color: var(--aicode-on-surface);
  font-family: var(--aicode-font-sans);
  font-size: calc(13px * var(--aicode-font-scale));
  line-height: 1.45;
  -webkit-text-size-adjust: 100%;
}

.aicode-page {
  min-height: 100vh;
}

.page-content {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 860px;
  margin: 0 auto;
  padding: 4px 12px 8px;
}
</style>
