import { z } from "zod";
import { defineTool, enc, values } from "./common.js";

export const coreTools = [
  defineTool({
    name: "core_list_projects",
    domain: "core",
    description: "Retrieve a list of projects in the Azure DevOps Server collection.",
    schema: {
      stateFilter: z.enum(["all", "wellFormed", "createPending", "deleted"]).optional().describe("Filter projects by state. Default wellFormed."),
      top: z.coerce.number().optional().describe("Maximum number of projects to return."),
      skip: z.coerce.number().optional().describe("Number of projects to skip."),
      projectNameFilter: z.string().optional().describe("Only projects whose name contains this text (case-insensitive)."),
    },
    async handler(a, ctx) {
      const resp = await ctx.client.request({
        path: "_apis/projects",
        apiVersion: "7.0",
        query: { stateFilter: a.stateFilter ?? "wellFormed", $top: a.top, $skip: a.skip },
      });
      const filter = a.projectNameFilter?.toLowerCase();
      return values(resp)
        .filter((p: any) => ctx.guard.projectAllowed(p.name))
        .filter((p: any) => !filter || String(p.name).toLowerCase().includes(filter))
        .map((p: any) => ({ id: p.id, name: p.name, description: p.description, state: p.state, lastUpdateTime: p.lastUpdateTime }));
    },
  }),

  defineTool({
    name: "core_list_project_teams",
    domain: "core",
    description: "Retrieve a list of teams for a project.",
    schema: {
      project: z.string().describe("Project name or ID."),
      mine: z.boolean().optional().describe("If true, only teams the authenticated user is a member of."),
      top: z.coerce.number().optional().describe("Maximum number of teams to return."),
      skip: z.coerce.number().optional().describe("Number of teams to skip."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const resp = await ctx.client.request({
        path: `_apis/projects/${enc(a.project)}/teams`,
        apiVersion: "7.0",
        query: { $mine: a.mine, $top: a.top, $skip: a.skip },
      });
      return values(resp).map((t: any) => ({ id: t.id, name: t.name, description: t.description }));
    },
  }),

  defineTool({
    name: "core_get_identity_ids",
    domain: "core",
    description: "Retrieve Azure DevOps Server identity IDs for a search filter (display name, account name or e-mail).",
    schema: {
      searchFilter: z.string().describe("Text to search for, e.g. a display name, DOMAIN\\account or e-mail."),
    },
    async handler(a, ctx) {
      const resp = await ctx.client.request({
        path: "_apis/identities",
        apiVersion: "7.0",
        query: { searchFilter: "General", filterValue: a.searchFilter, queryMembership: "None" },
      });
      return values(resp).map((i: any) => ({
        id: i.id,
        displayName: i.providerDisplayName ?? i.customDisplayName,
        account: i.properties?.Account?.$value,
        mail: i.properties?.Mail?.$value,
        isActive: i.isActive,
      }));
    },
  }),
];
