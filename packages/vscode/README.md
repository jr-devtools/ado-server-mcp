# MCP Server for Azure DevOps Server

by [JR DevTools](https://jr-devtools.com). Let GitHub Copilot agent mode work with work items, pull requests, pipelines, test plans and wikis on your own **Azure DevOps Server** (on-premises): 2022.2 and 25H2.

> Not affiliated with, endorsed by or sponsored by Microsoft. "Azure DevOps" is a trademark of Microsoft, used here only to name the product this extension works with.

Microsoft's Azure DevOps MCP server targets the cloud service and does not support on-premises Azure DevOps Server. This extension fills that gap. It registers a [Model Context Protocol](https://modelcontextprotocol.io) server in VS Code, so Copilot can use it without a hand-written `mcp.json`.

- 38 tools in 8 domains: core, work items, work, repos, pipelines, test plans, wiki, search.
- Runs on your own machine with your own PAT or account, so Copilot never has more rights than you.
- PAT or NTLM authentication, internal certificate authorities.
- Every write first shows a preview and asks for confirmation. Work item changes can be undone.
- No telemetry.

## Requirements

- VS Code 1.101 or newer with GitHub Copilot (agent mode).
- Node.js 22 or newer. The extension starts the bundled server with `node` from your PATH, or from the standard install folder. Set `adoServerMcp.nodePath` to use another one.
- An Azure DevOps Server 2022.2 or newer collection. 2020 and older are not supported.

## Getting started

1. Open Settings and search for **ADO Server MCP**. Set **Collection URL**, for example `https://ado.example.local/DefaultCollection`.
2. Run **ADO Server MCP: Set Personal Access Token** from the Command Palette. The PAT is stored in VS Code SecretStorage, never in a settings or MCP configuration file. For NTLM, set **Authentication** to `ntlm`, fill in **NTLM Username** and run **ADO Server MCP: Set NTLM Password**.
3. Open Copilot Chat in agent mode. The server appears in the tools list as Azure DevOps Server. Ask, for example, "Show my active work items in project X" or "Summarise the open pull requests in repo Y".

PAT scopes: Work Items, Code, Build, Test Management, Wiki (Read & write, or Read for a read-only setup), Project and Team: Read, and Identity: Read for looking up users. See [Authentication](https://github.com/jr-devtools/ado-server-mcp#authentication).

## Settings

| Setting | What it does |
|---|---|
| `adoServerMcp.collectionUrl` | Collection URL. |
| `adoServerMcp.authentication` | `pat` or `ntlm`. |
| `adoServerMcp.ntlmUsername` | NTLM user name (`DOMAIN\user` or `user@domain`). |
| `adoServerMcp.projects` | Only allow these projects. Empty means all projects. |
| `adoServerMcp.readOnly` | Do not load any tool that changes data. |
| `adoServerMcp.allowWrite` | Only load write tools for these domains. |
| `adoServerMcp.caFile` | PEM file with extra trusted CA certificates (internal CA). |
| `adoServerMcp.useSystemCa` | Also trust the operating system certificate store (Node 22.15+). |
| `adoServerMcp.licenseFile` | Path to a Pro licence file. |
| `adoServerMcp.nodePath` | Node.js 22+ executable used to start the server. |

Administrators can enforce limits (read-only, project allowlist, denied fields and actions, batch size) with a machine, user or collection policy. See [Safety](https://github.com/jr-devtools/ado-server-mcp#safety).

## Free and Pro

The extension is free to install. All tools and unlimited reads are free, with 25 write actions per user per month. A 14-day trial with everything from Pro starts automatically at your first write action. Pro (per collection, from $290 a year) adds unlimited writes, full undo history, templates, extra reports, an audit log and offline licences. See [pricing](https://jr-devtools.com/azure-devops-server-mcp/pricing/).

## Other clients

The same server works with Claude Code, Claude Desktop, GitHub Copilot CLI and any other MCP client: `npx -y @jr-devtools/ado-server-mcp --url <collection-url>`. See the [full documentation](https://github.com/jr-devtools/ado-server-mcp#readme).

## Support

- GitHub issues: <https://github.com/JeroenRe/jr-devtools-feedback/issues> with the label `ado-server-mcp`. Issues are public.
- Email: <support@jr-devtools.com>. Use email for anything that includes internal server names or customer data.

Source-available under the terms in [LICENSE.md](https://github.com/jr-devtools/ado-server-mcp/blob/main/LICENSE.md).
