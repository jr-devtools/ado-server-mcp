import { maxBatchText } from "../config.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BUY_URL, PolicyError } from "../guard.js";
import { templateSchema, type Template } from "../policy.js";
import type { JournalChange } from "../journal.js";
import { confirmTokenArg, defineTool, enc, type ToolContext } from "./common.js";

const V = "7.0";
const PATCH_JSON = "application/json-patch+json";
const PARENT_LINK = "System.LinkTypes.Hierarchy-Reverse";

type Source = Template & { source: "policy" | "file" };

function loadTemplates(ctx: ToolContext): { templates: Source[]; problems: string[] } {
  const out: Source[] = ctx.config.templates.map((t) => ({ ...t, source: "policy" as const }));
  const problems: string[] = [];
  const dir = join(ctx.config.dataDir, "templates");
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".json")).sort()) {
      try {
        const json = JSON.parse(readFileSync(join(dir, f), "utf8").replace(/^\uFEFF/, ""));
        for (const item of Array.isArray(json) ? json : [json]) {
          const parsed = templateSchema.safeParse(item);
          if (!parsed.success) problems.push(`${f}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
          else if (!out.some((t) => t.name.toLowerCase() === parsed.data.name.toLowerCase())) out.push({ ...parsed.data, source: "file" });
        }
      } catch (err) {
        problems.push(`${f}: ${(err as Error).message}`);
      }
    }
  }
  return { templates: out, problems };
}

function fill(value: unknown, vars: Record<string, string>, missing: Set<string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, k: string) => {
      if (k in vars) return vars[k];
      missing.add(k);
      return m;
    });
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, vars, missing));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars, missing)]));
  return value;
}

const patchOf = (title: unknown, fields: Record<string, unknown>) => [
  { op: "add", path: "/fields/System.Title", value: title },
  ...Object.entries(fields).filter(([r]) => r !== "System.Title").map(([ref, value]) => ({ op: "add", path: `/fields/${ref}`, value })),
];

async function requireProTemplates(ctx: ToolContext): Promise<void> {
  ctx.guard.ensureTrialStarted();
  if (!(await ctx.guard.pro())) {
    throw new PolicyError(`Work item templates are a Pro feature. Your 14-day trial has ended and no valid licence was found. See ${BUY_URL}`);
  }
}

export const templateTools = [
  defineTool({
    name: "wit_template",
    domain: "wit",
    description:
      "Pro. List the work item templates (policy templates and <data-dir>/templates/*.json). Use wit_template_apply to create a parent with child items from one. Placeholders: {{title}}, {{parentTitle}}, {{me}} and your own variables.",
    schema: {
      action: z.enum(["list"]).optional().describe("list (the only action; apply is the tool wit_template_apply)."),
    },
    async handler(_a, ctx) {
      await requireProTemplates(ctx);
      const { templates, problems } = loadTemplates(ctx);
      return {
        templates: templates.map((t) => ({ name: t.name, description: t.description, workItemType: t.workItemType, children: t.children?.length ?? 0, source: t.source })),
        ...(problems.length ? { problems } : {}),
        note: "Placeholders: {{title}}, {{parentTitle}}, {{me}} and your own variables. Create items with wit_template_apply.",
      };
    },
  }),

  defineTool({
    name: "wit_template_apply",
    domain: "wit",
    write: true,
    description:
      "Pro. Create a work item with child items from a template. Fills the placeholders {{title}}, {{parentTitle}}, {{me}} (and your own variables), shows a preview, then creates the parent and the children, each child linked to the parent. Counts as 1 + children writes; undoable with ado_undo.",
    schema: {
      project: z.string().describe("Project name or ID."),
      template: z.string().describe("Template name (see wit_template)."),
      title: z.string().describe("Title for the parent item ({{title}})."),
      variables: z.record(z.string(), z.string()).optional().describe("Extra placeholder values, e.g. {\"sprint\": \"12\"} for {{sprint}}."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      await requireProTemplates(ctx);
      const { templates } = loadTemplates(ctx);
      const project = a.project;
      ctx.guard.assertProject(project);
      const name = a.template;
      const title = a.title;
      const t = templates.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!t) throw new PolicyError(`Template "${name}" not found. Available: ${templates.map((x) => x.name).join(", ") || "none"}.`);

      const me = (await ctx.guard.connectionInfo().catch(() => ({ user: "" }))).user;
      const vars: Record<string, string> = { ...(a.variables ?? {}), title, parentTitle: a.variables?.parentTitle ?? title, me };
      const missing = new Set<string>();
      const parentFields = fill(t.fields, vars, missing) as Record<string, unknown>;
      const parentTitle = String(parentFields["System.Title"] ?? title);
      // Children see the parent's real title.
      const childVars = { ...vars, parentTitle };
      const children = (t.children ?? []).map((c) => ({
        workItemType: c.workItemType,
        title: String(fill(c.title, childVars, missing)),
        fields: fill(c.fields ?? {}, childVars, missing) as Record<string, unknown>,
      }));
      if (missing.size) throw new PolicyError(`Missing values for placeholders: ${[...missing].map((m) => `{{${m}}}`).join(", ")}. Pass them in "variables".`);
      const count = 1 + children.length;
      if (count > ctx.config.maxBatch) throw new PolicyError(`The template creates ${count} items; the maximum per batch is ${maxBatchText(ctx.config)}.`);
      const refs = [...new Set([...Object.keys(parentFields), ...children.flatMap((c) => Object.keys(c.fields)), "System.Title"])];

      // Validate every item with the server first (types, fields, states), without the parent link: it does not exist yet.
      const validate = (type: string, body: unknown[]) => () =>
        ctx.client.request({ method: "POST", path: `${enc(project)}/_apis/wit/workitems/$${enc(type)}`, apiVersion: V, contentType: PATCH_JSON, query: { validateOnly: true }, body });
      await ctx.precheck(`Cannot create the ${t.workItemType} "${parentTitle}"`, validate(t.workItemType, patchOf(parentTitle, parentFields)), { project, count, fields: refs });
      for (const c of children) {
        await ctx.precheck(`Cannot create the ${c.workItemType} "${c.title}"`, validate(c.workItemType, patchOf(c.title, c.fields)), { project, count, fields: refs });
      }

      await ctx.confirmWrite(
        a as Record<string, unknown>,
        {
          template: t.name,
          project,
          parent: { workItemType: t.workItemType, title: parentTitle, fields: parentFields },
          children: children.map((c) => ({ workItemType: c.workItemType, title: c.title, fields: c.fields, link: "child of the parent" })),
        },
        `This creates ${count} work item${count === 1 ? "" : "s"} (counts as ${count} writes). Nothing has been changed yet.`,
        { count, fields: refs, project, always: true },
      );

      const create = async (type: string, body: unknown[]) =>
        ctx.client.request<any>({ method: "POST", path: `${enc(project)}/_apis/wit/workitems/$${enc(type)}`, apiVersion: V, contentType: PATCH_JSON, body });
      const journal: JournalChange[] = [];
      try {
        return await ctx.write({ project, count, fields: refs, audit: { action: "apply_template" } }, async () => {
          const parent = await create(t.workItemType, patchOf(parentTitle, parentFields));
          journal.push({ kind: "create", workItemId: parent.id, rev: parent.rev ?? 1, workItemType: t.workItemType });
          const parentUrl = new URL(`_apis/wit/workItems/${parent.id}`, ctx.client.baseUrl).toString();
          const created: any[] = [];
          for (const c of children) {
            const wi = await create(c.workItemType, [...patchOf(c.title, c.fields), { op: "add", path: "/relations/-", value: { rel: PARENT_LINK, url: parentUrl } }]);
            journal.push({ kind: "create", workItemId: wi.id, rev: wi.rev ?? 1, workItemType: c.workItemType });
            created.push({ id: wi.id, type: c.workItemType, title: c.title });
          }
          // Linking the children bumps the parent's revision: journal the latest one so undo can test /rev against it.
          if (children.length) {
            const latest = await ctx.client.request<any>({ path: `_apis/wit/workitems/${parent.id}`, apiVersion: V, query: { fields: "System.Id" } }).catch(() => undefined);
            const pj = journal[0];
            if (typeof latest?.rev === "number" && pj?.kind === "create") pj.rev = latest.rev;
          }
          return { id: parent.id, parent: { id: parent.id, type: t.workItemType, title: parentTitle }, children: created, note: "Use ado_undo to revert all of it." };
        });
      } finally {
        // Also journal a partial run, so what was created can be removed again.
        ctx.record(project, journal);
      }
    },
  }),
];
