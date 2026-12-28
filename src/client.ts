import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import type { Socket } from "node:net";
import { readFileSync } from "node:fs";
import { createType1Message, createType3Message, parseType2Message, splitUser } from "./auth/ntlm.js";
import type { Config } from "./config.js";

export class AdoError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  method?: string;
  /** Path relative to the collection URL (e.g. "MyProject/_apis/wit/workitems/1") or an absolute URL on the same server. */
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  /** api-version, e.g. "7.0" or "7.0-preview.3". Required: Server versions differ per endpoint. */
  apiVersion: string;
  body?: unknown;
  contentType?: string;
  /** Return the raw text instead of parsing JSON. */
  text?: boolean;
  /** Return the raw bytes. */
  binary?: boolean;
  headers?: Record<string, string>;
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  socket?: Socket;
}

const USER_AGENT = "ado-server-mcp (JR DevTools)";

/** Minimal REST client for Azure DevOps Server with PAT (Basic) or NTLMv2 authentication. */
export class AdoClient {
  readonly baseUrl: URL;
  private readonly agent: http.Agent;
  private queue: Promise<unknown> = Promise.resolve();
  /** The keep-alive socket that completed an NTLM handshake: IIS keeps it authenticated, so no new handshake is needed. */
  private ntlmSocket?: Socket;
  /** False once the server refused a request on the very socket it had authenticated (no connection persistence). */
  private ntlmPersists = true;

  constructor(private readonly config: Config) {
    this.baseUrl = new URL(config.collectionUrl.replace(/\/*$/, "/"));
    const isHttps = this.baseUrl.protocol === "https:";
    // NTLM authenticates a TCP connection, so the handshake must stay on one socket: one keep-alive socket, requests in series.
    const ntlm = config.auth.kind === "ntlm";
    const agentOpts: https.AgentOptions = { keepAlive: true, maxSockets: ntlm ? 1 : 8 };
    if (isHttps) {
      const ca = buildCa(config);
      if (ca) agentOpts.ca = ca;
    }
    this.agent = isHttps ? new https.Agent(agentOpts) : new http.Agent(agentOpts);
  }

  /** Closes idle keep-alive sockets so a short-lived command can exit. */
  close(): void {
    this.agent.destroy();
  }

  url(opts: Pick<RequestOptions, "path" | "query" | "apiVersion">): URL {
    const u = /^https?:\/\//i.test(opts.path) ? new URL(opts.path) : new URL(opts.path.replace(/^\/+/, ""), this.baseUrl);
    if (u.origin !== this.baseUrl.origin) throw new Error(`Refusing to call a different server: ${u.origin}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    }
    u.searchParams.set("api-version", opts.apiVersion);
    return u;
  }

  async request<T = any>(opts: RequestOptions): Promise<T> {
    return (await this.requestWithHeaders<T>(opts)).data;
  }

  /** Like request(), but also returns the response headers (ETag, x-ms-continuationtoken). */
  async requestWithHeaders<T = any>(opts: RequestOptions): Promise<{ data: T; headers: http.IncomingHttpHeaders }> {
    const url = this.url(opts);
    const method = (opts.method ?? "GET").toUpperCase();
    let payload: Buffer | undefined;
    let contentType = opts.contentType;
    if (opts.body !== undefined) {
      if (Buffer.isBuffer(opts.body)) payload = opts.body;
      else if (typeof opts.body === "string") payload = Buffer.from(opts.body, "utf8");
      else {
        payload = Buffer.from(JSON.stringify(opts.body), "utf8");
        contentType ??= "application/json";
      }
    }
    const headers: Record<string, string> = {
      Accept: opts.text ? "text/plain, application/json" : opts.binary ? "application/octet-stream, */*" : "application/json",
      "User-Agent": USER_AGENT,
      ...(opts.headers ?? {}),
    };
    if (contentType) headers["Content-Type"] = contentType;

    const res = await this.send(method, url, headers, payload);
    if (res.status >= 400) throw toError(res, method, url);
    const headersOut = res.headers;
    if (opts.binary) return { data: res.body as T, headers: headersOut };
    const text = res.body.toString("utf8");
    if (opts.text) return { data: text as T, headers: headersOut };
    if (!text) return { data: undefined as T, headers: headersOut };
    try {
      return { data: JSON.parse(text) as T, headers: headersOut };
    } catch {
      throw new AdoError(`Unexpected non-JSON response from ${url.pathname} (HTTP ${res.status}). Is the URL a collection URL?`, res.status);
    }
  }

  private send(method: string, url: URL, headers: Record<string, string>, payload?: Buffer): Promise<RawResponse> {
    const auth = this.config.auth;
    if (auth.kind === "pat") {
      const h = { ...headers, Authorization: "Basic " + Buffer.from(":" + auth.pat).toString("base64") };
      return this.raw(method, url, h, payload);
    }
    // Serialise NTLM handshakes so they never interleave on the single socket.
    const run = this.queue.then(() => this.ntlm(method, url, headers, payload));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async ntlm(method: string, url: URL, headers: Record<string, string>, payload?: Buffer): Promise<RawResponse> {
    const auth = this.config.auth;
    if (auth.kind !== "ntlm") throw new Error("unreachable");
    // On a connection that is already authenticated, send the request as is. A 401 means the server did not run it
    // (the connection was closed or not kept authenticated), so a full handshake with the same request is safe.
    if (this.ntlmPersists && this.ntlmSocket && !this.ntlmSocket.destroyed) {
      const res = await this.raw(method, url, headers, payload);
      // A 401 without a fresh NTLM challenge (e.g. TF400813, no access) is an answer, not a lost login: return it.
      const wantsLogin = headerValues(res.headers["www-authenticate"]).some((v) => /^(NTLM|Negotiate)$/i.test(v.trim()));
      if (res.status !== 401 || !wantsLogin) return res;
      if (res.socket === this.ntlmSocket) this.ntlmPersists = false;
      this.ntlmSocket = undefined;
    }
    const first = await this.raw(method, url, { ...headers, Authorization: "NTLM " + createType1Message() }, method === "GET" ? undefined : Buffer.alloc(0));
    if (first.status !== 401) {
      if (method === "GET") return first;
      // The negotiate request carried no body; never resend a write that the server may already have handled.
      throw new AdoError(`Expected an NTLM challenge but got HTTP ${first.status} for ${method} ${url.pathname}. Nothing was resent.`, first.status);
    }
    const challenge = headerValues(first.headers["www-authenticate"]).find((v) => /^NTLM\s+\S+/i.test(v));
    if (!challenge) {
      const offered = headerValues(first.headers["www-authenticate"]).join(", ") || "none";
      throw new AdoError(`Server did not offer NTLM authentication (offered: ${offered}). Use a personal access token instead.`, 401);
    }
    const { username, domain } = splitUser(auth.username, auth.domain);
    const type3 = createType3Message(parseType2Message(challenge), {
      username,
      domain,
      password: auth.password,
      workstation: auth.workstation,
    });
    const res = await this.raw(method, url, { ...headers, Authorization: "NTLM " + type3 }, payload);
    if (res.status !== 401) this.ntlmSocket = res.socket;
    return res;
  }

  private raw(method: string, url: URL, headers: Record<string, string>, payload?: Buffer): Promise<RawResponse> {
    const mod = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        url,
        {
          method,
          agent: this.agent,
          headers: { ...headers, "Content-Length": String(payload?.length ?? 0), Connection: "keep-alive" },
          timeout: 60_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), socket: req.socket ?? undefined }));
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new Error(`Request timed out: ${method} ${url.pathname}`)));
      req.on("error", (err) => reject(friendlyNetworkError(err, url)));
      if (payload && payload.length) req.write(payload);
      req.end();
    });
  }
}

function headerValues(h: string | string[] | undefined): string[] {
  if (!h) return [];
  return (Array.isArray(h) ? h : [h]).flatMap((v) => v.split(/,\s*(?=[A-Za-z]+(?:\s|$))/));
}

export function buildCa(config: Config): string[] | undefined {
  const extra: string[] = [];
  if (config.caFile) extra.push(readFileSync(config.caFile, "utf8"));
  if (config.useSystemCa) {
    const get = (tls as unknown as { getCACertificates?: (t: string) => string[] }).getCACertificates;
    if (!get) throw new Error("--use-system-ca needs Node 22.15 or newer. Use --ca-file or NODE_EXTRA_CA_CERTS instead.");
    extra.push(...get("system"));
  }
  if (!extra.length) return undefined;
  return [...tls.rootCertificates, ...extra];
}

function friendlyNetworkError(err: NodeJS.ErrnoException, url: URL): Error {
  const code = err.code ?? "";
  if (code === "ENOTFOUND") return new Error(`Cannot resolve ${url.hostname}. Check the --url and your network or VPN.`);
  if (code === "ECONNREFUSED") return new Error(`Connection refused by ${url.host}. Is Azure DevOps Server running on that port?`);
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
    return new Error(`TLS certificate of ${url.hostname} is not trusted (${code}). Pass --ca-file with your internal CA, or --use-system-ca.`);
  }
  return err;
}

function toError(res: RawResponse, method: string, url: URL): AdoError {
  let body: any;
  const text = res.body.toString("utf8");
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const serverMsg: string | undefined = body?.message ?? body?.value?.Message;
  const where = `${method} ${url.pathname}`;
  switch (res.status) {
    case 401:
      if (serverMsg) return new AdoError(`Not authorized (401) for ${where}: ${serverMsg}`, 401, body);
      return new AdoError(`Authentication failed (401) for ${where}. Check the PAT or the user name and password.`, 401, body);
    case 403:
      return new AdoError(`Access denied (403) for ${where}${serverMsg ? `: ${serverMsg}` : ""}. Your account or PAT scope lacks permission.`, 403, body);
    case 404:
      return new AdoError(`Not found (404): ${serverMsg ?? where}`, 404, body);
    default:
      return new AdoError(`HTTP ${res.status} for ${where}${serverMsg ? `: ${serverMsg}` : ""}`, res.status, body);
  }
}
