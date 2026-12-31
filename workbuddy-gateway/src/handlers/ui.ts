import type { PluginArgs, PluginHandler } from '@jieapi/plugin-sdk';
import { normalizeDisabledModels, readConfig, writeConfig, type PluginConfig } from '../core/config';
import * as accounts from '../core/accounts';
import * as tokens from '../core/tokens';
import * as quota from '../core/quota';
import * as logs from '../core/logs';
import * as systemLog from '../core/system-log';
import * as state from '../core/state';
import * as checkinJobs from '../core/checkin-jobs';
import * as login from '../core/login';
import { gatewaySnapshot, applyConfig, logLine } from './runtime';
import { pluginVersion } from '../core/version';
import {
  accountRef,
  addApiKeyAccount,
  checkinItemsFor,
  credentialBundleForScope,
  credentialTextFor,
  findAccountById,
  importCredentialTexts,
  listAccountsSafe,
  modelsFor,
  parseCredentialScope,
  parseImportRegion,
  parseRegion,
  publicAccounts,
  quotaFor,
  writeCredentialFile,
  type CredentialScope
} from './common';

function textArg(args: PluginArgs, key: string): string {
  const value = args[key];
  return typeof value === 'string' ? value : '';
}

function scopeLabel(scope: CredentialScope): string {
  if (scope === 'cn') return '国内';
  if (scope === 'global') return '国外';
  return '全部';
}

function uintArg(args: PluginArgs, key: string, fallback: number): number {
  const value = Number(args[key]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export const uiHandlers: Record<string, PluginHandler> = {
  'ui.state': async () => {
    const cfg = readConfig();
    const status = await gatewaySnapshot();
    const list = await listAccountsSafe();
    return {
      ...status,
      version: pluginVersion(),
      apiKey: cfg.apiKey,
      apiKeyRequired: !!String(cfg.apiKey || '').trim(),
      strategy: cfg.strategy,
      sessionSticky: cfg.sessionSticky !== false,
      maxAccountsPerRequest: cfg.maxAccountsPerRequest || 3,
      freeOnly: cfg.freeOnly === true,
      hideHarnessName: cfg.hideHarnessName === true,
      cnFlashEstimate: cfg.cnFlashEstimate === true,
      aiFlashEstimate: cfg.aiFlashEstimate === true,
      accounts: list.length,
      enabled: list.filter((account) => account.enabled !== false).length,
      invalid: list.filter((account) => account.invalidAt > 0 || tokens.isAccountInvalid(account)).length
    };
  },

  'ui.accounts': async () => ({ accounts: await publicAccounts() }),

  'ui.models': async (args) => modelsFor({ refresh: args.refresh === true }),

  'ui.toggle_model': async (args) => {
    const id = textArg(args, 'id').trim();
    if (!id) throw new Error('缺少模型 id');
    if (id.length > 200) throw new Error('模型 id 过长');
    const enabled = args.enabled === true;
    const cfg = readConfig();
    const disabled = new Set(cfg.disabledModels);
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    const next: PluginConfig = { ...cfg, disabledModels: normalizeDisabledModels([...disabled]) };
    writeConfig(next);
    logLine('info', `${enabled ? '已启用模型' : '已停用模型'}：${id}`);
    return { ok: true, id, enabled, disabledModels: next.disabledModels };
  },

  'ui.quota': async (args) => ({
    results: await quotaFor({
      ...(args.id !== undefined ? { id: String(args.id) } : {}),
      refresh: args.refresh === true
    })
  }),

  'ui.save_config': async (args) => {
    const current = readConfig();
    const next: PluginConfig = { ...current };
    if (args.port !== undefined) {
      const port = Number(args.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
      next.port = port;
    }
    if (args.lan !== undefined) next.lan = args.lan === true;
    if (args.strategy !== undefined) {
      const strategy = String(args.strategy);
      if (strategy !== 'order' && strategy !== 'roundrobin' && strategy !== 'credit' && strategy !== 'expiry') {
        throw new Error(`未知调度策略：${strategy}`);
      }
      next.strategy = strategy;
    }
    if (args.sessionSticky !== undefined) next.sessionSticky = args.sessionSticky === true;
    if (args.maxAccountsPerRequest !== undefined) {
      const max = Number(args.maxAccountsPerRequest);
      if (!Number.isInteger(max) || max < 1 || max > 10) throw new Error('单请求最多换号数必须在 1-10 之间');
      next.maxAccountsPerRequest = max;
    }
    if (args.freeOnly !== undefined) next.freeOnly = args.freeOnly === true;
    if (args.hideHarnessName !== undefined) next.hideHarnessName = args.hideHarnessName === true;
    if (args.cnFlashEstimate !== undefined) next.cnFlashEstimate = args.cnFlashEstimate === true;
    if (args.aiFlashEstimate !== undefined) next.aiFlashEstimate = args.aiFlashEstimate === true;
    if (args.disabledModels !== undefined) next.disabledModels = normalizeDisabledModels(args.disabledModels);
    const result = await applyConfig(next);
    logLine('info', '设置已保存');
    return { ok: true, restarted: result.restarted, ...result.status };
  },

  'ui.set_api_key': async (args) => {
    const cfg = readConfig();
    const mode = textArg(args, 'mode');
    let key = textArg(args, 'value').trim();
    if (mode === 'clear') key = '';
    else if (!key) key = `wb_${tokens.signInTag({ region: 'cn', uid: String(Date.now()), enterpriseId: '' })}${Math.random().toString(36).slice(2, 12)}`;
    const result = await applyConfig({ ...cfg, apiKey: key });
    logLine('info', key ? '访问密钥已更新' : '访问校验已关闭');
    return { ok: true, apiKey: key, apiKeyRequired: !!key, restarted: result.restarted, ...result.status };
  },

  'ui.login_start': async (args) => {
    const region = parseRegion(args.region);
    return login.startLogin(region, { log: (level, message) => logLine(level, message) });
  },

  'ui.login_poll': async (args) => {
    const sessionId = textArg(args, 'sessionId');
    return login.refreshLogin(sessionId || undefined, {
      force: args.force === true,
      log: (level, message) => logLine(level, message)
    });
  },

  'ui.login_cancel': async (args) => {
    const sessionId = textArg(args, 'sessionId');
    return login.cancelLogin(sessionId || undefined);
  },

  'ui.login_with_cookie': async (args) => {
    const text = textArg(args, 'cookie') || textArg(args, 'text');
    return importCredentialTexts([text], parseRegion(args.region));
  },

  'ui.import_credentials': async (args) => {
    const texts = Array.isArray(args.texts)
      ? args.texts.map((item) => String(item ?? ''))
      : [textArg(args, 'text')];
    return importCredentialTexts(texts, parseImportRegion(args.region));
  },

  'ui.add_api_key': async (args) => {
    const key = textArg(args, 'key') || textArg(args, 'apiKey');
    return { ok: true, account: await addApiKeyAccount(key, parseRegion(args.region)) };
  },

  'ui.export_credentials': async (args) => {
    const account = await findAccountById(args.id);
    if (!account) throw new Error('账号不存在');
    const file = writeCredentialFile(account);
    logLine('info', `已导出凭证文件（${account.name || account.uid.slice(-4)}）`);
    return { ok: true, path: file, name: account.name };
  },

  'ui.copy_credentials': async (args) => {
    if (args.scope !== undefined && args.scope !== null && args.scope !== '') {
      const scope = parseCredentialScope(args.scope);
      const bundle = await credentialBundleForScope(scope);
      logLine('info', `已复制 ${bundle.count} 个账号的凭证（${scopeLabel(scope)}）`);
      return bundle;
    }
    const account = await findAccountById(args.id);
    if (!account) throw new Error('账号不存在');
    logLine('info', `账号 ${account.name || account.uid.slice(-4)} 凭证已复制`);
    return { ok: true, text: credentialTextFor(account) };
  },

  'ui.checkin': async (args) => {
    const items = await checkinItemsFor({ ...(args.id !== undefined ? { id: String(args.id) } : {}) });
    return checkinJobs.startCheckinJob(items, {
      force: args.force === true,
      batch: args.id === undefined
    });
  },

  'ui.checkin_status': async () => ({ jobs: checkinJobs.checkinJobSnapshots() }),

  'ui.move_account': async (args) => {
    const account = await findAccountById(args.id);
    if (!account) throw new Error('账号不存在');
    const direction = textArg(args, 'direction') || 'up';
    if (direction !== 'up' && direction !== 'down' && direction !== 'top' && direction !== 'bottom') {
      throw new Error('未知的移动方向');
    }
    const moved = await accounts.moveAccount(accountRef(account), direction);
    if (moved) logLine('info', `已调整账号顺序（${account.name || account.uid.slice(-4)}）`);
    return { ok: true, moved };
  },

  'ui.toggle_account': async (args) => {
    const account = await findAccountById(args.id);
    if (!account) throw new Error('账号不存在');
    const enabled = args.enabled === undefined ? account.enabled === false : args.enabled === true;
    const updated = await accounts.setAccountEnabled(accountRef(account), enabled);
    if (!updated) throw new Error('账号不存在');
    logLine('info', `${enabled ? '已启用' : '已停用'}账号 ${account.name || account.uid.slice(-4)}`);
    return { ok: true, enabled };
  },

  'ui.set_collapsed': async (args) => {
    const account = await findAccountById(args.id);
    if (!account) throw new Error('账号不存在');
    const collapsed = args.collapsed === true;
    state.setCollapsed(account.credentialRef, collapsed);
    return { ok: true, collapsed };
  },

  'ui.remove_account': async (args) => {
    const account = await findAccountById(args.id);
    if (!account) throw new Error('账号不存在');
    const removed = await accounts.removeAccount(accountRef(account));
    if (removed) {
      quota.forgetQuotaAccount(tokens.tokenAccountKey(account));
      state.clearCollapsed(account.credentialRef);
      logLine('info', `已删除账号 ${account.name || account.uid.slice(-4)}`);
    }
    return { ok: true, removed };
  },

  'ui.records': async (args) => {
    const limit = Math.min(200, uintArg(args, 'limit', 100));
    const saved = state.readState();
    const list = await listAccountsSafe();
    const byKey = new Map(
      list.map((account) => [
        tokens.tokenAccountKey(account),
        { id: account.credentialRef, name: account.name || String(account.uid).slice(-4) }
      ])
    );
    const latestByDay = new Map<string, (typeof saved.checkinHistory)[number]>();
    for (const item of saved.checkinHistory) {
      if (item.key && item.day) latestByDay.set(`${item.key}|${item.day}`, item);
      else latestByDay.set(`${item.key || ''}|${item.at}`, item);
    }
    const checkin = [...latestByDay.values()]
      .slice(-limit)
      .reverse()
      .map((item) => {
        const owner = byKey.get(item.key || '');
        return {
          ...item,
          ...(owner ? { accountId: owner.id, accountName: owner.name } : {})
        };
      });
    return {
      logs: logs.list().slice(-limit).reverse(),
      checkin
    };
  },

  'ui.logs': async (args) => {
    const limit = Math.min(200, uintArg(args, 'limit', 100));
    return {
      system: systemLog.list().slice(-limit).reverse(),
      calls: logs.list().slice(-limit).reverse()
    };
  },

  'ui.clear_logs': async () => {
    await logs.clear();
    systemLog.clear();
    return { ok: true };
  }
};
