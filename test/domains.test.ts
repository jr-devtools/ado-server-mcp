import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type Config } from "../src/config.js";
import { createServer } from "../src/server.js";

// Policy checks for the write tools of the repos, pipelines, wiki, work, testplan and wiql domains:
// a write to a project outside the allowlist must fail before any non-GET request reaches the server.

let seen: Array<{ method: string; url: string }> = [];
let server: http.Server;
let baseUrl = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url! });
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const p = decodeURIComponent(new URL(req.url!, "http://x").pathname.replace(/^\/Coll/, ""));
      if (p === "/_apis/connectionData") return json(200, { instanceId: "c1", authenticatedUser: { id: "u1", providerDisplayName: "Tester" } });
      const repo = p.match(/^\/(?:([^/]+)\/)?_apis\/git\/repositories\/([^/]+)$/);
      if (repo && req.method === "GET") return json(200, { id: repo[2], name: repo[2], project: { id: "p-" + (repo[1] ?? "Secret"), name: repo[1] ?? "Secret" } });
      if (p === "/_apis/projects/Alpha" || p === "/_apis/projects/Secret") return json(200, { id: "p", name: p.split("/").pop(), defaultTeam: { name: "Team" } });
      if (p === "/Alpha/_apis/build/builds" && req.method === "POST") return json(200, { id: 99, status: "notStarted" });
      if (/\/_apis\/build\/definitions\/5$/.test(p)) return json(200, { id: 5, name: "CI", project: { name: "Alpha" } });
      const u = new URL(req.url!, "http://x");
      if (p === "/Alpha/_apis/git/repositories/r1/refs" && req.method === "GET") {
        const all = [{ name: "refs/heads/main", objectId: "a".repeat(40) }, { name: "refs/heads/taken", objectId: "b".repeat(40) }];
        const f = u.searchParams.get("filter")?.replace(/^heads\//, "refs/heads/");
        return json(200, { value: all.filter((r) => !f || r.name.startsWith(f)) });
      }
      if (p === "/Alpha/_apis/git/repositories/r1/pullrequests" && req.method === "GET") {
        return json(200, { value: u.searchParams.get("searchCriteria.sourceRefName") === "refs/heads/taken" ? [{ pullRequestId: 5 }] : [] });
      }
      if (p === "/Alpha/_apis/wiki/wikis/code") return json(200, { id: "w", name: "code", versions: [{ version: "main" }] });
      if (p === "/Alpha/_apis/wit/classificationnodes/iterations/Sprint 1") return json(200, { id: 1, name: "Sprint 1" });
      if (p === "/Alpha/_apis/wit/wiql" || p === "/Alpha/Team/_apis/wit/wiql") return json(200, { workItems: [] });
      if (p === "/Alpha/_apis/wit/queries/My Queries/Taken") return json(200, { id: "q", name: "Taken" });
      if (p === "/Alpha/_apis/git/repositories/r1/pullrequests/7") return json(200, { pullRequestId: 7, isDraft: true, repository: { id: "r1", project: { name: "Alpha" } } });
      json(404, { message: `No route ${p}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/Coll`;
});
afterAll(() => server.close());
beforeEach(() => {
  seen = [];
});

async function connect(args: string[] = []) {
  const dataDir = mkdtempSync(join(tmpdir(), "adomcp-domains-"));
  const config = loadConfig(["--url", baseUrl, "--data-dir", dataDir, ...args], { ADO_MCP_PAT: "test-pat" }) as Config;
  const { server: mcp } = createServer(config);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c: any) => c.text).join("\n"), isError: Boolean(r.isError) };
  };
  return { client, call };
}

const writesToSecret: Array<[string, Record<string, unknown>]> = [
  ["pipelines_write", { action: "run_pipeline", project: "Secret", pipelineId: 5 }],
  ["repo_create_branch", { repositoryId: "r1", project: "Secret", branchName: "feature/x" }],
  ["repo_pull_request_write", { action: "create", repositoryId: "r1", project: "Secret", sourceRefName: "refs/heads/x", targetRefName: "refs/heads/main", title: "t" }],
  ["wiki_upsert_page", { wikiIdentifier: "w", path: "/Home", content: "x", project: "Secret" }],
  ["testplan_test_plan_write", { action: "create", project: "Secret", name: "Plan", iteration: "Secret" }],
  ["testplan_test_suite_write", { action: "create", project: "Secret", planId: 1, parentSuiteId: 2, name: "S" }],
  ["work_iteration_write", { action: "create", project: "Secret", iterations: [{ iterationName: "Sprint 9" }] }],
  ["wit_wiql_save", { project: "Secret", name: "Q", wiql: "SELECT [System.Id] FROM WorkItems" }],
];

describe("project allowlist on every write domain", () => {
  it.each(writesToSecret)("%s refuses a project outside --projects without writing", async (tool, args) => {
    const { call } = await connect(["--projects", "Alpha", "--confirm-writes", "batch"]);
    const r = await call(tool, args);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not in the allowed list");
    expect(seen.filter((s) => s.method !== "GET")).toEqual([]);
  });

  it.each(writesToSecret)("%s is not loaded in read-only mode", async (tool) => {
    const { client } = await connect(["--read-only"]);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(tool);
  });
});

describe("confirm before write (pipelines)", () => {
  it("shows a preview first and runs only with the confirm token", async () => {
    const { call } = await connect(["--projects", "Alpha"]);
    const args = { action: "run_pipeline", project: "Alpha", pipelineId: 5, sourceBranch: "refs/heads/main" };
    const preview = await call("pipelines_write", args);
    expect(preview.isError).toBe(false);
    const token = preview.text.match(/confirmToken "([0-9a-f]+)"/)?.[1];
    expect(token).toBeTruthy();
    expect(seen.filter((s) => s.method === "POST")).toEqual([]);

    // A token for other arguments does not work.
    const wrong = await call("pipelines_write", { ...args, sourceBranch: "refs/heads/other", confirmToken: token });
    expect(wrong.text).toContain("not valid for these arguments");
    expect(seen.filter((s) => s.method === "POST")).toEqual([]);

    const preview2 = await call("pipelines_write", args);
    const token2 = preview2.text.match(/confirmToken "([0-9a-f]+)"/)?.[1];
    const run = await call("pipelines_write", { ...args, confirmToken: token2 });
    expect(run.isError).toBe(false);
    expect(seen.filter((s) => s.method === "POST").map((s) => new URL(s.url, "http://x").pathname)).toEqual(["/Coll/Alpha/_apis/build/builds"]);
  });
});

describe("sameRelationTarget", () => {
  it("matches work item links on the id, other links on the decoded URL", async () => {
    const { sameRelationTarget } = await import("../src/tools/undo.js");
    expect(sameRelationTarget("https://s/Coll/_apis/wit/workItems/104", "https://s/Coll/0f1e/_apis/wit/workItems/104")).toBe(true);
    expect(sameRelationTarget("https://s/Coll/_apis/wit/workItems/104", "https://s/Coll/_apis/wit/workItems/14")).toBe(false);
    expect(sameRelationTarget("https://s/Coll/_apis/wit/workItems/104", "vstfs:///Build/Build/104")).toBe(false);
    expect(sameRelationTarget("vstfs:///Git/Ref/p%2Fr%2FGBmain", "vstfs:///Git/Ref/p%2fr%2fGBmain")).toBe(true);
    expect(sameRelationTarget(undefined, "x")).toBe(false);
  });
});

describe("checks before the preview", () => {
  const noWrites = () => seen.filter((s) => s.method !== "GET" && !s.url.includes("/wit/wiql")).length;

  it("refuses an existing branch and a missing source branch", async () => {
    const { call } = await connect();
    const taken = await call("repo_create_branch", { repositoryId: "r1", project: "Alpha", branchName: "taken" });
    expect(taken.text).toContain('Branch "taken" already exists');
    const src = await call("repo_create_branch", { repositoryId: "r1", project: "Alpha", branchName: "new", sourceBranchName: "nope" });
    expect(src.text).toContain('Source branch "nope" not found');
    const ok = await call("repo_create_branch", { repositoryId: "r1", project: "Alpha", branchName: "new" });
    expect(ok.text).toContain("confirmToken");
    expect(noWrites()).toBe(0);
  });

  it("checks iteration dates and existing iterations", async () => {
    const { call } = await connect();
    const dates = await call("work_iteration_write", { action: "create", project: "Alpha", iterations: [{ iterationName: "S9", startDate: "2027-02-01", finishDate: "2027-01-01" }] });
    expect(dates.text).toContain("finishDate is before startDate");
    const one = await call("work_iteration_write", { action: "create", project: "Alpha", iterations: [{ iterationName: "S9", startDate: "2027-02-01" }] });
    expect(one.text).toContain("give both startDate and finishDate");
    const dup = await call("work_iteration_write", { action: "create", project: "Alpha", iterations: [{ iterationName: "Sprint 1" }] });
    expect(dup.text).toContain('Iteration "Sprint 1" already exists');
    expect(noWrites()).toBe(0);
  });

  it("refuses a query name that exists, a missing wiki and pipeline, and a vote on a draft", async () => {
    const { call } = await connect();
    expect((await call("wit_wiql_save", { project: "Alpha", name: "Taken", wiql: "SELECT [System.Id] FROM WorkItems" })).text).toContain('A query "Taken" already exists');
    expect((await call("wiki_upsert_page", { wikiIdentifier: "nope", path: "/Home", content: "x", project: "Alpha" })).text).toContain('Wiki "nope" not found');
    expect((await call("wiki_upsert_page", { wikiIdentifier: "code", path: "/Home", content: "x", project: "Alpha" })).text).toContain('has no branch "wikiMaster". Published branches: main');
    expect((await call("pipelines_write", { action: "run_pipeline", project: "Alpha", pipelineId: 6 })).text).toContain("Pipeline 6 not found");
    expect((await call("wit_wiql_save", { project: "Alpha", name: "Mine", wiql: "SELECT [System.Id] FROM WorkItems WHERE [System.IterationPath] = @CurrentIteration" })).text).toContain(
      "@CurrentIteration('[Alpha]\\Team')",
    );
    expect((await call("repo_pull_request_write", { action: "create", repositoryId: "r1", project: "Alpha", sourceRefName: "nope", targetRefName: "main", title: "t" })).text).toContain(
      'Source branch "nope" not found',
    );
    expect((await call("repo_pull_request_write", { action: "create", repositoryId: "r1", project: "Alpha", sourceRefName: "taken", targetRefName: "mian", title: "t" })).text).toContain(
      'Target branch "mian" not found',
    );
    expect((await call("repo_pull_request_write", { action: "create", repositoryId: "r1", project: "Alpha", sourceRefName: "main", targetRefName: "main", title: "t" })).text).toContain("Source and target branch are the same");
    expect((await call("repo_pull_request_write", { action: "create", repositoryId: "r1", project: "Alpha", sourceRefName: "taken", targetRefName: "main", title: "t" })).text).toContain("Pull request 5 for these branches is already open");
    expect((await call("repo_pull_request_write", { action: "create", repositoryId: "r1", project: "Alpha", sourceRefName: "main", targetRefName: "taken", title: "t" })).text).toContain("confirmToken");
    expect((await call("testplan_test_suite_write", { action: "add_test_cases", project: "Alpha", planId: 1, suiteId: 9, testCaseIds: "5" })).text).toContain("Test suite 9 in plan 1 not found");
    const { call: call2 } = await connect(["--enable-destructive"]);
    const vote = await call2("repo_pull_request_write", { action: "vote", repositoryId: "r1", project: "Alpha", pullRequestId: 7, vote: "Approved" });
    expect(vote.text).toContain("is a draft");
    expect(noWrites()).toBe(0);
  });
});
