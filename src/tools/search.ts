import { z } from "zod";
import { AdoError } from "../client.js";
import { defineTool, enc, serverMessage, type ToolContext } from "./common.js";

const V = "7.0"; // Search extension REST version on Server 2022 (7.0 is documented for codesearchresults and wikisearchresults).

const projectFilter = z
  .union([z.string().transform((v) => [v]), z.array(z.string())])
  .optional()
  .describe("Filter by projects");

async function search(ctx: ToolContext, kind: string, projects: string[] | undefined, body: Record<string, unknown>): Promise<unknown> {
  if (projects?.length) projects.forEach((p) => ctx.guard.assertProject(p));
  else ctx.guard.assertProject(undefined);
  const path = `${projects?.length === 1 ? enc(projects[0]) + "/" : ""}_apis/search/${kind}`;
  try {
    return await ctx.client.request<any>({ method: "POST", path, apiVersion: V, body });
  } catch (err) {
    if (err instanceof AdoError && err.status === 404) {
      return { error: "The Search extension is not installed on this Azure DevOps Server (or search is not enabled for this collection). Ask an administrator to install it from the Marketplace." };
    }
    if (err instanceof AdoError && err.status >= 500 && /search|elastic/i.test(serverMessage(err))) {
      return { error: "Search is installed but not configured or not reachable on this Azure DevOps Server. Ask an administrator to check the Search configuration (Azure DevOps Server Administration Console > Search)." };
    }
    throw err;
  }
}

const clean = (f: Record<string, string[] | undefined>) => Object.fromEntries(Object.entries(f).filter(([, v]) => v?.length));

export const searchTools = [
  defineTool({
    name: "search_code",
    domain: "search",
    description: "Search repositories in the collection for a given search text (requires the Search extension).",
    schema: {
      searchText: z.string().describe("Keywords to search for in code repositories"),
      project: projectFilter,
      repository: z.array(z.string()).optional().describe("Filter by repositories"),
      path: z.array(z.string()).optional().describe("Filter by paths"),
      branch: z.array(z.string()).optional().describe("Filter by branches"),
      includeFacets: z.boolean().default(false).describe("Include facets in the search results"),
      skip: z.coerce.number().default(0).describe("Number of results to skip"),
      top: z.coerce.number().default(5).describe("Maximum number of results to return"),
    },
    async handler(a, ctx) {
      const r: any = await search(ctx, "codesearchresults", a.project, {
        searchText: a.searchText,
        $skip: a.skip,
        $top: a.top,
        includeFacets: a.includeFacets,
        filters: clean({ Project: a.project, Repository: a.repository, Path: a.path, Branch: a.branch }),
      });
      if (r?.error) return r.error;
      return {
        count: r?.count,
        results: (r?.results ?? []).filter((x: any) => ctx.guard.projectAllowed(x.project?.name)).map((x: any) => ({
          fileName: x.fileName,
          path: x.path,
          project: x.project?.name,
          repository: x.repository?.name,
          branch: x.versions?.[0]?.branchName,
          matches: x.matches,
        })),
        facets: a.includeFacets ? r?.facets : undefined,
      };
    },
  }),

  defineTool({
    name: "search_wiki",
    domain: "search",
    description: "Search wikis in the collection for a given search text (requires the Search extension). Results include the repository path and a wiki-relative pagePath that can be used with the wiki tool.",
    schema: {
      searchText: z.string().describe("Keywords to search for wiki pages"),
      project: z.array(z.string()).optional().describe("Filter by projects"),
      wiki: z.array(z.string()).optional().describe("Filter by wiki names"),
      includeFacets: z.boolean().default(false).describe("Include facets in the search results"),
      skip: z.coerce.number().default(0).describe("Number of results to skip"),
      top: z.coerce.number().default(10).describe("Maximum number of results to return"),
    },
    async handler(a, ctx) {
      const r: any = await search(ctx, "wikisearchresults", a.project, {
        searchText: a.searchText,
        $skip: a.skip,
        $top: a.top,
        includeFacets: a.includeFacets,
        filters: clean({ Project: a.project, Wiki: a.wiki }),
      });
      if (r?.error) return r.error;
      return {
        count: r?.count,
        results: (r?.results ?? []).filter((x: any) => ctx.guard.projectAllowed(x.project?.name)).map((x: any) => ({
          fileName: x.fileName,
          path: x.path,
          project: x.project?.name,
          wiki: x.wiki?.name,
          hits: x.hits,
        })),
        facets: a.includeFacets ? r?.facets : undefined,
      };
    },
  }),

  defineTool({
    name: "search_workitem",
    domain: "search",
    description: "Get work item search results for a given search text (requires the Search extension).",
    schema: {
      searchText: z.string().describe("Search text to find in work items"),
      project: z.array(z.string()).optional().describe("Filter by projects"),
      areaPath: z.array(z.string()).optional().describe("Filter by area paths"),
      workItemType: z.array(z.string()).optional().describe("Filter by work item types"),
      state: z.array(z.string()).optional().describe("Filter by work item states"),
      assignedTo: z.array(z.string()).optional().describe("Filter by assigned to users"),
      includeFacets: z.boolean().default(false).describe("Include facets in the search results"),
      skip: z.coerce.number().default(0).describe("Number of results to skip for pagination"),
      top: z.coerce.number().default(10).describe("Number of results to return"),
    },
    async handler(a, ctx) {
      const r: any = await search(ctx, "workitemsearchresults", a.project, {
        searchText: a.searchText,
        $skip: a.skip,
        $top: a.top,
        includeFacets: a.includeFacets,
        filters: clean({
          "System.TeamProject": a.project,
          "System.AreaPath": a.areaPath,
          "System.WorkItemType": a.workItemType,
          "System.State": a.state,
          "System.AssignedTo": a.assignedTo,
        }),
      });
      if (r?.error) return r.error;
      return {
        count: r?.count,
        results: (r?.results ?? []).filter((x: any) => ctx.guard.projectAllowed(x.project?.name)).map((x: any) => ({
          project: x.project?.name,
          fields: x.fields,
          hits: x.hits,
        })),
        facets: a.includeFacets ? r?.facets : undefined,
      };
    },
  }),
];
