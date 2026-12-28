import http from "node:http";
import https from "node:https";
import tls from "node:tls";

export interface PostResult {
  status: number;
  body: string;
}

/** True when NO_PROXY (comma/space separated; "*", "host", ".suffix", "*.suffix", "host:port") covers the URL. */
export function bypassProxy(url: URL, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const raw of noProxy.split(/[,\s]+/)) {
    let e = raw.trim().toLowerCase();
    if (!e) continue;
    if (e === "*") return true;
    let ePort: string | undefined;
    const m = /^(.*):(\d+)$/.exec(e);
    if (m && !m[1].includes(":")) {
      e = m[1];
      ePort = m[2];
    }
    if (ePort && ePort !== port) continue;
    e = e.replace(/^\*?\./, ".");
    if (e.startsWith(".") ? host.endsWith(e) || host === e.slice(1) : host === e) return true;
  }
  return false;
}

/** The proxy URL that applies to this target from HTTPS_PROXY/HTTP_PROXY/NO_PROXY (either case), or undefined. */
export function proxyFor(url: URL, env: NodeJS.ProcessEnv): URL | undefined {
  const get = (n: string) => env[n.toUpperCase()]?.trim() || env[n.toLowerCase()]?.trim() || undefined;
  if (bypassProxy(url, get("NO_PROXY"))) return undefined;
  const raw = url.protocol === "https:" ? get("HTTPS_PROXY") : get("HTTP_PROXY");
  if (!raw) return undefined;
  return new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
}

export interface PostOptions {
  env?: NodeJS.ProcessEnv;
  ca?: string[];
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** POSTs JSON with node:http(s) only, honouring proxy env vars (CONNECT tunnel for https) and a custom CA. */
export function postJson(target: string, body: string, opts: PostOptions = {}): Promise<PostResult> {
  const url = new URL(target);
  const isHttps = url.protocol === "https:";
  const proxy = proxyFor(url, opts.env ?? process.env);
  const headers: Record<string, string | number> = {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...opts.headers,
  };
  const proxyAuth = proxy?.username
    ? "Basic " + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")
    : undefined;

  return new Promise<PostResult>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => finish(new Error("timed out")), opts.timeoutMs ?? 30_000);
    const cleanups: Array<() => void> = [];
    const finish = (err: Error | null, res?: PostResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const c of cleanups) c();
      if (err) reject(err);
      else resolve(res!);
    };

    const send = (req: http.ClientRequest) => {
      cleanups.push(() => req.destroy());
      req.on("error", (e) => finish(e));
      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => finish(null, { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", (e) => finish(e));
      });
      req.end(body);
    };

    const path = url.pathname + url.search;
    if (!proxy) {
      const mod = isHttps ? https : http;
      send(mod.request(url, { method: "POST", headers, agent: false, ...(isHttps && opts.ca ? { ca: opts.ca } : {}) }));
    } else if (!isHttps) {
      // Plain http through a proxy: absolute-form request line.
      const h = { ...headers, ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}) };
      send(http.request({ host: proxy.hostname, port: proxy.port || 80, method: "POST", path: url.href, headers: { ...h, host: url.host }, agent: false }));
    } else {
      const authority = `${url.hostname}:${url.port || 443}`;
      const connect = http.request({
        host: proxy.hostname,
        port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: "CONNECT",
        path: authority,
        headers: { host: authority, ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}) },
        agent: false,
      });
      cleanups.push(() => connect.destroy());
      connect.on("error", (e) => finish(e));
      connect.on("connect", (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          finish(new Error(`proxy refused the tunnel (HTTP ${res.statusCode})`));
          return;
        }
        const secure = tls.connect({ socket, servername: url.hostname, ...(opts.ca ? { ca: opts.ca } : {}) });
        cleanups.push(() => secure.destroy());
        secure.on("error", (e) => finish(e));
        send(https.request({ method: "POST", path, headers, host: url.hostname, createConnection: () => secure, agent: false }));
      });
      connect.end();
    }
  });
}
