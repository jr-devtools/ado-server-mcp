import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import { parseArgs } from "node:util";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { AdoClient } from "./client.js";
import { applyCollectionPolicy } from "./collection-policy.js";
import { helpText, loadConfig, type Config } from "./config.js";
import { Guard } from "./guard.js";
import { Journal } from "./journal.js";
import { LICENSE_PUBLIC_KEYS, licenseFilePath, readLicense } from "./licensing/license.js";
import { UsageStore } from "./licensing/usage.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

export const serveHelp = `
Central server (Pro): ado-server-mcp serve [options]
  Runs one shared MCP server over Streamable HTTP. Every user sends their own PAT in the header
  "Authorization: Bearer <PAT>" (or "X-ADO-PAT: <PAT>"); it is used for that session only and never stored or logged.
  Without a user PAT a session is only allowed when env ADO_MCP_SERVICE_PAT is set, and then it is read-only.
  Needs a Pro licence for the collection (or the trial). Takes the same safety options as above (--url, --policy, ...).
  --port <n>               Port (default 8080)
  --host <addr>            Address to listen on (default 127.0.0.1)
  --tls-cert <path>        TLS certificate (PEM); with --tls-key the server speaks https
  --tls-key <path>         TLS private key (PEM)
  --allowed-origins <A,B>  Browser origins that may call the server (default none). Requests without an Origin header
                           (CLIs, editors) are always allowed. GET /healthz answers "ok".
`;

export const SERVE_OPTIONS = ["port", "host", "tls-cert", "tls-key", "allowed-origins"] as const;
export const SESSION_IDLE_MS = 30 * 60_000;
const MAX_BODY = 4 * 1024 * 1024;
/** Upper bound on open sessions, so a flood of initialize requests cannot exhaust memory. */
export const MAX_SESSIONS = 500;

export interface ServeOptions {
  port: number;
  host: string;
  tlsCert?: string;
  tlsKey?: string;
  allowedOrigins: string[];
  /** Service-account PAT: sessions without a user PAT are read-only. */
  servicePat?: string;
  idleMs?: number;
  /** Max open sessions (default MAX_SESSIONS). */
  maxSessions?: number;
  /** Licence public keys (tests inject their own). */
  licenseKeys?: string[];
}

interface Session {
  transport: StreamableHTTPServerTransport;
  client: AdoClient;
  credHash: string;
  lastSeen: number;
}

export interface RunningServer {
  server: http.Server | https.Server;
  port: number;
  sessions: Map<string, unknown>;
  close(): Promise<void>;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** PAT from "Authorization: Bearer", "Authorization: Basic" (empty user) or "X-ADO-PAT". */
export function extractPat(headers: http.IncomingHttpHeaders): string | undefined {
  const x = headers["x-ado-pat"];
  const xv = (Array.isArray(x) ? x[0] : x)?.trim();
  if (xv) return xv;
  const auth = headers.authorization?.trim() ?? "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const basic = auth.match(/^Basic\s+(.+)$/i);
  if (basic) {
    const decoded = Buffer.from(basic[1].trim(), "base64").toString("utf8");
    const i = decoded.indexOf(":");
    if (i === 0) return decoded.slice(1) || undefined;
  }
  return undefined;
}

function sendJson(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("Request body too large."), { status: 413 });
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON."), { status: 400 });
  }
}

/** Starts the central server. Throws when there is no Pro licence or trial. */
export async function startHttpServer(baseConfig: Config, opts: ServeOptions): Promise<RunningServer> {
  const keys = opts.licenseKeys ?? LICENSE_PUBLIC_KEYS;
  const usage = new UsageStore(baseConfig.dataDir);
  const allowedOrigins = opts.allowedOrigins.map((o) => o.toLowerCase().replace(/\/+$/, ""));
  const idleMs = opts.idleMs ?? SESSION_IDLE_MS;

  // Plan check at startup. Choice: with a service PAT the licence is verified against the collection id from
  // connectionData; without one, a licence file (verified per session against that session's collection) or an
  // active trial is required. The trial starts here when there is no licence and none was started yet.
  // Licence candidates: --license/env, <dataDir>/license.lic and policy licences. The collection policy (license.lic in the
  // policy repository) is only read at startup with a service PAT; otherwise each session sees it with its own PAT.
  const hasLicense = (c: Config): boolean =>
    Boolean(readLicense(c.license?.trim())) || existsSync(licenseFilePath(c.dataDir)) || c.policyLicenses.length > 0;
  const serviceConfig = (): Config => ({ ...baseConfig, auth: { kind: "pat", pat: opts.servicePat ?? "" }, writeDomains: new Set(), enableDestructive: false });
  if (!opts.servicePat && !hasLicense(baseConfig) && !usage.trialStartedAt()) usage.startTrial(new Date());
  if (opts.servicePat) {
    const client = new AdoClient(serviceConfig());
    try {
      const config = await applyCollectionPolicy(serviceConfig(), client);
      if (!hasLicense(config) && !usage.trialStartedAt()) usage.startTrial(new Date());
      const plan = await new Guard(config, client, usage, keys).plan();
      if (plan.kind === "free") throw new Error(`Central mode needs a Pro licence for this collection or an active trial.${plan.reason ? ` (Licence not used: ${plan.reason})` : ""}`);
    } finally {
      client.close();
    }
  }
  // Without a service PAT nothing is refused here: the per-session guard.pro() check sees the merged per-session config.

  const sessions = new Map<string, Session>();
  let pending = 0;

  const dropSession = async (id: string): Promise<void> => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    s.client.close();
    try {
      await s.transport.close();
    } catch {
      /* already closed */
    }
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return void res.end("ok");
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.includes(String(origin).toLowerCase().replace(/\/+$/, ""))) {
      return sendJson(res, 403, "Origin not allowed.");
    }
    if (url.pathname !== "/mcp" && url.pathname !== "/") return sendJson(res, 404, "Not found. The MCP endpoint is /mcp.");

    const sid = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    const userPat = extractPat(req.headers);
    const credHash = sha(userPat ? "user:" + userPat : "service");

    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return sendJson(res, 404, "Unknown or expired session. Start a new session.");
      if (s.credHash !== credHash) return sendJson(res, 403, "These credentials do not belong to this session.");
      s.lastSeen = Date.now();
      let body: unknown;
      if (req.method === "POST") body = await readBody(req);
      await s.transport.handleRequest(req, res, body);
      if (req.method === "DELETE") await dropSession(sessionId);
      return;
    }

    if (req.method !== "POST") return sendJson(res, 400, "Missing Mcp-Session-Id header.");
    const body = await readBody(req);
    if (!isInitializeRequest(body)) return sendJson(res, 400, "Missing Mcp-Session-Id header (or not an initialize request).");

    if (sessions.size + pending >= (opts.maxSessions ?? MAX_SESSIONS)) {
      res.setHeader("Retry-After", "60");
      return sendJson(res, 503, "Too many open sessions. Try again later or close idle sessions.");
    }
    // Hold a slot while the session is being set up, so parallel initialize requests cannot pass the limit together.
    pending++;
    try {
      await startSession(req, res, body);
    } finally {
      pending--;
    }
  };

  const startSession = async (req: http.IncomingMessage, res: http.ServerResponse, body: unknown): Promise<void> => {
    const userPat = extractPat(req.headers);
    const credHash = sha(userPat ? "user:" + userPat : "service");
    const pat = userPat ?? opts.servicePat;
    if (!pat) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="ado-server-mcp"');
      return sendJson(res, 401, "A personal access token is required: send Authorization: Bearer <PAT> or X-ADO-PAT.");
    }
    let config: Config = userPat ? { ...baseConfig, auth: { kind: "pat", pat } } : serviceConfig();
    const client = new AdoClient(config);
    let guard = new Guard(config, client, usage, keys);
    try {
      await guard.connectionInfo(); // validates the PAT and caches the display name for the audit log
    } catch (err) {
      client.close();
      const status = (err as { status?: number }).status;
      if (status === 401 || status === 403) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="ado-server-mcp"');
        return sendJson(res, 401, "Azure DevOps rejected the personal access token.");
      }
      return sendJson(res, 502, `Cannot reach Azure DevOps Server: ${(err as Error).message}`);
    }
    try {
      // With a service account the collection policy is read with its PAT, so every session gets the same policy even
      // when a user cannot read the policy repository. Without one, the session's own PAT is used.
      const reader = opts.servicePat ? new AdoClient(serviceConfig()) : client;
      try {
        config = await applyCollectionPolicy(config, reader);
      } finally {
        if (reader !== client) reader.close();
      }
      guard = new Guard(config, client, usage, keys);
    } catch (err) {
      client.close();
      return sendJson(res, (err as { upstream?: boolean }).upstream ? 502 : 403, (err as Error).message);
    }
    if (!(await guard.pro())) {
      client.close();
      return sendJson(res, 403, "Central mode needs a Pro licence for this collection or an active trial.");
    }
    // One undo journal per user (hash of the identity id), so ado_undo only sees the caller's own entries.
    const identity = (await guard.connectionInfo()).userId || "pat:" + (userPat ?? "service");
    const journal = new Journal(join(config.dataDir, "journals"), config.undoRetentionDays, `${sha("user:" + identity).slice(0, 32)}.jsonl`);
    const { server } = createServer(config, { client, guard, journal });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, client, credHash, lastSeen: Date.now() });
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id && sessions.has(id)) void dropSession(id);
    };
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      client.close();
      throw err;
    }
  };

  const listener: http.RequestListener = (req, res) => {
    handle(req, res).catch((err) => {
      const status = (err as { status?: number }).status ?? 500;
      // Never include request headers or bodies here: they may hold a PAT.
      if (status === 500) console.error(`ado-server-mcp: request failed: ${(err as Error).message}`);
      sendJson(res, status, status === 500 ? "Internal server error." : (err as Error).message);
    });
  };

  const server =
    opts.tlsCert && opts.tlsKey
      ? https.createServer({ cert: readFileSync(opts.tlsCert), key: readFileSync(opts.tlsKey) }, listener)
      : http.createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => resolve());
  });

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) if (now - s.lastSeen > idleMs) void dropSession(id);
  }, Math.max(50, Math.min(60_000, idleMs / 2)));
  sweeper.unref();

  return {
    server,
    port: (server.address() as { port: number }).port,
    sessions,
    async close() {
      clearInterval(sweeper);
      for (const id of [...sessions.keys()]) await dropSession(id);
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

function stripOptions(argv: string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const name = names.find((n) => a === `--${n}` || a.startsWith(`--${n}=`));
    if (!name) out.push(a);
    else if (a === `--${name}` && i + 1 < argv.length && !argv[i + 1].startsWith("--")) i++;
  }
  return out;
}

/** Entry point of `ado-server-mcp serve`. Runs until the process is stopped. */
export async function runServe(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: Object.fromEntries(SERVE_OPTIONS.map((n) => [n, { type: "string" as const }])),
    strict: false,
  });
  const str = (k: string): string | undefined => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const servicePat = env.ADO_MCP_SERVICE_PAT?.trim() || undefined;
  // The shared config needs some credential to load; each session replaces it with the user's own PAT.
  const loadEnv = { ...env, ADO_MCP_PAT: servicePat ?? "per-session", ADO_MCP_SERVICE_PAT: undefined };
  const config = loadConfig(stripOptions(argv, SERVE_OPTIONS), loadEnv);
  if (config === "help") {
    console.error(helpText + serveHelp);
    return;
  }
  const port = Number(str("port") ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be between 0 and 65535");
  const tlsCert = str("tls-cert");
  const tlsKey = str("tls-key");
  if (Boolean(tlsCert) !== Boolean(tlsKey)) throw new Error("--tls-cert and --tls-key must be given together.");
  const host = str("host") ?? "127.0.0.1";
  if (!tlsCert && !isLoopback(host)) {
    console.error(
      `ado-server-mcp serve: warning: listening on ${host} without TLS. Personal access tokens then cross the network in clear text. ` +
        "Use --tls-cert/--tls-key or put the server behind a TLS-terminating reverse proxy.",
    );
  }
  const running = await startHttpServer(config, {
    port,
    host,
    tlsCert,
    tlsKey,
    allowedOrigins: (str("allowed-origins") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    servicePat,
  });
  console.error(
    `ado-server-mcp ${VERSION}: central server on ${tlsCert ? "https" : "http"}://${host}:${running.port}/mcp for ${config.collectionUrl} ` +
      `(service account: ${servicePat ? "read-only" : "none"})`,
  );
  const stop = () => void running.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
