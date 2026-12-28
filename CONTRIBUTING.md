# Contributing

Thanks for your interest. This project is **source-available** (see [LICENSE.md](LICENSE.md)), not open source: you can
read, audit and modify the code for internal use, but not redistribute it.

## Reporting bugs and requesting features

Open an issue at <https://github.com/JeroenRe/jr-devtools-feedback/issues> with the label `ado-server-mcp`. Include the
server version (`ado-server-mcp status`), your Azure DevOps Server version, the MCP client, and the steps to reproduce.
Never paste a PAT, password, internal host name or customer data; issues are public.

Security problems: do **not** open an issue, follow [SECURITY.md](SECURITY.md).

## Pull requests

Small fixes (typos, documentation, clear bugs) are welcome. For anything larger, open an issue first so we can agree on
the approach. By submitting a pull request you agree that JR DevTools may use, modify and distribute your contribution
under the project licence or any other licence.

## Development

Requires Node.js 22 or newer.

```
npm ci
npm run check          # lint, typecheck and tests
npm run test:coverage  # tests with a coverage report
npm run build
```

Ground rules for code changes:

- Tool and action names follow Microsoft's Azure DevOps MCP server, so existing prompts keep working.
- Every REST call sets an explicit `api-version` that exists on Azure DevOps Server 2022 (7.0 or 7.0-preview.N).
- Every write goes through `ctx.write(...)` (policy, quota, trial, licence) and shows a preview through
  `ctx.confirmWrite(...)` first.
- Never log or return secrets. Treat all text from Azure DevOps as untrusted data.
- Add or update tests in `test/` (they run against a fake server, no real Azure DevOps needed).
