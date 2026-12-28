import http from 'node:http';
import https from 'node:https';

const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000, maxSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 60_000, maxSockets: 16 });

export interface SimpleResponse {
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  text: () => Promise<string>;
}

function send(
  target: URL,
  options: http.RequestOptions,
  onResponse: (res: http.IncomingMessage) => void
): http.ClientRequest {
  if (target.protocol === 'http:') return http.request(target, { ...options, agent: httpAgent }, onResponse);
  return https.request(target, { ...options, agent: httpsAgent }, onResponse);
}

// 默认 fetch（undici）会在请求耗时超过 keepAliveTimeout（4s）或空闲几秒后丢弃连接；
// 国际版域名每次冷连接 TLS 握手要 2–6 秒，额度查询这种连续几个请求会被放大。
// 这里用 node:https 的 keep-alive Agent 复用连接，只需 fetch 的最小子集（ok/status/headers.get/text）。
export function keepAliveFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}
): Promise<SimpleResponse> {
  const target = new URL(url);
  const method = (init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const body = init.body;
  if (body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const req = send(target, { method, headers, signal: init.signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        const map = new Map<string, string>();
        for (const [key, value] of Object.entries(res.headers)) {
          map.set(key.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value ?? ''));
        }
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null },
          text: async () => text
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
