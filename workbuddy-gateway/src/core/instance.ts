import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export interface GatewayHealth {
  version?: string;
  port?: number;
  pid?: number;
}

export type TakeOverStatus = 'not-ours' | 'other-instance' | 'taken-over' | 'failed';

export interface TakeOverResult {
  status: TakeOverStatus;
  version?: string;
  pids: number[];
}

/** 探测端口上的 /health，确认是否是 WorkBuddy 网关；超时或非本服务返回 null。 */
export function probeGatewayHealth(port: number, timeoutMs = 800): Promise<GatewayHealth | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: GatewayHealth | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(null);
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 4096) req.destroy();
      });
      res.on('end', () => {
        try {
          const body = JSON.parse(raw) as { ok?: unknown; service?: unknown; version?: unknown };
          if (body.ok !== true || body.service !== 'workbuddy-gateway') {
            finish(null);
            return;
          }
          finish({
            ...(typeof body.version === 'string' ? { version: body.version } : {}),
            ...(typeof (body as { pid?: unknown }).pid === 'number' ? { pid: (body as { pid: number }).pid } : {})
          });
        } catch {
          finish(null);
        }
      });
      res.on('error', () => finish(null));
    });
    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
  });
}

function readEnviron(pid: number): Record<string, string> | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    const out: Record<string, string> = {};
    for (const entry of raw.split('\0')) {
      const eq = entry.indexOf('=');
      if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  } catch {
    return null;
  }
}

function ancestorPids(pid: number): Set<number> {
  const out = new Set<number>();
  let current = pid;
  for (let depth = 0; depth < 64; depth += 1) {
    let ppid = 0;
    try {
      const stat = fs.readFileSync(`/proc/${current}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      ppid = Number(fields[1]);
    } catch {
      break;
    }
    if (!Number.isFinite(ppid) || ppid <= 1 || out.has(ppid)) break;
    out.add(ppid);
    current = ppid;
  }
  return out;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 找出与本进程同一插件、同一数据目录的其它进程（宿主热重载后未退出的旧实例）。
 * 宿主按「插件 id@版本」缓存进程，同版本重载不关旧进程，旧实例会继续占着监听端口。
 */
export function findSiblingProcesses(dataDir: string, pluginId: string): number[] {
  const targetDir = path.resolve(dataDir);
  const found: number[] = [];
  // 宿主用 proot 包装启动插件进程，父进程带着同一套 AICODE_* 环境变量；
  // 不排除祖先链会把当前进程自己的父进程（proot 包装器）一起结束，连自己也被带走。
  const ancestors = ancestorPids(process.pid);
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || ancestors.has(pid)) continue;
    const env = readEnviron(pid);
    if (!env) continue;
    const envDir = env.AICODE_DATA_DIR;
    const envPlugin = env.AICODE_PLUGIN_ID;
    if (!envDir || !envPlugin) continue;
    if (envPlugin !== pluginId) continue;
    if (path.resolve(envDir) !== targetDir) continue;
    if (!processAlive(pid)) continue;
    found.push(pid);
  }
  return found;
}

export async function terminateProcess(pid: number, graceMs = 2000): Promise<boolean> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return !processAlive(pid);
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await sleep(100);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 已退出
  }
  await sleep(100);
  return !processAlive(pid);
}

/**
 * 端口被占时的接管：只有确认端口上是 WorkBuddy 网关、且占用者是同一插件同一数据目录的
 * 旧进程时才终止它；正式版/另一份开发版（数据目录不同）不碰，交给用户决定。
 */
function isSameInstance(pid: number, dataDir: string, pluginId: string): boolean {
  if (pid === process.pid) return false;
  const env = readEnviron(pid);
  if (!env) return false;
  const envDir = env.AICODE_DATA_DIR;
  if (!envDir || path.resolve(envDir) !== path.resolve(dataDir)) return false;
  return env.AICODE_PLUGIN_ID === pluginId;
}

export async function takeOverOccupiedPort(options: {
  port: number;
  dataDir: string;
  pluginId: string;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}): Promise<TakeOverResult> {
  const health = await probeGatewayHealth(options.port);
  if (!health) return { status: 'not-ours', pids: [] };
  const version = health.version ? { version: health.version } : {};
  // 新版 /health 带 pid，直接确认占用者；旧版（1.0.1 及以前）没有 pid，按同数据目录找旧进程。
  const candidates =
    typeof health.pid === 'number'
      ? isSameInstance(health.pid, options.dataDir, options.pluginId)
        ? [health.pid]
        : []
      : findSiblingProcesses(options.dataDir, options.pluginId);
  if (!candidates.length) return { status: 'other-instance', pids: [], ...version };
  options.log?.(
    'warn',
    `端口 ${options.port} 被同一插件的旧进程占用（PID ${candidates.join('、')}，版本 ${health.version ?? '未知'}），正在接管`
  );
  let allGone = true;
  for (const pid of candidates) {
    const gone = await terminateProcess(pid);
    if (!gone) allGone = false;
  }
  if (!allGone) return { status: 'failed', pids: candidates, ...version };
  if (await probeGatewayHealth(options.port, 400)) return { status: 'failed', pids: candidates, ...version };
  return { status: 'taken-over', pids: candidates, ...version };
}
