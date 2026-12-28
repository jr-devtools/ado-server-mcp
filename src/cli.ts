import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AdoClient, buildCa } from "./client.js";
import { postJson } from "./http-post.js";
import { applyCollectionPolicy } from "./collection-policy.js";
import { loadConfig, type Config } from "./config.js";
import { Guard } from "./guard.js";
import { LICENSE_PUBLIC_KEYS, licenseFilePath, verifyLicense } from "./licensing/license.js";
import { statusReport } from "./status.js";
import { VERSION } from "./version.js";

export const DEFAULT_LICENSE_API = "https://licenses.jr-devtools.com/v1/offline-license";

export const SUBCOMMANDS = ["activate", "status"] as const;

export interface CliOptions {
  /** Licence public keys (SPKI PEM). Production uses the built-in keys; tests inject their own. */
  keys?: string[];
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface CliResult {
  code: number;
  out: string;
}

export const activateHelp = `Usage: ado-server-mcp activate --key <licence-key> --url <collection-url> [options]

Exchanges a licence key for an offline licence bound to the collection and stores it in
<data-dir>/license.lic. Uses the same connection options and environment variables as the server
(--url, --auth, --ca-file, --use-system-ca, --data-dir; ADO_MCP_PAT or ADO_MCP_USERNAME/ADO_MCP_PASSWORD).
The licence key can also be given as env ADO_MCP_LICENSE_KEY.

  --output <path>   Write the licence to this file instead of <data-dir>/license.lic. The licence is not a
                    secret (the key is never in it), so it can be committed as license.lic to the repository
                    ado-server-mcp-policy to give every user Pro.

Also: ado-server-mcp status    Show connection, plan and usage without starting the MCP server.
`;

export const statusHelp = `Usage: ado-server-mcp status --url <collection-url> [options]

Shows the connection, plan and usage without starting the MCP server. Uses the same connection options and
environment variables as the server (--url, --auth, --ca-file, --use-system-ca, --data-dir).

See also: ado-server-mcp activate --help
`;

/** Runs a subcommand. Returns the process exit code and the text to print. Never prints secrets. */
export async function runSubcommand(cmd: string, argv: string[], opts: CliOptions = {}): Promise<CliResult> {
  const env = opts.env ?? process.env;
  let key: string | undefined;
  let output: string | undefined;
  let rest = argv;
  if (cmd === "activate") {
    // --key is specific to activate: take it out before the shared option parser (which is strict).
    const parsed = parseArgs({ args: argv, options: { key: { type: "string" } }, strict: false });
    key = typeof parsed.values.key === "string" ? parsed.values.key : undefined;
    rest = stripOption(argv, "key");
    const parsedOut = parseArgs({ args: argv, options: { output: { type: "string" } }, strict: false });
    output = typeof parsedOut.values.output === "string" ? parsedOut.values.output : undefined;
    rest = stripOption(rest, "output");
  }
  let config: Config | "help";
  try {
    config = loadConfig(rest, env);
  } catch (err) {
    return { code: 2, out: `ado-server-mcp ${cmd}: ${(err as Error).message}` };
  }
  if (config === "help") return { code: 0, out: cmd === "status" ? statusHelp : activateHelp };
  const client = new AdoClient(config);
  try {
    return cmd === "status" ? await runStatus(config, client) : await runActivate(config, client, key ?? env.ADO_MCP_LICENSE_KEY, opts, output);
  } finally {
    client.close();
  }
}

function stripOption(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === `--${name}`) {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) i++;
    }
    else if (!a.startsWith(`--${name}=`)) out.push(a);
  }
  return out;
}

async function runStatus(config: Config, client: AdoClient): Promise<CliResult> {
  try {
    config = await applyCollectionPolicy(config, client);
  } catch (err) {
    return { code: 2, out: `ado-server-mcp status: ${(err as Error).message}` };
  }
  const guard = new Guard(config, client);
  const r = await statusReport(config, guard);
  return { code: r.error ? 1 : 0, out: r.text };
}

async function runActivate(config: Config, client: AdoClient, key: string | undefined, opts: CliOptions, output?: string): Promise<CliResult> {
  const fail = (msg: string): CliResult => ({ code: 1, out: `Activation failed: ${msg}` });
  if (!key?.trim()) return { code: 2, out: "ado-server-mcp activate: missing licence key. Pass --key <licence-key>.\n\n" + activateHelp };
  const env = opts.env ?? process.env;
  const guard = new Guard(config, client);
  let collectionId: string;
  try {
    collectionId = (await guard.connectionInfo()).instanceId;
  } catch (err) {
    return fail(`cannot read the collection id from ${config.collectionUrl}: ${(err as Error).message}`);
  }
  if (!collectionId) return fail("the server did not return a collection id (instanceId).");

  const api = env.ADO_MCP_LICENSE_API || DEFAULT_LICENSE_API;
  let token: string;
  try {
    const res = await postJson(api, JSON.stringify({ license_key: key.trim(), collection_id: collectionId, app_version: VERSION }), {
      env,
      ca: buildCa(config),
      headers: { "user-agent": `ado-server-mcp/${VERSION}` },
      timeoutMs: 30_000,
    });
    let json: any;
    try {
      json = JSON.parse(res.body);
    } catch {
      json = undefined;
    }
    if (res.status < 200 || res.status >= 300) return fail(typeof json?.error === "string" ? json.error : `licence service answered HTTP ${res.status}.`);
    if (typeof json?.license !== "string" || !json.license) return fail("the licence service sent an unexpected answer.");
    token = json.license.trim();
  } catch (err) {
    return fail(`cannot reach the licence service (${(err as Error).message}). Check the network. A proxy is read from HTTPS_PROXY/HTTP_PROXY (NO_PROXY is honoured); an internal CA from --ca-file or --use-system-ca.`);
  }

  const check = verifyLicense(token, collectionId, opts.now ?? new Date(), opts.keys ?? LICENSE_PUBLIC_KEYS);
  if (!check.ok) return fail(`the received licence was rejected: ${check.reason}`);

  const file = output ? resolve(output) : licenseFilePath(config.dataDir);
  try {
    mkdirSync(dirname(file), { recursive: true, ...(output ? {} : { mode: 0o700 }) });
    const tmp = file + ".tmp";
    writeFileSync(tmp, token + "\n", output ? {} : { mode: 0o600 });
    if (!output) chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    return fail(`cannot write ${file}: ${(err as Error).message}`);
  }
  const p = check.payload;
  return {
    code: 0,
    out: `Licence activated: ${p.tier}, valid until ${p.expiresAt.slice(0, 10)}${p.customer ? `, customer ${p.customer}` : ""}.\nCollection ${collectionId}. Saved to ${file}.\n` +
      `To give every user Pro: commit this file as license.lic to the repository ado-server-mcp-policy (next to policy.json), or put it in the machine policy as "license".`,
  };
}
