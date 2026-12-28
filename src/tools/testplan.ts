import { z } from "zod";
import { AdoError } from "../client.js";
import { PolicyError } from "../guard.js";
import { confirmTokenArg, defineTool, enc, optionalPrecheck, requireArg, values, type ToolContext } from "./common.js";

const V = "7.0";
const PATCH_JSON = "application/json-patch+json";
const TEST_OUTCOMES = ["Unspecified", "None", "Passed", "Failed", "Inconclusive", "Timeout", "Aborted", "Blocked", "NotExecuted", "Warning", "Error", "NotApplicable", "Paused", "InProgress", "NotImpacted"] as const;

/**
 * Classification-node path for an iteration path such as "Project\\Sprint 1": the first segment is the project (or
 * its root node), the rest is the node path under Iterations.
 */
export function iterationNodePath(project: string, iterationPath: string): string {
  const parts = iterationPath.split(/[\\/]+/).filter(Boolean);
  const rest = parts.length > 1 ? parts.slice(1) : [];
  return `${enc(project)}/_apis/wit/classificationnodes/iterations${rest.map((p) => "/" + enc(p)).join("")}`;
}

/** GET a paged list: items plus the x-ms-continuationtoken header. */
async function getPaged(ctx: ToolContext, path: string, query: Record<string, string | number | boolean | undefined>) {
  const { data, headers } = await ctx.client.requestWithHeaders<any>({ path, query, apiVersion: V });
  const token = headers["x-ms-continuationtoken"];
  return { items: values(data), continuationToken: token ? String(token) : null };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** Step text is stored as HTML wrapped in XML, so it is escaped twice: once for HTML, once for the XML attribute-less text node. */
const stepHtml = (text: string) => esc(`<DIV><P>${esc(text)}</P></DIV>`);

/** "1. Step|Expected" lines to the Microsoft.VSTS.TCM.Steps XML. */
export function stepsToXml(steps: string): string {
  const lines = steps.split(/\r?\n/).filter((l) => l.trim() !== "");
  let xml = `<steps id="0" last="${lines.length + 1}">`;
  lines.forEach((line, i) => {
    const bar = line.indexOf("|");
    const stepPart = (bar < 0 ? line : line.slice(0, bar)).trim();
    const expected = (bar < 0 ? "" : line.slice(bar + 1)).trim() || "Verify step completes successfully";
    const text = stepPart.replace(/^\d+\.\s*/, "");
    xml += `<step id="${i + 2}" type="ValidateStep"><parameterizedString isformatted="true">${stepHtml(text)}</parameterizedString><parameterizedString isformatted="true">${stepHtml(expected)}</parameterizedString><description/></step>`;
  });
  return xml + "</steps>";
}

export const testplanTools = [
  defineTool({
    name: "testplan",
    domain: "testplan",
    description:
      "Retrieve paginated test plan, suite, and case data for a project. Use the action parameter to specify the operation. When a response includes a continuationToken, pass it back with the same action and query parameters to fetch the next batch; null token indicates the last batch.",
    schema: {
      action: z
        .enum(["list_plans", "list_suites", "list_cases"])
        .describe("The action to perform. Options: list_plans (list test plans in a project), list_suites (list test suites under a test plan), list_cases (list test cases under a test suite)."),
      project: z.string().describe("The unique identifier (ID or name) of the project."),
      filterActivePlans: z.boolean().default(true).describe("Filter to include only active test plans. Used for: list_plans. Defaults to true."),
      includePlanDetails: z.boolean().default(false).describe("Include detailed information about each test plan. Used for: list_plans."),
      planId: z.coerce.number().min(1).optional().describe("The ID of the test plan. Required for: list_suites, list_cases."),
      suiteId: z.coerce.number().min(1).optional().describe("The ID of the test suite. Required for: list_cases."),
      continuationToken: z.string().optional().describe("Token to continue fetching results from a previous request. Used for: list_plans, list_suites, list_cases."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const p = enc(a.project);
      if (a.action === "list_plans") {
        const r = await getPaged(ctx, `${p}/_apis/testplan/plans`, {
          filterActivePlans: a.filterActivePlans,
          includePlanDetails: a.includePlanDetails,
          continuationToken: a.continuationToken,
        });
        return {
          plans: r.items.map((x: any) => ({
            id: x.id,
            name: x.name,
            state: x.state,
            areaPath: x.areaPath,
            iteration: x.iteration,
            startDate: x.startDate,
            endDate: x.endDate,
            rootSuiteId: x.rootSuite?.id,
            ...(a.includePlanDetails ? { description: x.description, owner: x.owner?.displayName, updatedDate: x.updatedDate } : {}),
          })),
          continuationToken: r.continuationToken,
        };
      }
      const planId = requireArg(a.planId, "planId", a.action);
      if (a.action === "list_suites") {
        const r = await getPaged(ctx, `${p}/_apis/testplan/Plans/${planId}/suites`, { continuationToken: a.continuationToken });
        return {
          suites: r.items.map((s: any) => ({
            id: s.id,
            name: s.name,
            suiteType: s.suiteType,
            parentSuiteId: s.parentSuite?.id,
            hasChildren: s.hasChildren,
            state: s.state,
          })),
          continuationToken: r.continuationToken,
        };
      }
      const suiteId = requireArg(a.suiteId, "suiteId", a.action);
      const r = await getPaged(ctx, `${p}/_apis/testplan/Plans/${planId}/Suites/${suiteId}/TestCase`, { continuationToken: a.continuationToken });
      return {
        testCases: r.items.map((c: any) => ({
          id: c.workItem?.id,
          name: c.workItem?.name,
          order: c.order,
          pointAssignments: c.pointAssignments?.map((x: any) => ({ configuration: x.configuration?.name, tester: x.tester?.displayName })),
        })),
        continuationToken: r.continuationToken,
      };
    },
  }),

  defineTool({
    name: "testplan_show_test_results_from_build_id",
    domain: "testplan",
    description:
      "Gets a list of test results for a given project and build ID. Can filter by test outcome (e.g. Failed, Passed, Aborted). Returns test case titles, outcomes and, for failed results, error messages and stack traces (for up to the first 20 failures).",
    schema: {
      project: z.string().describe("The unique identifier (ID or name) of the project."),
      buildid: z.coerce.number().min(1).describe("The ID of the build."),
      outcomes: z.array(z.enum(TEST_OUTCOMES)).optional().describe("Filter results by test outcome, e.g. ['Failed', 'Passed', 'Aborted']."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const p = enc(a.project);
      const query = { buildId: a.buildid, outcomes: a.outcomes?.join(","), $top: 1000 };
      let resp: any;
      try {
        resp = await ctx.client.request({ path: `${p}/_apis/test/resultsbybuild`, apiVersion: V, query });
      } catch (err) {
        // resultsbybuild may only accept "7.0-preview.1" on Server 2022; retry with it when "7.0" is rejected.
        if (!(err instanceof AdoError) || ![400, 404].includes(err.status)) throw err;
        resp = await ctx.client.request({ path: `${p}/_apis/test/resultsbybuild`, apiVersion: "7.0-preview.1", query });
      }
      const results = values(resp);
      const out: any[] = [];
      let detailed = 0;
      for (const r of results) {
        const item: any = {
          id: r.id,
          runId: r.runId,
          title: r.testCaseTitle ?? r.automatedTestName,
          outcome: r.outcome,
          durationInMs: r.durationInMs,
          completedDate: r.completedDate,
        };
        if (r.outcome === "Failed" && r.runId && r.id && detailed < 20) {
          detailed++;
          try {
            const d = await ctx.client.request<any>({ path: `${p}/_apis/test/Runs/${r.runId}/results/${r.id}`, apiVersion: V });
            item.errorMessage = d?.errorMessage;
            item.stackTrace = d?.stackTrace;
          } catch {
            // details are best-effort
          }
        }
        out.push(item);
      }
      return { count: out.length, results: out };
    },
  }),

  defineTool({
    name: "testplan_test_plan_write",
    domain: "testplan",
    write: true,
    description: "Write operations for test plans. Use the action parameter to specify the operation.",
    schema: {
      action: z.enum(["create"]).describe("The action to perform. Options: create (create a new test plan)."),
      project: z.string().describe("The unique identifier (ID or name) of the project."),
      name: z.string().optional().describe("The name of the test plan. Required for: create."),
      iteration: z.string().optional().describe("The iteration path for the test plan. Required for: create."),
      description: z.string().optional().describe("The description of the test plan. Used for: create."),
      startDate: z.string().optional().describe("The start date of the test plan. Used for: create."),
      endDate: z.string().optional().describe("The end date of the test plan. Used for: create."),
      areaPath: z.string().optional().describe("The area path for the test plan. Used for: create."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const body = {
        name: requireArg(a.name, "name", a.action),
        iteration: requireArg(a.iteration, "iteration", a.action),
        description: a.description,
        startDate: a.startDate,
        endDate: a.endDate,
        areaPath: a.areaPath,
      };
      // Reading iterations needs Work Items (read); without it (401/403) the check is skipped and the create call decides.
      ctx.guard.assertProject(a.project);
      await optionalPrecheck(`Iteration "${body.iteration}" not found in project "${a.project}"`, () => ctx.client.request({ path: iterationNodePath(a.project, body.iteration), apiVersion: V }));
      await ctx.confirmWrite(a as Record<string, unknown>, { action: a.action, project: a.project, ...body }, "This creates a test plan. It cannot be undone. Nothing has been changed yet.", { project: a.project });
      const plan = await ctx.write({ project: a.project }, () =>
        ctx.client.request<any>({ method: "POST", path: `${enc(a.project)}/_apis/testplan/plans`, apiVersion: V, body }),
      );
      return { id: plan.id, name: plan.name, areaPath: plan.areaPath, iteration: plan.iteration, rootSuiteId: plan.rootSuite?.id };
    },
  }),

  defineTool({
    name: "testplan_test_suite_write",
    domain: "testplan",
    write: true,
    description: "Write operations for test suites. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["create", "add_test_cases"])
        .describe("The action to perform. Options: create (create a new test suite in a test plan), add_test_cases (add existing test cases to a test suite)."),
      project: z.string().describe("The unique identifier (ID or name) of the project."),
      planId: z.coerce.number().min(1).optional().describe("The ID of the test plan. Required for: create, add_test_cases."),
      parentSuiteId: z.coerce.number().min(1).optional().describe("ID of the parent suite under which the new suite will be created. Required for: create."),
      name: z.string().optional().describe("Name of the child test suite. Required for: create."),
      suiteId: z.coerce.number().min(1).optional().describe("The ID of the test suite. Required for: add_test_cases."),
      testCaseIds: z.string().or(z.array(z.string())).optional().describe("The ID(s) of the test case(s) to add. Required for: add_test_cases."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const planId = requireArg(a.planId, "planId", a.action);
      const p = enc(a.project);
      if (a.action === "create") {
        const parent = requireArg(a.parentSuiteId, "parentSuiteId", a.action);
        const name = requireArg(a.name, "name", a.action);
        await ctx.confirmWrite(
          a as Record<string, unknown>,
          { action: a.action, planId, parentSuiteId: parent, name },
          "This creates a test suite. It cannot be undone. Nothing has been changed yet.",
          { project: a.project },
        );
        const s = await ctx.write({ project: a.project }, () =>
          ctx.client.request<any>({
            method: "POST",
            path: `${p}/_apis/testplan/Plans/${planId}/suites`,
            apiVersion: V,
            body: { suiteType: "staticTestSuite", name, parentSuite: { id: parent } },
          }),
        );
        return { id: s.id, name: s.name, suiteType: s.suiteType, parentSuiteId: s.parentSuite?.id };
      }
      const suiteId = requireArg(a.suiteId, "suiteId", a.action);
      const raw = requireArg(a.testCaseIds, "testCaseIds", a.action);
      const ids = (Array.isArray(raw) ? raw : raw.split(/[\s,;]+/)).map((x) => x.trim()).filter(Boolean);
      if (!ids.length || ids.some((x) => !/^\d+$/.test(x))) throw new PolicyError('"testCaseIds" must be numeric work item IDs.');
      await ctx.precheck(`Test suite ${suiteId} in plan ${planId} not found`, () => ctx.client.request({ path: `${p}/_apis/testplan/Plans/${planId}/suites/${suiteId}`, apiVersion: V }), {
        project: a.project,
        count: ids.length,
      });
      await ctx.confirmWrite(
        a as Record<string, unknown>,
        { planId, suiteId, testCaseIds: ids },
        `This will change ${ids.length} item${ids.length === 1 ? "" : "s"}. It cannot be undone. Nothing has been changed yet.`,
        { count: ids.length, project: a.project },
      );
      const added = await ctx.write({ project: a.project, count: ids.length }, () =>
        ctx.client.request<any>({
          method: "POST",
          path: `${p}/_apis/testplan/Plans/${planId}/Suites/${suiteId}/TestCase`,
          apiVersion: V,
          body: ids.map((id) => ({ workItem: { id: Number(id) } })),
        }),
      );
      return { added: values(added).map((c: any) => c.workItem?.id) };
    },
  }),

  defineTool({
    name: "testplan_test_case_write",
    domain: "testplan",
    write: true,
    description: "Write operations for test cases. Use the action parameter to specify the operation.",
    schema: {
      action: z.enum(["create", "update_steps"]).describe("The action to perform. Options: create (create a new test case work item), update_steps (update steps on an existing test case)."),
      project: z.string().optional().describe("The unique identifier (ID or name) of the project. Required for: create."),
      title: z.string().optional().describe("The title of the test case. Required for: create."),
      priority: z.coerce.number().optional().describe("The priority of the test case. Used for: create."),
      areaPath: z.string().optional().describe("The area path for the test case. Used for: create."),
      iterationPath: z.string().optional().describe("The iteration path for the test case. Used for: create."),
      testsWorkItemId: z.coerce.number().min(1).optional().describe("Work item ID to set as a Microsoft.VSTS.Common.TestedBy-Reverse link. Used for: create."),
      id: z.coerce.number().min(1).optional().describe("The ID of the test case work item to update. Required for: update_steps."),
      steps: z
        .string()
        .optional()
        .describe("The steps for the test case. Format each step as '1. Step one|Expected result one\n2. Step two|Expected result two'. Use '|' as the delimiter between step and expected result. Required for: update_steps. Used for: create."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      if (a.action === "create") {
        const project = requireArg(a.project, "project", a.action);
        const title = requireArg(a.title, "title", a.action);
        const patch: any[] = [{ op: "add", path: "/fields/System.Title", value: title }];
        if (a.steps) patch.push({ op: "add", path: "/fields/Microsoft.VSTS.TCM.Steps", value: stepsToXml(a.steps) });
        if (a.priority !== undefined) patch.push({ op: "add", path: "/fields/Microsoft.VSTS.Common.Priority", value: a.priority });
        if (a.areaPath) patch.push({ op: "add", path: "/fields/System.AreaPath", value: a.areaPath });
        if (a.iterationPath) patch.push({ op: "add", path: "/fields/System.IterationPath", value: a.iterationPath });
        if (a.testsWorkItemId) {
          patch.push({
            op: "add",
            path: "/relations/-",
            value: { rel: "Microsoft.VSTS.Common.TestedBy-Reverse", url: new URL(`_apis/wit/workItems/${a.testsWorkItemId}`, ctx.client.baseUrl).toString() },
          });
        }
        const refs = patch.filter((o) => String(o.path).startsWith("/fields/")).map((o) => String(o.path).slice("/fields/".length));
        if (a.testsWorkItemId) {
          await ctx.precheck(`Work item ${a.testsWorkItemId} not found`, () => ctx.client.request({ path: `_apis/wit/workitems/${a.testsWorkItemId}`, apiVersion: V, query: { fields: "System.Id" } }), {
            project,
            fields: refs,
          });
        }
        await ctx.precheck(
          "Cannot create this test case",
          () => ctx.client.request({ method: "POST", path: `${enc(project)}/_apis/wit/workitems/$${enc("Test Case")}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body: patch }),
          { project, fields: refs },
        );
        await ctx.confirmWrite(
          a as Record<string, unknown>,
          { action: a.action, project, title, priority: a.priority, areaPath: a.areaPath, iterationPath: a.iterationPath, testsWorkItemId: a.testsWorkItemId, steps: a.steps },
          "This creates a test case work item. It is not in the undo journal. Nothing has been changed yet.",
          { project, fields: refs },
        );
        const wi = await ctx.write({ project, fields: refs }, () =>
          ctx.client.request<any>({
            method: "POST",
            path: `${enc(project)}/_apis/wit/workitems/$${enc("Test Case")}`,
            apiVersion: V,
            contentType: PATCH_JSON,
            body: patch,
          }),
        );
        return { id: wi.id, title: wi.fields?.["System.Title"], url: wi._links?.html?.href };
      }
      const id = requireArg(a.id, "id", a.action);
      const steps = requireArg(a.steps, "steps", a.action);
      const current = await ctx.client.request<any>({ path: `_apis/wit/workitems/${id}`, apiVersion: V, query: { fields: "System.TeamProject,System.WorkItemType" } });
      const project = current?.fields?.["System.TeamProject"];
      ctx.guard.assertProject(project);
      if (current?.fields?.["System.WorkItemType"] !== "Test Case") throw new PolicyError(`Work item ${id} is not a Test Case.`);
      await ctx.confirmWrite(
        a as Record<string, unknown>,
        { action: a.action, id, replacesExistingSteps: true, newSteps: steps },
        "This replaces the steps of the test case. It cannot be undone. Nothing has been changed yet.",
        { project, fields: ["Microsoft.VSTS.TCM.Steps"] },
      );
      const wi = await ctx.write({ project, fields: ["Microsoft.VSTS.TCM.Steps"] }, () =>
        ctx.client.request<any>({
          method: "PATCH",
          path: `_apis/wit/workitems/${id}`,
          apiVersion: V,
          contentType: PATCH_JSON,
          body: [{ op: "add", path: "/fields/Microsoft.VSTS.TCM.Steps", value: stepsToXml(steps) }],
        }),
      );
      return { id: wi.id, rev: wi.rev, title: wi.fields?.["System.Title"] };
    },
  }),
];
