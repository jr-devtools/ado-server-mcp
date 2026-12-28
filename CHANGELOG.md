# Changelog

## 0.1.0 (2026-12-28)

First version.

- MCP server for Azure DevOps Server 2022.2 and 25H2 (REST api-version 7.0), stdio.
- 38 tools in 8 domains (core, wit, work, repos, pipelines, testplan, wiki, search) plus `ado_server_status`; names and actions follow Microsoft's azure-devops-mcp.
- Authentication with PAT or NTLMv2; internal CA support (`--ca-file`, `NODE_EXTRA_CA_CERTS`, `--use-system-ca`); a warning on startup and in status when an `http://` collection URL sends credentials unencrypted.
- `.mcpb`: optional fields left empty in Claude Desktop count as not set.
- The batch limit names its source (policy or `--max-batch`) in status and errors; the assistant asks the user before splitting a larger request.
- VS Code extension: checks that Node 22+ can be started (also from the standard install folder) and shows a clear message with a link to the setting otherwise.
- VS Code extension: hands the token to the server over a local channel with a random key, so it also works when Copilot starts the server itself (VS Code 1.151+ agent host).
- Safety: `--read-only`, `--allow-write`, `--projects`, preview and confirm tokens for batch writes, destructive actions opt-in, untrusted-content wrapping, output truncation.
- Plans: Free (25 write actions per user per month), 14-day trial from the first write, Pro per collection with offline Ed25519 licence bound to the collection.
- Packaging: npm, VS Code extension, `.mcpb` bundle, offline zip.
- Hardening before release: licence payload shape check, denied fields only accept reference names, session limit and plain-HTTP warning in central mode, private file modes for the data directory, zod 4 (fixes GHSA-mrhx-c7xc-m3w5).
- Managed policy: machine policy (file, plus registry/ADMX on Windows), user `--policy` and a collection policy repository `ado-server-mcp-policy` are all applied and merged, the most restrictive setting wins; `requireCollectionPolicy`; the machine policy can pin the collection policy location (`collectionPolicy`).
- Fixes from the lab test: removing tags (bulk and undo) uses `replace` on Server 2022, `report release_notes` between commits, a broken unpinned collection policy repository is skipped with a warning.
- Central licence: the Pro licence can come from `license.lic` in the policy repository `ado-server-mcp-policy` or from the policy key `license`, so users no longer activate one by one; `activate --output <path>`. A licence is valid until the end of the paid period plus 14 days grace; after that the free plan applies. `status` shows the source and warns 30 days before expiry.
- Fixes from the acceptance test: undo of an added link (the server adds the project id to the link URL), offline install (the tarball in the offline zip bundles its dependencies; packaging no longer needs a `zip` binary), a clear message when Search is installed but not configured, failed bulk items no longer count toward the free limit.
- Checks before the preview: work item creates and updates (single, batch, bulk, children, templates, test cases) are validated by the server (`validateOnly`) before a preview is shown, as are link targets, comment targets, existing and source branches, iteration names and dates, query names and WIQL, wikis, pipelines, votes on draft pull requests, pull request source and target branches, test plan iterations, pipeline run branches (Azure Repos Git, exact name), pull request threads before a reply, test suites, and bare team macros in saved queries. A request the server would refuse fails before the user is asked to confirm it. The free-limit check also runs before the preview.
- `wit_bulk_update`, `wit_template_apply` and `add_child` always show a preview, also with `--confirm-writes batch`.
- NTLM: the handshake runs once per connection instead of once per request (IIS keeps the connection authenticated); a 401 that asks for a new login falls back to a full handshake. A 401 with a server message (no access) shows that message.
- Smaller fixes: a confirm token stays valid after a call with other arguments; clearer messages for a changed selection, a missing `--license` file and a failed repository listing; `_links`, avatar URLs and identity descriptors are left out of tool output; the undo journal has no empty `action` for tools without one.
- Project: ESLint, CI (Node 22/24/26: lint, typecheck, tests with coverage floor, build, audit), Dependabot, CONTRIBUTING.md.
