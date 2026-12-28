import { z } from "zod";
import { AdoError } from "../client.js";
import { BUY_URL, PolicyError } from "../guard.js";
import { defineTool, enc, serverMessage, teamOrDefault, values, type ToolContext } from "./common.js";

const V = "7.0";
const STATES_V = "7.0-preview.1";
const LIST_CAP = 25;
const DAY = 86_400_000;

const cap = <T>(list: T[], n = LIST_CAP): { items: T[]; more?: string } =>
  list.length > n ? { items: list.slice(0, n), more: `and ${list.length - n} more` } : { items: list };

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const nameOf = (v: any): string => (typeof v === "string" ? v.replace(/\s*<[^>]*>$/, "") : (v?.displayName ?? "")) || "Unassigned";

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function requirePro(ctx: ToolContext, action: string): Promise<void> {
  ctx.guard.ensureTrialStarted();
  if (!(await ctx.guard.pro())) {
    throw new PolicyError(`The report "${action}" is a Pro feature. Your 14-day trial has ended and no valid licence was found. Only sprint_status is free. See ${BUY_URL}`);
  }
}

async function wiqlIds(ctx: ToolContext, project: string, wiql: string, top: number): Promise<number[]> {
  const resp = await ctx.client.request<any>({ method: "POST", path: `${enc(project)}/_apis/wit/wiql`, apiVersion: V, query: { $top: top }, body: { query: wiql } });
  return (resp?.workItems ?? []).map((w: any) => w.id);
}

async function getItems(ctx: ToolContext, ids: number[], fields: string[]): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const resp = await ctx.client.request({ method: "POST", path: "_apis/wit/workitemsbatch", apiVersion: V, body: { ids: ids.slice(i, i + 200), fields, errorPolicy: "Omit" } });
    out.push(...values(resp).filter(Boolean));
  }
  return out.filter((w) => ctx.guard.projectAllowed(w?.fields?.["System.TeamProject"]));
}

const brief = (w: any) => ({ id: w.id, type: w.fields?.["System.WorkItemType"], title: w.fields?.["System.Title"], state: w.fields?.["System.State"], assignedTo: nameOf(w.fields?.["System.AssignedTo"]) });

function heuristicCategory(state: string): string {
  if (/^(active|in progress|committed|doing|approved|in review|resolved)$/i.test(state)) return /^resolved$/i.test(state) ? "Resolved" : "InProgress";
  if (/^(closed|done|completed|finished)$/i.test(state)) return "Completed";
  if (/^removed$/i.test(state)) return "Removed";
  return "Proposed";
}

/** State -> category (Proposed, InProgress, Resolved, Completed, Removed) per work item type, cached per call. */
class Categories {
  private cache = new Map<string, Map<string, string>>();
  constructor(
    private ctx: ToolContext,
    private project: string,
  ) {}
  async of(type: string, state: string): Promise<string> {
    let m = this.cache.get(type);
    if (!m) {
      m = new Map();
      try {
        const resp = await this.ctx.client.request<any>({ path: `${enc(this.project)}/_apis/wit/workitemtypes/${enc(type)}/states`, apiVersion: STATES_V });
        for (const s of values(resp)) m.set(String(s.name).toLowerCase(), s.category);
      } catch {
        /* fall back to names below */
      }
      this.cache.set(type, m);
    }
    return m.get(state.toLowerCase()) ?? heuristicCategory(state);
  }
}

/** Last working day before today (Mon -> Fri) at 00:00 local time. */
export function previousWorkingDay(now: Date): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  do d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6);
  return d;
}

const isoDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const reportTools = [
  defineTool({
    name: "report",
    domain: "work",
    description:
      "Compact team reports. sprint_status (free): items per state and per person in the current iteration, remaining work, items without estimate. Pro: blockers (Blocked tag/field, impediments, no update for a long time), cycle_time (median and p85 from revisions), pr_wait_time (open pull requests: age, who must still review, time to first review), release_notes (work items and pull requests between two builds or two commits/tags), standup (per person: changed since the previous working day, active, blocked).",
    schema: {
      action: z.enum(["sprint_status", "blockers", "cycle_time", "pr_wait_time", "release_notes", "standup"]).describe("The report."),
      project: z.string().describe("Project name or ID."),
      team: z.string().optional().describe("Team name (sprint_status, standup). Default: the project's default team."),
      days: z.coerce.number().optional().describe("cycle_time: look at items closed in the last N days (default 30). blockers: no update for N days counts as stale (default 14)."),
      workItemType: z.string().optional().describe("cycle_time: only this type, e.g. Bug."),
      person: z.string().optional().describe("standup: only this person (display name part)."),
      repositoryId: z.string().optional().describe("pr_wait_time (optional) and release_notes by commits/tags: repository name or ID."),
      fromBuildId: z.coerce.number().optional().describe("release_notes: older build."),
      toBuildId: z.coerce.number().optional().describe("release_notes: newer build."),
      from: z.string().optional().describe("release_notes: older commit SHA or tag name."),
      to: z.string().optional().describe("release_notes: newer commit SHA or tag name."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      if (a.action !== "sprint_status") await requirePro(ctx, a.action);
      switch (a.action) {
        case "sprint_status":
          return sprintStatus(ctx, a.project, a.team);
        case "blockers":
          return blockers(ctx, a.project, a.days ?? 14);
        case "cycle_time":
          return cycleTime(ctx, a.project, a.days ?? 30, a.workItemType);
        case "pr_wait_time":
          return prWaitTime(ctx, a.project, a.repositoryId);
        case "release_notes":
          return releaseNotes(ctx, a);
        case "standup":
          return standup(ctx, a.project, a.person);
      }
    },
  }),
];

// ---- sprint_status ---------------------------------------------------------------------------------

async function sprintStatus(ctx: ToolContext, project: string, teamArg?: string) {
  const team = await teamOrDefault(ctx, project, teamArg);
  const base = `${enc(project)}/${enc(team)}/_apis/work/teamsettings/iterations`;
  const cur = values(await ctx.client.request<any>({ path: base, apiVersion: V, query: { $timeframe: "current" } }))[0];
  if (!cur) return { team, note: "The team has no current iteration (check the team's iteration dates)." };
  const rel = await ctx.client.request<any>({ path: `${base}/${enc(cur.id)}/workitems`, apiVersion: V });
  const ids = [...new Set<number>((rel?.workItemRelations ?? []).map((r: any) => r.target?.id).filter(Boolean))];
  const items = await getItems(ctx, ids, [
    "System.Id", "System.TeamProject", "System.WorkItemType", "System.Title", "System.State", "System.AssignedTo",
    "Microsoft.VSTS.Scheduling.RemainingWork", "Microsoft.VSTS.Scheduling.StoryPoints", "Microsoft.VSTS.Scheduling.Effort", "Microsoft.VSTS.Scheduling.OriginalEstimate",
  ]);
  const byState: Record<string, number> = {};
  const byAssignee: Record<string, number> = {};
  let remaining = 0;
  const noEstimate: any[] = [];
  for (const w of items) {
    const f = w.fields ?? {};
    byState[f["System.State"] ?? "?"] = (byState[f["System.State"] ?? "?"] ?? 0) + 1;
    const who = nameOf(f["System.AssignedTo"]);
    byAssignee[who] = (byAssignee[who] ?? 0) + 1;
    remaining += Number(f["Microsoft.VSTS.Scheduling.RemainingWork"] ?? 0) || 0;
    const est = ["Microsoft.VSTS.Scheduling.StoryPoints", "Microsoft.VSTS.Scheduling.Effort", "Microsoft.VSTS.Scheduling.OriginalEstimate"];
    if (est.every((k) => f[k] === undefined || f[k] === null || f[k] === "")) noEstimate.push(brief(w));
  }
  return {
    iteration: { name: cur.name, path: cur.path, start: cur.attributes?.startDate, end: cur.attributes?.finishDate },
    team,
    totalItems: items.length,
    byState,
    byAssignee,
    remainingWork: remaining,
    withoutEstimate: { count: noEstimate.length, ...cap(noEstimate) },
  };
}

// ---- blockers --------------------------------------------------------------------------------------

async function blockers(ctx: ToolContext, project: string, staleDays: number) {
  const where = `[System.TeamProject] = '${project.replace(/'/g, "''")}'`;
  const queries: Array<[string, string]> = [
    ["blockedTag", `SELECT [System.Id] FROM WorkItems WHERE ${where} AND [System.Tags] CONTAINS 'Blocked' AND [System.State] NOT IN ('Closed','Done','Removed')`],
    ["blockedField", `SELECT [System.Id] FROM WorkItems WHERE ${where} AND [Microsoft.VSTS.CMMI.Blocked] = 'Yes' AND [System.State] NOT IN ('Closed','Done','Removed')`],
    ["impediments", `SELECT [System.Id] FROM WorkItems WHERE ${where} AND [System.WorkItemType] = 'Impediment' AND [System.State] NOT IN ('Closed','Done','Removed')`],
    ["stale", `SELECT [System.Id] FROM WorkItems WHERE ${where} AND [System.State] IN ('Active','In Progress','Committed','Doing') AND [System.ChangedDate] < @Today - ${Math.max(1, Math.floor(staleDays))} ORDER BY [System.ChangedDate] ASC`],
  ];
  const out: Record<string, unknown> = {};
  const notes: string[] = [];
  for (const [key, q] of queries) {
    try {
      const ids = await wiqlIds(ctx, project, q, 100);
      const items = await getItems(ctx, ids, ["System.Id", "System.TeamProject", "System.WorkItemType", "System.Title", "System.State", "System.AssignedTo", "System.ChangedDate"]);
      out[key] = {
        count: items.length,
        ...cap(items.map((w) => ({ ...brief(w), ...(key === "stale" ? { lastChange: String(w.fields["System.ChangedDate"]).slice(0, 10) } : {}) }))),
      };
    } catch (err) {
      notes.push(`${key} skipped: ${(err as Error).message.slice(0, 160)}`);
    }
  }
  return { project, staleAfterDays: staleDays, ...out, ...(notes.length ? { notes } : {}) };
}

// ---- cycle_time ------------------------------------------------------------------------------------

async function cycleTime(ctx: ToolContext, project: string, days: number, type?: string) {
  const typeClause = type ? ` AND [System.WorkItemType] = '${type.replace(/'/g, "''")}'` : "";
  const ids = await wiqlIds(
    ctx,
    project,
    `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${project.replace(/'/g, "''")}' AND [Microsoft.VSTS.Common.ClosedDate] >= @Today - ${Math.max(1, Math.floor(days))}${typeClause} ORDER BY [Microsoft.VSTS.Common.ClosedDate] DESC`,
    100,
  );
  const cats = new Categories(ctx, project);
  const perType = new Map<string, number[]>();
  let skipped = 0;
  for (const id of ids) {
    const revs = values(await ctx.client.request<any>({ path: `_apis/wit/workitems/${id}/revisions`, apiVersion: V }));
    let start: number | undefined;
    let end: number | undefined;
    let t = "";
    for (const r of revs) {
      const f = r.fields ?? {};
      t = f["System.WorkItemType"] ?? t;
      const when = Date.parse(f["System.ChangedDate"]);
      const c = await cats.of(t, String(f["System.State"] ?? ""));
      if (start === undefined && c === "InProgress") start = when;
      else if (start !== undefined && c === "Completed") {
        end = when;
        break;
      }
    }
    if (start === undefined || end === undefined || end < start) {
      skipped++;
      continue;
    }
    perType.set(t, [...(perType.get(t) ?? []), (end - start) / DAY]);
  }
  const result: Record<string, unknown> = {};
  for (const [t, list] of perType) {
    const s = list.sort((x, y) => x - y);
    result[t] = { items: s.length, medianDays: round(percentile(s, 50)), p85Days: round(percentile(s, 85)) };
  }
  return {
    project,
    closedInLastDays: days,
    itemsLookedAt: ids.length,
    skippedWithoutInProgressToCompleted: skipped,
    ...(ids.length >= 100 ? { note: "Limited to the 100 most recently closed items." } : {}),
    byType: result,
  };
}

// ---- pr_wait_time ----------------------------------------------------------------------------------

async function prWaitTime(ctx: ToolContext, project: string, repo?: string) {
  const path = repo ? `${enc(project)}/_apis/git/repositories/${enc(repo)}/pullrequests` : `${enc(project)}/_apis/git/pullrequests`;
  const prs = values(await ctx.client.request<any>({ path, apiVersion: V, query: { "searchCriteria.status": "active", $top: 100 } }));
  const now = Date.now();
  const rows: any[] = [];
  for (const pr of prs.sort((x: any, y: any) => Date.parse(x.creationDate) - Date.parse(y.creationDate))) {
    const row: any = {
      id: pr.pullRequestId,
      title: String(pr.title ?? "").slice(0, 80),
      author: pr.createdBy?.displayName,
      ageDays: round((now - Date.parse(pr.creationDate)) / DAY),
      ...(pr.isDraft ? { draft: true } : {}),
      waitingOn: (pr.reviewers ?? []).filter((r: any) => !r.vote).map((r: any) => r.displayName),
    };
    if (rows.length < LIST_CAP && pr.repository?.id) {
      try {
        const threads = values(await ctx.client.request<any>({ path: `${enc(project)}/_apis/git/repositories/${enc(pr.repository.id)}/pullRequests/${pr.pullRequestId}/threads`, apiVersion: V }));
        const times = threads
          .flatMap((t: any) => t.comments ?? [])
          .filter((c: any) => c.commentType !== "system" && c.author?.id !== pr.createdBy?.id)
          .map((c: any) => Date.parse(c.publishedDate))
          .filter((n: number) => !Number.isNaN(n));
        row.hoursToFirstReview = times.length ? round((Math.min(...times) - Date.parse(pr.creationDate)) / 3_600_000) : null;
      } catch {
        /* threads unavailable */
      }
    }
    rows.push(row);
  }
  const ages = rows.map((r) => r.ageDays).sort((x, y) => x - y);
  return {
    project,
    openPullRequests: rows.length,
    medianAgeDays: round(percentile(ages, 50)),
    withoutAnyVote: rows.filter((r) => r.waitingOn.length && !(prs.find((p: any) => p.pullRequestId === r.id)?.reviewers ?? []).some((v: any) => v.vote)).length,
    oldestFirst: cap(rows),
  };
}

// ---- release_notes ---------------------------------------------------------------------------------

async function releaseNotes(ctx: ToolContext, a: { project: string; fromBuildId?: number; toBuildId?: number; repositoryId?: string; from?: string; to?: string }) {
  const project = a.project;
  const fields = ["System.Id", "System.TeamProject", "System.WorkItemType", "System.Title", "System.State"];
  if (a.fromBuildId !== undefined && a.toBuildId !== undefined) {
    const query = { fromBuildId: a.fromBuildId, toBuildId: a.toBuildId, $top: 500 };
    const changes = values(await ctx.client.request<any>({ path: `${enc(project)}/_apis/build/changes`, apiVersion: V, query }));
    const refs = values(await ctx.client.request<any>({ path: `${enc(project)}/_apis/build/workitems`, apiVersion: V, query }));
    const items = await getItems(ctx, [...new Set<number>(refs.map((r: any) => Number(r.id)))], fields);
    const prs = [...new Set<string>(changes.map((c: any) => String(c.message ?? "").match(/Merged PR (\d+):?\s*(.*)/)).filter(Boolean).map((m: any) => `#${m[1]} ${String(m[2]).split("\n")[0]}`))];
    return { project, builds: `${a.fromBuildId} -> ${a.toBuildId}`, commits: changes.length, workItems: groupByType(items), pullRequests: cap(prs) };
  }
  if (a.repositoryId && a.from && a.to) {
    const repo = enc(a.repositoryId);
    const kind = (v: string) => (/^[0-9a-f]{40}$/i.test(v) ? "commit" : "tag");
    const commits = values(
      await ctx.client.request<any>({
        method: "POST",
        path: `${enc(project)}/_apis/git/repositories/${repo}/commitsbatch`,
        apiVersion: V,
        // commitsbatch lists the commits reachable from compareVersion and not from itemVersion (verified in the lab).
        body: { itemVersion: { version: a.from, versionType: kind(a.from) }, compareVersion: { version: a.to, versionType: kind(a.to) }, $top: 200 },
      }).catch((err) => {
        if (err instanceof AdoError && (err.status === 404 || err.status === 400)) {
          throw new PolicyError(`"from" and "to" must be full 40-character commit SHAs or tag names; "${a.from}" -> "${a.to}" was not found (${serverMessage(err)}).`);
        }
        throw err;
      }),
    );
    const prMap = new Map<number, string>();
    if (commits.length) {
      const q = await ctx.client.request<any>({
        method: "POST",
        path: `${enc(project)}/_apis/git/repositories/${repo}/pullrequestquery`,
        apiVersion: V,
        body: { queries: [{ type: "lastMergeCommit", items: commits.map((c: any) => c.commitId) }] },
      });
      for (const res of q?.results ?? []) for (const list of Object.values<any>(res ?? {})) for (const pr of list ?? []) prMap.set(pr.pullRequestId, pr.title);
    }
    const wiIds = new Set<number>();
    for (const id of [...prMap.keys()].slice(0, 50)) {
      const refs = values(await ctx.client.request<any>({ path: `${enc(project)}/_apis/git/repositories/${repo}/pullRequests/${id}/workitems`, apiVersion: V }).catch(() => ({ value: [] })));
      for (const r of refs) wiIds.add(Number(r.id));
    }
    const items = await getItems(ctx, [...wiIds], fields);
    return {
      project,
      range: `${a.from} -> ${a.to}`,
      commits: commits.length,
      pullRequests: cap([...prMap].map(([id, title]) => `#${id} ${title}`)),
      workItems: groupByType(items),
    };
  }
  throw new PolicyError('release_notes needs "fromBuildId" and "toBuildId", or "repositoryId" with "from" and "to" (commit SHAs or tag names).');
}

function groupByType(items: any[]) {
  const out: Record<string, unknown> = {};
  const by = new Map<string, any[]>();
  for (const w of items) by.set(w.fields?.["System.WorkItemType"] ?? "Other", [...(by.get(w.fields?.["System.WorkItemType"] ?? "Other") ?? []), w]);
  for (const [t, list] of by) out[t] = { count: list.length, ...cap(list.map((w) => `#${w.id} ${w.fields?.["System.Title"]} [${w.fields?.["System.State"]}]`)) };
  return { total: items.length, byType: out };
}

// ---- standup ---------------------------------------------------------------------------------------

async function standup(ctx: ToolContext, project: string, person?: string) {
  const since = previousWorkingDay(new Date());
  const ids = await wiqlIds(
    ctx,
    project,
    `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${project.replace(/'/g, "''")}' AND [System.ChangedDate] >= @Today - 30 ORDER BY [System.ChangedDate] DESC`,
    500,
  );
  const items = await getItems(ctx, ids, ["System.Id", "System.TeamProject", "System.WorkItemType", "System.Title", "System.State", "System.AssignedTo", "System.ChangedDate", "System.Tags"]);
  const cats = new Categories(ctx, project);
  const people = new Map<string, { changedSincePreviousWorkingDay: string[]; active: string[]; blocked: string[] }>();
  for (const w of items) {
    const f = w.fields ?? {};
    const who = nameOf(f["System.AssignedTo"]);
    if (person && !who.toLowerCase().includes(person.toLowerCase())) continue;
    const cat = await cats.of(String(f["System.WorkItemType"] ?? ""), String(f["System.State"] ?? ""));
    const done = cat === "Completed" || cat === "Removed";
    const line = `#${w.id} ${f["System.Title"]} [${f["System.State"]}]`;
    const p = people.get(who) ?? { changedSincePreviousWorkingDay: [], active: [], blocked: [] };
    if (Date.parse(f["System.ChangedDate"]) >= since.getTime()) p.changedSincePreviousWorkingDay.push(line);
    if (cat === "InProgress") p.active.push(line);
    if (!done && /(^|;)\s*blocked\s*(;|$)/i.test(String(f["System.Tags"] ?? ""))) p.blocked.push(line);
    people.set(who, p);
  }
  const out: Record<string, unknown> = {};
  for (const [who, p] of people) {
    if (!p.changedSincePreviousWorkingDay.length && !p.active.length && !p.blocked.length) continue;
    out[who] = {
      changedSincePreviousWorkingDay: cap(p.changedSincePreviousWorkingDay),
      active: cap(p.active),
      blocked: cap(p.blocked),
    };
  }
  return { project, since: isoDate(since), people: out };
}
