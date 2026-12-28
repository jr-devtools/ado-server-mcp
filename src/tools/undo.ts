import { z } from "zod";
import { AdoError } from "../client.js";
import { BUY_URL, PolicyError } from "../guard.js";
import type { JournalChange, JournalEntry } from "../journal.js";
import { confirmTokenArg, defineTool, enc, fieldOp, normalizeIdentity, type ToolContext } from "./common.js";

const V = "7.0";
const COMMENTS_V = "7.0-preview.3";
const PATCH_JSON = "application/json-patch+json";

const NOT_UNDOABLE = "Not in the undo journal (cannot be undone): pull requests, branches, pipeline runs, wiki pages and test plans.";

async function getItem(ctx: ToolContext, id: number, query: Record<string, string> = {}): Promise<any> {
  return ctx.client.request<any>({ path: `_apis/wit/workitems/${id}`, apiVersion: V, query });
}

function describe(e: JournalEntry & { undone: boolean }) {
  return {
    journalId: e.id,
    at: e.at,
    tool: e.tool,
    ...(e.action ? { action: e.action } : {}),
    project: e.project,
    items: [...new Set(e.entries.map((c) => c.workItemId))],
    changes: e.entries.map((c) => c.kind),
    undone: e.undone,
  };
}

function fieldsOf(e: JournalEntry): string[] {
  return [...new Set(e.entries.flatMap((c) => (c.kind === "fields" ? Object.keys(c.before) : [])))];
}

/** PATCH with `test /rev`: fails with a clear message when someone changed the item after the journaled action. */
async function patchWithRev(ctx: ToolContext, id: number, rev: number, ops: any[]): Promise<any> {
  try {
    return await ctx.client.request<any>({
      method: "PATCH",
      path: `_apis/wit/workitems/${id}`,
      apiVersion: V,
      contentType: PATCH_JSON,
      body: [{ op: "test", path: "/rev", value: rev }, ...ops],
    });
  } catch (err) {
    if (err instanceof AdoError) {
      throw new PolicyError(
        `Work item ${id} was changed by someone else after this action (expected revision ${rev}), or the server refused the restore. Nothing was undone for this item. Server said: ${err.message}`,
      );
    }
    throw err;
  }
}

/** All journal changes of one entry for one work item, with the latest known revision. */
interface ItemPlan {
  id: number;
  rev: number;
  changes: JournalChange[];
  /** Entry created this item: undo removes it (state Removed, or DELETE when the type has no Removed state). */
  create?: Extract<JournalChange, { kind: "create" }>;
  /** The undo of a create will DELETE the item (recycle bin) instead of setting it to Removed. */
  deletes?: boolean;
  project: string;
}

/** Groups changes per work item. Items that were created come out last-created first, so children go before their parent. */
function groupByItem(entries: JournalChange[]): Array<{ id: number; rev: number; changes: JournalChange[] }> {
  const groups = new Map<number, { id: number; rev: number; changes: JournalChange[] }>();
  for (const c of entries) {
    const g = groups.get(c.workItemId) ?? { id: c.workItemId, rev: 0, changes: [] };
    g.changes.push(c);
    if ("rev" in c && typeof c.rev === "number") g.rev = Math.max(g.rev, c.rev);
    groups.set(c.workItemId, g);
  }
  return [...groups.values()].reverse();
}

async function planItems(ctx: ToolContext, project: string, entries: JournalChange[]): Promise<ItemPlan[]> {
  const plans: ItemPlan[] = [];
  for (const g of groupByItem(entries)) {
    const plan: ItemPlan = { ...g, project };
    const create = g.changes.find((c): c is Extract<JournalChange, { kind: "create" }> => c.kind === "create");
    if (create) {
      plan.create = create;
      const wi = await getItem(ctx, g.id, { fields: "System.TeamProject,System.WorkItemType" });
      plan.project = wi?.fields?.["System.TeamProject"] ?? project;
      const type = create.workItemType ?? wi?.fields?.["System.WorkItemType"];
      let hasRemoved = false;
      if (type) {
        const t = await ctx.client.request<any>({ path: `${enc(plan.project)}/_apis/wit/workitemtypes/${enc(type)}`, apiVersion: V }).catch(() => undefined);
        hasRemoved = (t?.states ?? []).some((s: any) => s?.name === "Removed");
      }
      plan.deletes = !hasRemoved;
    }
    plans.push(plan);
  }
  return plans;
}

/** One PATCH per work item with a single `test /rev` against the latest known revision. */
async function undoItem(ctx: ToolContext, p: ItemPlan): Promise<string[]> {
  const done: string[] = [];
  // Comments are deleted first; they are separate resources.
  for (const c of p.changes) {
    if (c.kind === "comment_add") {
      await ctx.client.request({ method: "DELETE", path: `${enc(p.project)}/_apis/wit/workItems/${c.workItemId}/comments/${c.commentId}`, apiVersion: COMMENTS_V });
      done.push("comment deleted");
    }
  }
  if (p.create) {
    const wi = await getItem(ctx, p.id, { fields: "System.Id" });
    if (wi?.rev !== p.rev) {
      throw new PolicyError(`Work item ${p.id} was changed after it was created (revision ${wi?.rev}, expected ${p.rev}); not removed.`);
    }
    if (p.deletes) {
      await ctx.client.request({ method: "DELETE", path: `_apis/wit/workitems/${p.id}`, apiVersion: V });
      done.push("moved to the recycle bin");
    } else {
      await patchWithRev(ctx, p.id, p.rev, [{ op: "add", path: "/fields/System.State", value: "Removed" }]);
      done.push("state set to Removed");
    }
    return done;
  }

  const ops: any[] = [];
  // Field restores: the oldest journaled value of a field wins.
  const before: Record<string, unknown> = {};
  for (const c of p.changes) if (c.kind === "fields") for (const [k, v] of Object.entries(c.before)) if (!(k in before)) before[k] = v;
  for (const [ref, value] of Object.entries(before)) {
    ops.push(fieldOp(ref, value));
  }
  if (Object.keys(before).length) done.push(`restored ${Object.keys(before).join(", ")}`);

  const added = p.changes.filter((c): c is Extract<JournalChange, { kind: "link_add" }> => c.kind === "link_add");
  if (added.length) {
    const wi = await getItem(ctx, p.id, { $expand: "relations" });
    const used = new Set<number>();
    for (const c of added) {
      const idx = (wi?.relations ?? []).findIndex((r: any, i: number) => !used.has(i) && r.rel === c.rel && sameRelationTarget(r.url, c.relationUrl));
      if (idx < 0) throw new PolicyError(`The link on work item ${p.id} no longer exists.`);
      used.add(idx);
    }
    for (const idx of [...used].sort((x, y) => y - x)) ops.push({ op: "remove", path: `/relations/${idx}` });
    done.push(added.length === 1 ? "link removed" : `${added.length} links removed`);
  }
  const removed = p.changes.filter((c): c is Extract<JournalChange, { kind: "link_remove" }> => c.kind === "link_remove");
  for (const c of removed) {
    const attrs: Record<string, unknown> = {};
    for (const k of ["comment", "name"]) if (c.attributes?.[k] !== undefined) attrs[k] = c.attributes[k];
    ops.push({ op: "add", path: "/relations/-", value: { rel: c.rel, url: c.relationUrl, attributes: attrs } });
  }
  if (removed.length) done.push(removed.length === 1 ? "link restored" : `${removed.length} links restored`);
  if (ops.length) await patchWithRev(ctx, p.id, p.rev, ops);
  return done;
}

const WORK_ITEM_URL = /\/_apis\/wit\/workitems\/(\d+)\/?$/i;

/**
 * Whether two relation URLs point at the same target. The server may add the project id to a work item URL
 * (`/<collection>/<projectId>/_apis/wit/workItems/5`) while we journaled it without, so work item links match on the id;
 * other links (artifacts, hyperlinks) match on the decoded URL, case-insensitively.
 */
export function sameRelationTarget(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const wa = WORK_ITEM_URL.exec(a);
  const wb = WORK_ITEM_URL.exec(b);
  if (wa || wb) return !!wa && !!wb && wa[1] === wb[1];
  const norm = (u: string) => {
    try {
      return decodeURIComponent(u).toLowerCase();
    } catch {
      return u.toLowerCase();
    }
  };
  return norm(a) === norm(b);
}

export const undoTools = [
  defineTool({
    name: "ado_undo",
    domain: "wit",
    write: true,
    description:
      "Undo recent work item changes made through this server (field updates, batch updates, created items, links, comments). list shows the journal; undo shows a preview and a confirmToken first. Free: only the latest action can be undone. Pro: any action in the history. Undo fails safely when someone changed the item in the meantime. " +
      NOT_UNDOABLE,
    schema: {
      action: z.enum(["list", "undo"]).describe("list (the latest 20 journal entries) or undo (reverse one entry, default the latest)."),
      journalId: z.string().optional().describe("Journal entry to undo. Default: the latest entry."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const all = ctx.journal.all();
      const latest = all.at(-1);
      ctx.guard.ensureTrialStarted();
      const pro = await ctx.guard.pro();
      if (a.action === "list") {
        return {
          plan: pro ? "pro or trial: any entry can be undone" : `free: only the latest entry can be undone (Pro: ${BUY_URL})`,
          note: NOT_UNDOABLE,
          entries: all.slice(-20).reverse().map((e) => ({ ...describe(e), undoable: !e.undone && (pro || e.id === latest?.id) })),
        };
      }
      const entry = a.journalId ? ctx.journal.get(a.journalId) : latest;
      if (!entry) throw new PolicyError(a.journalId ? `No journal entry "${a.journalId}". Use action "list".` : "The undo journal is empty.");
      if (entry.undone) throw new PolicyError(`Journal entry ${entry.id} was already undone.`);
      if (!pro && entry.id !== latest?.id) {
        throw new PolicyError(`The free plan can only undo the latest action (${latest?.id}). Undoing older actions needs Pro or the trial: ${BUY_URL}`);
      }
      ctx.guard.assertProject(entry.project);
      const fields = fieldsOf(entry);
      ctx.guard.assertAllowed(ctx.tool, a.action, fields);

      const plans = await planItems(ctx, entry.project, entry.entries);
      // Parts that DELETE need destructive actions: refuse the whole undo before anything is changed.
      const needsDestructive = [
        ...plans.filter((p) => p.create && p.deletes).map((p) => `work item ${p.id} (its type has no Removed state, so undo deletes it)`),
        ...plans.flatMap((p) => p.changes.filter((c) => c.kind === "comment_add").map(() => `the comment on work item ${p.id} (undo deletes it)`)),
      ];
      if (needsDestructive.length && !ctx.config.enableDestructive) {
        throw new PolicyError(
          `Undoing journal entry ${entry.id} needs destructive actions for: ${needsDestructive.join("; ")}. Destructive actions are turned off (an administrator can enable them with --enable-destructive, Pro). Nothing was changed.`,
        );
      }

      // Preview: what is there now, and what it will be set back to.
      const preview: any[] = [];
      for (const p of plans) {
        const refs = [...new Set(p.changes.flatMap((c) => (c.kind === "fields" ? Object.keys(c.before) : [])))];
        const willDo = [
          ...(p.create ? [p.deletes ? "delete the created item (recycle bin)" : "set the created item to Removed"] : []),
          ...(p.create ? [] : p.changes.filter((c) => c.kind === "link_add").map(() => "remove the added link")),
          ...(p.create ? [] : p.changes.filter((c) => c.kind === "link_remove").map(() => "restore the removed link")),
          ...p.changes.filter((c) => c.kind === "comment_add").map(() => "delete the added comment"),
        ];
        if (refs.length && !p.create) {
          const wi = await getItem(ctx, p.id, { fields: refs.join(",") });
          const first: Record<string, unknown> = {};
          for (const c of p.changes) if (c.kind === "fields") for (const [k, v] of Object.entries(c.before)) if (!(k in first)) first[k] = v;
          preview.push({
            workItemId: p.id,
            restore: refs.map((f) => ({ field: f, now: normalizeIdentity(wi?.fields?.[f]) ?? null, backTo: first[f] })),
            ...(willDo.length ? { willDo } : {}),
            changedByOthersSince: wi?.rev !== p.rev ? `revision ${wi?.rev}, expected ${p.rev}: undo will be refused` : undefined,
          });
        } else {
          preview.push({ workItemId: p.id, willDo });
        }
      }
      const confirmArgs = { ...a, journalId: entry.id } as Record<string, unknown>;
      ctx.requireConfirmation(confirmArgs, { journalId: entry.id, original: describe(entry), preview }, `This reverses journal entry ${entry.id} (${[entry.tool, entry.action].filter(Boolean).join(" ")}). Nothing has been changed yet.`);

      const results: any[] = [];
      await ctx.write(
        {
          project: entry.project,
          count: plans.length,
          fields,
          destructive: needsDestructive.length > 0,
          countsTowardQuota: false,
          audit: { ids: plans.map((p) => p.id) },
        },
        async () => {
          for (const p of plans) {
            try {
              results.push({ workItemId: p.id, ok: true, result: (await undoItem(ctx, p)).join("; ") });
            } catch (err) {
              results.push({ workItemId: p.id, ok: false, error: (err as Error).message });
            }
          }
        },
      );
      const ok = results.every((r) => r.ok);
      if (ok) ctx.journal.markUndone(entry.id);
      return { journalId: entry.id, undone: ok, results, ...(ok ? {} : { note: "Some parts failed; the entry stays in the journal." }) };
    },
  }),
];
