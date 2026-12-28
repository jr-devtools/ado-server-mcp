# Privacy

MCP Server for Azure DevOps Server by JR DevTools (Jeroen Reinink, the Netherlands).

- **No telemetry.** The server does not send usage data, crash reports or analytics to us.
- **Local files.** Trial start, monthly write counts, the licence file (unless it is supplied centrally through the policy repository or a policy) and the undo journal (previous values of work item fields changed through the server, kept 30 days) are stored on your machine in the data directory (default `~/.jr-devtools/ado-server-mcp`). They never leave it.
- **Your Azure DevOps data.** It goes to your own collection and, via your AI client, to the model that client uses. It never goes to us. See [SECURITY.md](SECURITY.md).
- **Activation.** Only when you run `ado-server-mcp activate`, the server sends to `licenses.jr-devtools.com`: the licence key, the collection instance ID (a GUID from your server, not its name or URL) and the app version. In return it receives the signed licence file. Your IP address is visible to the server, as with any request.
- **Retention.** We keep the licence key, the collection ID it is bound to and the activation date for as long as the licence is valid plus the period required for accounting. Purchase data is handled by our payment provider and the invoice administration.
- **Your rights.** Ask for access, correction or deletion at <support@jr-devtools.com>.
