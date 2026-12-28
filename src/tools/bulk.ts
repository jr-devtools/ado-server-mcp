import { batchLimitMessage } from "../config.js";
import { z } from "zod";
import { PolicyError } from "../guard.js";
import type { JournalChange } from "../journal.js";
import { confirmTokenArg, defineTool, fieldOp, normalizeIdentity, scope, values } from "./common.js";

const V = "7.0";
const PATCH_JSON = "application/json-patch+json";

const LINK_TYPES: Record<string, string> = {
  parent: "System.LinkTypes.Hierarchy-Reverse",
  child: "System.LinkTypes.Hierarchy-Forward",
  related: "System.LinkTypes.Related",
  predecessor: "System.LinkTypes.Dependency-Reverse",
  successor: "System.LinkTypes.Dependency-Forward",
};

/** Splits a System.Tags value ("a; b") into tags. */
export function splitTags(value: unknown): string[] {
  return typeof value === "string" ? value.split(";").map((t) => t.trim()).filter(Boolean) : [];
}

/** Adds and removes tags, case-insensitive, without duplicates. Returns the new "; "-separated value. */
export function applyTags(current: unknown, add: string[] = [], remove: string[] = []): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of [...splitTags(current), ...add.flatMap(splitTags)]) {
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  const drop = new Set(remove.flatMap(splitTags).map((t) => t.toLowerCase()));
  return out.filter((t) => !drop.has(t.toLowerCase())).join("; ");
}

const same = (a: unknown, b: unknown) => (a ?? "") === (b ?? "") || JSON.stringify(a) === JSON.stringify(b);

interface Plan {
  id: number;
  title: unknown;
  project: string;
  rev: number;
  changes: Record<string, { old: unknown; new: unknown }>;
  link?: { rel: string; url: string };
  before: Record<string, unknown>;
}

export const bulkTools = [
  defineTool({
    name: "wit_bulk_update",
    domain: "wit",
    write: true,
    description:
      "Change many work items in one go, selected by a WIQL query or a list of IDs. Always returns a preview with old and new values per item and a confirmToken first (call again with the same arguments plus the token after the user agrees). At most --max-batch items; narrow the query when there are more. Each changed item counts as one write. Everything is journaled, so ado_undo reverts the whole batch.",
    schema: {
      wiql: z.string().optional().describe("WIQL query that selects the items, e.g. SELECT [System.Id] FROM WorkItems WHERE [System.Tags] CONTAINS 'old'. Use this or ids."),
      ids: z.array(z.coerce.number()).optional().describe("Work item IDs. Use this or wiql."),
      project: z.string().optional().describe("Project name or ID, to scope the WIQL query."),
      operations: z
        .object({
          set: z.record(z.string(), z.any()).optional().describe('Field reference name to new value, e.g. {"Microsoft.VSTS.Common.Priority": 2}.'),
          addTags: z.array(z.string()).optional().describe("Tags to add (case-insensitive, no duplicates)."),
          removeTags: z.array(z.string()).optional().describe("Tags to remove (case-insensitive)."),
          state: z.string().optional().describe("New System.State."),
          assignedTo: z.string().optional().describe("New System.AssignedTo (display name or email). Empty string clears it."),
          iterationPath: z.string().optional().describe("New System.IterationPath."),
          areaPath: z.string().optional().describe("New System.AreaPath."),
          linkTo: z
            .object({ id: z.coerce.number(), type: z.enum(["parent", "child", "related", "predecessor", "successor"]).optional() })
            .optional()
            .describe("Add a link from every item to this work item. Default type related."),
        })
        .describe("What to change on every selected item."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const op = a.operations;
      const set: Record<string, unknown> = { ...(op.set ?? {}) };
      if (op.state !== undefined) set["System.State"] = op.state;
      if (op.assignedTo !== undefined) set["System.AssignedTo"] = op.assignedTo;
      if (op.iterationPath !== undefined) set["System.IterationPath"] = op.iterationPath;
      if (op.areaPath !== undefined) set["System.AreaPath"] = op.areaPath;
      const tagging = !!(op.addTags?.length || op.removeTags?.length);
      const refs = [...Object.keys(set), ...(tagging ? ["System.Tags"] : [])];
      if (!refs.length && !op.linkTo) throw new PolicyError("No operations given: use set, addTags, removeTags, state, assignedTo, iterationPath, areaPath or linkTo.");
      if (!a.wiql && !a.ids?.length) throw new PolicyError('Give "wiql" or "ids" to select the work items.');
      if (a.wiql && a.ids?.length) throw new PolicyError('Give either "wiql" or "ids", not both.');
      if (a.project) ctx.guard.assertProject(a.project);
      ctx.guard.assertAllowed(ctx.tool, ctx.action, refs);

      // 1. Selection, capped at maxBatch.
      const max = ctx.config.maxBatch;
      const tooMany = (n: string) =>
        new PolicyError(`${batchLimitMessage(ctx.config, `The selection has ${n} work items`)} Or narrow the query (more conditions, a smaller area or iteration).`);
      let ids: number[];
      if (a.wiql) {
        const resp = await ctx.client.request<any>({
          method: "POST",
          path: `${scope(a.project)}_apis/wit/wiql`,
          apiVersion: V,
          query: { $top: max + 1 },
          body: { query: a.wiql },
        });
        ids = Array.isArray(resp?.workItems)
          ? resp.workItems.map((w: any) => w.id)
          : [...new Set<number>((resp?.workItemRelations ?? []).map((r: any) => r.target?.id).filter(Boolean))];
        if (ids.length > max) throw tooMany(`more than ${max}`);
      } else {
        ids = [...new Set(a.ids!)];
        if (ids.length > max) throw tooMany(String(ids.length));
      }
      if (!ids.length) return { selected: 0, note: "The selection is empty. Nothing to do." };

      // 2. Current values.
      const fields = [...new Set(["System.Id", "System.TeamProject", "System.Title", ...refs])];
      const resp = await ctx.client.request({ method: "POST", path: "_apis/wit/workitemsbatch", apiVersion: V, body: { ids, fields, errorPolicy: "Omit" } });
      const found = new Map<number, any>(values(resp).filter(Boolean).map((w: any) => [w.id, w]));
      const missing = ids.filter((id) => !found.has(id));
      if (missing.length) throw new PolicyError(`Work items not found or not accessible: ${missing.slice(0, 25).join(", ")}${missing.length > 25 ? ` and ${missing.length - 25} more` : ""}.`);
      for (const w of found.values()) ctx.guard.assertProject(w.fields?.["System.TeamProject"]);

      // 3. Plan per item.
      const rel = op.linkTo ? LINK_TYPES[op.linkTo.type ?? "related"] : undefined;
      const linkUrl = op.linkTo ? new URL(`_apis/wit/workItems/${op.linkTo.id}`, ctx.client.baseUrl).toString() : undefined;
      const plans: Plan[] = [];
      const unchanged: number[] = [];
      for (const id of ids) {
        const w = found.get(id);
        const changes: Plan["changes"] = {};
        for (const [ref, value] of Object.entries(set)) {
          const cur = normalizeIdentity(w.fields?.[ref]);
          if (!same(cur, normalizeIdentity(value))) changes[ref] = { old: cur ?? null, new: value ?? null };
        }
        if (tagging) {
          const next = applyTags(w.fields?.["System.Tags"], op.addTags, op.removeTags);
          if (!same(splitTags(w.fields?.["System.Tags"]).join("; "), next)) changes["System.Tags"] = { old: w.fields?.["System.Tags"] ?? null, new: next };
        }
        const link = rel && linkUrl && id !== op.linkTo!.id ? { rel, url: linkUrl } : undefined;
        if (!Object.keys(changes).length && !link) {
          unchanged.push(id);
          continue;
        }
        plans.push({
          id,
          title: w.fields?.["System.Title"],
          project: w.fields?.["System.TeamProject"],
          rev: w.rev,
          changes,
          link,
          before: Object.fromEntries(Object.keys(changes).map((r) => [r, normalizeIdentity(w.fields?.[r]) ?? null])),
        });
      }
      if (!plans.length) return { selected: ids.length, changed: 0, note: "All selected items already have the requested values. Nothing to do." };

      const preview = {
        selected: ids.length,
        willChange: plans.length,
        alreadyUpToDate: unchanged.length,
        items: plans.map((p) => ({
          id: p.id,
          title: p.title,
          changes: Object.entries(p.changes).map(([field, c]) => ({ field, old: c.old, new: c.new })),
          ...(p.link ? { addLink: `${op.linkTo!.type ?? "related"} -> ${op.linkTo!.id}` } : {}),
        })),
      };
      const project = plans[0].project;
      // The confirm token is bound to the resolved selection (ids and revisions): a WIQL that now matches other or
      // changed items needs a new preview.
      const confirmArgs = { ...(a as Record<string, unknown>), resolvedSelection: ids.map((id) => [id, found.get(id).rev]) };
      // Let the server validate every change first (states, identities, iteration and area paths, links), so the
      // preview never offers a batch that will fail.
      const bodyOf = (p: Plan) => {
        const body: any[] = [{ op: "test", path: "/rev", value: p.rev }];
        for (const [ref, c] of Object.entries(p.changes)) body.push(fieldOp(ref, c.new));
        if (p.link) body.push({ op: "add", path: "/relations/-", value: { rel: p.link.rel, url: p.link.url, attributes: {} } });
        return body;
      };
      if (op.linkTo) {
        await ctx.precheck(`Cannot link to work item ${op.linkTo.id}`, () => ctx.client.request({ path: `_apis/wit/workitems/${op.linkTo!.id}`, apiVersion: V, query: { fields: "System.Id" } }), {
          project,
          count: plans.length,
          fields: refs,
        });
      }
      for (const p of plans) {
        await ctx.precheck(
          `Cannot update work item ${p.id}`,
          () => ctx.client.request({ method: "PATCH", path: `_apis/wit/workitems/${p.id}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body: bodyOf(p) }),
          { project: p.project, count: plans.length, fields: refs },
        );
      }
      await ctx.confirmWrite(
        confirmArgs,
        preview,
        `This changes ${plans.length} work item${plans.length === 1 ? "" : "s"} (counts as ${plans.length} write${plans.length === 1 ? "" : "s"}). Nothing has been changed yet.`,
        { count: plans.length, fields: refs, project, always: true },
      );

      // 4. Execute, per item; the revision check keeps us from overwriting a change made in the meantime.
      const journal: JournalChange[] = [];
      const results = await ctx.write(
        { project, count: plans.length, fields: refs, audit: { ids: plans.map((p) => p.id), fields: refs }, succeeded: (r) => (r as any[]).filter((x) => x.ok).length },
        async () => {
          const out: any[] = [];
          for (const p of plans) {
            try {
              const r = await ctx.client.request<any>({ method: "PATCH", path: `_apis/wit/workitems/${p.id}`, apiVersion: V, contentType: PATCH_JSON, body: bodyOf(p) });
              out.push({ id: p.id, ok: true, rev: r?.rev });
              if (r?.rev !== undefined) {
                if (Object.keys(p.before).length) journal.push({ kind: "fields", workItemId: p.id, rev: r.rev, before: p.before });
                if (p.link) journal.push({ kind: "link_add", workItemId: p.id, rev: r.rev, rel: p.link.rel, relationUrl: p.link.url });
              }
            } catch (err) {
              out.push({ id: p.id, ok: false, error: (err as Error).message });
            }
          }
          return out;
        },
      );
      // One journal entry for the whole batch: one undo reverts all of it.
      ctx.record(project, journal);
      const failed = results.filter((r: any) => !r.ok).length;
      return { changed: results.length - failed, failed, results, note: failed ? "Failed items were not changed. Use ado_undo to revert the successful ones." : "Use ado_undo to revert this batch." };
    },
  }),
];
