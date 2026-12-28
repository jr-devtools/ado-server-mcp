import { z } from "zod";
import { AdoError } from "../client.js";
import { PolicyError } from "../guard.js";
import { chunkLines, confirmTokenArg, defineTool, enc, precheck, requireArg, scope, values, type ToolContext } from "./common.js";

const V = "7.0";
const ZERO_ID = "0".repeat(40);
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const THREAD_STATUS = ["Unknown", "Active", "Fixed", "WontFix", "Closed", "ByDesign", "Pending"] as const;
const VOTES = { Approved: 10, ApprovedWithSuggestions: 5, NoVote: 0, WaitingForAuthor: -5, Rejected: -10 } as const;

function repoBase(project: string | undefined, repo: string): string {
  return `${scope(project)}_apis/git/repositories/${enc(repo)}`;
}

/** Name of the project that really owns the repository, so the project allowlist cannot be bypassed with a wrong `project` argument. */
async function repoProject(ctx: ToolContext, project: string | undefined, repo: string): Promise<string> {
  const r = await ctx.client.request<any>({ path: repoBase(project, repo), apiVersion: "7.0" });
  const name = r?.project?.name;
  if (!name) throw new PolicyError(`Could not determine the project of repository "${repo}".`);
  ctx.guard.assertProject(name);
  return name;
}

/** Normalises item paths ("/" prefix, no trailing "/") and keeps the entries below `rootPath`, at most `depth` levels deep when recursive. */
export function filterDirectory(items: any[], rootPath: string, recursive: boolean, depth: number): { path: string; isFolder: boolean; size: any }[] {
  const norm = (p: string) => {
    const t = ("/" + String(p ?? "").replace(/^\/+/, "")).replace(/\/+$/, "");
    return t === "" ? "/" : t;
  };
  const root = norm(rootPath);
  const prefix = root === "/" ? "" : root;
  const depthOf = (p: string) => p.slice(prefix.length).split("/").filter(Boolean).length;
  return items
    .map((i) => ({ path: norm(i.path), isFolder: !!i.isFolder, size: i.size }))
    .filter((i) => i.path !== root && i.path.startsWith(prefix + "/") && (!recursive || depthOf(i.path) <= depth));
}

function prBase(project: string | undefined, repo: string, id: number): string {
  return `${repoBase(project, repo)}/pullrequests/${id}`;
}

const stripRef = (ref?: string) => (ref ?? "").replace(/^refs\/heads\//, "");
const fullRef = (ref: string) => (ref.startsWith("refs/") ? ref : `refs/heads/${ref}`);

function identity(i: any) {
  return i ? { id: i.id, name: i.displayName, uniqueName: i.uniqueName } : undefined;
}

function summarisePr(pr: any) {
  return {
    pullRequestId: pr.pullRequestId,
    title: pr.title,
    status: pr.status,
    isDraft: pr.isDraft,
    createdBy: identity(pr.createdBy),
    creationDate: pr.creationDate,
    closedDate: pr.closedDate,
    repository: pr.repository?.name,
    project: pr.repository?.project?.name,
    sourceRefName: pr.sourceRefName,
    targetRefName: pr.targetRefName,
    mergeStatus: pr.mergeStatus,
    description: pr.description,
    reviewers: (pr.reviewers ?? []).map((r: any) => ({ ...identity(r), vote: r.vote, isRequired: r.isRequired })),
    labels: pr.labels?.map((l: any) => l.name),
    autoCompleteSetBy: identity(pr.autoCompleteSetBy),
    workItemRefs: pr.workItemRefs?.map((w: any) => w.id),
  };
}

async function currentUserId(ctx: ToolContext): Promise<string> {
  const d = await ctx.client.request<any>({ path: "_apis/connectionData", apiVersion: "7.0-preview.1" });
  const id = d?.authenticatedUser?.id;
  if (!id) throw new PolicyError("Could not determine the authenticated user.");
  return id;
}

async function resolveIdentityId(ctx: ToolContext, text: string): Promise<string> {
  const resp = await ctx.client.request<any>({
    path: "_apis/identities",
    apiVersion: V,
    query: { searchFilter: "General", filterValue: text, queryMembership: "None" },
  });
  const id = values(resp)[0]?.id;
  if (!id) throw new PolicyError(`No identity found for "${text}".`);
  return id;
}

async function visibleProjects(ctx: ToolContext): Promise<string[]> {
  const resp = await ctx.client.request<any>({ path: "_apis/projects", apiVersion: V, query: { $top: 500 } });
  return values(resp).map((p: any) => p.name as string).filter((n) => ctx.guard.projectAllowed(n));
}

function trimComment(c: any) {
  return { id: c.id, parentCommentId: c.parentCommentId, author: identity(c.author), content: c.content, publishedDate: c.publishedDate, isDeleted: c.isDeleted };
}

const prRef = {
  repositoryId: z.string().describe("The ID or name of the repository. When using a name instead of a GUID, project must also be provided."),
  project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name instead of a GUID."),
};

export const repoTools = [
  defineTool({
    name: "repo_repository",
    domain: "repos",
    description: "Retrieve repository data for a project. Use the action parameter to specify the operation.",
    schema: {
      action: z.enum(["get", "list"]).describe("The action to perform. Options: get (get a repository by name or ID), list (list repositories in a project)."),
      project: z.string().optional().describe("The name or ID of the project. Required for get (when using a name) and list."),
      repositoryNameOrId: z.string().optional().describe("Repository name or ID. Required for get."),
      top: z.coerce.number().default(100).describe("The maximum number of repositories to return. Used for list. Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of repositories to skip. Used for list. Defaults to 0."),
      repoNameFilter: z.string().optional().describe("Optional filter to search for repositories by name. Used for list."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const pick = (r: any) => ({
        id: r.id,
        name: r.name,
        project: r.project?.name,
        defaultBranch: r.defaultBranch,
        isDisabled: r.isDisabled,
        isFork: r.isFork,
        size: r.size,
        webUrl: r.webUrl,
        remoteUrl: r.remoteUrl,
      });
      if (a.action === "get") {
        const name = requireArg(a.repositoryNameOrId, "repositoryNameOrId", a.action);
        return pick(await ctx.client.request({ path: repoBase(a.project, name), apiVersion: V }));
      }
      const project = requireArg(a.project, "project", a.action);
      const resp = await ctx.client.request({ path: `${enc(project)}/_apis/git/repositories`, apiVersion: V });
      const f = a.repoNameFilter?.toLowerCase();
      return values(resp)
        .filter((r: any) => !r.isDisabled && (!f || String(r.name).toLowerCase().includes(f)))
        .sort((x: any, y: any) => String(x.name).localeCompare(String(y.name)))
        .slice(a.skip, a.skip + a.top)
        .map(pick);
    },
  }),

  defineTool({
    name: "repo_pull_request",
    domain: "repos",
    description:
      "Retrieve pull request data for a specific repository or project, or retrieve one pull request by ID. For the authenticated user's active pull requests across all projects, use repo_pull_request_org.",
    schema: {
      action: z
        .enum(["get", "list", "list_by_commits"])
        .describe("The action to perform. Options: get (get a pull request by ID), list (list pull requests in a repository or project), list_by_commits (find pull requests that contain specific commit IDs)."),
      repositoryId: z.string().optional().describe("The ID or name of the repository. Required for get. Optional for list. When using a name instead of a GUID, project must also be provided."),
      pullRequestId: z.coerce.number().min(1).optional().describe("The ID of the pull request. Required for get."),
      project: z.string().optional().describe("Project ID or name. Required for list_by_commits and when repositoryId is a name. Optional when repositoryId is a GUID."),
      includeWorkItemRefs: z.boolean().optional().default(false).describe("Whether to include work item references. Used for get."),
      includeLabels: z.boolean().optional().default(false).describe("Whether to include labels. Used for get."),
      includeChangedFiles: z
        .boolean()
        .optional()
        .default(false)
        .describe("Whether to include the list of changed files, compared against the common commit (iteration 0). When changedFilesSummary returns a nextSkip greater than 0, pass nextSkip and nextTop back as skip and top for the next page. Used for get."),
      top: z.coerce.number().default(100).describe("The maximum number of pull requests to return (list), or of changed files to return (get with includeChangedFiles). Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of pull requests to skip (list), or of changed files to skip (get with includeChangedFiles). Defaults to 0."),
      created_by_me: z.boolean().default(false).describe("Filter pull requests created by the current user. Used for list."),
      created_by_user: z.string().optional().describe("Filter pull requests created by a specific user email. Used for list."),
      i_am_reviewer: z.boolean().default(false).describe("Filter pull requests where the current user is a reviewer. Used for list."),
      user_is_reviewer: z.string().optional().describe("Filter pull requests where a specific user is a reviewer (email). Used for list."),
      status: z.enum(["NotSet", "Active", "Abandoned", "Completed", "All"]).default("Active").describe("Filter pull requests by status. Used for list. Defaults to 'Active'."),
      sourceRefName: z.string().optional().describe("Filter by source branch. Used for list."),
      targetRefName: z.string().optional().describe("Filter by target branch. Used for list."),
      repository: z.string().optional().describe("Repository name or ID. Required for list_by_commits."),
      commits: z.array(z.string()).optional().describe("Array of commit IDs to query. Required for list_by_commits."),
      queryType: z.enum(["NotSet", "LastMergeCommit", "Commit"]).optional().default("LastMergeCommit").describe("Type of commit query. Used for list_by_commits."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      if (a.action === "get") {
        const repo = requireArg(a.repositoryId, "repositoryId", a.action);
        const id = requireArg(a.pullRequestId, "pullRequestId", a.action);
        const base = prBase(a.project, repo, id);
        const pr = await ctx.client.request<any>({ path: base, apiVersion: V, query: { includeWorkItemRefs: a.includeWorkItemRefs || undefined } });
        ctx.guard.assertProject(pr?.repository?.project?.name);
        const out: any = summarisePr(pr);
        if (a.includeLabels) {
          out.labels = values(await ctx.client.request({ path: `${base}/labels`, apiVersion: "7.0-preview.1" })).map((l: any) => l.name);
        }
        if (a.includeChangedFiles) {
          const iters = values(await ctx.client.request({ path: `${base}/iterations`, apiVersion: V }));
          const last = iters[iters.length - 1]?.id;
          if (last) {
            const ch = await ctx.client.request<any>({
              path: `${base}/iterations/${last}/changes`,
              apiVersion: V,
              query: { $top: a.top, $skip: a.skip, $compareTo: 0 },
            });
            const entries = ch?.changeEntries ?? [];
            out.changedFilesSummary = {
              iteration: last,
              files: entries.map((e: any) => ({ path: e.item?.path, changeType: e.changeType, changeTrackingId: e.changeTrackingId })),
              nextSkip: ch?.nextSkip ?? 0,
              nextTop: ch?.nextTop ?? 0,
            };
          }
        }
        return out;
      }
      if (a.action === "list") {
        const query: Record<string, any> = {
          "searchCriteria.status": a.status.toLowerCase(),
          "searchCriteria.sourceRefName": a.sourceRefName ? fullRef(a.sourceRefName) : undefined,
          "searchCriteria.targetRefName": a.targetRefName ? fullRef(a.targetRefName) : undefined,
          $top: a.top,
          $skip: a.skip,
        };
        if (a.created_by_me) query["searchCriteria.creatorId"] = await currentUserId(ctx);
        else if (a.created_by_user) query["searchCriteria.creatorId"] = await resolveIdentityId(ctx, a.created_by_user);
        if (a.i_am_reviewer) query["searchCriteria.reviewerId"] = await currentUserId(ctx);
        else if (a.user_is_reviewer) query["searchCriteria.reviewerId"] = await resolveIdentityId(ctx, a.user_is_reviewer);
        const path = a.repositoryId ? `${repoBase(a.project, a.repositoryId)}/pullrequests` : `${scope(a.project)}_apis/git/pullrequests`;
        if (!a.repositoryId && !a.project && ctx.config.projects.length) ctx.guard.assertProject(undefined);
        const resp = await ctx.client.request({ path, apiVersion: V, query });
        return values(resp)
          .filter((p: any) => ctx.guard.projectAllowed(p.repository?.project?.name))
          .map((p: any) => ({ ...summarisePr(p), description: undefined, reviewers: undefined }));
      }
      // list_by_commits
      const project = requireArg(a.project, "project", a.action);
      const repo = requireArg(a.repository, "repository", a.action);
      const commits = requireArg(a.commits, "commits", a.action);
      const resp = await ctx.client.request<any>({
        method: "POST",
        path: `${repoBase(project, repo)}/pullrequestquery`,
        apiVersion: V,
        body: { queries: [{ items: commits, type: a.queryType }] },
      });
      return (resp?.results ?? []).map((r: any) => {
        const out: any = {};
        for (const [commit, prs] of Object.entries<any>(r)) out[commit] = (prs ?? []).map((p: any) => ({ pullRequestId: p.pullRequestId, title: p.title, status: p.status }));
        return out;
      });
    },
  }),

  defineTool({
    name: "repo_pull_request_org",
    domain: "repos",
    description:
      "List active pull requests across all projects and repositories in the collection for the authenticated user. Use this tool for collection-wide requests such as 'my pull requests' or 'pull requests awaiting my review'. For a specific project, repository, or pull request ID, use repo_pull_request.",
    schema: {
      is_reviewer: z
        .boolean()
        .default(false)
        .describe("Set to true for active pull requests where the authenticated user is a reviewer. Set to false for active pull requests created by the authenticated user."),
      reviewStatus: z
        .enum(["all", "approved", "pending"])
        .default("all")
        .describe("Filter by the authenticated user's reviewer vote when is_reviewer is true: all includes every vote, approved includes Approved and Approved with suggestions, and pending includes only No vote."),
      top: z.coerce.number().default(100).describe("The maximum number of active pull requests to retrieve per project before applying the reviewStatus filter. Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of active pull requests to skip per project before applying the reviewStatus filter. Defaults to 0."),
    },
    async handler(a, ctx) {
      const me = await currentUserId(ctx);
      const out: any[] = [];
      for (const project of await visibleProjects(ctx)) {
        let resp: any;
        try {
          resp = await ctx.client.request({
            path: `${enc(project)}/_apis/git/pullrequests`,
            apiVersion: V,
            query: {
              "searchCriteria.status": "active",
              [a.is_reviewer ? "searchCriteria.reviewerId" : "searchCriteria.creatorId"]: me,
              $top: a.top,
              $skip: a.skip,
            },
          });
        } catch {
          continue; // no access to this project
        }
        for (const p of values(resp)) {
          if (a.is_reviewer) {
            const vote = (p.reviewers ?? []).find((r: any) => r.id === me)?.vote ?? 0;
            if (a.reviewStatus === "approved" && vote < 5) continue;
            if (a.reviewStatus === "pending" && vote !== 0) continue;
          }
          out.push({ ...summarisePr(p), description: undefined, reviewers: undefined });
        }
      }
      return out;
    },
  }),

  defineTool({
    name: "repo_pull_request_thread",
    domain: "repos",
    description: "Retrieve pull request thread and comment data. Use the action parameter to specify the operation.",
    schema: {
      action: z.enum(["list", "list_comments"]).describe("The action to perform. Options: list (list comment threads on a pull request), list_comments (list comments in a specific thread)."),
      ...prRef,
      pullRequestId: z.coerce.number().min(1).describe("The ID of the pull request."),
      threadId: z.coerce.number().min(1).optional().describe("The ID of the thread. Required for list_comments."),
      iteration: z.coerce.number().min(1).optional().describe("The iteration ID. Used for list."),
      baseIteration: z.coerce.number().min(1).optional().describe("The base iteration ID. Used for list."),
      top: z.coerce.number().default(100).describe("The maximum number of results to return. Defaults to 100."),
      skip: z.coerce.number().default(0).describe("The number of results to skip. Defaults to 0."),
      fullResponse: z.boolean().optional().default(false).describe("Return full JSON response instead of trimmed data."),
      status: z.enum(THREAD_STATUS).optional().describe("Filter threads by status. Used for list."),
      authorEmail: z.string().optional().describe("Filter threads by the email of the thread author. Used for list."),
      authorDisplayName: z.string().optional().describe("Filter threads by the display name of the thread author. Used for list."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const base = prBase(a.project, a.repositoryId, a.pullRequestId);
      if (a.action === "list") {
        const resp = await ctx.client.request({ path: `${base}/threads`, apiVersion: V, query: { $iteration: a.iteration, $baseIteration: a.baseIteration } });
        let threads = values(resp).filter((t: any) => !t.isDeleted);
        if (a.status) threads = threads.filter((t: any) => String(t.status).toLowerCase() === a.status!.toLowerCase());
        if (a.authorEmail) threads = threads.filter((t: any) => t.comments?.[0]?.author?.uniqueName?.toLowerCase() === a.authorEmail!.toLowerCase());
        if (a.authorDisplayName) threads = threads.filter((t: any) => t.comments?.[0]?.author?.displayName?.toLowerCase() === a.authorDisplayName!.toLowerCase());
        threads = threads.slice(a.skip, a.skip + a.top);
        if (a.fullResponse) return threads;
        return threads.map((t: any) => ({
          id: t.id,
          status: t.status,
          filePath: t.threadContext?.filePath,
          rightFileStart: t.threadContext?.rightFileStart,
          publishedDate: t.publishedDate,
          lastUpdatedDate: t.lastUpdatedDate,
          comments: (t.comments ?? []).filter((c: any) => !c.isDeleted).map(trimComment),
        }));
      }
      const threadId = requireArg(a.threadId, "threadId", a.action);
      const resp = await ctx.client.request({ path: `${base}/threads/${threadId}/comments`, apiVersion: V });
      const comments = values(resp).slice(a.skip, a.skip + a.top);
      return a.fullResponse ? comments : comments.map(trimComment);
    },
  }),

  defineTool({
    name: "repo_branch",
    domain: "repos",
    description: "Retrieve branch data for a repository. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["get", "list", "list_mine"])
        .describe("The action to perform. Options: get (get a branch by name), list (list branches in a repository), list_mine (list branches the current user has pushed to)."),
      ...prRef,
      branchName: z.string().optional().describe("The name of the branch. Required for get."),
      top: z.coerce.number().default(100).describe("The maximum number of branches to return. Used for list and list_mine. Defaults to 100."),
      filterContains: z.string().optional().describe("Filter branches containing this string. Used for list and list_mine."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const base = repoBase(a.project, a.repositoryId);
      if (a.action === "get") {
        const name = stripRef(requireArg(a.branchName, "branchName", a.action));
        const refs = values(await ctx.client.request({ path: `${base}/refs`, apiVersion: V, query: { filter: `heads/${name}` } }));
        const ref = refs.find((r: any) => r.name === `refs/heads/${name}`);
        if (!ref) throw new PolicyError(`Branch "${name}" not found.`);
        let stats: any;
        try {
          stats = await ctx.client.request({ path: `${base}/stats/branches`, apiVersion: V, query: { name } });
        } catch {
          stats = undefined;
        }
        return { name, objectId: ref.objectId, creator: identity(ref.creator), isLocked: ref.isLocked, aheadCount: stats?.aheadCount, behindCount: stats?.behindCount };
      }
      const resp = await ctx.client.request({
        path: `${base}/refs`,
        apiVersion: V,
        // The server rejects "filter", "filterContains" and "$top" together with includeMyBranches, so list_mine filters and trims afterwards.
        query:
          a.action === "list_mine"
            ? { includeMyBranches: true }
            : { filter: "heads/", filterContains: a.filterContains, $top: a.top },
      });
      return values(resp)
        .filter((r: any) => String(r.name).startsWith("refs/heads/"))
        .filter((r: any) => a.action !== "list_mine" || !a.filterContains || String(r.name).toLowerCase().includes(a.filterContains.toLowerCase()))
        .map((r: any) => stripRef(r.name)).sort((x, y) => y.localeCompare(x)).slice(0, a.top);
    },
  }),

  defineTool({
    name: "repo_file",
    domain: "repos",
    description: "Retrieve file data from a repository. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["get_content", "list_directory"])
        .describe("The action to perform. Options: get_content (get the text content of a file at a specific branch, tag, or commit), list_directory (list files and folders in a directory)."),
      repositoryId: z.string().describe("The ID or name of the repository."),
      path: z.string().optional().default("/").describe("The file or directory path. Required for get_content. Defaults to '/' for list_directory."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name."),
      version: z.string().optional().describe("Version string: branch name, tag name, or commit SHA."),
      versionType: z
        .enum(["Branch", "Tag", "Commit"])
        .optional()
        .describe("How to interpret the version parameter. Defaults to 'Commit' for get_content when version looks like a SHA, otherwise 'Branch'."),
      startLine: z.coerce.number().min(1).optional().describe("First line (1-based) to return. Used for get_content, to read a large file in chunks."),
      lineCount: z.coerce.number().min(1).optional().describe("Number of lines to return from startLine (default 300 when startLine is given). Used for get_content."),
      recursive: z.boolean().optional().default(false).describe("Whether to list items recursively. Used for list_directory. Defaults to false."),
      recursionDepth: z.coerce.number().min(1).optional().default(1).describe("Maximum depth for recursive listing. Used for list_directory when recursive is true. Defaults to 1."),
    },
    async handler(a, ctx) {
      ctx.guard.assertProject(a.project);
      const base = repoBase(a.project, a.repositoryId);
      const vType = a.versionType ?? (a.version && /^[0-9a-f]{40}$/i.test(a.version) ? "Commit" : "Branch");
      const version = a.version ? { "versionDescriptor.version": a.version, "versionDescriptor.versionType": vType.toLowerCase() } : {};
      if (a.action === "get_content") {
        const path = requireArg(a.path, "path", a.action);
        const content = await ctx.client.request<string>({
          path: `${base}/items`,
          apiVersion: V,
          text: true,
          query: { path, includeContent: true, $format: "text", ...version },
        });
        if (a.startLine === undefined && a.lineCount === undefined) return content;
        return chunkLines(content, a.startLine ?? 1, a.lineCount ?? 300, 1);
      }
      const resp = await ctx.client.request({
        path: `${base}/items`,
        apiVersion: V,
        query: { scopePath: a.path || "/", recursionLevel: a.recursive ? "Full" : "OneLevel", ...version },
      });
      return filterDirectory(values(resp), a.path || "/", !!a.recursive, a.recursionDepth);
    },
  }),

  defineTool({
    name: "repo_search_commits",
    domain: "repos",
    description:
      "Search commits with filtering by text, author, date range, and more. On Azure DevOps Server this lists commits per repository and matches the search text against commit messages.",
    schema: {
      searchText: z.string().describe("Keywords to search for in commit messages"),
      project: z.array(z.string()).optional().describe("The names of the projects to search within. If omitted, searches across all projects in the collection."),
      repository: z.array(z.string()).optional().describe("The names of the repositories to search within."),
      branch: z.array(z.string()).optional().describe("The names of the repository branches to search within."),
      author: z.array(z.string()).optional().describe("The names of the commit authors to search for. Only full display names are supported."),
      commitStartDate: z.string().optional().describe("Filter commits from this date (format: 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM:SS')"),
      commitEndDate: z.string().optional().describe("Filter commits up to this date (format: 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM:SS')"),
      orderBy: z.enum(["ASC", "DESC"]).optional().describe("Sort commits by date: 'ASC' for oldest-first, 'DESC' for newest-first."),
      includeFacets: z.boolean().default(false).describe("Include facets in the search results (not supported on Server; ignored)."),
      skip: z.coerce.number().default(0).describe("Number of results to skip"),
      top: z.coerce.number().default(10).describe("Maximum number of results to return"),
    },
    async handler(a, ctx) {
      const projects = a.project?.length ? a.project : await visibleProjects(ctx);
      projects.forEach((p) => ctx.guard.assertProject(p));
      const words = a.searchText.toLowerCase().split(/\s+/).filter(Boolean);
      const hits: any[] = [];
      for (const project of projects) {
        let repos: any[];
        try {
          repos = values(await ctx.client.request({ path: `${enc(project)}/_apis/git/repositories`, apiVersion: V }));
        } catch {
          continue;
        }
        const wanted = a.repository?.map((r) => r.toLowerCase());
        for (const repo of repos) {
          if (repo.isDisabled || (wanted && !wanted.includes(String(repo.name).toLowerCase()))) continue;
          for (const branch of a.branch?.length ? a.branch : [undefined]) {
            for (const author of a.author?.length ? a.author : [undefined]) {
              let commits: any[];
              try {
                // Server has no commit text search; fetch up to 500 recent commits per repo and filter by message here.
                commits = values(
                  await ctx.client.request({
                    path: `${enc(project)}/_apis/git/repositories/${enc(repo.id)}/commits`,
                    apiVersion: V,
                    query: {
                      "searchCriteria.$top": 500,
                      "searchCriteria.author": author,
                      "searchCriteria.fromDate": a.commitStartDate,
                      "searchCriteria.toDate": a.commitEndDate,
                      "searchCriteria.itemVersion.version": branch,
                      "searchCriteria.itemVersion.versionType": branch ? "branch" : undefined,
                    },
                  }),
                );
              } catch {
                continue;
              }
              for (const c of commits) {
                const msg = String(c.comment ?? "").toLowerCase();
                if (words.every((w) => msg.includes(w))) {
                  hits.push({ project, repository: repo.name, commitId: c.commitId, author: c.author?.name, date: c.author?.date, comment: c.comment });
                }
              }
            }
          }
        }
      }
      hits.sort((x, y) => (a.orderBy === "ASC" ? 1 : -1) * String(x.date).localeCompare(String(y.date)));
      return hits.slice(a.skip, a.skip + a.top);
    },
  }),

  defineTool({
    name: "repo_pull_request_write",
    domain: "repos",
    write: true,
    description:
      "Write operations for pull requests. Use the action parameter to specify the operation. Voting and completing (or setting autocomplete on) a pull request first return a preview and a confirmToken; call again with the token after the user agrees.",
    schema: {
      action: z
        .enum(["create", "update", "update_reviewers", "vote"])
        .describe("The action to perform. Options: create (create a pull request), update (update a pull request, including setting autocomplete or completing it), update_reviewers (add or remove pull request reviewers), vote (cast a vote on a pull request)."),
      repositoryId: z.string().optional().describe("The ID or name of the repository. Required for all actions. When using a name instead of a GUID, project must also be provided."),
      pullRequestId: z.coerce.number().min(1).optional().describe("The ID of the pull request. Required for update, update_reviewers, and vote."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a name instead of a GUID."),
      sourceRefName: z.string().optional().describe("The source branch name (e.g., 'refs/heads/feature-branch'). Required for create."),
      targetRefName: z.string().optional().describe("The target branch name (e.g., 'refs/heads/main'). Required for create. Optional for update."),
      title: z.string().optional().describe("The title of the pull request. Required for create. Optional for update."),
      description: z.string().max(4000).optional().describe("The description of the pull request. Max 4000 characters. Used for create and update."),
      isDraft: z.boolean().optional().describe("Whether the pull request is a draft. Defaults to false for create. When omitted during update, the existing draft state is preserved."),
      workItems: z.string().optional().describe("Work item IDs to associate, space-separated. Used for create."),
      forkSourceRepositoryId: z.string().optional().describe("The ID of the fork repository. Used for create."),
      labels: z.array(z.string()).optional().describe("Array of label names. Used for create and update."),
      status: z.enum(["Active", "Abandoned", "Completed"]).optional().describe("The new status. Used for update. Completed merges the pull request (needs confirmation)."),
      autoComplete: z.boolean().optional().describe("Set autocomplete when all requirements are met. Used for update."),
      mergeStrategy: z.enum(["NoFastForward", "Squash", "Rebase", "RebaseMerge"]).optional().describe("The merge strategy for autocomplete or completion. Used for update."),
      mergeCommitMessage: z.string().optional().describe("Commit message for autocomplete or completion. Used for update."),
      deleteSourceBranch: z.boolean().optional().default(false).describe("Delete source branch on autocomplete or completion. Used for update."),
      transitionWorkItems: z.boolean().optional().default(true).describe("Transition work items on autocomplete or completion. Used for update."),
      bypassPolicy: z.boolean().optional().default(false).describe("Explicitly bypass branch policies on autocomplete or completion. Used for update and requires bypassReason when true."),
      bypassReason: z.string().optional().describe("Reason for bypassing branch policies. Used for update only when bypassPolicy is true."),
      reviewerIds: z.array(z.string()).optional().describe("List of reviewer IDs. Required for update_reviewers."),
      reviewerAction: z.enum(["add", "remove"]).optional().describe("Whether to add or remove reviewers. Required for update_reviewers."),
      vote: z.enum(["Approved", "ApprovedWithSuggestions", "NoVote", "WaitingForAuthor", "Rejected"]).optional().describe("The vote to cast. Required for vote (needs confirmation)."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const confirmArgs = a as Record<string, unknown>;
      const repo = requireArg(a.repositoryId, "repositoryId", a.action);
      const project = a.project;
      const getPr = async (id: number) => ctx.client.request<any>({ path: prBase(project, repo, id), apiVersion: V });
      const projectOf = (pr: any) => pr?.repository?.project?.name ?? project;

      switch (a.action) {
        case "create": {
          const source = requireArg(a.sourceRefName, "sourceRefName", a.action);
          const target = requireArg(a.targetRefName, "targetRefName", a.action);
          const title = requireArg(a.title, "title", a.action);
          const body: any = {
            sourceRefName: fullRef(source),
            targetRefName: fullRef(target),
            title,
            description: a.description,
            isDraft: a.isDraft ?? false,
          };
          if (a.workItems) body.workItemRefs = a.workItems.split(/\s+/).filter(Boolean).map((id) => ({ id }));
          if (a.forkSourceRepositoryId) body.forkSource = { repository: { id: a.forkSourceRepositoryId } };
          if (a.labels?.length) body.labels = a.labels.map((name) => ({ name }));
          const ownerProject = await repoProject(ctx, project, repo);
          if (!a.forkSourceRepositoryId && body.sourceRefName === body.targetRefName) {
            throw new PolicyError("Source and target branch are the same. Nothing has been changed.");
          }
          if (!a.forkSourceRepositoryId) {
            for (const [label, ref] of [["Source", body.sourceRefName], ["Target", body.targetRefName]] as const) {
              const name = stripRef(ref);
              const refs = await ctx.precheck(
                `Cannot check the ${label.toLowerCase()} branch`,
                async () => values(await ctx.client.request({ path: `${repoBase(project, repo)}/refs`, apiVersion: V, query: { filter: `heads/${name}` } })),
                { project: ownerProject },
              );
              if (!refs.some((r: any) => r.name === ref)) throw new PolicyError(`${label} branch "${name}" not found. Nothing has been changed.`);
            }
          }
          const open = values(
            await ctx.client.request({
              path: `${repoBase(project, repo)}/pullrequests`,
              apiVersion: V,
              query: { "searchCriteria.sourceRefName": body.sourceRefName, "searchCriteria.targetRefName": body.targetRefName, "searchCriteria.status": "active", $top: 1 },
            }),
          );
          if (open.length) throw new PolicyError(`Pull request ${open[0].pullRequestId} for these branches is already open. Nothing has been changed.`);
          await ctx.confirmWrite(
            confirmArgs,
            { action: "create", repository: repo, source: body.sourceRefName, target: body.targetRefName, title, isDraft: body.isDraft, workItems: a.workItems, labels: a.labels },
            "This creates a pull request. It cannot be undone. Nothing has been changed yet.",
            { project: ownerProject },
          );
          const pr = await ctx.write({ project: ownerProject }, () =>
            ctx.client.request<any>({ method: "POST", path: `${repoBase(project, repo)}/pullrequests`, apiVersion: V, body }),
          );
          return summarisePr(pr);
        }
        case "update": {
          const id = requireArg(a.pullRequestId, "pullRequestId", a.action);
          const current = await getPr(id);
          const proj = projectOf(current);
          const body: any = {};
          if (a.title !== undefined) body.title = a.title;
          if (a.description !== undefined) body.description = a.description;
          if (a.targetRefName) body.targetRefName = fullRef(a.targetRefName);
          if (a.isDraft !== undefined) body.isDraft = a.isDraft;
          if (a.status && a.status !== "Completed") body.status = a.status.toLowerCase();
          const completing = a.status === "Completed";
          const auto = a.autoComplete !== undefined;
          if (completing || a.autoComplete) {
            if (a.bypassPolicy && !a.bypassReason) throw new PolicyError('"bypassReason" is required when bypassPolicy is true.');
            body.completionOptions = {
              mergeStrategy: a.mergeStrategy ? a.mergeStrategy[0].toLowerCase() + a.mergeStrategy.slice(1) : undefined,
              mergeCommitMessage: a.mergeCommitMessage,
              deleteSourceBranch: a.deleteSourceBranch,
              transitionWorkItems: a.transitionWorkItems,
              bypassPolicy: a.bypassPolicy,
              bypassReason: a.bypassReason,
            };
          }
          const run = async () => {
            if (completing) {
              body.status = "completed";
              body.lastMergeSourceCommit = current.lastMergeSourceCommit; // required by the server to complete
            }
            if (auto) body.autoCompleteSetBy = { id: a.autoComplete ? await currentUserId(ctx) : EMPTY_GUID };
            const updated = await ctx.client.request<any>({ method: "PATCH", path: prBase(project, repo, id), apiVersion: V, body });
            if (a.labels?.length) {
              for (const name of a.labels) {
                await ctx.client.request({ method: "POST", path: `${prBase(project, repo, id)}/labels`, apiVersion: "7.0-preview.1", body: { name } });
              }
            }
            return summarisePr(updated);
          };
          if (completing || a.autoComplete) {
            await ctx.guard.beforeWrite({ domain: "repos", project: proj, count: 0, destructive: true });
            ctx.requireConfirmation(
              confirmArgs,
              { pullRequest: summarisePr(current), willSet: completing ? "status: completed (merge now)" : "autoComplete on", completionOptions: body.completionOptions },
              `This ${completing ? "merges and completes" : "sets autocomplete on"} pull request ${id}. Nothing has been changed yet.`,
            );
            return ctx.write({ project: proj, destructive: true }, run);
          }
          const changes = Object.fromEntries(
            [
              ["title", a.title, current.title],
              ["description", a.description, current.description],
              ["targetRefName", body.targetRefName, current.targetRefName],
              ["isDraft", a.isDraft, current.isDraft],
              ["status", body.status, current.status],
              ["labels", a.labels, undefined],
            ]
              .filter(([, n]) => n !== undefined)
              .map(([k, n, o]) => [k, { old: o ?? null, new: n }]),
          );
          await ctx.confirmWrite(
            confirmArgs,
            { pullRequest: summarisePr(current), changes },
            `This changes pull request ${id}. It cannot be undone. Nothing has been changed yet.`,
            { project: proj },
          );
          return ctx.write({ project: proj }, run);
        }
        case "update_reviewers": {
          const id = requireArg(a.pullRequestId, "pullRequestId", a.action);
          const ids = requireArg(a.reviewerIds, "reviewerIds", a.action);
          const act = requireArg(a.reviewerAction, "reviewerAction", a.action);
          const current = await getPr(id);
          const proj = projectOf(current);
          await ctx.confirmWrite(
            confirmArgs,
            { pullRequest: summarisePr(current), reviewerAction: act, reviewerIds: ids },
            `This will change ${ids.length} item${ids.length === 1 ? "" : "s"}. It cannot be undone. Nothing has been changed yet.`,
            { count: ids.length, project: proj },
          );
          return ctx.write({ project: proj, count: ids.length }, async () => {
            for (const rid of ids) {
              const path = `${prBase(project, repo, id)}/reviewers/${enc(rid)}`;
              if (act === "add") await ctx.client.request({ method: "PUT", path, apiVersion: V, body: { id: rid, vote: 0, isRequired: false } });
              else await ctx.client.request({ method: "DELETE", path, apiVersion: V });
            }
            return summarisePr(await getPr(id));
          });
        }
        case "vote": {
          const id = requireArg(a.pullRequestId, "pullRequestId", a.action);
          const vote = requireArg(a.vote, "vote", a.action);
          const current = await getPr(id);
          const proj = projectOf(current);
          await ctx.guard.beforeWrite({ domain: "repos", project: proj, count: 0, destructive: true });
          if (current?.isDraft && vote !== "NoVote") {
            throw new PolicyError(`Pull request ${id} is a draft; you cannot vote on a draft. Publish it first. Nothing has been changed.`);
          }
          ctx.requireConfirmation(confirmArgs, { pullRequest: summarisePr(current), vote }, `This casts the vote "${vote}" on pull request ${id}. Nothing has been changed yet.`);
          return ctx.write({ project: proj, destructive: true }, async () => {
            const me = await currentUserId(ctx);
            const r = await ctx.client.request<any>({
              method: "PUT",
              path: `${prBase(project, repo, id)}/reviewers/${me}`,
              apiVersion: V,
              body: { vote: VOTES[vote] },
            });
            return { pullRequestId: id, reviewer: identity(r), vote: r?.vote };
          });
        }
      }
    },
  }),

  defineTool({
    name: "repo_pull_request_thread_write",
    domain: "repos",
    write: true,
    description: "Write operations for pull request comment threads. Use the action parameter to specify the operation.",
    schema: {
      action: z
        .enum(["create", "reply", "update", "update_status"])
        .describe("The action to perform. Options: create (create a new comment thread on a pull request), reply (reply to a comment in a thread), update (update an existing comment), update_status (update the status of a comment thread)."),
      ...prRef,
      pullRequestId: z.coerce.number().min(1).describe("The ID of the pull request."),
      threadId: z.coerce.number().min(1).optional().describe("The ID of the thread. Required for reply, update, and update_status."),
      commentId: z.coerce.number().min(1).optional().describe("The ID of the comment to update. Required for update."),
      content: z.string().optional().describe("The content of the comment. Required for create, reply, and update."),
      status: z.enum(THREAD_STATUS).optional().describe("The thread status. Used for create (defaults to 'Active'), optionally for reply, and required for update_status."),
      filePath: z.string().optional().describe("The file path for the comment thread. Used for create."),
      fullResponse: z.boolean().optional().default(false).describe("Return full JSON response. Used for reply and update."),
      rightFileStartLine: z.coerce.number().min(1).optional().describe("Start line in the right file. Used for create."),
      rightFileStartOffset: z.number().optional().describe("Start character offset in the right file. Used for create."),
      rightFileEndLine: z.number().optional().describe("End line in the right file. Used for create. Must be supplied together with rightFileEndOffset."),
      rightFileEndOffset: z.number().optional().describe("End character offset in the right file. Used for create. Must be supplied together with rightFileEndLine."),
      changeTrackingId: z.coerce.number().int().min(1).optional().describe("The file change tracking ID from the pull request iteration changes. Used for create."),
      firstComparingIteration: z.coerce.number().int().min(0).optional().describe("The iteration on the left side of the diff. Used for create."),
      secondComparingIteration: z.coerce.number().int().min(1).optional().describe("The iteration on the right side of the diff. Used for create."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const base = prBase(a.project, a.repositoryId, a.pullRequestId);
      const ownerProject = await repoProject(ctx, a.project, a.repositoryId);
      const confirm = (extra: Record<string, unknown> = {}) =>
        ctx.confirmWrite(
          a as Record<string, unknown>,
          { action: a.action, pullRequestId: a.pullRequestId, threadId: a.threadId, commentId: a.commentId, status: a.status, filePath: a.filePath, content: a.content && a.content.length > 500 ? a.content.slice(0, 500) + "…" : a.content, ...extra },
          "This writes to a pull request thread. It cannot be undone. Nothing has been changed yet.",
          { project: ownerProject },
        );
      const out = (x: any) => (a.fullResponse ? x : x?.comments ? { id: x.id, status: x.status, comments: x.comments.map(trimComment) } : trimComment(x));
      switch (a.action) {
        case "create": {
          const content = requireArg(a.content, "content", a.action);
          const body: any = { comments: [{ parentCommentId: 0, content, commentType: 1 }], status: a.status ?? "Active" };
          if (a.filePath) {
            const line = a.rightFileStartLine;
            body.threadContext = {
              filePath: a.filePath.startsWith("/") ? a.filePath : `/${a.filePath}`,
              ...(line ? { rightFileStart: { line, offset: a.rightFileStartOffset ?? 1 } } : {}),
              ...(line ? { rightFileEnd: { line: a.rightFileEndLine ?? line, offset: a.rightFileEndOffset ?? (a.rightFileEndLine ? 1 : 2) } } : {}),
            };
            if (a.changeTrackingId) {
              body.pullRequestThreadContext = {
                changeTrackingId: a.changeTrackingId,
                iterationContext: { firstComparingIteration: a.firstComparingIteration ?? 1, secondComparingIteration: a.secondComparingIteration ?? 1 },
              };
            }
          }
          await confirm();
          return ctx.write({ project: ownerProject }, () => ctx.client.request<any>({ method: "POST", path: `${base}/threads`, apiVersion: V, body })).then((t) => ({
            id: t.id,
            status: t.status,
            comments: t.comments?.map(trimComment),
          }));
        }
        case "reply": {
          const threadId = requireArg(a.threadId, "threadId", a.action);
          const content = requireArg(a.content, "content", a.action);
          const notFound = `Thread ${threadId} not found on pull request ${a.pullRequestId}. Nothing has been changed.`;
          await ctx.precheck(
            `Cannot reply to thread ${threadId}`,
            async () => {
              try {
                return await ctx.client.request({ path: `${base}/threads/${threadId}`, apiVersion: V });
              } catch (err) {
                // The server's own 404 text for a missing thread is cryptic; say it plainly.
                if (err instanceof AdoError && err.status === 404) throw new PolicyError(notFound);
                throw err;
              }
            },
            { project: ownerProject },
          );
          await confirm();
          return ctx.write({ project: ownerProject }, async () => {
            const c = await ctx.client.request<any>({
              method: "POST",
              path: `${base}/threads/${threadId}/comments`,
              apiVersion: V,
              body: { content, parentCommentId: 1, commentType: 1 },
            });
            if (a.status) await ctx.client.request({ method: "PATCH", path: `${base}/threads/${threadId}`, apiVersion: V, body: { status: a.status } });
            return out(c);
          });
        }
        case "update": {
          const threadId = requireArg(a.threadId, "threadId", a.action);
          const commentId = requireArg(a.commentId, "commentId", a.action);
          const content = requireArg(a.content, "content", a.action);
          await confirm();
          return ctx.write({ project: ownerProject }, () =>
            ctx.client.request<any>({ method: "PATCH", path: `${base}/threads/${threadId}/comments/${commentId}`, apiVersion: V, body: { content } }),
          ).then(out);
        }
        case "update_status": {
          const threadId = requireArg(a.threadId, "threadId", a.action);
          const status = requireArg(a.status, "status", a.action);
          await confirm();
          return ctx.write({ project: ownerProject }, () =>
            ctx.client.request<any>({ method: "PATCH", path: `${base}/threads/${threadId}`, apiVersion: V, body: { status } }),
          ).then((t) => ({ id: t.id, status: t.status }));
        }
      }
    },
  }),

  defineTool({
    name: "repo_create_branch",
    domain: "repos",
    write: true,
    description: "Create a new branch in the repository.",
    schema: {
      repositoryId: z.string().describe("The ID or name of the repository where the branch will be created. When using a repository name instead of a GUID, the project parameter must also be provided."),
      branchName: z.string().describe("The name of the new branch to create, e.g., 'feature-branch'."),
      sourceBranchName: z.string().optional().default("main").describe("The name of the source branch to create the new branch from. Defaults to 'main'."),
      sourceCommitId: z.string().optional().describe("The commit ID to create the branch from. If not provided, uses the latest commit of the source branch."),
      project: z.string().optional().describe("Project ID or project name. Required when repositoryId is a repository name instead of a GUID."),
      confirmToken: confirmTokenArg,
    },
    async handler(a, ctx) {
      const base = repoBase(a.project, a.repositoryId);
      const ownerProject = await repoProject(ctx, a.project, a.repositoryId);
      const newName = stripRef(a.branchName);
      const existing = await ctx.precheck(
        `Cannot create branch "${newName}"`,
        async () => values(await ctx.client.request({ path: `${base}/refs`, apiVersion: V, query: { filter: `heads/${newName}` } })),
        { project: ownerProject },
      );
      if (existing.some((r: any) => r.name === fullRef(a.branchName))) throw new PolicyError(`Branch "${newName}" already exists. Nothing has been changed.`);
      let sha = a.sourceCommitId;
      if (sha) {
        const commitId = sha;
        await precheck(`Commit ${commitId} not found`, () => ctx.client.request({ path: `${base}/commits/${enc(commitId)}`, apiVersion: V }));
      } else {
        const src = stripRef(a.sourceBranchName);
        const refs = values(await ctx.client.request({ path: `${base}/refs`, apiVersion: V, query: { filter: `heads/${src}` } }));
        sha = refs.find((r: any) => r.name === `refs/heads/${src}`)?.objectId;
        if (!sha) throw new PolicyError(`Source branch "${src}" not found. Nothing has been changed.`);
      }
      const objectId = sha;
      // Bind the resolved commit, so a source branch that moved after the preview needs a new preview.
      await ctx.confirmWrite(
        { ...(a as Record<string, unknown>), resolvedCommit: objectId },
        { repository: a.repositoryId, newBranch: newName, from: a.sourceCommitId ?? a.sourceBranchName, commit: objectId },
        "This creates a branch. It cannot be undone. Nothing has been changed yet.",
        { project: ownerProject },
      );
      return ctx.write({ project: ownerProject }, async () => {
        const resp = await ctx.client.request<any>({
          method: "POST",
          path: `${base}/refs`,
          apiVersion: V,
          body: [{ name: fullRef(a.branchName), oldObjectId: ZERO_ID, newObjectId: objectId }],
        });
        const r = values(resp)[0];
        if (r && r.success === false) {
          const reason = r.updateStatus === "staleOldObjectId" ? "the branch already exists" : (r.customMessage ?? r.updateStatus ?? "unknown reason");
          throw new PolicyError(`Branch not created: ${reason}.`);
        }
        return { name: newName, objectId, created: true };
      });
    },
  }),
];
