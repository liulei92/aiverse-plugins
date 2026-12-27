import type { Account } from './accounts';
import * as tokens from './tokens';
import type { CheckinRecord } from './state';
import type { RegionId } from './regions';

export interface PublicAccount {
  id: string;
  uidSuffix: string;
  name: string;
  nickname: string;
  region: RegionId;
  domain: string;
  enterpriseName: string;
  kind: string;
  enabled: boolean;
  invalid: boolean;
  expiresAt: number;
  refreshExpiresAt: number;
  lastLoginAt: number;
  order: number;
  hasRefresh: boolean;
  hasKey: boolean;
  collapsed?: boolean;
  checkin?: CheckinRecord;
}

export function publicAccountView(account: Account, checkinRecord?: CheckinRecord, collapsed?: boolean): PublicAccount {
  return {
    id: account.credentialRef,
    uidSuffix: String(account.uid).slice(-4),
    name: account.name,
    nickname: account.nickname,
    region: account.region,
    domain: account.domain,
    enterpriseName: account.enterpriseName,
    kind: account.kind,
    enabled: account.enabled !== false,
    invalid: account.invalidAt > 0 || tokens.isAccountInvalid(account as tokens.TokenAccount),
    expiresAt: account.expiresAt,
    refreshExpiresAt: account.refreshExpiresAt,
    lastLoginAt: account.lastLoginAt,
    order: account.order,
    hasRefresh: !!account.refresh,
    hasKey: !!account.key,
    ...(collapsed !== undefined ? { collapsed } : {}),
    ...(checkinRecord ? { checkin: checkinRecord } : {})
  };
}
