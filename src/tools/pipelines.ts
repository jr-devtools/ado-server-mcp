import { z } from "zod";
import { PolicyError } from "../guard.js";
import { chunkLines, confirmTokenArg, defineTool, enc, optionalPrecheck, requireArg, values } from "./common.js";

const V = "7.0";
const csv = (a?: Array<string | number>) => (a?.length ? a.join(",") : undefined);

function summariseBuild(b: any) {
  return {
    id: b.id,
    buildNumber: b.buildNumber,
    status: b.status,
    result: b.result,
    definition: b.definition ? { id: b.definition.id, name: b.definition.name } : undefined,
    sourceBranch: b.sourceBranch,
    sourceVersion: b.sourceVersion,
    reason: b.reason,
    requestedFor: b.requestedFor?.displayName,
    queueTime: b.queueTime,
    startTime: b.startTime,
    finishTime: b.finishTime,
    repository: b.repository?.name,
    url: b._links?.web?.href,
  };
}

const tokenOf = (headers: Record<string, any>): string | null => (headers["x-ms-continuationtoken"] ? String(headers["x-ms-continuationtoken"]) : null);


/** Server 2022 answers the log endpoint with JSON ({count, value: [lines]}) even when text is asked for. */
export function logText(raw: unknown): string {
  let data = raw;
  if (typeof raw === "string") {
    if (!raw.trimStart().startsWith("{")) return raw;
    try {
      data = JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  const lines = (data as any)?.value;
  if (Array.isArray(lines) && typeof (data as any)?.count === "number") return lines.map(String).join("\n");
  return typeof raw === "string" ? raw : JSON.stringify(raw);
}

export const pipelineTools = [
  defineTool({
    name: "pipelines_build",
    domain: "pipelines",
    description: "Retrieve build data for a project. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["list", "get_status", "get_changes"])
        .describe("The action to perform. Options: list (list builds with optional filters), get_status (get status, issues, and report metadata for a build), get_changes (get commits and work items associated with a build)."),
      project: z.string().describe("Project ID or name."),
      buildId: z.coerce.number().min(1).optional().describe("ID of the build. Required for: get_status, get_changes."),
      definitions: z.array(z.coerce.number().min(1)).optional().describe("Array of build definition IDs to filter builds. Used for: list."),
      queues: z.array(z.coerce.number().min(1)).optional().describe("Array of queue IDs to filter builds. Used for: list."),
      buildNumber: z.string().optional().describe("Build number to filter builds. Used for: list."),
      requestedFor: z.string().optional().describe("User ID or name who requested the build. Used for: list."),
      reasonFilter: z.string().optional().describe("Reason filter, e.g. manual, individualCI, batchedCI, schedule, pullRequest. Used for: list."),
      statusFilter: z.string().optional().describe("Status filter, e.g. inProgress, completed, cancelling, postponed, notStarted, all. Used for: list."),
      resultFilter: z.string().optional().describe("Result filter, e.g. succeeded, partiallySucceeded, failed, canceled. Used for: list."),
      tagFilters: z.array(z.string()).optional().describe("Array of tags to filter builds. Used for: list."),
      properties: z.array(z.string()).optional().describe("Array of property names to include in results. Used for: list."),
      top: z.number().optional().describe("Maximum number of builds to return. Used for: list, get_changes."),
      continuationToken: z.string().optional().describe("Token for continuing paged results. Used for: list, get_changes."),
      maxBuildsPerDefinition: z.number().optional().describe("Maximum number of builds per definition. Used for: list."),
      queryOrder: z
        .enum(["finishTimeAscending", "finishTimeDescending", "queueTimeAscending", "queueTimeDescending", "startTimeAscending", "startTimeDescending"])
        .optional()
        .describe("Order in which builds are returned. Used for: list."),
      branchName: z.string().optional().describe("Branch name to filter builds. Used for: list."),
      buildIds: z.array(z.coerce.number().min(1)).optional().describe("Array of specific build IDs to retrieve. Used for: list."),
      repositoryId: z.string().optional().describe("Repository ID to filter builds. Used for: list."),
      repositoryType: z.enum(["TfsGit", "GitHub", "BitbucketCloud"]).optional().describe("Repository type to filter builds. Used for: list."),
      includeSourceChange: z.boolean().optional().describe("Whether to include source changes in results. Used for: get_changes."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const base = `${enc(a.project)}/_apis/build/builds`;
      if (a.action === "list") {
        const { data: resp, headers } = await ctx.client.requestWithHeaders<any>({
          path: base,
          apiVersion: V,
          query: {
            definitions: csv(a.definitions),
            queues: csv(a.queues),
            buildNumber: a.buildNumber,
            requestedFor: a.requestedFor,
            reasonFilter: a.reasonFilter,
            statusFilter: a.statusFilter,
            resultFilter: a.resultFilter,
            tagFilters: csv(a.tagFilters),
            properties: csv(a.properties),
            $top: a.top ?? 25,
            continuationToken: a.continuationToken,
            maxBuildsPerDefinition: a.maxBuildsPerDefinition,
            queryOrder: a.queryOrder,
            branchName: a.branchName,
            buildIds: csv(a.buildIds),
            repositoryId: a.repositoryId,
            repositoryType: a.repositoryType,
          },
        });
        return { items: values(resp).map(summariseBuild), continuationToken: tokenOf(headers) };
      }
      const id = requireArg(a.buildId, "buildId", a.action);
      if (a.action === "get_status") {
        const build = await ctx.client.request<any>({ path: `${base}/${id}`, apiVersion: V });
        let issues: any[] = [];
        try {
          const tl = await ctx.client.request<any>({ path: `${base}/${id}/timeline`, apiVersion: V });
          issues = (tl?.records ?? [])
            .filter((r: any) => r.issues?.length)
            .flatMap((r: any) => r.issues.map((i: any) => ({ step: r.name, type: i.type, message: i.message })));
        } catch {
          // a build without a timeline (not started) has no issues to show
        }
        return { ...summariseBuild(build), issues };
      }
      const { data: changes, headers: changeHeaders } = await ctx.client.requestWithHeaders<any>({
        path: `${base}/${id}/changes`,
        apiVersion: V,
        query: { $top: a.top ?? 50, continuationToken: a.continuationToken, includeSourceChange: a.includeSourceChange },
      });
      const wi = await ctx.client.request({ path: `${base}/${id}/workitems`, apiVersion: V, query: { $top: a.top ?? 50 } });
      return {
        changes: values(changes).map((c: any) => ({ id: c.id, message: c.message, author: c.author?.displayName, timestamp: c.timestamp, type: c.type })),
        workItems: values(wi).map((w: any) => ({ id: w.id, url: w.url })),
        continuationToken: tokenOf(changeHeaders),
      };
    },
  }),

  defineTool({
    name: "pipelines_build_log",
    domain: "pipelines",
    description: "Retrieve build log data for a project. Use the action parameter to specify the operation. get_content returns only the last `tail` lines unless startLine/endLine are given.",
    schema: {
      action: z.enum(["list", "get_content"]).describe("The action to perform. Options: list (list available logs for a build), get_content (get the text content of a specific log by ID)."),
      project: z.string().describe("Project ID or name."),
      buildId: z.coerce.number().min(1).describe("ID of the build. Required for all actions."),
      logId: z.coerce.number().min(1).optional().describe("ID of the log to retrieve. Required for: get_content."),
      startLine: z.coerce.number().optional().describe("Starting line number for the log content, defaults to 0. Used for: get_content."),
      endLine: z.coerce.number().optional().describe("Ending line number for the log content, defaults to end of log. Used for: get_content."),
      lineCount: z.coerce.number().min(1).optional().describe("Return this many lines starting at startLine (default 0). Used for: get_content. Read long logs in chunks; the result says which startLine comes next."),
      tail: z.coerce.number().min(1).default(200).describe("Return only the last N lines of the log. Ignored when startLine or endLine is given. Used for: get_content. Defaults to 200."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const base = `${enc(a.project)}/_apis/build/builds/${a.buildId}/logs`;
      if (a.action === "list") {
        const resp = await ctx.client.request({ path: base, apiVersion: V });
        return values(resp).map((l: any) => ({ id: l.id, type: l.type, lineCount: l.lineCount, createdOn: l.createdOn, lastChangedOn: l.lastChangedOn }));
      }
      const logId = requireArg(a.logId, "logId", a.action);
      if (a.lineCount !== undefined) {
        const all = logText(await ctx.client.request<unknown>({ path: `${base}/${logId}`, apiVersion: V, text: true }));
        return chunkLines(all, a.startLine ?? 0, a.lineCount, 0);
      }
      const ranged = a.startLine !== undefined || a.endLine !== undefined;
      const text = logText(
        await ctx.client.request<unknown>({
          path: `${base}/${logId}`,
          apiVersion: V,
          text: true,
          query: { startLine: a.startLine, endLine: a.endLine },
        }),
      );
      if (ranged) return text;
      const lines = text.split(/\r?\n/);
      if (lines.length <= a.tail) return text;
      return `[Showing the last ${a.tail} of ${lines.length} lines. Use startLine/endLine for other parts.]\n` + lines.slice(-a.tail).join("\n");
    },
  }),

  defineTool({
    name: "pipelines_definition",
    domain: "pipelines",
    description: "Retrieve pipeline definition data for a project. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["list", "list_revisions"])
        .describe("The action to perform. Options: list (list pipeline definitions with optional filters), list_revisions (list revision history for a pipeline definition)."),
      project: z.string().describe("Project ID or name."),
      definitionId: z.coerce.number().min(1).optional().describe("ID of the build definition. Required for: list_revisions."),
      repositoryId: z.string().optional().describe("Repository ID to filter definitions. Used for: list."),
      repositoryType: z.enum(["TfsGit", "GitHub", "BitbucketCloud"]).optional().describe("Repository type to filter definitions. Used for: list."),
      name: z.string().optional().describe("Name filter for build definitions. Used for: list."),
      path: z.string().optional().describe("Path filter for build definitions. Used for: list."),
      queryOrder: z.enum(["none", "lastModifiedAscending", "lastModifiedDescending", "definitionNameAscending", "definitionNameDescending"]).optional().describe("Order in which definitions are returned. Used for: list."),
      top: z.number().optional().describe("Maximum number of definitions to return. Used for: list."),
      continuationToken: z.string().optional().describe("Token for continuing paged results. Used for: list."),
      definitionIds: z.array(z.coerce.number().min(1)).optional().describe("Array of definition IDs to filter. Used for: list."),
      includeAllProperties: z.boolean().optional().describe("Whether to include all properties in results. Used for: list."),
      includeLatestBuilds: z.boolean().optional().describe("Whether to include the latest builds for each definition. Used for: list."),
      taskIdFilter: z.string().optional().describe("Task ID to filter build definitions. Used for: list."),
      processType: z.number().optional().describe("Process type to filter build definitions. Used for: list."),
      yamlFilename: z.string().optional().describe("YAML filename to filter build definitions. Used for: list."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const base = `${enc(a.project)}/_apis/build/definitions`;
      if (a.action === "list") {
        const { data: resp, headers } = await ctx.client.requestWithHeaders<any>({
          path: base,
          apiVersion: V,
          query: {
            repositoryId: a.repositoryId,
            repositoryType: a.repositoryType,
            name: a.name,
            path: a.path,
            queryOrder: a.queryOrder,
            $top: a.top ?? 100,
            continuationToken: a.continuationToken,
            definitionIds: csv(a.definitionIds),
            includeAllProperties: a.includeAllProperties,
            includeLatestBuilds: a.includeLatestBuilds,
            taskIdFilter: a.taskIdFilter,
            processType: a.processType,
            yamlFilename: a.yamlFilename,
          },
        });
        const items = values(resp).map((d: any) => ({
          id: d.id,
          name: d.name,
          path: d.path,
          type: d.type,
          queueStatus: d.queueStatus,
          revision: d.revision,
          createdDate: d.createdDate,
          latestBuild: d.latestBuild ? summariseBuild(d.latestBuild) : undefined,
        }));
        return { items, continuationToken: tokenOf(headers) };
      }
      const id = requireArg(a.definitionId, "definitionId", a.action);
      const resp = await ctx.client.request({ path: `${base}/${id}/revisions`, apiVersion: V });
      return values(resp).map((r: any) => ({ revision: r.revision, name: r.name, changedBy: r.changedBy?.displayName, changedDate: r.changedDate, changeType: r.changeType, comment: r.comment }));
    },
  }),

  defineTool({
    name: "pipelines_run",
    domain: "pipelines",
    description: "Retrieve pipeline run data for a project. Use the action parameter to specify the operation.",
    schema: {
      action: z.enum(["get", "list"]).describe("The action to perform. Options: get (get a single pipeline run), list (list runs for a pipeline)."),
      project: z.string().describe("Project ID or name."),
      pipelineId: z.coerce.number().min(1).describe("ID of the pipeline. Required for all actions."),
      runId: z.coerce.number().min(1).optional().describe("ID of the run. Required for: get."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const base = `${enc(a.project)}/_apis/pipelines/${a.pipelineId}/runs`;
      const pick = (r: any) => ({
        id: r.id,
        name: r.name,
        state: r.state,
        result: r.result,
        createdDate: r.createdDate,
        finishedDate: r.finishedDate,
        pipeline: r.pipeline ? { id: r.pipeline.id, name: r.pipeline.name } : undefined,
        url: r._links?.web?.href,
      });
      if (a.action === "list") return values(await ctx.client.request({ path: base, apiVersion: V })).map(pick);
      const runId = requireArg(a.runId, "runId", a.action);
      const r = await ctx.client.request<any>({ path: `${base}/${runId}`, apiVersion: V });
      return { ...pick(r), resources: r.resources, variables: r.variables, templateParameters: r.templateParameters };
    },
  }),

  defineTool({
    name: "pipelines_artifact",
    domain: "pipelines",
    description:
      "Retrieve build artifacts. Use the action parameter to specify the operation. On Azure DevOps Server, download returns the download URL of the artifact instead of its content.",
    schema: {
      action: z.enum(["list", "download"]).describe("The action to perform. Options: list (list artifacts for a build), download (get the download URL of a named build artifact)."),
      project: z.string().describe("Project ID or name."),
      buildId: z.coerce.number().min(1).describe("ID of the build. Required for all actions."),
      artifactName: z.string().optional().describe("Name of the artifact. Required for: download."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const resp = await ctx.client.request({ path: `${enc(a.project)}/_apis/build/builds/${a.buildId}/artifacts`, apiVersion: V });
      const items = values(resp).map((x: any) => ({
        name: x.name,
        type: x.resource?.type,
        size: x.resource?.properties?.artifactsize,
        downloadUrl: x.resource?.downloadUrl,
      }));
      if (a.action === "list") return items.map(({ downloadUrl: _d, ...rest }) => rest);
      const name = requireArg(a.artifactName, "artifactName", a.action);
      const hit = items.find((i: any) => i.name === name);
      if (!hit) throw new PolicyError(`Artifact "${name}" not found. Available: ${items.map((i: any) => i.name).join(", ") || "none"}.`);
      return { name: hit.name, downloadUrl: hit.downloadUrl, note: "Open this URL with the same credentials to download the artifact; the content is not returned here." };
    },
  }),

  defineTool({
    name: "pipelines_write",
    domain: "pipelines",
    write: true,
    description: "Write operations for pipelines and builds. Use the action parameter to specify the operation. run_pipeline queues a new build of the pipeline.",
    schema: {
      action: z.enum(["run_pipeline"]).describe("The action to perform. Options: run_pipeline (queue a build of a pipeline definition)."),
      project: z.string().describe("Project ID or name."),
      pipelineId: z.coerce.number().min(1).optional().describe("ID of the pipeline (build definition) to run. Required for: run_pipeline."),
      sourceBranch: z.string().optional().describe("Branch to build, e.g. 'main' or 'refs/heads/main'. Defaults to the pipeline's default branch. Used for: run_pipeline."),
      templateParameters: z.record(z.string(), z.string()).optional().describe("Custom build parameters as key-value pairs. Used for: run_pipeline."),
      variables: z
        .record(z.string(), z.object({ value: z.string().optional(), isSecret: z.boolean().optional() }))
        .optional()
        .describe("Variables to pass to the pipeline. Used for: run_pipeline."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const id = requireArg(a.pipelineId, "pipelineId", a.action);
      const body: any = { definition: { id } };
      if (a.sourceBranch) body.sourceBranch = a.sourceBranch.startsWith("refs/") ? a.sourceBranch : `refs/heads/${a.sourceBranch}`;
      if (a.variables) {
        body.parameters = JSON.stringify(Object.fromEntries(Object.entries(a.variables).map(([k, v]) => [k, v.value ?? ""])));
      }
      if (a.templateParameters) body.templateParameters = a.templateParameters;
      // templateParameters on the queue-build body is supported for YAML pipelines on Server 2022; older definitions ignore it.
      const def = await ctx.precheck(`Pipeline ${id} not found`, () => ctx.client.request<any>({ path: `${enc(a.project)}/_apis/build/definitions/${id}`, apiVersion: V }), { project: a.project });
      const branch: string | undefined = body.sourceBranch;
      if (branch?.startsWith("refs/heads/") && def?.repository?.type === "TfsGit" && def.repository.id) {
        // Azure Repos Git: a missing branch would otherwise only fail after the user confirmed the run.
        const name = branch.slice("refs/heads/".length);
        // Needs Code (read); without it (401/403) the check is skipped and the queue call decides.
        const refs = await optionalPrecheck(`Cannot check branch "${name}"`, async () =>
          values(await ctx.client.request({ path: `_apis/git/repositories/${enc(def.repository.id)}/refs`, apiVersion: V, query: { filter: `heads/${name}` } })),
        );
        // Ref names are matched exactly: the server refuses a run on "MAIN" when the branch is "main" (lab test 2026-12-28).
        if (refs && !refs.some((r: any) => r.name === branch)) throw new PolicyError(`Branch "${name}" not found in repository "${def.repository.name ?? def.repository.id}". Nothing has been changed.`);
      }
      await ctx.confirmWrite(
        a as Record<string, unknown>,
        { action: a.action, pipelineId: id, pipeline: def?.name, sourceBranch: body.sourceBranch ?? "(default branch)", templateParameters: a.templateParameters, variables: a.variables && Object.keys(a.variables) },
        "This queues a pipeline run. It cannot be undone. Nothing has been changed yet.",
        { project: a.project },
      );
      const build = await ctx.write({ project: a.project }, () =>
        ctx.client.request<any>({ method: "POST", path: `${enc(a.project)}/_apis/build/builds`, apiVersion: V, body }),
      );
      return summariseBuild(build);
    },
  }),
];
