# MCP Server for Azure DevOps Server

by [JR DevTools](https://jr-devtools.com). Let GitHub Copilot, Claude or a local model work with work items, pull requests, pipelines, test plans and wikis on your own **Azure DevOps Server** (on-premises): 2022.2 and 25H2.

> Not affiliated with, endorsed by or sponsored by Microsoft. "Azure DevOps" is a trademark of Microsoft, used here only to name the product this server works with.

## What it does

This is a [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that talks to the REST API of your Azure DevOps Server collection. It runs on the developer's own machine (stdio), with that user's own PAT or account, so the AI client never has more rights than the user.

Microsoft's own Azure DevOps MCP server targets the cloud service and does not support on-premises Azure DevOps Server. This server fills that gap. It reads and writes, with safety controls (see [Safety](#safety)).

- 38 tools in 8 domains: core, work items, work, repos, pipelines, test plans, wiki, search.
- Tested on Azure DevOps Server 2022.2. The current Azure DevOps Server (25H2) uses the same REST API (api-version 7.0) and is expected to work. 2020 and older are not supported.
- PAT or NTLM authentication, internal certificate authorities, offline install.
- No telemetry. See [SECURITY.md](SECURITY.md) and [PRIVACY.md](PRIVACY.md).

## Quick start

You need your collection URL, for example `https://ado.example.local/DefaultCollection`, and a personal access token (see [Authentication](#authentication)).

### VS Code

Install the extension **JR DevTools: MCP Server for Azure DevOps Server** ([Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=jr-devtools.ado-server-mcp)). It bundles the server and starts it with `node` from your PATH (Node 22 or newer; set `adoServerMcp.nodePath` to use another one). If `node` is not on the PATH VS Code sees, the extension also tries the standard install folder and otherwise shows what is missing. Set the collection URL and PAT in the extension settings; the PAT is kept in VS Code SecretStorage. The server gets it at startup from the extension over a local channel (a named pipe or a user-only socket, with a random key kept in SecretStorage), so it never appears in a settings or MCP configuration file.

### Claude Code

```sh
claude mcp add ado-server \
  --env ADO_MCP_PAT=<your-pat> \
  -- npx -y @jr-devtools/ado-server-mcp --url https://ado.example.local/DefaultCollection
```

Needs Node 22 or newer.

### Claude Desktop

Download the `.mcpb` bundle from the [latest release](https://github.com/jr-devtools/ado-server-mcp/releases/latest) and open it. Claude Desktop asks for the URL and PAT. It runs the server with its built-in Node, so no separate Node install is needed.

### GitHub Copilot CLI and other MCP clients

Any client that starts stdio servers works. Example `mcp.json` (VS Code style):

```json
{
  "servers": {
    "ado-server": {
      "command": "npx",
      "args": ["-y", "@jr-devtools/ado-server-mcp", "--url", "https://ado.example.local/DefaultCollection"],
      "env": { "ADO_MCP_PAT": "<your-pat>" }
    }
  }
}
```

Some clients use `mcpServers` instead of `servers`; the content is the same. Prefer your client's secret or input-variable support over a literal PAT in a file.

### Offline install

For servers without internet or npm access, the [latest release](https://github.com/jr-devtools/ado-server-mcp/releases/latest) has an `-offline.zip` containing an npm tarball that includes its dependencies, the `.vsix` and the `.mcpb`. Install the tarball with `npm install -g ./jr-devtools-ado-server-mcp-<version>.tgz`, then run `ado-server-mcp --url ...`. Pro licences are verified offline.

## Authentication

**PAT (recommended).** Set `ADO_MCP_PAT`. Create the token with the minimum scopes for the domains you use:

| Domain | PAT scope |
|---|---|
| Work items, work | Work Items: Read & write |
| Repos | Code: Read & write |
| Pipelines | Build: Read & execute |
| Test plans | Test Management: Read & write |
| Wiki | Wiki: Read & write |
| Core | Project and Team: Read |
| Looking up users (assign, PR reviewers) | Identity: Read (under "Show all scopes") |

For a read-only setup, choose the Read variants and start the server with `--read-only`.

**NTLM (option).** Set `ADO_MCP_USERNAME` (`DOMAIN\user` or `user@domain`) and `ADO_MCP_PASSWORD`, optionally `ADO_MCP_DOMAIN`, and use `--auth ntlm`. NTLMv2 is implemented in the server and works from Linux too. Kerberos/Negotiate, IIS Extended Protection and SSPI with the logged-in Windows account are not supported in this version.

### Internal certificate authority

If your server uses a certificate from an internal CA, give Node the CA. Any one of:

- `--ca-file <path-to-ca.pem>` (or `ADO_MCP_CA_FILE`)
- `NODE_EXTRA_CA_CERTS=<path-to-ca.pem>` in the environment
- `--use-system-ca` to also trust the operating system store (Node 22.15 or newer)

Certificate verification is never turned off.

## Options

| Option | Environment | Description |
|---|---|---|
| `--url <url>` | `ADO_MCP_URL` | Collection URL. Required. |
| `--auth <pat\|ntlm>` | | Default `pat` when `ADO_MCP_PAT` is set, otherwise `ntlm`. |
| | `ADO_MCP_PAT` | Personal access token. |
| | `ADO_MCP_USERNAME`, `ADO_MCP_PASSWORD`, `ADO_MCP_DOMAIN` | NTLM credentials. |
| `--ca-file <path>` | `ADO_MCP_CA_FILE` | Extra trusted CA certificates (PEM). |
| `--use-system-ca` | | Also trust the OS certificate store (Node 22.15+). |
| `--projects <A,B>` | `ADO_MCP_PROJECTS` | Only allow these projects. |
| `--domains <list>` | | Only load these domains: `core,wit,work,repos,pipelines,testplan,wiki,search`. |
| `--read-only` | | Do not load any write tools. |
| `--allow-write <list>` | | Only load write tools for these domains. Default: all loaded domains. |
| `--enable-destructive` | | Also load delete, vote and complete actions (Pro or trial, always asks to confirm). |
| `--max-batch <n>` | | Max work items per batch write. Default 50, maximum 500. |
| `--confirm-writes <all\|batch>` | | `all` (default): every write shows a preview and needs a confirm token. `batch`: only writes touching more than one item, destructive actions, and the batch tools (`wit_bulk_update`, `wit_template_apply`, `add_child`), which always ask. |
| `--policy <path>` | `ADO_MCP_POLICY` | Extra policy file (JSON). It can only add restrictions: the machine policy (`/etc/ado-server-mcp/policy.json`, or `C:\ProgramData\JR DevTools\ado-server-mcp\policy.json` and the registry on Windows) and the collection policy always apply too. |
| `--audit-log <path>` | `ADO_MCP_AUDIT_LOG` | Append one JSON line per write action (Pro or trial). |
| `--license <path\|key>` | `ADO_MCP_LICENSE` | Pro licence file or key. |
| `--data-dir <path>` | `ADO_MCP_DATA_DIR` | Where usage, trial and licence files are kept. Default `~/.jr-devtools/ado-server-mcp`. |
| `--help` | | Show help. |

## Tools

Tool names and the `action` pattern follow Microsoft's Azure DevOps MCP server, so existing prompts keep working. Write tools are not loaded with `--read-only`. Tools marked * contain destructive actions that need `--enable-destructive`.

| Tool | Actions | Type |
|---|---|---|
| `core_list_projects` | list projects | read |
| `core_list_project_teams` | list teams of a project | read |
| `core_get_identity_ids` | look up identity IDs | read |
| `wit_work_item` | get, get_batch, list_comments, my, list_revisions, list_for_iteration, get_type | read |
| `wit_query` | get, get_results, wiql | read |
| `wit_work_item_attachment` | download an attachment | read |
| `wit_work_item_write` * | create, update, update_batch, add_child, delete | write |
| `wit_work_item_comment_write` | add, update | write |
| `wit_work_item_link_write` | link, unlink, link_to_pull_request, add_artifact_link | write |
| `work` | list_iterations, list_team_iterations, get_team_settings, get_team_capacity, get_iteration_capacities | read |
| `work_iteration_write` | create, assign | write |
| `repo_repository` | get, list | read |
| `repo_pull_request` | get, list, list_by_commits | read |
| `repo_pull_request_org` | my active pull requests across the collection | read |
| `repo_pull_request_thread` | list, list_comments | read |
| `repo_branch` | get, list, list_mine | read |
| `repo_file` | get_content, list_directory | read |
| `repo_search_commits` | search commits | read |
| `repo_pull_request_write` * | create, update, update_reviewers, vote | write |
| `repo_pull_request_thread_write` | create, reply, update, update_status | write |
| `repo_create_branch` | create a branch | write |
| `pipelines_build` | list, get_status, get_changes | read |
| `pipelines_build_log` | list, get_content | read |
| `pipelines_definition` | list, list_revisions | read |
| `pipelines_run` | get, list | read |
| `pipelines_artifact` | list, download | read |
| `pipelines_write` | run_pipeline | write |
| `testplan` | list_plans, list_suites, list_cases | read |
| `testplan_show_test_results_from_build_id` | test results of a build | read |
| `testplan_test_plan_write` | create | write |
| `testplan_test_suite_write` | create, add_test_cases | write |
| `testplan_test_case_write` | create, update_steps | write |
| `wiki` | list_wikis, get_wiki, list_pages, get_page, get_page_content | read |
| `wiki_upsert_page` | create or update a page | write |
| `search_code`, `search_wiki`, `search_workitem` | search (needs the Search extension on your server) | read |
| `wit_bulk_update` * | change many work items by WIQL or IDs: set, addTags, removeTags, state, assignedTo, iterationPath, areaPath, linkTo (preview, undoable) | write |
| `wit_wiql_helper` | fields, types, validate | read |
| `wit_wiql_save` * | save a query in Shared Queries or My Queries (preview first) | write |
| `wit_template` (Pro) | list the templates | read |
| `wit_template_apply` (Pro) * | create a parent with linked children from a template (preview, undoable) | write |
| `report` | sprint_status (free); blockers, cycle_time, pr_wait_time, release_notes, standup (Pro) | read |
| `ado_undo` | list the journal; undo a work item change after a preview | write |
| `ado_server_status` | plan, usage, connection and policy status | read |

Work item delete, pull request vote and completing or autocompleting a pull request are the destructive actions.

Not included: cloud-only features and a few Microsoft tools (backlog, capacity write, file write, pipeline create/update).

## Safety

- **Own permissions.** The server can do what the PAT or account can do, nothing more.
- **Read-only and per-domain writes.** `--read-only`, or `--allow-write wit,repos`.
- **Project allowlist.** `--projects A,B` restricts every call, including collection-wide ones, to those projects.
- **Previews and confirm tokens.** By default (`--confirm-writes all`) every write first returns a preview (old and new values where possible) and a one-time confirm token. The change only runs when the same arguments come back with that token within 10 minutes. A token cannot be reused and does not work for different arguments. With `--confirm-writes batch` only writes that touch more than one item ask; the batch tools (`wit_bulk_update`, `wit_template_apply`, `add_child`) and destructive actions always ask, because the caller cannot know in advance how many items will change. Batches are capped by `--max-batch` (or a policy `maxBatch`): the cap limits how many items one confirmation can change, not the total. When a request is larger, the assistant is told to ask the user before splitting it, and every batch gets its own preview. `ado_server_status` and the error show where the limit comes from.
- **Undo.** Work item changes made through this server (field updates, batches, created items, links, comments) are kept in a local journal (30 days). `ado_undo` reverses them after a preview, and refuses when someone else changed the item in the meantime. Pull requests, branches, pipeline runs, wiki pages and test plans cannot be undone.
- **Policy.** An administrator can set `readOnly`, `allowWrite`, `projects`, `maxBatch`, `confirmWrites`, `deniedFields`, `deniedActions`, `enableDestructive`, `audit.path`, `templates`, `undoRetentionDays` and `requireCollectionPolicy` in a JSON policy. Policies are optional: without any, nothing changes. There are three sources, all optional and all applied together; the most restrictive setting wins, so a user can add restrictions but never remove one:
  1. **Machine policy** (managed, admin-only location): `/etc/ado-server-mcp/policy.json`, or on Windows `C:\ProgramData\JR DevTools\ado-server-mcp\policy.json` (fixed path; a user-level `ProgramData` variable is ignored) and the registry key `HKLM\SOFTWARE\Policies\JR DevTools\ado-server-mcp` (values `PolicyFile` and `PolicyJson`, set by Group Policy or Intune with the template in [packages/admx](packages/admx)).
  2. **User policy**: `--policy <path>` or `ADO_MCP_POLICY`. It is merged on top of the machine policy and does not replace it.
  3. **Collection policy**, for organisations without endpoint management: a Git repository named `ado-server-mcp-policy` (any project) with a `/policy.json` on its default branch. Restrict who can push to that repository, and make sure every user can read it: a user who cannot see the repository gets no collection policy (use `requireCollectionPolicy` to make that a startup error). A machine policy can pin the location with `"collectionPolicy": { "project": "Admin", "repository": "mcp-policy" }` (both optional; default any project and the name above). Then only that project counts, so a same-named repository elsewhere is ignored, and the collection policy becomes required. `collectionPolicy` is refused in a user or collection policy. If several projects have a repository with that name (Contributors can create repositories by default), all of them apply; a collection policy can only add restrictions, so an extra one cannot loosen yours, but it can tighten it: pin the project to rule that out. A collection policy cannot set `audit.path` or `undoRetentionDays` (they would choose files on the user's machine). Without a pinned location (and without `requireCollectionPolicy`), a repository whose `/policy.json` is missing or invalid is skipped with a warning (on startup and in `ado_server_status`), so a stray repository cannot stop the server for everyone; once the location is pinned or the policy is required, a missing or invalid policy stops the server. A policy that cannot be fetched because Azure DevOps fails (5xx, network) always stops the server. In central mode with `ADO_MCP_SERVICE_PAT`, the collection policy is read with the service account, so it applies to every session even when a user cannot read the repository.

  Set `"requireCollectionPolicy": true` in a machine or user policy to refuse to start when the collection has no such repository. An invalid or unreadable policy always stops the server from starting. `deniedFields` and `deniedActions` are combined; the first source that sets `audit.path` or `undoRetentionDays` wins (machine, then user, then collection); templates are combined (the earlier source wins on a duplicate name). `ado_server_status` shows which policies are active.

  The policy limits what goes through this server. A user's own Azure DevOps permissions and PAT scopes remain the final boundary, and nothing stops someone from using another tool. Combine the policy with the MCP server allowlist of VS Code / Copilot / Claude Code to make sure this server is the one in use.
- **Audit log (Pro).** One JSON line per write action, also for failures: time, user, tool, action, project, ids and field names. Never field values, the PAT or passwords.
- **Destructive actions are off by default.** Deleting, voting and completing pull requests need `--enable-destructive` and a Pro licence or trial, and always ask for confirmation. An AI that approves its own pull request would bypass your review rules, and text in a work item can try to steer an agent that way.
- **Untrusted content.** Text from work items, pull requests and wikis is wrapped and marked as untrusted data to limit prompt injection.
- **Output truncation.** One tool call returns at most 60,000 characters; logs and diffs are shortened.
- **No secrets in logs.** The PAT is never logged.

More in [SECURITY.md](SECURITY.md).

## Plans

| | Free | Trial | Pro |
|---|---|---|---|
| Tools | all | all | all |
| Reads | unlimited | unlimited | unlimited |
| Writes | 25 write actions per user per month (a batch of 10 counts as 10) | unlimited | unlimited |
| Destructive opt-in tools | no | yes | yes |
| Undo | latest action only | any action in the journal | any action in the journal |
| Policy audit log | no | yes | yes |
| Bulk update, WIQL helper, report `sprint_status` | yes (bulk counts per item) | yes | yes |
| Templates, reports `blockers`, `cycle_time`, `pr_wait_time`, `release_notes`, `standup` | no | yes | yes |
| Offline licence | no | no | yes |

- **Free:** no registration. The counter is kept locally per user.
- **Trial:** 14 days with everything from Pro. It starts automatically at your first write action or your first use of a Pro-only feature (templates, Pro reports, undo history).
- **Pro:** per collection, same features in every tier. Only the number of users differs.

| Tier | Users | Per year |
|---|---|---|
| Team | up to 25 | $290 |
| Business | up to 100 | $690 |
| Enterprise | unlimited | $1,490 |

Buy a licence at <https://jr-devtools.com/azure-devops-server-mcp/pricing/>.

### Activation

```sh
npx -y @jr-devtools/ado-server-mcp activate --key <your-key> --url https://ado.example.local/DefaultCollection
```

`activate` saves a licence file, bound to your collection, in the data directory. The file is verified offline from then on. Alternatively set `ADO_MCP_LICENSE` (or `--license`) to the licence file path or its contents. Administrators can roll this out like any other setting (GPO, Intune, shared config).

### Central licence (one activation for every user)

A licence is per collection, so it can be given to everybody at once instead of running `activate` on every machine. Run `ado-server-mcp activate --key <your-key> --url <collection-url> --output license.lic` once, then either

- commit the file as `license.lic` to the repository `ado-server-mcp-policy`, next to `policy.json`, or
- put the licence text in the machine policy (or any policy file) as `"license": "<licence>"`.

The licence is not a secret (the key is never in it) and cannot be forged. If several licences are found (`--license`, `<data-dir>/license.lic`, policies, policy repository), the valid one that runs longest is used.

A licence is valid for the paid period plus a grace period of 14 days. After that the free plan applies (reads keep working, 25 write actions per user per month). Renew once per period: run `activate` again and replace `license.lic`. `ado-server-mcp status` shows where the licence came from and warns 30 days before it ends.

`activate` contacts `licenses.jr-devtools.com` once. Behind a corporate proxy set `HTTPS_PROXY` (and optionally `NO_PROXY`) before running it, for example `HTTPS_PROXY=http://proxy.example.local:8080`. An internal CA for the proxy or server is read from `--ca-file`, `--use-system-ca` or `NODE_EXTRA_CA_CERTS`.

## Central server (Pro)

One shared server for a team, over Streamable HTTP:

```
export ADO_MCP_SERVICE_PAT=...   # optional: read-only sessions without a user PAT
ado-server-mcp serve --url https://ado.example.local/DefaultCollection --port 8080 \
  --tls-cert server.pem --tls-key server.key --policy /etc/ado-server-mcp/policy.json
```

Each user sends their own PAT in `Authorization: Bearer <PAT>` (or `X-ADO-PAT`). It is used for that session only and
never stored or logged; every session has its own connection, limits and audit identity. Without a user PAT a session
is only accepted when `ADO_MCP_SERVICE_PAT` is set, and then it is read-only. Options: `--port` (8080), `--host`
(127.0.0.1), `--tls-cert`/`--tls-key`, `--allowed-origins` (browser origins; requests without an Origin header are
allowed). `GET /healthz` returns `ok`; the MCP endpoint is `/mcp`. Sessions expire after 30 minutes idle; at most 500
sessions are open at once. Needs a Pro licence for the collection (or the trial). Use https (or a TLS-terminating
reverse proxy) when the server is reachable from other machines: the server warns at startup when it listens on a
non-loopback address without TLS.

VS Code (`.vscode/mcp.json`):

```json
{
  "inputs": [{ "id": "ado-pat", "type": "promptString", "description": "Azure DevOps PAT", "password": true }],
  "servers": {
    "ado-server": { "type": "http", "url": "https://mcp.example.local:8080/mcp", "headers": { "Authorization": "Bearer ${input:ado-pat}" } }
  }
}
```

Claude Code:

```
claude mcp add --transport http ado-server https://mcp.example.local:8080/mcp --header "Authorization: Bearer <PAT>"
```

Claude Desktop and claude.ai connectors expect OAuth, which central mode does not offer yet, so it targets VS Code and
command-line clients for now.

## Support

- GitHub issues: <https://github.com/JeroenRe/jr-devtools-feedback/issues> with the label `ado-server-mcp`. Issues are public.
- Email: <support@jr-devtools.com>. Use email for anything that includes internal server names or customer data.

Security reports: see [SECURITY.md](SECURITY.md).

## Attribution and licence

Tool names and action names follow Microsoft's MIT-licensed [azure-devops-mcp](https://github.com/microsoft/azure-devops-mcp). The code is our own. Source-available under the terms in [LICENSE.md](LICENSE.md) (not an OSI open-source licence). Third-party notices are listed there.
