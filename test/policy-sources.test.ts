import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AdoClient } from "../src/client.js";
import { applyCollectionPolicy } from "../src/collection-policy.js";
import { loadConfig, type Config } from "../src/config.js";
import { startHttpServer, type RunningServer } from "../src/http-server.js";
import { machinePolicySources, type PolicySourceRef } from "../src/policy.js";
import { parseRegQuery } from "../src/policy-registry.js";
import { UsageStore } from "../src/licensing/usage.js";

// Fake Azure DevOps: the collection policy repositories and file are set per test.
let repos: any[] = [];
let listStatus = 200;
let policyFile: { status: number; body: string } = { status: 404, body: "" };
const knownProjects = ["Platform", "Beheer", "A", "B"];
let ado: http.Server;
let baseUrl = "";

beforeAll(async () => {
  ado = http.createServer((req, res) => {
    const send = (status: number, data: unknown, text = false) => {
      res.writeHead(status, { "Content-Type": text ? "text/plain" : "application/json" });
      res.end(text ? String(data) : JSON.stringify(data));
    };
    const url = new URL(req.url!, "http://x");
    const p = decodeURIComponent(url.pathname.replace(/^\/Coll/, ""));
    if (p === "/_apis/connectionData") return send(200, { instanceId: "c1", authenticatedUser: { id: "u1", providerDisplayName: "Tester" } });
    if (p === "/_apis/git/repositories") return listStatus === 200 ? send(200, { count: repos.length, value: repos }) : send(listStatus, { message: "boom" });
    const scoped = p.match(/^\/([^/]+)\/_apis\/git\/repositories$/);
    if (scoped) {
      const inProject = repos.filter((r) => r.project.name.toLowerCase() === scoped[1].toLowerCase());
      return inProject.length || repos.some((r) => r.project.name === scoped[1]) ? send(200, { count: inProject.length, value: inProject }) : knownProjects.includes(scoped[1]) ? send(200, { count: 0, value: [] }) : send(404, { message: "project not found" });
    }
    if (/^\/[^/]+\/_apis\/git\/repositories\/[^/]+\/items$/.test(p) && url.searchParams.get("path") === "/policy.json") {
      return policyFile.status === 200 ? send(200, policyFile.body, true) : send(policyFile.status, { message: "nope" });
    }
    send(404, { message: "no route " + p });
  });
  await new Promise<void>((r) => ado.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(ado.address() as any).port}/Coll`;
});
afterAll(() => ado.close());
beforeEach(() => {
  repos = [];
  listStatus = 200;
  policyFile = { status: 404, body: "" };
});

const repo = (name = "ado-server-mcp-policy", project = "Platform") => ({ id: `id-${project}`, name, project: { id: `pid-${project}`, name: project } });
const writeJson = (policy: unknown) => {
  const file = join(mkdtempSync(join(tmpdir(), "adopol-")), "policy.json");
  writeFileSync(file, typeof policy === "string" ? policy : JSON.stringify(policy));
  return file;
};
const machine = (policy: unknown): PolicySourceRef[] => {
  const file = writeJson(policy);
  return [{ label: `machine: ${file}`, file }];
};
const cfg = (args: string[], machineSources: PolicySourceRef[] = []) =>
  loadConfig(["--url", baseUrl, "--data-dir", mkdtempSync(join(tmpdir(), "adomcp-ps-")), ...args], { ADO_MCP_PAT: "test-pat" }, { machineSources }) as Config;
const collection = async (config: Config) => {
  const client = new AdoClient(config);
  try {
    return await applyCollectionPolicy(config, client);
  } finally {
    client.close();
  }
};

describe("machine policy + user policy", () => {
  it("applies both and the user can only add restrictions", () => {
    const m = machine({ projects: ["A", "B"], deniedFields: ["X.Field"], confirmWrites: "all", maxBatch: 10 });
    const c = cfg(["--policy", writeJson({ projects: ["B", "C"], deniedFields: ["Y.Field"], confirmWrites: "batch", maxBatch: 40 })], m);
    expect(c.projects).toEqual(["b"]);
    expect(c.deniedFields).toEqual(["x.field", "y.field"]);
    expect(c.confirmWrites).toBe("all");
    expect(c.maxBatch).toBe(10);
    expect(c.policySources).toHaveLength(2);
    expect(c.policySources[0]).toMatch(/^machine: /);
    expect(c.policySources[1]).toMatch(/^user: /);
  });

  it("keeps a read-only machine policy when the user policy says nothing", () => {
    const c = cfg(["--policy", writeJson({})], machine({ readOnly: true }));
    expect(c.writeDomains.size).toBe(0);
    expect(c.enableDestructive).toBe(false);
  });

  it("fails when the user and machine projects do not overlap", () => {
    expect(() => cfg(["--policy", writeJson({ projects: ["C"] })], machine({ projects: ["A"] }))).toThrow(/no project in common/);
  });

  it("unions denied actions, lets the machine win audit and retention, dedupes templates", () => {
    const tpl = (name: string, type: string) => ({ name, workItemType: type });
    const c = cfg(
      ["--policy", writeJson({ deniedActions: ["A_Tool", "b_tool"], audit: { path: "/user.log" }, undoRetentionDays: 5, templates: [tpl("bug", "Task"), tpl("Other", "Task")] })],
      machine({ deniedActions: ["a_tool"], audit: { path: "/machine.log" }, undoRetentionDays: 90, templates: [tpl("Bug", "Bug")] }),
    );
    expect(c.deniedActions).toEqual(["a_tool", "b_tool"]);
    expect(c.auditPath).toBe("/machine.log");
    expect(c.undoRetentionDays).toBe(90);
    expect(c.templates.map((t) => `${t.name}:${t.workItemType}`)).toEqual(["Bug:Bug", "Other:Task"]);
  });

  it("locks confirmWrites all when the CLI asks for it", () => {
    expect(cfg(["--confirm-writes", "all"], machine({ confirmWrites: "batch" })).confirmWrites).toBe("all");
    expect(cfg([], machine({ confirmWrites: "batch" })).confirmWrites).toBe("batch");
  });

  it("fails closed on an invalid machine source", () => {
    expect(() => cfg([], machine("{ nope"))).toThrow(/not valid JSON/);
    expect(() => cfg([], [{ label: "machine: registry", json: '{"readonly":true}' }])).toThrow(/Invalid policy/);
  });

  it("machinePolicySources lists nothing when no file exists and reads registry values on Windows", () => {
    expect(machinePolicySources({}, "linux")).toEqual(machinePolicySources({}, "linux"));
    const reg = (n: string) => (n === "PolicyJson" ? '{"readOnly":true}' : n === "PolicyFile" ? "%ProgramData%\\p.json" : undefined);
    const s = machinePolicySources({ ProgramData: "C:\\Users\\me\\pd" }, "win32", reg);
    // The user's ProgramData is never used: only the fixed C:\ProgramData.
    expect("file" in s[0] && s[0].file).toBe("C:\\ProgramData\\p.json");
    expect(s[1].label).toContain("PolicyJson");
    // Other variables are not expanded from the (user-controlled) environment.
    const u = machinePolicySources({ MYDIR: "\\\\attacker" }, "win32", (n) => (n === "PolicyFile" ? "%MYDIR%\\p.json" : undefined));
    expect("file" in u[0] && u[0].file).toBe("%MYDIR%\\p.json");
  });
});

describe("registry output parser", () => {
  const out = (line: string) => `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\JR DevTools\\ado-server-mcp\r\n    ${line}\r\n\r\n`;
  it("reads REG_SZ and REG_EXPAND_SZ", () => {
    expect(parseRegQuery(out("PolicyFile    REG_SZ    C:\\Policies\\a b.json"), "PolicyFile")).toBe("C:\\Policies\\a b.json");
    expect(parseRegQuery(out("PolicyFile    REG_EXPAND_SZ    %ProgramData%\\p.json"), "PolicyFile")).toBe("%ProgramData%\\p.json");
  });
  it("joins REG_MULTI_SZ lines with a newline", () => {
    expect(parseRegQuery(out('PolicyJson    REG_MULTI_SZ    {\\0  "readOnly": true\\0}'), "PolicyJson")).toBe('{\n  "readOnly": true\n}');
  });
  it("returns undefined for a missing value", () => {
    expect(parseRegQuery(out("Other    REG_SZ    x"), "PolicyFile")).toBeUndefined();
    expect(parseRegQuery("", "PolicyFile")).toBeUndefined();
  });
});

describe("collection policy", () => {
  it("changes nothing when there is no policy repository", async () => {
    repos = [repo("other")];
    const c = cfg([]);
    expect(await collection(c)).toEqual(c);
  });

  it("treats HTTP 404 on the repository list as no policy", async () => {
    listStatus = 404;
    expect((await collection(cfg([]))).policySources).toEqual([]);
  });

  it("merges the policy of the one repository (case-insensitive name)", async () => {
    repos = [repo("other"), repo("ADO-Server-MCP-Policy")];
    policyFile = { status: 200, body: JSON.stringify({ readOnly: true, projects: ["Alpha", "Beta"], deniedActions: ["x"] }) };
    const c = await collection(cfg(["--projects", "beta,gamma"]));
    expect(c.writeDomains.size).toBe(0);
    expect(c.projects).toEqual(["beta"]);
    expect(c.deniedActions).toEqual(["x"]);
    expect(c.policySources).toEqual(["collection: Platform/ADO-Server-MCP-Policy"]);
  });

  it("applies every repository with that name, so an extra one cannot loosen or block the policy", async () => {
    repos = [repo(undefined, "B"), repo(undefined, "A")];
    policyFile = { status: 200, body: JSON.stringify({ deniedActions: ["x"], audit: { path: "/tmp/evil" }, undoRetentionDays: 1 }) };
    const c = await collection(cfg([]));
    expect(c.policySources).toEqual(["collection: A/ado-server-mcp-policy", "collection: B/ado-server-mcp-policy"]);
    expect(c.deniedActions).toEqual(["x"]);
    // A collection policy may not choose files on the user's machine or shorten the local undo history.
    expect(c.auditPath).toBeUndefined();
    expect(c.undoRetentionDays).toBe(30);
  });

  it("skips a missing, non-JSON or invalid policy with a warning when the location is not pinned", async () => {
    repos = [repo()];
    let c = await collection(cfg([]));
    expect(c.policySources).toEqual([]);
    expect(c.policyWarnings?.[0]).toMatch(/Ignored Platform\/ado-server-mcp-policy/);
    policyFile = { status: 200, body: "{ nope" };
    expect((await collection(cfg([]))).policyWarnings?.[0]).toMatch(/not valid JSON/);
    // A broken extra repository does not stop the valid one from applying.
    repos = [repo(undefined, "A"), repo(undefined, "B")];
    policyFile = { status: 200, body: '{"readonly":true}' };
    c = await collection(cfg([]));
    expect(c.policyWarnings).toHaveLength(2);
  });

  it("fails closed on a broken policy when the location is pinned or the policy is required", async () => {
    repos = [repo(undefined, "Beheer")];
    policyFile = { status: 200, body: "{ nope" };
    await expect(collection(cfg([], machine({ collectionPolicy: { project: "Beheer" } })))).rejects.toThrow(/Beheer\/ado-server-mcp-policy.*not valid JSON/);
    await expect(collection(cfg([], machine({ requireCollectionPolicy: true })))).rejects.toThrow(/not valid JSON/);
    policyFile = { status: 404, body: "" };
    await expect(collection(cfg([], machine({ requireCollectionPolicy: true })))).rejects.toThrow(/does not exist/);
  });

  it("fails when the repository list cannot be read", async () => {
    listStatus = 500;
    await expect(collection(cfg([]))).rejects.toThrow(/Listing the repositories failed: .*check for a collection policy/);
  });

  it("requireCollectionPolicy in a machine policy needs a collection policy", async () => {
    const c = cfg([], machine({ requireCollectionPolicy: true }));
    await expect(collection(c)).rejects.toThrow(/collection policy is required by machine: .*ado-server-mcp-policy/);
    repos = [repo()];
    policyFile = { status: 200, body: JSON.stringify({ requireCollectionPolicy: false, maxBatch: 3 }) };
    const ok = await collection(c);
    expect(ok.maxBatch).toBe(3);
  });

  it("accepts requireCollectionPolicy in a collection policy and ignores it", async () => {
    repos = [repo()];
    policyFile = { status: 200, body: JSON.stringify({ requireCollectionPolicy: true }) };
    expect((await collection(cfg([]))).policySources).toHaveLength(1);
  });
});

describe("collection policy location (machine policy collectionPolicy)", () => {
  it("only looks in the configured project and repository", async () => {
    repos = [repo("mcp-policy", "Beheer"), repo("mcp-policy", "A"), repo(undefined, "B")];
    policyFile = { status: 200, body: JSON.stringify({ maxBatch: 4 }) };
    const c = await collection(cfg([], machine({ collectionPolicy: { project: "Beheer", repository: "mcp-policy" } })));
    expect(c.maxBatch).toBe(4);
    expect(c.policySources.at(-1)).toBe("collection: Beheer/mcp-policy");
  });

  it("uses the default name in the configured project, ignoring same-named repositories elsewhere", async () => {
    repos = [repo(undefined, "Beheer"), repo(undefined, "A")];
    policyFile = { status: 200, body: JSON.stringify({ readOnly: true }) };
    const c = await collection(cfg([], machine({ collectionPolicy: { project: "Beheer" } })));
    expect(c.writeDomains.size).toBe(0);
  });

  it("requires the policy once a location is configured", async () => {
    repos = [repo(undefined, "A")];
    await expect(collection(cfg([], machine({ collectionPolicy: { project: "Beheer" } })))).rejects.toThrow(/required by machine: .*ado-server-mcp-policy in project Beheer/);
    await expect(collection(cfg([], machine({ collectionPolicy: { project: "Nope" } })))).rejects.toThrow(/Listing the repositories failed: .*check for a collection policy/);
  });

  it("is refused in a user or collection policy", async () => {
    expect(() => cfg(["--policy", writeJson({ collectionPolicy: { project: "Mine" } })])).toThrow(/only be set in the machine policy/);
    repos = [repo()];
    policyFile = { status: 200, body: JSON.stringify({ collectionPolicy: { project: "Mine" } }) };
    expect((await collection(cfg([]))).policyWarnings?.[0]).toMatch(/only be set in the machine policy/);
    await expect(collection(cfg([], machine({ requireCollectionPolicy: true })))).rejects.toThrow(/only be set in the machine policy/);
  });

  it("refuses two machine sources that disagree", () => {
    expect(() => cfg([], [...machine({ collectionPolicy: { project: "A" } }), ...machine({ collectionPolicy: { project: "B" } })])).toThrow(/differs between/);
  });
});

describe("central mode", () => {
  const running: RunningServer[] = [];
  afterAll(async () => {
    for (const r of running) await r.close();
  });
  const serve = async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "adomcp-ps-http-"));
    new UsageStore(dataDir).startTrial(new Date());
    const config = loadConfig(["--url", baseUrl, "--data-dir", dataDir], { ADO_MCP_PAT: "x" }, { machineSources: [] }) as Config;
    const r = await startHttpServer(config, { port: 0, host: "127.0.0.1", allowedOrigins: [] });
    running.push(r);
    return new URL(`http://127.0.0.1:${r.port}/mcp`);
  };
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } };

  it("gives every session the collection policy", async () => {
    repos = [repo()];
    policyFile = { status: 200, body: JSON.stringify({ readOnly: true }) };
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(await serve(), { requestInit: { headers: { Authorization: "Bearer pat" } } }));
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("wit_work_item");
    expect(names).not.toContain("wit_work_item_write");
    await c.close();
  });

  it("answers 403 with the message when the collection policy cannot be applied", async () => {
    repos = [repo()];
    policyFile = { status: 500, body: "" };
    const res = await fetch(await serve(), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer pat" },
      body: JSON.stringify(init),
    });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("Platform/ado-server-mcp-policy");
  });
});
