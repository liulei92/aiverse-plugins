import { readConfig } from './config';
import * as gateway from './gateway';
import * as accounts from './accounts';
import { pluginVersion } from './version';

export interface GatewayStatus {
  running: boolean;
  port: number;
  accounts: number;
  version: string;
}

export async function gatewayStatus(): Promise<GatewayStatus> {
  const cfg = readConfig();
  let count = 0;
  try {
    count = (await accounts.listAccounts()).length;
  } catch {
    count = 0;
  }
  const running = gateway.isRunning();
  return {
    running,
    port: running ? gateway.port() : cfg.port,
    accounts: count,
    version: pluginVersion()
  };
}
