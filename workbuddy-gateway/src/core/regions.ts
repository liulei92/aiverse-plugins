export type RegionId = 'cn' | 'global';

export interface ElectronProfile {
  name: string;
  chrome: string;
  version: string;
}

export interface RegionConfig {
  id: RegionId;
  name: string;
  endpoint: string;
  authId: string;
  platform: string;
  appName: string;
  appVersion: string;
  cliVersion: string;
  keysUrl: string;
  billingLanguage: 'zh' | 'en';
  supportsMessages: boolean;
  electron: ElectronProfile;
}

// 协议事实源：magpie-community/plugins packages/workbuddy 0.2.91。
// 两个区域的域名、版本头与客户端 UA 都集中在这里，真机核实后改这一处。
export const REGIONS: Record<RegionId, RegionConfig> = {
  cn: {
    id: 'cn',
    name: 'WorkBuddy',
    endpoint: 'https://copilot.tencent.com',
    authId: 'workbuddy-desktop',
    platform: 'workbuddy',
    appName: 'WorkBuddy',
    appVersion: '5.13.2',
    cliVersion: '2.185.0',
    keysUrl: 'https://www.workbuddy.cn/profile/keys',
    billingLanguage: 'zh',
    supportsMessages: true,
    electron: { name: 'WorkBuddy', chrome: '138.0.7204.251', version: '37.10.3' }
  },
  global: {
    id: 'global',
    name: 'WorkBuddy AI',
    endpoint: 'https://www.workbuddy.ai',
    authId: 'workbuddy-desktop-ai',
    platform: 'workbuddy-ai',
    appName: 'workbuddy-ai',
    appVersion: '5.12.5',
    cliVersion: '2.181.0',
    keysUrl: 'https://www.workbuddy.ai/profile/keys',
    billingLanguage: 'en',
    supportsMessages: false,
    electron: { name: 'WorkBuddyAI', chrome: '138.0.7204.251', version: '37.10.3' }
  }
};

export const REGION_IDS: RegionId[] = ['cn', 'global'];

export const CLOUD_HOSTED_PATTERNS: RegExp[] = [
  /^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/,
  /^[a-z0-9-]+\.copilot\.qq\.com$/,
  /^[a-z0-9-]+\.sso\.codebuddy\.cn$/
];

export const IOA_HOSTS = new Set(['tencent.sso.copilot.tencent.com', 'tencent.sso.codebuddy.cn']);

export function getRegion(id: RegionId): RegionConfig {
  const region = REGIONS[id];
  if (!region) throw new Error(`未知区域：${String(id)}`);
  return region;
}

export function cliAgent(region: RegionConfig): string {
  return `WorkBuddy/${region.appVersion} ${region.appName}/${region.appVersion} CLI/${region.cliVersion}`;
}

export function checkinUserAgent(region: RegionConfig): string {
  const electron = region.electron;
  const os = 'Windows NT 10.0; Win64; x64';
  const names =
    electron.name.toLowerCase() === region.appName.toLowerCase()
      ? `${electron.name}/${region.appVersion}`
      : `${electron.name}/${region.appVersion} ${region.appName}/${region.appVersion}`;
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) ${names} Chrome/${electron.chrome} Electron/${electron.version} Safari/537.36`;
}

export function regionOfModel(model: string): { region: RegionId; model: string } {
  const text = String(model ?? '');
  if (text.startsWith('global:')) return { region: 'global', model: text.slice('global:'.length) };
  return { region: 'cn', model: text };
}
