import * as accounts from './accounts';
import * as tokens from './tokens';

export interface TokenDepsOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export function makeTokenDeps(options: TokenDepsOptions = {}): tokens.TokenDeps {
  return {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
    loadAccount: async (account) => {
      const list = await accounts.listAccounts();
      const key = tokens.tokenAccountKey(account);
      return list.find((item) => tokens.tokenAccountKey(item) === key) ?? null;
    },
    saveAccount: async (next) => {
      await accounts.updateAccountTokens(
        { region: next.region, uid: next.uid, enterpriseId: next.enterpriseId },
        {
          access: next.access,
          refresh: next.refresh,
          expiresAt: next.expiresAt,
          refreshExpiresAt: next.refreshExpiresAt ?? 0,
          domain: next.domain,
          tokenType: next.tokenType
        }
      );
    },
    ...(options.log ? { log: options.log } : {})
  };
}
