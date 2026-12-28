import { batchLimitMessage } from "../config.js";
import { z } from "zod";
import { PolicyError } from "../guard.js";
import type { JournalChange } from "../journal.js";
import { confirmTokenArg, defineTool, enc, normalizeIdentity, requireArg, scope, values, type ToolContext, teamOrDefault } from "./common.js";

const V = "7.0";
const COMMENTS_V = "7.0-preview.3";
const PATCH_JSON = "application/json-patch+json";
const DEFAULT_FIELDS = [
  "System.Id",
  "System.WorkItemType",
  "System.Title",
  "System.State",
  "System.AssignedTo",
  "System.IterationPath",
  "System.AreaPath",
  "System.TeamProject",
  "System.ChangedDate",
];

/** Work items are fetched by ID without a project; enforce the allowlist on what comes back. */
function filterAllowed(ctx: ToolContext, items: any[]): any[] {
  return items.filter((wi) => ctx.guard.projectAllowed(wi?.fields?.["System.TeamProject"]));
}

async function getItems(ctx: ToolContext, ids: number[], opts: { fields?: string[]; expand?: string; asOf?: string } = {}): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const body: any = { ids: ids.slice(i, i + 200), errorPolicy: "Omit" };
    if (opts.expand && opts.expand !== "none") body.$expand = opts.expand;
    else body.fields = opts.fields?.length ? opts.fields : DEFAULT_FIELDS;
    if (opts.asOf) body.asOf = opts.asOf;
    const resp = await ctx.client.request({ method: "POST", path: "_apis/wit/workitemsbatch", apiVersion: V, body });
    out.push(...values(resp).filter(Boolean));
  }
  return filterAllowed(ctx, out);
}

async function runWiql(ctx: ToolContext, project: string | undefined, team: string | undefined, wiql: string, top?: number) {
  return ctx.client.request<any>({
    method: "POST",
    path: `${scope(project, team)}_apis/wit/wiql`,
    apiVersion: V,
    query: { $top: top },
    body: { query: wiql },
  });
}

function idsFromWiql(resp: any): number[] {
  if (Array.isArray(resp?.workItems)) return resp.workItems.map((w: any) => w.id);
  if (Array.isArray(resp?.workItemRelations)) {
    return [...new Set<number>(resp.workItemRelations.flatMap((r: any) => [r.source?.id, r.target?.id]).filter(Boolean))];
  }
  return [];
}

async function projectOfItem(ctx: ToolContext, id: number): Promise<string> {
  const wi = await ctx.client.request<any>({ path: `_apis/wit/workitems/${id}`, apiVersion: V, query: { fields: "System.TeamProject" } });
  return wi?.fields?.["System.TeamProject"];
}

const fieldUpdate = z.object({
  op: z.enum(["add", "replace", "remove"]).optional().describe("Patch operation. Default add (sets the field)."),
  path: z.string().describe('Field path, e.g. "/fields/System.Title" or "/fields/System.State".'),
  value: z.any().optional().describe("New value. Use HTML for long text fields such as System.Description."),
});

/** Patch paths must be field or relation paths. Returns the canonical (lower-case prefix) path. */
function checkedPath(path: string): string {
  const m = path.match(/^\/(fields|relations)\/(.*)$/i);
  if (m) return `/${m[1].toLowerCase()}/${m[2]}`;
  if (path.startsWith("/")) {
    throw new PolicyError(`Patch path "${path}" is not allowed: only /fields/<reference name> and /relations/... paths can be written (use the link tools for links).`);
  }
  return `/fields/${path}`;
}

function toPatch(updates: z.infer<typeof fieldUpdate>[]) {
  return updates.map((u) => {
    const path = checkedPath(u.path);
    return u.op === "remove" ? { op: "remove", path } : { op: u.op ?? "add", path, value: u.value };
  });
}

/** "/fields/X" or "X" gives the field reference name; relation paths are not fields. Other paths are refused. */
function fieldRef(path: string): string | null {
  const p = checkedPath(path);
  return p.startsWith("/fields/") ? p.slice("/fields/".length) : null;
}

function fieldRefs(updates: z.infer<typeof fieldUpdate>[]): string[] {
  return [...new Set(updates.map((u) => fieldRef(u.path)).filter((r): r is string => !!r))];
}

function oldNew(item: any, updates: z.infer<typeof fieldUpdate>[]) {
  return updates.map((f) => {
    const ref = fieldRef(f.path) ?? f.path;
    return { field: ref, old: normalizeIdentity(item?.fields?.[ref]) ?? null, new: f.op === "remove" ? null : (normalizeIdentity(f.value) ?? null) };
  });
}

function before(item: any, refs: string[]): Record<string, unknown> {
  return Object.fromEntries(refs.map((r) => [r, normalizeIdentity(item?.fields?.[r]) ?? null]));
}

const short = (v: unknown, n = 300) => (typeof v === "string" && v.length > n ? v.slice(0, n) + "…" : v);

export const witTools = [
  defineTool({
    name: "wit_work_item",
    domain: "wit",
    description: "Retrieve work item data. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["get", "get_batch", "list_comments", "my", "list_revisions", "list_for_iteration", "get_type"])
        .describe(
          "The action to perform. Options: get (get a single work item by ID), get_batch (get multiple work items by IDs), list_comments (list comments on a work item), my (get work items assigned to the authenticated user), list_revisions (list revisions of a work item), list_for_iteration (list work items for a team iteration), get_type (get metadata for a work item type).",
        ),
      project: z.string().optional().describe("Project name or ID. Required for list_comments, my, list_for_iteration and get_type."),
      id: z.coerce.number().optional().describe("Work item ID. Required for get, list_comments, list_revisions."),
      ids: z.array(z.coerce.number()).optional().describe("Work item IDs for get_batch."),
      fields: z.array(z.string()).optional().describe("Field reference names to return, e.g. System.Title."),
      expand: z.enum(["none", "relations", "fields", "links", "all"]).optional().describe("Expand option for get and get_batch."),
      asOf: z.string().optional().describe("Return the work item as of this date/time (ISO 8601)."),
      top: z.coerce.number().optional().describe("Maximum number of results for list_comments, my, list_revisions."),
      skip: z.coerce.number().optional().describe("Revisions to skip for list_revisions."),
      includeCompleted: z.boolean().optional().describe("For my: include closed, done and removed items."),
      team: z.string().optional().describe("Team name for list_for_iteration. Default: the project's default team."),
      iterationId: z.string().optional().describe("Iteration ID (GUID) for list_for_iteration."),
      workItemType: z.string().optional().describe("Work item type name for get_type, e.g. Bug."),
    },
    async handler(a, ctx) {
      switch (a.action) {
        case "get": {
          const id = requireArg(a.id, "id", a.action);
          const wi = await ctx.client.request<any>({
            path: `${scope(a.project)}_apis/wit/workitems/${id}`,
            apiVersion: V,
            query: { fields: a.expand && a.expand !== "none" ? undefined : a.fields?.join(","), $expand: a.expand, asOf: a.asOf },
          });
          if (!filterAllowed(ctx, [wi]).length) throw new PolicyError(`Work item ${id} is in a project that is not allowed.`);
          return wi;
        }
        case "get_batch":
          return getItems(ctx, requireArg(a.ids, "ids", a.action), { fields: a.fields, expand: a.expand, asOf: a.asOf });
        case "list_comments": {
          const project = requireArg(a.project, "project", a.action);
          ctx.guard.assertProject(project);
          const resp = await ctx.client.request<any>({
            path: `${enc(project)}/_apis/wit/workItems/${requireArg(a.id, "id", a.action)}/comments`,
            apiVersion: COMMENTS_V,
            query: { $top: a.top ?? 50 },
          });
          return (resp?.comments ?? []).map((c: any) => ({
            id: c.id,
            text: c.text,
            createdBy: c.createdBy?.displayName,
            createdDate: c.createdDate,
            modifiedDate: c.modifiedDate,
          }));
        }
        case "my": {
          const project = requireArg(a.project, "project", a.action);
          ctx.guard.assertProject(project);
          const closed = a.includeCompleted ? "" : " AND [System.State] NOT IN ('Closed','Done','Removed','Completed','Resolved')";
          const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.AssignedTo] = @Me${closed} ORDER BY [System.ChangedDate] DESC`;
          const ids = idsFromWiql(await runWiql(ctx, project, undefined, wiql, a.top ?? 50));
          return getItems(ctx, ids, { fields: a.fields });
        }
        case "list_revisions": {
          const id = requireArg(a.id, "id", a.action);
          const resp = await ctx.client.request({ path: `_apis/wit/workItems/${id}/revisions`, apiVersion: V, query: { $top: a.top ?? 50, $skip: a.skip } });
          const keep = a.fields?.length ? a.fields : ["System.State", "System.Title", "System.ChangedDate", "System.ChangedBy"];
          return filterAllowed(ctx, values(resp)).map((r: any) => ({
            id: r.id,
            rev: r.rev,
            fields: Object.fromEntries(
              keep.filter((f) => r.fields?.[f] !== undefined).map((f) => [f, r.fields[f]?.displayName ?? r.fields[f]]),
            ),
          }));
        }
        case "list_for_iteration": {
          const project = requireArg(a.project, "project", a.action);
          ctx.guard.assertProject(project);
          const team = await teamOrDefault(ctx, project, a.team);
          const resp = await ctx.client.request<any>({
            path: `${scope(project, team)}_apis/work/teamsettings/iterations/${enc(requireArg(a.iterationId, "iterationId", a.action))}/workitems`,
            apiVersion: "7.0-preview.1",
          });
          const ids = [...new Set<number>((resp?.workItemRelations ?? []).map((r: any) => r.target?.id).filter(Boolean))];
          return getItems(ctx, ids, { fields: a.fields });
        }
        case "get_type": {
          const project = requireArg(a.project, "project", a.action);
          ctx.guard.assertProject(project);
          const type = requireArg(a.workItemType, "workItemType", a.action);
          const t = await ctx.client.request<any>({ path: `${enc(project)}/_apis/wit/workitemtypes/${enc(type)}`, apiVersion: V });
          const fields = await ctx.client.request<any>({
            path: `${enc(project)}/_apis/wit/workitemtypes/${enc(type)}/fields`,
            apiVersion: V,
            query: { $expand: "allowedValues" },
          });
          return {
            name: t.name,
            description: t.description,
            states: t.states,
            fields: values(fields).map((f: any) => ({
              referenceName: f.referenceName,
              name: f.name,
              alwaysRequired: f.alwaysRequired,
              allowedValues: f.allowedValues?.length ? f.allowedValues : undefined,
              defaultValue: f.defaultValue ?? undefined,
            })),
          };
        }
      }
    },
  }),

  defineTool({
    name: "wit_query",
    domain: "wit",
    description: "Retrieve work item query data for a project. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["get", "get_results", "wiql"])
        .describe("The action to perform. Options: get (get a query by ID or path), get_results (run a saved query and return results), wiql (execute an ad-hoc WIQL query)."),
      project: z.string().describe("Project name or ID."),
      query: z.string().optional().describe("Query ID or path (e.g. 'Shared Queries/Active Bugs') for get."),
      id: z.string().optional().describe("Query ID (GUID) for get_results."),
      wiql: z.string().optional().describe("WIQL text for wiql, e.g. SELECT [System.Id] FROM WorkItems WHERE [System.State] = 'Active'."),
      team: z.string().optional().describe("Team name, for @CurrentIteration and team-scoped macros."),
      depth: z.coerce.number().optional().describe("Folder depth for get (0-2)."),
      top: z.coerce.number().optional().describe("Maximum number of work items to return. Default 200."),
      fields: z.array(z.string()).optional().describe("Fields to return for each work item."),
      responseType: z.enum(["ids", "items"]).optional().describe("ids returns only IDs; items (default) returns the work items."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      if (a.action === "get") {
        return ctx.client.request({
          path: `${enc(a.project)}/_apis/wit/queries/${requireArg(a.query, "query", a.action).split("/").map(enc).join("/")}`,
          apiVersion: V,
          query: { $depth: a.depth, $expand: "wiql" },
        });
      }
      const top = Math.min(a.top ?? 200, 1000);
      const resp =
        a.action === "get_results"
          ? await ctx.client.request<any>({ path: `${scope(a.project, a.team)}_apis/wit/wiql/${enc(requireArg(a.id, "id", a.action))}`, apiVersion: V, query: { $top: top } })
          : await runWiql(ctx, a.project, a.team, requireArg(a.wiql, "wiql", a.action), top);
      const ids = idsFromWiql(resp).slice(0, top);
      if (a.responseType === "ids") return { count: ids.length, ids };
      return getItems(ctx, ids, { fields: a.fields });
    },
  }),

  defineTool({
    name: "wit_work_item_attachment",
    domain: "wit",
    description: "Download a work item attachment by its ID. Text files are returned as text, other files as base64 (max 1 MB).",
    schema: {
      project: z.string().describe("Project name or ID."),
      attachmentId: z.string().describe("Attachment ID (GUID), from the attachment URL in the work item relations."),
      fileName: z.string().optional().describe("File name, used to decide whether the file is text."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const bytes = await ctx.client.request<Buffer>({
        path: `${enc(a.project)}/_apis/wit/attachments/${enc(a.attachmentId)}`,
        apiVersion: V,
        binary: true,
        query: { fileName: a.fileName, download: true },
      });
      if (bytes.length > 1_048_576) return { size: bytes.length, note: "Attachment is larger than 1 MB and was not returned." };
      const isText = /\.(txt|md|json|xml|ya?ml|csv|log|ini|config|cs|ts|js|py|sql|html?)$/i.test(a.fileName ?? "") || !bytes.includes(0);
      return isText ? { fileName: a.fileName, text: bytes.toString("utf8") } : { fileName: a.fileName, base64: bytes.toString("base64") };
    },
  }),

  // ---- writes --------------------------------------------------------------------------------

  defineTool({
    name: "wit_work_item_write",
    domain: "wit",
    write: true,
    description:
      "Write operations for work items. Use the action parameter to specify the operation. update_batch first returns a preview with old and new values and a confirmToken; call again with the token after the user agrees.",
    schema: {
      action: z
        .enum(["create", "update", "update_batch", "add_child", "delete"])
        .describe(
          "The action to perform. Options: create (create a new work item), update (update fields on a single work item), update_batch (update multiple work items, with preview), add_child (create child work items under a parent), delete (move a work item to the recycle bin; only when enabled by the administrator, with preview).",
        ),
      project: z.string().optional().describe("Project name or ID. Required for create and add_child."),
      workItemType: z.string().optional().describe("Work item type for create and add_child, e.g. Task, Bug, User Story."),
      id: z.coerce.number().optional().describe("Work item ID for update, delete, and the parent ID for add_child."),
      fields: z
        .array(fieldUpdate)
        .optional()
        .describe('Field values for create and update, e.g. [{"path":"/fields/System.Title","value":"Fix login"}].'),
      updates: z
        .array(z.object({ id: z.coerce.number(), fields: z.array(fieldUpdate) }))
        .optional()
        .describe("For update_batch: one entry per work item with its field updates."),
      children: z
        .array(z.object({ title: z.string(), fields: z.array(fieldUpdate).optional() }))
        .optional()
        .describe("For add_child: the child items to create."),
      validateOnly: z.boolean().optional().describe("Validate without saving (create and update)."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const confirmArgs = a as Record<string, unknown>;
      switch (a.action) {
        case "create": {
          const project = requireArg(a.project, "project", a.action);
          const type = requireArg(a.workItemType, "workItemType", a.action);
          const fields = requireArg(a.fields, "fields", a.action);
          const refs = fieldRefs(fields);
          if (!a.validateOnly) {
            await ctx.precheck(
              `Cannot create this ${type}`,
              () => ctx.client.request({ method: "POST", path: `${enc(project)}/_apis/wit/workitems/$${enc(type)}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body: toPatch(fields) }),
              { project, fields: refs },
            );
            await ctx.confirmWrite(
              confirmArgs,
              { action: "create", project, workItemType: type, fields: fields.map((f) => ({ field: fieldRef(f.path) ?? f.path, value: short(f.value) })) },
              "This creates a new work item. Nothing has been changed yet.",
              { fields: refs, project },
            );
          }
          const wi = await ctx.write({ project, fields: refs }, () =>
            ctx.client.request<any>({
              method: "POST",
              path: `${enc(project)}/_apis/wit/workitems/$${enc(type)}`,
              apiVersion: V,
              contentType: PATCH_JSON,
              query: { validateOnly: a.validateOnly },
              body: toPatch(fields),
            }),
          );
          if (!a.validateOnly && wi?.id) ctx.record(project, [{ kind: "create", workItemId: wi.id, rev: wi.rev ?? 1, workItemType: type }]);
          return summarise(wi);
        }
        case "update": {
          const id = requireArg(a.id, "id", a.action);
          const fields = requireArg(a.fields, "fields", a.action);
          const refs = fieldRefs(fields);
          const item = await ctx.client.request<any>({
            path: `_apis/wit/workitems/${id}`,
            apiVersion: V,
            query: { fields: [...new Set(["System.TeamProject", "System.Title", ...refs])].join(",") },
          });
          const project = item?.fields?.["System.TeamProject"];
          ctx.guard.assertProject(project);
          if (!a.validateOnly) {
            await ctx.precheck(
              `Cannot update work item ${id}`,
              () => ctx.client.request({ method: "PATCH", path: `_apis/wit/workitems/${id}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body: toPatch(fields) }),
              { project, fields: refs },
            );
            await ctx.confirmWrite(
              confirmArgs,
              { id, title: item?.fields?.["System.Title"], changes: oldNew(item, fields) },
              `This changes work item ${id}. Nothing has been changed yet.`,
              { fields: refs, project },
            );
          }
          const wi = await ctx.write({ project, fields: refs, audit: { ids: [id] } }, () =>
            ctx.client.request<any>({
              method: "PATCH",
              path: `_apis/wit/workitems/${id}`,
              apiVersion: V,
              contentType: PATCH_JSON,
              query: { validateOnly: a.validateOnly },
              body: toPatch(fields),
            }),
          );
          if (!a.validateOnly && refs.length && wi?.rev !== undefined) {
            ctx.record(project, [{ kind: "fields", workItemId: id, rev: wi.rev, before: before(item, refs) }]);
          }
          return { ...(summarise(wi) as object), changedFields: refs };
        }
        case "update_batch": {
          const updates = requireArg(a.updates, "updates", a.action);
          if (updates.length > ctx.config.maxBatch) {
            throw new PolicyError(batchLimitMessage(ctx.config, `Batch has ${updates.length} items`));
          }
          const current = await getItems(ctx, updates.map((u) => u.id), {
            fields: [...new Set(["System.Id", "System.TeamProject", "System.Title", ...fieldRefs(updates.flatMap((u) => u.fields))])],
          });
          const byId = new Map(current.map((wi) => [wi.id, wi]));
          const missing = updates.filter((u) => !byId.has(u.id)).map((u) => u.id);
          if (missing.length) throw new PolicyError(`Work items not found or not allowed: ${missing.join(", ")}.`);
          const allRefs = fieldRefs(updates.flatMap((u) => u.fields));
          ctx.guard.assertAllowed(ctx.tool, a.action, allRefs);
          current.forEach((wi) => ctx.guard.assertProject(wi.fields?.["System.TeamProject"]));
          for (const u of updates) {
            await ctx.precheck(
              `Cannot update work item ${u.id}`,
              () => ctx.client.request({ method: "PATCH", path: `_apis/wit/workitems/${u.id}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body: toPatch(u.fields) }),
              { project: byId.get(u.id)?.fields?.["System.TeamProject"], count: updates.length, fields: allRefs },
            );
          }
          const preview = updates.map((u) => ({
            id: u.id,
            title: byId.get(u.id)?.fields?.["System.Title"],
            changes: oldNew(byId.get(u.id), u.fields),
          }));
          ctx.requireConfirmation(confirmArgs, preview, `This will change ${updates.length} work item${updates.length === 1 ? "" : "s"}. Nothing has been changed yet.`);
          const projects = [...new Set(current.map((wi) => wi.fields["System.TeamProject"]))];
          projects.forEach((p) => ctx.guard.assertProject(p));
          return ctx.write({ project: projects[0], count: updates.length, fields: allRefs, audit: { ids: updates.map((u) => u.id) } }, async () => {
            const results: any[] = [];
            const journal: JournalChange[] = [];
            for (const u of updates) {
              try {
                const r = await ctx.client.request<any>({ method: "PATCH", path: `_apis/wit/workitems/${u.id}`, apiVersion: V, contentType: PATCH_JSON, body: toPatch(u.fields) });
                results.push({ id: u.id, ok: true, rev: r?.rev });
                const refs = fieldRefs(u.fields);
                if (refs.length && r?.rev !== undefined) {
                  journal.push({ kind: "fields", workItemId: u.id, rev: r.rev, before: before(byId.get(u.id), refs) });
                }
              } catch (err) {
                results.push({ id: u.id, ok: false, error: (err as Error).message });
              }
            }
            // One journal entry for the whole call: one undo reverts all of it.
            ctx.record(projects[0], journal);
            return results;
          });
        }
        case "add_child": {
          const project = requireArg(a.project, "project", a.action);
          const parentId = requireArg(a.id, "id", a.action);
          const type = requireArg(a.workItemType, "workItemType", a.action);
          const children = requireArg(a.children, "children", a.action);
          if (children.length > ctx.config.maxBatch) throw new PolicyError(batchLimitMessage(ctx.config, `${children.length} children given`));
          const parentUrl = new URL(`_apis/wit/workItems/${parentId}`, ctx.client.baseUrl).toString();
          const childRefs = fieldRefs(children.flatMap((c) => c.fields ?? []));
          const childPatch = (c: (typeof children)[number]) => [
            { op: "add", path: "/fields/System.Title", value: c.title },
            ...toPatch(c.fields ?? []),
            { op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Hierarchy-Reverse", url: parentUrl } },
          ];
          for (const c of children) {
            await ctx.precheck(
              `Cannot create child "${c.title}"`,
              () => ctx.client.request({ method: "POST", path: `${enc(project)}/_apis/wit/workitems/$${enc(type)}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body: childPatch(c) }),
              { project, count: children.length, fields: childRefs },
            );
          }
          await ctx.confirmWrite(
            confirmArgs,
            { action: "add_child", project, parent: parentId, workItemType: type, children: children.map((c) => ({ title: c.title, fields: (c.fields ?? []).map((f) => fieldRef(f.path) ?? f.path) })) },
            `This creates ${children.length} child work item${children.length === 1 ? "" : "s"}. Nothing has been changed yet.`,
            { count: children.length, fields: childRefs, project, always: true },
          );
          return ctx.write({ project, count: children.length, fields: childRefs, audit: { ids: [parentId] } }, async () => {
            const created: any[] = [];
            const journal: JournalChange[] = [];
            try {
              for (const c of children) {
                const wi = await ctx.client.request({ method: "POST", path: `${enc(project)}/_apis/wit/workitems/$${enc(type)}`, apiVersion: V, contentType: PATCH_JSON, body: childPatch(c) });
                created.push(summarise(wi));
                if ((wi as any)?.id) journal.push({ kind: "create", workItemId: (wi as any).id, rev: (wi as any).rev ?? 1, workItemType: type });
              }
            } finally {
              // One journal entry per call, also for a partial run.
              ctx.record(project, journal);
            }
            return created;
          });
        }
        case "delete": {
          const id = requireArg(a.id, "id", a.action);
          const [wi] = await getItems(ctx, [id]);
          if (!wi) throw new PolicyError(`Work item ${id} not found or not allowed.`);
          await ctx.guard.beforeWrite({ domain: "wit", project: wi.fields["System.TeamProject"], count: 0, destructive: true });
          ctx.requireConfirmation(confirmArgs, summarise(wi), `This moves work item ${id} to the recycle bin. Nothing has been changed yet.`);
          return ctx.write({ project: wi.fields["System.TeamProject"], destructive: true, audit: { ids: [id] } }, () =>
            ctx.client.request({ method: "DELETE", path: `_apis/wit/workitems/${id}`, apiVersion: V }),
          ).then(() => ({ id, deleted: true, note: "Moved to the recycle bin; it can be restored there." }));
        }
      }
    },
  }),

  defineTool({
    name: "wit_work_item_comment_write",
    domain: "wit",
    write: true,
    description: "Write operations for work item comments. Use the action parameter to specify the operation.",
    schema: {
      action: z.enum(["add", "update"]).describe("The action to perform. Options: add (add a comment to a work item), update (update an existing comment on a work item)."),
      project: z.string().describe("Project name or ID."),
      workItemId: z.coerce.number().describe("Work item ID."),
      commentId: z.coerce.number().optional().describe("Comment ID for update."),
      text: z.string().describe("Comment text (HTML or plain text)."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const base = `${enc(a.project)}/_apis/wit/workItems/${a.workItemId}/comments`;
      const audit = { ids: [a.workItemId] };
      await ctx.precheck(
        `Cannot comment on work item ${a.workItemId}`,
        () => ctx.client.request({ path: `${enc(a.project)}/_apis/wit/workitems/${a.workItemId}`, apiVersion: V, query: { fields: "System.Id" } }),
        { project: a.project },
      );
      if (a.action === "add") {
        await ctx.confirmWrite(
          a as Record<string, unknown>,
          { action: "add", workItemId: a.workItemId, text: short(a.text, 500) },
          "This adds a comment. Nothing has been changed yet.",
          { project: a.project },
        );
        const c = await ctx.write({ project: a.project, audit }, () => ctx.client.request<any>({ method: "POST", path: base, apiVersion: COMMENTS_V, body: { text: a.text } }));
        if (c?.id !== undefined) ctx.record(a.project, [{ kind: "comment_add", workItemId: a.workItemId, commentId: c.id }]);
        return c;
      }
      const commentId = requireArg(a.commentId, "commentId", a.action);
      const old = await ctx.precheck(`Cannot change comment ${commentId}`, () => ctx.client.request<any>({ path: `${base}/${commentId}`, apiVersion: COMMENTS_V }), { project: a.project });
      await ctx.confirmWrite(
        a as Record<string, unknown>,
        { action: "update", workItemId: a.workItemId, commentId, old: short(old?.text, 500) ?? null, new: short(a.text, 500) },
        "This changes a comment. It is not in the undo journal. Nothing has been changed yet.",
        { project: a.project },
      );
      return ctx.write({ project: a.project, audit }, () =>
        ctx.client.request({ method: "PATCH", path: `${base}/${commentId}`, apiVersion: COMMENTS_V, body: { text: a.text } }),
      );
    },
  }),

  defineTool({
    name: "wit_work_item_link_write",
    domain: "wit",
    write: true,
    description: "Write operations for work item links. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["link", "unlink", "link_to_pull_request", "add_artifact_link"])
        .describe(
          "The action to perform. Options: link (link two work items together), unlink (remove links of a type to a work item), link_to_pull_request (link a work item to a pull request), add_artifact_link (add a branch, commit or build artifact link).",
        ),
      id: z.coerce.number().describe("Work item ID to change."),
      linkToId: z.coerce.number().optional().describe("Other work item ID for link and unlink."),
      type: z
        .enum(["parent", "child", "related", "predecessor", "successor", "duplicate", "duplicate_of", "tests", "tested_by", "affects", "affected_by"])
        .optional()
        .describe("Link type for link and unlink. Default related."),
      comment: z.string().optional().describe("Link comment."),
      repositoryId: z.string().optional().describe("Repository ID (GUID) for link_to_pull_request and add_artifact_link."),
      pullRequestId: z.coerce.number().optional().describe("Pull request ID for link_to_pull_request."),
      artifactType: z.enum(["branch", "commit", "build"]).optional().describe("For add_artifact_link."),
      branchName: z.string().optional().describe("Branch name (without refs/heads/) for add_artifact_link."),
      commitId: z.string().optional().describe("Commit SHA for add_artifact_link."),
      buildId: z.coerce.number().optional().describe("Build ID for add_artifact_link."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const project = await projectOfItem(ctx, a.id);
      const rel = LINK_TYPES[a.type ?? "related"];
      let patch: any[];
      let removed: any[] = [];
      if (a.action === "link") {
        const url = new URL(`_apis/wit/workItems/${requireArg(a.linkToId, "linkToId", a.action)}`, ctx.client.baseUrl).toString();
        patch = [{ op: "add", path: "/relations/-", value: { rel, url, attributes: a.comment ? { comment: a.comment } : {} } }];
      } else if (a.action === "unlink") {
        const wi = await ctx.client.request<any>({ path: `_apis/wit/workitems/${a.id}`, apiVersion: V, query: { $expand: "relations" } });
        const target = requireArg(a.linkToId, "linkToId", a.action);
        const indexes = (wi.relations ?? [])
          .map((r: any, i: number) => ({ r, i }))
          .filter(({ r }: any) => r.rel === rel && String(r.url).endsWith(`/${target}`))
          .map(({ i }: any) => i)
          .reverse();
        if (!indexes.length) throw new PolicyError(`No ${a.type ?? "related"} link from ${a.id} to ${target}.`);
        patch = indexes.map((i: number) => ({ op: "remove", path: `/relations/${i}` }));
        removed = indexes.map((i: number) => wi.relations[i]);
      } else {
        const projectId = (await ctx.client.request<any>({ path: `_apis/projects/${enc(project)}`, apiVersion: V })).id;
        let url: string;
        let name: string;
        const repo = a.repositoryId;
        if (a.action === "link_to_pull_request") {
          url = `vstfs:///Git/PullRequestId/${projectId}%2F${requireArg(repo, "repositoryId", a.action)}%2F${requireArg(a.pullRequestId, "pullRequestId", a.action)}`;
          name = "Pull Request";
        } else if (a.artifactType === "branch") {
          url = `vstfs:///Git/Ref/${projectId}%2F${requireArg(repo, "repositoryId", a.action)}%2FGB${encodeURIComponent(requireArg(a.branchName, "branchName", a.action))}`;
          name = "Branch";
        } else if (a.artifactType === "commit") {
          url = `vstfs:///Git/Commit/${projectId}%2F${requireArg(repo, "repositoryId", a.action)}%2F${requireArg(a.commitId, "commitId", a.action)}`;
          name = "Fixed in Commit";
        } else if (a.artifactType === "build") {
          url = `vstfs:///Build/Build/${requireArg(a.buildId, "buildId", a.action)}`;
          name = "Build";
        } else throw new PolicyError('artifactType is required for add_artifact_link: "branch", "commit" or "build".');
        patch = [{ op: "add", path: "/relations/-", value: { rel: "ArtifactLink", url, attributes: { name, ...(a.comment ? { comment: a.comment } : {}) } } }];
      }
      if (a.action === "link") {
        await ctx.precheck(`Cannot link to work item ${a.linkToId}`, () => ctx.client.request({ path: `_apis/wit/workitems/${a.linkToId}`, apiVersion: V, query: { fields: "System.Id" } }), { project });
      }
      await ctx.precheck(
        `Cannot change the links of work item ${a.id}`,
        () => ctx.client.request({ method: "PATCH", path: `_apis/wit/workitems/${a.id}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body: patch }),
        { project },
      );
      await ctx.confirmWrite(
        a as Record<string, unknown>,
        { action: a.action, id: a.id, linkType: a.type ?? (a.action === "link" || a.action === "unlink" ? "related" : a.artifactType ?? a.action), linkToId: a.linkToId, operations: patch.map((p) => ({ op: p.op, path: p.path, rel: p.value?.rel, url: p.value?.url })) },
        `This changes the links of work item ${a.id}. Nothing has been changed yet.`,
        { project },
      );
      const wi = await ctx.write({ project, audit: { ids: [a.id] } }, () =>
        ctx.client.request<any>({ method: "PATCH", path: `_apis/wit/workitems/${a.id}`, apiVersion: V, contentType: PATCH_JSON, body: patch }),
      );
      if (wi?.rev !== undefined) {
        const added = patch.filter((p) => p.op === "add").map((p) => ({ kind: "link_add" as const, workItemId: a.id, rev: wi.rev, rel: p.value.rel as string, relationUrl: p.value.url as string }));
        const gone = removed.map((r) => ({ kind: "link_remove" as const, workItemId: a.id, rev: wi.rev, rel: r.rel as string, relationUrl: r.url as string, attributes: r.attributes }));
        ctx.record(project, [...added, ...gone]);
      }
      return summarise(wi);
    },
  }),
];

const LINK_TYPES: Record<string, string> = {
  parent: "System.LinkTypes.Hierarchy-Reverse",
  child: "System.LinkTypes.Hierarchy-Forward",
  related: "System.LinkTypes.Related",
  predecessor: "System.LinkTypes.Dependency-Reverse",
  successor: "System.LinkTypes.Dependency-Forward",
  duplicate: "System.LinkTypes.Duplicate-Forward",
  duplicate_of: "System.LinkTypes.Duplicate-Reverse",
  tests: "Microsoft.VSTS.Common.TestedBy-Reverse",
  tested_by: "Microsoft.VSTS.Common.TestedBy-Forward",
  affects: "Microsoft.VSTS.Common.Affects-Forward",
  affected_by: "Microsoft.VSTS.Common.Affects-Reverse",
};

function summarise(wi: any) {
  if (!wi?.fields) return wi;
  return {
    id: wi.id,
    rev: wi.rev,
    type: wi.fields["System.WorkItemType"],
    title: wi.fields["System.Title"],
    state: wi.fields["System.State"],
    project: wi.fields["System.TeamProject"],
    url: wi._links?.html?.href,
  };
}
