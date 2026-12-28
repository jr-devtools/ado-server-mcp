#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { helpText, loadConfig, plainHttpWarning } from "./config.js";
import { runSubcommand, SUBCOMMANDS } from "./cli.js";
import { runServe, serveHelp } from "./http-server.js";
import { AdoClient } from "./client.js";
import { applyCollectionPolicy } from "./collection-policy.js";
import { createServer } from "./server.js";
import { loadSecretFromIpc } from "./secret-ipc.js";

async function main() {
  const cmd = process.argv[2];
  if ((SUBCOMMANDS as readonly string[]).includes(cmd)) {
    const result = await runSubcommand(cmd, process.argv.slice(3));
    (result.code === 0 ? process.stdout : process.stderr).write(result.out + "\n");
    process.exit(result.code);
  }
  if (cmd === "serve") {
    try {
      await runServe(process.argv.slice(3));
    } catch (err) {
      console.error(`ado-server-mcp serve: ${(err as Error).message}\n\nRun with --help for options.`);
      process.exit(2);
    }
    return;
  }
  let config;
  try {
    await loadSecretFromIpc();
    config = loadConfig(process.argv.slice(2));
  } catch (err) {
    console.error(`ado-server-mcp: ${(err as Error).message}\n\nRun with --help for options.`);
    process.exit(2);
  }
  if (config === "help") {
    console.error(helpText + serveHelp);
    return;
  }
  const client = new AdoClient(config);
  try {
    config = await applyCollectionPolicy(config, client);
  } catch (err) {
    client.close();
    console.error(`ado-server-mcp: ${(err as Error).message}`);
    process.exit(2);
  }
  for (const w of config.policyWarnings ?? []) console.error(`ado-server-mcp: warning: ${w}`);
  const httpWarning = plainHttpWarning(config.collectionUrl);
  if (httpWarning) console.error(`ado-server-mcp: warning: ${httpWarning}`);
  const { server, tools } = createServer(config, { client });
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel: log to stderr only, and never the PAT or password.
  console.error(`ado-server-mcp: ${tools.length} tools loaded for ${config.collectionUrl} (auth: ${config.auth.kind})`);
}

main().catch((err) => {
  console.error("ado-server-mcp: fatal:", err?.message ?? err);
  process.exit(1);
});
