import { createApp } from 'vue';
import { createRouter, createWebHashHistory } from 'vue-router';
import { AicodeUI } from '@jieapi/plugin-sdk/ui';
import '@jieapi/plugin-sdk/ui.css';
import './styles.css';
import App from './index.vue';
import ConsoleView from './views/ConsoleView.vue';
import AccountsView from './views/AccountsView.vue';
import ModelsView from './views/ModelsView.vue';
import RecordsView from './views/RecordsView.vue';
import SettingsView from './views/SettingsView.vue';
import LogsView from './views/LogsView.vue';

// hash 路由：createWebHistory 的路径会被 WebView 主框架导航拦截。
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      component: ConsoleView,
      children: [
        { path: '', redirect: '/accounts' },
        { path: 'accounts', name: 'accounts', component: AccountsView },
        { path: 'models', name: 'models', component: ModelsView },
        { path: 'quota', redirect: { name: 'accounts' } },
        { path: 'records', name: 'records', component: RecordsView },
        { path: 'settings', name: 'settings', component: SettingsView },
        { path: 'logs', name: 'logs', component: LogsView }
      ]
    },
    { path: '/:pathMatch(.*)*', redirect: '/accounts' }
  ]
});

createApp(App).use(AicodeUI).use(router).mount('#app');
