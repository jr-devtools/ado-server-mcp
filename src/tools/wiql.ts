import { z } from "zod";
import { AdoError } from "../client.js";
import { PolicyError } from "../guard.js";
import { confirmTokenArg, defineTool, enc, requireArg, scope, teamOrDefault, values, type ToolContext } from "./common.js";

const V = "7.0";
const CAP = 40;

export function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** Closest known field names (display name or reference name) to what the user typed. */
export function suggestFields(unknown: string, fields: Array<{ name: string; referenceName: string }>, max = 3): string[] {
  const q = unknown.replace(/^\[|\]$/g, "").toLowerCase();
  const scored: Array<{ label: string; d: number }> = [];
  for (const f of fields) {
    const cands = [f.referenceName.toLowerCase(), f.name.toLowerCase(), f.referenceName.toLowerCase().split(".").pop()!];
    const d = Math.min(...cands.map((c) => levenshtein(q, c)));
    scored.push({ label: f.referenceName === f.name ? f.name : `${f.name} (${f.referenceName})`, d });
  }
  const limit = Math.max(2, Math.floor(q.length / 3));
  return scored
    .filter((s) => s.d <= limit)
    .sort((x, y) => x.d - y.d)
    .slice(0, max)
    .map((s) => s.label);
}

/** The name the server complains about: «X», 'X' or "X" after "caused by" / "field". */
function offendingName(message: string): string | undefined {
  return (
    message.match(/«([^»]+)»/)?.[1] ??
    message.match(/(?:field|caused by)\s+['"[]([^'"\]]+)['"\]]/i)?.[1] ??
    message.match(/['"]([A-Za-z][\w.]*)['"]/)?.[1]
  );
}

async function allFields(ctx: ToolContext, project?: string): Promise<Array<{ name: string; referenceName: string; type?: string }>> {
  const resp = await ctx.client.request<any>({ path: `${scope(project)}_apis/wit/fields`, apiVersion: V });
  return values(resp).map((f: any) => ({ name: f.name, referenceName: f.referenceName, type: f.type }));
}

const cap = <T>(list: T[]) => (list.length > CAP ? { items: list.slice(0, CAP), more: list.length - CAP } : { items: list });

export const wiqlTools = [
  defineTool({
    name: "wit_wiql_save",
    domain: "wit",
    write: true,
    description: "Save a WIQL query in Shared Queries or My Queries. Returns a preview and a confirmToken first. Not in the undo journal.",
    schema: {
      project: z.string().describe("Project name or ID."),
      name: z.string().describe("Query name."),
      wiql: z.string().describe("The WIQL text."),
      folder: z.enum(["Shared Queries", "My Queries"]).optional().describe("Target folder. Default My Queries."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const { project, name, wiql } = a;
      const folder = a.folder ?? "My Queries";
      const folderPath = folder.split("/").map(enc).join("/");
      // A saved query has no team context: a bare team macro is refused by the server on save.
      const bare = /@(CurrentIteration|TeamAreas)\b(?!\s*\()/i.exec(wiql);
      if (bare) {
        const team = await teamOrDefault(ctx, project, undefined).catch(() => "<team>");
        throw new PolicyError(
          `A saved query needs a team for ${bare[0]}. Write it as ${bare[0]}('[${project}]\\${team}') (or another team) and try again. Nothing has been changed.`,
        );
      }
      const team = await teamOrDefault(ctx, project, undefined).catch(() => undefined);
      await ctx.precheck("The WIQL is not valid", () => ctx.client.request({ method: "POST", path: `${scope(project, team)}_apis/wit/wiql`, apiVersion: V, query: { $top: 1 }, body: { query: wiql } }), { project });
      const exists = await ctx.client
        .request({ path: `${enc(project)}/_apis/wit/queries/${folderPath}/${enc(name)}`, apiVersion: V })
        .then(() => true)
        .catch((err) => (err instanceof AdoError && err.status === 404 ? false : Promise.reject(err)));
      if (exists) throw new PolicyError(`A query "${name}" already exists in ${folder}. Choose another name. Nothing has been changed.`);
      await ctx.confirmWrite(a as Record<string, unknown>, { action: "save", project, folder, name, wiql }, "This saves a new query. It is not in the undo journal. Nothing has been changed yet.", { project });
      const q = await ctx.write({ project, audit: { action: "save_query" } }, () =>
        ctx.client.request<any>({
          method: "POST",
          path: `${enc(project)}/_apis/wit/queries/${folderPath}`,
          apiVersion: V,
          body: { name, wiql },
        }),
      );
      return { id: q?.id, name: q?.name ?? name, path: q?.path ?? `${folder}/${name}`, url: q?._links?.html?.href };
    },
  }),

  defineTool({
    name: "wit_wiql_helper",
    domain: "wit",
    description:
      "Help writing WIQL queries. fields: search fields by name or reference name (optionally for one work item type, with allowed values). types: list work item types of a project. validate: run a query with $top=1 and explain errors in plain language, suggesting the right field name. Saving a query is the separate tool wit_wiql_save.",
    schema: {
      action: z.enum(["fields", "types", "validate"]).describe("fields, types or validate."),
      project: z.string().optional().describe("Project name or ID. Required for types and fields with workItemType."),
      search: z.string().optional().describe("fields: text to look for in the field name or reference name."),
      workItemType: z.string().optional().describe("fields: only fields of this type (needs project), e.g. Bug."),
      includeAllowedValues: z.boolean().optional().describe("fields: include allowed values (needs workItemType and project)."),
      wiql: z.string().optional().describe("validate: the WIQL text."),
    },
    async handler(a, ctx) {
      if (a.project) ctx.guard.assertProject(a.project);
      switch (a.action) {
        case "fields": {
          let list: Array<{ name: string; referenceName: string; type?: string; allowedValues?: unknown[] }>;
          if (a.workItemType) {
            const project = requireArg(a.project, "project", "fields with workItemType");
            const resp = await ctx.client.request<any>({
              path: `${enc(project)}/_apis/wit/workitemtypes/${enc(a.workItemType)}/fields`,
              apiVersion: V,
              query: { $expand: a.includeAllowedValues ? "allowedValues" : undefined },
            });
            list = values(resp).map((f: any) => ({
              name: f.name,
              referenceName: f.referenceName,
              type: f.type,
              ...(a.includeAllowedValues && f.allowedValues?.length ? { allowedValues: f.allowedValues } : {}),
            }));
          } else {
            list = await allFields(ctx, a.project);
          }
          const q = a.search?.toLowerCase();
          const hits = q ? list.filter((f) => f.name.toLowerCase().includes(q) || f.referenceName.toLowerCase().includes(q)) : list;
          return { total: hits.length, ...cap(hits) };
        }
        case "types": {
          const project = requireArg(a.project, "project", a.action);
          const resp = await ctx.client.request<any>({ path: `${enc(project)}/_apis/wit/workitemtypes`, apiVersion: V });
          return values(resp).map((t: any) => ({ name: t.name, description: t.description, states: (t.states ?? []).map((s: any) => s.name) }));
        }
        case "validate": {
          const wiql = requireArg(a.wiql, "wiql", a.action);
          try {
            const resp = await ctx.client.request<any>({
              method: "POST",
              path: `${scope(a.project)}_apis/wit/wiql`,
              apiVersion: V,
              query: { $top: 1 },
              body: { query: wiql },
            });
            return { valid: true, queryType: resp?.queryType, columns: (resp?.columns ?? []).map((c: any) => c.referenceName) };
          } catch (err) {
            if (!(err instanceof AdoError) || err.status === 401 || err.status === 403) throw err;
            const message = err.message.replace(/^HTTP \d+ for [^:]*: /, "");
            const out: Record<string, unknown> = { valid: false, serverMessage: message };
            if (/TF51005|does not exist|unknown field|not a valid field/i.test(message)) {
              const bad = offendingName(message);
              if (bad) {
                const s = suggestFields(bad, await allFields(ctx, a.project).catch(() => []));
                out.unknownField = bad;
                out.explanation = s.length ? `The field "${bad}" does not exist. Did you mean: ${s.join(", ")}?` : `The field "${bad}" does not exist, and no similar field was found. Use action "fields" with search to look it up.`;
                if (s.length) out.suggestions = s;
              }
            } else if (/TF51006|TF51004|value|not supported/i.test(message) && !/syntax/i.test(message)) {
              out.explanation = "A value in the query is not valid for its field (for example a state or iteration that does not exist). Use action \"fields\" with includeAllowedValues to see the allowed values.";
            }
            return out;
          }
        }
      }
      throw new PolicyError(`Unknown action "${a.action}".`);
    },
  }),
];
