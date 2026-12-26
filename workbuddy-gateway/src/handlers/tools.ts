import type { PluginArgs, PluginHandler } from '@jieapi/plugin-sdk';
import { gatewayStatus } from '../core/status';
import * as login from '../core/login';
import * as checkin from '../core/checkin';
import * as logs from '../core/logs';
import * as systemLog from '../core/system-log';
import {
  checkinItemsFor,
  findAccountById,
  importCredentialTexts,
  listAccountsSafe,
  modelsFor,
  parseRegion,
  publicAccounts,
  quotaFor,
  writeCredentialFile
} from './common';
import { gatewaySnapshot, logLine, startGateway, stopGateway } from './runtime';

function textArg(args: PluginArgs, key: string): string {
  const value = args[key];
  return typeof value === 'string' ? value : '';
}

export const tools: Record<string, PluginHandler> = {
  'tools.status': async () => {
    const base = await gatewayStatus();
    const list = await listAccountsSafe();
    return {
      ...base,
      ...(await gatewaySnapshot()),
      enabled: list.filter((account) => account.enabled !== false).length,
      invalid: list.filter((account) => account.invalidAt > 0).length
    };
  },

  'tools.start': async (args) => {
    const port = args.port !== undefined ? Number(args.port) : undefined;
    const lan = args.lan !== undefined ? args.lan === true : undefined;
    return startGateway({
      ...(port !== undefined ? { port } : {}),
      ...(lan !== undefined ? { lan } : {})
    });
  },

  'tools.stop': async () => stopGateway(),

  'tools.login': async (args) => {
    const action = textArg(args, 'action') || 'start';
    const sessionId = textArg(args, 'sessionId');
    if (action === 'status') return login.pollLoginSnapshot(sessionId || undefined);
    if (action === 'cancel') return login.cancelLogin(sessionId || undefined);
    if (action !== 'start') throw new Error(`未知的登录动作：${action}`);
    return login.startLogin(parseRegion(args.region), { log: (level, message) => logLine(level, message) });
  },

  'tools.import': async (args) => {
    const texts = Array.isArray(args.texts)
      ? args.texts.map((item) => String(item ?? ''))
      : [textArg(args, 'text')];
    return importCredentialTexts(texts, parseRegion(args.region));
  },

  'tools.export': async (args) => {
    const id = textArg(args, 'id');
    if (!id) throw new Error('需要提供账号 id（可先用 accounts 工具查看）');
    const account = await findAccountById(id);
    if (!account) throw new Error('账号不存在');
    const file = writeCredentialFile(account);
    logLine('info', `已导出凭证文件（${account.name || account.uid.slice(-4)}）`);
    return { ok: true, path: file, name: account.name };
  },

  'tools.accounts': async () => ({ accounts: await publicAccounts() }),

  'tools.quota': async (args) => ({
    results: await quotaFor({
      ...(args.id !== undefined ? { id: String(args.id) } : {}),
      refresh: args.refresh === true
    })
  }),

  'tools.checkin': async (args) => {
    const items = await checkinItemsFor({ ...(args.id !== undefined ? { id: String(args.id) } : {}) });
    const results = await checkin.checkinMany(items, {
      force: args.force === true,
      concurrency: 2,
      log: (level, message) => logLine(level, message)
    });
    return { results };
  },

  'tools.models': async (args) => modelsFor({ refresh: args.refresh === true }),

  'tools.logs': async (args) => {
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 100;
    return {
      system: systemLog.list().slice(-limit).reverse(),
      calls: logs.list().slice(-limit).reverse()
    };
  }
};
