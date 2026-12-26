import { hostCall, log as sdkLog, providers } from '@jieapi/plugin-sdk';
import { readConfig, writeConfig, type PluginConfig } from '../core/config';
import * as gateway from '../core/gateway';
import * as systemLog from '../core/system-log';

export function logLine(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
  systemLog.push(level, message);
  try {
    sdkLog(`[${level}] ${message}`);
  } catch {
    // 测试或非宿主环境没有系统日志通道
  }
}

export function lanUrlFor(port: number): string {
  const addresses = gateway.lanAddresses();
  return addresses.length > 0 ? `http://${addresses[0]}:${port}` : '';
}

export function providerSpecs(port: number): Array<{
  providerId: string;
  name: string;
  format: 'openai';
  baseUrl: string;
}> {
  return [
    {
      providerId: 'workbuddy-local',
      name: 'WorkBuddy（插件内置）',
      format: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`
    }
  ];
}

let legacyProvidersCleaned = false;

async function cleanupLegacyProviders(): Promise<void> {
  if (legacyProvidersCleaned) return;
  legacyProvidersCleaned = true;
  try {
    const result = await hostCall(
      'host.providers.unregister' as never,
      { providerId: 'workbuddy-claude' } as never
    );
    if (result && typeof result === 'object' && (result as { removed?: boolean }).removed) {
      logLine('info', '已移除旧版 workbuddy-claude 供应商（Claude 模型现由 OpenAI 兼容供应商转接）');
    }
  } catch {
    // 旧宿主或供应商不存在时忽略
  }
}

export async function registerProviders(port: number): Promise<Array<Record<string, unknown>>> {
  await cleanupLegacyProviders();
  const results: Array<Record<string, unknown>> = [];
  for (const provider of providerSpecs(port)) {
    try {
      const result = await providers.register(provider);
      results.push({ providerId: provider.providerId, ok: true, created: result.created });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logLine('warn', `提供商注册跳过（${provider.providerId}）：${message}`);
      results.push({ providerId: provider.providerId, ok: false, error: message });
    }
  }
  return results;
}

function gatewayOptions(): { log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void } {
  return { log: (level, message) => logLine(level, message) };
}

let startupTask: Promise<void> | null = null;
let lastStartError = '';
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
const MAX_START_RETRIES = 6;

function clearStartRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  retryAttempt = 0;
}

export function cancelStartRetry(): void {
  clearStartRetry();
}

function scheduleStartRetry(): void {
  if (retryTimer || retryAttempt >= MAX_START_RETRIES) return;
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (gateway.isRunning()) {
      retryAttempt = 0;
      return;
    }
    void ensureGateway().then((result) => {
      if (result.running) logLine('info', `网关已启动（端口重试 ${retryAttempt} 次后成功）`);
    });
  }, Math.min(1000 * retryAttempt, 5000));
}

export async function ensureGateway(): Promise<{ running: boolean; port: number; error?: string }> {
  const cfg = readConfig();
  if (gateway.isRunning()) {
    lastStartError = '';
    clearStartRetry();
    return { running: true, port: gateway.port() };
  }
  try {
    const result = await gateway.start(cfg.port, cfg.lan === true ? '0.0.0.0' : '127.0.0.1', gatewayOptions());
    lastStartError = '';
    clearStartRetry();
    return { running: true, port: result.port };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lastStartError = message;
    logLine('error', `网关启动失败：${message}`);
    if ((error as { code?: string }).code === 'EADDRINUSE') scheduleStartRetry();
    return { running: false, port: cfg.port, error: message };
  }
}

/** 插件进程启动即尝试拉起网关，不依赖宿主 hook 的到达时机。 */
export function autoStartGateway(): void {
  if (startupTask) return;
  startupTask = ensureGateway().then(() => undefined);
}

export async function waitForStartup(): Promise<void> {
  if (startupTask) await startupTask;
}

export async function gatewaySnapshot(): Promise<{
  running: boolean;
  port: number;
  host: string;
  lan: boolean;
  baseUrl: string;
  claudeUrl: string;
  lanUrl: string;
  error?: string;
}> {
  await waitForStartup();
  const cfg = readConfig();
  const running = gateway.isRunning();
  const port = running ? gateway.port() : cfg.port;
  const host = running ? gateway.bindHost() : cfg.lan === true ? '0.0.0.0' : '127.0.0.1';
  const lan = host === '0.0.0.0';
  return {
    running,
    port,
    host,
    lan,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    claudeUrl: `http://127.0.0.1:${port}`,
    lanUrl: lan ? lanUrlFor(port) : '',
    ...(!running && lastStartError ? { error: lastStartError } : {})
  };
}

export async function startGateway(args: { port?: number; lan?: boolean } = {}): Promise<Record<string, unknown>> {
  await waitForStartup();
  clearStartRetry();
  const cfg = readConfig();
  const port = args.port === undefined ? cfg.port : Number(args.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
  const lan = args.lan === undefined ? cfg.lan === true : args.lan === true;
  if (port !== cfg.port || lan !== cfg.lan) writeConfig({ ...cfg, port, lan });
  const host = lan ? '0.0.0.0' : '127.0.0.1';
  let restarted = false;
  if (gateway.isRunning() && (gateway.port() !== port || gateway.bindHost() !== host)) {
    await gateway.stop();
    restarted = true;
  }
  const started = await gateway.start(port, host, gatewayOptions());
  lastStartError = '';
  await registerProviders(started.port);
  if (restarted) logLine('info', `网关已重启：${host}:${started.port}`);
  return { ok: true, ...(await gatewaySnapshot()), restarted };
}

export async function stopGateway(): Promise<{ ok: true; stopped: boolean; running: false }> {
  await waitForStartup();
  clearStartRetry();
  lastStartError = '';
  const result = await gateway.stop();
  logLine('info', '网关已停止');
  return { ok: true, stopped: result.stopped, running: false };
}

export async function applyConfig(next: PluginConfig): Promise<{ restarted: boolean; status: Awaited<ReturnType<typeof gatewaySnapshot>> }> {
  await waitForStartup();
  clearStartRetry();
  const previous = readConfig();
  const wasRunning = gateway.isRunning();
  const oldHost = wasRunning ? gateway.bindHost() : previous.lan === true ? '0.0.0.0' : '127.0.0.1';
  const oldPort = wasRunning ? gateway.port() : previous.port;
  const newHost = next.lan === true ? '0.0.0.0' : '127.0.0.1';
  const endpointChanged = oldPort !== next.port || oldHost !== newHost;
  writeConfig(next);
  let restarted = false;
  if (wasRunning && endpointChanged) {
    await gateway.stop();
    try {
      const started = await gateway.start(next.port, newHost, gatewayOptions());
      lastStartError = '';
      await registerProviders(started.port);
      restarted = true;
      logLine('info', `网关已重启：${newHost}:${started.port}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeConfig(previous);
      let recovery = '';
      try {
        const started = await gateway.start(oldPort, oldHost, gatewayOptions());
        await registerProviders(started.port);
      } catch (recoveryError) {
        recovery = `；旧监听恢复失败：${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`;
      }
      lastStartError = message;
      logLine('error', `新端口启动失败：${message}${recovery}`);
      throw new Error(`新端口启动失败：${message}${recovery}`);
    }
  } else if (endpointChanged) {
    await registerProviders(next.port).catch(() => {});
  }
  return { restarted, status: await gatewaySnapshot() };
}
