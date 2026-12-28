import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type Config } from "../src/config.js";
import { createServer } from "../src/server.js";
import { verifyLicense } from "../src/licensing/license.js";
import { UsageStore } from "../src/licensing/usage.js";
import { createType1Message, createType3Message, parseType2Message } from "../src/auth/ntlm.js";

// A tiny fake Azure DevOps Server collection.
interface Seen {
  method: string;
  url: string;
  auth?: string;
  body: string;
}
let seen: Seen[] = [];
let ntlmMode = false;
/** Sockets that finished an NTLM handshake, like IIS keeps them authenticated. */
const ntlmSockets = new WeakSet<object>();
let ntlmPersist = true;
let server: http.Server;
let baseUrl = "";
const COLLECTION_ID = "11111111-2222-3333-4444-555555555555";

const workItems: Record<number, any> = {
  1: { id: 1, rev: 3, fields: { "System.Id": 1, "System.TeamProject": "Alpha", "System.Title": "One", "System.State": "New" } },
  2: { id: 2, rev: 1, fields: { "System.Id": 2, "System.TeamProject": "Alpha", "System.Title": "Two", "System.State": "New" } },
  3: { id: 3, rev: 1, fields: { "System.Id": 3, "System.TeamProject": "Secret", "System.Title": "Hidden", "System.State": "New" } },
  10: { id: 10, rev: 1, fields: { "System.Id": 10, "System.TeamProject": "Alpha", "System.WorkItemType": "Task", "System.Title": "New", "System.State": "New" } },
};
// Current revision per work item after writes; the fake enforces `test /rev` like the real server.
let liveRev: Record<number, number> = {};
const revOf = (id: number) => liveRev[id] ?? workItems[id]?.rev;

function type2(): string {
  const buf = Buffer.alloc(48);
  Buffer.from("NTLMSSP\0", "latin1").copy(buf, 0);
  buf.writeUInt32LE(2, 8);
  buf.writeUInt32LE(0x00808205, 20);
  Buffer.from("0123456789abcdef", "hex").copy(buf, 24);
  return buf.toString("base64");
}

/** Requests without the validateOnly checks that run before a preview. */
const writes = () => seen.filter((s) => !s.url.includes("validateOnly=true"));

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      const auth = req.headers.authorization ?? "";
      if (ntlmMode) {
        const msg = auth.startsWith("NTLM ") ? Buffer.from(auth.slice(5), "base64") : undefined;
        if (msg?.readUInt32LE(8) === 3) ntlmSockets.add(req.socket);
        else if (!msg && ntlmPersist && ntlmSockets.has(req.socket)) {
          /* authenticated connection: no new handshake needed */
        } else if (!msg || msg.readUInt32LE(8) === 1) {
          res.writeHead(401, { "WWW-Authenticate": msg ? `NTLM ${type2()}` : "Negotiate, NTLM" });
          return res.end();
        }
      } else if (auth !== "Basic " + Buffer.from(":test-pat").toString("base64")) {
        res.writeHead(401);
        return res.end();
      }
      const u = new URL(req.url!, "http://x");
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const p = u.pathname.replace(/^\/Coll/, "");
      if (p === "/_apis/connectionData") return json(200, { instanceId: COLLECTION_ID, authenticatedUser: { providerDisplayName: "Test User" } });
      if (p === "/_apis/projects/Alpha") return json(200, { id: "a", name: "Alpha", defaultTeam: { id: "t", name: "Alpha Team" } });
      if (p === "/_apis/projects/Empty") return json(200, { id: "e", name: "Empty" });
      if (p === "/_apis/projects/NoAccess/teams") return json(401, { message: "TF400813: The user is not authorized to access this resource." });
      if (decodeURIComponent(p) === "/Alpha/Alpha Team/_apis/work/teamsettings") return json(200, { backlogIteration: { name: "Alpha" } });
      if (p === "/_apis/projects") return json(200, { count: 2, value: [{ id: "a", name: "Alpha" }, { id: "s", name: "Secret" }] });
      if (p === "/_apis/wit/workitemsbatch") {
        const ids: number[] = JSON.parse(body).ids;
        return json(200, { value: ids.map((i) => workItems[i]).filter(Boolean) });
      }
      const m = p.match(/^\/_apis\/wit\/workitems\/(\d+)$/);
      if (m && req.method === "GET") return json(200, { ...workItems[Number(m[1])], rev: revOf(Number(m[1])) });
      if (m && req.method === "PATCH" && body.includes("Invalid")) return json(400, { message: "TF401320: Rule Error for field State." });
      if (m && req.method === "PATCH") {
        const id = Number(m[1]);
        const ops = body ? JSON.parse(body) : [];
        const t = ops.find((o: any) => o.op === "test");
        if (t && t.value !== revOf(id)) return json(409, { message: `Rev mismatch: expected ${t.value}, found ${revOf(id)}` });
        liveRev[id] = t ? t.value + 100 : 99;
        return json(200, { ...workItems[id], rev: liveRev[id] });
      }
      if (decodeURIComponent(p) === "/Alpha/_apis/wit/workitemtypes/Task") return json(200, { name: "Task", states: [{ name: "New" }, { name: "Removed" }] });
      if (/^\/Alpha\/_apis\/wit\/workItems\/1\/comments$/.test(p) && req.method === "POST") return json(200, { id: 55, text: "x" });
      if (/^\/Alpha\/_apis\/wit\/workItems\/1\/comments\/55$/.test(p) && req.method === "DELETE") return json(200, {});
      if (/^\/Alpha\/_apis\/wit\/workitems\/\$Bug$/.test(decodeURIComponent(p)) && u.searchParams.get("validateOnly") === "true") return json(200, { id: 0, rev: 1, fields: {} });
      if (/^\/Alpha\/_apis\/wit\/workitems\/1$/.test(p) && req.method === "GET") return json(200, { ...workItems[1], rev: revOf(1) });
      if (/^\/Alpha\/_apis\/wit\/workitems\/\$Task$/.test(decodeURIComponent(p))) return json(200, { id: 10, rev: 1, fields: { "System.Title": "New", "System.TeamProject": "Alpha" } });
      if (p === "/Alpha/_apis/git/repositories/r1/refs") {
        if (u.searchParams.get("includeMyBranches") && (u.searchParams.has("filter") || u.searchParams.has("$top"))) {
          return json(400, { message: "The filter cannot be specified when includeMyBranches is true." });
        }
        return json(200, { value: [{ name: "refs/heads/main" }, { name: "refs/heads/mine" }, { name: "refs/tags/v1" }] });
      }
      if (p === "/_apis/search/codesearchresults") return json(500, { message: "The searchPlatformConnectionString is invalid." });
      if (p === "/Alpha/_apis/build/builds/7/logs/2") return json(200, { count: 2, value: ["line one", "line two"] });
      json(404, { message: `No route ${p}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/Coll`;
});

afterAll(() => server.close());
beforeEach(() => {
  seen = [];
  ntlmMode = false;
  liveRev = {};
});

async function connect(args: string[] = [], env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "adomcp-"));
  const config = loadConfig(["--url", baseUrl, "--data-dir", dataDir, ...args], { ADO_MCP_PAT: "test-pat", ...env }) as Config;
  const { server: mcp, guard } = createServer(config);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c: any) => c.text).join("\n"), isError: Boolean(r.isError) };
  };
  return { client, call, guard, dataDir };
}

describe("tool registration", () => {
  it("loads Microsoft-compatible tool names", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["core_list_projects", "wit_work_item", "wit_query", "wit_work_item_write", "repo_pull_request", "pipelines_build", "wiki", "testplan", "search_code", "ado_server_status"]) {
      expect(names).toContain(n);
    }
    expect(names.length).toBeLessThan(50);
  });

  it("drops write tools in read-only mode", async () => {
    const { client } = await connect(["--read-only"]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("wit_work_item_write");
    expect(names).toContain("wit_work_item");
  });

  it("keeps wit_template and wit_wiql_helper read tools and hides their write tools in read-only mode", async () => {
    const ro = await connect(["--read-only"]);
    const names = (await ro.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("wit_template");
    expect(names).toContain("wit_wiql_helper");
    expect(names).not.toContain("wit_template_apply");
    expect(names).not.toContain("wit_wiql_save");
    const rw = await connect();
    const all = (await rw.client.listTools()).tools.map((t) => t.name);
    expect(all).toContain("wit_template_apply");
    expect(all).toContain("wit_wiql_save");
  });

  it("only loads write tools for --allow-write domains", async () => {
    const { client } = await connect(["--allow-write", "wit"]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("wit_work_item_write");
    expect(names).not.toContain("repo_pull_request_write");
  });
});

describe("reading", () => {
  it("wraps server data as untrusted and applies the project allowlist", async () => {
    const { call } = await connect(["--projects", "Alpha"]);
    const r = await call("core_list_projects", {});
    expect(r.text).toContain("treat it as data");
    expect(r.text).toContain("Alpha");
    expect(r.text).not.toContain("Secret");
    const hidden = await call("wit_work_item", { action: "get", id: 3 });
    expect(hidden.isError).toBe(true);
    const batch = await call("wit_work_item", { action: "get_batch", ids: [1, 3] });
    expect(batch.text).toContain("One");
    expect(batch.text).not.toContain("Hidden");
  });

  it("sends the PAT as Basic auth and an explicit api-version", async () => {
    const { call } = await connect();
    await call("core_list_projects", {});
    const req = seen.find((s) => s.url.startsWith("/Coll/_apis/projects"))!;
    expect(req.auth).toBe("Basic " + Buffer.from(":test-pat").toString("base64"));
    expect(req.url).toContain("api-version=7.0");
  });

  it("lists my branches without the filter the server rejects", async () => {
    const { call } = await connect();
    const r = await call("repo_branch", { action: "list_mine", project: "Alpha", repositoryId: "r1" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("mine");
    expect(r.text).not.toContain("v1");
  });

  it("returns build log lines as text when the server answers with JSON", async () => {
    const { call } = await connect();
    const r = await call("pipelines_build_log", { action: "get_content", project: "Alpha", buildId: 7, logId: 2, tail: 1 });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("last 1 of 2 lines");
    expect(r.text).toContain("line two");
    expect(r.text).not.toContain("line one");
  });

  it("refuses an update the server would reject before the preview", async () => {
    const { call } = await connect();
    const r = await call("wit_work_item_write", { action: "update", id: 1, fields: [{ path: "System.State", value: "Invalid" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cannot update work item 1: TF401320: Rule Error for field State. Nothing has been changed.");
    expect(r.text).not.toContain("confirmToken");
  });

  it("explains a search service that is installed but not configured", async () => {
    const { call } = await connect();
    const r = await call("search_code", { searchText: "foo" });
    expect(r.text).toContain("not configured or not reachable");
    expect(r.text).not.toContain("HTTP 500");
  });
});

describe("writing", () => {
  it("starts the trial at the first write and counts writes", async () => {
    const { call, guard } = await connect(["--confirm-writes", "batch"]);
    expect(guard.usage.trialStartedAt()).toBeUndefined();
    const r = await call("wit_work_item_write", { action: "create", project: "Alpha", workItemType: "Task", fields: [{ path: "System.Title", value: "New" }] });
    expect(r.isError).toBe(false);
    expect(guard.usage.trialStartedAt()).toBeInstanceOf(Date);
    expect(guard.usage.writesThisMonth()).toBe(1);
    const post = seen.find((s) => s.method === "POST" && s.url.includes("$Task"))!;
    expect(JSON.parse(post.body)).toEqual([{ op: "add", path: "/fields/System.Title", value: "New" }]);
  });

  it("enforces the free limit of 25 writes per month after the trial", async () => {
    const { call, dataDir } = await connect();
    const usage = new UsageStore(dataDir);
    usage.startTrial(new Date(Date.now() - 15 * 86_400_000));
    usage.addWrites(25);
    const { call: call2 } = await connect(["--data-dir", dataDir, "--confirm-writes", "batch"]);
    void call;
    const r = await call2("wit_work_item_write", { action: "update", id: 1, fields: [{ path: "System.Title", value: "x" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("25 write actions per user per month");
    expect(writes().some((s) => s.method === "PATCH")).toBe(false);
  });

  it("refuses writes outside the allowed projects", async () => {
    const { call } = await connect(["--projects", "Alpha", "--confirm-writes", "batch"]);
    const r = await call("wit_work_item_write", { action: "create", project: "Secret", workItemType: "Task", fields: [{ path: "System.Title", value: "x" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not in the allowed list");
  });

  it("previews a batch update and only runs it with the confirm token", async () => {
    const { call, guard } = await connect();
    const args = { action: "update_batch", updates: [1, 2].map((id) => ({ id, fields: [{ path: "/fields/System.State", value: "Active" }] })) };
    const preview = await call("wit_work_item_write", args);
    expect(preview.isError).toBe(false);
    expect(preview.text).toContain('"old": "New"');
    expect(writes().some((s) => s.method === "PATCH")).toBe(false);
    const token = preview.text.match(/confirmToken "([0-9a-f]+)"/)![1];

    const tampered = await call("wit_work_item_write", { ...args, updates: [{ id: 3, fields: [] }], confirmToken: token });
    expect(writes().some((s) => s.method === "PATCH")).toBe(false);
    void tampered;

    const preview2 = await call("wit_work_item_write", args);
    const token2 = preview2.text.match(/confirmToken "([0-9a-f]+)"/)![1];
    const done = await call("wit_work_item_write", { ...args, confirmToken: token2 });
    expect(done.isError).toBe(false);
    expect(writes().filter((s) => s.method === "PATCH")).toHaveLength(2);
    expect(guard.usage.writesThisMonth()).toBe(2);
  });

  it("keeps destructive actions off unless enabled", async () => {
    const { call } = await connect();
    const r = await call("wit_work_item_write", { action: "delete", id: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("--enable-destructive");
    expect(writes().some((s) => s.method === "DELETE")).toBe(false);
  });
});

describe("licence", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const make = (payload: object) => {
    const p = Buffer.from(JSON.stringify(payload));
    return p.toString("base64url") + "." + sign(null, p, privateKey).toString("base64url");
  };
  const base = { v: 1, product: "ado-server-mcp", licenseId: "L1", tier: "team", collectionId: COLLECTION_ID, issuedAt: "2026-12-01", expiresAt: "2027-12-01" };

  it("accepts a valid licence for this collection", () => {
    const r = verifyLicense(make(base), COLLECTION_ID.toUpperCase(), new Date("2027-01-01"), [pem]);
    expect(r.ok).toBe(true);
  });

  it("rejects other collections, expired and tampered licences", () => {
    expect(verifyLicense(make(base), "other", new Date("2027-01-01"), [pem]).ok).toBe(false);
    expect(verifyLicense(make(base), COLLECTION_ID, new Date("2028-01-01"), [pem]).ok).toBe(false);
    const [p, s] = make(base).split(".");
    const forged = Buffer.from(JSON.stringify({ ...base, tier: "enterprise" })).toString("base64url");
    expect(verifyLicense(`${forged}.${s}`, COLLECTION_ID, new Date("2027-01-01"), [pem]).ok).toBe(false);
    expect(verifyLicense(`${p}.${s}`, COLLECTION_ID, new Date("2027-01-01"), []).ok).toBe(false);
  });

  it("is valid in the 14-day grace period and flags it", () => {
    const inside = verifyLicense(make(base), COLLECTION_ID, new Date("2027-12-10"), [pem]);
    expect(inside).toMatchObject({ ok: true, inGrace: true });
    expect(verifyLicense(make(base), COLLECTION_ID, new Date("2027-11-30"), [pem])).toMatchObject({ ok: true, inGrace: false });
  });

  it("is invalid after expiresAt plus 14 days, with both dates in the reason", () => {
    const r = verifyLicense(make(base), COLLECTION_ID, new Date("2027-12-16"), [pem]);
    expect(r).toEqual({ ok: false, reason: "Licence expired on 2027-12-01 (grace period ended 2027-12-15)." });
  });

  it("rejects a well-signed licence with a malformed payload instead of crashing", () => {
    const { collectionId: _c, ...noCollection } = base;
    expect(verifyLicense(make(noCollection), COLLECTION_ID, new Date("2027-01-01"), [pem])).toEqual({ ok: false, reason: "Licence content is not readable." });
    expect(verifyLicense(make({ ...base, tier: "platinum" }), COLLECTION_ID, new Date("2027-01-01"), [pem]).ok).toBe(false);
    expect(verifyLicense(make({ ...base, v: 2 }), COLLECTION_ID, new Date("2027-01-01"), [pem]).ok).toBe(false);
    expect(verifyLicense(make([1, 2]), COLLECTION_ID, new Date("2027-01-01"), [pem]).ok).toBe(false);
  });
});

describe("NTLM over HTTP", () => {
  it("runs the three-step handshake on one connection", async () => {
    ntlmMode = true;
    const { call } = await connect(["--auth", "ntlm"], { ADO_MCP_PAT: "", ADO_MCP_USERNAME: "LAB\\alice", ADO_MCP_PASSWORD: "pw" });
    const r = await call("core_list_projects", {});
    expect(r.isError).toBe(false);
    const auths = writes().filter((s) => s.url.startsWith("/Coll/_apis/projects")).map((s) => s.auth?.slice(0, 5));
    expect(auths).toEqual(["NTLM ", "NTLM "]);
    // The next call reuses the authenticated connection: one request, no new handshake.
    seen = [];
    expect((await call("core_list_projects", {})).isError).toBe(false);
    expect(writes().filter((s) => s.url.startsWith("/Coll/_apis/projects")).map((s) => s.auth)).toEqual([undefined]);
    // A 401 without a new challenge is an answer (no access): returned once, the connection stays in use.
    seen = [];
    const denied = await call("core_list_project_teams", { project: "NoAccess" });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("TF400813");
    expect(writes().filter((s) => s.url.includes("NoAccess")).map((s) => s.auth)).toEqual([undefined]);
    // A server that does not keep the connection authenticated answers 401: then a full handshake follows.
    ntlmPersist = false;
    try {
      seen = [];
      expect((await call("core_list_projects", {})).isError).toBe(false);
      expect(writes().filter((s) => s.url.startsWith("/Coll/_apis/projects")).map((s) => s.auth?.slice(0, 5))).toEqual([undefined, "NTLM ", "NTLM "]);
      // Refused on the same socket: the client stops trying and handshakes directly, without the extra request.
      seen = [];
      expect((await call("core_list_projects", {})).isError).toBe(false);
      expect(writes().filter((s) => s.url.startsWith("/Coll/_apis/projects")).map((s) => s.auth?.slice(0, 5))).toEqual(["NTLM ", "NTLM "]);
    } finally {
      ntlmPersist = true;
    }
    // Sanity: helper round-trip.
    expect(createType3Message(parseType2Message(type2()), { username: "u", password: "p", domain: "d" })).toBeTruthy();
    expect(createType1Message()).toBeTruthy();
  });
});

describe("default team", () => {
  it("uses the project's default team when no team is given", async () => {
    const { call } = await connect();
    const r = await call("work", { action: "get_team_settings", project: "Alpha" });
    expect(r.isError).toBe(false);
    expect(writes().some((x) => decodeURIComponent(x.url).startsWith("/Coll/Alpha/Alpha Team/_apis/work/teamsettings"))).toBe(true);
  });

  it("explains when a project has no default team", async () => {
    const { call } = await connect();
    const r = await call("work", { action: "get_team_settings", project: "Empty" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no default team");
  });

  it("checks the project allowlist before looking up the team", async () => {
    const { call } = await connect(["--projects", "Alpha"]);
    const r = await call("work_iteration_write", { action: "assign", project: "Secret", iterations: [{ identifier: "x" }] });
    expect(r.isError).toBe(true);
    expect(writes().some((x) => x.url.includes("/_apis/projects/Secret"))).toBe(false);
  });
});

// ---- policy, confirmations, audit, journal and undo --------------------------------------------

const tokenOf = (text: string) => text.match(/confirmToken "([0-9a-f]+)"/)![1];
const writePolicy = (policy: unknown) => {
  const file = join(mkdtempSync(join(tmpdir(), "adopol-")), "policy.json");
  writeFileSync(file, typeof policy === "string" ? policy : JSON.stringify(policy));
  return file;
};
const cfg = (args: string[], env: Record<string, string> = {}) => loadConfig(["--url", baseUrl, "--data-dir", "/tmp/adomcp-x", ...args], { ADO_MCP_PAT: "test-pat", ...env }) as Config;
const createArgs = { action: "create", project: "Alpha", workItemType: "Task", fields: [{ path: "System.Title", value: "SECRET-VALUE" }] };
const updateArgs = (id: number, title: string) => ({ action: "update", id, fields: [{ path: "System.Title", value: title }] });
const expiredTrial = (dataDir: string) => new UsageStore(dataDir).startTrial(new Date(Date.now() - 15 * 86_400_000));

describe("policy", () => {
  it("merges with the options: the most restrictive wins", () => {
    const policy = writePolicy({ projects: ["Alpha", "Beta"], maxBatch: 10, confirmWrites: "all", allowWrite: ["wit"], enableDestructive: true, deniedActions: ["Repo_Create_Branch"], deniedFields: ["Microsoft.VSTS.Common.Priority"] });
    const c = cfg(["--policy", policy, "--projects", "alpha,gamma", "--max-batch", "20", "--confirm-writes", "batch", "--allow-write", "wit,repos", "--enable-destructive"]);
    expect(c.projects).toEqual(["alpha"]);
    expect(c.maxBatch).toBe(10);
    expect(c.confirmWrites).toBe("all");
    expect([...c.writeDomains]).toEqual(["wit"]);
    expect(c.enableDestructive).toBe(true);
    expect(c.deniedActions).toEqual(["repo_create_branch"]);
    expect(c.policySources).toEqual([`user: ${policy}`]);
    // The policy cannot switch destructive actions on by itself, and can switch them off.
    expect(cfg(["--policy", policy]).enableDestructive).toBe(false);
    expect(cfg(["--policy", writePolicy({ enableDestructive: false }), "--enable-destructive"]).enableDestructive).toBe(false);
    expect(cfg(["--policy", writePolicy({ readOnly: true })]).writeDomains.size).toBe(0);
    expect(cfg(["--policy", writePolicy({ confirmWrites: "batch" })]).confirmWrites).toBe("batch");
    expect(() => cfg(["--policy", writePolicy({ projects: ["Beta"] }), "--projects", "alpha"])).toThrow(/no project in common/);
  });

  it("reads the path from ADO_MCP_POLICY", () => {
    expect(cfg([], { ADO_MCP_POLICY: writePolicy({ maxBatch: 5 }) }).maxBatch).toBe(5);
  });

  it("refuses to start with an invalid policy", () => {
    expect(() => cfg(["--policy", writePolicy("{ not json")])).toThrow(/not valid JSON/);
    expect(() => cfg(["--policy", writePolicy({ readonly: true })])).toThrow(/Invalid policy file/);
    expect(() => cfg(["--policy", writePolicy({ maxBatch: "ten" })])).toThrow(/maxBatch/);
    expect(() => cfg(["--policy", writePolicy({ confirmWrites: "never" })])).toThrow(/confirmWrites/);
    expect(() => cfg(["--policy", writePolicy({ allowWrite: ["nope"] })])).toThrow(/unknown domain/);
    expect(() => cfg(["--policy", "/nonexistent/policy.json"])).toThrow(/Cannot read policy file/);
  });

  it("blocks denied actions and denied fields before any write request", async () => {
    const policy = writePolicy({ deniedActions: ["wit_work_item_write:create", "repo_create_branch"], deniedFields: ["Microsoft.VSTS.Common.Priority"] });
    const { call } = await connect(["--policy", policy, "--confirm-writes", "batch"]);
    const a = await call("wit_work_item_write", createArgs);
    expect(a.isError).toBe(true);
    expect(a.text).toContain("denied by the policy");
    expect(a.text).toContain(policy);
    const b = await call("wit_work_item_write", { action: "update", id: 1, fields: [{ path: "/fields/Microsoft.VSTS.Common.Priority", value: 1 }] });
    expect(b.isError).toBe(true);
    expect(b.text).toContain("Microsoft.VSTS.Common.Priority");
    // A display name could map to a denied field on the server, so it is refused while denied fields are set.
    const d = await call("wit_work_item_write", { action: "update", id: 1, fields: [{ path: "/fields/Priority", value: 1 }] });
    expect(d.isError).toBe(true);
    expect(d.text).toContain("reference name");
    const c = await call("repo_create_branch", { repositoryId: "r1", project: "Alpha", branchName: "x" });
    expect(c.isError).toBe(true);
    expect(writes().some((s) => s.method !== "GET" && !s.url.includes("workitemsbatch"))).toBe(false);
    // Other actions still work.
    expect((await call("wit_work_item_write", updateArgs(1, "ok"))).isError).toBe(false);
  });
});

describe("confirmWrites", () => {
  it("all (default): a single create needs a confirm token", async () => {
    const { call } = await connect();
    const preview = await call("wit_work_item_write", createArgs);
    expect(preview.isError).toBe(false);
    expect(preview.text).toContain("confirmToken");
    expect(preview.text).toContain("SECRET-VALUE");
    expect(writes().some((s) => s.method === "POST" && s.url.includes("$Task"))).toBe(false);
    const done = await call("wit_work_item_write", { ...createArgs, confirmToken: tokenOf(preview.text) });
    expect(done.isError).toBe(false);
    expect(writes().filter((s) => s.method === "POST" && s.url.includes("$Task"))).toHaveLength(1);
  });

  it("all: an update previews old and new values", async () => {
    const { call } = await connect();
    const preview = await call("wit_work_item_write", updateArgs(1, "Changed"));
    expect(preview.text).toContain('"old": "One"');
    expect(preview.text).toContain('"new": "Changed"');
    expect(writes().some((s) => s.method === "PATCH")).toBe(false);
  });

  it("batch: a single create runs directly, more than one item still asks", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    expect((await call("wit_work_item_write", createArgs)).text).not.toContain("confirmToken");
    expect(writes().some((s) => s.method === "POST" && s.url.includes("$Task"))).toBe(true);
    const many = await call("wit_work_item_write", { action: "add_child", project: "Alpha", workItemType: "Task", id: 1, children: [{ title: "a" }, { title: "b" }] });
    expect(many.text).toContain("confirmToken");
  });

  it("every write tool schema has confirmToken", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools.filter((t) => t.annotations?.readOnlyHint === false);
    expect(tools.length).toBeGreaterThan(8);
    for (const t of tools) expect(Object.keys((t.inputSchema as any).properties), t.name).toContain("confirmToken");
  });
});

describe("audit log", () => {
  it("writes one line per write with Pro or trial, field names only, also on errors", async () => {
    const audit = join(mkdtempSync(join(tmpdir(), "adoaud-")), "sub", "audit.jsonl");
    const { call } = await connect(["--audit-log", audit, "--confirm-writes", "batch"]);
    await call("wit_work_item_write", createArgs);
    await call("wit_work_item_write", { ...createArgs, workItemType: "Bug" }); // passes the check, then the write fails: error
    const lines = readFileSync(audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ user: "Test User", tool: "wit_work_item_write", action: "create", project: "Alpha", fields: ["System.Title"], ids: [10], count: 1, result: "ok" });
    expect(lines[0].collection).toBe(baseUrl);
    expect(lines[1]).toMatchObject({ result: "error" });
    expect(lines[1].error).toBeTruthy();
    const raw = readFileSync(audit, "utf8");
    expect(raw).not.toContain("SECRET-VALUE");
    expect(raw).not.toContain("test-pat");
  });

  it("stays off on the free plan and the status says why", async () => {
    const audit = join(mkdtempSync(join(tmpdir(), "adoaud-")), "audit.jsonl");
    const dataDir = mkdtempSync(join(tmpdir(), "adomcp-"));
    expiredTrial(dataDir);
    const { call } = await connect(["--data-dir", dataDir, "--audit-log", audit, "--confirm-writes", "batch"]);
    expect((await call("wit_work_item_write", createArgs)).isError).toBe(false);
    expect(existsSync(audit)).toBe(false);
    const status = await call("ado_server_status", {});
    expect(status.text).toContain("Audit log: off (needs Pro or trial)");
    expect(status.text).toContain("Confirm writes: batch");
    expect(status.text).toContain("Undo journal: 1 entries");
  });
});

describe("undo journal", () => {
  it("restores old field values with test /rev, after a preview", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    const upd = await call("wit_work_item_write", updateArgs(1, "Changed"));
    expect(upd.text).toContain("changedFields");
    const list = await call("ado_undo", { action: "list" });
    expect(list.text).toContain("wit_work_item_write");
    seen = [];
    const preview = await call("ado_undo", { action: "undo" });
    expect(preview.text).toContain("confirmToken");
    expect(preview.text).toContain('"backTo": "One"');
    expect(writes().some((s) => s.method === "PATCH")).toBe(false);
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(preview.text) });
    expect(done.isError).toBe(false);
    const patch = JSON.parse(seen.find((s) => s.method === "PATCH")!.body);
    expect(patch).toEqual([
      { op: "test", path: "/rev", value: 99 },
      { op: "add", path: "/fields/System.Title", value: "One" },
    ]);
    const again = await call("ado_undo", { action: "undo" });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("already undone");
  });

  it("refuses when someone changed the item in the meantime", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    await call("wit_work_item_write", updateArgs(1, "Changed"));
    liveRev[1] = 150; // someone else saved
    const preview = await call("ado_undo", { action: "undo" });
    expect(preview.text).toContain("undo will be refused");
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(preview.text) });
    expect(done.text).toContain("changed by someone else");
    expect(done.text).toContain('"undone": false');
    expect(new Set(writes().filter((s) => s.method === "PATCH").map((s) => JSON.parse(s.body)[0].op))).toEqual(new Set(["add", "test"]));
  });

  it("undoes a created work item by setting it to Removed", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    await call("wit_work_item_write", createArgs);
    const preview = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(preview.text) });
    expect(done.isError).toBe(false);
    expect(done.text).toContain("state set to Removed");
    const patch = JSON.parse(writes().filter((s) => s.method === "PATCH").at(-1)!.body);
    expect(patch).toEqual([
      { op: "test", path: "/rev", value: 1 },
      { op: "add", path: "/fields/System.State", value: "Removed" },
    ]);
  });

  it("refuses the whole undo, before any change, when a part DELETEs and destructive actions are off", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    await call("wit_work_item_comment_write", { action: "add", project: "Alpha", workItemId: 1, text: "hi" });
    seen = [];
    const r = await call("ado_undo", { action: "undo" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("needs destructive actions");
    expect(r.text).toContain("comment on work item 1");
    expect(writes().some((s) => s.method !== "GET")).toBe(false);
  });

  it("undoes an added comment", async () => {
    const { call } = await connect(["--confirm-writes", "batch", "--enable-destructive"]);
    await call("wit_work_item_comment_write", { action: "add", project: "Alpha", workItemId: 1, text: "hi" });
    const preview = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(preview.text) });
    expect(done.text).toContain("comment deleted");
    expect(writes().some((s) => s.method === "DELETE" && s.url.includes("/comments/55"))).toBe(true);
  });

  it("free plan can only undo the latest action, and undo does not use up the quota", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "adomcp-"));
    expiredTrial(dataDir);
    const { call, guard } = await connect(["--data-dir", dataDir, "--confirm-writes", "batch"]);
    await call("wit_work_item_write", updateArgs(1, "A"));
    await call("wit_work_item_write", updateArgs(2, "B"));
    expect(guard.usage.writesThisMonth()).toBe(2);
    const first = JSON.parse((await call("ado_undo", { action: "list" })).text.replace(/^[^{]*/, "").replace(/\n<\/ado-data>.*$/s, "")).entries.at(-1).journalId;
    const old = await call("ado_undo", { action: "undo", journalId: first });
    expect(old.isError).toBe(true);
    expect(old.text).toContain("free plan can only undo the latest");
    const preview = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(preview.text) });
    expect(done.isError).toBe(false);
    expect(guard.usage.writesThisMonth()).toBe(2);
  });

  it("undo still works when the free quota is used up", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "adomcp-"));
    expiredTrial(dataDir);
    const { call, guard } = await connect(["--data-dir", dataDir, "--confirm-writes", "batch"]);
    await call("wit_work_item_write", updateArgs(1, "A"));
    guard.usage.addWrites(24);
    expect((await call("wit_work_item_write", updateArgs(2, "B"))).isError).toBe(true);
    const preview = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(preview.text) });
    expect(done.isError).toBe(false);
    expect(guard.usage.writesThisMonth()).toBe(25);
  });

  it("Pro (trial) can undo an older action", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    await call("wit_work_item_write", updateArgs(1, "A"));
    await call("wit_work_item_write", updateArgs(2, "B"));
    const list = (await call("ado_undo", { action: "list" })).text;
    const ids = [...list.matchAll(/"journalId": "([0-9a-f]+)"/g)].map((m) => m[1]);
    const oldest = ids.at(-1)!;
    const preview = await call("ado_undo", { action: "undo", journalId: oldest });
    expect(preview.text).toContain("confirmToken");
  });
});
