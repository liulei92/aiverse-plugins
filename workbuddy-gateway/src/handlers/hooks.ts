import type { PluginHandler } from '@jieapi/plugin-sdk';
import * as gateway from '../core/gateway';
import * as login from '../core/login';
import { gatewayStatus } from '../core/status';
import { ensureGateway, logLine, registerProviders } from './runtime';

export const hooks: Record<string, PluginHandler> = {
  'hooks.app_started': async () => {
    try {
      login.resumePersistedLogin({ log: (level, message) => logLine(level, message) });
    } catch {
      // 恢复登录会话失败不影响网关启动
    }
    const started = await ensureGateway();
    const registered = await registerProviders(started.port);
    return {
      ...(await gatewayStatus()),
      ...(started.error ? { error: started.error } : {}),
      providers: registered
    };
  },
  'hooks.plugin_disabled': async () => {
    await gateway.stop();
    logLine('info', 'plugin.disabled：网关已停止');
    return { ok: true, running: false };
  }
};
