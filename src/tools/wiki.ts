import { z } from "zod";
import { AdoError } from "../client.js";
import { PolicyError } from "../guard.js";
import { chunkLines, confirmTokenArg, defineTool, enc, requireArg, scope, values, type ToolContext } from "./common.js";

const V = "7.0";

const normPath = (p: string) => (p.startsWith("/") ? p : `/${p}`);

/** GET a wiki page with its ETag (needed as If-Match when updating). Undefined when the page does not exist. */
async function getPageWithEtag(ctx: ToolContext, project: string | undefined, wiki: string, path: string, branch: string) {
  try {
    const { data, headers } = await ctx.client.requestWithHeaders<any>({
      path: `${scope(project)}_apis/wiki/wikis/${enc(wiki)}/pages`,
      query: { path, "versionDescriptor.versionType": "branch", "versionDescriptor.version": branch },
      apiVersion: V,
    });
    return { etag: headers.etag ? String(headers.etag) : data?.eTag, body: data };
  } catch (err) {
    if (err instanceof AdoError && err.status === 404) return undefined;
    throw err;
  }
}

export const wikiTools = [
  defineTool({
    name: "wiki",
    domain: "wiki",
    description: "Retrieve wiki data for a collection or project. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["list_wikis", "get_wiki", "list_pages", "get_page", "get_page_content"])
        .describe("The action to perform. Options: list_wikis (list all wikis in a collection or project), get_wiki (get details of a specific wiki), list_pages (list pages in a wiki), get_page (get wiki page metadata without content), get_page_content (retrieve wiki page content)."),
      wikiIdentifier: z.string().optional().describe("The unique identifier or name of the wiki. Required for get_wiki, list_pages, get_page, and get_page_content."),
      project: z.string().optional().describe("The project name or ID. Required for list_pages, get_page and get_page_content. Optional for list_wikis and get_wiki."),
      path: z.string().optional().describe("The path of the wiki page (e.g., '/Home' or '/Documentation/Setup'). Required for get_page. Optional for get_page_content (defaults to '/')."),
      top: z.coerce.number().default(20).describe("Maximum number of pages to return for list_pages (up to 100; defaults to 20)."),
      startLine: z.coerce.number().min(1).optional().describe("First line (1-based) to return, to read a long page in chunks. Used for get_page_content."),
      lineCount: z.coerce.number().min(1).optional().describe("Number of lines to return from startLine (default 300). Used for get_page_content."),
      continuationToken: z.string().optional().describe("Token for pagination to retrieve the next set of pages. Used for list_pages."),
      pageViewsForDays: z.coerce.number().optional().describe("Number of days to retrieve page views for. Used for list_pages. If not specified, page views are not included."),
      recursionLevel: z
        .enum(["None", "OneLevel", "OneLevelPlusNestedEmptyFolders", "Full"])
        .optional()
        .describe("Recursion level for subpages. Used for get_page. 'None' returns only the specified page. 'OneLevel' includes direct children. 'Full' includes all descendants."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const pickWiki = (w: any) => ({ id: w.id, name: w.name, type: w.type, projectId: w.projectId, repositoryId: w.repositoryId, mappedPath: w.mappedPath, versions: w.versions?.map((v: any) => v.version) });
      switch (a.action) {
        case "list_wikis": {
          const resp = await ctx.client.request({ path: `${scope(a.project)}_apis/wiki/wikis`, apiVersion: V });
          return values(resp).map(pickWiki);
        }
        case "get_wiki": {
          const id = requireArg(a.wikiIdentifier, "wikiIdentifier", a.action);
          return pickWiki(await ctx.client.request({ path: `${scope(a.project)}_apis/wiki/wikis/${enc(id)}`, apiVersion: V }));
        }
        case "list_pages": {
          const id = requireArg(a.wikiIdentifier, "wikiIdentifier", a.action);
          const project = requireArg(a.project, "project", a.action);
          const { data: resp, headers } = await ctx.client.requestWithHeaders<any>({
            method: "POST",
            path: `${enc(project)}/_apis/wiki/wikis/${enc(id)}/pagesbatch`,
            apiVersion: V,
            body: { top: Math.min(a.top, 100), continuationToken: a.continuationToken, pageViewsForDays: a.pageViewsForDays },
          });
          const token = headers["x-ms-continuationtoken"];
          return { items: values(resp).map((p: any) => ({ id: p.id, path: p.path, viewStats: p.viewStats })), continuationToken: token ? String(token) : null };
        }
        case "get_page": {
          const id = requireArg(a.wikiIdentifier, "wikiIdentifier", a.action);
          const project = requireArg(a.project, "project", a.action);
          const path = normPath(requireArg(a.path, "path", a.action));
          return ctx.client.request({
            path: `${enc(project)}/_apis/wiki/wikis/${enc(id)}/pages`,
            apiVersion: V,
            query: { path, recursionLevel: a.recursionLevel },
          });
        }
        case "get_page_content": {
          const id = requireArg(a.wikiIdentifier, "wikiIdentifier", a.action);
          const project = requireArg(a.project, "project", a.action);
          const content = await ctx.client.request<string>({
            path: `${enc(project)}/_apis/wiki/wikis/${enc(id)}/pages`,
            apiVersion: V,
            text: true,
            query: { path: normPath(a.path ?? "/"), includeContent: true },
          });
          if (a.startLine === undefined && a.lineCount === undefined) return content;
          return chunkLines(content, a.startLine ?? 1, a.lineCount ?? 300, 1);
        }
      }
    },
  }),

  defineTool({
    name: "wiki_upsert_page",
    domain: "wiki",
    write: true,
    description: "Create or update a wiki page with content.",
    schema: {
      wikiIdentifier: z.string().describe("The unique identifier or name of the wiki."),
      path: z.string().describe("The path of the wiki page (e.g., '/Home' or '/Documentation/Setup')."),
      content: z.string().describe("The content of the wiki page in markdown format."),
      project: z.string().describe("The project name or ID where the wiki is located."),
      etag: z.string().optional().describe("ETag for editing existing pages (optional, will be fetched if not provided)."),
      branch: z.string().default("wikiMaster").describe("The branch name for the wiki repository. Defaults to 'wikiMaster' which is the default branch for wikis."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const path = normPath(a.path);
      const query = { path, "versionDescriptor.versionType": "branch", "versionDescriptor.version": a.branch };
      const url = `${enc(a.project)}/_apis/wiki/wikis/${enc(a.wikiIdentifier)}/pages`;
      const wiki = await ctx.precheck(`Wiki "${a.wikiIdentifier}" not found`, () => ctx.client.request<any>({ path: `${enc(a.project)}/_apis/wiki/wikis/${enc(a.wikiIdentifier)}`, apiVersion: V }), {
        project: a.project,
      });
      const versions: string[] = (wiki?.versions ?? []).map((v: any) => String(v?.version ?? "")).filter(Boolean);
      if (versions.length && !versions.some((v) => v.toLowerCase() === a.branch.toLowerCase())) {
        throw new PolicyError(`Wiki "${a.wikiIdentifier}" has no branch "${a.branch}". Published branches: ${versions.join(", ")}. Nothing has been changed.`);
      }
      const current = a.etag ? undefined : await getPageWithEtag(ctx, a.project, a.wikiIdentifier, path, a.branch);
      await ctx.confirmWrite(
        a as Record<string, unknown>,
        { wiki: a.wikiIdentifier, path, branch: a.branch, pageExists: a.etag ? true : !!current, contentLength: a.content.length, contentStart: a.content.slice(0, 300) },
        "This creates or overwrites a wiki page. It cannot be undone here (use the wiki's own page history). Nothing has been changed yet.",
        { project: a.project },
      );
      return ctx.write({ project: a.project }, async () => {
        // ETag is read from the response header via the client's internal send(); updating needs If-Match, creating must not send it.
        let etag = a.etag;
        let existed = !!etag;
        if (!etag) {
          const existing = await getPageWithEtag(ctx, a.project, a.wikiIdentifier, path, a.branch);
          if (existing) {
            existed = true;
            etag = existing.etag;
          }
        }
        const page = await ctx.client.request<any>({
          method: "PUT",
          path: url,
          apiVersion: V,
          query,
          body: { content: a.content },
          headers: etag ? { "If-Match": etag } : undefined,
        });
        return { path: page?.path ?? path, id: page?.id, action: existed ? "updated" : "created" };
      });
    },
  }),
];
