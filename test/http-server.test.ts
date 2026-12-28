import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig, type Config } from "../src/config.js";
import { startHttpServer, type RunningServer } from "../src/http-server.js";
import { chunkLines } from "../src/tools/common.js";

const PATS: Record<string, string> = { "pat-alice": "Alice", "pat-bob": "Bob", "pat-service": "Service" };
let seen: Array<{ url: string; auth?: string }> = [];
let ado: http.Server;
let baseUrl = "";
const log = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `line ${n}`);

beforeAll(async () => {
  ado = http.createServer((req, res) => {
    seen.push({ url: req.url!, auth: req.headers.authorization });
    const m = (req.headers.authorization ?? "").match(/^Basic (.+)$/);
    const pat = m ? Buffer.from(m[1], "base64").toString().slice(1) : "";
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (!PATS[pat]) {
      res.writeHead(401);
      return res.end();
    }
    const p = new URL(req.url!, "http://x").pathname.replace(/^\/Coll/, "");
    if (p === "/_apis/connectionData") return json(200, { instanceId: "c1", authenticatedUser: { id: "id-" + PATS[pat], providerDisplayName: PATS[pat] } });
    if (p === "/_apis/wit/workitems/1") {
      if (req.method === "GET") return json(200, { id: 1, rev: 1, fields: { "System.TeamProject": "Alpha", "System.Title": "One" } });
      return json(200, { id: 1, rev: 2, fields: { "System.TeamProject": "Alpha", "System.Title": "Two" } });
    }
    if (p === "/_apis/projects") return json(200, { count: 1, value: [{ id: "a", name: "Alpha" }] });
    if (p === "/Alpha/_apis/build/builds/7/logs/2") return json(200, { count: log.length, value: log });
    json(404, { message: "no route " + p });
  });
  await new Promise<void>((r) => ado.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(ado.address() as any).port}/Coll`;
});
afterAll(() => ado.close());
beforeEach(() => {
  seen = [];
});

const running: RunningServer[] = [];
afterAll(async () => {
  for (const r of running) await r.close();
});

async function serve(opts: { servicePat?: string; allowedOrigins?: string[]; maxSessions?: number } = {}) {
  const { UsageStore } = await import("../src/licensing/usage.js");
  const dataDir = mkdtempSync(join(tmpdir(), "adomcp-http-"));
  new UsageStore(dataDir).startTrial(new Date()); // central mode needs Pro or trial
  const config = loadConfig(["--url", baseUrl, "--data-dir", dataDir], { ADO_MCP_PAT: opts.servicePat ?? "x" }) as Config;
  const r = await startHttpServer(config, { port: 0, host: "127.0.0.1", allowedOrigins: opts.allowedOrigins ?? [], servicePat: opts.servicePat, maxSessions: opts.maxSessions });
  running.push(r);
  return { r, url: new URL(`http://127.0.0.1:${r.port}/mcp`) };
}

async function connect(url: URL, headers: Record<string, string>) {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");

describe("central mode", () => {
  it("passes the PAT from the header to ADO as Basic auth", async () => {
    const { url } = await serve();
    const c = await connect(url, { Authorization: "Bearer pat-alice" });
    const r = await c.callTool({ name: "core_list_projects", arguments: {} });
    expect(text(r)).toContain("Alpha");
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s.auth).toBe("Basic " + Buffer.from(":pat-alice").toString("base64"));
    expect((await c.listTools()).tools.map((t) => t.name)).toContain("wit_work_item_write");
    await c.close();
  });

  it("accepts X-ADO-PAT", async () => {
    const { url } = await serve();
    const c = await connect(url, { "X-ADO-PAT": "pat-bob" });
    await c.callTool({ name: "core_list_projects", arguments: {} });
    expect(seen.at(-1)!.auth).toBe("Basic " + Buffer.from(":pat-bob").toString("base64"));
    await c.close();
  });

  it("answers 401 without a PAT and without a service account", async () => {
    const { url } = await serve();
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    expect(res.status).toBe(401);
  });

  it("refuses new sessions above the session limit", async () => {
    const { url, r } = await serve({ maxSessions: 1 });
    const first = await connect(url, { Authorization: "Bearer pat-alice" });
    expect(r.sessions.size).toBe(1);
    await expect(connect(url, { Authorization: "Bearer pat-bob" })).rejects.toThrow();
    expect(r.sessions.size).toBe(1);
    await first.close();
  });

  it("rejects a PAT that ADO does not accept", async () => {
    const { url } = await serve();
    await expect(connect(url, { Authorization: "Bearer wrong" })).rejects.toThrow();
  });

  it("gives a service-account session read-only tools", async () => {
    const { url } = await serve({ servicePat: "pat-service" });
    const c = await connect(url, {});
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("wit_work_item");
    expect(names).not.toContain("wit_work_item_write");
    expect(names).not.toContain("repo_pull_request_write");
    await c.close();
  });

  it("rejects an Origin that is not allowed, allows none and listed ones", async () => {
    const { url } = await serve({ allowedOrigins: ["https://ok.example"] });
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
    const call = (origin?: string) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer pat-alice", ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify(init),
      });
    expect((await call("https://evil.example")).status).toBe(403);
    expect((await call("https://ok.example")).status).toBe(200);
    expect((await call()).status).toBe(200);
  });

  it("serves /healthz", async () => {
    const { url } = await serve();
    const res = await fetch(new URL("/healthz", url));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("keeps two sessions with different PATs isolated", async () => {
    const { r, url } = await serve();
    const a = await connect(url, { Authorization: "Bearer pat-alice" });
    const b = await connect(url, { Authorization: "Bearer pat-bob" });
    expect(r.sessions.size).toBe(2);
    seen = [];
    await a.callTool({ name: "core_list_projects", arguments: {} });
    await b.callTool({ name: "core_list_projects", arguments: {} });
    const auths = seen.map((s) => s.auth);
    expect(auths).toContain("Basic " + Buffer.from(":pat-alice").toString("base64"));
    expect(auths).toContain("Basic " + Buffer.from(":pat-bob").toString("base64"));
    // A session id used with another user's PAT is refused.
    const sid = (a as any).transport.sessionId as string;
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer pat-bob", "Mcp-Session-Id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }) });
    expect(res.status).toBe(403);
    await a.close();
    await b.close();
  });

  it("keeps a separate undo journal per user", async () => {
    const { r, url } = await serve();
    const a = await connect(url, { Authorization: "Bearer pat-alice" });
    const b = await connect(url, { Authorization: "Bearer pat-bob" });
    const args = { action: "update", id: 1, fields: [{ path: "System.Title", value: "Two" }] };
    const prev = await a.callTool({ name: "wit_work_item_write", arguments: args });
    const token = text(prev).match(/confirmToken "([0-9a-f]+)"/)![1];
    await a.callTool({ name: "wit_work_item_write", arguments: { ...args, confirmToken: token } });
    const mine = text(await a.callTool({ name: "ado_undo", arguments: { action: "list" } }));
    expect(mine).toContain("wit_work_item_write");
    const theirs = text(await b.callTool({ name: "ado_undo", arguments: { action: "list" } }));
    expect(theirs).not.toContain("wit_work_item_write");
    expect(theirs).toContain('"entries": []');
    expect(r.sessions.size).toBe(2);
    await a.close();
    await b.close();
  });

  it("drops a session on DELETE", async () => {
    const { r, url } = await serve();
    const c = await connect(url, { Authorization: "Bearer pat-alice" });
    expect(r.sessions.size).toBe(1);
    await (c as any).transport.terminateSession();
    await new Promise((x) => setTimeout(x, 50));
    expect(r.sessions.size).toBe(0);
    await c.close();
  });
});

describe("chunking", () => {
  const body = log.join("\n");
  it("chunks text with a next-chunk hint", () => {
    expect(chunkLines(body, 1, 3, 1)).toBe("[Lines 1-3 of 10. Next chunk: startLine=4.]\nline 1\nline 2\nline 3");
    expect(chunkLines(body, 9, 5, 1)).toContain("End of content.");
    expect(chunkLines(body, 0, 100, 0)).toBe(body);
  });

  it("pipelines_build_log get_content supports lineCount", async () => {
    const { url } = await serve();
    const c = await connect(url, { Authorization: "Bearer pat-alice" });
    const r: any = await c.callTool({ name: "pipelines_build_log", arguments: { action: "get_content", project: "Alpha", buildId: 7, logId: 2, startLine: 2, lineCount: 3 } });
    expect(text(r)).toContain("[Lines 2-4 of 10. Next chunk: startLine=5.]");
    expect(text(r)).toContain("line 3");
    expect(text(r)).not.toContain("line 6");
    await c.close();
  });
});
