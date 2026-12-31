var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/core/regions.ts
var regions_exports = {};
__export(regions_exports, {
  CLOUD_HOSTED_PATTERNS: () => CLOUD_HOSTED_PATTERNS,
  IOA_HOSTS: () => IOA_HOSTS,
  REGIONS: () => REGIONS,
  REGION_IDS: () => REGION_IDS,
  checkinUserAgent: () => checkinUserAgent,
  cliAgent: () => cliAgent,
  getRegion: () => getRegion,
  regionOfModel: () => regionOfModel
});
var REGIONS = {
  cn: {
    id: "cn",
    name: "WorkBuddy",
    endpoint: "https://copilot.tencent.com",
    authId: "workbuddy-desktop",
    platform: "workbuddy",
    appName: "WorkBuddy",
    appVersion: "5.13.2",
    cliVersion: "2.185.0",
    keysUrl: "https://www.workbuddy.cn/profile/keys",
    billingLanguage: "zh",
    supportsMessages: true,
    electron: { name: "WorkBuddy", chrome: "138.0.7204.251", version: "37.10.3" }
  },
  global: {
    id: "global",
    name: "WorkBuddy AI",
    endpoint: "https://www.workbuddy.ai",
    authId: "workbuddy-desktop-ai",
    platform: "workbuddy-ai",
    appName: "workbuddy-ai",
    appVersion: "5.13.4",
    cliVersion: "2.185.0",
    keysUrl: "https://www.workbuddy.ai/profile/keys",
    billingLanguage: "en",
    supportsMessages: false,
    electron: { name: "WorkBuddyAI", chrome: "138.0.7204.251", version: "37.10.3" }
  }
};
var REGION_IDS = ["cn", "global"];
var CLOUD_HOSTED_PATTERNS = [
  /^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/,
  /^[a-z0-9-]+\.copilot\.qq\.com$/,
  /^[a-z0-9-]+\.sso\.codebuddy\.cn$/
];
var IOA_HOSTS = /* @__PURE__ */ new Set(["tencent.sso.copilot.tencent.com", "tencent.sso.codebuddy.cn"]);
function getRegion(id) {
  const region = REGIONS[id];
  if (!region) throw new Error(`\u672A\u77E5\u533A\u57DF\uFF1A${String(id)}`);
  return region;
}
function cliAgent(region) {
  return `WorkBuddy/${region.appVersion} ${region.appName}/${region.appVersion} CLI/${region.cliVersion}`;
}
function checkinUserAgent(region) {
  const electron = region.electron;
  const os3 = "Windows NT 10.0; Win64; x64";
  const names = electron.name.toLowerCase() === region.appName.toLowerCase() ? `${electron.name}/${region.appVersion}` : `${electron.name}/${region.appVersion} ${region.appName}/${region.appVersion}`;
  return `Mozilla/5.0 (${os3}) AppleWebKit/537.36 (KHTML, like Gecko) ${names} Chrome/${electron.chrome} Electron/${electron.version} Safari/537.36`;
}
function regionOfModel(model) {
  const text = String(model ?? "");
  if (text.startsWith("global:")) return { region: "global", model: text.slice("global:".length) };
  return { region: "cn", model: text };
}

// src/core/workbuddy.ts
var workbuddy_exports = {};
__export(workbuddy_exports, {
  BAD_SIGNATURE_HINT: () => BAD_SIGNATURE_HINT,
  BARE_401_HINT: () => BARE_401_HINT,
  EXHAUSTED_HINT: () => EXHAUSTED_HINT,
  REFUSED_HINT: () => REFUSED_HINT,
  RESTRICTED_HINT: () => RESTRICTED_HINT,
  SYSTEM_FIRST_HINT: () => SYSTEM_FIRST_HINT,
  WBError: () => WBError,
  accountName: () => accountName,
  apiHeaders: () => apiHeaders,
  apiKeyAccount: () => apiKeyAccount,
  apiUrl: () => apiUrl,
  call: () => call,
  claimsOf: () => claimsOf,
  classifyWorkbuddyError: () => classifyWorkbuddyError,
  completeAuth: () => completeAuth,
  domainOf: () => domainOf,
  endpointOf: () => endpointOf,
  enterpriseHeaders: () => enterpriseHeaders,
  enterpriseOf: () => enterpriseOf,
  exportCredential: () => exportCredential,
  headerValue: () => headerValue,
  importSignIns: () => importSignIns,
  isBareUnauthorized: () => isBareUnauthorized,
  isLoginExpiredResponse: () => isLoginExpiredResponse,
  keySignIn: () => keySignIn,
  mergeToken: () => mergeToken,
  offlineSaid: () => offlineSaid,
  otherRegionOf: () => otherRegionOf,
  parseImportText: () => parseImportText,
  parseWorkbuddyError: () => parseWorkbuddyError,
  pollAuthToken: () => pollAuthToken,
  pollLogin: () => pollLogin,
  refreshTokens: () => refreshTokens,
  refreshable: () => refreshable,
  regionOfDomain: () => regionOfDomain,
  remoteConfigForKey: () => remoteConfigForKey,
  sealedImportMessage: () => sealedImportMessage,
  signInGone: () => signInGone,
  signInUnsure: () => signInUnsure,
  signedHeaders: () => signedHeaders,
  stale: () => stale,
  startAuth: () => startAuth,
  windowOffset: () => windowOffset,
  windowReset: () => windowReset
});
import { randomBytes } from "node:crypto";
var WBError = class extends Error {
  constructor(message, code, status, said) {
    super(message);
    this.name = "WBError";
    this.code = code;
    this.status = status;
    this.said = said;
  }
};
var STATUS_TEXT = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  425: "Too Early",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout"
};
function statusText(status) {
  return STATUS_TEXT[status] || `HTTP ${status}`;
}
var str = (value) => typeof value === "string" ? value.trim() : "";
var isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
var sealed = (value) => isRecord(value) && Boolean(value.$wbEncrypted);
function timeoutSignal(ms, signal) {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  const anyFn = AbortSignal.any;
  return anyFn ? anyFn([signal, timeout]) : timeout;
}
async function call(region, method, pathName, headers = {}, body, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(region.endpoint + pathName, {
    method,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": `WorkBuddy/${region.appVersion}`,
      ...headers
    },
    body: body === void 0 ? void 0 : JSON.stringify(body),
    signal: timeoutSignal(options.timeoutMs ?? 3e4, options.signal)
  });
  const text = await res.text();
  let env = {};
  try {
    const parsed = JSON.parse(text);
    if (isRecord(parsed)) env = parsed;
  } catch {
  }
  const rawCode = typeof env.code === "string" || typeof env.code === "number" ? env.code : null;
  const codeNumber = Number.parseInt(String(env.code ?? ""), 10) || 0;
  if (!res.ok) {
    const errorObj = isRecord(env.error) ? env.error : null;
    const why = str(env.msg) || str(env.message) || str(errorObj?.message) || text.slice(0, 200) || statusText(res.status);
    const said = codeNumber ? str(env.msg) || `error ${codeNumber}` : str(env.msg) || statusText(res.status);
    throw new WBError(
      `${region.name}: ${why} (HTTP ${res.status}${rawCode ? `, code ${String(rawCode)}` : ""})`,
      rawCode,
      res.status,
      said
    );
  }
  if (codeNumber) {
    throw new WBError(
      `${region.name}: ${str(env.msg) || "error"} (${String(env.code)})`,
      rawCode,
      res.status,
      str(env.msg) || `error ${codeNumber}`
    );
  }
  return env.data ?? null;
}
function parseWorkbuddyError(status, bodyText) {
  const text = String(bodyText ?? "");
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const root = isRecord(parsed) ? parsed : null;
  const at = root && isRecord(root.error) ? root.error : root;
  const inner = at?.internal_code ?? (root && typeof root.error === "string" ? /^(\d{5}):/.exec(root.error)?.[1] : void 0);
  const rawCodes = [
    inner,
    at && isRecord(at.data) ? at.data.code : void 0,
    at?.code,
    root?.code,
    root && isRecord(root.data) ? root.data.code : void 0
  ];
  const codes = rawCodes.map((code2) => code2 === null || code2 === void 0 || code2 === "" ? NaN : Number(code2)).filter((code2) => Number.isFinite(code2));
  const code = codes.find((item) => item !== 0) ?? null;
  let message = "";
  if (at && typeof at.message === "string") message = at.message;
  else if (at && isRecord(at.data) && typeof at.data.msg === "string") message = at.data.msg;
  else if (root && typeof root.error === "string") message = root.error;
  else if (root && typeof root.msg === "string") message = root.msg;
  else if (root && isRecord(root.data) && typeof root.data.msg === "string") message = root.data.msg;
  else message = text.trim().slice(0, 200) || statusText(status);
  const requestIdCandidates = [
    root?.requestId,
    root?.request_id,
    at?.requestId,
    at?.request_id,
    at && isRecord(at.data) ? at.data.requestId : void 0,
    root && isRecord(root.data) ? root.data.requestId : void 0
  ];
  const requestId = requestIdCandidates.find((item) => typeof item === "string" && item.trim().length > 0)?.trim() ?? "";
  return { status, code, codes, message: message.trim() || statusText(status), text, requestId };
}
function signInGone(error) {
  if (!(error instanceof WBError)) return false;
  const said = `${error.said ?? ""} ${error.message ?? ""}`;
  return /invalid_grant/i.test(said) || (Number(error.code) === 12153 || error.status === 401) && /revoked/i.test(said);
}
function signInUnsure(error) {
  if (!(error instanceof WBError) || signInGone(error)) return false;
  return [12153, 1e4].includes(Number(error.code)) || error.status < 500 && ![408, 425, 429].includes(error.status);
}
function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) ?? "";
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (pair[0].toLowerCase() === name.toLowerCase()) return pair[1];
    }
    return "";
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return String(value);
  }
  return "";
}
function isLoginExpiredResponse(_status, bodyText, headers) {
  if (/invalid_token/i.test(headerValue(headers, "www-authenticate"))) return true;
  return /重新登录|请登录|登录已失效|登录失效|sign in again|invalid_token|invalid_grant|revoked/i.test(
    String(bodyText ?? "")
  );
}
var BARE_401_HINT = "WorkBuddy \u56DE\u4E86\u4E0D\u5E26 invalid_token \u7684 401\uFF1A\u672C\u6B21\u4E0D\u6D88\u8017 refresh token\uFF0C\u767B\u5F55\u6001\u4FDD\u7559";
function isBareUnauthorized(status, bodyText, headers) {
  if (status !== 401) return false;
  if (/invalid_token/i.test(headerValue(headers, "www-authenticate"))) return false;
  if (parseWorkbuddyError(status, bodyText).codes.length > 0) return false;
  return /text\/html/i.test(headerValue(headers, "content-type"));
}
function windowOffset(text) {
  const match = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(String(text ?? ""));
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0);
  if (minutes > 14 * 60) return null;
  return match[1] === "-" ? -minutes : minutes;
}
function windowReset(text) {
  const source = String(text ?? "");
  const match = /reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(source) || /将在\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(source);
  if (!match) return NaN;
  const offset = windowOffset(source);
  if (offset === null) return NaN;
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6])
  ) - offset * 6e4;
}
var REFUSED_HINT = "WorkBuddy \u5224\u5B9A\u8BE5\u8BF7\u6C42\u6765\u81EA\u672A\u6388\u6743\u6E20\u9053\uFF0811128\uFF09\uFF1A\u8BF7\u6C42\u7684\u7CFB\u7EDF\u6216\u52A9\u624B\u6D88\u606F\u91CC\u53EF\u80FD\u542B\u5176\u4ED6 agent \u7684\u8EAB\u4EFD\u884C\uFF0C\u8BF7\u68C0\u67E5\u5BA2\u6237\u7AEF\u63D0\u793A\u8BCD\u540E\u91CD\u8BD5";
var SYSTEM_FIRST_HINT = "WorkBuddy \u8981\u6C42\u5BF9\u8BDD\u9996\u6761\u6D88\u606F\u662F system\uFF0811128\uFF09\uFF1B\u7F51\u5173\u4F1A\u81EA\u52A8\u8865\u4E00\u6761\u9ED8\u8BA4 system \u63D0\u793A\u8BCD\uFF0C\u82E5\u4ECD\u5931\u8D25\u8BF7\u53CD\u9988";
var RESTRICTED_HINT = "WorkBuddy \u4EE5\u8D26\u53F7\u5F02\u5E38\u884C\u4E3A\u9650\u5236\u4E86\u8BE5\u8D26\u53F7\uFF0811140\uFF09\uFF0C\u9700\u5728 WorkBuddy \u7533\u8BC9\u89E3\u9664\u540E\u624D\u80FD\u6062\u590D\u4F7F\u7528";
var EXHAUSTED_HINT = "WorkBuddy \u8981\u6C42\u8D26\u53F7\u6709\u6709\u6548\u5957\u9910/\u989D\u5EA6\uFF0C\u5373\u4F7F\u514D\u8D39\u6A21\u578B\u4E5F\u4E00\u6837\uFF0814018\uFF09\uFF1B\u8BF7\u68C0\u67E5\u8D26\u53F7\u989D\u5EA6\u6216\u66F4\u6362\u8D26\u53F7";
var BAD_SIGNATURE_HINT = "thinking \u5757\u7B7E\u540D\u4E0E\u5F53\u524D\u5BF9\u8BDD\u4E0D\u5339\u914D\uFF0811159\uFF09\uFF1B\u8BF7\u4E22\u5F03\u65E0\u7B7E\u540D thinking \u5757\u6216\u65B0\u5F00\u4F1A\u8BDD\u540E\u91CD\u8BD5";
var REFUSED_TEXT = /unapproved channel|illegal api invocation/i;
var RESTRICTED_TEXT = /account has been restricted due to unusual activity|账号存在异常行为|帳號存在異常行為|["']code["']\s*:\s*["']?11140(?![\d.])/i;
var EXHAUSTED_TEXT = /credits exhausted|额度已用尽|["']code["']\s*:\s*["']?14018(?![\d.])/i;
var BAD_SIGNATURE_TEXT = /thinking_signature_invalid|invalid\s+`?signature`?\s+in\s+`?thinking|block is bound to a different conversation|["']internal_code["']\s*:\s*["']?11159/i;
var OFFLINE_CODE = 11166;
var OFFLINE_TEXT = /model \[([^\]\s]{1,200})\] is offline(?:\s+since\s+([^\s()]{1,40}))?(?:\s*\(replacement:\s*([^\s()]{1,200})\))?/i;
function offlineSaid(text, model = "", knownCodes = []) {
  const raw = String(text ?? "");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const record = isRecord(parsed) ? parsed : null;
  const envelope = record && isRecord(record.error) ? record.error : record;
  const codes = [
    ...knownCodes,
    ...[
      envelope?.internal_code,
      isRecord(envelope?.data) ? envelope.data.code : void 0,
      envelope?.code,
      record?.code,
      isRecord(record?.data) ? record.data.code : void 0
    ].filter((code) => code !== null && code !== void 0).map(Number)
  ];
  const candidates = [
    envelope?.message,
    envelope?.msg,
    isRecord(envelope?.data) ? envelope.data.msg : void 0,
    record?.msg,
    isRecord(record?.data) ? record.data.msg : void 0,
    record && typeof record.error === "string" ? record.error : void 0
  ];
  const said = candidates.find((value) => typeof value === "string" && OFFLINE_TEXT.test(value));
  const match = (said ?? raw).match(OFFLINE_TEXT);
  if (!match && !codes.includes(OFFLINE_CODE)) return null;
  const id = match?.[1] || String(model ?? "").trim();
  if (!id) return null;
  return { id, since: match?.[2] ?? "", replacement: match?.[3] ?? "", message: (said ?? match?.[0] ?? "").trim() };
}
function classifyWorkbuddyError(status, bodyText, headers, model = "") {
  const text = String(bodyText ?? "");
  const parsed = parseWorkbuddyError(status, text);
  const codes = parsed.codes;
  const gone = /invalid_grant/i.test(text) || (codes.includes(12153) || status === 401) && /revoked/i.test(text);
  const offline = offlineSaid(text, model, codes);
  let kind = "other";
  let type = status >= 500 ? "server_error" : "invalid_request_error";
  let message = parsed.message;
  let resetAt;
  let offlineInfo;
  if (gone) {
    kind = "refresh_revoked";
    type = "authentication_error";
  } else if (codes.includes(11217)) {
    kind = "auth_pending";
    type = "authentication_error";
  } else if (codes.includes(12153) || codes.includes(1e4)) {
    kind = "refresh_unsure";
    type = "authentication_error";
  } else if (REFUSED_TEXT.test(text) || codes.includes(11128)) {
    kind = "refused";
    type = "permission_error";
    const hint = /first message is not system prompt/i.test(text) ? SYSTEM_FIRST_HINT : REFUSED_HINT;
    message = `${parsed.message} \u2014 ${hint}`;
  } else if (RESTRICTED_TEXT.test(text) || codes.includes(11140)) {
    kind = "restricted";
    type = "permission_error";
    message = `${parsed.message} \u2014 ${RESTRICTED_HINT}`;
  } else if (EXHAUSTED_TEXT.test(text) || codes.includes(14018)) {
    kind = "exhausted";
    type = "insufficient_quota";
    message = `${parsed.message} \u2014 ${EXHAUSTED_HINT}`;
  } else if (BAD_SIGNATURE_TEXT.test(text) || codes.includes(11159)) {
    kind = "bad_signature";
    type = "invalid_request_error";
    message = `${parsed.message} \u2014 ${BAD_SIGNATURE_HINT}`;
  } else if (offline) {
    kind = "offline";
    type = "invalid_request_error";
    offlineInfo = { id: offline.id, since: offline.since, replacement: offline.replacement };
    const since = offline.since ? `\uFF08\u81EA ${offline.since} \u8D77\uFF09` : "";
    const instead = offline.replacement ? `\uFF1B\u5EFA\u8BAE\u6539\u7528 ${offline.replacement}` : "";
    message = `${offline.message || `model [${offline.id}] is offline`} \u2014 \u6A21\u578B ${offline.id} \u5DF2\u5728 WorkBuddy \u4E0B\u7EBF${since}\uFF0C\u4E0A\u6E38\u6A21\u578B\u5217\u8868\u53EF\u80FD\u4ECD\u5217\u51FA\u5B83${instead}`;
  } else if (status === 429) {
    kind = "rate_limited";
    type = "rate_limit_error";
    const reset3 = windowReset(text);
    if (Number.isFinite(reset3)) resetAt = reset3;
  } else if (status === 401) {
    kind = "unauthorized";
    type = "authentication_error";
    if (isBareUnauthorized(status, text, headers)) message = `${parsed.message} \u2014 ${BARE_401_HINT}`;
  } else if (status === 403) {
    kind = "forbidden";
    type = "permission_error";
  }
  const loginExpired = kind === "refresh_revoked" || isLoginExpiredResponse(status, text, headers);
  return {
    kind,
    status,
    code: parsed.code,
    type,
    message,
    ...resetAt !== void 0 ? { resetAt } : {},
    ...parsed.requestId ? { requestId: parsed.requestId } : {},
    ...offlineInfo ? { offline: offlineInfo } : {},
    loginExpired,
    parsed
  };
}
function claimsOf(token) {
  const segment = String(token ?? "").split(".")[1];
  if (!segment) return null;
  try {
    const json = Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function atMs(at, inSec, now) {
  const value = Number(at);
  if (Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1e3 : value;
  const seconds = Number(inSec);
  return Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1e3 : 0;
}
function stale(account, now = Date.now()) {
  return !!account.expires && now >= account.expires - 6e4;
}
function refreshable(account, now = Date.now()) {
  return !!account.refresh && !(account.refreshExpiresAt && now >= account.refreshExpiresAt);
}
function mergeToken(base, got, now = Date.now()) {
  const out = { ...base };
  const access = str(got.accessToken);
  if (access) out.access = access;
  const refresh = str(got.refreshToken);
  if (refresh) out.refresh = refresh;
  if (str(got.domain)) out.domain = str(got.domain);
  if (str(got.tokenType)) out.tokenType = str(got.tokenType);
  if (Number(got.expiresAt) > 0) out.expires = Number(got.expiresAt);
  else if (Number(got.expiresIn) > 0) out.expires = now + Number(got.expiresIn) * 1e3;
  if (Number(got.refreshExpiresAt) > 0) out.refreshExpiresAt = Number(got.refreshExpiresAt);
  else if (Number(got.refreshExpiresIn) > 0) out.refreshExpiresAt = now + Number(got.refreshExpiresIn) * 1e3;
  else if (refresh) {
    const exp = Number(claimsOf(refresh)?.exp);
    if (exp > 0) out.refreshExpiresAt = exp * 1e3;
    else delete out.refreshExpiresAt;
  }
  return out;
}
function domainOf(region, account) {
  const domain = str(account.domain).toLowerCase();
  return domain || new URL(region.endpoint).host;
}
function endpointOf(region, account = {}) {
  const domain = str(account.domain).toLowerCase();
  if (!domain || IOA_HOSTS.has(domain) || account.source === "key") return region.endpoint;
  return CLOUD_HOSTED_PATTERNS.some((pattern) => pattern.test(domain)) ? `https://${domain}` : region.endpoint;
}
function atRegion(region, account) {
  const endpoint = endpointOf(region, account);
  return endpoint === region.endpoint ? region : { ...region, endpoint };
}
function apiUrl(region, account, pathName) {
  return endpointOf(region, account) + pathName;
}
function enterpriseHeaders(account) {
  const id = str(account.enterpriseId);
  return id ? { "X-Enterprise-Id": id, "X-Tenant-Id": id } : {};
}
function signedHeaders(region, account) {
  const headers = {
    Authorization: `Bearer ${account.access}`,
    "X-User-Id": account.uid ?? "",
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    "User-Agent": cliAgent(region),
    "X-Requested-With": "XMLHttpRequest",
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": region.appVersion
  };
  if (account.source === "key") headers["X-API-Key"] = account.key ?? "";
  else headers["X-Domain"] = domainOf(region, account);
  return { ...headers, ...enterpriseHeaders(account) };
}
function apiHeaders(region, account) {
  return { ...signedHeaders(region, account), Accept: "application/json" };
}
function keySignIn(key) {
  const trimmed = str(key);
  if (!trimmed) throw new Error("API Key \u4E0D\u80FD\u4E3A\u7A7A");
  return {
    key: trimmed,
    access: trimmed,
    uid: "anonymous_" + trimmed.slice(-8),
    source: "key",
    refresh: "",
    expires: 0,
    domain: "",
    tokenType: "Bearer"
  };
}
function remoteConfigForKey(key) {
  return /^(ck_|pt_)/.test(str(key));
}
function apiKeyAccount(region, key, now = Date.now()) {
  const signIn = keySignIn(key);
  const tail = signIn.key ? signIn.key.slice(-8) : "";
  return {
    name: `API Key ${tail}`,
    uid: signIn.uid ?? "",
    nickname: "",
    region: region.id,
    domain: "",
    enterpriseId: "",
    enterpriseName: "",
    kind: "api_key",
    access: signIn.access,
    refresh: "",
    key: signIn.key,
    expiresAt: 0,
    refreshExpiresAt: 0,
    tokenType: "Bearer",
    lastLoginAt: now
  };
}
function accountName(who, enterprise) {
  const person = str(who?.nickname) || str(who?.phoneNumber) || str(who?.uid);
  if (!enterprise?.id) return person;
  const team = enterprise.name || `enterprise ${enterprise.id.slice(-6)}`;
  return person ? `${person} \xB7 ${team}` : team;
}
function regionOfDomain(domain) {
  const value = str(domain).toLowerCase();
  if (!value) return "";
  if (/(^|\.)(workbuddy\.cn|codebuddy\.cn|tencent\.com|qq\.com)$/.test(value)) return "cn";
  if (/(^|\.)workbuddy\.ai$/.test(value)) return "global";
  return "";
}
function otherRegionOf(region, domain) {
  const detected = regionOfDomain(domain);
  return detected && detected !== region.id ? detected : "";
}
function regionHintOf(value) {
  const text = str(value);
  return text === "cn" || text === "global" ? text : "";
}
function plainWho(who) {
  const out = {};
  const uid = str(who.uid);
  if (uid) out.uid = uid;
  const nickname = str(who.nickname);
  if (nickname) out.nickname = nickname;
  const phoneNumber = str(who.phoneNumber);
  if (phoneNumber) out.phoneNumber = phoneNumber;
  const type = str(who.type);
  if (type) out.type = type;
  const enterpriseId = str(who.enterpriseId);
  if (enterpriseId) out.enterpriseId = enterpriseId;
  const enterpriseName = str(who.enterpriseName);
  if (enterpriseName) out.enterpriseName = enterpriseName;
  if (who.lastLogin === true) out.lastLogin = true;
  return out;
}
function signInFromFields(source, fallbackEnterpriseId, now) {
  const access = str(source.access ?? source.accessToken ?? source.access_token);
  const refresh = str(source.refresh ?? source.refreshToken ?? source.refresh_token);
  const expires = atMs(source.expires ?? source.expiresAt ?? source.expires_at, source.expiresIn ?? source.expires_in, now);
  let refreshExpiresAt = atMs(
    source.refreshExpiresAt ?? source.refresh_expires_at,
    source.refreshExpiresIn ?? source.refresh_expires_in,
    now
  );
  if (!refreshExpiresAt && refresh) {
    const exp = Number(claimsOf(refresh)?.exp);
    if (exp > 0) refreshExpiresAt = exp * 1e3;
  }
  const enterpriseId = str(source.enterpriseId) || fallbackEnterpriseId;
  return {
    access,
    refresh,
    expires,
    ...refreshExpiresAt ? { refreshExpiresAt } : {},
    domain: str(source.domain),
    tokenType: str(source.tokenType ?? source.token_type),
    ...enterpriseId ? { enterpriseId } : {}
  };
}
function buildKeyOf(key) {
  const match = /^(workbuddy(?:-ai)?)(?:-\d+)?$/i.exec(key);
  if (!match) return "";
  return match[1].toLowerCase() === "workbuddy" ? "cn" : "global";
}
function walkJson(value, depth, seen, out, now, build = "") {
  if (!value || typeof value !== "object" || depth > 4 || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walkJson(item, depth + 1, seen, out, now, build);
    return;
  }
  const obj = value;
  const auth = obj.auth;
  if (isRecord(auth) && ("accessToken" in auth || "refreshToken" in auth)) {
    if (sealed(auth.accessToken) || sealed(auth.refreshToken)) {
      out.push({ kind: "sealed", ...build ? { build } : {} });
      return;
    }
    const account = isRecord(obj.account) ? obj.account : null;
    const signIn = signInFromFields(auth, str(account?.enterpriseId), now);
    const who = account && str(account.uid) ? plainWho(account) : null;
    const hint = regionHintOf(obj.region);
    if (signIn.access || signIn.refresh)
      out.push({ kind: "signin", signIn, who, ...hint ? { region: hint } : {}, ...build ? { build } : {} });
    return;
  }
  const accessRaw = obj.access ?? obj.accessToken ?? obj.access_token;
  const refreshRaw = obj.refresh ?? obj.refreshToken ?? obj.refresh_token;
  if (sealed(accessRaw) || sealed(refreshRaw)) {
    out.push({ kind: "sealed", ...build ? { build } : {} });
    return;
  }
  if (str(accessRaw) || str(refreshRaw)) {
    const signIn = signInFromFields(obj, "", now);
    const uid = str(obj.uid);
    let who = null;
    if (uid) {
      const nickname = str(obj.nickname) || str(obj.accountId);
      who = {
        uid,
        ...nickname ? { nickname } : {},
        ...str(obj.enterpriseId) ? { enterpriseId: str(obj.enterpriseId) } : {},
        ...str(obj.enterpriseName) ? { enterpriseName: str(obj.enterpriseName) } : {}
      };
    }
    const hint = regionHintOf(obj.region);
    out.push({ kind: "signin", signIn, who, ...hint ? { region: hint } : {}, ...build ? { build } : {} });
    return;
  }
  for (const [key, child] of Object.entries(obj)) {
    walkJson(child, depth + 1, seen, out, now, buildKeyOf(key) || build);
  }
}
function parseKeyValueText(raw, now) {
  const blocks = raw.split(/\r?\n\s*\r?\n|\r?\n\s*---+\s*\r?\n/);
  const out = [];
  const keyMap = {
    access: "access",
    accesstoken: "accessToken",
    refresh: "refresh",
    refreshtoken: "refreshToken",
    xrefreshtoken: "refreshToken",
    expires: "expires",
    expiresat: "expiresAt",
    expiresin: "expiresIn",
    refreshexpiresat: "refreshExpiresAt",
    refreshexpiresin: "refreshExpiresIn",
    domain: "domain",
    tokentype: "tokenType",
    uid: "uid",
    accountid: "accountId",
    nickname: "nickname",
    phonenumber: "phoneNumber",
    enterpriseid: "enterpriseId",
    enterprisename: "enterpriseName",
    type: "type"
  };
  for (const block of blocks) {
    const fields = {};
    for (const line of block.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
      const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*[:=]\s*(.*)$/.exec(trimmed);
      if (!match) continue;
      const key = match[1].toLowerCase().replace(/[_-]/g, "");
      let value = match[2].trim();
      if (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'")) {
        value = value.slice(1, -1);
      }
      value = value.replace(/[;,]\s*$/, "").trim();
      if (key === "authorization") {
        const bearer = /^Bearer\s+(.+)$/i.exec(value);
        if (bearer) fields.access = bearer[1].trim();
        continue;
      }
      const mapped = keyMap[key];
      if (mapped) fields[mapped] = value;
    }
    const access = str(fields.access ?? fields.accessToken);
    const refresh = str(fields.refresh ?? fields.refreshToken);
    if (!access && !refresh) continue;
    const signIn = signInFromFields(fields, "", now);
    const who = str(fields.uid) ? plainWho(fields) : null;
    out.push({ kind: "signin", signIn, who });
  }
  return out;
}
function looksLikeBareToken(value) {
  return value.length >= 20 && !/\s/.test(value) && /^[A-Za-z0-9._~+/=-]+$/.test(value);
}
function parseImportText(text, now = Date.now()) {
  const raw = String(text ?? "").trim();
  if (!raw) return [{ kind: "error", error: "\u5185\u5BB9\u4E3A\u7A7A" }];
  if (raw.startsWith("{") || raw.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const blocks = raw.split(/\r?\n\s*\r?\n|\r?\n\s*---+\s*\r?\n/).map((block) => block.trim()).filter(Boolean);
      if (blocks.length > 1) {
        const out2 = [];
        for (const block of blocks) out2.push(...parseImportText(block, now));
        return out2;
      }
      return [{ kind: "error", error: "\u4E0D\u662F\u5408\u6CD5 JSON" }];
    }
    const out = [];
    walkJson(parsed, 0, /* @__PURE__ */ new Set(), out, now);
    return out.length ? out : [{ kind: "error", error: "\u672A\u627E\u5230 WorkBuddy \u767B\u5F55\u51ED\u8BC1" }];
  }
  const keyValues = parseKeyValueText(raw, now);
  if (keyValues.length) return keyValues;
  if (looksLikeBareToken(raw)) {
    return [
      {
        kind: "signin",
        signIn: { access: raw, refresh: "", expires: 0, domain: "", tokenType: "Bearer" },
        who: null
      }
    ];
  }
  return [{ kind: "error", error: "\u672A\u627E\u5230 WorkBuddy \u767B\u5F55\u51ED\u8BC1" }];
}
function sealedImportMessage(region) {
  return `${region.name} \u684C\u9762\u7248 5.6+ \u7684\u767B\u5F55\u51ED\u8BC1\u5DF2\u52A0\u5BC6\uFF0C\u65E0\u6CD5\u8BFB\u53D6\uFF1B\u8BF7\u6539\u7528\u8BBE\u5907\u7801\u767B\u5F55`;
}
async function startAuth(region, options = {}) {
  const data = await call(
    region,
    "POST",
    `/v2/plugin/auth/state?platform=${encodeURIComponent(region.platform)}`,
    {
      "X-No-Authorization": "true",
      "X-No-User-Id": "true",
      "X-No-Enterprise-Id": "true",
      "X-No-Department-Info": "true"
    },
    {},
    options
  );
  if (!isRecord(data)) throw new Error(`${region.name} \u6CA1\u6709\u8FD4\u56DE\u767B\u5F55\u4FE1\u606F`);
  const state = str(data.state);
  const authUrl = str(data.authUrl);
  if (!state || !authUrl) throw new Error(`${region.name} \u6CA1\u6709\u8FD4\u56DE\u767B\u5F55\u5730\u5740`);
  const url = new URL(authUrl);
  if (url.protocol !== "https:") throw new Error(`${region.name} \u7684\u767B\u5F55\u5730\u5740\u4E0D\u662F https`);
  url.searchParams.set("version", region.appVersion);
  url.searchParams.set("loginSessionId", randomBytes(16).toString("hex"));
  return { state, authUrl: url.toString() };
}
async function pollAuthToken(region, state, options = {}) {
  try {
    const data = await call(
      region,
      "GET",
      `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
      {},
      void 0,
      options
    );
    return isRecord(data) && Object.keys(data).length > 0 ? data : null;
  } catch (error) {
    if (error instanceof WBError && (Number(error.code) === 11217 || error.status === 408 || error.status === 429)) {
      return null;
    }
    throw error;
  }
}
async function fetchLoginAccount(region, state, account, options) {
  try {
    const data = await call(
      atRegion(region, account),
      "GET",
      `/v2/plugin/login/account?state=${encodeURIComponent(state)}`,
      {
        Authorization: `Bearer ${account.access}`,
        "X-Domain": domainOf(region, account),
        "X-No-User-Id": "true",
        "X-No-Enterprise-Id": "true"
      },
      void 0,
      options
    );
    return isRecord(data) ? data : null;
  } catch (error) {
    if (error instanceof WBError && Number(error.code) === 12151) return null;
    throw error;
  }
}
async function enterpriseOf(region, account, who, options = {}) {
  const enterpriseName = (value) => isRecord(value) ? str(value.enterpriseName) : "";
  const own = str(who.enterpriseId);
  const type = str(who.type).toLowerCase();
  if (!own && (!type || type === "personal")) return { id: "", name: "" };
  if (own && enterpriseName(who)) return { id: own, name: enterpriseName(who) };
  let list3 = [];
  try {
    const data = await call(
      atRegion(region, account),
      "GET",
      "/v2/plugin/accounts",
      { Authorization: `Bearer ${account.access}`, "X-Domain": domainOf(region, account) },
      void 0,
      options
    );
    if (isRecord(data) && Array.isArray(data.accounts)) list3 = data.accounts.filter(isRecord);
  } catch {
    return { id: own, name: "" };
  }
  const uid = str(who.uid);
  const mine = list3.filter((item) => str(item.uid) === uid && str(item.enterpriseId));
  if (own) return { id: own, name: enterpriseName(mine.find((item) => str(item.enterpriseId) === own)) };
  const same = mine.filter((item) => str(item.type).toLowerCase() === type);
  const last = mine.filter((item) => Boolean(item.lastLogin));
  const pick = same.length === 1 ? same[0] : last.length === 1 ? last[0] : mine.length === 1 ? mine[0] : void 0;
  return pick ? { id: str(pick.enterpriseId), name: enterpriseName(pick) } : { id: "", name: "" };
}
async function fetchAccounts(region, account, options = {}) {
  const headers = {
    Authorization: `Bearer ${account.access}`,
    "X-Domain": domainOf(region, account),
    ...options.withEnterprise ? enterpriseHeaders(account) : {}
  };
  const data = await call(atRegion(region, account), "GET", "/v2/plugin/accounts", headers, void 0, options);
  return isRecord(data) && Array.isArray(data.accounts) ? data.accounts.filter(isRecord) : [];
}
async function refreshTokens(region, account, options = {}) {
  if (!account.refresh) throw new Error("\u767B\u5F55\u51ED\u8BC1\u6CA1\u6709 refresh token\uFF0C\u65E0\u6CD5\u7EED\u671F");
  const now = options.now ?? Date.now();
  const data = await call(
    atRegion(region, account),
    "POST",
    "/v2/plugin/auth/token/refresh",
    {
      "X-Refresh-Token": account.refresh,
      "X-Auth-Refresh-Source": "plugin",
      "X-Domain": domainOf(region, account),
      ...enterpriseHeaders(account)
    },
    {},
    options
  );
  if (!isRecord(data)) throw new Error(`${region.name} \u6CA1\u6709\u8FD4\u56DE\u65B0\u7684\u767B\u5F55\u51ED\u8BC1`);
  const merged = mergeToken(account, data, now);
  if (!merged.access) throw new Error(`${region.name} \u6CA1\u6709\u8FD4\u56DE\u65B0\u7684 access token`);
  return merged;
}
function draftFromSignIn(region, account, who, enterprise, kind, now) {
  return {
    name: accountName(who, enterprise) || str(who.uid) || region.name,
    uid: str(who.uid),
    nickname: str(who.nickname) || str(who.phoneNumber) || "",
    region: region.id,
    domain: str(account.domain),
    enterpriseId: enterprise.id,
    enterpriseName: enterprise.name,
    kind,
    access: account.access,
    refresh: account.refresh,
    expiresAt: account.expires,
    refreshExpiresAt: account.refreshExpiresAt ?? 0,
    tokenType: account.tokenType,
    lastLoginAt: now
  };
}
async function completeAuth(region, state, token, options = {}) {
  const now = options.now ?? Date.now();
  const base = { access: "", refresh: "", expires: 0, domain: "", tokenType: "" };
  const account = mergeToken(base, token, now);
  if (!account.access) throw new Error(`${region.name} \u6CA1\u6709\u8FD4\u56DE access token`);
  const who = await fetchLoginAccount(region, state, account, options);
  if (!who) return null;
  account.uid = str(who.uid);
  const enterprise = await enterpriseOf(region, account, who, options);
  if (enterprise.id) account.enterpriseId = enterprise.id;
  return draftFromSignIn(region, account, who, enterprise, "oauth", now);
}
async function pollLogin(region, state, options = {}) {
  const token = await pollAuthToken(region, state, options);
  if (!token) return { status: "pending" };
  const account = await completeAuth(region, state, token, options);
  return account ? { status: "done", account } : { status: "pending" };
}
function candidateDedupeKey(candidate) {
  const region = regionOfDomain(candidate.signIn.domain) || candidate.build || candidate.region || "";
  const uid = str(candidate.who?.uid);
  if (uid) return `id:${region}|${uid}|${candidate.signIn.enterpriseId ?? ""}`;
  return `fp:${candidate.signIn.domain}|${candidate.signIn.access}|${candidate.signIn.refresh}`;
}
async function importSignIns(regionOrAll, texts, options = {}) {
  const results = [];
  const now = options.now ?? Date.now();
  const seenCandidates = /* @__PURE__ */ new Set();
  const seenAccounts = /* @__PURE__ */ new Set();
  for (const text of texts) {
    for (const candidate of parseImportText(text, now)) {
      if (candidate.kind === "error") {
        results.push({ type: "failed", error: candidate.error });
        continue;
      }
      if (candidate.kind === "sealed") {
        if (regionOrAll !== "all" && candidate.build && candidate.build !== regionOrAll.id) continue;
        results.push({
          type: "failed",
          error: regionOrAll === "all" ? "\u684C\u9762\u7248 5.6+ \u7684\u767B\u5F55\u51ED\u8BC1\u5DF2\u52A0\u5BC6\uFF0C\u65E0\u6CD5\u8BFB\u53D6\uFF1B\u8BF7\u6539\u7528\u8BBE\u5907\u7801\u767B\u5F55" : sealedImportMessage(regionOrAll)
        });
        continue;
      }
      const preKey = candidateDedupeKey(candidate);
      if (seenCandidates.has(preKey)) continue;
      seenCandidates.add(preKey);
      const build = regionOfDomain(candidate.signIn.domain) || candidate.build || "";
      let region;
      if (regionOrAll === "all") {
        const detected = build || candidate.region || "";
        if (!detected) {
          results.push({ type: "failed", error: "\u65E0\u6CD5\u5224\u65AD\u533A\u57DF\uFF0C\u8BF7\u9009\u62E9\u56FD\u5185\u6216\u56FD\u5916\u540E\u91CD\u8BD5" });
          continue;
        }
        region = getRegion(detected);
      } else {
        region = regionOrAll;
      }
      const who = candidate.who;
      const accountId = who ? accountName(who, null) : "";
      try {
        if (build && build !== region.id) {
          throw new Error(`\u8FD9\u662F ${getRegion(build).name} \u7684\u767B\u5F55\u51ED\u8BC1\uFF0C\u8BF7\u5728\u5BF9\u5E94\u533A\u57DF\u5BFC\u5165`);
        }
        let account = { ...candidate.signIn, source: "imported" };
        if (refreshable(account, now)) {
          account = await refreshTokens(region, account, options);
        } else if (!account.access || stale(account, now)) {
          throw new Error("\u767B\u5F55\u51ED\u8BC1\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u5728\u539F\u5DE5\u5177\u91CD\u65B0\u767B\u5F55\u540E\u518D\u5BFC\u5165");
        }
        let owner = who;
        if (!owner || !str(owner.uid)) {
          const list3 = await fetchAccounts(region, account, { ...options, withEnterprise: true });
          const all = list3.filter((item) => str(item.uid));
          const enterpriseId = str(account.enterpriseId);
          const picked = enterpriseId ? all.filter((item) => str(item.enterpriseId) === enterpriseId) : all.filter((item) => Boolean(item.lastLogin));
          const chosen = picked.length === 1 ? picked[0] : all.length === 1 ? all[0] : null;
          owner = chosen ? plainWho(chosen) : null;
          if (!owner) throw new Error(`${region.name} \u6CA1\u6709\u8BF4\u660E\u8FD9\u4EFD\u767B\u5F55\u51ED\u8BC1\u5C5E\u4E8E\u54EA\u4E2A\u8D26\u53F7`);
        }
        account.uid = str(owner.uid);
        const enterprise = await enterpriseOf(region, account, owner, options);
        if (enterprise.id) account.enterpriseId = enterprise.id;
        const draft = draftFromSignIn(
          region,
          account,
          owner,
          enterprise,
          "imported",
          now
        );
        const accountKey = `${draft.region}|${draft.uid}|${draft.enterpriseId ?? ""}`;
        if (seenAccounts.has(accountKey)) continue;
        seenAccounts.add(accountKey);
        results.push({ type: "success", account: draft });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ type: "failed", error: message, ...accountId ? { accountId } : {} });
      }
    }
  }
  return results;
}
function exportCredential(account) {
  if (account.kind === "api_key" || account.key && !account.access) {
    return JSON.stringify(
      {
        type: "api",
        region: account.region ?? "cn",
        uid: account.uid ?? "",
        name: account.name ?? "",
        key: account.key ?? account.access ?? ""
      },
      null,
      2
    );
  }
  return JSON.stringify(
    {
      type: "oauth",
      region: account.region ?? "cn",
      uid: account.uid ?? "",
      nickname: account.nickname || account.name || "",
      domain: account.domain ?? "",
      ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {},
      access: account.access ?? "",
      refresh: account.refresh ?? "",
      expiresAt: account.expiresAt ?? 0,
      ...account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {},
      tokenType: account.tokenType ?? ""
    },
    null,
    2
  );
}

// src/core/accounts.ts
var accounts_exports = {};
__export(accounts_exports, {
  exportAccount: () => exportAccount,
  hasAccount: () => hasAccount,
  listAccounts: () => listAccounts,
  listAccountsBestEffort: () => listAccountsBestEffort,
  markAccountInvalidAt: () => markAccountInvalidAt,
  moveAccount: () => moveAccount,
  removeAccount: () => removeAccount,
  saveAccount: () => saveAccount,
  setAccountEnabled: () => setAccountEnabled,
  updateAccountTokens: () => updateAccountTokens
});
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path2 from "node:path";

// src/core/config.ts
var config_exports = {};
__export(config_exports, {
  DEFAULT_CONFIG: () => DEFAULT_CONFIG,
  PLUGIN_ID: () => PLUGIN_ID,
  configPath: () => configPath,
  dataDir: () => dataDir,
  isModelDisabled: () => isModelDisabled,
  normalizeDisabledModels: () => normalizeDisabledModels,
  readConfig: () => readConfig,
  writeConfig: () => writeConfig
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var PLUGIN_ID = "liulei92.workbuddy-gateway";
var DEFAULT_CONFIG = {
  port: 8957,
  lan: false,
  apiKey: "",
  strategy: "order",
  sessionSticky: true,
  maxAccountsPerRequest: 3,
  freeOnly: false,
  hideHarnessName: false,
  cnFlashEstimate: false,
  aiFlashEstimate: false,
  disabledModels: []
};
function dataDir() {
  const injected = process.env.AICODE_DATA_DIR;
  const dir = injected && injected.trim() ? injected : path.join(os.tmpdir(), "aiverse-plugin-data", process.env.AICODE_PLUGIN_ID || PLUGIN_ID);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function configPath() {
  return path.join(dataDir(), "config.json");
}
function normalizeDisabledModels(value) {
  if (!Array.isArray(value)) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 1e3) break;
  }
  return out;
}
function isModelDisabled(cfg, exposedId) {
  return Array.isArray(cfg.disabledModels) && cfg.disabledModels.includes(String(exposedId ?? "").trim());
}
function readConfig() {
  try {
    const raw = fs.readFileSync(configPath(), "utf8");
    if (!raw.trim()) return { ...DEFAULT_CONFIG, disabledModels: [] };
    const parsed = JSON.parse(raw);
    const values = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    const merged = { ...DEFAULT_CONFIG, ...values };
    return {
      ...merged,
      strategy: normalizeStrategy(merged.strategy),
      disabledModels: normalizeDisabledModels(merged.disabledModels)
    };
  } catch {
    return { ...DEFAULT_CONFIG, disabledModels: [] };
  }
}
function normalizeStrategy(value) {
  return value === "roundrobin" || value === "credit" || value === "expiry" ? value : "order";
}
function writeConfig(config) {
  const file2 = configPath();
  const tmp = `${file2}.${process.pid}.tmp`;
  const normalized = { ...config, disabledModels: normalizeDisabledModels(config.disabledModels) };
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), { encoding: "utf8", mode: 384 });
  fs.renameSync(tmp, file2);
}

// src/core/store.ts
var store_exports = {};
__export(store_exports, {
  MAX_VALUE_BYTES: () => MAX_VALUE_BYTES,
  attachHost: () => attachHost,
  attachMemory: () => attachMemory,
  backendKind: () => backendKind,
  get: () => get,
  keys: () => keys,
  remove: () => remove,
  set: () => set
});
var MAX_VALUE_BYTES = 64 * 1024;
var caller = null;
var memory = null;
function attachHost(fn) {
  caller = fn;
  memory = null;
}
function attachMemory() {
  caller = null;
  memory = /* @__PURE__ */ new Map();
}
function backendKind() {
  if (caller) return "host";
  return memory ? "memory" : "unavailable";
}
function requireBackend() {
  if (caller) return "host";
  if (memory) return "memory";
  const error = new Error("\u51ED\u636E\u5B58\u50A8\u5C1A\u672A\u8FDE\u63A5\u5BBF\u4E3B\u901A\u9053");
  error.code = "STORAGE_UNAVAILABLE";
  throw error;
}
function checkSize(key, value) {
  if (Buffer.byteLength(value, "utf8") <= MAX_VALUE_BYTES) return;
  const error = new Error(`\u51ED\u636E\u300C${key}\u300D\u8D85\u8FC7 64 KiB \u4E0A\u9650\uFF08UTF-8\uFF09\uFF0C\u65E0\u6CD5\u4FDD\u5B58`);
  error.code = "TOO_LARGE";
  throw error;
}
async function get(key) {
  const backend = requireBackend();
  if (backend === "memory") return memory?.has(key) ? memory.get(key) ?? "" : "";
  const result = await caller("host.secrets.get", { key });
  const value = result && typeof result === "object" && "value" in result ? result.value : "";
  return typeof value === "string" ? value : "";
}
async function set(key, value) {
  const text = String(value ?? "");
  checkSize(key, text);
  const backend = requireBackend();
  if (backend === "memory") memory?.set(key, text);
  else await caller("host.secrets.set", { key, value: text });
  return true;
}
async function remove(key) {
  const backend = requireBackend();
  if (backend === "memory") memory?.delete(key);
  else await caller("host.secrets.delete", { key });
  return true;
}
async function keys() {
  const backend = requireBackend();
  if (backend === "memory") return Array.from(memory?.keys() ?? []);
  const result = await caller("host.secrets.list", {});
  if (Array.isArray(result)) return result.filter((item) => typeof item === "string");
  if (result && typeof result === "object" && "keys" in result) {
    const list3 = result.keys;
    if (Array.isArray(list3)) return list3.filter((item) => typeof item === "string");
  }
  return [];
}

// src/core/accounts.ts
function accountsFile() {
  return path2.join(dataDir(), "accounts.json");
}
function findMeta(file2, ref) {
  if (ref.credentialRef) {
    const byRef = file2.accounts.find((account) => account.credentialRef === ref.credentialRef);
    if (byRef) return byRef;
  }
  const identity = accountIdentity(ref);
  return file2.accounts.find((account) => accountIdentity(account) === identity);
}
function accountIdentity(input) {
  if (input.kind === "api_key") {
    const key = input.key || input.uid;
    return `${input.region}|api|${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
  }
  return `${input.region}|${input.uid}|${input.enterpriseId ?? ""}`;
}
function credentialRefFor(identity) {
  return "acct_" + createHash("sha256").update(identity).digest("hex").slice(0, 24);
}
function readAccountFile() {
  let raw = "";
  try {
    raw = readFileSync(accountsFile(), "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { version: 1, accounts: [] };
    }
    throw error;
  }
  if (!raw.trim()) return { version: 1, accounts: [] };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("\u8D26\u53F7\u6587\u4EF6\u683C\u5F0F\u635F\u574F\uFF1A\u4E0D\u662F\u5408\u6CD5 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== 1 || !Array.isArray(parsed.accounts)) {
    throw new Error("\u8D26\u53F7\u6587\u4EF6\u683C\u5F0F\u635F\u574F\u6216\u7248\u672C\u4E0D\u53D7\u652F\u6301");
  }
  const seen = /* @__PURE__ */ new Set();
  for (const account of parsed.accounts) {
    if (!account || typeof account !== "object" || typeof account.uid !== "string" || !account.uid) {
      throw new Error("\u8D26\u53F7\u6587\u4EF6\u683C\u5F0F\u635F\u574F\uFF1A\u8D26\u53F7\u6807\u8BC6\u7F3A\u5931");
    }
    if (seen.has(account.credentialRef)) throw new Error("\u8D26\u53F7\u6587\u4EF6\u683C\u5F0F\u635F\u574F\uFF1A\u51ED\u636E\u5F15\u7528\u91CD\u590D");
    seen.add(account.credentialRef);
  }
  return parsed;
}
function writeAccountFile(file2) {
  const target = accountsFile();
  const tmp = `${target}.${process.pid}.tmp`;
  mkdirSync(path2.dirname(target), { recursive: true });
  writeFileSync(tmp, JSON.stringify(file2, null, 2), { encoding: "utf8", mode: 384 });
  chmodSync(tmp, 384);
  renameSync(tmp, target);
}
async function listAccounts() {
  const file2 = readAccountFile();
  const sorted = [...file2.accounts].sort((a, b) => a.order - b.order);
  const out = [];
  for (const meta of sorted) {
    const raw = await get(meta.credentialRef);
    if (!raw) throw new Error(`\u8D26\u53F7 ${meta.name || meta.uid.slice(-4)} \u7684\u51ED\u636E\u7F3A\u5931`);
    let credential;
    try {
      credential = JSON.parse(raw);
    } catch {
      throw new Error(`\u8D26\u53F7 ${meta.name || meta.uid.slice(-4)} \u7684\u51ED\u636E\u683C\u5F0F\u635F\u574F`);
    }
    out.push({
      ...meta,
      access: typeof credential.access === "string" ? credential.access : "",
      refresh: typeof credential.refresh === "string" ? credential.refresh : "",
      key: typeof credential.key === "string" ? credential.key : "",
      tokenType: typeof credential.tokenType === "string" ? credential.tokenType : ""
    });
  }
  return out;
}
async function listAccountsBestEffort() {
  const file2 = readAccountFile();
  const sorted = [...file2.accounts].sort((a, b) => a.order - b.order);
  const accounts2 = [];
  const skipped = [];
  for (const meta of sorted) {
    const label = meta.name || meta.uid.slice(-4);
    const raw = await get(meta.credentialRef);
    let credential = null;
    if (raw) {
      try {
        credential = JSON.parse(raw);
      } catch {
        credential = null;
      }
    }
    if (!credential) {
      skipped.push({ label, region: meta.region, kind: meta.kind });
      continue;
    }
    accounts2.push({
      ...meta,
      access: typeof credential.access === "string" ? credential.access : "",
      refresh: typeof credential.refresh === "string" ? credential.refresh : "",
      key: typeof credential.key === "string" ? credential.key : "",
      tokenType: typeof credential.tokenType === "string" ? credential.tokenType : ""
    });
  }
  return { accounts: accounts2, skipped };
}
function hasAccount(draft) {
  const file2 = readAccountFile();
  const identity = accountIdentity({
    region: draft.region,
    uid: draft.uid,
    enterpriseId: draft.enterpriseId,
    kind: draft.kind,
    key: draft.key
  });
  return file2.accounts.some((account) => accountIdentity(account) === identity);
}
async function saveAccount(draft, now = Date.now()) {
  const file2 = readAccountFile();
  const identity = accountIdentity({
    region: draft.region,
    uid: draft.uid,
    enterpriseId: draft.enterpriseId,
    kind: draft.kind,
    key: draft.key
  });
  const existing = file2.accounts.find((account) => accountIdentity(account) === identity);
  const credentialRef = existing?.credentialRef ?? credentialRefFor(identity);
  const credential = {
    access: draft.access ?? "",
    refresh: draft.refresh ?? "",
    key: draft.key ?? "",
    tokenType: draft.tokenType ?? ""
  };
  await set(credentialRef, JSON.stringify(credential));
  const order = existing?.order ?? file2.accounts.reduce((max, account) => Math.max(max, account.order), 0) + 1;
  const metadata = {
    uid: draft.uid,
    name: draft.name,
    nickname: draft.nickname ?? "",
    region: draft.region,
    domain: draft.domain ?? "",
    enterpriseId: draft.enterpriseId ?? "",
    enterpriseName: draft.enterpriseName ?? "",
    kind: draft.kind,
    expiresAt: draft.expiresAt ?? 0,
    refreshExpiresAt: draft.refreshExpiresAt ?? 0,
    invalidAt: 0,
    lastLoginAt: draft.lastLoginAt ?? now,
    enabled: existing?.enabled ?? true,
    order,
    credentialRef
  };
  const accounts2 = existing ? file2.accounts.map((account) => account.credentialRef === existing.credentialRef ? metadata : account) : [...file2.accounts, metadata];
  writeAccountFile({ version: 1, accounts: accounts2 });
  return {
    ...metadata,
    access: credential.access,
    refresh: credential.refresh,
    key: credential.key,
    tokenType: credential.tokenType
  };
}
async function removeAccount(ref) {
  const file2 = readAccountFile();
  const existing = findMeta(file2, ref);
  if (!existing) return false;
  await remove(existing.credentialRef);
  writeAccountFile({ version: 1, accounts: file2.accounts.filter((account) => account !== existing) });
  return true;
}
async function updateAccountTokens(ref, tokens) {
  const file2 = readAccountFile();
  const existing = findMeta(file2, ref);
  if (!existing) return null;
  const raw = await get(existing.credentialRef);
  let credential = { access: "", refresh: "", key: "", tokenType: "" };
  if (raw) {
    try {
      credential = { ...credential, ...JSON.parse(raw) };
    } catch {
    }
  }
  credential.access = tokens.access;
  credential.refresh = tokens.refresh;
  credential.tokenType = tokens.tokenType ?? credential.tokenType;
  await set(existing.credentialRef, JSON.stringify(credential));
  const metadata = {
    ...existing,
    expiresAt: tokens.expiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt ?? 0,
    invalidAt: 0,
    ...tokens.domain !== void 0 ? { domain: tokens.domain } : {}
  };
  writeAccountFile({
    version: 1,
    accounts: file2.accounts.map((account) => account === existing ? metadata : account)
  });
  return {
    ...metadata,
    access: credential.access,
    refresh: credential.refresh,
    key: credential.key,
    tokenType: credential.tokenType
  };
}
async function markAccountInvalidAt(ref, now = Date.now()) {
  const file2 = readAccountFile();
  const existing = findMeta(file2, ref);
  if (!existing || existing.invalidAt) return;
  writeAccountFile({
    version: 1,
    accounts: file2.accounts.map(
      (account) => account === existing ? { ...account, invalidAt: now } : account
    )
  });
}
async function setAccountEnabled(ref, enabled) {
  const file2 = readAccountFile();
  const existing = findMeta(file2, ref);
  if (!existing) return null;
  const metadata = { ...existing, enabled };
  writeAccountFile({
    version: 1,
    accounts: file2.accounts.map((account) => account === existing ? metadata : account)
  });
  const raw = await get(existing.credentialRef);
  let credential = {};
  if (raw) {
    try {
      credential = JSON.parse(raw);
    } catch {
      credential = {};
    }
  }
  return {
    ...metadata,
    access: typeof credential.access === "string" ? credential.access : "",
    refresh: typeof credential.refresh === "string" ? credential.refresh : "",
    key: typeof credential.key === "string" ? credential.key : "",
    tokenType: typeof credential.tokenType === "string" ? credential.tokenType : ""
  };
}
async function moveAccount(ref, direction) {
  const file2 = readAccountFile();
  const targetMeta = findMeta(file2, ref);
  if (!targetMeta) return false;
  const sorted = [...file2.accounts].sort((a, b) => a.order - b.order);
  const index = sorted.findIndex((account) => account.credentialRef === targetMeta.credentialRef);
  if (index < 0) return false;
  let target = index;
  if (direction === "up") target = Math.max(0, index - 1);
  else if (direction === "down") target = Math.min(sorted.length - 1, index + 1);
  else if (direction === "top") target = 0;
  else target = sorted.length - 1;
  if (target === index) return false;
  const [item] = sorted.splice(index, 1);
  sorted.splice(target, 0, item);
  writeAccountFile({
    version: 1,
    accounts: sorted.map((account, position) => ({ ...account, order: position + 1 }))
  });
  return true;
}
function exportAccount(account) {
  return exportCredential(account);
}

// src/core/tokens.ts
var tokens_exports = {};
__export(tokens_exports, {
  SignInExpiredError: () => SignInExpiredError,
  clearInvalidMark: () => clearInvalidMark,
  ensureFreshToken: () => ensureFreshToken,
  formatStamp: () => formatStamp,
  isAccountInvalid: () => isAccountInvalid,
  markAccountInvalid: () => markAccountInvalid,
  needsTokenRefresh: () => needsTokenRefresh,
  noteRequestSuccess: () => noteRequestSuccess,
  refreshAfterUnauthorized: () => refreshAfterUnauthorized,
  refreshBackoffFor: () => refreshBackoffFor,
  resetTokenRuntime: () => resetTokenRuntime,
  shouldSkipRefresh: () => shouldSkipRefresh,
  signInTag: () => signInTag,
  tokenAccountKey: () => tokenAccountKey,
  tokenAgeMs: () => tokenAgeMs,
  tokenLifeMs: () => tokenLifeMs
});
import { createHash as createHash2 } from "node:crypto";

// src/core/account-lock.ts
var account_lock_exports = {};
__export(account_lock_exports, {
  acquire: () => acquire,
  reset: () => reset,
  size: () => size,
  tryAcquire: () => tryAcquire
});
var accounts = /* @__PURE__ */ new Map();
function abortError(signal) {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}
function cleanupWaiter(waiter) {
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.onAbort = null;
  }
  if (waiter.timer) {
    clearTimeout(waiter.timer);
    waiter.timer = null;
  }
}
function makeRelease(key, entry) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = entry.queue.shift();
    if (next) {
      cleanupWaiter(next);
      next.resolve(makeRelease(key, entry));
      return;
    }
    entry.active = false;
    if (accounts.get(key) === entry) accounts.delete(key);
  };
}
function tryAcquire(key) {
  const name = String(key || "");
  if (!name) return () => {
  };
  let entry = accounts.get(name);
  if (!entry) {
    entry = { active: false, queue: [] };
    accounts.set(name, entry);
  }
  if (entry.active) return null;
  entry.active = true;
  return makeRelease(name, entry);
}
function acquire(key, options = {}) {
  const name = String(key || "");
  if (!name) return Promise.resolve(() => {
  });
  const { signal, timeoutMs } = options;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  let entry = accounts.get(name);
  if (!entry) {
    entry = { active: false, queue: [] };
    accounts.set(name, entry);
  }
  if (!entry.active) {
    entry.active = true;
    return Promise.resolve(makeRelease(name, entry));
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, onAbort: null, timer: null };
    const removeWaiter = () => {
      const index = entry.queue.indexOf(waiter);
      if (index !== -1) entry.queue.splice(index, 1);
      cleanupWaiter(waiter);
    };
    if (signal) {
      waiter.onAbort = () => {
        removeWaiter();
        reject(abortError(signal));
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      if (signal.aborted) {
        waiter.onAbort();
        return;
      }
    }
    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      waiter.timer = setTimeout(() => {
        removeWaiter();
        const error = new Error("\u7B49\u5F85\u8D26\u53F7\u7A7A\u95F2\u8D85\u65F6");
        error.code = "ACCOUNT_QUEUE_TIMEOUT";
        reject(error);
      }, timeoutMs);
    }
    entry.queue.push(waiter);
  });
}
function size() {
  return accounts.size;
}
function reset() {
  accounts.clear();
}

// src/core/state.ts
var state_exports = {};
__export(state_exports, {
  clearCollapsed: () => clearCollapsed,
  readState: () => readState,
  setCollapsed: () => setCollapsed,
  statePath: () => statePath,
  writeState: () => writeState
});
import fs2 from "node:fs";
import path3 from "node:path";
function statePath() {
  return path3.join(dataDir(), "state.json");
}
function emptyState() {
  return { version: 1, invalid: {}, refreshBackoff: {}, sticky: {}, checkin: {}, checkinHistory: [], login: null, collapsed: {} };
}
function booleansOf(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "boolean") out[key] = item;
  }
  return out;
}
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function readState() {
  let raw = "";
  try {
    raw = fs2.readFileSync(statePath(), "utf8");
  } catch {
    return emptyState();
  }
  if (!raw.trim()) return emptyState();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyState();
    const value = parsed;
    const checkinHistory = Array.isArray(value.checkinHistory) ? value.checkinHistory.filter((item) => !!item && typeof item === "object" && !Array.isArray(item)).slice(-100) : [];
    const rawLogin = value.login;
    const login = rawLogin && typeof rawLogin === "object" && !Array.isArray(rawLogin) && (rawLogin.region === "cn" || rawLogin.region === "global") && typeof rawLogin.state === "string" && typeof rawLogin.authUrl === "string" && Number.isFinite(Number(rawLogin.startedAt)) && Number.isFinite(Number(rawLogin.expiresAt)) ? {
      region: rawLogin.region,
      state: rawLogin.state,
      authUrl: rawLogin.authUrl,
      startedAt: Number(rawLogin.startedAt),
      expiresAt: Number(rawLogin.expiresAt)
    } : null;
    return {
      version: 1,
      invalid: asRecord(value.invalid),
      refreshBackoff: asRecord(value.refreshBackoff),
      sticky: asRecord(value.sticky),
      checkin: asRecord(value.checkin),
      checkinHistory,
      login,
      collapsed: booleansOf(value.collapsed)
    };
  } catch {
    return emptyState();
  }
}
function writeState(state) {
  const target = statePath();
  const tmp = `${target}.${process.pid}.tmp`;
  fs2.mkdirSync(path3.dirname(target), { recursive: true });
  fs2.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 384 });
  fs2.renameSync(tmp, target);
}
function setCollapsed(key, collapsed) {
  const saved = readState();
  saved.collapsed[key] = collapsed;
  writeState(saved);
}
function clearCollapsed(key) {
  const saved = readState();
  if (!(key in saved.collapsed)) return;
  delete saved.collapsed[key];
  writeState(saved);
}

// src/core/tokens.ts
var EARLY_MS = 60 * 1e3;
var AHEAD_MS = 10 * 86400 * 1e3;
var LONG_MS = 2 * AHEAD_MS;
var AGED_MS = 86400 * 1e3;
var RETRY_BASE_MS = 60 * 1e3;
var UNSURE_MOST = 6;
var UNSURE_TOTAL = 12;
var SignInExpiredError = class extends Error {
  constructor(reason, firstAt, unsent = true) {
    super(`WorkBuddy \u767B\u5F55\u5DF2\u5931\u6548\uFF1A${reason}\uFF1B${unsent ? "unsent, " : ""}first at ${formatStamp(firstAt)}\uFF1B\u8BF7\u91CD\u65B0\u767B\u5F55\u8BE5\u8D26\u53F7`);
    this.status = 401;
    this.code = "sign_in_expired";
    this.name = "SignInExpiredError";
    this.firstAt = firstAt;
    this.reason = reason;
    this.unsent = unsent;
  }
};
var inFlight = /* @__PURE__ */ new Map();
function resetTokenRuntime() {
  inFlight.clear();
}
function tokenAccountKey(account) {
  return `${account.region}:${account.uid}:${account.enterpriseId || ""}`;
}
function signInTag(account) {
  return createHash2("sha256").update(tokenAccountKey(account)).digest("hex").slice(0, 8);
}
function hashToken(token) {
  return createHash2("sha256").update(String(token ?? "")).digest("hex").slice(0, 16);
}
function formatStamp(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}
function tokenLifeMs(access) {
  const claims = claimsOf(access);
  const iat = Number(claims?.iat);
  const exp = Number(claims?.exp);
  return iat > 0 && exp > iat ? (exp - iat) * 1e3 : 0;
}
function tokenAgeMs(access, now = Date.now()) {
  const iat = Number(claimsOf(access)?.iat);
  return iat > 0 ? Math.max(0, now - iat * 1e3) : 0;
}
function effectiveExpiresAt(account) {
  if (account.expiresAt > 0) return account.expiresAt;
  const exp = Number(claimsOf(account.access)?.exp);
  return exp > 0 ? exp * 1e3 : 0;
}
function needsTokenRefresh(account, now = Date.now()) {
  if (!account.access) return true;
  const expires = effectiveExpiresAt(account);
  if (expires > 0 && now >= expires - EARLY_MS) return true;
  if (expires > 0 && tokenLifeMs(account.access) >= LONG_MS) {
    const left = expires - now;
    if (left <= AHEAD_MS) return true;
    if (tokenAgeMs(account.access, now) >= AGED_MS) return true;
  }
  return false;
}
function refreshTrigger(account, now) {
  const expires = effectiveExpiresAt(account);
  if (expires > 0 && now >= expires - EARLY_MS) return "near its end";
  if (tokenLifeMs(account.access) >= LONG_MS) {
    if (expires - now <= AHEAD_MS) return "ahead of its end";
    if (tokenAgeMs(account.access, now) >= AGED_MS) return "a day old";
  }
  return "near its end";
}
function formatAge(ageMs) {
  if (!ageMs) return "names no time of issue";
  if (ageMs >= 36e5) return `issued ${(ageMs / 36e5).toFixed(1)} h ago`;
  if (ageMs >= 6e4) return `issued ${Math.round(ageMs / 6e4)} min ago`;
  return `issued ${Math.round(ageMs / 1e3)} s ago`;
}
function invalidMarkFor(account) {
  const state = readState();
  const mark = state.invalid[tokenAccountKey(account)];
  if (!mark) return null;
  if (mark.accessDigest && mark.accessDigest !== hashToken(account.access)) return null;
  return mark;
}
function isAccountInvalid(account) {
  return invalidMarkFor(account) !== null;
}
function markAccountInvalid(account, reason, now = Date.now()) {
  const state = readState();
  const key = tokenAccountKey(account);
  const accessDigest = hashToken(account.access);
  const existing = state.invalid[key];
  const mark = existing && existing.accessDigest === accessDigest ? existing : {
    reason: String(reason || "WorkBuddy \u767B\u5F55\u5DF2\u5931\u6548").slice(0, 300),
    at: now,
    digest: signInTag(account),
    accessDigest
  };
  state.invalid[key] = mark;
  delete state.refreshBackoff[key];
  writeState(state);
  return mark;
}
function clearInvalidMark(account) {
  const state = readState();
  const key = tokenAccountKey(account);
  if (!state.invalid[key]) return;
  delete state.invalid[key];
  writeState(state);
}
function noteRequestSuccess(account) {
  clearInvalidMark(account);
}
function wordsOf(error) {
  const text = error instanceof WBError ? `${error.said ?? ""} ${error.message ?? ""}` : error instanceof Error ? error.message : String(error);
  return text.toLowerCase().replace(/[0-9a-f-]*\d[0-9a-f-]*/g, "#").replace(/\s+/g, " ").trim();
}
function refreshBackoffFor(account) {
  const state = readState();
  const mark = state.refreshBackoff[tokenAccountKey(account)];
  if (!mark) return null;
  if (mark.refreshDigest && mark.refreshDigest !== hashToken(account.refresh)) return null;
  return mark;
}
function shouldSkipRefresh(account, now = Date.now()) {
  const mark = refreshBackoffFor(account);
  if (!mark) return false;
  if (mark.givenUp) return true;
  return mark.until > now;
}
function recordRefreshFailure(account, error, now) {
  const state = readState();
  const key = tokenAccountKey(account);
  const refreshDigest = hashToken(account.refresh);
  const previous = state.refreshBackoff[key];
  const validPrevious = previous && previous.refreshDigest === refreshDigest ? previous : void 0;
  const words = wordsOf(error);
  const n = (validPrevious?.n ?? 0) + 1;
  const same = validPrevious && validPrevious.words === words ? validPrevious.same + 1 : 1;
  const givenUp = same >= UNSURE_MOST || n >= UNSURE_TOTAL;
  const wait = Math.min(RETRY_BASE_MS * 2 ** Math.min(n - 1, 4), 16 * 60 * 1e3);
  const mark = {
    n,
    same,
    words,
    until: givenUp ? 0 : now + wait,
    at: validPrevious?.at ?? now,
    refreshDigest,
    ...givenUp ? { givenUp: true } : {}
  };
  state.refreshBackoff[key] = mark;
  writeState(state);
  return mark;
}
function toSignIn(account) {
  return {
    access: account.access,
    refresh: account.refresh,
    expires: account.expiresAt,
    ...account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {},
    domain: account.domain ?? "",
    tokenType: account.tokenType ?? "",
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {},
    ...account.uid ? { uid: account.uid } : {},
    ...account.source ? { source: account.source } : {},
    ...account.key ? { key: account.key } : {}
  };
}
async function saveRenewed(previous, next, deps) {
  if (!deps.saveAccount) return;
  const unchanged = previous.access === next.access && previous.refresh === next.refresh && previous.expiresAt === next.expiresAt && (previous.refreshExpiresAt ?? 0) === (next.refreshExpiresAt ?? 0) && previous.domain === next.domain && previous.tokenType === next.tokenType;
  if (unchanged) return;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await deps.saveAccount(next);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
function clearTokenState(previous) {
  const state = readState();
  const key = tokenAccountKey(previous);
  let changed = false;
  if (state.invalid[key]) {
    delete state.invalid[key];
    changed = true;
  }
  if (state.refreshBackoff[key]) {
    delete state.refreshBackoff[key];
    changed = true;
  }
  if (changed) writeState(state);
}
async function performRefresh(account, deps, trigger, now) {
  const region = getRegion(account.region);
  const log = deps.log ?? (() => {
  });
  const tag = signInTag(account);
  const age = formatAge(tokenAgeMs(account.access, now));
  const options = {
    now,
    ...deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {},
    ...deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}
  };
  try {
    const refreshed = await refreshTokens(region, toSignIn(account), options);
    const next = {
      ...account,
      access: refreshed.access,
      refresh: refreshed.refresh || account.refresh,
      expiresAt: refreshed.expires,
      refreshExpiresAt: refreshed.refreshExpiresAt ?? 0,
      domain: refreshed.domain || account.domain,
      tokenType: refreshed.tokenType || account.tokenType
    };
    await saveRenewed(account, next, deps);
    clearTokenState(account);
    log(
      "info",
      `renewed the ${region.name} sign-in (${trigger}; sign-in ${tag}, its access token ${age}): ${next.access === account.access ? "the same" : "a new"} access token, ${next.refresh === account.refresh ? "the same" : "a new"} refresh token`
    );
    return next;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (signInGone(error)) {
      const mark = markAccountInvalid(account, message, now);
      log(
        "warn",
        `renewing the ${region.name} sign-in ${trigger} failed: ${message}; WorkBuddy said the sign-in is gone, marked (sign-in ${tag}, its access token ${age})`
      );
      throw new SignInExpiredError(mark.reason, mark.at, false);
    }
    if (signInUnsure(error)) {
      const backoff = recordRefreshFailure(account, error, now);
      log(
        "warn",
        `renewing the ${region.name} sign-in ${trigger} failed: ${message}; its current access token is kept (sign-in ${tag}, its access token ${age})`
      );
      if (backoff.givenUp) {
        if (account.access) return account;
        throw new SignInExpiredError(`WorkBuddy \u8FDE\u7EED\u62D2\u7EDD\u7EED\u671F\uFF1A${message}`, backoff.at, false);
      }
      if (account.access) return account;
      throw error;
    }
    log(
      "warn",
      `renewing the ${region.name} sign-in ${trigger} failed: ${message}; its current access token is kept (sign-in ${tag}, its access token ${age})`
    );
    if (account.access) return account;
    throw error;
  }
}
async function refreshUnderLock(account, deps, trigger, force, alreadyLocked = false) {
  const release = alreadyLocked ? () => {
  } : tryAcquire(tokenAccountKey(account));
  if (!release) return account;
  try {
    const now = deps.now ? deps.now() : Date.now();
    let current = account;
    if (deps.loadAccount) {
      const latest = await deps.loadAccount(account).catch(() => null);
      if (latest) {
        const latestMark = invalidMarkFor(latest);
        if (latestMark) throw new SignInExpiredError(latestMark.reason, latestMark.at, true);
        if (latest.access !== account.access || latest.refresh !== account.refresh) {
          if (force) {
            if (latest.access !== account.access) return latest;
          } else if (!needsTokenRefresh(latest, now)) {
            return latest;
          }
          current = latest;
        } else {
          current = latest;
        }
      }
    }
    if (shouldSkipRefresh(current, now)) return current;
    return await performRefresh(current, deps, trigger, now);
  } finally {
    release();
  }
}
async function ensureFreshToken(account, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const mark = invalidMarkFor(account);
  if (mark) throw new SignInExpiredError(mark.reason, mark.at, true);
  if (!needsTokenRefresh(account, now)) return { account, refreshed: false };
  if (account.source === "key" || !account.refresh) return { account, refreshed: false };
  if (shouldSkipRefresh(account, now)) return { account, refreshed: false };
  const key = tokenAccountKey(account);
  const existing = inFlight.get(key);
  if (existing) {
    const next = await existing;
    return { account: next, refreshed: next.access !== account.access || next.refresh !== account.refresh };
  }
  const task = refreshUnderLock(account, deps, refreshTrigger(account, now), false);
  inFlight.set(key, task);
  try {
    const next = await task;
    return { account: next, refreshed: next.access !== account.access || next.refresh !== account.refresh };
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}
async function refreshAfterUnauthorized(account, deps = {}, options = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const mark = invalidMarkFor(account);
  if (mark) throw new SignInExpiredError(mark.reason, mark.at, true);
  if (account.source === "key" || !account.refresh) {
    throw new SignInExpiredError("API Key \u88AB\u62D2\u7EDD\u6216\u767B\u5F55\u51ED\u8BC1\u6CA1\u6709 refresh token", now, false);
  }
  if (shouldSkipRefresh(account, now)) {
    const backoff = refreshBackoffFor(account);
    throw new SignInExpiredError(
      backoff?.givenUp ? "\u7EED\u671F\u5DF2\u88AB WorkBuddy \u591A\u6B21\u62D2\u7EDD\uFF0C\u5DF2\u505C\u6B62\u91CD\u8BD5" : "\u7EED\u671F\u9000\u907F\u4E2D",
      backoff?.at ?? now,
      true
    );
  }
  const key = tokenAccountKey(account);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const task = refreshUnderLock(account, deps, "a chat was refused (401)", true, options.alreadyLocked === true);
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

// src/core/pool.ts
var pool_exports = {};
__export(pool_exports, {
  AccountPool: () => AccountPool,
  accountPoolKey: () => accountPoolKey
});
import { createHash as createHash3 } from "node:crypto";
var DEFAULT_NETWORK_COOLDOWN_MS = 60 * 1e3;
var DEFAULT_MODEL_COOLDOWN_MS = 10 * 60 * 1e3;
var DEFAULT_STICKY_LIMIT = 256;
var DEFAULT_MAX_ACCOUNTS = 3;
function accountPoolKey(account) {
  if (account.kind === "api_key") {
    const key = account.key || account.uid;
    return `${account.region}|api|${createHash3("sha256").update(key).digest("hex").slice(0, 16)}`;
  }
  return `${account.region}|${account.uid}|${account.enterpriseId || ""}`;
}
var AccountPool = class {
  constructor(accounts2, options = {}) {
    this.accountCooldown = /* @__PURE__ */ new Map();
    this.modelCooldown = /* @__PURE__ */ new Map();
    this.modelExcluded = /* @__PURE__ */ new Map();
    this.sticky = /* @__PURE__ */ new Map();
    this.roundRobinCursor = /* @__PURE__ */ new Map();
    this.accounts = [...accounts2];
    this.now = options.now ?? (() => Date.now());
    this.stickyLimit = options.stickyLimit ?? DEFAULT_STICKY_LIMIT;
    this.networkCooldownMs = options.networkCooldownMs ?? DEFAULT_NETWORK_COOLDOWN_MS;
    this.modelCooldownMs = options.modelCooldownMs ?? DEFAULT_MODEL_COOLDOWN_MS;
    this.maxAccountsPerRequest = options.maxAccountsPerRequest ?? DEFAULT_MAX_ACCOUNTS;
    this.isUsable = options.isUsable ?? null;
    this.strategy = options.strategy === "roundrobin" || options.strategy === "credit" || options.strategy === "expiry" ? options.strategy : "order";
    this.priority = options.priority ?? null;
    this.expiry = options.expiry ?? null;
    if (options.sticky) {
      for (const [key, value] of Object.entries(options.sticky)) this.sticky.set(key, value);
    }
  }
  setAccounts(accounts2) {
    this.accounts = [...accounts2];
  }
  stickyKey(region, conversationId) {
    return `${region}|${conversationId}`;
  }
  touchSticky(key, accountKey) {
    this.sticky.delete(key);
    this.sticky.set(key, accountKey);
    while (this.sticky.size > this.stickyLimit) {
      const oldest = this.sticky.keys().next().value;
      if (oldest === void 0) break;
      this.sticky.delete(oldest);
    }
  }
  isEligible(account, request, now) {
    if (account.region !== request.region) return false;
    if (account.enabled === false) return false;
    if (account.invalidAt && account.invalidAt > 0) return false;
    if (this.isUsable && !this.isUsable(account)) return false;
    const key = accountPoolKey(account);
    const accountUntil = this.accountCooldown.get(key);
    if (accountUntil && accountUntil > now) return false;
    if (request.model) {
      const modelUntil = this.modelCooldown.get(`${key}|${request.model}`);
      if (modelUntil && modelUntil > now) return false;
      const excluded = this.modelExcluded.get(key);
      if (excluded?.has(request.model)) return false;
    }
    return true;
  }
  candidates(request) {
    const now = this.now();
    const excluded = request.excluded ? new Set(request.excluded) : null;
    let eligible = [...this.accounts].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).filter((account) => this.isEligible(account, request, now));
    if (this.strategy === "roundrobin" && eligible.length > 0) {
      const cursor = this.roundRobinCursor.get(request.region) ?? 0;
      const start2 = cursor % eligible.length;
      eligible = [...eligible.slice(start2), ...eligible.slice(0, start2)];
      this.roundRobinCursor.set(request.region, (start2 + 1) % eligible.length);
    } else if (this.strategy === "credit" && this.priority) {
      const scored = eligible.map((account) => ({ account, score: this.priority(account) }));
      scored.sort((a, b) => {
        const av = typeof a.score === "number" && Number.isFinite(a.score) ? a.score : -Infinity;
        const bv = typeof b.score === "number" && Number.isFinite(b.score) ? b.score : -Infinity;
        if (av !== bv) return bv - av;
        return (a.account.order ?? 0) - (b.account.order ?? 0);
      });
      eligible = scored.map((item) => item.account);
    } else if (this.strategy === "expiry" && this.expiry) {
      const scored = eligible.map((account) => ({ account, at: this.expiry(account) }));
      scored.sort((a, b) => {
        const av = typeof a.at === "number" && Number.isFinite(a.at) && a.at > 0 ? a.at : Infinity;
        const bv = typeof b.at === "number" && Number.isFinite(b.at) && b.at > 0 ? b.at : Infinity;
        if (av !== bv) return av - bv;
        return (a.account.order ?? 0) - (b.account.order ?? 0);
      });
      eligible = scored.map((item) => item.account);
    }
    const result = [];
    const stickyKey = request.conversationId ? this.stickyKey(request.region, request.conversationId) : "";
    if (stickyKey) {
      const stuckKey = this.sticky.get(stickyKey);
      if (stuckKey) {
        const stuck = eligible.find((account) => accountPoolKey(account) === stuckKey && !excluded?.has(stuckKey));
        if (stuck) {
          result.push(stuck);
          this.touchSticky(stickyKey, stuckKey);
        }
      }
    }
    for (const account of eligible) {
      if (result.length >= this.maxAccountsPerRequest) break;
      const key = accountPoolKey(account);
      if (excluded?.has(key)) continue;
      if (result.some((item) => accountPoolKey(item) === key)) continue;
      const firstPick = result.length === 0;
      result.push(account);
      if (stickyKey && firstPick) this.touchSticky(stickyKey, key);
    }
    return result;
  }
  select(request) {
    return this.candidates(request)[0] ?? null;
  }
  nextAvailableAt(request) {
    const now = this.now();
    let earliest = null;
    for (const account of this.accounts) {
      if (account.region !== request.region) continue;
      if (account.enabled === false) continue;
      if (account.invalidAt && account.invalidAt > 0) continue;
      if (this.isUsable && !this.isUsable(account)) continue;
      const key = accountPoolKey(account);
      const accountUntil = this.accountCooldown.get(key) ?? 0;
      const modelUntil = request.model ? this.modelCooldown.get(`${key}|${request.model}`) ?? 0 : 0;
      const until = Math.max(accountUntil, modelUntil);
      if (until > now && (earliest === null || until < earliest)) earliest = until;
    }
    return earliest;
  }
  stickyAccountKey(region, conversationId) {
    return this.sticky.get(this.stickyKey(region, conversationId)) ?? null;
  }
  stickySnapshot() {
    return Object.fromEntries(this.sticky.entries());
  }
  markAccountCooldown(account, ms = this.networkCooldownMs) {
    const until = this.now() + Math.max(0, ms);
    this.accountCooldown.set(accountPoolKey(account), until);
    return until;
  }
  markModelCooldown(account, model, resetAtMs) {
    const now = this.now();
    const until = typeof resetAtMs === "number" && Number.isFinite(resetAtMs) && resetAtMs > now ? resetAtMs : now + Math.max(0, this.modelCooldownMs);
    this.modelCooldown.set(`${accountPoolKey(account)}|${model}`, until);
    return until;
  }
  excludeModel(account, model) {
    const key = accountPoolKey(account);
    let set2 = this.modelExcluded.get(key);
    if (!set2) {
      set2 = /* @__PURE__ */ new Set();
      this.modelExcluded.set(key, set2);
    }
    set2.add(model);
  }
  isModelExcluded(account, model) {
    return this.modelExcluded.get(accountPoolKey(account))?.has(model) ?? false;
  }
  noteSuccess(account) {
    this.accountCooldown.delete(accountPoolKey(account));
  }
  reset(account) {
    if (!account) {
      this.accountCooldown.clear();
      this.modelCooldown.clear();
      this.modelExcluded.clear();
      return;
    }
    const key = accountPoolKey(account);
    this.accountCooldown.delete(key);
    this.modelExcluded.delete(key);
    for (const mapKey of [...this.modelCooldown.keys()]) {
      if (mapKey.startsWith(`${key}|`)) this.modelCooldown.delete(mapKey);
    }
  }
};

// src/core/gateway.ts
var gateway_exports = {};
__export(gateway_exports, {
  bindHost: () => bindHost,
  isRunning: () => isRunning,
  lanAddresses: () => lanAddresses,
  port: () => port,
  start: () => start,
  stop: () => stop
});
import http2 from "node:http";
import os2 from "node:os";

// src/core/logs.ts
var logs_exports = {};
__export(logs_exports, {
  MAX_BYTES: () => MAX_BYTES,
  MAX_ENTRIES: () => MAX_ENTRIES,
  MAX_LINES: () => MAX_LINES,
  clear: () => clear,
  file: () => file,
  flush: () => flush,
  list: () => list,
  load: () => load,
  push: () => push,
  redact: () => redact,
  resetRing: () => resetRing
});
import fs3 from "node:fs";
import path4 from "node:path";
var MAX_ENTRIES = 200;
var MAX_LINES = 1e3;
var MAX_BYTES = 256 * 1024;
var FLUSH_DELAY_MS = 200;
var FLUSH_BATCH = 10;
var ring = [];
var pending = [];
var timer = null;
var writing = null;
function redact(text) {
  return String(text ?? "").replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]").replace(
    /((?:cookie|cookies|authorization|x-api-key|token|refresh[_-]?token|access[_-]?token)[\s"':=]{1,3})[^\s,;"']{8,}/gi,
    "$1[redacted]"
  ).replace(/((?:[A-Za-z0-9_.-]{2,32}=[^;\s]{6,})(?:;\s*[A-Za-z0-9_.-]{2,32}=[^;\s]{6,})+)/g, "[redacted-cookie]").replace(/([A-Za-z0-9_-]{10,})\s*=\s*([^\s;]{16,})/g, "$1=[redacted]");
}
function file() {
  return path4.join(dataDir(), "calls.jsonl");
}
function push(entry) {
  if (!entry) return;
  const item = { t: Date.now(), ...entry };
  if (item.model !== void 0) item.model = String(item.model).slice(0, 64);
  if (typeof item.error === "string") item.error = redact(item.error).slice(0, 240);
  ring.push(item);
  if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
  pending.push(item);
  if (pending.length >= FLUSH_BATCH) {
    void flush();
    return;
  }
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, FLUSH_DELAY_MS);
    if (typeof timer.unref === "function") timer.unref();
  }
}
function flush() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (writing) return writing;
  if (pending.length === 0) return Promise.resolve();
  const batch = pending;
  pending = [];
  writing = fs3.promises.appendFile(file(), batch.map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 384 }).catch(() => null).then(rotate).finally(() => {
    writing = null;
    if (pending.length > 0) return flush();
    return void 0;
  });
  return writing;
}
async function rotate() {
  try {
    const stat = await fs3.promises.stat(file());
    if (stat.size <= MAX_BYTES) return;
    const text = await fs3.promises.readFile(file(), "utf8");
    const lines = text.split("\n").filter(Boolean).slice(-MAX_LINES);
    const tmp = file() + ".tmp";
    await fs3.promises.writeFile(tmp, lines.join("\n") + "\n", { mode: 384 });
    await fs3.promises.rename(tmp, file());
  } catch {
  }
}
function readTail(filePath, bytes) {
  const fd = fs3.openSync(filePath, "r");
  try {
    const size2 = fs3.fstatSync(fd).size;
    const start2 = Math.max(0, size2 - bytes);
    const length = size2 - start2;
    const buf = Buffer.alloc(length);
    fs3.readSync(fd, buf, 0, length, start2);
    return buf.toString("utf8");
  } finally {
    fs3.closeSync(fd);
  }
}
function load() {
  ring.length = 0;
  try {
    const stat = fs3.statSync(file());
    try {
      fs3.chmodSync(file(), 384);
    } catch {
    }
    const text = stat.size > MAX_BYTES * 2 ? readTail(file(), MAX_BYTES * 2) : fs3.readFileSync(file(), "utf8");
    let lines = text.split("\n").filter(Boolean);
    if (stat.size > MAX_BYTES * 2 && lines.length > 0) lines = lines.slice(1);
    for (const line of lines.slice(-MAX_ENTRIES)) {
      try {
        const item = JSON.parse(line);
        if (item && typeof item === "object") ring.push(item);
      } catch {
      }
    }
    if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
    if (lines.length > MAX_LINES) {
      fs3.writeFileSync(file(), lines.slice(-MAX_LINES).join("\n") + "\n", { mode: 384 });
    }
  } catch {
  }
  return ring.length;
}
function list() {
  return ring.slice();
}
async function clear() {
  ring.length = 0;
  pending = [];
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (writing) {
    try {
      await writing;
    } catch {
    }
  }
  pending = [];
  ring.length = 0;
  try {
    fs3.writeFileSync(file(), "", { mode: 384 });
  } catch {
  }
}
function resetRing() {
  ring.length = 0;
  pending = [];
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

// src/core/token-deps.ts
var token_deps_exports = {};
__export(token_deps_exports, {
  makeTokenDeps: () => makeTokenDeps
});
function makeTokenDeps(options = {}) {
  return {
    ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
    ...options.now ? { now: options.now } : {},
    loadAccount: async (account) => {
      const list3 = await listAccounts();
      const key = tokenAccountKey(account);
      return list3.find((item) => tokenAccountKey(item) === key) ?? null;
    },
    saveAccount: async (next) => {
      await updateAccountTokens(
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
    ...options.log ? { log: options.log } : {}
  };
}

// src/core/catalog.ts
var catalog_exports = {};
__export(catalog_exports, {
  CATALOG_AS_OF: () => CATALOG_AS_OF,
  CATALOG_MODELS: () => CATALOG_MODELS,
  CATALOG_TTL_MS: () => CATALOG_TTL_MS,
  cachedLiveModels: () => cachedLiveModels,
  catalogModelObjects: () => catalogModelObjects,
  catalogModels: () => catalogModels,
  clearModelOffline: () => clearModelOffline,
  creditsOf: () => creditsOf,
  defaultEffortOf: () => defaultEffortOf,
  effortsOf: () => effortsOf,
  fetchLiveModels: () => fetchLiveModels,
  freeCredits: () => freeCredits,
  isModelOffline: () => isModelOffline,
  isNativeMessagesModel: () => isNativeMessagesModel,
  loadCatalog: () => loadCatalog,
  lookupModel: () => lookupModel,
  markModelOffline: () => markModelOffline,
  priceOf: () => priceOf,
  resetCatalogCache: () => resetCatalogCache,
  resolveModel: () => resolveModel,
  snapshotModels: () => snapshotModels
});
import { createHash as createHash4 } from "node:crypto";

// src/core/http.ts
var http_exports = {};
__export(http_exports, {
  keepAliveFetch: () => keepAliveFetch
});
import http from "node:http";
import https from "node:https";
var httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 6e4, maxSockets: 64 });
var httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 6e4, maxSockets: 64 });
function send(target, options, onResponse) {
  if (target.protocol === "http:") return http.request(target, { ...options, agent: httpAgent }, onResponse);
  return https.request(target, { ...options, agent: httpsAgent }, onResponse);
}
function toHeaders(raw) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === void 0) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, String(value));
  }
  return headers;
}
function keepAliveFetch(url, init = {}) {
  const target = new URL(url);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = { ...init.headers ?? {} };
  const body = init.body;
  if (body !== void 0 && !Object.keys(headers).some((key) => key.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(Buffer.byteLength(body));
  }
  const reasonOf = (fallback) => init.signal?.aborted && init.signal.reason !== void 0 ? init.signal.reason : fallback;
  const idleMs = Number(init.idleTimeoutMs) > 0 ? Number(init.idleTimeoutMs) : 0;
  return new Promise((resolve, reject) => {
    const req = send(target, { method, headers, signal: init.signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status === 204 || status === 205 || status === 304) {
        res.resume();
        resolve(new Response(null, { status, headers: toHeaders(res.headers) }));
        return;
      }
      let idleTimer = null;
      let idleFail = null;
      const stopIdle = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const touchIdle = () => {
        if (!idleMs) return;
        stopIdle();
        idleTimer = setTimeout(() => {
          const error = new Error(`\u4E0A\u6E38\u8FDE\u7EED ${Math.round(idleMs / 1e3)} \u79D2\u6CA1\u6709\u6570\u636E`);
          if (idleFail) idleFail(error);
          res.destroy();
        }, idleMs);
      };
      const stream = new ReadableStream({
        start(controller) {
          const fail = (error) => {
            stopIdle();
            try {
              controller.error(reasonOf(error));
            } catch {
            }
          };
          idleFail = fail;
          touchIdle();
          res.on("data", (chunk) => {
            touchIdle();
            controller.enqueue(new Uint8Array(chunk));
          });
          res.on("end", () => {
            stopIdle();
            try {
              controller.close();
            } catch {
            }
          });
          res.on("error", fail);
          res.on("aborted", () => fail(new Error("\u4E0A\u6E38\u8FDE\u63A5\u5DF2\u65AD\u5F00")));
        },
        cancel() {
          stopIdle();
          res.destroy();
        }
      });
      resolve(new Response(stream, { status, headers: toHeaders(res.headers) }));
    });
    req.on("error", (error) => reject(reasonOf(error)));
    if (body !== void 0) req.write(body);
    req.end();
  });
}

// src/core/catalog.ts
var CATALOG_AS_OF = "2026-12-26";
var CATALOG_TTL_MS = 10 * 6e4;
var CATALOG_FAILURE_TTL_MS = 6e4;
var CONFIG_TIMEOUT_MS = 15e3;
var ENTERPRISE_TIMEOUT_MS = 5e3;
var EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
var OFF_TAKEN = /* @__PURE__ */ new Set(["deepseek-v4.1-flash", "deepseek-v4.1-flash-sg"]);
var CN_MODEL_TUPLES = [
  ["auto", "Auto", 168e3],
  ["hy4-preview-f", "Hy4 preview", 1e6, ["high"]],
  ["hy3", "Hy3", 192e3, ["low", "high"]],
  ["hy3-x", "Hy3-X", 192e3, ["low", "high"]],
  ["deepseek-v4.1-flash", "Deepseek-V4.1-Flash", 1e6, ["none", "low", "high", "max"], 128e3],
  ["glm-5.3", "GLM-5.3", 1e6, ["low", "high", "max"]],
  ["glm-5.3-flash", "GLM-5.3-Flash", 1e6, ["low", "high", "max"], 131072],
  ["glm-5.2", "GLM-5.2", 1e6, ["high", "xhigh"]],
  ["glm-5.1", "GLM-5.1", 2e5],
  ["glm-5v-turbo", "GLM-5v-Turbo", 2e5],
  ["minimax-m3", "MiniMax-M3", 512e3],
  ["kimi-k3.1-pro", "Kimi-K3.1-Pro", 1e6, ["low", "high", "max"], 32e3],
  ["kimi-k3.1-pro-highspeed", "Kimi-K3.1-Pro-Highspeed", 1e6, ["low", "high", "max"], 32e3],
  ["kimi-k3-1", "Kimi-K3", 1e6, ["low", "high", "xhigh"]],
  ["kimi-k2.7", "Kimi-K2.7-Code", 256e3],
  ["kimi-k2.6", "Kimi-K2.6", 256e3],
  ["deepseek-v4-pro", "Deepseek-V4-Pro", 1e6, ["none", "high", "xhigh"], 128e3],
  ["claude-opus-5.5", "Claude Opus 5.5", 2e5, ["low", "high", "xhigh", "max"]],
  ["claude-sonnet-5.5", "Claude Sonnet 5.5", 2e5, ["low", "high", "xhigh", "max"]],
  ["claude-opus-5", "Claude Opus 5", 2e5, ["low", "high", "xhigh", "max"]],
  ["claude-opus-4.8-1m", "Claude Opus 4.8 1M", 1e6, ["low", "high", "xhigh", "max"]]
];
var AI_MODEL_TUPLES = [
  ["default-model", "Default", 176e3, void 0, 24e3],
  ["fast-model", "Fast", 2e5, void 0, 32e3],
  ["balanced-model", "Balanced", 256e3],
  ["primary-model", "Primary", 272e3, void 0, 72e3],
  ["deep-model", "Deep", 176e3],
  ["gpt-5.5", "GPT-5.5", 1e6],
  ["gpt-5.4", "GPT-5.4", 272e3],
  ["gpt-5.3-codex", "GPT-5.3-Codex", 272e3],
  ["gemini-3.1-pro", "Gemini-3.1-Pro", 4e5],
  ["gemini-3.5-flash", "Gemini-3.5-Flash", 1e6, void 0, 65536],
  ["glm-5.3", "GLM-5.3", 1e6, ["low", "high", "max"]],
  ["glm-5.2", "GLM-5.2", 1e6, ["high", "xhigh"], 48e3],
  ["hy3", "Hy3", 192e3, ["low", "high"], 64e3],
  ["kimi-k3", "Kimi-K3", 1e6, void 0, 32e3],
  ["kimi-k2.6", "Kimi-K2.6", 256e3],
  ["minimax-m3", "MiniMax-M3", 512e3]
];
function isRecord2(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function str2(value) {
  return typeof value === "string" ? value.trim() : "";
}
function buildModels(region, tuples) {
  return tuples.map(([id, name, context, efforts, output]) => ({
    id,
    name,
    context,
    ...output ? { output } : {},
    ...efforts ? { efforts: [...efforts] } : {},
    toolCall: true,
    vision: region === "cn" ? /^claude-/i.test(id) || id === "glm-5v-turbo" : /^(gpt-|gemini-)/i.test(id),
    reasoning: Array.isArray(efforts) && efforts.length > 0,
    region,
    ...region === "cn" && /^claude-/i.test(id) ? { messages: true } : {}
  }));
}
var CATALOG_MODELS = [
  ...buildModels("cn", CN_MODEL_TUPLES),
  ...buildModels("global", AI_MODEL_TUPLES)
];
function snapshotModels(region) {
  return CATALOG_MODELS.filter((model) => model.region === region).map((model) => ({
    ...model,
    ...model.efforts ? { efforts: [...model.efforts] } : {}
  }));
}
function isNativeMessagesModel(region, model) {
  return region === "cn" && /^claude-/i.test(String(model ?? ""));
}
function textOnly(region, model) {
  return region === "global" && (model === "glm-5.3" || model === "glm-5.2");
}
function creditsOf(value) {
  if (value === null || value === void 0 || value === "") return void 0;
  const text = String(value).trim().toLowerCase().replace(/\s+credits?$/, "").replace(/^x/, "");
  const number = Number(text);
  return text !== "" && Number.isFinite(number) && number >= 0 ? number : void 0;
}
function freeCredits(value) {
  return creditsOf(value) === 0;
}
function discountOf(promotion, base) {
  const discount = isRecord2(promotion.discount) ? promotion.discount : null;
  const said = creditsOf(String(discount?.discountedCredits ?? "").trim().replace(/x$/i, ""));
  if (said !== void 0) return said;
  const factor = Number(discount?.factor);
  return Number.isFinite(factor) && factor >= 0 && base !== void 0 ? base * factor : void 0;
}
function promotionRunning(promotion, now) {
  if (promotion.enabled === false) return false;
  const schedule = isRecord2(promotion.schedule) ? promotion.schedule : null;
  const from = Date.parse(String(schedule?.validFrom ?? ""));
  const until = Date.parse(String(schedule?.validUntil ?? ""));
  return !(from > now) && !(until <= now);
}
function priceOf(model, promotions, now = Date.now()) {
  const base = creditsOf(model.credits);
  const mine = (Array.isArray(promotions) ? promotions : []).filter(isRecord2).filter(
    (promotion) => promotion.kind === "discount" && Array.isArray(promotion.modelIds) && promotion.modelIds.includes(model.id) && promotionRunning(promotion, now)
  );
  if (mine.some((promotion) => isRecord2(promotion.schedule) && Array.isArray(promotion.schedule.daily) && promotion.schedule.daily.length)) {
    const night = mine.filter(
      (promotion) => isRecord2(promotion.discount) && isRecord2(promotion.schedule) && Array.isArray(promotion.schedule.daily) && promotion.schedule.daily.length
    );
    if (base === void 0 || base === 0 && night.some((promotion) => discountOf(promotion, base) === 0)) {
      return { free: false };
    }
    return { free: false, rate: base };
  }
  const off = mine.filter((promotion) => isRecord2(promotion.discount)).map((promotion) => discountOf(promotion, base)).filter((rate) => rate !== void 0);
  if (off.length) {
    const rate = Math.min(...off);
    return { free: rate === 0, rate, ...base !== void 0 && base > rate ? { rateWas: base } : {} };
  }
  if (base === void 0) return {};
  return { free: base === 0, rate: base };
}
function effortsOf(detail, region, id) {
  const reasoning = isRecord2(detail.reasoning) ? detail.reasoning : null;
  const said = reasoning?.supportedEfforts;
  if (Array.isArray(said) && said.length) {
    const list3 = said.filter((value) => typeof value === "string");
    if (isNativeMessagesModel(region, id) && !list3.includes("max")) return [...list3, "max"];
    return list3;
  }
  if (detail.supportsReasoning !== true) return [];
  const own = typeof reasoning?.effort === "string" ? reasoning.effort : "";
  const set2 = /* @__PURE__ */ new Set(["low", "high", "max", ...EFFORT_ORDER.includes(own) ? [own] : []]);
  return EFFORT_ORDER.filter((effort) => set2.has(effort));
}
function defaultEffortOf(detail, efforts) {
  const reasoning = isRecord2(detail.reasoning) ? detail.reasoning : null;
  const own = reasoning?.defaultEffort ?? reasoning?.effort;
  return typeof own === "string" && efforts.includes(own) ? own : void 0;
}
function signInOf(account) {
  return {
    access: account.access ?? "",
    refresh: account.refresh ?? "",
    expires: account.expiresAt ?? 0,
    ...account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {},
    domain: account.domain ?? "",
    tokenType: account.tokenType ?? "",
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {},
    uid: account.uid,
    source: account.kind === "api_key" ? "key" : "oauth",
    ...account.key ? { key: account.key } : {}
  };
}
async function getJson(url, headers, timeoutMs, fetchImpl) {
  const res = await fetchImpl(url, { method: "GET", headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text().catch(() => "");
  let env = null;
  try {
    const parsed = JSON.parse(text);
    if (isRecord2(parsed)) env = parsed;
  } catch {
    env = null;
  }
  return { res, env };
}
function configHeaders(region, account) {
  const regionCfg = getRegion(region);
  return {
    ...signedHeaders(regionCfg, signInOf(account)),
    Accept: "application/json",
    "User-Agent": cliAgent(regionCfg),
    "X-Requested-With": "XMLHttpRequest"
  };
}
function modelFromDetail(region, id, detail, promotions, now) {
  const model = {
    id,
    name: str2(detail?.name) || id,
    context: Number(detail?.maxInputTokens) > 0 ? Number(detail?.maxInputTokens) : 0,
    ...Number(detail?.maxOutputTokens) > 0 ? { output: Number(detail?.maxOutputTokens) } : {},
    toolCall: true,
    vision: detail ? detail.supportsImages === true && !textOnly(region, id) : false,
    reasoning: false,
    region,
    ...isNativeMessagesModel(region, id) ? { messages: true } : {},
    ...id.startsWith("custom:") ? { custom: true } : {}
  };
  if (detail) {
    const price = priceOf({ id, credits: detail.credits }, promotions, now);
    if (price.free !== void 0) model.free = price.free;
    if (price.rate !== void 0) model.rate = price.rate;
    if (price.rateWas !== void 0) model.rateWas = price.rateWas;
    const efforts = effortsOf(detail, region, id);
    if (efforts.length) {
      const reasoning = isRecord2(detail.reasoning) ? detail.reasoning : null;
      const canOff = reasoning?.canDisableThinking;
      const off = !detail.onlyReasoning && (canOff === void 0 || canOff === null || canOff === true) || OFF_TAKEN.has(id);
      model.efforts = [...off ? ["none"] : [], ...efforts];
      model.reasoning = true;
      const defaultEffort = defaultEffortOf(detail, efforts);
      if (defaultEffort) model.defaultEffort = defaultEffort;
    }
  }
  return model;
}
function parseLiveModels(region, cfg, now) {
  const modelsList = Array.isArray(cfg.models) ? cfg.models.filter(isRecord2) : [];
  const promotions = Array.isArray(cfg.modelPromotions) ? cfg.modelPromotions : [];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (id, detail) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(modelFromDetail(region, id, detail, promotions, now));
  };
  let cli = false;
  for (const agent of Array.isArray(cfg.agents) ? cfg.agents : []) {
    if (!isRecord2(agent) || agent.name !== "cli") continue;
    cli = true;
    for (const id of Array.isArray(agent.models) ? agent.models : []) {
      if (typeof id !== "string") continue;
      add(id, modelsList.find((item) => item.id === id));
    }
  }
  if (cli) {
    for (const detail of modelsList) {
      if (typeof detail.id === "string" && detail.id.startsWith("custom:")) add(detail.id, detail);
    }
  }
  if (!cli && out.length) {
    for (const model of snapshotModels(region)) {
      if (!seen.has(model.id)) {
        seen.add(model.id);
        out.unshift(model);
      }
    }
  }
  const alike = /* @__PURE__ */ new Map();
  for (const model of out) alike.set(model.name, [...alike.get(model.name) ?? [], model]);
  for (const [name, list3] of alike) {
    if (list3.length < 2) continue;
    const base = list3.find((candidate) => list3.every((other) => other === candidate || other.id.startsWith(`${candidate.id}-`))) ?? list3[0];
    for (const model of list3) {
      if (model === base) continue;
      const rest = model.id.startsWith(`${base.id}-`) ? model.id.slice(base.id.length + 1) : "";
      model.name = `${name} (${rest ? rest.toUpperCase() : model.id})`;
    }
  }
  return out;
}
async function fetchLiveModels(region, account, options = {}) {
  const regionCfg = getRegion(region);
  const fetchImpl = options.fetchImpl ?? keepAliveFetch;
  const now = options.now ?? Date.now();
  const headers = configHeaders(region, account);
  const endpoint = endpointOf(regionCfg, signInOf(account));
  const { res, env } = await getJson(`${endpoint}/v3/config`, headers, CONFIG_TIMEOUT_MS, fetchImpl);
  if (!res.ok) throw new Error(`${regionCfg.name} \u7684\u6A21\u578B\u76EE\u5F55\u8BFB\u53D6\u5931\u8D25\uFF1AHTTP ${res.status}`);
  if (env && Number(env.code)) throw new Error(`${regionCfg.name} \u7684\u6A21\u578B\u76EE\u5F55\u8BFB\u53D6\u5931\u8D25\uFF1A${str2(env.msg) || String(env.code)}`);
  const cfg = env && isRecord2(env.data) ? env.data : {};
  const out = parseLiveModels(region, cfg, now);
  const seen = new Set(out.map((model) => model.id));
  const promotions = Array.isArray(cfg.modelPromotions) ? cfg.modelPromotions : [];
  const enterpriseId = str2(account.enterpriseId);
  if (enterpriseId) {
    try {
      const url = `${endpoint}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`;
      const got = await getJson(url, headers, ENTERPRISE_TIMEOUT_MS, fetchImpl);
      if (got.res.ok && got.env && !Number(got.env.code) && Array.isArray(got.env.data)) {
        for (const item of got.env.data) {
          if (!isRecord2(item)) continue;
          const id = typeof item.id === "string" ? item.id : "";
          if (!id.startsWith("custom:") || seen.has(id)) continue;
          seen.add(id);
          out.push(modelFromDetail(region, id, item, promotions, now));
        }
      }
    } catch {
    }
  }
  return out;
}
var cache = /* @__PURE__ */ new Map();
var OFFLINE_FOR = 7 * 24 * 36e5;
var offlineModels = /* @__PURE__ */ new Map();
function markModelOffline(region, model, now = Date.now()) {
  const id = String(model ?? "").trim();
  if (!id) return;
  offlineModels.set(`${region}|${id}`, now);
}
function clearModelOffline(region, model) {
  const id = String(model ?? "").trim();
  if (!id) return;
  offlineModels.delete(`${region}|${id}`);
  if (id.endsWith("-sg")) offlineModels.delete(`${region}|${id.slice(0, -3)}`);
}
function isModelOffline(region, model, now = Date.now()) {
  const key = `${region}|${model}`;
  const at = offlineModels.get(key);
  if (at === void 0) return false;
  if (now - at >= OFFLINE_FOR) {
    offlineModels.delete(key);
    return false;
  }
  return true;
}
function cachedLiveModels(region, account, now = Date.now()) {
  const entry = cache.get(accountCacheKey(region, account));
  if (!entry || entry.source !== "live") return null;
  return entry.models.filter((model) => !isModelOffline(region, model.id, now));
}
function resetCatalogCache() {
  cache.clear();
  offlineModels.clear();
}
function accountCacheKey(region, account) {
  if (account.kind === "api_key") {
    if (!remoteConfigForKey(account.key ?? "")) return `${region}|key-snapshot`;
    const digest = createHash4("sha256").update(account.key ?? "").digest("hex").slice(0, 8);
    return `${region}|key|${digest}`;
  }
  return `${region}|${account.enterpriseId || ""}`;
}
async function refreshGroup(region, account, key, options) {
  const now = options.now ?? Date.now();
  const prev = cache.get(key);
  try {
    if (account.kind === "api_key" && !remoteConfigForKey(account.key ?? "")) {
      const entry2 = { key, models: snapshotModels(region), fetchedAt: now, source: "snapshot" };
      cache.set(key, entry2);
      return entry2;
    }
    const models = await fetchLiveModels(region, account, options);
    const entry = { key, models, fetchedAt: now, source: "live" };
    cache.set(key, entry);
    return entry;
  } catch {
    if (prev && prev.source === "live") {
      const stale2 = { ...prev, retryAt: now + CATALOG_FAILURE_TTL_MS };
      cache.set(key, stale2);
      return stale2;
    }
    const entry = {
      key,
      models: snapshotModels(region),
      fetchedAt: now,
      source: "snapshot",
      retryAt: now + CATALOG_FAILURE_TTL_MS
    };
    cache.set(key, entry);
    return entry;
  }
}
async function loadGroup(region, account, options) {
  const key = accountCacheKey(region, account);
  const now = options.now ?? Date.now();
  const existing = cache.get(key);
  const force = options.refresh === true;
  if (!force && existing) {
    if (existing.retryAt && now < existing.retryAt) return existing;
    const ttl = existing.source === "live" ? CATALOG_TTL_MS : CATALOG_FAILURE_TTL_MS;
    if (now - existing.fetchedAt < ttl) return existing;
    if (existing.source === "live" && options.background !== false) {
      void refreshGroup(region, account, key, options).catch(() => {
      });
      return existing;
    }
  }
  return await refreshGroup(region, account, key, options);
}
async function loadCatalog(options = {}) {
  const now = options.now ?? Date.now();
  const regions = options.regions ?? REGION_IDS;
  const accounts2 = (options.accounts ?? []).filter(
    (account) => account.enabled !== false && !(account.invalidAt && account.invalidAt > 0)
  );
  const models = [];
  const sources = {};
  const seen = /* @__PURE__ */ new Set();
  for (const region of regions) {
    const regionAccounts = accounts2.filter((account) => account.region === region);
    if (regionAccounts.length === 0) continue;
    let source = "snapshot";
    const groups = /* @__PURE__ */ new Map();
    for (const account of regionAccounts) {
      const key = accountCacheKey(region, account);
      if (!groups.has(key)) groups.set(key, account);
    }
    const entries = await Promise.all([...groups.values()].map((account) => loadGroup(region, account, options)));
    for (const entry of entries) {
      if (entry.source === "live") source = "live";
      for (const model of entry.models) {
        if (isModelOffline(region, model.id, now)) continue;
        const key = `${region}|${model.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        models.push(model);
      }
    }
    sources[region] = source;
  }
  return { models, sources };
}
function lookupModel(region, model) {
  const id = String(model ?? "");
  for (const entry of cache.values()) {
    if (!entry.key.startsWith(`${region}|`)) continue;
    const found = entry.models.find((item) => item.id === id);
    if (found) return found;
  }
  return CATALOG_MODELS.find((item) => item.region === region && item.id === id);
}
function resolveModel(requested) {
  const text = String(requested ?? "").trim();
  if (text.startsWith("global:")) {
    const upstreamModel = text.slice("global:".length);
    return {
      requested: text,
      region: "global",
      upstreamModel,
      info: lookupModel("global", upstreamModel)
    };
  }
  return {
    requested: text,
    region: "cn",
    upstreamModel: text,
    info: lookupModel("cn", text)
  };
}
function catalogModelObjects(models, freeOnly = false) {
  const filtered = freeOnly ? models.filter((model) => model.free === true) : models;
  const counts = /* @__PURE__ */ new Map();
  for (const model of filtered) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return filtered.map((model) => {
    const exposedId = model.region === "global" ? `global:${model.id}` : model.id;
    const duplicate = (counts.get(model.id) ?? 0) > 1;
    const name = duplicate ? `${model.name}\uFF08${model.region === "cn" ? "\u56FD\u5185" : "\u56FD\u9645"}\uFF09` : model.name;
    return {
      id: exposedId,
      object: "model",
      created: 0,
      owned_by: "WorkBuddy",
      name,
      context_length: model.context,
      context_window: model.context,
      max_context_tokens: model.context,
      ...model.output ? { max_output_tokens: model.output } : {},
      tool_call: model.toolCall,
      supports_tools: model.toolCall,
      supports_vision: model.vision,
      supports_reasoning: model.reasoning,
      ...model.efforts ? { reasoning_levels: model.efforts } : {},
      ...model.defaultEffort ? { default_effort: model.defaultEffort } : {},
      free: model.free === true,
      ...model.rate !== void 0 ? { rate: model.rate } : {},
      ...model.rateWas !== void 0 ? { rate_was: model.rateWas } : {},
      region: model.region,
      capabilities: { tools: model.toolCall, vision: model.vision, reasoning: model.reasoning },
      ...model.messages ? { messages: true } : {},
      ...model.custom ? { custom: true } : {}
    };
  });
}
async function catalogModels(options = {}) {
  const loaded = await loadCatalog(options);
  return catalogModelObjects(loaded.models, options.freeOnly === true);
}

// src/core/quota.ts
var quota_exports = {};
__export(quota_exports, {
  DAILY_CODE: () => DAILY_CODE,
  FREE_CODES: () => FREE_CODES,
  LISTS_KEPT: () => LISTS_KEPT,
  MeterError: () => MeterError,
  PAID_CODES: () => PAID_CODES,
  beijing: () => beijing,
  beijingDay: () => beijingDay,
  cachedCreditExpiry: () => cachedCreditExpiry,
  cachedCreditRemaining: () => cachedCreditRemaining,
  cancelBackgroundRefresh: () => cancelBackgroundRefresh,
  capacity: () => capacity,
  changeOf: () => changeOf,
  compact: () => compact,
  creditWindow: () => creditWindow,
  cycleOf: () => cycleOf,
  endOf: () => endOf,
  enterpriseUsageOf: () => enterpriseUsageOf,
  fetchQuota: () => fetchQuota,
  forgetQuotaAccount: () => forgetQuotaAccount,
  invalidateQuotaCache: () => invalidateQuotaCache,
  kindsOf: () => kindsOf,
  lapsing: () => lapsing,
  listedExtra: () => listedExtra,
  meterRequest: () => meterRequest,
  outlastsOf: () => outlastsOf,
  packagesOf: () => packagesOf,
  planCodes: () => planCodes,
  refreshQuotaIfStale: () => refreshQuotaIfStale,
  resetQuotaCache: () => resetQuotaCache,
  runsOutOf: () => runsOutOf,
  summarizePackages: () => summarizePackages,
  totalOf: () => totalOf,
  usageOf: () => usageOf
});

// src/core/free-window.ts
var free_window_exports = {};
__export(free_window_exports, {
  FREE_WINDOW_AI_DEEPSEEK: () => FREE_WINDOW_AI_DEEPSEEK,
  FREE_WINDOW_AI_KIMI: () => FREE_WINDOW_AI_KIMI,
  FREE_WINDOW_CN_DEEPSEEK: () => FREE_WINDOW_CN_DEEPSEEK,
  FREE_WINDOW_SPAN: () => FREE_WINDOW_SPAN,
  freeWindowOf: () => freeWindowOf,
  freeWindowsFor: () => freeWindowsFor,
  isRefusedFor: () => isRefusedFor,
  readCallRowsSync: () => readCallRowsSync,
  refusedUntil: () => refusedUntil,
  resetFreeWindowCache: () => resetFreeWindowCache,
  routedWindowOf: () => routedWindowOf,
  tokensShort: () => tokensShort
});
import { readFileSync as readFileSync2, statSync } from "node:fs";
function aiWindowApplies(models, spec) {
  if (!Array.isArray(models) || models.length === 0) return true;
  const found = models.find((item) => item && typeof item.id === "string" && windowModel(item.id, spec));
  return !!found && found.free !== false;
}
var FREE_WINDOW_SPAN = 24 * 36e5;
var FREE_WINDOW_AI_DEEPSEEK = {
  region: "global",
  model: "deepseek-v4.1-flash",
  aliases: ["deepseek-v4.1-flash-sg"],
  cap: 5e7,
  span: FREE_WINDOW_SPAN,
  name: "deepseek-v4.1-flash tokens (est.)",
  refusedName: "deepseek-v4.1-flash tokens",
  short: "~50M"
};
var FREE_WINDOW_AI_KIMI = {
  region: "global",
  model: "kimi-k3.2-flash",
  aliases: [],
  cap: 25e6,
  span: 5 * 36e5,
  name: "kimi-k3.2-flash tokens (est.)",
  refusedName: "kimi-k3.2-flash tokens",
  short: "~25M"
};
var FREE_WINDOW_CN_DEEPSEEK = {
  region: "cn",
  model: "deepseek-v4.1-flash",
  aliases: ["deepseek-v4.1-flash-sg"],
  cap: 2e8,
  span: FREE_WINDOW_SPAN,
  name: "deepseek-v4.1-flash tokens (est.)",
  refusedName: "deepseek-v4.1-flash tokens",
  short: "~200M",
  refusedOnly: true
};
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
function rowTime(row) {
  const value = row?.t;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}
function rowRegion(row) {
  if (row.region === "cn" || row.region === "global") return row.region;
  const text = String(row.model ?? "");
  return text.startsWith("global:") ? "global" : "";
}
function bareModel(model) {
  const text = String(model ?? "").trim();
  return text.startsWith("global:") ? text.slice("global:".length) : text;
}
function windowModel(model, spec) {
  const text = bareModel(model);
  return text === spec.model || spec.aliases.includes(text);
}
function counted(row) {
  return count(row.inputTokens) + count(row.cacheRead) + count(row.outputTokens);
}
function resetOf(row) {
  if (typeof row.resetAt === "number" && Number.isFinite(row.resetAt)) return row.resetAt;
  return windowReset(String(row.error ?? ""));
}
function tokensShort(value) {
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${Math.round(value / 1e3)}k`;
  return String(Math.round(value));
}
function windowCard(spec, amount, resetsAt, refused, routed) {
  return {
    name: refused ? spec.refusedName : spec.name,
    used: refused ? 100 : Math.min(100, 100 * amount / spec.cap),
    ...refused ? { display: "" } : { amount, limit: spec.cap, unit: "", display: `${tokensShort(amount)} / ${spec.short}` },
    resetsAt: new Date(resetsAt).toISOString(),
    span: spec.span / 1e3,
    models: [spec.model, ...spec.aliases],
    ...refused ? { refused: true } : routed ? {} : { aside: true }
  };
}
function freeWindowOf(rows, accountKey, now, spec, options = {}) {
  const mine = (Array.isArray(rows) ? rows : []).filter(
    (row) => row && rowRegion(row) === spec.region && row.accountKey === accountKey && typeof row.model === "string" && windowModel(row.model, spec) && rowTime(row) > 0
  );
  if (!mine.length) return null;
  const span = spec.span;
  const edges = [];
  for (const row of mine) {
    if (Number(row.status) !== 429) continue;
    const reset3 = resetOf(row);
    if (Number.isFinite(reset3)) edges.push(reset3);
  }
  edges.sort((a, b) => a - b);
  const answered = mine.filter((row) => Number(row.status) === 200 && rowTime(row) > 0).map((row) => ({ row, t: rowTime(row) })).sort((a, b) => a.t - b.t);
  if (!answered.length) return null;
  const head = (from) => {
    let start2 = null;
    let used = 0;
    let edge = 0;
    for (let index = from; index < answered.length; index += 1) {
      const { row, t } = answered[index];
      while (edge < edges.length && edges[edge] <= t) {
        start2 = null;
        used = 0;
        edge += 1;
      }
      if (start2 === null) start2 = t;
      else if (t - start2 >= span) {
        start2 = t;
        used = 0;
      }
      used += counted(row);
    }
    return start2 === null ? null : { start: start2, used };
  };
  let current = null;
  for (let index = 0; index < answered.length; index += 1) {
    if (index && answered[index].t - answered[index - 1].t < span) continue;
    const found = head(index);
    if (found === null) continue;
    if (found.start + span <= now) continue;
    current = found;
    break;
  }
  if (!current) return null;
  const end = current.start + span;
  if (now >= end) return null;
  let live = null;
  for (const row of mine) {
    if (Number(row.status) !== 429) continue;
    const reset3 = resetOf(row);
    if (!Number.isFinite(reset3) || reset3 <= now || reset3 <= current.start) continue;
    if (live === null || reset3 > live) live = reset3;
  }
  if (live !== null) return windowCard(spec, 0, live, true, false);
  if (spec.refusedOnly && !options.estimate) return null;
  const routed = options.estimate === true;
  return windowCard(spec, current.used, end, false, routed);
}
function idleWindowOf(rows, accountKey, now, spec) {
  const asked = (Array.isArray(rows) ? rows : []).some(
    (row) => row && rowRegion(row) === spec.region && row.accountKey === accountKey && typeof row.model === "string" && windowModel(row.model, spec) && now - rowTime(row) < FREE_WINDOW_SPAN
  );
  if (!asked) return null;
  const card = windowCard(spec, 0, now, false, false);
  delete card.resetsAt;
  return card;
}
function routedWindowOf(rows, accountKey, now, spec) {
  const open = freeWindowOf(rows, accountKey, now, spec, { estimate: true });
  if (open) return open;
  let live = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || rowRegion(row) !== spec.region || row.accountKey !== accountKey) continue;
    if (typeof row.model !== "string" || !windowModel(row.model, spec)) continue;
    if (Number(row.status) !== 429) continue;
    const reset3 = resetOf(row);
    if (Number.isFinite(reset3) && reset3 > now && (live === null || reset3 > live)) live = reset3;
  }
  if (live !== null) return windowCard(spec, 0, live, true, false);
  return {
    name: spec.name,
    used: 0,
    amount: 0,
    limit: spec.cap,
    unit: "",
    display: `0 / ${spec.short}`,
    span: spec.span / 1e3,
    models: [spec.model, ...spec.aliases]
  };
}
function freeWindowsFor(args) {
  const now = args.now ?? Date.now();
  const rows = args.rows ?? readCallRowsSync();
  const out = [];
  if (args.region === "global") {
    for (const spec of [FREE_WINDOW_AI_DEEPSEEK, FREE_WINDOW_AI_KIMI]) {
      if (!aiWindowApplies(args.models, spec)) continue;
      const found = freeWindowOf(rows, args.accountKey, now, spec, { estimate: args.aiFlashEstimate === true }) ?? idleWindowOf(rows, args.accountKey, now, spec);
      if (found) out.push(found);
    }
    return out;
  }
  if (args.region === "cn") {
    const spec = FREE_WINDOW_CN_DEEPSEEK;
    const found = args.cnFlashEstimate ? routedWindowOf(rows, args.accountKey, now, spec) : freeWindowOf(rows, args.accountKey, now, spec);
    if (found) out.push(found);
  }
  return out;
}
function refusedUntil(rows, accountKey, region, model, now, cnFlashEstimate = false, aiFlashEstimate = false) {
  if (!model) return null;
  if (region === "global") {
    for (const spec of [FREE_WINDOW_AI_DEEPSEEK, FREE_WINDOW_AI_KIMI]) {
      if (!windowModel(model, spec)) continue;
      const card = freeWindowOf(rows, accountKey, now, spec, { estimate: aiFlashEstimate });
      if (!card) continue;
      const stopped = card.refused === true || aiFlashEstimate && typeof card.used === "number" && card.used >= 100 && card.aside !== true;
      if (stopped && card.resetsAt) {
        const at = Date.parse(card.resetsAt);
        if (Number.isFinite(at)) return at;
      }
    }
    return null;
  }
  if (region === "cn") {
    const spec = FREE_WINDOW_CN_DEEPSEEK;
    if (!windowModel(model, spec)) return null;
    const card = cnFlashEstimate ? routedWindowOf(rows, accountKey, now, spec) : freeWindowOf(rows, accountKey, now, spec);
    if (!card) return null;
    const stopped = card.refused === true || cnFlashEstimate && typeof card.used === "number" && card.used >= 100 && card.aside !== true;
    if (stopped && card.resetsAt) {
      const at = Date.parse(card.resetsAt);
      if (Number.isFinite(at)) return at;
    }
  }
  return null;
}
function isRefusedFor(rows, accountKey, region, model, now, cnFlashEstimate = false, aiFlashEstimate = false) {
  const until = refusedUntil(rows, accountKey, region, model, now, cnFlashEstimate, aiFlashEstimate);
  return until !== null && until > now;
}
var readCache = null;
function resetFreeWindowCache() {
  readCache = null;
}
function readCallRowsSync() {
  const file2 = file();
  let fileRows = [];
  let stat = null;
  try {
    const info = statSync(file2);
    stat = { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    stat = null;
  }
  if (stat) {
    const sig = `${stat.mtimeMs}:${stat.size}`;
    if (readCache && readCache.file === file2 && readCache.sig === sig) {
      fileRows = readCache.rows;
    } else {
      try {
        const text = readFileSync2(file2, "utf8");
        const rows = [];
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rows.push(parsed);
          } catch {
          }
        }
        fileRows = rows;
        readCache = { file: file2, sig, rows };
      } catch {
        fileRows = [];
      }
    }
  }
  const pending2 = list();
  if (!pending2.length) return fileRows;
  const seen = new Set(fileRows.map((row) => JSON.stringify(row)));
  const merged = [...fileRows];
  for (const row of pending2) {
    const key = JSON.stringify(row);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
  }
  return merged;
}

// src/core/quota.ts
function isUsageCacheEmpty(error) {
  return error instanceof MeterError && error.code === 10084 && /cache is empty|GetUsageCache failed/i.test(error.message);
}
var MeterError = class extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = "MeterError";
    if (info.status !== void 0) this.status = info.status;
    if (info.code !== void 0) this.code = info.code;
    if (info.unreadable) this.unreadable = true;
    if (info.invalidToken) this.invalidToken = true;
  }
};
var STATUS_TEXT2 = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  425: "Too Early",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout"
};
var RESOURCE_PATHS = /* @__PURE__ */ new Set([
  "/billing/meter/get-user-resource-summary",
  "/billing/meter/get-user-resource-paid-packages",
  "/billing/meter/get-user-resource-free-packages"
]);
var LISTS_KEPT = 30 * 6e4;
var SLOW_QUOTA_LOG_MS = 1500;
var SLICE = "4";
var CODE = (n, s) => `TCACA_code_${n}_${s}`;
var PAID_CODES = [
  CODE("002", "AkiJS3ZHF5"),
  CODE("005", "maRGyrHhw1"),
  CODE("003", "FAnt7lcmRT"),
  CODE("023", "4xbGhMrE6q"),
  CODE("026", "BaESVICNoi"),
  CODE("027", "0FCGVA6vSa"),
  CODE("043", "6oIkxT7Z0S"),
  CODE("009", "0XmEQc2xOf"),
  CODE("038", "OhvqZtiPKr"),
  CODE("036", "lupO5WgNdG")
];
var DAILY_CODE = CODE("001", "PqouKr6QWV");
var FREE_CODES = [
  DAILY_CODE,
  CODE("008", "cfWoLwvjU4"),
  CODE("035", "ArVxJcGDsm"),
  CODE("006", "DbXS0lrypC"),
  CODE("039", "KRcQj7wUat"),
  CODE("040", "mi9rCYg46x"),
  CODE("007", "nzdH5h4Nl0"),
  CODE("028", "NtpWi0jzXs"),
  CODE("037", "WxOD3MpI2o"),
  CODE("029", "6wCGEWquYy"),
  CODE("030", "BjSt89qTvr")
];
var PLAN_CODES = [
  CODE("002", "AkiJS3ZHF5"),
  CODE("005", "maRGyrHhw1"),
  CODE("003", "FAnt7lcmRT"),
  CODE("023", "4xbGhMrE6q"),
  CODE("026", "BaESVICNoi"),
  CODE("027", "0FCGVA6vSa"),
  CODE("043", "6oIkxT7Z0S"),
  CODE("035", "ArVxJcGDsm"),
  CODE("039", "KRcQj7wUat"),
  CODE("040", "mi9rCYg46x")
];
var FREE_MON = CODE("008", "cfWoLwvjU4");
var EXTRA_CODES = [
  CODE("028", "NtpWi0jzXs"),
  CODE("037", "WxOD3MpI2o"),
  CODE("009", "0XmEQc2xOf"),
  CODE("038", "OhvqZtiPKr"),
  CODE("036", "lupO5WgNdG"),
  CODE("007", "nzdH5h4Nl0"),
  CODE("029", "6wCGEWquYy"),
  CODE("030", "BjSt89qTvr")
];
var EXTRA_AI = [FREE_MON, CODE("006", "DbXS0lrypC")];
function isRecord3(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function str3(value) {
  return typeof value === "string" ? value.trim() : "";
}
function statusText2(status) {
  return STATUS_TEXT2[status] ?? `HTTP ${status}`;
}
function cleanMeterMessage(raw, env, parsed, access) {
  const field = (value) => typeof value === "string" && value.trim() ? value : "";
  const errorObject = isRecord3(env.error) ? env.error : null;
  let more = field(env.message) || field(errorObject?.message) || (parsed ? "" : raw.trim().slice(0, 16384));
  more = (/^\s*</.test(more) ? more.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ") : more).replace(/\s+/g, " ").trim();
  if (more) {
    if (access && String(access).length >= 8) more = more.split(String(access)).join("\u2026");
    more = more.replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g, "\u2026").replace(/\b(bearer)\s+[^\s"',;]+/gi, "$1 \u2026");
    if (more.length > 200) more = `${more.slice(0, 200).trimEnd()}\u2026`;
  }
  return more;
}
function meterEndpoint(region, account) {
  const regionCfg = getRegion(region);
  return endpointOf(regionCfg, {
    domain: account.domain ?? "",
    ...account.kind === "api_key" ? { source: "key" } : {}
  });
}
async function meterRequest(region, account, path7, body = {}, options = {}, headerOverrides = {}) {
  const regionCfg = getRegion(region);
  const fetchImpl = options.fetchImpl ?? keepAliveFetch;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": headerOverrides.userAgent ?? `WorkBuddy/${regionCfg.appVersion}`,
    Authorization: `Bearer ${account.access}`,
    "X-User-Id": account.uid ?? "",
    "X-Domain": domainOf(regionCfg, account),
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    ...enterpriseHeaders(account)
  };
  if (headerOverrides.includeLanguage !== false && RESOURCE_PATHS.has(path7)) {
    headers["Accept-Language"] = regionCfg.billingLanguage;
  }
  const res = await fetchImpl(meterEndpoint(region, account) + path7, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
    signal: requestSignal(2e4, options.signal)
  });
  const raw = await res.text().catch(() => "");
  let parsed = true;
  let env = {};
  try {
    const value = JSON.parse(raw);
    env = isRecord3(value) ? value : {};
  } catch {
    parsed = false;
  }
  if (res.ok && !parsed) {
    const unreadable = raw.trim().slice(0, 120) || "(empty)";
    throw new MeterError(`unreadable reply ${unreadable}`, { status: res.status, code: 0, unreadable: true });
  }
  const code = Number.parseInt(String(env.code ?? ""), 10) || 0;
  const invalidToken = res.status === 401 && /invalid_token/i.test(res.headers.get("www-authenticate") ?? "");
  if (!res.ok) {
    const more = cleanMeterMessage(raw, env, parsed, account.access);
    const message = code ? str3(env.msg) || (more ? `error ${code}: ${more}` : `error ${code}`) : str3(env.msg) || more || statusText2(res.status);
    throw new MeterError(message, {
      status: res.status,
      code,
      ...invalidToken ? { invalidToken: true } : {}
    });
  }
  if (code) {
    const more = cleanMeterMessage(raw, env, parsed, account.access);
    throw new MeterError(str3(env.msg) || (more ? `error ${code}: ${more}` : `error ${code}`), {
      status: res.status,
      code
    });
  }
  return env.data ?? null;
}
function requestSignal(timeoutMs, external) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  const controller = new AbortController();
  const forward = (source) => {
    if (source.aborted) controller.abort(source.reason);
    else source.addEventListener("abort", () => controller.abort(source.reason), { once: true });
  };
  forward(timeout);
  forward(external);
  return controller.signal;
}
function capacity(value) {
  if (value === null || value === void 0 || value === "") return 0;
  if (typeof value === "number") return value;
  const text = String(value);
  const number = Number(text);
  if (text.trim() !== text || Number.isNaN(number)) {
    throw new Error(`strconv.ParseFloat: parsing ${JSON.stringify(text)}: invalid syntax`);
  }
  return number;
}
function compact(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}
function beijing(ms) {
  return new Date(ms + 8 * 36e5).toISOString().slice(0, 19).replace("T", " ");
}
function beijingDay(ms) {
  return beijing(ms).slice(0, 10);
}
function planCodes(sum, region) {
  const subscription = str3(sum.SubscriptionPackageCode);
  const ai = region === "global";
  return (code) => !!code && (code === subscription || PLAN_CODES.includes(code) || !ai && code === FREE_MON);
}
function creditWindow(name, counts) {
  return {
    name,
    used: 100 * counts.used / counts.total,
    display: `${compact(counts.used)} / ${compact(counts.total)}`,
    amount: counts.used,
    limit: counts.total,
    unit: "credits"
  };
}
function kindsOf(sum, region) {
  const ofPlan = planCodes(sum, region);
  const kinds = { plan: { total: 0, used: 0 }, extra: { total: 0, used: 0 }, left: 0, bags: 0 };
  const hasTotal = (p) => p.CycleTotalCapacity !== null && p.CycleTotalCapacity !== void 0 && p.CycleTotalCapacity !== "";
  const add = (kind, p) => {
    kind.total += capacity(p.CycleTotalCapacity);
    kind.used += capacity(p.CycleUsedCapacity);
  };
  const groups = (Array.isArray(sum.CreditGroups) ? sum.CreditGroups : []).filter(isRecord3).filter(hasTotal);
  for (const group of groups) add(kinds[group.Kind === "plan_base" ? "plan" : "extra"], group);
  for (const item of Array.isArray(sum.Packages) ? sum.Packages : []) {
    if (!isRecord3(item)) continue;
    if (hasTotal(item)) {
      if (!groups.length) add(kinds[ofPlan(typeof item.PackageCode === "string" ? item.PackageCode : void 0) ? "plan" : "extra"], item);
    } else if (item.CycleRemainCapacity !== null && item.CycleRemainCapacity !== void 0 && item.CycleRemainCapacity !== "") {
      kinds.left += capacity(item.CycleRemainCapacity);
      kinds.bags += 1;
    }
  }
  return kinds;
}
function totalOf(plan, extra, lasting = 0) {
  plan.aside = true;
  extra.aside = true;
  const window = creditWindow("Total credits", {
    used: (plan.amount ?? 0) + (extra.amount ?? 0),
    total: (plan.limit ?? 0) + (extra.limit ?? 0)
  });
  if (plan.resetsAt) window.resetsAt = plan.resetsAt;
  if (plan.span) window.span = plan.span;
  const at = (w) => w.runsOutAt ? Date.parse(w.runsOutAt) : 0;
  const a = at(plan);
  const b = at(extra);
  const soon = a > 0 && (!(b > 0) || a <= b) ? plan : b > 0 ? extra : null;
  if (soon) {
    window.runsOutAt = soon.runsOutAt;
    window.runsOut = (soon.runsOut ?? 0) + (a > 0 && a === b ? extra.runsOut ?? 0 : 0);
  }
  const outlasts = Math.min(lasting, (extra.limit ?? 0) - (extra.amount ?? 0));
  if (window.resetsAt && outlasts > 0) window.outlasts = outlasts;
  return window;
}
function usageOf(sum, plan, region) {
  const out = {
    plan: plan || (sum.IsPaidUser ? "Pro" : "Free plan"),
    windows: []
  };
  const { plan: mine, extra, left, bags } = kindsOf(sum, region);
  if (mine.total > 0 && extra.total > 0) {
    const credits = creditWindow("Credits", mine);
    const more = creditWindow("Extra credits", extra);
    out.windows.push(credits, more, totalOf(credits, more));
  } else {
    const total2 = mine.total + extra.total;
    const used = mine.used + extra.used;
    if (total2 > 0) out.windows.push(creditWindow("Credits", { used, total: total2 }));
  }
  const total = mine.total + extra.total;
  if (bags > 0 && (total === 0 || left > 0)) {
    out.windows.push({
      name: "Prepaid credits",
      balance: left,
      display: `${compact(left)} credits`,
      unit: "credits"
    });
  }
  return out;
}
function endOf(p) {
  const ms = Number(p.DeductionEndTime);
  if (ms > 0) return ms;
  for (const value of [p.ExpiredTime, p.CycleEndTime]) {
    if (typeof value !== "string" || !value.trim()) continue;
    const text = value.trim();
    const parsed = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? Date.parse(text.replace(" ", "T") + "+08:00") : Date.parse(text);
    if (parsed > 0) return parsed;
  }
  return 0;
}
function summarizePackages(packages) {
  const out = [];
  for (const item of packages) {
    try {
      const code = typeof item?.PackageCode === "string" ? item.PackageCode : "";
      const slice = String(item?.CapacityType) === SLICE && Array.isArray(item?.SlicePeriodUsageDetails) && isRecord3(item.SlicePeriodUsageDetails[0]) ? item.SlicePeriodUsageDetails[0] : null;
      const total = capacity(
        slice ? slice.SlicePeriodCapacitySizePrecise ?? item?.CycleTotalCapacity : item?.CycleTotalCapacity ?? item?.CycleCapacitySizePrecise
      );
      const remain = capacity(
        slice ? slice.SlicePeriodCapacityRemainPrecise : item?.CycleCapacityRemainPrecise ?? item?.CycleCapacityRemain
      );
      const endAt = endOf(item);
      if (!code && !(total > 0)) continue;
      out.push({
        code,
        name: typeof item?.PackageName === "string" ? item.PackageName : typeof item?.Name === "string" ? item.Name : "",
        type: String(item?.CapacityType ?? ""),
        total,
        remain,
        used: Math.max(0, total - remain),
        endAt
      });
    } catch {
    }
  }
  return out.slice(0, 100);
}
function changeOf(packages, now) {
  let next = Date.parse(`${beijing(now).slice(0, 10)}T00:00:00+08:00`) + 24 * 36e5;
  for (const item of packages) {
    const dates = [item?.CycleStartTime, item?.CycleEndTime].map(
      (value) => typeof value === "string" ? Date.parse(value.trim().replace(" ", "T") + "+08:00") : 0
    );
    for (const t of [endOf(item), ...dates]) {
      if (t > now && t < next) next = t;
    }
  }
  return next;
}
function cycleOf(sum, packages, now = Date.now()) {
  const code = str3(sum.SubscriptionPackageCode);
  const at = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value.trim()) ? Date.parse(value.trim().replace(" ", "T") + "+08:00") : 0;
  const of = (p) => {
    const end = at(p.CycleEndTime);
    const start2 = at(p.CycleStartTime);
    if (!(end > now)) return null;
    return {
      resetsAt: new Date(end).toISOString(),
      ...start2 > 0 && start2 < end ? { span: (end - start2) / 1e3 } : {}
    };
  };
  if (code) {
    for (const item of packages) if (item?.PackageCode === code) return of(item);
    return null;
  }
  for (const item of packages) if (String(item?.CapacityType) === SLICE) return of(item);
  return null;
}
function lapsing(sum, packages, only, region) {
  const counted2 = /* @__PURE__ */ new Set();
  for (const item of Array.isArray(sum.Packages) ? sum.Packages : []) {
    if (isRecord3(item) && typeof item.PackageCode === "string") counted2.add(item.PackageCode);
  }
  if (region) {
    for (const code of region === "global" ? [...EXTRA_CODES, ...EXTRA_AI] : EXTRA_CODES) counted2.add(code);
  }
  const out = [];
  for (const item of packages) {
    const code = typeof item?.PackageCode === "string" ? item.PackageCode : "";
    if (!counted2.has(code) || !only(code) || code === DAILY_CODE || String(item?.CapacityType) === SLICE) continue;
    const left = capacity(item?.CycleCapacityRemainPrecise ?? item?.CycleCapacityRemain);
    if (left > 0) out.push({ left, end: endOf(item) });
  }
  return out;
}
function runsOutOf(sum, packages, now = Date.now(), only = () => true, region) {
  let at = 0;
  let amount = 0;
  for (const { left, end } of lapsing(sum, packages, only, region)) {
    if (end <= now) continue;
    if (!at || end < at) {
      at = end;
      amount = left;
    } else if (end === at) {
      amount += left;
    }
  }
  return at ? { runsOutAt: new Date(at).toISOString(), runsOut: amount } : null;
}
function outlastsOf(sum, packages, by, only = () => true, region) {
  if (!(by > 0)) return 0;
  let count2 = 0;
  for (const { left, end } of lapsing(sum, packages, only, region)) if (end > by) count2 += left;
  return count2;
}
function listedExtra(sum, packages, region, now = Date.now()) {
  const summed = /* @__PURE__ */ new Set();
  for (const item of Array.isArray(sum.Packages) ? sum.Packages : []) {
    if (isRecord3(item) && typeof item.PackageCode === "string") summed.add(item.PackageCode);
  }
  const codes = region === "global" ? [...EXTRA_CODES, ...EXTRA_AI] : EXTRA_CODES;
  let total = 0;
  let left = 0;
  let at = 0;
  let lapsingAmount = 0;
  for (const item of packages) {
    const code = typeof item?.PackageCode === "string" ? item.PackageCode : "";
    if (!codes.includes(code) || summed.has(code)) continue;
    const end = endOf(item);
    if (end > 0 && end <= now) continue;
    const slice = String(item?.CapacityType) === SLICE && Array.isArray(item?.SlicePeriodUsageDetails) && isRecord3(item.SlicePeriodUsageDetails[0]) ? item.SlicePeriodUsageDetails[0] : null;
    const of = (value) => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? number : 0;
    };
    const t = of(slice ? slice.SlicePeriodCapacitySizePrecise : item?.CycleCapacitySizePrecise);
    const l = Math.min(t, of(slice ? slice.SlicePeriodCapacityRemainPrecise : item?.CycleCapacityRemainPrecise));
    if (!(t > 0)) continue;
    total += t;
    left += l;
    if (l > 0 && end > 0 && !slice) {
      if (!at || end < at) {
        at = end;
        lapsingAmount = l;
      } else if (end === at) {
        lapsingAmount += l;
      }
    }
  }
  if (!(total > 0)) return null;
  return {
    total,
    used: total - left,
    ...at ? { runsOutAt: new Date(at).toISOString(), runsOut: lapsingAmount } : {}
  };
}
function enterpriseUsageOf(value) {
  if (!isRecord3(value)) return null;
  const limit = capacity(value.limitNum);
  if (!(limit > 0)) return null;
  const used = capacity(value.credit);
  const window = {
    name: "Credits",
    used: 100 * used / limit,
    display: `${compact(used)} / ${compact(limit)}`,
    amount: used,
    limit,
    unit: "credits"
  };
  const at = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v.trim()) ? Date.parse(v.trim().replace(" ", "T") + "+08:00") : 0;
  const reset3 = at(value.cycleResetTime);
  const start2 = at(value.cycleStartTime);
  if (reset3 > 0) window.resetsAt = new Date(reset3).toISOString();
  if (reset3 > start2 && start2 > 0) window.span = (reset3 - start2) / 1e3;
  return window;
}
async function packagesOf(region, account, options = {}, now = options.now ?? Date.now()) {
  const day = beijing(now).slice(0, 10);
  const lists = [
    ["/billing/meter/get-user-resource-paid-packages", { PackageCodes: PAID_CODES, NeedRenewInfo: true }],
    [
      "/billing/meter/get-user-resource-free-packages",
      {
        PackageCodes: FREE_CODES,
        SlicePeriodStartTime: `${day} 00:00:00`,
        SlicePeriodEndTime: `${day} 23:59:59`
      }
    ]
  ];
  const pageItems = await Promise.all(
    lists.map(async ([path7, extra]) => {
      const items = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await meterRequest(
          region,
          account,
          path7,
          { PageNumber: page, PageSize: 200, Status: [0, 3], ...extra },
          options
        );
        const accountsList = isRecord3(data) && Array.isArray(data.Accounts) ? data.Accounts.filter(isRecord3) : [];
        items.push(...accountsList);
        if (accountsList.length < 200 || items.length >= (isRecord3(data) ? Number(data.TotalCount ?? 0) : 0)) break;
      }
      return items;
    })
  );
  return pageItems.flat();
}
var packageCache = /* @__PURE__ */ new Map();
var lastBackgroundAttempt = /* @__PURE__ */ new Map();
var backgroundInFlight = /* @__PURE__ */ new Set();
var backgroundAbort = null;
var BACKGROUND_TTL_MS = 10 * 6e4;
var BACKGROUND_MIN_GAP_MS = 5 * 6e4;
function invalidateQuotaCache(accountKey) {
  if (!accountKey) {
    packageCache.clear();
    return;
  }
  packageCache.delete(accountKey);
}
function resetQuotaCache() {
  packageCache.clear();
  cancelBackgroundRefresh();
}
function cancelBackgroundRefresh() {
  if (backgroundAbort) {
    backgroundAbort.abort();
    backgroundAbort = null;
  }
  backgroundInFlight.clear();
  lastBackgroundAttempt.clear();
}
function forgetQuotaAccount(accountKey) {
  packageCache.delete(accountKey);
  lastBackgroundAttempt.delete(accountKey);
}
function cachedCreditRemaining(accountKey) {
  const entry = packageCache.get(accountKey);
  if (!entry) return null;
  const remaining = entry.total > 0 ? Math.max(0, entry.total - entry.used) : entry.left > 0 ? entry.left : 0;
  return remaining > 0 ? remaining : null;
}
function cachedCreditExpiry(accountKey) {
  const entry = packageCache.get(accountKey);
  return entry && entry.expiringAt > 0 ? entry.expiringAt : null;
}
function refreshQuotaIfStale(account, tokenDeps2, options = {}) {
  if (account.kind === "api_key") return;
  const now = options.now ?? Date.now();
  const key = tokenAccountKey({
    region: account.region,
    uid: account.uid,
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}
  });
  if (backgroundInFlight.has(key)) return;
  const entry = packageCache.get(key);
  const ttl = options.ttlMs ?? BACKGROUND_TTL_MS;
  const stale2 = !entry || now - entry.at >= ttl || entry.expiringAt > 0 && entry.expiringAt <= now;
  if (!stale2) return;
  const last = lastBackgroundAttempt.get(key) ?? 0;
  if (last && now - last < (options.minGapMs ?? BACKGROUND_MIN_GAP_MS)) return;
  lastBackgroundAttempt.set(key, now);
  backgroundInFlight.add(key);
  if (!backgroundAbort) backgroundAbort = new AbortController();
  const signal = backgroundAbort.signal;
  void fetchQuota(account, {
    now,
    refresh: true,
    tokenDeps: tokenDeps2,
    signal,
    ...tokenDeps2.fetchImpl ? { fetchImpl: tokenDeps2.fetchImpl } : {}
  }).catch(() => {
  }).finally(() => {
    backgroundInFlight.delete(key);
  });
}
function expiringAtOf(sum, packages, region, now) {
  let at = 0;
  for (const item of lapsing(sum, packages, () => true, region)) {
    if (item.end > now && (!at || item.end < at)) at = item.end;
  }
  return at;
}
function tokenAccountOf(account) {
  return {
    uid: account.uid,
    region: account.region,
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {},
    access: account.access,
    refresh: account.refresh ?? "",
    expiresAt: account.expiresAt ?? 0,
    ...account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {},
    domain: account.domain ?? "",
    tokenType: account.tokenType ?? "",
    source: account.kind === "api_key" ? "key" : "oauth",
    ...account.key ? { key: account.key } : {}
  };
}
async function savedNewerToken(account, active) {
  try {
    const { accounts: list3 } = await listAccountsBestEffort();
    const same = list3.find(
      (item) => item.region === account.region && item.uid === account.uid && (item.enterpriseId ?? "") === (account.enterpriseId ?? "")
    );
    if (!same || !same.access || same.access === active.access) return null;
    return tokenAccountOf({
      ...account,
      access: same.access,
      refresh: same.refresh || account.refresh,
      expiresAt: same.expiresAt,
      refreshExpiresAt: same.refreshExpiresAt
    });
  } catch {
    return null;
  }
}
function applyAccountTokens(account, next) {
  return {
    ...account,
    access: next.access,
    refresh: next.refresh,
    expiresAt: next.expiresAt,
    ...next.refreshExpiresAt ? { refreshExpiresAt: next.refreshExpiresAt } : {},
    domain: next.domain || account.domain,
    tokenType: next.tokenType || account.tokenType
  };
}
async function fetchQuota(account, options = {}) {
  const now = options.now ?? Date.now();
  const key = tokenAccountKey({
    region: account.region,
    uid: account.uid,
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}
  });
  if (account.kind === "api_key") {
    return {
      plan: "",
      windows: [],
      fetchedAt: now,
      signIn: "kept",
      error: "API Key \u8D26\u53F7\u65E0\u6CD5\u8BFB\u53D6\u989D\u5EA6\uFF08WorkBuddy \u5BA2\u6237\u7AEF\u4E0D\u7528 Key \u8BFB\u79EF\u5206\uFF09"
    };
  }
  const deps = options.tokenDeps ?? {
    ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
    now: () => now,
    ...options.log ? { log: options.log } : {}
  };
  let current = tokenAccountOf(account);
  let active = account;
  const startedAt = Date.now();
  const timings = { tokenMs: 0, summaryMs: 0, packagesMs: 0 };
  const logTimings = (ok) => {
    const totalMs = Date.now() - startedAt;
    if (totalMs < SLOW_QUOTA_LOG_MS) return;
    const tag = `${account.region} \u5C3E\u53F7 ${String(account.uid).slice(-4)}`;
    options.log?.(
      "info",
      `\u989D\u5EA6\u67E5\u8BE2${ok ? "" : "\u5931\u8D25"}\uFF08${tag}\uFF09${totalMs}ms\uFF1Atoken ${timings.tokenMs}ms / summary ${timings.summaryMs}ms / packages ${timings.packagesMs}ms`
    );
  };
  const fail = (error) => {
    logTimings(false);
    if (options.signal?.aborted) {
      return { plan: "", windows: [], fetchedAt: now, signIn: "kept", error: "\u5DF2\u53D6\u6D88" };
    }
    invalidateQuotaCache(key);
    if (isUsageCacheEmpty(error)) {
      return {
        plan: "",
        windows: [],
        fetchedAt: now,
        signIn: "kept",
        notice: "WorkBuddy \u989D\u5EA6\u7F13\u5B58\u5C1A\u672A\u751F\u6210\uFF08\u65B0\u8D26\u53F7\u9996\u6B21\u4F7F\u7528\u540E\u624D\u4F1A\u751F\u6210\uFF09\uFF0C\u7A0D\u540E\u5237\u65B0\u5373\u53EF"
      };
    }
    const expired = error instanceof SignInExpiredError;
    return {
      plan: "",
      windows: [],
      fetchedAt: now,
      signIn: expired ? "expired" : "kept",
      error: error instanceof Error ? error.message : String(error)
    };
  };
  const tokenStart = Date.now();
  try {
    const fresh = await ensureFreshToken(current, deps);
    timings.tokenMs = Date.now() - tokenStart;
    if (fresh.refreshed) {
      current = fresh.account;
      active = applyAccountTokens(active, current);
    }
  } catch (error) {
    timings.tokenMs = Date.now() - tokenStart;
    return fail(error);
  }
  let sum;
  const summaryStart = Date.now();
  try {
    sum = await meterRequest(account.region, active, "/billing/meter/get-user-resource-summary", {}, options);
    if (options.signal?.aborted) {
      timings.summaryMs = Date.now() - summaryStart;
      return fail(new Error("\u5DF2\u53D6\u6D88"));
    }
  } catch (error) {
    if (error instanceof MeterError && error.status === 401) {
      if (!error.invalidToken && !error.code) {
        const newer = await savedNewerToken(account, active);
        if (!newer) {
          timings.summaryMs = Date.now() - summaryStart;
          return fail(new Error(`${error.message} \u2014 ${BARE_401_HINT}`));
        }
        current = newer;
        active = applyAccountTokens(active, newer);
        try {
          sum = await meterRequest(account.region, active, "/billing/meter/get-user-resource-summary", {}, options);
        } catch (retryError) {
          timings.summaryMs = Date.now() - summaryStart;
          const bareAgain = retryError instanceof MeterError && retryError.status === 401 && !retryError.invalidToken && !retryError.code;
          return fail(
            bareAgain ? new Error(`${retryError.message} \u2014 ${BARE_401_HINT}`) : retryError
          );
        }
      } else {
        try {
          const renewed = await refreshAfterUnauthorized(current, deps);
          current = renewed;
          active = applyAccountTokens(active, current);
        } catch (refreshError) {
          timings.summaryMs = Date.now() - summaryStart;
          return fail(refreshError);
        }
        try {
          sum = await meterRequest(account.region, active, "/billing/meter/get-user-resource-summary", {}, options);
        } catch (retryError) {
          timings.summaryMs = Date.now() - summaryStart;
          return fail(retryError);
        }
      }
    } else {
      timings.summaryMs = Date.now() - summaryStart;
      return fail(error);
    }
  }
  timings.summaryMs = Date.now() - summaryStart;
  const sumRecord = isRecord3(sum) ? sum : {};
  let out;
  try {
    out = usageOf(sumRecord, "", account.region);
  } catch (error) {
    return fail(error);
  }
  const windows = out.windows;
  if (windows.length === 0) {
    try {
      const enterprise = enterpriseUsageOf(
        await meterRequest(account.region, active, "/billing/meter/get-enterprise-user-usage", {}, options)
      );
      if (enterprise) {
        out.plan = "Enterprise";
        windows.push(enterprise);
      }
    } catch {
    }
  }
  let packagesKept = false;
  let packageSummaries;
  const credits = windows.find((window) => window.name === "Credits");
  const extra = windows.find((window) => window.name === "Extra credits");
  if (credits) {
    let packages = null;
    try {
      const kinds = kindsOf(sumRecord, account.region);
      const stateNow = {
        total: kinds.plan.total + kinds.extra.total,
        used: kinds.plan.used + kinds.extra.used,
        left: kinds.left
      };
      if (stateNow.total <= 0 && stateNow.left <= 0 && (credits.limit ?? 0) > 0) {
        stateNow.total = credits.limit ?? 0;
        stateNow.used = credits.amount ?? 0;
      }
      const cached = packageCache.get(key);
      const day = beijingDay(now);
      let due = options.refresh === true;
      if (!due && cached) {
        if (stateNow.total > cached.total || stateNow.left > cached.left || stateNow.used < cached.used) due = true;
        if (cached.day !== day) due = true;
        if (cached.next > 0 && now >= cached.next) due = true;
      }
      if (!due && cached && now - cached.at < LISTS_KEPT) {
        packages = cached.packages;
        packagesKept = true;
      } else {
        const packagesStart = Date.now();
        try {
          packages = await packagesOf(account.region, active, options, now);
          timings.packagesMs = Date.now() - packagesStart;
          if (options.signal?.aborted) return fail(new Error("\u5DF2\u53D6\u6D88"));
          packageCache.set(key, {
            at: now,
            day,
            packages,
            next: changeOf(packages, now),
            expiringAt: expiringAtOf(sumRecord, packages, account.region, now),
            ...stateNow
          });
        } catch (error) {
          timings.packagesMs = Date.now() - packagesStart;
          if (cached && cached.day === day) {
            packages = cached.packages;
            packagesKept = true;
            packageCache.delete(key);
          } else {
            throw error;
          }
        }
      }
    } catch {
      packages = null;
    }
    if (packages) {
      const cachedEntry = packageCache.get(key);
      if (cachedEntry) cachedEntry.expiringAt = expiringAtOf(sumRecord, packages, account.region, now);
      packageSummaries = summarizePackages(packages);
      const cycle = cycleOf(sumRecord, packages, now);
      if (cycle) Object.assign(credits, cycle);
      const ofPlan = planCodes(sumRecord, account.region);
      if (extra) {
        Object.assign(credits, runsOutOf(sumRecord, packages, now, ofPlan) ?? {});
        Object.assign(extra, runsOutOf(sumRecord, packages, now, (code) => !ofPlan(code), account.region) ?? {});
        const lasting = outlastsOf(
          sumRecord,
          packages,
          Date.parse(credits.resetsAt ?? ""),
          (code) => !ofPlan(code),
          account.region
        );
        const total = totalOf(credits, extra, lasting);
        const index = windows.findIndex((window) => window.name === "Total credits");
        if (index >= 0) windows.splice(index, 1, total);
        else windows.push(total);
      } else {
        const kinds = kindsOf(sumRecord, account.region);
        const more = kinds.plan.total > 0 && kinds.extra.total === 0 ? listedExtra(sumRecord, packages, account.region, now) : null;
        Object.assign(credits, runsOutOf(sumRecord, packages, now, () => true, more ? void 0 : account.region) ?? {});
        if (more) {
          const { runsOutAt, runsOut, ...counts } = more;
          const extraWindow = {
            ...creditWindow("Extra credits", counts),
            ...runsOutAt ? { runsOutAt, runsOut } : {}
          };
          const lasting = outlastsOf(
            sumRecord,
            packages,
            Date.parse(credits.resetsAt ?? ""),
            (code) => !ofPlan(code),
            account.region
          );
          const index = windows.indexOf(credits);
          windows.splice(index + 1, 0, extraWindow, totalOf(credits, extraWindow, lasting));
        }
      }
    }
  }
  const freeCards = freeWindowsFor({
    region: account.region,
    accountKey: key,
    now,
    rows: options.rows,
    cnFlashEstimate: options.cnFlashEstimate === true,
    aiFlashEstimate: options.aiFlashEstimate === true,
    models: cachedLiveModels(account.region, account, now)
  });
  for (const card of freeCards) windows.push(card);
  logTimings(true);
  return {
    plan: out.plan,
    windows,
    fetchedAt: now,
    signIn: "kept",
    ...packagesKept ? { packagesKept: true } : {},
    ...packageSummaries ? { packages: packageSummaries } : {}
  };
}

// src/core/chat.ts
var chat_exports = {};
__export(chat_exports, {
  conversationHeaders: () => conversationHeaders,
  conversationIdFrom: () => conversationIdFrom,
  isCustomModel: () => isCustomModel,
  prepareChatRequest: () => prepareChatRequest
});
import { createHash as createHash5, randomBytes as randomBytes2 } from "node:crypto";
var SMALL_BUDGET = 1024;
var DEFAULT_SYSTEM = "You are a helpful assistant.";
function namesEffort(body) {
  if (body.reasoning_effort !== void 0) return true;
  const reasoning = body.reasoning;
  return !!reasoning && typeof reasoning === "object" && reasoning.effort !== void 0;
}
function prepareChatRequest(payload, upstreamModel, defaultEffort) {
  const body = { ...payload, model: upstreamModel, stream: true };
  if (Array.isArray(body.messages) && body.messages.length) {
    const messages = body.messages.map((message) => {
      if (message && typeof message === "object" && message.role === "developer") {
        return { ...message, role: "system" };
      }
      return message;
    });
    if (messages[0]?.role !== "system") {
      messages.unshift({ role: "system", content: DEFAULT_SYSTEM });
    }
    body.messages = messages;
  }
  if (body.max_completion_tokens !== void 0 && body.max_tokens === void 0) {
    body.max_tokens = body.max_completion_tokens;
  }
  delete body.max_completion_tokens;
  if (defaultEffort && !namesEffort(body)) {
    const limit = body.max_tokens;
    const small = typeof limit === "number" && limit > 0 && limit <= SMALL_BUDGET;
    if (!small) body.reasoning_effort = defaultEffort;
  }
  return JSON.stringify(body);
}
function isCustomModel(model) {
  return /^custom(-local)?:/.test(String(model ?? ""));
}
function headerString(headers, name) {
  const value = headers[name];
  if (Array.isArray(value)) return String(value[0] ?? "");
  return typeof value === "string" ? value : "";
}
function conversationIdFrom(headers, payload) {
  const session = headerString(headers, "x-aicode-session-id").trim();
  if (session) return `session:${session.slice(0, 128)}`;
  const user = typeof payload.user === "string" ? payload.user.trim() : "";
  if (user) return "user:" + createHash5("sha256").update(user).digest("hex").slice(0, 16);
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const firstUser = messages.find(
    (message) => message && typeof message === "object" && message.role === "user"
  );
  if (firstUser) return "msg:" + createHash5("sha256").update(JSON.stringify(firstUser)).digest("hex").slice(0, 16);
  return "";
}
function scopeOf(account) {
  const keyPart = account.source === "key" ? createHash5("sha256").update(account.key ?? "").digest("hex").slice(0, 8) : "";
  return `${account.uid ?? ""}|${account.enterpriseId ?? ""}|${keyPart}`;
}
function lastUserSignature(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && message.role === "user") {
      return createHash5("sha256").update(JSON.stringify(message.content ?? message)).digest("hex").slice(0, 16);
    }
  }
  return "";
}
function conversationHeaders(account, conversationId, payload) {
  const messageId = randomBytes2(16).toString("hex");
  const headers = {
    "X-Conversation-Message-ID": messageId,
    "X-Request-ID": messageId
  };
  if (conversationId) {
    const scope = scopeOf(account);
    headers["X-Conversation-ID"] = createHash5("sha256").update(`conversation|${scope}|${conversationId}`).digest("hex").slice(0, 32);
    headers["X-Conversation-Request-ID"] = createHash5("sha256").update(`turn|${scope}|${conversationId}|${lastUserSignature(payload)}`).digest("hex").slice(0, 32);
  } else {
    headers["X-Conversation-Request-ID"] = randomBytes2(16).toString("hex");
  }
  return headers;
}

// src/core/messages.ts
var messages_exports = {};
__export(messages_exports, {
  prepareMessagesBody: () => prepareMessagesBody,
  stripAllThinking: () => stripAllThinking
});
function parseBody(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function prepareMessagesBody(raw) {
  const parsed = parseBody(raw);
  if (!parsed) return { body: raw, changed: false, parsed: null, hasThinking: false };
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  let changed = false;
  let hasThinking = false;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const record = message;
    if (record.role !== "assistant" || !Array.isArray(record.content)) continue;
    const kept = [];
    for (const part of record.content) {
      if (part && typeof part === "object" && part.type === "thinking") {
        hasThinking = true;
        if (!part.signature) {
          changed = true;
          continue;
        }
      }
      kept.push(part);
    }
    if (kept.length !== record.content.length) {
      record.content = kept.length ? kept : [{ type: "text", text: "" }];
    }
  }
  return { body: changed ? JSON.stringify(parsed) : raw, changed, parsed, hasThinking };
}
function stripAllThinking(raw) {
  const parsed = parseBody(raw);
  if (!parsed) return null;
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  let dropped = 0;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const record = message;
    if (record.role !== "assistant" || !Array.isArray(record.content)) continue;
    const kept = record.content.filter(
      (part) => !(part && typeof part === "object" && part.type === "thinking")
    );
    if (kept.length === record.content.length) continue;
    dropped += record.content.length - kept.length;
    record.content = kept.length ? kept : [{ type: "text", text: "" }];
  }
  return dropped ? JSON.stringify(parsed) : null;
}

// src/core/chat-messages.ts
var chat_messages_exports = {};
__export(chat_messages_exports, {
  anthropicMessageToChatCompletion: () => anthropicMessageToChatCompletion,
  buildMessagesBodyFromChat: () => buildMessagesBodyFromChat,
  createMessagesToChatTranslator: () => createMessagesToChatTranslator
});

// src/core/sse.ts
var sse_exports = {};
__export(sse_exports, {
  createAnthropicUsageTracker: () => createAnthropicUsageTracker,
  createChatAggregator: () => createChatAggregator,
  createChatStreamProcessor: () => createChatStreamProcessor,
  createLineSplitter: () => createLineSplitter,
  dataPayload: () => dataPayload,
  errorFrame: () => errorFrame,
  newId: () => newId,
  safeJson: () => safeJson,
  usageNumbers: () => usageNumbers
});
var seq = 0;
function newId(prefix = "chatcmpl") {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}
function createLineSplitter(onLine) {
  let buffer = "";
  return (chunk) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      onLine(line);
    }
  };
}
function dataPayload(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed.startsWith(":")) return null;
  if (!trimmed.startsWith("data:")) return null;
  return trimmed.slice(5).trim();
}
function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function errorFrame(message, code) {
  return JSON.stringify({
    error: { message: String(message || "\u4E0A\u6E38\u9519\u8BEF"), type: "upstream_error", code: code === void 0 ? null : code }
  });
}
function createChatStreamProcessor(model) {
  let sawDone = false;
  let sawFinish = false;
  let usage = null;
  let lastError = null;
  function feed(line) {
    if (sawDone) return [];
    const payload = dataPayload(line);
    if (payload === null) return [];
    if (payload === "[DONE]") {
      sawDone = true;
      return ["[DONE]"];
    }
    const obj = safeJson(payload);
    if (!obj || typeof obj !== "object") return [];
    if (obj.error) {
      sawDone = true;
      const error = obj.error;
      const message = typeof error.message === "string" ? error.message : "\u4E0A\u6E38\u8FD4\u56DE\u9519\u8BEF";
      lastError = { message, code: error.code };
      return [errorFrame(message, error.code), "[DONE]"];
    }
    if (obj.usage && typeof obj.usage === "object") usage = obj.usage;
    const out = { ...obj };
    if (model) out.model = model;
    if (Array.isArray(out.choices)) {
      for (const choice of out.choices) {
        if (choice && choice.finish_reason) sawFinish = true;
      }
    }
    return [JSON.stringify(out)];
  }
  return {
    feed,
    sawDone: () => sawDone,
    sawFinishReason: () => sawFinish,
    usage: () => usage,
    error: () => lastError
  };
}
function createChatAggregator(model) {
  const id = newId();
  const created = Math.floor(Date.now() / 1e3);
  let content = "";
  let reasoning = "";
  let finishReason = null;
  let usage = null;
  let sawFinish = false;
  let sawDone = false;
  let errorInfo = null;
  const toolCalls = [];
  function push3(frame) {
    if (frame === "[DONE]") {
      sawDone = true;
      return;
    }
    const obj = safeJson(frame);
    if (!obj) return;
    if (obj.usage && typeof obj.usage === "object") usage = obj.usage;
    if (obj.error) {
      if (!errorInfo) {
        const error = obj.error;
        errorInfo = {
          message: typeof error.message === "string" ? error.message : "\u4E0A\u6E38\u8FD4\u56DE\u9519\u8BEF",
          code: error.code
        };
      }
      return;
    }
    if (!Array.isArray(obj.choices)) return;
    for (const choice of obj.choices) {
      const delta = choice?.delta ?? {};
      if (typeof delta.content === "string") content += delta.content;
      if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = Number(tc.index ?? 0);
          if (!toolCalls[index]) {
            toolCalls[index] = {
              id: typeof tc.id === "string" ? tc.id : newId("call"),
              type: "function",
              function: { name: "", arguments: "" }
            };
          }
          const slot = toolCalls[index];
          if (typeof tc.id === "string" && tc.id) slot.id = tc.id;
          const fn = tc.function;
          if (fn) {
            if (typeof fn.name === "string") slot.function.name += fn.name;
            if (typeof fn.arguments === "string") slot.function.arguments += fn.arguments;
          }
        }
      }
      if (choice?.finish_reason) {
        finishReason = String(choice.finish_reason);
        sawFinish = true;
      }
    }
  }
  function isEmpty() {
    return !content && !reasoning && toolCalls.filter(Boolean).length === 0;
  }
  function complete() {
    return sawFinish || sawDone;
  }
  function result() {
    const message = { role: "assistant", content };
    if (reasoning) message.reasoning_content = reasoning;
    const filled = toolCalls.filter(Boolean);
    if (filled.length > 0) message.tool_calls = filled;
    return {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: filled.length > 0 ? "tool_calls" : finishReason,
          logprobs: null
        }
      ],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    };
  }
  return {
    push: push3,
    result,
    isEmpty,
    complete,
    error: () => errorInfo,
    usage: () => usage
  };
}
var num = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
function usageNumbers(usage) {
  if (!usage || typeof usage !== "object") return { inputTokens: null, outputTokens: null, cacheRead: null };
  const input = num(usage.prompt_tokens) ?? num(usage.input_tokens);
  const output = num(usage.completion_tokens) ?? num(usage.output_tokens);
  const details = usage.prompt_tokens_details;
  const fromDetails = details && typeof details === "object" ? num(details.cached_tokens) ?? num(details.cache_read_input_tokens) : null;
  const cacheRead = fromDetails ?? num(usage.cache_read_input_tokens) ?? num(usage.cache_read) ?? num(usage.cached_tokens) ?? null;
  return { inputTokens: input, outputTokens: output, cacheRead };
}
function createAnthropicUsageTracker() {
  let inputTokens = null;
  let outputTokens = null;
  let cacheRead = null;
  let buffer = "";
  function feed(chunk) {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      const payload = dataPayload(line);
      if (!payload) continue;
      const obj = safeJson(payload);
      if (!obj) continue;
      const message = obj.message;
      const usage = message?.usage ?? obj.usage;
      if (!usage || typeof usage !== "object") continue;
      if (num(usage.input_tokens) !== null) inputTokens = num(usage.input_tokens);
      if (num(usage.output_tokens) !== null) outputTokens = num(usage.output_tokens);
      if (num(usage.cache_read_input_tokens) !== null) cacheRead = num(usage.cache_read_input_tokens);
    }
  }
  return {
    feed,
    numbers: () => ({ inputTokens, outputTokens, cacheRead })
  };
}

// src/core/chat-messages.ts
function isRecord4(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function str4(value) {
  return typeof value === "string" ? value : "";
}
function num2(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!isRecord4(part)) continue;
    const type = str4(part.type);
    if (type && type !== "text" && type !== "input_text" && type !== "output_text") continue;
    if (typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}
function imageBlock(url) {
  const dataUrl = /^data:([^;,]+);base64,(.*)$/i.exec(url);
  if (dataUrl) {
    return {
      type: "image",
      source: { type: "base64", media_type: dataUrl[1], data: dataUrl[2] }
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: "image", source: { type: "url", url } };
  }
  return null;
}
function userBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [{ type: "text", text: "" }];
  const blocks = [];
  for (const part of content) {
    if (typeof part === "string") {
      blocks.push({ type: "text", text: part });
      continue;
    }
    if (!isRecord4(part)) continue;
    const type = str4(part.type);
    if (type === "text" || type === "input_text" || !type) {
      if (typeof part.text === "string") blocks.push({ type: "text", text: part.text });
      continue;
    }
    if (type === "image_url") {
      const raw = part.image_url;
      const url = typeof raw === "string" ? raw : isRecord4(raw) ? str4(raw.url) : "";
      const image = url ? imageBlock(url) : null;
      if (image) blocks.push(image);
      continue;
    }
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}
function assistantBlocks(message) {
  const blocks = [];
  const text = textOf(message.content);
  if (text) blocks.push({ type: "text", text });
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const call2 of calls) {
    if (!isRecord4(call2)) continue;
    const fn = isRecord4(call2.function) ? call2.function : {};
    const name = str4(fn.name);
    if (!name) continue;
    let input = {};
    if (typeof fn.arguments === "string" && fn.arguments.trim()) {
      const parsed = safeJson(fn.arguments);
      if (isRecord4(parsed)) input = parsed;
    } else if (isRecord4(fn.arguments)) {
      input = fn.arguments;
    }
    blocks.push({
      type: "tool_use",
      id: str4(call2.id) || newId("call"),
      name,
      input
    });
  }
  if (!blocks.length) blocks.push({ type: "text", text: "" });
  return blocks;
}
function maxTokensOf(payload) {
  const raw = payload.max_tokens ?? payload.max_completion_tokens;
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 1) return Math.min(1e6, Math.floor(value));
  return 4096;
}
function convertTools(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!isRecord4(item)) continue;
    if (typeof item.name === "string" && isRecord4(item.input_schema)) {
      out.push({
        name: item.name,
        ...typeof item.description === "string" ? { description: item.description } : {},
        input_schema: item.input_schema
      });
      continue;
    }
    const fn = isRecord4(item.function) ? item.function : null;
    if (!fn || typeof fn.name !== "string" || !fn.name) continue;
    out.push({
      name: fn.name,
      ...typeof fn.description === "string" ? { description: fn.description } : {},
      input_schema: isRecord4(fn.parameters) ? fn.parameters : { type: "object", properties: {} }
    });
  }
  return out;
}
function convertToolChoice(value) {
  if (value === "auto") return { type: "auto" };
  if (value === "required") return { type: "any" };
  if (isRecord4(value)) {
    const fn = isRecord4(value.function) ? value.function : value;
    const name = str4(fn.name);
    if (name) return { type: "tool", name };
  }
  return null;
}
function buildMessagesBodyFromChat(payload, upstreamModel) {
  const input = Array.isArray(payload.messages) ? payload.messages : [];
  const systemParts = [];
  const converted = [];
  const push3 = (role, blocks) => {
    if (!blocks.length) return;
    const last = converted[converted.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else converted.push({ role, content: [...blocks] });
  };
  for (const item of input) {
    if (!isRecord4(item)) continue;
    const role = str4(item.role);
    if (role === "system" || role === "developer") {
      const text = textOf(item.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === "user") {
      push3("user", userBlocks(item.content));
      continue;
    }
    if (role === "assistant") {
      push3("assistant", assistantBlocks(item));
      continue;
    }
    if (role === "tool") {
      const toolId = str4(item.tool_call_id);
      push3("user", [
        {
          type: "tool_result",
          tool_use_id: toolId,
          content: textOf(item.content)
        }
      ]);
    }
  }
  if (!converted.length) converted.push({ role: "user", content: [{ type: "text", text: "" }] });
  const body = {
    model: upstreamModel,
    max_tokens: maxTokensOf(payload),
    stream: true,
    messages: converted
  };
  if (systemParts.length) body.system = systemParts.join("\n\n");
  if (typeof payload.temperature === "number") body.temperature = payload.temperature;
  if (typeof payload.top_p === "number") body.top_p = payload.top_p;
  const toolChoiceOff = payload.tool_choice === "none";
  const tools = toolChoiceOff ? [] : convertTools(payload.tools);
  if (tools.length) {
    body.tools = tools;
    const choice = convertToolChoice(payload.tool_choice);
    if (choice) body.tool_choice = choice;
  }
  return JSON.stringify(body);
}
function finishReasonOf(stopReason, hasToolCalls) {
  if (stopReason === "tool_use") return "tool_calls";
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "refusal") return "stop";
  return hasToolCalls ? "tool_calls" : "stop";
}
function createMessagesToChatTranslator(model) {
  const id = newId();
  const created = Math.floor(Date.now() / 1e3);
  let started = false;
  let finished = false;
  let finishReason = null;
  let lastError = null;
  let inputTokens = null;
  let outputTokens = null;
  let cacheRead = null;
  const toolIndexByBlock = /* @__PURE__ */ new Map();
  let nextToolIndex = 0;
  function usageObject() {
    if (inputTokens === null && outputTokens === null && cacheRead === null) return null;
    const prompt = inputTokens ?? 0;
    const completion = outputTokens ?? 0;
    const cached = cacheRead ?? 0;
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      ...cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}
    };
  }
  function chunk(delta, finish = null, usage) {
    return JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...usage ? { usage } : {}
    });
  }
  function roleFrame() {
    if (started) return [];
    started = true;
    return [chunk({ role: "assistant", content: "" })];
  }
  function finishFrames() {
    if (finished) return [];
    finished = true;
    const reason = finishReason ?? (nextToolIndex > 0 ? "tool_calls" : "stop");
    return [chunk({}, reason, usageObject()), "[DONE]"];
  }
  function feedLine(line) {
    const payload = dataPayload(line);
    if (!payload) return [];
    const event = safeJson(payload);
    if (!event) return [];
    const type = str4(event.type);
    if (type === "message_start") {
      const message = isRecord4(event.message) ? event.message : {};
      const usage = isRecord4(message.usage) ? message.usage : null;
      if (usage) {
        inputTokens = num2(usage.input_tokens) ?? inputTokens;
        cacheRead = num2(usage.cache_read_input_tokens) ?? cacheRead;
        outputTokens = num2(usage.output_tokens) ?? outputTokens;
      }
      return roleFrame();
    }
    if (type === "content_block_start") {
      const index = Number(event.index ?? 0);
      const block = isRecord4(event.content_block) ? event.content_block : {};
      const blockType = str4(block.type);
      const frames = roleFrame();
      if (blockType === "tool_use") {
        const toolIndex = nextToolIndex;
        nextToolIndex += 1;
        toolIndexByBlock.set(index, toolIndex);
        frames.push(
          chunk({
            tool_calls: [
              {
                index: toolIndex,
                id: str4(block.id) || newId("call"),
                type: "function",
                function: { name: str4(block.name), arguments: "" }
              }
            ]
          })
        );
      }
      return frames;
    }
    if (type === "content_block_delta") {
      const index = Number(event.index ?? 0);
      const delta = isRecord4(event.delta) ? event.delta : {};
      const deltaType = str4(delta.type);
      const frames = roleFrame();
      if (deltaType === "text_delta") {
        const text = str4(delta.text);
        if (text) frames.push(chunk({ content: text }));
      } else if (deltaType === "input_json_delta") {
        const partial = str4(delta.partial_json);
        if (partial) {
          frames.push(
            chunk({
              tool_calls: [{ index: toolIndexByBlock.get(index) ?? 0, function: { arguments: partial } }]
            })
          );
        }
      } else if (deltaType === "thinking_delta") {
        const thinking = str4(delta.thinking);
        if (thinking) frames.push(chunk({ reasoning_content: thinking }));
      }
      return frames;
    }
    if (type === "message_delta") {
      const delta = isRecord4(event.delta) ? event.delta : {};
      if (typeof delta.stop_reason === "string") {
        finishReason = finishReasonOf(delta.stop_reason, nextToolIndex > 0);
      }
      const usage = isRecord4(event.usage) ? event.usage : null;
      if (usage) {
        outputTokens = num2(usage.output_tokens) ?? outputTokens;
        inputTokens = num2(usage.input_tokens) ?? inputTokens;
        cacheRead = num2(usage.cache_read_input_tokens) ?? cacheRead;
      }
      return [];
    }
    if (type === "message_stop") return finishFrames();
    if (type === "error") {
      const err = isRecord4(event.error) ? event.error : {};
      const message = str4(err.message) || "\u4E0A\u6E38\u8FD4\u56DE\u9519\u8BEF";
      lastError = { message, code: err.type };
      finished = true;
      return [errorFrame(message, lastError.code), "[DONE]"];
    }
    return [];
  }
  function framesFromMessage(message) {
    const frames = [];
    const usage = isRecord4(message.usage) ? message.usage : null;
    if (usage) {
      inputTokens = num2(usage.input_tokens) ?? inputTokens;
      outputTokens = num2(usage.output_tokens) ?? outputTokens;
      cacheRead = num2(usage.cache_read_input_tokens) ?? cacheRead;
    }
    frames.push(...roleFrame());
    const content = Array.isArray(message.content) ? message.content : [];
    let toolIndex = 0;
    for (const block of content) {
      if (!isRecord4(block)) continue;
      const type = str4(block.type);
      if (type === "text") {
        const text = str4(block.text);
        if (text) frames.push(chunk({ content: text }));
      } else if (type === "thinking") {
        const thinking = str4(block.thinking);
        if (thinking) frames.push(chunk({ reasoning_content: thinking }));
      } else if (type === "tool_use") {
        frames.push(
          chunk({
            tool_calls: [
              {
                index: toolIndex,
                id: str4(block.id) || newId("call"),
                type: "function",
                function: { name: str4(block.name), arguments: JSON.stringify(isRecord4(block.input) ? block.input : {}) }
              }
            ]
          })
        );
        toolIndex += 1;
      }
    }
    if (typeof message.stop_reason === "string") {
      finishReason = finishReasonOf(message.stop_reason, toolIndex > 0);
    } else if (toolIndex > 0) {
      finishReason = "tool_calls";
    }
    if (!finished) {
      finished = true;
      frames.push(chunk({}, finishReason ?? "stop", usageObject()));
      frames.push("[DONE]");
    }
    return frames;
  }
  return {
    feedLine,
    finished: () => finished,
    error: () => lastError,
    numbers: () => ({ inputTokens, outputTokens, cacheRead }),
    framesFromMessage
  };
}
function anthropicMessageToChatCompletion(message, model) {
  const translator = createMessagesToChatTranslator(model);
  const frames = translator.framesFromMessage(message);
  let id = newId();
  let created = Math.floor(Date.now() / 1e3);
  let content = "";
  let reasoning = "";
  let finishReason = "stop";
  const toolCalls = [];
  let usage;
  for (const frame of frames) {
    if (frame === "[DONE]") continue;
    const obj = safeJson(frame);
    if (!obj) continue;
    if (typeof obj.id === "string") id = obj.id;
    if (typeof obj.created === "number") created = obj.created;
    if (isRecord4(obj.usage)) usage = obj.usage;
    if (!Array.isArray(obj.choices)) continue;
    for (const choice of obj.choices) {
      if (!isRecord4(choice)) continue;
      const delta = isRecord4(choice.delta) ? choice.delta : {};
      if (typeof delta.content === "string") content += delta.content;
      if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (!isRecord4(tc)) continue;
          const index = Number(tc.index ?? 0);
          if (!toolCalls[index]) {
            toolCalls[index] = {
              id: str4(tc.id) || newId("call"),
              type: "function",
              function: { name: "", arguments: "" }
            };
          }
          const slot = toolCalls[index];
          const fn = isRecord4(tc.function) ? tc.function : {};
          if (typeof fn.name === "string") slot.function.name += fn.name;
          if (typeof fn.arguments === "string") slot.function.arguments += fn.arguments;
        }
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  const messageOut = { role: "assistant", content };
  if (reasoning) messageOut.reasoning_content = reasoning;
  const filled = toolCalls.filter(Boolean);
  if (filled.length) messageOut.tool_calls = filled;
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: messageOut,
        finish_reason: filled.length ? "tool_calls" : finishReason,
        logprobs: null
      }
    ],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  };
}

// src/core/version.ts
function pluginVersion() {
  return process.env.AICODE_PLUGIN_VERSION || "1.0.16";
}

// src/core/gateway.ts
var MAX_BODY_BYTES = 32 * 1024 * 1024;
var FIRST_BYTE_TIMEOUT_MS = 300 * 1e3;
var BODY_IDLE_TIMEOUT_MS = 300 * 1e3;
var NON_STREAM_TOTAL_TIMEOUT_MS = 600 * 1e3;
var NETWORK_COOLDOWN_MS = 60 * 1e3;
var EXHAUSTED_COOLDOWN_MS = 5 * 60 * 1e3;
var AUTH_ERROR_MESSAGE = "\u8BBF\u95EE\u5BC6\u94A5\u4E0D\u5339\u914D\uFF1A\u8BF7\u5728\u63D2\u4EF6\u9875\u590D\u5236\u300C\u8BBF\u95EE\u5BC6\u94A5\u300D\u586B\u8FDB\u5BBF\u4E3B\u63D0\u4F9B\u5546\uFF0C\u6216\u5728\u8BBE\u7F6E\u91CC\u5173\u95ED\u8BBF\u95EE\u6821\u9A8C";
var server = null;
var listenPort = 0;
var listenHost = "127.0.0.1";
var runtimeOptions = {};
var poolInstance = null;
var poolSignature = "";
function nowMs() {
  return runtimeOptions.now ? runtimeOptions.now() : Date.now();
}
function isRunning() {
  return server !== null;
}
function port() {
  return listenPort;
}
function bindHost() {
  return listenHost;
}
function lanAddresses() {
  const out = [];
  let interfaces = {};
  try {
    interfaces = os2.networkInterfaces();
  } catch {
    return [];
  }
  for (const [name, items] of Object.entries(interfaces)) {
    for (const item of items ?? []) {
      if (!item || item.family !== "IPv4" || item.internal) continue;
      if (/^169\.254\./.test(item.address)) continue;
      out.push({ name, address: item.address });
    }
  }
  const rank = (name) => {
    if (/^wlan|^wl/i.test(name)) return 0;
    if (/^eth|^en/i.test(name)) return 1;
    if (/^ap|^swlan/i.test(name)) return 2;
    if (/^rmnet|^ccmni/i.test(name)) return 4;
    return 3;
  };
  return out.sort((a, b) => rank(a.name) - rank(b.name)).map((item) => item.address);
}
async function start(requestedPort = 8957, host = "127.0.0.1", options = {}) {
  if (server) return { port: listenPort, host: listenHost };
  runtimeOptions = options;
  poolInstance = null;
  poolSignature = "";
  const created = http2.createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      runtimeOptions.log?.("error", `\u7F51\u5173\u5904\u7406 ${req.method ?? ""} ${req.url ?? ""} \u5931\u8D25\uFF1A${message}`);
      if (!res.headersSent) sendOpenAiError(res, 500, message || "\u5185\u90E8\u9519\u8BEF", "proxy_error");
      else if (!res.writableEnded) res.end();
    });
  });
  created.on("clientError", (_error, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {
    }
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      created.removeListener("listening", onListening);
      const message = error.code === "EADDRINUSE" ? `\u7AEF\u53E3 ${requestedPort} \u5DF2\u88AB\u5360\u7528\uFF08\u53EF\u80FD\u540C\u65F6\u542F\u7528\u4E86\u5F00\u53D1\u7248\u4E0E\u6B63\u5F0F\u7248\uFF0C\u6216\u88AB\u5176\u5B83\u7A0B\u5E8F\u5360\u7528\uFF09\uFF0C\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u91CC\u6362\u4E00\u4E2A\u7AEF\u53E3\u6216\u505C\u7528\u91CD\u590D\u5B9E\u4F8B` : `\u7F51\u5173\u76D1\u542C\u5931\u8D25\uFF1A${error.message}`;
      const failure = new Error(message);
      failure.code = error.code;
      reject(failure);
    };
    const onListening = () => {
      created.removeListener("error", onError);
      resolve();
    };
    created.once("error", onError);
    created.once("listening", onListening);
    created.listen(requestedPort, host);
  });
  server = created;
  const address = created.address();
  listenPort = address && typeof address === "object" ? address.port : requestedPort;
  listenHost = host;
  load();
  return { port: listenPort, host: listenHost };
}
async function stop() {
  cancelBackgroundRefresh();
  const current = server;
  if (!current) return { stopped: false };
  server = null;
  listenPort = 0;
  poolInstance = null;
  poolSignature = "";
  await new Promise((resolve) => {
    current.close(() => resolve());
    current.closeAllConnections?.();
  });
  return { stopped: true };
}
function presentedKey(req) {
  const header = String(req.headers.authorization || "");
  if (header) {
    const index = header.indexOf(" ");
    if (index > 0 && header.slice(0, index).toLowerCase() === "bearer") return header.slice(index + 1).trim();
  }
  return String(req.headers["x-api-key"] || "").trim();
}
function authorized(req, cfg) {
  const key = String(cfg.apiKey || "").trim();
  if (!key) return true;
  return presentedKey(req) === key;
}
function sendJson(res, status, obj, headers = {}) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Access-Control-Allow-Origin": "*",
    ...headers
  });
  res.end(body);
}
function sendOpenAiError(res, status, message, type = "proxy_error", code = null, headers = {}) {
  sendJson(res, status, { error: { message: String(message), type, code } }, headers);
}
function anthropicErrorType(type) {
  if (type === "authentication_error" || type === "permission_error" || type === "not_found_error" || type === "rate_limit_error" || type === "invalid_request_error") {
    return type;
  }
  if (type === "insufficient_quota") return "invalid_request_error";
  return "api_error";
}
function sendAnthropicError(res, status, message, type = "api_error", headers = {}) {
  sendJson(res, status, { type: "error", error: { type, message: String(message) } }, headers);
}
function statusForNormalized(error) {
  if (error.kind === "auth_pending" || error.kind === "refresh_revoked" || error.kind === "refresh_unsure" || error.kind === "unauthorized") {
    return 401;
  }
  if (error.kind === "rate_limited") return 429;
  if (error.kind === "restricted") return 403;
  if (error.kind === "refused") return error.status === 403 ? 403 : 400;
  if (error.kind === "exhausted") return error.status >= 400 && error.status < 500 ? error.status : 400;
  if (error.kind === "offline") return [400, 404, 410, 422].includes(error.status) ? error.status : 400;
  if (error.kind === "bad_signature") return 400;
  if (error.kind === "forbidden") return 403;
  if (error.status >= 400 && error.status < 600) return error.status;
  return 502;
}
function sendNormalizedError(res, path7, error, extraHeaders = {}) {
  const status = statusForNormalized(error);
  const headers = { ...extraHeaders };
  if (error.kind === "rate_limited" && error.resetAt) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil((error.resetAt - nowMs()) / 1e3)));
  }
  if (path7.startsWith("/v1/messages")) {
    sendAnthropicError(res, status, error.message, anthropicErrorType(error.type), headers);
  } else {
    const code = error.kind === "offline" ? "model_not_found" : error.code;
    sendOpenAiError(res, status, error.message, error.type, code, headers);
  }
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size2 = 0;
    req.on("data", (chunk) => {
      size2 += chunk.length;
      if (size2 > MAX_BODY_BYTES) {
        const error = new Error(`\u8BF7\u6C42\u4F53\u8FC7\u5927\uFF08\u8D85\u8FC7 ${MAX_BODY_BYTES / 1024 / 1024}MB \u4E0A\u9650\uFF09`);
        error.code = "BODY_TOO_LARGE";
        reject(error);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
    req.on("close", () => {
      if (!req.complete) {
        const error = new Error("\u8BF7\u6C42\u5DF2\u4E2D\u65AD");
        error.code = "REQUEST_ABORTED";
        reject(error);
      }
    });
  });
}
function setupCallLogging(res, info, isClientAborted) {
  let logged = false;
  const finish = () => {
    if (logged) return;
    logged = true;
    const aborted = isClientAborted() && !res.writableFinished;
    const status = aborted ? 499 : res.statusCode || 0;
    push({
      kind: info.kind,
      model: info.model,
      stream: info.stream,
      status,
      ms: Date.now() - info.startedAt,
      ttftMs: info.ttftMs,
      switches: info.switches,
      account: info.account,
      ...info.accountKey ? { accountKey: info.accountKey } : {},
      ...info.region ? { region: info.region } : {},
      inputTokens: info.inputTokens,
      outputTokens: info.outputTokens,
      cacheRead: info.cacheRead,
      ...info.error ? { error: info.error } : {}
    });
  };
  res.on("finish", finish);
  res.on("close", finish);
}
function applyUsage(info, numbers) {
  if (numbers.inputTokens !== null) info.inputTokens = numbers.inputTokens;
  if (numbers.outputTokens !== null) info.outputTokens = numbers.outputTokens;
  if (numbers.cacheRead !== null) info.cacheRead = numbers.cacheRead;
}
function toSignIn2(account) {
  return {
    access: account.access,
    refresh: account.refresh,
    expires: account.expiresAt,
    ...account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {},
    domain: account.domain,
    tokenType: account.tokenType,
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {},
    uid: account.uid,
    source: account.kind === "api_key" ? "key" : account.kind === "imported" ? "imported" : "oauth",
    ...account.key ? { key: account.key } : {}
  };
}
function buildUpstreamHeaders(region, account, payload, conversationId) {
  const signIn = toSignIn2(account);
  const headers = {
    ...signedHeaders(region, signIn),
    ...conversationHeaders(signIn, conversationId, payload)
  };
  const model = typeof payload.model === "string" ? payload.model : "";
  if (isCustomModel(model)) {
    delete headers["X-Private-Data"];
    delete headers["X-Agent-Intent"];
  } else {
    headers["X-Private-Data"] = "true";
  }
  headers["X-Agent-Type"] = "main";
  headers["X-Agent-Runtime"] = "local-agent";
  headers["Accept"] = "application/json";
  return headers;
}
function tokenDeps() {
  return makeTokenDeps({
    ...runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {},
    ...runtimeOptions.now ? { now: runtimeOptions.now } : {},
    log: (level, message) => runtimeOptions.log?.(level, message)
  });
}
function getPool(accountsList, cfg) {
  const signature = `${cfg.maxAccountsPerRequest || 3}|${cfg.sessionSticky !== false}|${cfg.strategy || "order"}`;
  if (!poolInstance || poolSignature !== signature) {
    poolInstance = new AccountPool(accountsList, {
      now: runtimeOptions.now ?? (() => Date.now()),
      maxAccountsPerRequest: cfg.maxAccountsPerRequest || 3,
      sticky: readState().sticky,
      strategy: cfg.strategy || "order",
      priority: (account) => cachedCreditRemaining(
        tokenAccountKey(account)
      ),
      expiry: (account) => {
        const at = cachedCreditExpiry(
          tokenAccountKey(account)
        );
        return at && at > nowMs() ? at : null;
      },
      isUsable: (account) => !isAccountInvalid(account)
    });
    poolSignature = signature;
  } else {
    poolInstance.setAccounts(accountsList);
  }
  return poolInstance;
}
function persistSticky(pool) {
  const state = readState();
  state.sticky = pool.stickySnapshot();
  writeState(state);
}
function remindQuota(account, cfg) {
  const strategy = cfg.strategy || "order";
  if (strategy !== "credit" && strategy !== "expiry") return;
  refreshQuotaIfStale(account, tokenDeps(), { now: nowMs() });
}
async function selectCandidates(resolved, conversationId, cfg) {
  let list3 = await listAccounts();
  let refusalNext = null;
  try {
    const rows = readCallRowsSync();
    const now = nowMs();
    const all = list3;
    list3 = all.filter((account) => {
      const key = tokenAccountKey(account);
      const until = refusedUntil(
        rows,
        key,
        resolved.region,
        resolved.upstreamModel,
        now,
        cfg.cnFlashEstimate === true,
        cfg.aiFlashEstimate === true
      );
      if (until && until > now && (refusalNext === null || until < refusalNext)) refusalNext = until;
      return !(until && until > now);
    });
  } catch {
  }
  const pool = getPool(list3, cfg);
  const sticky = cfg.sessionSticky !== false;
  const request = {
    region: resolved.region,
    model: resolved.requested,
    ...sticky && conversationId ? { conversationId } : {}
  };
  const candidates = pool.candidates(request);
  if (sticky && conversationId) persistSticky(pool);
  for (const account of candidates) remindQuota(account, cfg);
  const nextAvailableAt = pool.nextAvailableAt(request) ?? refusalNext;
  return { pool, candidates, nextAvailableAt };
}
function sendFreeOnlyReject(res, path7, model, unknown) {
  const status = unknown ? 503 : 404;
  const code = unknown ? "free_only_unknown" : "model_not_found";
  const message = unknown ? `WorkBuddy \u6A21\u578B\u76EE\u5F55\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\uFF0C\u65E0\u6CD5\u5224\u65AD ${model} \u662F\u5426\u514D\u8D39\uFF1B\u300C\u4EC5\u514D\u8D39\u6A21\u578B\u300D\u5F00\u542F\u65F6\u4E0D\u53D1\u9001\u8BF7\u6C42` : `\u6A21\u578B ${model} \u5728\u300C\u4EC5\u514D\u8D39\u6A21\u578B\u300D\u5F00\u542F\u65F6\u4E0D\u53EF\u7528\uFF1AWorkBuddy \u4F1A\u6536\u53D6\u79EF\u5206\uFF1B\u53EF\u5728\u8BBE\u7F6E\u4E2D\u5173\u95ED\u300C\u4EC5\u514D\u8D39\u6A21\u578B\u300D`;
  if (path7.startsWith("/v1/messages")) sendAnthropicError(res, status, message, "invalid_request_error");
  else sendOpenAiError(res, status, message, "invalid_request_error", code);
}
async function freeOnlyReject(res, path7, region, model, cfg) {
  if (!cfg.freeOnly) return false;
  let list3 = [];
  try {
    list3 = await listAccounts();
  } catch {
    list3 = [];
  }
  const loaded = await loadCatalog({
    accounts: list3,
    regions: [region],
    ...runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {},
    now: nowMs()
  });
  if (loaded.sources[region] !== "live") {
    sendFreeOnlyReject(res, path7, model, true);
    return true;
  }
  const found = loaded.models.find((item) => item.region === region && item.id === model);
  if (!found || found.free !== true) {
    if (!found && isModelOffline(region, model, nowMs())) {
      const message = `\u6A21\u578B ${model} \u5DF2\u5728 WorkBuddy \u4E0B\u7EBF\uFF0811166\uFF09\uFF0C\u4E0A\u6E38\u6A21\u578B\u5217\u8868\u53EF\u80FD\u4ECD\u5217\u51FA\u5B83\uFF1B\u8BF7\u66F4\u6362\u6A21\u578B`;
      if (path7.startsWith("/v1/messages")) sendAnthropicError(res, 404, message, "invalid_request_error");
      else sendOpenAiError(res, 404, message, "invalid_request_error", "model_not_found");
      return true;
    }
    sendFreeOnlyReject(res, path7, model, false);
    return true;
  }
  return false;
}
function logHiddenRefusal(callInfo, failure) {
  push({
    kind: callInfo.kind,
    model: callInfo.model,
    stream: callInfo.stream,
    status: failure.status,
    ms: Date.now() - callInfo.startedAt,
    ttftMs: 0,
    switches: callInfo.switches,
    account: callInfo.account,
    ...callInfo.accountKey ? { accountKey: callInfo.accountKey } : {},
    ...callInfo.region ? { region: callInfo.region } : {},
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    error: failure.normalized.message
  });
}
function sendNoCandidates(res, path7, resolved, selection) {
  const now = nowMs();
  if (selection.nextAvailableAt && selection.nextAvailableAt > now) {
    const retryAfter = Math.max(1, Math.ceil((selection.nextAvailableAt - now) / 1e3));
    const message2 = `WorkBuddy\uFF1A\u8BE5\u6A21\u578B\u6B63\u5728\u51B7\u5374\uFF0C${retryAfter} \u79D2\u540E\u81EA\u52A8\u6062\u590D\uFF1B\u5176\u4ED6\u6A21\u578B\u4E0D\u53D7\u5F71\u54CD`;
    if (path7.startsWith("/v1/messages")) {
      sendAnthropicError(res, 429, message2, "rate_limit_error", { "Retry-After": String(retryAfter) });
    } else {
      sendOpenAiError(res, 429, message2, "rate_limit_error", "rate_limit_exceeded", {
        "Retry-After": String(retryAfter)
      });
    }
    return;
  }
  const message = `WorkBuddy\uFF1A\u533A\u57DF ${resolved.region} \u6CA1\u6709\u53EF\u7528\u8D26\u53F7\uFF08region_unavailable\uFF09`;
  if (path7.startsWith("/v1/messages")) sendAnthropicError(res, 503, message, "api_error");
  else sendOpenAiError(res, 503, message, "upstream_error", "region_unavailable");
}
async function postUpstream(url, headers, body, clientSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(clientSignal.reason ?? new Error("\u5BA2\u6237\u7AEF\u5DF2\u65AD\u5F00"));
  if (clientSignal.aborted) controller.abort(clientSignal.reason ?? new Error("\u5BA2\u6237\u7AEF\u5DF2\u65AD\u5F00"));
  else clientSignal.addEventListener("abort", onAbort, { once: true });
  const timer2 = setTimeout(() => controller.abort(new Error("\u4E0A\u6E38\u9996\u5B57\u8282\u8D85\u65F6\uFF08300 \u79D2\uFF09")), FIRST_BYTE_TIMEOUT_MS);
  const fetchImpl = runtimeOptions.fetchImpl ?? keepAliveFetch;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      idleTimeoutMs: BODY_IDLE_TIMEOUT_MS
    });
    clearTimeout(timer2);
    return {
      response,
      dispose: () => {
        clearTimeout(timer2);
        clientSignal.removeEventListener("abort", onAbort);
      }
    };
  } catch (error) {
    clearTimeout(timer2);
    clientSignal.removeEventListener("abort", onAbort);
    throw error;
  }
}
async function readFailure(response, model = "") {
  const text = await response.text().catch(() => "");
  const normalized = classifyWorkbuddyError(response.status, text, response.headers, model);
  return { status: response.status, text, normalized, headers: response.headers };
}
function failureFromError(error, status = 502) {
  const message = error instanceof Error ? error.message : String(error);
  return { status, text: message, normalized: classifyWorkbuddyError(status, message), headers: new Headers() };
}
async function savedNewerAccount(account) {
  try {
    const { accounts: list3 } = await listAccountsBestEffort();
    const same = list3.find((item) => item.credentialRef === account.credentialRef) ?? list3.find(
      (item) => item.region === account.region && item.uid === account.uid && (item.enterpriseId ?? "") === (account.enterpriseId ?? "")
    );
    if (same && same.access && same.access !== account.access) return same;
  } catch {
  }
  return null;
}
async function markInvalidIfNeeded(account, normalized) {
  if (!normalized.loginExpired) return;
  await markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef }).catch(() => {
  });
}
function headerValueOf(req, name) {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) return String(value[0] ?? "");
  return typeof value === "string" ? value : "";
}
async function streamChatResponse(args) {
  const { res, response, requestedModel, clientStream, callInfo, isClientAborted, dispose } = args;
  const contentType = response.headers.get("content-type") || "";
  if (!/event-stream/i.test(contentType)) {
    const text = await response.text().catch(() => "");
    dispose();
    let parsed = null;
    try {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      sendOpenAiError(res, 502, "\u4E0A\u6E38\u8FD4\u56DE\u4E86\u65E0\u6CD5\u89E3\u6790\u7684\u54CD\u5E94", "upstream_error");
      return;
    }
    if (parsed.usage && typeof parsed.usage === "object") {
      applyUsage(callInfo, usageNumbers(parsed.usage));
    }
    if (clientStream) {
      if (!res.destroyed) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*"
        });
        res.write(`data: ${JSON.stringify(parsed)}

`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      return;
    }
    sendJson(res, 200, parsed);
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    dispose();
    sendOpenAiError(res, 502, "\u4E0A\u6E38\u6CA1\u6709\u8FD4\u56DE\u5185\u5BB9", "upstream_error");
    return;
  }
  const processor = createChatStreamProcessor(requestedModel);
  const aggregator = clientStream ? null : createChatAggregator(requestedModel);
  const decoder = new TextDecoder();
  let buffer = "";
  let headersSent = false;
  let emitted = 0;
  const writeHeaders = () => {
    if (headersSent || res.destroyed) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });
    headersSent = true;
  };
  const emitFrames = (frames) => {
    for (const frame of frames) {
      if (frame === "[DONE]") continue;
      if (aggregator) {
        aggregator.push(frame);
        continue;
      }
      if (res.destroyed) continue;
      if (!headersSent) writeHeaders();
      emitted += 1;
      res.write(`data: ${frame}

`);
    }
  };
  try {
    for (; ; ) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (!callInfo.ttftMs) callInfo.ttftMs = Date.now() - callInfo.startedAt;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        emitFrames(processor.feed(line));
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) emitFrames(processor.feed(buffer));
  } catch (error) {
    dispose();
    if (isClientAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, error instanceof Error ? error.message : "\u4E0A\u6E38\u6D41\u8BFB\u53D6\u5931\u8D25", "upstream_error");
    } else if (!res.writableEnded) {
      try {
        res.write(`data: ${errorFrame("\u4E0A\u6E38\u6D41\u8BFB\u53D6\u5931\u8D25")}

`);
        res.write("data: [DONE]\n\n");
        res.end();
      } catch {
      }
    }
    return;
  } finally {
    dispose();
  }
  applyUsage(callInfo, usageNumbers(processor.usage()));
  const streamError = processor.error();
  if (streamError) {
    callInfo.error = streamError.message;
    if (aggregator) {
      sendOpenAiError(res, 502, streamError.message, "upstream_error", streamError.code ?? null);
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, streamError.message, "upstream_error", streamError.code ?? null);
      return;
    }
    try {
      res.write(`data: ${errorFrame(streamError.message, streamError.code)}

`);
      res.write("data: [DONE]\n\n");
      res.end();
    } catch {
    }
    return;
  }
  if (aggregator) {
    if (!aggregator.complete()) {
      sendOpenAiError(res, 502, "\u4E0A\u6E38\u6D41\u88AB\u622A\u65AD\uFF08\u672A\u6536\u5230\u7ED3\u675F\u6807\u8BB0\uFF09", "upstream_error");
      return;
    }
    if (aggregator.isEmpty()) {
      sendOpenAiError(res, 502, "\u4E0A\u6E38\u8FD4\u56DE\u4E86\u7A7A\u5185\u5BB9", "upstream_error");
      return;
    }
    sendJson(res, 200, aggregator.result());
    return;
  }
  if (!headersSent) {
    if (emitted === 0) {
      sendOpenAiError(res, 502, "\u4E0A\u6E38\u6CA1\u6709\u8FD4\u56DE\u4EFB\u4F55\u5185\u5BB9", "upstream_error");
      return;
    }
    writeHeaders();
  }
  if (!res.destroyed) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}
async function passThroughMessagesResponse(args) {
  const { res, response, callInfo, isClientAborted, dispose } = args;
  const contentType = response.headers.get("content-type") || "application/json";
  if (/event-stream/i.test(contentType)) {
    const reader = response.body?.getReader();
    if (!reader) {
      dispose();
      sendAnthropicError(res, 502, "\u4E0A\u6E38\u6CA1\u6709\u8FD4\u56DE\u5185\u5BB9", "api_error");
      return;
    }
    const decoder = new TextDecoder();
    const tracker = createAnthropicUsageTracker();
    let headersSent = false;
    try {
      for (; ; ) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (!callInfo.ttftMs) callInfo.ttftMs = Date.now() - callInfo.startedAt;
        if (!headersSent) {
          if (res.destroyed) break;
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "Access-Control-Allow-Origin": "*"
          });
          headersSent = true;
        }
        tracker.feed(decoder.decode(value, { stream: true }));
        res.write(value);
      }
      const tail = decoder.decode();
      if (tail) tracker.feed(tail);
      applyUsage(callInfo, tracker.numbers());
      if (!headersSent) {
        sendAnthropicError(res, 502, "\u4E0A\u6E38\u6CA1\u6709\u8FD4\u56DE\u4EFB\u4F55\u5185\u5BB9", "api_error");
        return;
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch (error) {
      if (isClientAborted()) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (!headersSent) {
        sendAnthropicError(res, 502, error instanceof Error ? error.message : "\u4E0A\u6E38\u6D41\u8BFB\u53D6\u5931\u8D25", "api_error");
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
        }
      }
    } finally {
      dispose();
    }
    return;
  }
  const text = await response.text().catch(() => "");
  dispose();
  let parsed = null;
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  } catch {
    parsed = null;
  }
  if (parsed?.usage && typeof parsed.usage === "object") {
    applyUsage(callInfo, usageNumbers(parsed.usage));
  }
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(text, "utf8");
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Access-Control-Allow-Origin": "*"
  });
  res.end(body);
}
async function streamChatFromMessagesResponse(args) {
  const { res, response, requestedModel, clientStream, callInfo, isClientAborted, dispose } = args;
  const contentType = response.headers.get("content-type") || "";
  const translator = createMessagesToChatTranslator(requestedModel);
  const aggregator = clientStream ? null : createChatAggregator(requestedModel);
  let headersSent = false;
  const writeHeaders = () => {
    if (headersSent || res.destroyed) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });
    headersSent = true;
  };
  const emit = (frames) => {
    for (const frame of frames) {
      if (frame === "[DONE]") continue;
      if (aggregator) {
        aggregator.push(frame);
        continue;
      }
      if (res.destroyed) continue;
      if (!headersSent) writeHeaders();
      res.write(`data: ${frame}

`);
    }
  };
  if (!/event-stream/i.test(contentType)) {
    const text = await response.text().catch(() => "");
    dispose();
    let parsed = null;
    try {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      sendOpenAiError(res, 502, "\u4E0A\u6E38\u8FD4\u56DE\u4E86\u65E0\u6CD5\u89E3\u6790\u7684\u54CD\u5E94", "upstream_error");
      return;
    }
    if (parsed.error && typeof parsed.error === "object") {
      const error = parsed.error;
      const message = typeof error.message === "string" ? error.message : "\u4E0A\u6E38\u8FD4\u56DE\u9519\u8BEF";
      sendOpenAiError(res, 502, message, "upstream_error", error.type ?? null);
      return;
    }
    if (parsed.usage && typeof parsed.usage === "object") {
      applyUsage(callInfo, usageNumbers(parsed.usage));
    }
    if (clientStream) {
      if (res.destroyed) return;
      writeHeaders();
      for (const frame of translator.framesFromMessage(parsed)) {
        if (frame === "[DONE]") continue;
        res.write(`data: ${frame}

`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    sendJson(res, 200, anthropicMessageToChatCompletion(parsed, requestedModel));
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    dispose();
    sendOpenAiError(res, 502, "\u4E0A\u6E38\u6CA1\u6709\u8FD4\u56DE\u5185\u5BB9", "upstream_error");
    return;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (; ; ) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (!callInfo.ttftMs) callInfo.ttftMs = Date.now() - callInfo.startedAt;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        emit(translator.feedLine(line));
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) emit(translator.feedLine(buffer));
  } catch (error) {
    dispose();
    if (isClientAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, error instanceof Error ? error.message : "\u4E0A\u6E38\u6D41\u8BFB\u53D6\u5931\u8D25", "upstream_error");
    } else if (!res.writableEnded) {
      try {
        res.write(`data: ${errorFrame("\u4E0A\u6E38\u6D41\u8BFB\u53D6\u5931\u8D25")}

`);
        res.write("data: [DONE]\n\n");
        res.end();
      } catch {
      }
    }
    return;
  } finally {
    dispose();
  }
  applyUsage(callInfo, translator.numbers());
  const streamError = translator.error();
  if (streamError) {
    callInfo.error = streamError.message;
    if (aggregator) {
      sendOpenAiError(res, 502, streamError.message, "upstream_error", streamError.code ?? null);
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, streamError.message, "upstream_error", streamError.code ?? null);
      return;
    }
    try {
      res.write(`data: ${errorFrame(streamError.message, streamError.code)}

`);
      res.write("data: [DONE]\n\n");
      res.end();
    } catch {
    }
    return;
  }
  if (aggregator) {
    if (!translator.finished()) {
      sendOpenAiError(res, 502, "\u4E0A\u6E38\u6D41\u88AB\u622A\u65AD\uFF08\u672A\u6536\u5230\u7ED3\u675F\u6807\u8BB0\uFF09", "upstream_error");
      return;
    }
    if (aggregator.isEmpty()) {
      sendOpenAiError(res, 502, "\u4E0A\u6E38\u8FD4\u56DE\u4E86\u7A7A\u5185\u5BB9", "upstream_error");
      return;
    }
    sendJson(res, 200, aggregator.result());
    return;
  }
  if (!headersSent) {
    sendOpenAiError(res, 502, "\u4E0A\u6E38\u6CA1\u6709\u8FD4\u56DE\u4EFB\u4F55\u5185\u5BB9", "upstream_error");
    return;
  }
  if (!res.destroyed) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}
async function handleChat(req, res) {
  const cfg = readConfig();
  const abortController = new AbortController();
  let clientAborted = false;
  const callInfo = {
    kind: "chat",
    model: "",
    stream: false,
    switches: 0,
    account: "",
    accountKey: "",
    region: "",
    inputTokens: null,
    outputTokens: null,
    cacheRead: null,
    ttftMs: 0,
    startedAt: Date.now(),
    error: ""
  };
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      abortController.abort();
    }
  });
  setupCallLogging(res, callInfo, () => clientAborted);
  if (!authorized(req, cfg)) {
    return sendOpenAiError(res, 401, AUTH_ERROR_MESSAGE, "authentication_error");
  }
  let rawBody;
  try {
    rawBody = await readBody(req);
  } catch (error) {
    const code = error.code;
    const status = code === "BODY_TOO_LARGE" ? 413 : code === "REQUEST_ABORTED" ? 499 : 400;
    callInfo.error = error.message || "\u8BF7\u6C42\u8BFB\u53D6\u5931\u8D25";
    if (status === 413) {
      res.on("finish", () => req.destroy());
      sendOpenAiError(res, status, callInfo.error, "invalid_request_error", null, { Connection: "close" });
      return;
    }
    return sendOpenAiError(res, status, callInfo.error, "invalid_request_error");
  }
  let payload;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
    payload = parsed;
  } catch {
    return sendOpenAiError(res, 400, "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON", "invalid_request_error");
  }
  const requestedModel = typeof payload.model === "string" ? payload.model.trim() : "";
  callInfo.model = requestedModel;
  callInfo.stream = payload.stream === true;
  if (!requestedModel) return sendOpenAiError(res, 400, "\u7F3A\u5C11 model", "invalid_request_error");
  const resolved = resolveModel(requestedModel);
  callInfo.region = resolved.region;
  if (isModelDisabled(cfg, resolved.requested)) {
    return sendOpenAiError(
      res,
      404,
      `\u6A21\u578B ${resolved.requested} \u5DF2\u5728\u63D2\u4EF6\u9875\u505C\u7528\uFF0C\u8BF7\u5728\u6A21\u578B\u5217\u8868\u91CD\u65B0\u542F\u7528`,
      "invalid_request_error",
      "model_not_found"
    );
  }
  const nativeViaChat = isNativeMessagesModel(resolved.region, resolved.upstreamModel);
  if (await freeOnlyReject(res, "/v1/chat/completions", resolved.region, resolved.upstreamModel, cfg)) return;
  const preparedBody = nativeViaChat ? buildMessagesBodyFromChat(payload, resolved.upstreamModel) : prepareChatRequest(payload, resolved.upstreamModel, resolved.info?.defaultEffort);
  const conversationId = conversationIdFrom(req.headers, payload);
  let selection;
  try {
    selection = await selectCandidates(resolved, conversationId, cfg);
  } catch (error) {
    return sendOpenAiError(res, 500, error instanceof Error ? error.message : "\u8BFB\u53D6\u8D26\u53F7\u5931\u8D25", "proxy_error");
  }
  if (selection.candidates.length === 0) {
    return sendNoCandidates(res, "/v1/chat/completions", resolved, selection);
  }
  const deps = tokenDeps();
  const regionCfg = getRegion(resolved.region);
  let lastFailure = null;
  for (let index = 0; index < selection.candidates.length; index += 1) {
    if (clientAborted) return;
    if (index > 0) callInfo.switches += 1;
    let account = selection.candidates[index];
    callInfo.account = account.uid.slice(-4);
    callInfo.accountKey = tokenAccountKey(account);
    let release = null;
    try {
      release = await acquire(tokenAccountKey(account), {
        signal: abortController.signal,
        timeoutMs: 3e4
      });
    } catch (error) {
      if (clientAborted) return;
      lastFailure = failureFromError(new Error("\u8BE5\u8D26\u53F7\u4ECD\u5728\u5904\u7406\u4E0A\u4E00\u6761\u8BF7\u6C42"), 429);
      continue;
    }
    try {
      try {
        const fresh = await ensureFreshToken(account, deps);
        account = { ...account, ...fresh.account };
      } catch (error) {
        if (error instanceof SignInExpiredError) {
          await markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef }).catch(() => {
          });
        }
        lastFailure = failureFromError(error, 401);
        continue;
      }
      let authRetried = false;
      for (; ; ) {
        if (clientAborted) return;
        const signIn = toSignIn2(account);
        const headers = buildUpstreamHeaders(regionCfg, account, payload, conversationId);
        if (nativeViaChat) {
          headers["anthropic-version"] = headerValueOf(req, "anthropic-version") || "2023-06-01";
          const beta = headerValueOf(req, "anthropic-beta");
          if (beta) headers["anthropic-beta"] = beta;
        }
        const url = endpointOf(regionCfg, signIn) + (nativeViaChat ? "/v1/messages" : "/v2/chat/completions");
        let posted;
        try {
          posted = await postUpstream(url, headers, preparedBody, abortController.signal);
        } catch (error) {
          if (clientAborted) return;
          selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          lastFailure = failureFromError(error, 502);
          break;
        }
        const response = posted.response;
        if (response.status === 401 && !authRetried) {
          const text = await response.text().catch(() => "");
          posted.dispose();
          if (isBareUnauthorized(401, text, response.headers)) {
            const newer = account.refresh ? await savedNewerAccount(account) : null;
            if (newer) {
              account = newer;
              authRetried = true;
              continue;
            }
            const bare = classifyWorkbuddyError(401, text, response.headers);
            lastFailure = { status: 401, text, normalized: bare, headers: response.headers };
            break;
          }
          let refreshed = null;
          try {
            refreshed = await refreshAfterUnauthorized(account, deps, { alreadyLocked: true });
          } catch (error) {
            if (error instanceof SignInExpiredError) {
              await markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef }).catch(() => {
              });
            }
          }
          if (refreshed && (refreshed.access !== account.access || refreshed.refresh !== account.refresh)) {
            account = { ...account, ...refreshed };
            authRetried = true;
            continue;
          }
          const normalized = classifyWorkbuddyError(401, text, response.headers);
          await markInvalidIfNeeded(account, normalized);
          lastFailure = { status: 401, text, normalized, headers: response.headers };
          break;
        }
        if (response.status >= 400) {
          const failure = await readFailure(response, resolved.upstreamModel);
          posted.dispose();
          if (failure.normalized.kind === "offline") {
            if (failure.normalized.offline) markModelOffline(resolved.region, failure.normalized.offline.id, nowMs());
            callInfo.error = failure.normalized.message;
            return sendNormalizedError(res, "/v1/chat/completions", failure.normalized);
          }
          invalidateQuotaCache(tokenAccountKey(account));
          if (failure.status === 403) selection.pool.excludeModel(account, resolved.requested);
          else if (failure.status === 429) {
            selection.pool.markModelCooldown(account, resolved.requested, failure.normalized.resetAt);
          } else if (failure.status >= 500) {
            selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          } else if (failure.normalized.kind === "exhausted") {
            selection.pool.markAccountCooldown(account, EXHAUSTED_COOLDOWN_MS);
          }
          remindQuota(account, cfg);
          await markInvalidIfNeeded(account, failure.normalized);
          lastFailure = failure;
          if (failure.status === 401 || failure.status === 403 || failure.status === 429 || failure.status >= 500 || failure.normalized.kind === "exhausted") {
            if (failure.status === 429 && index < selection.candidates.length - 1) {
              logHiddenRefusal(callInfo, failure);
            }
            break;
          }
          callInfo.error = failure.normalized.message;
          return sendNormalizedError(res, "/v1/chat/completions", failure.normalized);
        }
        clearModelOffline(resolved.region, resolved.upstreamModel);
        let totalTimer = null;
        if (!callInfo.stream) {
          totalTimer = setTimeout(
            () => abortController.abort(new Error("\u975E\u6D41\u5F0F\u805A\u5408\u8D85\u65F6")),
            NON_STREAM_TOTAL_TIMEOUT_MS
          );
        }
        try {
          const streamArgs = {
            res,
            response,
            requestedModel: resolved.requested,
            clientStream: callInfo.stream,
            callInfo,
            isClientAborted: () => clientAborted,
            dispose: posted.dispose
          };
          if (nativeViaChat) await streamChatFromMessagesResponse(streamArgs);
          else await streamChatResponse(streamArgs);
        } catch (error) {
          posted.dispose();
          if (!res.headersSent) {
            sendOpenAiError(res, 502, error instanceof Error ? error.message : "\u54CD\u5E94\u8F6C\u53D1\u5931\u8D25", "upstream_error");
          } else if (!res.writableEnded) {
            res.end();
          }
        } finally {
          if (totalTimer) clearTimeout(totalTimer);
        }
        return;
      }
    } finally {
      if (release) release();
    }
  }
  if (clientAborted) return;
  if (lastFailure) {
    callInfo.error = lastFailure.normalized.message;
    return sendNormalizedError(res, "/v1/chat/completions", lastFailure.normalized);
  }
  return sendOpenAiError(
    res,
    503,
    `WorkBuddy\uFF1A\u533A\u57DF ${resolved.region} \u6CA1\u6709\u53EF\u7528\u8D26\u53F7\uFF08region_unavailable\uFF09`,
    "upstream_error",
    "region_unavailable"
  );
}
async function handleMessages(req, res) {
  const cfg = readConfig();
  const abortController = new AbortController();
  let clientAborted = false;
  const callInfo = {
    kind: "messages",
    model: "",
    stream: false,
    switches: 0,
    account: "",
    accountKey: "",
    region: "",
    inputTokens: null,
    outputTokens: null,
    cacheRead: null,
    ttftMs: 0,
    startedAt: Date.now(),
    error: ""
  };
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      abortController.abort();
    }
  });
  setupCallLogging(res, callInfo, () => clientAborted);
  if (!authorized(req, cfg)) {
    return sendAnthropicError(res, 401, AUTH_ERROR_MESSAGE, "authentication_error");
  }
  let rawBody;
  try {
    rawBody = await readBody(req);
  } catch (error) {
    const code = error.code;
    const status = code === "BODY_TOO_LARGE" ? 413 : code === "REQUEST_ABORTED" ? 499 : 400;
    callInfo.error = error.message || "\u8BF7\u6C42\u8BFB\u53D6\u5931\u8D25";
    if (status === 413) {
      res.on("finish", () => req.destroy());
      sendAnthropicError(res, status, callInfo.error, "invalid_request_error", { Connection: "close" });
      return;
    }
    return sendAnthropicError(res, status, callInfo.error, "invalid_request_error");
  }
  const prepared = prepareMessagesBody(rawBody);
  if (!prepared.parsed) {
    return sendAnthropicError(res, 400, "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON", "invalid_request_error");
  }
  const payload = prepared.parsed;
  const requestedModel = typeof payload.model === "string" ? payload.model.trim() : "";
  callInfo.model = requestedModel;
  callInfo.stream = payload.stream === true;
  if (!requestedModel) return sendAnthropicError(res, 400, "\u7F3A\u5C11 model", "invalid_request_error");
  const resolved = resolveModel(requestedModel);
  callInfo.region = resolved.region;
  if (isModelDisabled(cfg, resolved.requested)) {
    return sendAnthropicError(
      res,
      404,
      `\u6A21\u578B ${resolved.requested} \u5DF2\u5728\u63D2\u4EF6\u9875\u505C\u7528\uFF0C\u8BF7\u5728\u6A21\u578B\u5217\u8868\u91CD\u65B0\u542F\u7528`,
      "not_found_error"
    );
  }
  if (!isNativeMessagesModel(resolved.region, resolved.upstreamModel)) {
    return sendAnthropicError(
      res,
      400,
      `\u6A21\u578B ${requestedModel} \u4E0D\u652F\u6301 /v1/messages\uFF0C\u8BF7\u6539\u7528 /v1/chat/completions \u8C03\u7528`,
      "invalid_request_error"
    );
  }
  if (await freeOnlyReject(res, "/v1/messages", resolved.region, resolved.upstreamModel, cfg)) return;
  const conversationId = conversationIdFrom(req.headers, payload);
  let selection;
  try {
    selection = await selectCandidates(resolved, conversationId, cfg);
  } catch (error) {
    return sendAnthropicError(res, 500, error instanceof Error ? error.message : "\u8BFB\u53D6\u8D26\u53F7\u5931\u8D25", "api_error");
  }
  if (selection.candidates.length === 0) {
    return sendNoCandidates(res, "/v1/messages", resolved, selection);
  }
  const deps = tokenDeps();
  const regionCfg = getRegion(resolved.region);
  const anthropicBeta = headerValueOf(req, "anthropic-beta");
  const anthropicVersion = headerValueOf(req, "anthropic-version") || "2023-06-01";
  let lastFailure = null;
  for (let index = 0; index < selection.candidates.length; index += 1) {
    if (clientAborted) return;
    if (index > 0) callInfo.switches += 1;
    let account = selection.candidates[index];
    callInfo.account = account.uid.slice(-4);
    callInfo.accountKey = tokenAccountKey(account);
    let release = null;
    try {
      release = await acquire(tokenAccountKey(account), {
        signal: abortController.signal,
        timeoutMs: 3e4
      });
    } catch (error) {
      if (clientAborted) return;
      lastFailure = failureFromError(new Error("\u8BE5\u8D26\u53F7\u4ECD\u5728\u5904\u7406\u4E0A\u4E00\u6761\u8BF7\u6C42"), 429);
      continue;
    }
    try {
      try {
        const fresh = await ensureFreshToken(account, deps);
        account = { ...account, ...fresh.account };
      } catch (error) {
        if (error instanceof SignInExpiredError) {
          await markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef }).catch(() => {
          });
        }
        lastFailure = failureFromError(error, 401);
        continue;
      }
      let authRetried = false;
      let retriedThinking = false;
      let currentBody = prepared.body;
      for (; ; ) {
        if (clientAborted) return;
        const signIn = toSignIn2(account);
        const headers = buildUpstreamHeaders(regionCfg, account, payload, conversationId);
        headers["anthropic-version"] = anthropicVersion;
        if (anthropicBeta) headers["anthropic-beta"] = anthropicBeta;
        const url = endpointOf(regionCfg, signIn) + "/v1/messages";
        let posted;
        try {
          posted = await postUpstream(url, headers, currentBody, abortController.signal);
        } catch (error) {
          if (clientAborted) return;
          selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          lastFailure = failureFromError(error, 502);
          break;
        }
        const response = posted.response;
        if (response.status === 401 && !authRetried) {
          const text = await response.text().catch(() => "");
          posted.dispose();
          if (isBareUnauthorized(401, text, response.headers)) {
            const newer = account.refresh ? await savedNewerAccount(account) : null;
            if (newer) {
              account = newer;
              authRetried = true;
              continue;
            }
            const bare = classifyWorkbuddyError(401, text, response.headers);
            lastFailure = { status: 401, text, normalized: bare, headers: response.headers };
            break;
          }
          let refreshed = null;
          try {
            refreshed = await refreshAfterUnauthorized(account, deps, { alreadyLocked: true });
          } catch (error) {
            if (error instanceof SignInExpiredError) {
              await markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef }).catch(() => {
              });
            }
          }
          if (refreshed && (refreshed.access !== account.access || refreshed.refresh !== account.refresh)) {
            account = { ...account, ...refreshed };
            authRetried = true;
            continue;
          }
          const normalized = classifyWorkbuddyError(401, text, response.headers);
          await markInvalidIfNeeded(account, normalized);
          lastFailure = { status: 401, text, normalized, headers: response.headers };
          break;
        }
        if (response.status >= 400) {
          const failure = await readFailure(response, resolved.upstreamModel);
          posted.dispose();
          if (failure.status === 400 && failure.normalized.kind === "bad_signature" && !retriedThinking) {
            const stripped = stripAllThinking(currentBody);
            if (stripped) {
              currentBody = stripped;
              retriedThinking = true;
              continue;
            }
          }
          if (failure.normalized.kind === "offline") {
            if (failure.normalized.offline) markModelOffline(resolved.region, failure.normalized.offline.id, nowMs());
            callInfo.error = failure.normalized.message;
            return sendNormalizedError(res, "/v1/messages", failure.normalized);
          }
          invalidateQuotaCache(tokenAccountKey(account));
          if (failure.status === 403) selection.pool.excludeModel(account, resolved.requested);
          else if (failure.status === 429) {
            selection.pool.markModelCooldown(account, resolved.requested, failure.normalized.resetAt);
          } else if (failure.status >= 500) {
            selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          } else if (failure.normalized.kind === "exhausted") {
            selection.pool.markAccountCooldown(account, EXHAUSTED_COOLDOWN_MS);
          }
          remindQuota(account, cfg);
          await markInvalidIfNeeded(account, failure.normalized);
          lastFailure = failure;
          if (failure.status === 401 || failure.status === 403 || failure.status === 429 || failure.status >= 500 || failure.normalized.kind === "exhausted") {
            if (failure.status === 429 && index < selection.candidates.length - 1) {
              logHiddenRefusal(callInfo, failure);
            }
            break;
          }
          callInfo.error = failure.normalized.message;
          return sendNormalizedError(res, "/v1/messages", failure.normalized);
        }
        clearModelOffline(resolved.region, resolved.upstreamModel);
        try {
          await passThroughMessagesResponse({
            res,
            response,
            callInfo,
            isClientAborted: () => clientAborted,
            dispose: posted.dispose
          });
        } catch (error) {
          posted.dispose();
          if (!res.headersSent) {
            sendAnthropicError(res, 502, error instanceof Error ? error.message : "\u54CD\u5E94\u8F6C\u53D1\u5931\u8D25", "api_error");
          } else if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }
    } finally {
      if (release) release();
    }
  }
  if (clientAborted) return;
  if (lastFailure) {
    callInfo.error = lastFailure.normalized.message;
    return sendNormalizedError(res, "/v1/messages", lastFailure.normalized);
  }
  return sendAnthropicError(
    res,
    503,
    `WorkBuddy\uFF1A\u533A\u57DF ${resolved.region} \u6CA1\u6709\u53EF\u7528\u8D26\u53F7\uFF08region_unavailable\uFF09`,
    "api_error"
  );
}
async function handleModels(req, res) {
  const cfg = readConfig();
  if (!authorized(req, cfg)) return sendOpenAiError(res, 401, AUTH_ERROR_MESSAGE, "authentication_error");
  let list3 = [];
  try {
    list3 = await listAccounts();
  } catch {
    list3 = [];
  }
  const loaded = await loadCatalog({
    accounts: list3,
    ...runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {},
    now: nowMs()
  });
  sendJson(res, 200, {
    object: "list",
    data: catalogModelObjects(loaded.models, cfg.freeOnly === true).filter(
      (item) => !isModelDisabled(cfg, String(item.id ?? ""))
    ),
    as_of: CATALOG_AS_OF
  });
}
async function handleMe(req, res) {
  const cfg = readConfig();
  if (!authorized(req, cfg)) return sendOpenAiError(res, 401, AUTH_ERROR_MESSAGE, "authentication_error");
  let list3 = [];
  try {
    list3 = await listAccounts();
  } catch (error) {
    return sendOpenAiError(res, 500, error instanceof Error ? error.message : "\u8BFB\u53D6\u8D26\u53F7\u5931\u8D25", "proxy_error");
  }
  const quotaByKey = /* @__PURE__ */ new Map();
  const rows = readCallRowsSync();
  await Promise.all(
    list3.map(async (account) => {
      const key = tokenAccountKey(account);
      try {
        quotaByKey.set(
          key,
          await fetchQuota(account, {
            ...runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {},
            now: nowMs(),
            cnFlashEstimate: cfg.cnFlashEstimate === true,
            aiFlashEstimate: cfg.aiFlashEstimate === true,
            tokenDeps: tokenDeps(),
            rows,
            ...runtimeOptions.log ? { log: runtimeOptions.log } : {}
          })
        );
      } catch (error) {
        quotaByKey.set(key, {
          plan: "",
          windows: [],
          fetchedAt: nowMs(),
          signIn: "kept",
          error: error instanceof Error ? error.message : String(error)
        });
      }
    })
  );
  sendJson(res, 200, {
    object: "proxy.me",
    accounts: list3.map((account) => ({
      uidSuffix: account.uid.slice(-4),
      name: account.name,
      nickname: account.nickname,
      region: account.region,
      kind: account.kind,
      enabled: account.enabled,
      invalid: account.invalidAt > 0 || isAccountInvalid(account),
      expiresAt: account.expiresAt,
      quota: quotaByKey.get(tokenAccountKey(account))
    })),
    listenPort,
    uptime: Math.floor(process.uptime())
  });
}
async function handleHealth(_req, res) {
  let total = 0;
  let available = 0;
  try {
    const list3 = await listAccounts();
    total = list3.length;
    available = list3.filter(
      (account) => account.enabled !== false && !(account.invalidAt > 0) && !isAccountInvalid(account)
    ).length;
  } catch {
    total = 0;
    available = 0;
  }
  sendJson(res, 200, {
    ok: true,
    service: "workbuddy-gateway",
    version: pluginVersion(),
    running: true,
    port: listenPort,
    pid: process.pid,
    accounts: total,
    available
  });
}
async function handleCountTokens(req, res) {
  const cfg = readConfig();
  if (!authorized(req, cfg)) return sendAnthropicError(res, 401, AUTH_ERROR_MESSAGE, "authentication_error");
  sendAnthropicError(res, 404, "count_tokens \u672A\u63D0\u4F9B\uFF0C\u7531\u5BBF\u4E3B\u672C\u5730\u4F30\u7B97", "not_found_error");
}
async function handleRequest(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key, anthropic-beta, anthropic-version"
    });
    res.end();
    return;
  }
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const path7 = url.pathname;
  if (req.method === "GET" && (path7 === "/health" || path7 === "/")) return handleHealth(req, res);
  if (req.method === "GET" && path7 === "/v1/models") return handleModels(req, res);
  if (req.method === "GET" && path7 === "/v1/me") return handleMe(req, res);
  if (req.method === "POST" && path7 === "/v1/chat/completions") return handleChat(req, res);
  if (req.method === "POST" && path7 === "/v1/messages") return handleMessages(req, res);
  if (req.method === "POST" && path7 === "/v1/messages/count_tokens") return handleCountTokens(req, res);
  if (path7.startsWith("/v1/messages")) {
    return sendAnthropicError(res, 404, `\u672A\u77E5\u8DEF\u7531 ${req.method} ${path7}`, "not_found_error");
  }
  return sendOpenAiError(res, 404, `\u672A\u77E5\u8DEF\u7531 ${req.method} ${path7}`, "not_found_error", "not_found");
}

// src/core/checkin.ts
var checkin_exports = {};
__export(checkin_exports, {
  beijingDay: () => beijingDay2,
  checkin: () => checkin,
  checkinMany: () => checkinMany,
  checkinRefused: () => checkinRefused,
  nextBeijingMidnight: () => nextBeijingMidnight
});
var STATUS_PATH = "/v2/billing/meter/checkin-activity-status";
var CLAIM_PATH = "/v2/billing/meter/daily-checkin";
var CHECKIN_BLOCKED = /blocked for security/i;
var CHECKIN_VERSION_REFUSED = 410105;
function beijingDay2(ms) {
  return new Date(ms + 8 * 36e5).toISOString().slice(0, 10);
}
function nextBeijingMidnight(ms) {
  const day = 24 * 36e5;
  const zone = 8 * 36e5;
  return (Math.floor((ms + zone) / day) + 1) * day - zone;
}
function checkinRefused(error, now = Date.now()) {
  const out = { outcome: "failed", message: error.message };
  if (CHECKIN_BLOCKED.test(error.message) || error.code === CHECKIN_VERSION_REFUSED) {
    out.until = nextBeijingMidnight(now);
  }
  return out;
}
function isRecord5(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function tokenAccountOf2(account) {
  return {
    uid: account.uid,
    region: account.region,
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {},
    access: account.access,
    refresh: account.refresh ?? "",
    expiresAt: account.expiresAt ?? 0,
    ...account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {},
    domain: account.domain ?? "",
    tokenType: account.tokenType ?? "",
    source: account.kind === "api_key" ? "key" : "oauth",
    ...account.key ? { key: account.key } : {}
  };
}
function applyTokens(account, next) {
  return {
    ...account,
    access: next.access,
    refresh: next.refresh,
    expiresAt: next.expiresAt,
    ...next.refreshExpiresAt ? { refreshExpiresAt: next.refreshExpiresAt } : {},
    domain: next.domain || account.domain,
    tokenType: next.tokenType || account.tokenType
  };
}
function persistResult(key, result, day, now, manual) {
  const state = readState();
  const record = {
    day,
    at: now,
    outcome: result.outcome,
    ...result.credit !== void 0 ? { credit: result.credit } : {},
    ...result.streak !== void 0 ? { streak: result.streak } : {},
    ...result.message ? { message: result.message.slice(0, 300) } : {},
    ...result.until ? { until: result.until } : {},
    ...manual ? { manual: true } : {}
  };
  state.checkin[key] = record;
  const history = (state.checkinHistory ?? []).filter((item) => !(item.key === key && item.day === day));
  state.checkinHistory = [...history, { key, ...record }].slice(-100);
  writeState(state);
  if (result.outcome === "claimed" || result.outcome === "done") invalidateQuotaCache(key);
}
function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}
async function checkin(account, options = {}) {
  const now = options.now ?? Date.now();
  const manual = options.force === true;
  if (account.kind === "api_key") {
    return { outcome: "ineligible", message: "\u7B7E\u5230\u9700\u8981\u767B\u5F55\u8D26\u53F7\uFF0CAPI Key \u4E0D\u652F\u6301" };
  }
  const region = getRegion(account.region);
  const key = tokenAccountKey({
    region: account.region,
    uid: account.uid,
    ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}
  });
  const day = beijingDay2(now);
  const state = readState();
  const kept = state.checkin[key];
  if (!manual && kept) {
    if (kept.day === day && kept.outcome === "inactive") {
      return {
        outcome: "inactive",
        kept: true,
        at: kept.at,
        ...kept.message ? { message: kept.message } : {}
      };
    }
    if (kept.until && kept.until > now && kept.outcome === "failed") {
      return {
        outcome: "failed",
        kept: true,
        at: kept.at,
        until: kept.until,
        ...kept.message ? { message: kept.message } : {}
      };
    }
  }
  const finish = (result) => {
    const record = { ...result, at: now };
    persistResult(key, record, day, now, manual);
    options.log?.(
      "info",
      `${region.name} check-in ${record.outcome}${record.credit !== void 0 ? ` (+${record.credit})` : ""}${record.message ? `: ${record.message}` : ""} (sign-in ${signInTag(account)})`
    );
    return record;
  };
  const deps = options.tokenDeps ?? {
    ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
    now: () => now,
    ...options.log ? { log: options.log } : {}
  };
  let current = tokenAccountOf2(account);
  let active = account;
  try {
    const fresh = await ensureFreshToken(current, deps);
    if (fresh.refreshed) {
      current = fresh.account;
      active = applyTokens(active, current);
    }
  } catch (error) {
    if (error instanceof SignInExpiredError) {
      await markAccountInvalidAt({
        region: account.region,
        uid: account.uid,
        ...account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}
      }).catch(() => {
      });
      return finish({ outcome: "ineligible", message: error.message });
    }
    throw error;
  }
  const requestOptions = { ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}, now };
  const headers = { userAgent: checkinUserAgent(region) };
  let status;
  try {
    status = await meterRequest(region.id, active, STATUS_PATH, {}, requestOptions, headers);
  } catch (error) {
    if (error instanceof MeterError) {
      if (error.code === 1001) return finish({ outcome: "done" });
      if (typeof error.status === "number") {
        return finish(checkinRefused(error, now));
      }
    }
    throw error;
  }
  const statusRecord = isRecord5(status) ? status : {};
  if (!statusRecord.active) return finish({ outcome: "inactive" });
  if (statusRecord.today_checked_in ?? statusRecord.todayCheckedIn) {
    const credit = Number(statusRecord.today_credit ?? statusRecord.daily_credit);
    return finish({ outcome: "done", ...Number.isFinite(credit) && credit > 0 ? { credit } : {} });
  }
  const waits = options.waits ?? [2e3, 4e3];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const got = await meterRequest(region.id, active, CLAIM_PATH, {}, requestOptions, headers);
      const record = isRecord5(got) ? got : {};
      const credit = Number(record.credit);
      const streak = Number(record.streak_days);
      return finish({
        outcome: "claimed",
        ...Number.isFinite(credit) && credit > 0 ? { credit } : {},
        ...Number.isFinite(streak) && streak > 0 ? { streak } : {},
        ...record.message ? { message: String(record.message) } : {}
      });
    } catch (error) {
      if (!(error instanceof MeterError)) throw error;
      if (error.code === 1001) return finish({ outcome: "done" });
      if (error.code === 1002) return finish({ outcome: "ineligible", message: error.message });
      if (error.code === 1003) return finish({ outcome: "inactive", message: error.message });
      if (error.status === 401) {
        try {
          await meterRequest(region.id, active, "/billing/meter/get-user-resource-summary", {}, requestOptions);
        } catch {
          throw error;
        }
        return finish({ outcome: "ineligible", message: `${region.name} \u7684\u7B7E\u5230\u53EA\u63A5\u53D7\u5B98\u65B9\u684C\u9762\u7AEF` });
      }
      if (error.unreadable) return finish({ outcome: "failed", message: `check-in: ${error.message}` });
      const transient = (error.status !== void 0 && error.status >= 500 || error.code === 1e4) && !CHECKIN_BLOCKED.test(error.message);
      if (transient && attempt < waits.length) {
        await sleep(waits[attempt]);
        continue;
      }
      if (typeof error.status === "number") return finish(checkinRefused(error, now));
      throw error;
    }
  }
}
async function checkinMany(items, options = {}) {
  const concurrency = Math.max(1, Math.min(4, options.concurrency ?? 2));
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (; ; ) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      const base = {
        id: item.id,
        name: item.name || String(item.account.uid).slice(-4),
        region: item.account.region
      };
      let result;
      try {
        const out = await checkin(item.account, options);
        result = { ...base, ...out };
      } catch (error) {
        if (error instanceof SignInExpiredError) {
          await markAccountInvalidAt({
            region: item.account.region,
            uid: item.account.uid,
            ...item.account.enterpriseId ? { enterpriseId: item.account.enterpriseId } : {}
          }).catch(() => {
          });
        }
        result = {
          ...base,
          outcome: "failed",
          message: error instanceof Error ? error.message : String(error)
        };
      }
      results[index] = result;
      options.onResult?.(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

// src/core/login.ts
var login_exports = {};
__export(login_exports, {
  cancelActiveLogin: () => cancelActiveLogin,
  cancelLogin: () => cancelLogin,
  pollLoginOnce: () => pollLoginOnce,
  pollLoginSnapshot: () => pollLoginSnapshot,
  refreshLogin: () => refreshLogin,
  resetLoginSessions: () => resetLoginSessions,
  resumePersistedLogin: () => resumePersistedLogin,
  startLogin: () => startLogin
});
import { randomBytes as randomBytes3 } from "node:crypto";

// src/core/system-log.ts
var system_log_exports = {};
__export(system_log_exports, {
  clear: () => clear2,
  list: () => list2,
  push: () => push2,
  reset: () => reset2
});
var MAX_ENTRIES2 = 200;
var ring2 = [];
function push2(level, message) {
  const text = redact(String(message ?? "")).slice(0, 500);
  if (!text) return;
  ring2.push({ t: Date.now(), level, message: text });
  if (ring2.length > MAX_ENTRIES2) ring2.splice(0, ring2.length - MAX_ENTRIES2);
}
function list2() {
  return ring2.slice();
}
function clear2() {
  ring2.length = 0;
}
function reset2() {
  ring2.length = 0;
}

// src/core/account-view.ts
var account_view_exports = {};
__export(account_view_exports, {
  publicAccountView: () => publicAccountView
});
function publicAccountView(account, checkinRecord, collapsed) {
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
    invalid: account.invalidAt > 0 || isAccountInvalid(account),
    expiresAt: account.expiresAt,
    refreshExpiresAt: account.refreshExpiresAt,
    lastLoginAt: account.lastLoginAt,
    order: account.order,
    hasRefresh: !!account.refresh,
    hasKey: !!account.key,
    ...collapsed !== void 0 ? { collapsed } : {},
    ...checkinRecord ? { checkin: checkinRecord } : {}
  };
}

// src/core/login.ts
var POLL_THROTTLE_MS = 500;
var sessions = /* @__PURE__ */ new Map();
var latestId = "";
function snapshot(session) {
  return {
    sessionId: session.id,
    region: session.region,
    status: session.status,
    authUrl: session.authUrl,
    startedAt: session.startedAt,
    expiresAt: session.expiresAt,
    ...session.account ? { account: session.account } : {},
    ...session.error ? { error: session.error } : {}
  };
}
function latestSession() {
  if (!latestId) return null;
  return sessions.get(latestId) ?? null;
}
function sleep2(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}
function persistLogin(session) {
  try {
    const saved = readState();
    saved.login = {
      region: session.region,
      state: session.state,
      authUrl: session.authUrl,
      startedAt: session.startedAt,
      expiresAt: session.expiresAt
    };
    writeState(saved);
  } catch {
  }
}
function clearPersistedLogin() {
  try {
    const saved = readState();
    if (!saved.login) return;
    saved.login = null;
    writeState(saved);
  } catch {
  }
}
function startLoop(id) {
  const loop = async () => {
    for (; ; ) {
      const session = sessions.get(id);
      if (!session || session.status !== "pending") return;
      await pollLoginOnce(id, { force: true });
      if (session.status !== "pending") return;
      await sleep2(session.pollIntervalMs);
    }
  };
  void loop().catch((error) => {
    const session = sessions.get(id);
    if (!session) return;
    session.status = "failed";
    session.error = error instanceof Error ? error.message : String(error);
    clearPersistedLogin();
    push2("error", `\u767B\u5F55\u8F6E\u8BE2\u5F02\u5E38\uFF1A${session.error}`);
  });
}
function createSession(regionId, auth, options) {
  const id = randomBytes3(8).toString("hex");
  const session = {
    id,
    region: regionId,
    state: auth.state,
    authUrl: auth.authUrl,
    status: "pending",
    startedAt: options.startedAt,
    expiresAt: options.expiresAt,
    errors: 0,
    error: "",
    polling: false,
    lastPollAt: 0,
    ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
    now: options.now,
    pollIntervalMs: options.pollIntervalMs,
    ...options.log ? { log: options.log } : {}
  };
  sessions.set(id, session);
  latestId = id;
  while (sessions.size > 5) {
    const oldest = sessions.keys().next().value;
    if (oldest === void 0) break;
    sessions.delete(oldest);
  }
  persistLogin(session);
  return session;
}
function resetLoginSessions() {
  for (const session of sessions.values()) session.status = "cancelled";
  sessions.clear();
  latestId = "";
}
async function startLogin(regionId, options = {}) {
  const previous = latestSession();
  if (previous && previous.status === "pending") {
    previous.status = "cancelled";
    previous.error = "\u5DF2\u5F00\u59CB\u65B0\u7684\u767B\u5F55";
  }
  clearPersistedLogin();
  const region = getRegion(regionId);
  const nowFn = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl;
  const auth = await startAuth(region, {
    ...fetchImpl ? { fetchImpl } : {},
    now: nowFn()
  });
  const now = nowFn();
  const session = createSession(
    regionId,
    auth,
    {
      startedAt: now,
      expiresAt: now + Math.max(1e4, options.timeoutMs ?? 3e5),
      pollIntervalMs: Math.max(10, options.pollIntervalMs ?? 1e3),
      ...fetchImpl ? { fetchImpl } : {},
      now: nowFn,
      ...options.log ? { log: options.log } : {}
    }
  );
  push2("info", `\u5F00\u59CB WorkBuddy \u767B\u5F55\uFF08${region.name}\uFF09`);
  if (options.auto !== false) startLoop(session.id);
  return snapshot(session);
}
function resumePersistedLogin(options = {}) {
  const existing = latestSession();
  if (existing && existing.status === "pending") return snapshot(existing);
  let saved;
  try {
    saved = readState().login;
  } catch {
    saved = null;
  }
  if (!saved) return null;
  const nowFn = options.now ?? (() => Date.now());
  const now = nowFn();
  if (now >= saved.expiresAt) {
    clearPersistedLogin();
    push2("info", "\u6E05\u7406\u5DF2\u8FC7\u671F\u7684\u767B\u5F55\u4F1A\u8BDD");
    return null;
  }
  const session = createSession(saved.region, { state: saved.state, authUrl: saved.authUrl }, {
    startedAt: saved.startedAt,
    expiresAt: saved.expiresAt,
    pollIntervalMs: Math.max(10, options.pollIntervalMs ?? 1e3),
    ...options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
    now: nowFn,
    ...options.log ? { log: options.log } : {}
  });
  push2("info", `\u6062\u590D\u672A\u5B8C\u6210\u7684\u767B\u5F55\uFF08${getRegion(saved.region).name}\uFF09`);
  if (options.auto !== false) startLoop(session.id);
  return snapshot(session);
}
async function pollLoginOnce(sessionId, options = {}) {
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (session.status !== "pending") return snapshot(session);
  if (session.polling) return snapshot(session);
  const nowFn = options.now ?? session.now;
  const now = nowFn();
  if (now >= session.expiresAt) {
    session.status = "failed";
    session.error = "\u767B\u5F55\u8D85\u65F6\uFF0C\u8BF7\u91CD\u65B0\u53D1\u8D77\u6216\u6539\u7528\u7C98\u8D34\u5BFC\u5165";
    clearPersistedLogin();
    push2("warn", `\u767B\u5F55\u8D85\u65F6\uFF08${getRegion(session.region).name}\uFF09`);
    return snapshot(session);
  }
  if (!options.force && now - session.lastPollAt < POLL_THROTTLE_MS) return snapshot(session);
  session.polling = true;
  session.lastPollAt = now;
  try {
    const region = getRegion(session.region);
    const fetchImpl = options.fetchImpl ?? session.fetchImpl;
    const callOptions = {
      ...fetchImpl ? { fetchImpl } : {},
      now
    };
    let token = session.tokenData;
    if (!token) {
      const got = await pollAuthToken(region, session.state, callOptions);
      if (!got) return snapshot(session);
      const access = typeof got.accessToken === "string" ? got.accessToken.trim() : "";
      if (!access) throw new Error(`${region.name} \u6CA1\u6709\u8FD4\u56DE access token`);
      token = got;
      session.tokenData = token;
      push2("info", `\u5DF2\u53D6\u5F97 WorkBuddy \u6388\u6743 token\uFF08${region.name}\uFF09\uFF0C\u6B63\u5728\u8BFB\u53D6\u8D26\u53F7\u4FE1\u606F`);
    }
    const draft = await completeAuth(region, session.state, token, callOptions);
    if (session.status !== "pending") return snapshot(session);
    if (!draft) {
      session.errors = 0;
      return snapshot(session);
    }
    if (!draft.uid) throw new Error(`${region.name} \u6CA1\u6709\u8FD4\u56DE\u8D26\u53F7 uid`);
    const saved = await saveAccount(draft, now);
    session.status = "done";
    session.account = publicAccountView(saved);
    session.error = "";
    session.tokenData = void 0;
    clearPersistedLogin();
    invalidateQuotaCache(tokenAccountKey(saved));
    push2("info", `\u767B\u5F55\u6210\u529F\uFF1A${saved.name || saved.uid.slice(-4)}\uFF08${saved.region}\uFF09`);
    session.log?.("info", `\u767B\u5F55\u6210\u529F\uFF1A${saved.name || saved.uid.slice(-4)}`);
    return snapshot(session);
  } catch (error) {
    session.errors += 1;
    session.error = error instanceof Error ? error.message : String(error);
    push2("warn", `\u767B\u5F55\u8F6E\u8BE2\u5931\u8D25\uFF08${session.errors}\uFF09\uFF1A${session.error}`);
  } finally {
    session.polling = false;
  }
  return snapshot(session);
}
async function refreshLogin(sessionId, options = {}) {
  let session = sessionId ? sessions.get(sessionId) ?? null : latestSession();
  if (!session && !sessionId) {
    const resumed = resumePersistedLogin(options);
    if (!resumed) return null;
    session = sessions.get(resumed.sessionId) ?? null;
  }
  if (!session) return null;
  if (session.status === "pending") return await pollLoginOnce(session.id, options);
  return snapshot(session);
}
function pollLoginSnapshot(sessionId) {
  let session = sessionId ? sessions.get(sessionId) ?? null : latestSession();
  if (!session && !sessionId) {
    const resumed = resumePersistedLogin();
    if (resumed) session = sessions.get(resumed.sessionId) ?? null;
  }
  return session ? snapshot(session) : null;
}
function cancelLogin(sessionId) {
  const session = sessionId ? sessions.get(sessionId) : latestSession();
  if (!session) return null;
  if (session.status === "pending") {
    session.status = "cancelled";
    session.error = "\u5DF2\u53D6\u6D88";
    clearPersistedLogin();
    push2("info", "\u5DF2\u53D6\u6D88 WorkBuddy \u767B\u5F55");
  }
  return snapshot(session);
}
function cancelActiveLogin() {
  const session = latestSession();
  if (!session || session.status !== "pending") return false;
  session.status = "cancelled";
  session.error = "\u5DF2\u53D6\u6D88";
  clearPersistedLogin();
  return true;
}

// src/core/checkin-jobs.ts
var checkin_jobs_exports = {};
__export(checkin_jobs_exports, {
  checkinJobSnapshot: () => checkinJobSnapshot,
  checkinJobSnapshots: () => checkinJobSnapshots,
  resetCheckinJobs: () => resetCheckinJobs,
  startCheckinJob: () => startCheckinJob
});
import { randomBytes as randomBytes4 } from "node:crypto";
var MAX_JOBS = 20;
var jobs = /* @__PURE__ */ new Map();
var runningIds = /* @__PURE__ */ new Set();
function snapshot2(job) {
  return {
    jobId: job.id,
    batch: job.batch,
    ids: job.ids.slice(),
    running: job.running,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    total: job.total,
    completed: job.results.length,
    results: job.results.slice(),
    ...job.error ? { error: job.error } : {}
  };
}
function pruneJobs() {
  for (const job of jobs.values()) {
    if (jobs.size <= MAX_JOBS) return;
    if (job.running) continue;
    jobs.delete(job.id);
  }
}
function startCheckinJob(items, options = {}) {
  const fresh = items.filter((item) => !runningIds.has(item.id));
  if (fresh.length === 0) {
    const running = items.length ? [...jobs.values()].reverse().find((job2) => job2.running && items.some((item) => job2.ids.includes(item.id))) : void 0;
    if (running) return snapshot2(running);
    return {
      jobId: "",
      batch: options.batch === true,
      ids: [],
      running: false,
      startedAt: Date.now(),
      finishedAt: Date.now(),
      total: 0,
      completed: 0,
      results: []
    };
  }
  const job = {
    id: randomBytes4(6).toString("hex"),
    batch: options.batch === true,
    ids: fresh.map((item) => item.id),
    running: true,
    startedAt: Date.now(),
    finishedAt: 0,
    total: fresh.length,
    results: [],
    error: ""
  };
  jobs.set(job.id, job);
  pruneJobs();
  for (const id of job.ids) runningIds.add(id);
  const run = async () => {
    try {
      await checkinMany(fresh, {
        ...options,
        onResult: (result) => {
          job.results.push(result);
        }
      });
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      for (const id of job.ids) runningIds.delete(id);
      job.running = false;
      job.finishedAt = Date.now();
    }
  };
  void run();
  return snapshot2(job);
}
function checkinJobSnapshot(jobId) {
  if (jobId) {
    const job = jobs.get(jobId);
    return job ? snapshot2(job) : null;
  }
  const list3 = [...jobs.values()];
  const latest = list3[list3.length - 1];
  return latest ? snapshot2(latest) : null;
}
function checkinJobSnapshots() {
  return [...jobs.values()].map(snapshot2);
}
function resetCheckinJobs() {
  jobs.clear();
  runningIds.clear();
}

// src/core/instance.ts
var instance_exports = {};
__export(instance_exports, {
  findSiblingProcesses: () => findSiblingProcesses,
  probeGatewayHealth: () => probeGatewayHealth,
  takeOverOccupiedPort: () => takeOverOccupiedPort,
  terminateProcess: () => terminateProcess
});
import fs4 from "node:fs";
import http3 from "node:http";
import path5 from "node:path";
function probeGatewayHealth(port2, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http3.get({ host: "127.0.0.1", port: port2, path: "/health", timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(null);
        return;
      }
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 4096) req.destroy();
      });
      res.on("end", () => {
        try {
          const body = JSON.parse(raw);
          if (body.ok !== true || body.service !== "workbuddy-gateway") {
            finish(null);
            return;
          }
          finish({
            ...typeof body.version === "string" ? { version: body.version } : {},
            ...typeof body.pid === "number" ? { pid: body.pid } : {}
          });
        } catch {
          finish(null);
        }
      });
      res.on("error", () => finish(null));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
  });
}
function readEnviron(pid) {
  try {
    const raw = fs4.readFileSync(`/proc/${pid}/environ`, "utf8");
    const out = {};
    for (const entry of raw.split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  } catch {
    return null;
  }
}
function ancestorPids(pid) {
  const out = /* @__PURE__ */ new Set();
  let current = pid;
  for (let depth = 0; depth < 64; depth += 1) {
    let ppid = 0;
    try {
      const stat = fs4.readFileSync(`/proc/${current}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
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
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function sleep3(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function findSiblingProcesses(dataDir2, pluginId) {
  const targetDir = path5.resolve(dataDir2);
  const found = [];
  const ancestors = ancestorPids(process.pid);
  let entries;
  try {
    entries = fs4.readdirSync("/proc");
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
    if (path5.resolve(envDir) !== targetDir) continue;
    if (!processAlive(pid)) continue;
    found.push(pid);
  }
  return found;
}
async function terminateProcess(pid, graceMs = 2e3) {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return !processAlive(pid);
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await sleep3(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
  }
  await sleep3(100);
  return !processAlive(pid);
}
function isSameInstance(pid, dataDir2, pluginId) {
  if (pid === process.pid) return false;
  const env = readEnviron(pid);
  if (!env) return false;
  const envDir = env.AICODE_DATA_DIR;
  if (!envDir || path5.resolve(envDir) !== path5.resolve(dataDir2)) return false;
  return env.AICODE_PLUGIN_ID === pluginId;
}
async function takeOverOccupiedPort(options) {
  const health = await probeGatewayHealth(options.port);
  if (!health) return { status: "not-ours", pids: [] };
  const version = health.version ? { version: health.version } : {};
  const candidates = typeof health.pid === "number" ? isSameInstance(health.pid, options.dataDir, options.pluginId) ? [health.pid] : [] : findSiblingProcesses(options.dataDir, options.pluginId);
  if (!candidates.length) return { status: "other-instance", pids: [], ...version };
  options.log?.(
    "warn",
    `\u7AEF\u53E3 ${options.port} \u88AB\u540C\u4E00\u63D2\u4EF6\u7684\u65E7\u8FDB\u7A0B\u5360\u7528\uFF08PID ${candidates.join("\u3001")}\uFF0C\u7248\u672C ${health.version ?? "\u672A\u77E5"}\uFF09\uFF0C\u6B63\u5728\u63A5\u7BA1`
  );
  let allGone = true;
  for (const pid of candidates) {
    const gone = await terminateProcess(pid);
    if (!gone) allGone = false;
  }
  if (!allGone) return { status: "failed", pids: candidates, ...version };
  if (await probeGatewayHealth(options.port, 400)) return { status: "failed", pids: candidates, ...version };
  return { status: "taken-over", pids: candidates, ...version };
}

// src/handlers/common.ts
var common_exports = {};
__export(common_exports, {
  accountRef: () => accountRef,
  addApiKeyAccount: () => addApiKeyAccount,
  checkinItemsFor: () => checkinItemsFor,
  credentialBundleForScope: () => credentialBundleForScope,
  credentialTextFor: () => credentialTextFor,
  findAccountById: () => findAccountById,
  importCredentialText: () => importCredentialText,
  importCredentialTexts: () => importCredentialTexts,
  listAccountsSafe: () => listAccountsSafe,
  modelsFor: () => modelsFor,
  parseCredentialScope: () => parseCredentialScope,
  parseImportRegion: () => parseImportRegion,
  parseRegion: () => parseRegion,
  publicAccounts: () => publicAccounts,
  quotaFor: () => quotaFor,
  writeCredentialFile: () => writeCredentialFile
});
import { chmodSync as chmodSync2, mkdirSync as mkdirSync2, writeFileSync as writeFileSync2 } from "node:fs";
import path6 from "node:path";
function parseRegion(value) {
  const text = String(value ?? "").trim();
  if (!text) return "cn";
  if (text === "cn" || text === "global") return text;
  throw new Error(`\u672A\u77E5\u533A\u57DF\uFF1A${text}`);
}
function parseImportRegion(value) {
  const text = String(value ?? "").trim();
  if (text === "all") return "all";
  return parseRegion(value);
}
function parseCredentialScope(value) {
  const text = String(value ?? "").trim();
  if (text === "all" || text === "cn" || text === "global") return text;
  throw new Error(`\u672A\u77E5\u5BFC\u51FA\u8303\u56F4\uFF1A${text}`);
}
function accountRef(account) {
  return {
    region: account.region,
    uid: account.uid,
    enterpriseId: account.enterpriseId,
    credentialRef: account.credentialRef
  };
}
async function listAccountsSafe() {
  try {
    return await listAccounts();
  } catch (error) {
    push2("warn", `\u8BFB\u53D6\u8D26\u53F7\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}
async function findAccountById(id) {
  const target = String(id ?? "").trim();
  if (!target) return null;
  const list3 = await listAccounts();
  return list3.find((account) => account.credentialRef === target) ?? null;
}
async function publicAccounts() {
  const list3 = await listAccounts();
  const saved = readState();
  const today = beijingDay2(Date.now());
  return list3.map((account) => {
    const record = saved.checkin[tokenAccountKey(account)];
    return publicAccountView(
      account,
      record && record.day === today ? record : void 0,
      saved.collapsed[account.credentialRef]
    );
  });
}
async function importCredentialTexts(texts, regionId, options = {}) {
  const cleaned = texts.map((text) => String(text ?? "").trim()).filter(Boolean);
  if (cleaned.length === 0) throw new Error("\u5BFC\u5165\u5185\u5BB9\u4E3A\u7A7A");
  const now = options.now ?? Date.now();
  const results = await importSignIns(regionId === "all" ? "all" : getRegion(regionId), cleaned, {
    ...options,
    now
  });
  const out = [];
  for (const result of results) {
    if (result.type === "success") {
      const updated = hasAccount(result.account);
      const saved = await saveAccount(result.account, now);
      invalidateQuotaCache(tokenAccountKey(saved));
      push2("info", `${updated ? "\u5DF2\u66F4\u65B0" : "\u5DF2\u5BFC\u5165"}\u8D26\u53F7\uFF1A${saved.name || saved.uid.slice(-4)}\uFF08${saved.region}\uFF09`);
      out.push({
        type: "success",
        id: saved.credentialRef,
        name: saved.name,
        region: saved.region,
        updated
      });
    } else {
      out.push({ type: "failed", error: result.error });
    }
  }
  return { ok: out.some((item) => item.type === "success"), results: out };
}
async function importCredentialText(text, regionId, options = {}) {
  return importCredentialTexts([text], regionId, options);
}
async function addApiKeyAccount(key, regionId, now = Date.now()) {
  const trimmed = String(key ?? "").trim();
  if (!trimmed) throw new Error("API Key \u4E0D\u80FD\u4E3A\u7A7A");
  const draft = apiKeyAccount(getRegion(regionId), trimmed, now);
  const saved = await saveAccount(draft, now);
  invalidateQuotaCache(tokenAccountKey(saved));
  push2("info", `\u5DF2\u6DFB\u52A0 API Key \u8D26\u53F7\uFF1A${saved.name}`);
  return publicAccountView(saved);
}
function credentialTextFor(account) {
  return exportAccount(account);
}
async function credentialBundleForScope(scope) {
  const { accounts: list3, skipped } = await listAccountsBestEffort();
  const picked = list3.filter(
    (account) => account.kind !== "api_key" && (scope === "all" || account.region === scope)
  );
  if (!picked.length) throw new Error("\u6CA1\u6709\u53EF\u5BFC\u51FA\u7684\u8D26\u53F7");
  const skippedLabels = skipped.filter((item) => item.kind !== "api_key" && (scope === "all" || item.region === scope)).map((item) => item.label);
  return {
    ok: true,
    text: `[${picked.map((account) => exportAccount(account)).join(",\n")}]`,
    count: picked.length,
    skipped: skippedLabels
  };
}
function writeCredentialFile(account, now = Date.now()) {
  const dir = path6.join(dataDir(), "exports");
  mkdirSync2(dir, { recursive: true });
  const safe = (account.name || String(account.uid).slice(-4)).replace(/[^\w.-]+/g, "_").slice(0, 40) || "account";
  const file2 = path6.join(dir, `workbuddy-${safe}-${String(account.uid).slice(-4)}-${now}.json`);
  const text = exportAccount(account);
  writeFileSync2(file2, text, { encoding: "utf8", mode: 384 });
  try {
    chmodSync2(file2, 384);
  } catch {
  }
  return file2;
}
var ACCOUNT_QUOTA_BUDGET_MS = 2e4;
async function quotaFor(args = {}) {
  const cfg = readConfig();
  const list3 = await listAccountsSafe();
  const filtered = args.id ? list3.filter((account) => account.credentialRef === String(args.id)) : list3;
  if (args.id && filtered.length === 0) throw new Error("\u8D26\u53F7\u4E0D\u5B58\u5728");
  const rows = readCallRowsSync();
  const deps = makeTokenDeps({
    ...args.fetchImpl ? { fetchImpl: args.fetchImpl } : {},
    log: (level, message) => push2(level, message)
  });
  const budgetMs = Number(args.budgetMs) > 0 ? Number(args.budgetMs) : ACCOUNT_QUOTA_BUDGET_MS;
  const budgetLabel = budgetMs >= 1e3 ? `${Math.round(budgetMs / 1e3)} \u79D2` : `${budgetMs} \u6BEB\u79D2`;
  return Promise.all(
    filtered.map(async (account) => {
      const controller = new AbortController();
      let timedOut = false;
      const timer2 = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, budgetMs);
      try {
        const result = await fetchQuota(account, {
          ...args.fetchImpl ? { fetchImpl: args.fetchImpl } : {},
          now: Date.now(),
          refresh: args.refresh === true,
          cnFlashEstimate: cfg.cnFlashEstimate === true,
          aiFlashEstimate: cfg.aiFlashEstimate === true,
          rows,
          tokenDeps: deps,
          signal: controller.signal,
          log: (level, message) => push2(level, message)
        });
        const quotaResult = timedOut && result.error === "\u5DF2\u53D6\u6D88" ? { ...result, error: `\u989D\u5EA6\u67E5\u8BE2\u8D85\u65F6\uFF08${budgetLabel}\uFF09` } : result;
        return { id: account.credentialRef, name: account.name, region: account.region, quota: quotaResult };
      } catch (error) {
        return {
          id: account.credentialRef,
          name: account.name,
          region: account.region,
          quota: {
            plan: "",
            windows: [],
            fetchedAt: Date.now(),
            signIn: "kept",
            error: timedOut ? `\u989D\u5EA6\u67E5\u8BE2\u8D85\u65F6\uFF08${budgetLabel}\uFF09` : error instanceof Error ? error.message : String(error)
          }
        };
      } finally {
        clearTimeout(timer2);
      }
    })
  );
}
async function modelsFor(args = {}) {
  const cfg = readConfig();
  const list3 = await listAccountsSafe();
  const loaded = await loadCatalog({ accounts: list3, now: Date.now(), refresh: args.refresh === true });
  const models = catalogModelObjects(loaded.models, cfg.freeOnly === true).map((item) => ({ ...item, disabled: isModelDisabled(cfg, String(item.id ?? "")) }));
  return {
    models,
    asOf: CATALOG_AS_OF,
    freeOnly: cfg.freeOnly === true,
    sources: loaded.sources
  };
}
async function checkinItemsFor(args = {}) {
  const list3 = await listAccountsSafe();
  const target = args.id ? list3.filter((account) => account.credentialRef === String(args.id)) : list3;
  if (args.id && target.length === 0) throw new Error("\u8D26\u53F7\u4E0D\u5B58\u5728");
  return target.map((account) => ({
    id: account.credentialRef,
    name: account.name,
    account
  }));
}
export {
  account_view_exports as accountView,
  accounts_exports as accounts,
  catalog_exports as catalog,
  chat_exports as chat,
  chat_messages_exports as chatMessages,
  checkin_exports as checkin,
  checkin_jobs_exports as checkinJobs,
  common_exports as common,
  config_exports as config,
  free_window_exports as freeWindow,
  gateway_exports as gateway,
  http_exports as httpClient,
  instance_exports as instance,
  account_lock_exports as lock,
  login_exports as login,
  logs_exports as logs,
  messages_exports as messages,
  pool_exports as pool,
  quota_exports as quota,
  regions_exports as regions,
  sse_exports as sse,
  state_exports as state,
  store_exports as store,
  system_log_exports as systemLog,
  token_deps_exports as tokenDeps,
  tokens_exports as tokens,
  workbuddy_exports as workbuddy
};
