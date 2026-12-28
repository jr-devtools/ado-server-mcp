import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type Config } from "../src/config.js";
import { createServer } from "../src/server.js";
import { UsageStore } from "../src/licensing/usage.js";

interface Seen { method: string; url: string; body: string }
let seen: Seen[] = [];
let server: http.Server;
let baseUrl = "";
let nextId = 100;

const wi = (id: number, f: Record<string, unknown>, rev = 1) => ({ id, rev, fields: { "System.Id": id, "System.TeamProject": "Alpha", "System.WorkItemType": "Task", ...f } });
const workItems: Record<number, any> = {
  1: wi(1, { "System.Title": "One", "System.State": "Active", "System.Tags": "Red; blue", "System.AssignedTo": { displayName: "Ann" }, "Microsoft.VSTS.Scheduling.RemainingWork": 4, "Microsoft.VSTS.Scheduling.OriginalEstimate": 8 }, 3),
  2: wi(2, { "System.Title": "Two", "System.State": "New", "System.AssignedTo": { displayName: "Ann" }, "Microsoft.VSTS.Scheduling.RemainingWork": 2 }),
  3: wi(3, { "System.Title": "Three", "System.State": "Active", "System.Tags": "Blocked" }),
  4: wi(4, { "System.Title": "Four", "System.State": "Active", "System.AssignedTo": { displayName: "Ann", uniqueName: "ann@example.com" } }),
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method!, url: req.url!, body });
      const u = new URL(req.url!, "http://x");
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const p = decodeURIComponent(u.pathname.replace(/^\/Coll/, ""));
      if (p === "/_apis/connectionData") return json(200, { instanceId: "i", authenticatedUser: { providerDisplayName: "Test User" } });
      if (p === "/_apis/projects/Alpha") return json(200, { id: "a", name: "Alpha", defaultTeam: { name: "Alpha Team" } });
      if (p === "/_apis/wit/workitemsbatch") return json(200, { value: (JSON.parse(body).ids as number[]).map((i) => workItems[i]).filter(Boolean) });
      if (p === "/_apis/wit/wiql" || p === "/Alpha/_apis/wit/wiql" || p === "/Alpha/Alpha Team/_apis/wit/wiql") {
        const q: string = JSON.parse(body).query;
        if (q.includes("Titel")) return json(400, { message: "TF51005: The query references a field that does not exist. The error is caused by «System.Titel»." });
        if (q.includes("SELEC ")) return json(400, { message: "TF51006: The WIQL query string has a syntax error near 'SELEC'." });
        if (q.includes("MANY")) return json(200, { workItems: [1, 2, 3].map((id) => ({ id })) });
        if (q.includes("Blocked")) return json(200, { workItems: [{ id: 3 }] });
        return json(200, { queryType: "flat", columns: [{ referenceName: "System.Id" }], workItems: [{ id: 1 }, { id: 2 }] });
      }
      if (p === "/_apis/wit/fields" || p === "/Alpha/_apis/wit/fields") return json(200, { value: [{ name: "Title", referenceName: "System.Title", type: "string" }, { name: "State", referenceName: "System.State", type: "string" }] });
      const m = p.match(/^\/_apis\/wit\/workitems\/(\d+)$/);
      if (m && req.method === "PATCH" && body.includes("Invalid")) return json(400, { message: "TF401320: Rule Error for field State. Error code: Required, InvalidListValue." });
      if (m && req.method === "PATCH" && m[1] === "3" && body.includes("Bogus") && !u.searchParams.has("validateOnly")) return json(400, { message: "TF401320: Rule error for field State." });
      if (m && req.method === "PATCH") return json(200, { ...workItems[Number(m[1])], rev: 50 });
      if (m && req.method === "GET") return json(200, workItems[Number(m[1])]);
      if (p === "/Alpha/_apis/wit/queries/My Queries" && req.method === "POST") return json(200, { id: "q1", name: JSON.parse(body).name, path: "My Queries/x" });
      if (p === "/Alpha/_apis/wit/workitemtypes/Task") return json(200, { name: "Task", states: [{ name: "New" }, { name: "Removed" }] });
      if (/^\/Alpha\/_apis\/wit\/workitems\/\$/.test(p) && req.method === "POST" && u.searchParams.get("validateOnly") === "true") return json(200, wi(0, {}));
      if (/^\/Alpha\/_apis\/wit\/workitems\/\$/.test(p) && req.method === "POST") {
        const created = wi(nextId++, { "System.Title": "x" });
        workItems[created.id] = created;
        // Linking a child bumps the parent's revision, like the real server.
        const rel = (JSON.parse(body) as any[]).find((o) => o.path === "/relations/-");
        const parent = rel ? workItems[Number(String(rel.value.url).split("/").pop())] : undefined;
        if (parent) parent.rev += 1;
        return json(200, created);
      }
      if (p === "/Alpha/Alpha Team/_apis/work/teamsettings/iterations") return json(200, { value: [{ id: "it1", name: "Sprint 1", path: "Alpha\\Sprint 1", attributes: {} }] });
      if (p === "/Alpha/Alpha Team/_apis/work/teamsettings/iterations/it1/workitems") return json(200, { workItemRelations: [1, 2, 3].map((id) => ({ target: { id } })) });
      if (p === "/Alpha/_apis/git/pullrequests") {
        return json(200, { value: [{ pullRequestId: 9, title: "Fix", creationDate: new Date(Date.now() - 2 * 86_400_000).toISOString(), createdBy: { id: "u1", displayName: "Ann" }, reviewers: [{ displayName: "Bob", vote: 0 }], repository: { id: "r1" } }] });
      }
      if (p === "/Alpha/_apis/git/repositories/r1/pullRequests/9/threads") {
        return json(200, { value: [{ comments: [{ commentType: "text", author: { id: "u2" }, publishedDate: new Date(Date.now() - 86_400_000).toISOString() }] }] });
      }
      if (p === "/Alpha/_apis/wit/classificationnodes/iterations/Sprint 1") return json(200, { id: 11, name: "Sprint 1" });
      if (p === "/Alpha/_apis/build/definitions/7") return json(200, { id: 7, name: "CI", repository: { id: "r1", name: "app", type: "TfsGit" } });
      if (p === "/Alpha/_apis/build/definitions/8") return json(200, { id: 8, name: "CI2", repository: { id: "r403", name: "secret", type: "TfsGit" } });
      if (p === "/_apis/git/repositories/r403/refs") return json(403, { message: "Access denied: the token has no Code (read) scope." });
      if (p === "/_apis/git/repositories/r1/refs") return json(200, { value: u.searchParams.get("filter") === "heads/main" ? [{ name: "refs/heads/main" }] : [] });
      if (p === "/Alpha/_apis/git/repositories/r1") return json(200, { id: "r1", name: "app", project: { name: "Alpha" } });
      if (p === "/Alpha/_apis/git/repositories/r1/pullrequests/9/threads/5") return json(200, { id: 5, status: "active" });
      json(404, { message: `No route ${p}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/Coll`;
});
afterAll(() => server.close());
beforeEach(() => {
  seen = [];
  nextId = 100;
  for (const k of Object.keys(workItems)) if (Number(k) >= 100) delete workItems[Number(k)];
  delete workItems[1].relations;
});

async function connect(args: string[] = [], opts: { pro?: boolean; setup?: (dir: string) => void } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "adofeat-"));
  opts.setup?.(dataDir);
  const config = loadConfig(["--url", baseUrl, "--data-dir", dataDir, ...args], { ADO_MCP_PAT: "test-pat" }) as Config;
  const { server: mcp, guard } = createServer(config);
  if (opts.pro) guard.usage.startTrial(new Date());
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c: any) => c.text).join("\n"), isError: Boolean(r.isError) };
  };
  return { call, guard, dataDir };
}
const tokenOf = (text: string) => text.match(/confirmToken "([0-9a-f]+)"/)![1];
const dataOf = (text: string) => JSON.parse(text.replace(/^[^{]*/, "").replace(/\n<\/ado-data>.*$/s, ""));
const expiredTrial = (dir: string) => new UsageStore(dir).startTrial(new Date(Date.now() - 15 * 86_400_000));
const patches = () => seen.filter((s) => s.method === "PATCH" && !s.url.includes("validateOnly=true")).map((s) => ({ url: s.url, body: JSON.parse(s.body) }));

describe("wit_bulk_update", () => {
  it("previews old -> new, then patches each item, journals and counts per item", async () => {
    const { call, guard } = await connect();
    const args = { ids: [1, 2], operations: { state: "Closed" } };
    const prev = await call("wit_bulk_update", args);
    expect(prev.text).toContain("confirmToken");
    expect(prev.text).toContain('"old": "Active"');
    expect(prev.text).toContain('"new": "Closed"');
    expect(patches()).toHaveLength(0);
    const done = await call("wit_bulk_update", { ...args, confirmToken: tokenOf(prev.text) });
    expect(done.isError).toBe(false);
    expect(patches()).toHaveLength(2);
    expect(patches()[0].body).toEqual([
      { op: "test", path: "/rev", value: 3 },
      { op: "add", path: "/fields/System.State", value: "Closed" },
    ]);
    expect(guard.usage.writesThisMonth(new Date())).toBe(2);
    const undo = await call("ado_undo", { action: "list" });
    expect(undo.text).toContain("wit_bulk_update");
    expect(undo.text).toContain('"items": [');
    const preview = await call("ado_undo", { action: "undo" });
    expect(preview.text).toContain('"backTo": "Active"');
  });

  it("counts only the items that really changed", async () => {
    const { call, guard } = await connect();
    const args = { ids: [1, 3], operations: { state: "Bogus" } };
    const prev = await call("wit_bulk_update", args);
    const done = await call("wit_bulk_update", { ...args, confirmToken: tokenOf(prev.text) });
    expect(done.text).toContain('"failed": 1');
    expect(guard.usage.writesThisMonth(new Date())).toBe(1);
  });

  it("always previews a bulk, also with --confirm-writes batch and one item", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    const r = await call("wit_bulk_update", { ids: [1], operations: { state: "Closed" } });
    expect(r.text).toContain("confirmToken");
    expect(patches()).toHaveLength(0);
  });

  it("refuses ids and wiql together", async () => {
    const { call } = await connect();
    const r = await call("wit_bulk_update", { ids: [1], wiql: "SELECT [System.Id] FROM WorkItems", operations: { state: "Closed" } });
    expect(r.text).toContain('either "wiql" or "ids", not both');
  });

  it("refuses a batch the server would reject before showing a preview", async () => {
    const { call } = await connect();
    const r = await call("wit_bulk_update", { ids: [1, 2], operations: { state: "Invalid" } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cannot update work item 1: TF401320");
    expect(r.text).toContain("Nothing has been changed");
    expect(r.text).not.toContain("confirmToken");
    expect(patches()).toHaveLength(0);
  });

  it("undoes a linkTo even when the server adds the project id to the link URL", async () => {
    const { call } = await connect();
    const args = { ids: [1], operations: { state: "Closed", linkTo: { id: 2 } } };
    const prev = await call("wit_bulk_update", args);
    await call("wit_bulk_update", { ...args, confirmToken: tokenOf(prev.text) });
    workItems[1].relations = [
      { rel: "System.LinkTypes.Hierarchy-Reverse", url: `${baseUrl}/a/_apis/wit/workItems/3` },
      { rel: "System.LinkTypes.Related", url: `${baseUrl}/a/_apis/wit/workItems/2` },
    ];
    seen = [];
    const up = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(up.text) });
    expect(done.isError).toBe(false);
    const body = patches()[0].body;
    expect(body).toContainEqual({ op: "remove", path: "/relations/1" });
    expect(body).toContainEqual({ op: "add", path: "/fields/System.State", value: "Active" });
  });

  it("refuses more than maxBatch items and says how to narrow", async () => {
    const { call } = await connect(["--max-batch", "2"]);
    const r = await call("wit_bulk_update", { wiql: "SELECT [System.Id] FROM WorkItems -- MANY", operations: { state: "Closed" } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("maximum per batch is 2 (set by --max-batch)");
    expect(r.text).toContain("narrow the query");
    expect(r.text).toContain("Ask the user before splitting");
    const ids = await call("wit_bulk_update", { ids: [1, 2, 3], operations: { state: "Closed" } });
    expect(ids.isError).toBe(true);
    expect(patches()).toHaveLength(0);
  });

  it("adds and removes tags case-insensitively without duplicates", async () => {
    const { call } = await connect();
    const args = { ids: [1], operations: { addTags: ["RED", "green"], removeTags: ["BLUE"] } };
    const prev = await call("wit_bulk_update", args);
    const r = await call("wit_bulk_update", { ...args, confirmToken: tokenOf(prev.text) });
    expect(r.isError).toBe(false);
    expect(patches()[0].body[1]).toEqual({ op: "replace", path: "/fields/System.Tags", value: "Red; green" });
  });
});

describe("wit_wiql_helper", () => {
  it("suggests the closest field for an unknown field", async () => {
    const { call } = await connect();
    const r = await call("wit_wiql_helper", { action: "validate", project: "Alpha", wiql: "SELECT [System.Id] FROM WorkItems WHERE [System.Titel] = 'x'" });
    expect(r.text).toContain('"valid": false');
    expect(r.text).toContain("Did you mean");
    expect(r.text).toContain("System.Title");
    expect(seen.find((s) => s.url.includes("wiql"))!.url).toContain("%24top=1");
  });

  it("shows syntax errors plainly and accepts valid queries", async () => {
    const { call } = await connect();
    const bad = await call("wit_wiql_helper", { action: "validate", wiql: "SELEC x" });
    expect(bad.text).toContain("syntax error near 'SELEC'");
    const ok = await call("wit_wiql_helper", { action: "validate", wiql: "SELECT [System.Id] FROM WorkItems" });
    expect(ok.text).toContain('"valid": true');
  });

  it("saves a query only after confirmation, with the separate write tool", async () => {
    const { call } = await connect();
    const args = { project: "Alpha", name: "Mine", wiql: "SELECT [System.Id] FROM WorkItems" };
    const prev = await call("wit_wiql_save", args);
    expect(prev.text).toContain("confirmToken");
    expect(seen.some((s) => s.method === "POST" && s.url.includes("/queries/"))).toBe(false);
    const done = await call("wit_wiql_save", { ...args, confirmToken: tokenOf(prev.text) });
    expect(done.text).toContain("q1");
  });
});

describe("wit_template", () => {
  const tpl = { name: "feature", workItemType: "Task", fields: { "System.Description": "By {{me}}" }, children: [{ workItemType: "Task", title: "Design {{parentTitle}}" }, { workItemType: "Task", title: "Build" }] };
  const setup = (dir: string) => {
    mkdirSync(join(dir, "templates"));
    writeFileSync(join(dir, "templates", "feature.json"), JSON.stringify(tpl));
  };

  it("applies a template with Pro: parent, linked children, journal", async () => {
    const { call, guard } = await connect([], { pro: true, setup });
    const list = await call("wit_template", { action: "list" });
    expect(list.text).toContain("feature");
    const args = { project: "Alpha", template: "feature", title: "Login" };
    const prev = await call("wit_template_apply", args);
    expect(prev.text).toContain("Design Login");
    expect(prev.text).toContain("By Test User");
    const done = await call("wit_template_apply", { ...args, confirmToken: tokenOf(prev.text) });
    expect(done.isError).toBe(false);
    const posts = seen.filter((s) => s.method === "POST" && !s.url.includes("validateOnly=true") && s.url.includes("workitems/$Task")).map((s) => JSON.parse(s.body));
    expect(posts).toHaveLength(3);
    expect(posts[1]).toContainEqual({ op: "add", path: "/fields/System.Title", value: "Design Login" });
    expect(posts[1].find((o: any) => o.path === "/relations/-").value.rel).toBe("System.LinkTypes.Hierarchy-Reverse");
    expect(posts[1].find((o: any) => o.path === "/relations/-").value.url).toContain("/workItems/100");
    expect(guard.usage.writesThisMonth(new Date())).toBe(3);
    expect((await call("ado_undo", { action: "list" })).text).toContain("wit_template");
  });

  it("refuses without Pro once the trial has ended", async () => {
    const { call } = await connect([], { setup: (dir) => { setup(dir); expiredTrial(dir); } });
    const r = await call("wit_template", { action: "list" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Pro");
    expect(r.text).toContain("trial has ended");
  });

  it("starts the trial at the first use of a Pro-only feature", async () => {
    const { call, guard } = await connect([], { setup });
    expect(guard.usage.trialStartedAt()).toBeUndefined();
    const r = await call("wit_template", { action: "list" });
    expect(r.isError).toBe(false);
    expect(guard.usage.trialStartedAt()).toBeDefined();
    const fresh = await connect();
    expect((await fresh.call("report", { action: "blockers", project: "Alpha" })).isError).toBe(false);
    expect(fresh.guard.usage.trialStartedAt()).toBeDefined();
    const fresh2 = await connect();
    await fresh2.call("ado_undo", { action: "list" });
    expect(fresh2.guard.usage.trialStartedAt()).toBeDefined();
  });

  it("undoes a template: children first, one PATCH each, the parent tested against its bumped revision", async () => {
    const { call } = await connect(["--confirm-writes", "batch"], { pro: true, setup });
    const args = { project: "Alpha", template: "feature", title: "Login" };
    const prev = await call("wit_template_apply", args);
    await call("wit_template_apply", { ...args, confirmToken: tokenOf(prev.text) });
    expect(workItems[100].rev).toBe(3); // two children linked
    seen = [];
    const up = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(up.text) });
    expect(done.isError).toBe(false);
    expect(done.text).toContain('"undone": true');
    const ps = patches();
    expect(ps.map((x) => x.url)).toEqual(["/Coll/_apis/wit/workitems/102?api-version=7.0", "/Coll/_apis/wit/workitems/101?api-version=7.0", "/Coll/_apis/wit/workitems/100?api-version=7.0"]);
    expect(ps[2].body).toEqual([{ op: "test", path: "/rev", value: 3 }, { op: "add", path: "/fields/System.State", value: "Removed" }]);
    expect(ps[0].body[0]).toEqual({ op: "test", path: "/rev", value: 1 });
  });

  it("wit_template_apply is a write tool: hidden in read-only mode", async () => {
    const { call } = await connect(["--read-only"], { pro: true, setup });
    expect((await call("wit_template", { action: "list" })).isError).toBe(false);
    const r = await call("wit_template_apply", { project: "Alpha", template: "feature", title: "x" });
    expect(r.isError).toBe(true);
    expect((await call("wit_wiql_save", { project: "Alpha", name: "n", wiql: "x" })).isError).toBe(true);
    expect(seen.some((s) => s.method === "POST")).toBe(false);
  });
});

describe("report", () => {
  it("sprint_status counts per state and person, remaining work and missing estimates (free)", async () => {
    const { call } = await connect();
    const r = await call("report", { action: "sprint_status", project: "Alpha" });
    expect(r.isError).toBe(false);
    const d = JSON.parse(r.text.replace(/^[^{]*/, "").replace(/\n<\/ado-data>.*$/s, ""));
    expect(d.totalItems).toBe(3);
    expect(d.byState).toEqual({ Active: 2, New: 1 });
    expect(d.byAssignee).toEqual({ Ann: 2, Unassigned: 1 });
    expect(d.remainingWork).toBe(6);
    expect(d.withoutEstimate.count).toBe(2);
    expect(d.iteration.name).toBe("Sprint 1");
  });

  it("pr_wait_time works with Pro", async () => {
    const { call } = await connect([], { pro: true });
    const r = await call("report", { action: "pr_wait_time", project: "Alpha" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"openPullRequests": 1');
    expect(r.text).toContain("Bob");
    expect(r.text).toContain('"hoursToFirstReview": 24');
  });

  it("blockers works with Pro and skips failing sub-queries", async () => {
    const { call } = await connect([], { pro: true });
    const r = await call("report", { action: "blockers", project: "Alpha" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("blockedTag");
  });

  it("refuses non-sprint reports without Pro once the trial has ended", async () => {
    const { call } = await connect([], { setup: expiredTrial });
    for (const action of ["blockers", "cycle_time", "pr_wait_time", "release_notes", "standup"]) {
      const r = await call("report", { action, project: "Alpha" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("Pro");
    }
  });
});

describe("review fixes", () => {
  it("groups several changes on one work item into ONE patch with a single test /rev", async () => {
    const { call } = await connect();
    const args = { ids: [1], operations: { state: "Closed", linkTo: { id: 2, type: "related" } } };
    const prev = await call("wit_bulk_update", args);
    await call("wit_bulk_update", { ...args, confirmToken: tokenOf(prev.text) });
    workItems[1].relations = [{ rel: "System.LinkTypes.Related", url: new URL("_apis/wit/workItems/2", baseUrl + "/").toString() }];
    seen = [];
    const up = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(up.text) });
    expect(done.isError).toBe(false);
    expect(patches()).toHaveLength(1);
    expect(patches()[0].body).toEqual([
      { op: "test", path: "/rev", value: 50 },
      { op: "add", path: "/fields/System.State", value: "Active" },
      { op: "remove", path: "/relations/0" },
    ]);
  });

  it("restores several unlinked relations in one patch", async () => {
    const { call } = await connect(["--confirm-writes", "batch"]);
    const r1 = { rel: "System.LinkTypes.Related", url: new URL("_apis/wit/workItems/2", baseUrl + "/").toString() };
    workItems[1].relations = [r1, { ...r1 }];
    await call("wit_work_item_link_write", { action: "unlink", id: 1, linkToId: 2 });
    seen = [];
    const up = await call("ado_undo", { action: "undo" });
    const done = await call("ado_undo", { action: "undo", confirmToken: tokenOf(up.text) });
    expect(done.isError).toBe(false);
    expect(patches()).toHaveLength(1);
    expect(patches()[0].body.filter((o: any) => o.op === "test")).toHaveLength(1);
    expect(patches()[0].body.filter((o: any) => o.path === "/relations/-")).toHaveLength(2);
  });

  it("update_batch and add_child record ONE journal entry per call", async () => {
    const { call } = await connect();
    const batch = { action: "update_batch", updates: [{ id: 1, fields: [{ path: "System.Title", value: "A" }] }, { id: 2, fields: [{ path: "System.Title", value: "B" }] }] };
    const p1 = await call("wit_work_item_write", batch);
    await call("wit_work_item_write", { ...batch, confirmToken: tokenOf(p1.text) });
    const child = { action: "add_child", project: "Alpha", id: 1, workItemType: "Task", children: [{ title: "c1" }, { title: "c2" }] };
    const p2 = await call("wit_work_item_write", child);
    await call("wit_work_item_write", { ...child, confirmToken: tokenOf(p2.text) });
    const list = dataOf((await call("ado_undo", { action: "list" })).text);
    expect(list.entries).toHaveLength(2);
    expect(list.entries[0].items).toEqual([100, 101]);
    expect(list.entries[1].items).toEqual([1, 2]);
  });

  it("binds the confirm token to the resolved selection (ids and revisions)", async () => {
    const { call } = await connect();
    const args = { wiql: "SELECT [System.Id] FROM WorkItems", operations: { state: "Closed" } };
    const prev = await call("wit_bulk_update", args);
    const token = tokenOf(prev.text);
    workItems[1].rev = 9; // an item changed after the preview
    try {
      const r = await call("wit_bulk_update", { ...args, confirmToken: token });
      expect(r.text).toContain("not valid");
      expect(patches()).toHaveLength(0);
    } finally {
      workItems[1].rev = 3;
    }
  });

  it("applies deniedFields to test case writes", async () => {
    const policy = join(mkdtempSync(join(tmpdir(), "adopol-")), "policy.json");
    writeFileSync(policy, JSON.stringify({ deniedFields: ["Microsoft.VSTS.TCM.Steps"] }));
    const { call } = await connect(["--policy", policy, "--confirm-writes", "batch"]);
    const r = await call("testplan_test_case_write", { action: "create", project: "Alpha", title: "T", steps: "1. a|b" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Microsoft.VSTS.TCM.Steps");
    const u = await call("testplan_test_case_write", { action: "update_steps", id: 1, steps: "1. a|b" });
    expect(u.isError).toBe(true);
    expect(seen.some((s) => s.method === "POST" && s.url.includes("workitems/$"))).toBe(false);
  });

  it("matches /fields/ case-insensitively and refuses other patch paths", async () => {
    const policy = join(mkdtempSync(join(tmpdir(), "adopol-")), "policy.json");
    writeFileSync(policy, JSON.stringify({ deniedFields: ["System.Title"] }));
    const { call } = await connect(["--policy", policy, "--confirm-writes", "batch"]);
    const denied = await call("wit_work_item_write", { action: "update", id: 1, fields: [{ path: "/Fields/System.Title", value: "x" }] });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("System.Title");
    const bad = await call("wit_work_item_write", { action: "update", id: 1, fields: [{ path: "/rev", value: 1 }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("not allowed");
    const bad2 = await call("wit_work_item_write", { action: "create", project: "Alpha", workItemType: "Task", fields: [{ path: "/Id", value: 1 }] });
    expect(bad2.isError).toBe(true);
    expect(patches()).toHaveLength(0);
  });

  it("normalises identity fields to uniqueName for comparing, previewing and journaling", async () => {
    const { call } = await connect();
    const same = await call("wit_bulk_update", { ids: [4], operations: { assignedTo: "ann@example.com" } });
    expect(same.text).toContain("already have the requested values");
    const args = { ids: [4], operations: { assignedTo: "bob@example.com" } };
    const prev = await call("wit_bulk_update", args);
    expect(prev.text).toContain('"old": "ann@example.com"');
    await call("wit_bulk_update", { ...args, confirmToken: tokenOf(prev.text) });
    const undo = await call("ado_undo", { action: "undo" });
    expect(undo.text).toContain('"backTo": "ann@example.com"');
    const upd = await call("wit_work_item_write", { action: "update", id: 4, fields: [{ path: "System.AssignedTo", value: "z@example.com" }] });
    expect(upd.text).toContain('"old": "ann@example.com"');
  });

  it("journals a bulk without an empty action", async () => {
    const { call } = await connect();
    const args = { ids: [1], operations: { state: "Closed" } };
    const prev = await call("wit_bulk_update", args);
    await call("wit_bulk_update", { ...args, confirmToken: tokenOf(prev.text) });
    const list = await call("ado_undo", { action: "list" });
    expect(list.text).toContain("wit_bulk_update");
    expect(list.text).not.toContain('"action": ""');
  });

  it("checks the iteration before previewing a test plan", async () => {
    const { call } = await connect();
    const bad = await call("testplan_test_plan_write", { action: "create", project: "Alpha", name: "P", iteration: "Alpha\\Sprint 9" });
    expect(bad.text).toContain('Iteration "Alpha\\Sprint 9" not found');
    expect(bad.text).not.toContain("confirmToken");
    const ok = await call("testplan_test_plan_write", { action: "create", project: "Alpha", name: "P", iteration: "Alpha\\Sprint 1" });
    expect(ok.text).toContain("confirmToken");
  });

  it("checks the branch before previewing a pipeline run", async () => {
    const { call } = await connect();
    const bad = await call("pipelines_write", { action: "run_pipeline", project: "Alpha", pipelineId: 7, sourceBranch: "nope" });
    expect(bad.text).toContain('Branch "nope" not found in repository "app"');
    expect(bad.text).not.toContain("confirmToken");
    const ok = await call("pipelines_write", { action: "run_pipeline", project: "Alpha", pipelineId: 7, sourceBranch: "main" });
    expect(ok.text).toContain("confirmToken");
    // Ref names are matched exactly, like the server does when queueing.
    const upper = await call("pipelines_write", { action: "run_pipeline", project: "Alpha", pipelineId: 7, sourceBranch: "Main" });
    expect(upper.text).toContain('Branch "Main" not found');
    // Without Code (read) the check is skipped instead of blocking the run.
    const noScope = await call("pipelines_write", { action: "run_pipeline", project: "Alpha", pipelineId: 8, sourceBranch: "main" });
    expect(noScope.text).toContain("confirmToken");
  });

  it("checks the thread before previewing a reply", async () => {
    const { call } = await connect();
    const base = { action: "reply", project: "Alpha", repositoryId: "r1", pullRequestId: 9, content: "Thanks" };
    const bad = await call("repo_pull_request_thread_write", { ...base, threadId: 6 });
    expect(bad.text).toContain("Thread 6 not found on pull request 9. Nothing has been changed.");
    expect(bad.text).not.toContain("No route");
    expect(bad.text).not.toContain("confirmToken");
    const ok = await call("repo_pull_request_thread_write", { ...base, threadId: 5 });
    expect(ok.text).toContain("confirmToken");
  });
});
