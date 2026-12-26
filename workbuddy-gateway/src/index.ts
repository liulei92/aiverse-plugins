import { definePlugin, hostCall } from '@jieapi/plugin-sdk';
import { attachHost } from './core/store';
import { hooks } from './handlers/hooks';
import { tools } from './handlers/tools';
import { uiHandlers } from './handlers/ui';
import { autoStartGateway } from './handlers/runtime';

// 宿主二进制 IPC 尚未绑定插件→宿主请求（PluginRuntimeManager 未传 onBinaryRequest），
// 建连后 SDK 的 hostCall 会走二进制通道并报 BINARY_UNSUPPORTED（如 host.secrets.set）。
// 删除 IPC 环境变量让 SDK 走稳定的 NDJSON 通道；宿主修复后可移除这两行。
delete process.env.AICODE_IPC_SOCKET;
delete process.env.AICODE_IPC_TOKEN;

attachHost((method, params) => hostCall(method as never, params as never) as Promise<unknown>);

definePlugin({
  handlers: { ...tools, ...uiHandlers, ...hooks }
});

// 插件进程拉起就尝试启动网关（宿主首次启用/热重载/hook 未到达时也能自动起）。
autoStartGateway();
