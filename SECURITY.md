# Security

## What the server does

MCP Server for Azure DevOps Server runs locally on the user's machine and talks to the REST API of one Azure DevOps Server collection.

- **Reads:** projects, teams, work items, queries, repositories, pull requests, files, commits, builds and logs, test plans, wikis and search results, as requested by the AI client.
- **Writes:** work items, comments, links, iterations, pull requests, threads, branches, pipeline runs, test plans, suites, test cases and wiki pages, only when write tools are loaded and the policy allows it.
- It runs with the permissions of the PAT or account you give it. It cannot do more than that user can.
- Writes can be turned off (`--read-only`), limited per domain (`--allow-write`) and limited to projects (`--projects`). Destructive actions (delete, vote, complete a pull request) are off unless an administrator passes `--enable-destructive`, and always ask for confirmation.

## No telemetry

The server sends no usage data, crash reports or analytics. Its only outbound connections are:

1. Your Azure DevOps Server collection.
2. `licenses.jr-devtools.com`, only when you run `ado-server-mcp activate`. See [PRIVACY.md](PRIVACY.md).

Licence checks at runtime are offline.

## Local files

Kept in the data directory (default `~/.jr-devtools/ado-server-mcp`, set with `--data-dir` or `ADO_MCP_DATA_DIR`):

- `usage.json`: trial start date and write-action counts per month.
- `license.lic`: the licence file, if you activated a Pro licence. A licence can also be supplied centrally: as `license.lic` in the policy repository `ado-server-mcp-policy`, or as the `license` key in a policy. It is a signed token, not a secret.
- `journal.jsonl` (central mode: `journals/<hash>.jsonl`, one per user): the undo journal. It holds the **previous
  values** of work item fields changed through the server, so it contains Azure DevOps content. Entries are removed
  after 30 days (policy `undoRetentionDays`).

The audit log, when enabled (`--audit-log` or policy `audit.path`), holds user names, tools, ids and field names, never
field values. None of these files contain your PAT or password. Files are created readable by your user only (mode 600,
data directory 700 on Linux and macOS).

## Secrets

The PAT or NTLM password is read from environment variables (or VS Code SecretStorage for the extension, handed to the server over a local channel protected by a random key) and sent only to your collection. It is never written to logs, tool output or files. Use a PAT with the minimum scopes and a short expiry.

VS Code extension: VS Code caches the server definition, including the channel path and key, in its own storage, so
the key is stable across sessions. The channel only answers while VS Code runs, only to the same OS user (named pipe,
or a Unix socket with mode 0600), and the server removes the key from its environment after use. A process running as
the same user that can read VS Code's storage could ask for the token while VS Code is open; such a process could
usually read VS Code's SecretStorage as well.

## Where your data goes

The server hands tool results to the AI client you use (for example GitHub Copilot or Claude), which sends them to its model. That is outside our control and we receive none of it. If sending work item or code content to a hosted model is a concern, use a local model.

## Prompt injection

Work items, pull requests and wikis can contain text written by anyone, including instructions aimed at an AI. Mitigations:

- Text from Azure DevOps Server is wrapped and marked as untrusted data.
- Large outputs (logs, diffs) are truncated.
- The policy (machine, user and collection policy, most restrictive wins) limits what goes through this server. A user's own Azure DevOps permissions and PAT scopes remain the final boundary; use the MCP server allowlist of your editor or agent to make sure this server is the one in use.
- Writes need explicit tool calls that follow the policy; batch writes need a preview and a one-time confirm token bound to the exact arguments.
- Delete, pull request vote and complete are off by default.
- Use read-only mode, project allowlists and a least-privilege PAT for the strongest protection. No mitigation is complete; review what your agent proposes to change.

## Reporting a vulnerability

Email <support@jr-devtools.com> with the subject "Security". Please do not open a public issue. Include the version, steps to reproduce and impact, but no real credentials or customer data. We aim to acknowledge within a few working days and will coordinate disclosure with you.
