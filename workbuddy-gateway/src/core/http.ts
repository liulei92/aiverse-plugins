import http from 'node:http';
import https from 'node:https';

const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000, maxSockets: 64 });
const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 60_000, maxSockets: 64 });

function send(
  target: URL,
  options: http.RequestOptions,
  onResponse: (res: http.IncomingMessage) => void
): http.ClientRequest {
  if (target.protocol === 'http:') return http.request(target, { ...options, agent: httpAgent }, onResponse);
  return https.request(target, { ...options, agent: httpsAgent }, onResponse);
}

function toHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, String(value));
  }
  return headers;
}

// 默认 fetch（undici）会在请求耗时超过 keepAliveTimeout（4s）或空闲几秒后丢弃连接；
// 国际版域名每次冷连接 TLS 握手要 2–6 秒，额度、目录与聊天流式请求都会被放大。
// 这里用 node:https 的 keep-alive Agent 复用连接，返回标准 Response（body 为流式，供 SSE 边收边吐）。
// idleTimeoutMs：响应开始后连续这么久没有数据就断开（对齐 undici 默认 bodyTimeout 300s）。
export function keepAliveFetch(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    idleTimeoutMs?: number;
  } = {}
): Promise<Response> {
  const target = new URL(url);
  const method = (init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const body = init.body;
  if (body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(Buffer.byteLength(body));
  }
  const reasonOf = (fallback: unknown): unknown =>
    init.signal?.aborted && init.signal.reason !== undefined ? init.signal.reason : fallback;
  const idleMs = Number(init.idleTimeoutMs) > 0 ? Number(init.idleTimeoutMs) : 0;
  return new Promise((resolve, reject) => {
    const req = send(target, { method, headers, signal: init.signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status === 204 || status === 205 || status === 304) {
        res.resume();
        resolve(new Response(null, { status, headers: toHeaders(res.headers) }));
        return;
      }
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let idleFail: ((error: Error) => void) | null = null;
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
          const error = new Error(`上游连续 ${Math.round(idleMs / 1000)} 秒没有数据`);
          if (idleFail) idleFail(error);
          res.destroy();
        }, idleMs);
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const fail = (error: Error) => {
            stopIdle();
            try {
              controller.error(reasonOf(error));
            } catch {
              // 已被取消
            }
          };
          idleFail = fail;
          touchIdle();
          res.on('data', (chunk: Buffer) => {
            touchIdle();
            controller.enqueue(new Uint8Array(chunk));
          });
          res.on('end', () => {
            stopIdle();
            try {
              controller.close();
            } catch {
              // 已被取消
            }
          });
          res.on('error', fail);
          res.on('aborted', () => fail(new Error('上游连接已断开')));
        },
        cancel() {
          stopIdle();
          res.destroy();
        }
      });
      resolve(new Response(stream, { status, headers: toHeaders(res.headers) }));
    });
    req.on('error', (error) => reject(reasonOf(error)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}
