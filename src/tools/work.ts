import { z } from "zod";
import { AdoError } from "../client.js";
import { PolicyError } from "../guard.js";
import { confirmTokenArg, defineTool, enc, requireArg, scope, values, teamOrDefault } from "./common.js";

const V = "7.0";

function pruneNodes(node: any, excluded: Set<number>): any {
  if (!node || excluded.has(node.id)) return undefined;
  return {
    id: node.id,
    identifier: node.identifier,
    name: node.name,
    path: node.path,
    startDate: node.attributes?.startDate,
    finishDate: node.attributes?.finishDate,
    children: (node.children ?? []).map((c: any) => pruneNodes(c, excluded)).filter(Boolean),
  };
}

function summariseCapacity(c: any) {
  const members = Array.isArray(c) ? c : (c?.teamMembers ?? []);
  return {
    totalCapacityPerDay: c?.totalCapacityPerDay,
    totalDaysOff: c?.totalDaysOff,
    teamDaysOff: c?.teamDaysOff,
    teamMembers: members.map((m: any) => ({
      id: m.teamMember?.id,
      name: m.teamMember?.displayName,
      activities: m.activities,
      daysOff: m.daysOff,
    })),
  };
}

export const workTools = [
  defineTool({
    name: "work",
    domain: "work",
    description: "Retrieve work-related data for a project or team. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["list_iterations", "list_team_iterations", "get_team_settings", "get_team_capacity", "get_iteration_capacities"])
        .describe("The action to perform. Options: list_iterations (list all iterations in a project), list_team_iterations (list iterations assigned to a team), get_team_settings (get team settings including default iteration and area path), get_team_capacity (get team capacity for an iteration), get_iteration_capacities (get capacity for all teams in an iteration)."),
      project: z.string().describe("The name or ID of the project."),
      team: z.string().optional().describe("The name or ID of the team. Default: the project's default team."),
      iterationId: z.string().optional().describe("The Iteration ID. Required for get_team_capacity and get_iteration_capacities."),
      timeframe: z.enum(["current"]).optional().describe("The timeframe for list_team_iterations. Only 'current' is supported."),
      depth: z.coerce.number().default(2).describe("Depth of children to fetch. Used for list_iterations. Defaults to 2."),
      excludedIds: z.array(z.coerce.number().min(1)).optional().describe("An optional array of iteration IDs, and their children, to exclude from results. Used for list_iterations."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const project = a.project;
      switch (a.action) {
        case "list_iterations": {
          const root = await ctx.client.request({
            path: `${enc(project)}/_apis/wit/classificationnodes/iterations`,
            apiVersion: V,
            query: { $depth: a.depth },
          });
          return pruneNodes(root, new Set(a.excludedIds ?? []));
        }
        case "list_team_iterations": {
          const team = await teamOrDefault(ctx, project, a.team);
          const resp = await ctx.client.request({
            path: `${scope(project, team)}_apis/work/teamsettings/iterations`,
            apiVersion: V,
            query: { $timeframe: a.timeframe },
          });
          return values(resp).map((i: any) => ({
            id: i.id,
            name: i.name,
            path: i.path,
            startDate: i.attributes?.startDate,
            finishDate: i.attributes?.finishDate,
            timeFrame: i.attributes?.timeFrame,
          }));
        }
        case "get_team_settings": {
          const team = await teamOrDefault(ctx, project, a.team);
          return ctx.client.request({ path: `${scope(project, team)}_apis/work/teamsettings`, apiVersion: V });
        }
        case "get_team_capacity": {
          const team = await teamOrDefault(ctx, project, a.team);
          const it = requireArg(a.iterationId, "iterationId", a.action);
          // capacities response shape is { teamMembers, ... } on 7.0 but an array on older servers; both handled.
          const resp = await ctx.client.request({
            path: `${scope(project, team)}_apis/work/teamsettings/iterations/${enc(it)}/capacities`,
            apiVersion: V,
          });
          return summariseCapacity(resp);
        }
        case "get_iteration_capacities": {
          const it = requireArg(a.iterationId, "iterationId", a.action);
          // the org-level iteration capacities endpoint may not exist on Server 2022; loop over the teams instead.
          const teams = values(await ctx.client.request({ path: `_apis/projects/${enc(project)}/teams`, apiVersion: V, query: { $top: 500 } }));
          const out: any[] = [];
          for (const t of teams) {
            try {
              const resp = await ctx.client.request({
                path: `${scope(project, t.id)}_apis/work/teamsettings/iterations/${enc(it)}/capacities`,
                apiVersion: V,
              });
              out.push({ team: t.name, ...summariseCapacity(resp) });
            } catch {
              // the iteration is not assigned to this team
            }
          }
          return out;
        }
      }
    },
  }),

  defineTool({
    name: "work_iteration_write",
    domain: "work",
    write: true,
    description: "Create or assign iterations in a project. Use the action parameter to specify the operation.",
    schema: {
      action: z.enum(["create", "assign"]).describe("The action to perform. 'create' creates new iterations in the project; 'assign' assigns existing iterations to a team."),
      project: z.string().describe("The name or ID of the project."),
      team: z.string().optional().describe("The name or ID of the team for assign. Default: the project's default team."),
      iterations: z
        .array(
          z.object({
            iterationName: z.string().optional().describe("The name of the iteration to create. Used for create."),
            startDate: z.string().optional().describe("The start date of the iteration in ISO format (e.g., '2023-01-01T00:00:00Z'). Used for create."),
            finishDate: z.string().optional().describe("The finish date of the iteration in ISO format (e.g., '2023-01-31T23:59:59Z'). Used for create."),
            identifier: z.string().optional().describe("The identifier of the iteration to assign. Used for assign."),
            path: z.string().optional().describe("The path of the iteration to assign, e.g., 'Project/Iteration'. Used for assign."),
          }),
        )
        .describe("An array of iterations to process. For create: provide iterationName and optional dates. For assign: provide identifier and path."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      if (!a.iterations.length) throw new PolicyError('"iterations" must not be empty.');
      if (a.action === "create") {
        const bodies = a.iterations.map((i) => ({
          name: requireArg(i.iterationName, "iterationName", a.action),
          attributes: i.startDate || i.finishDate ? { startDate: i.startDate, finishDate: i.finishDate } : undefined,
        }));
        for (const b of bodies) {
          const at = b.attributes;
          if (!at) continue;
          if (!at.startDate || !at.finishDate) throw new PolicyError(`Iteration "${b.name}": give both startDate and finishDate, or neither.`);
          const start = Date.parse(at.startDate);
          const finish = Date.parse(at.finishDate);
          if (Number.isNaN(start) || Number.isNaN(finish)) throw new PolicyError(`Iteration "${b.name}": dates must be ISO dates, e.g. 2027-01-04.`);
          if (finish < start) throw new PolicyError(`Iteration "${b.name}": finishDate is before startDate.`);
        }
        await ctx.precheck(`Project "${a.project}" not found`, () => ctx.client.request({ path: `_apis/projects/${enc(a.project)}`, apiVersion: V }), {
          project: a.project,
          count: bodies.length,
        });
        for (const b of bodies) {
          const exists = await ctx.client
            .request({ path: `${enc(a.project)}/_apis/wit/classificationnodes/iterations/${enc(b.name)}`, apiVersion: V })
            .then(() => true)
            .catch((err) => (err instanceof AdoError && err.status === 404 ? false : Promise.reject(err)));
          if (exists) throw new PolicyError(`Iteration "${b.name}" already exists in ${a.project}. Nothing has been changed.`);
        }
        await ctx.confirmWrite(
          a as Record<string, unknown>,
          { action: a.action, project: a.project, iterations: bodies },
          `This will change ${bodies.length} item${bodies.length === 1 ? "" : "s"}. It cannot be undone. Nothing has been changed yet.`,
          { count: bodies.length, project: a.project },
        );
        return ctx.write({ project: a.project, count: bodies.length }, async () => {
          const created: any[] = [];
          for (const body of bodies) {
            const n = await ctx.client.request<any>({
              method: "POST",
              path: `${enc(a.project)}/_apis/wit/classificationnodes/iterations`,
              apiVersion: V,
              body,
            });
            created.push({ id: n.id, identifier: n.identifier, name: n.name, path: n.path });
          }
          return created;
        });
      }
      ctx.guard.assertProject(a.project);
      const team = await teamOrDefault(ctx, a.project, a.team);
      const ids = a.iterations.map((i) => requireArg(i.identifier, "identifier", a.action));
      // Bind the resolved team, so a changed default team invalidates the token.
      await ctx.confirmWrite(
        { ...(a as Record<string, unknown>), team },
        { action: a.action, project: a.project, team, iterations: ids },
        `This will change ${ids.length} item${ids.length === 1 ? "" : "s"}. It cannot be undone. Nothing has been changed yet.`,
        { count: ids.length, project: a.project },
      );
      return ctx.write({ project: a.project, count: ids.length }, async () => {
        const out: any[] = [];
        for (const id of ids) {
          const r = await ctx.client.request<any>({
            method: "POST",
            path: `${scope(a.project, team)}_apis/work/teamsettings/iterations`,
            apiVersion: V,
            body: { id },
          });
          out.push({ id: r?.id, name: r?.name, path: r?.path });
        }
        return out;
      });
    },
  }),
];
