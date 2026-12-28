import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

const MIN_NODE_MAJOR = 22;

const PAT_KEY = "adoServerMcp.pat";
const NTLM_KEY = "adoServerMcp.ntlmPassword";
const CHANNEL_KEY = "adoServerMcp.channelKey";

/**
 * The server is started with `node` from PATH (setting adoServerMcp.nodePath), not process.execPath:
 * that is the Electron binary of VS Code, and VS Code's bundled Node is not exposed to extensions reliably.
 * Secrets live in SecretStorage. When VS Code lets the extension resolve the definition, the secret goes in as an
 * environment variable. Hosts that skip that step (the Copilot agent host in VS Code 1.151+) start the server from the
 * plain definition (or from VS Code's cache of it), so it also carries a local channel and a key
 * (ADO_MCP_SECRET_IPC/_NONCE) that the server uses to ask this extension for the secret. The secret itself never
 * appears in a definition, setting or file.
 */
export function activate(context: vscode.ExtensionContext): void {
  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(changed);

  /** The secret the server asked for (by its --auth), not what this window's settings say: windows can differ. */
  const getSecret = async (want: string) => {
    const ntlm = want === "ADO_MCP_PASSWORD";
    if (!ntlm && want !== "ADO_MCP_PAT") return undefined;
    const key = ntlm ? NTLM_KEY : PAT_KEY;
    if (!(await context.secrets.get(key))) await vscode.commands.executeCommand(ntlm ? "adoServerMcp.setNtlmPassword" : "adoServerMcp.setPat");
    const value = await context.secrets.get(key);
    return value ? { name: want, value } : undefined;
  };
  // Undefined when SecretStorage is unavailable (e.g. Linux without a keyring): then the server is still offered,
  // and the secret only reaches it when VS Code calls resolveMcpServerDefinition.
  const brokerReady: Promise<SecretBroker | undefined> = (async () => {
    let channelKey = await context.secrets.get(CHANNEL_KEY);
    if (!channelKey) {
      channelKey = randomBytes(32).toString("hex");
      await context.secrets.store(CHANNEL_KEY, channelKey);
    }
    const broker = startSecretBroker(channelKey, getSecret);
    context.subscriptions.push(broker);
    return broker;
  })().catch((err: Error) => {
    console.error(`ADO Server MCP: secret channel unavailable: ${err.message}`);
    return undefined;
  });

  const askSecret = (title: string, key: string) => async () => {
    const value = await vscode.window.showInputBox({ title, password: true, ignoreFocusOut: true });
    if (value === undefined) return;
    if (value) await context.secrets.store(key, value);
    else await context.secrets.delete(key);
    changed.fire();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("adoServerMcp.setPat", askSecret("Azure DevOps personal access token", PAT_KEY)),
    vscode.commands.registerCommand("adoServerMcp.setNtlmPassword", askSecret("NTLM password", NTLM_KEY)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("adoServerMcp")) changed.fire();
    }),
    context.secrets.onDidChange((e) => {
      if (e.key === PAT_KEY || e.key === NTLM_KEY) changed.fire();
    }),
    vscode.lm.registerMcpServerDefinitionProvider("adoServerMcp", {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: async () => {
        const cfg = vscode.workspace.getConfiguration("adoServerMcp");
        if (!cfg.get<string>("collectionUrl", "").trim()) return [];
        const def = definition(context, cfg);
        const node = await findNode(def.command);
        if ("command" in node) def.command = node.command;
        const broker = await brokerReady;
        if (broker) {
          broker.ensureListening();
          def.env = { ...def.env, ADO_MCP_SECRET_IPC: broker.path, ADO_MCP_SECRET_NONCE: broker.nonce };
        }
        return [def];
      },
      resolveMcpServerDefinition: async (server) => {
        const cfg = vscode.workspace.getConfiguration("adoServerMcp");
        if (!cfg.get<string>("collectionUrl", "").trim()) {
          void vscode.window.showWarningMessage("Set adoServerMcp.collectionUrl in Settings first.");
          return undefined;
        }
        const ntlm = cfg.get<string>("authentication", "pat") === "ntlm";
        if (ntlm && !cfg.get<string>("ntlmUsername", "").trim()) {
          void vscode.window.showWarningMessage("Set adoServerMcp.ntlmUsername in Settings first.");
          return undefined;
        }
        const key = ntlm ? NTLM_KEY : PAT_KEY;
        if (!(await context.secrets.get(key))) {
          const cmd = key === NTLM_KEY ? "adoServerMcp.setNtlmPassword" : "adoServerMcp.setPat";
          await vscode.commands.executeCommand(cmd);
          if (!(await context.secrets.get(key))) return undefined;
        }
        const node = await findNode(cfg.get<string>("nodePath", "node").trim() || "node");
        if ("problem" in node) {
          void vscode.window.showErrorMessage(node.problem, "Open Settings", "Download Node.js").then((choice) => {
            if (choice === "Open Settings") void vscode.commands.executeCommand("workbench.action.openSettings", "adoServerMcp.nodePath");
            if (choice === "Download Node.js") void vscode.env.openExternal(vscode.Uri.parse("https://nodejs.org/"));
          });
          return undefined;
        }
        const secret = (await context.secrets.get(key)) ?? "";
        // Update the definition VS Code passed in (the documented way); fall back to a fresh one if it is of another type.
        const fresh = definition(context, cfg, server.version);
        const target = server instanceof vscode.McpStdioServerDefinition ? server : fresh;
        target.command = node.command;
        target.args = fresh.args;
        target.env = { ...fresh.env, [ntlm ? "ADO_MCP_PASSWORD" : "ADO_MCP_PAT"]: secret };
        return target;
      },
    }),
  );
}

function definition(
  context: vscode.ExtensionContext,
  cfg: vscode.WorkspaceConfiguration,
  version?: string,
): vscode.McpStdioServerDefinition {
  const entry = path.join(context.extensionPath, "server", "dist", "index.js");
  const args = [entry, "--url", cfg.get<string>("collectionUrl", "").trim()];
  const ntlm = cfg.get<string>("authentication", "pat") === "ntlm";
  args.push("--auth", ntlm ? "ntlm" : "pat");
  if (cfg.get<boolean>("readOnly", false)) args.push("--read-only");
  const allowWrite = cfg.get<string[]>("allowWrite", []);
  if (allowWrite.length && !cfg.get<boolean>("readOnly", false)) args.push("--allow-write", allowWrite.join(","));
  const ca = cfg.get<string>("caFile", "").trim();
  if (ca) args.push("--ca-file", ca);
  if (cfg.get<boolean>("useSystemCa", false)) args.push("--use-system-ca");
  const lic = cfg.get<string>("licenseFile", "").trim();
  if (lic) args.push("--license", lic);

  const env: Record<string, string | number | null> = {};
  const projects = cfg.get<string[]>("projects", []);
  if (projects.length) env.ADO_MCP_PROJECTS = projects.join(",");
  if (ntlm) {
    env.ADO_MCP_USERNAME = cfg.get<string>("ntlmUsername", "");
  }
  const node = cfg.get<string>("nodePath", "node").trim() || "node";
  return new vscode.McpStdioServerDefinition("Azure DevOps Server", node, args, env, version ?? context.extension.packageJSON.version);
}

interface SecretBroker extends vscode.Disposable {
  readonly path: string;
  readonly nonce: string;
  /** Starts listening again when no VS Code window serves the channel (e.g. the window that did was closed). */
  ensureListening(): void;
}

/**
 * Local channel that hands the secret to a server started from this VS Code installation. Like VS Code's own Git
 * askpass channel: a named pipe (Windows) or a 0600 Unix socket. The key is random, kept in SecretStorage and stable
 * across sessions, because VS Code caches extension-provided server definitions (including their environment) and
 * may start a server from that cache before this extension is active. Another VS Code window may already serve the
 * same channel; then this one does not listen.
 */
function startSecretBroker(nonce: string, getSecret: (want: string) => Promise<{ name: string; value: string } | undefined>): SecretBroker {
  const id = createHash("sha256").update(nonce).digest("hex").slice(0, 24);
  const ipcPath = process.platform === "win32" ? `\\\\.\\pipe\\ado-server-mcp-${id}` : path.join(os.tmpdir(), `ado-server-mcp-${id}.sock`);
  const expected = Buffer.from(nonce);
  let listening = false;
  let starting = false;
  const server: Server = createServer((socket: Socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.setTimeout(150_000, () => socket.destroy());
    const reply = (msg: object) => socket.end(JSON.stringify(msg) + "\n");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > 4096) return socket.destroy();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      socket.removeAllListeners("data");
      let given: Buffer;
      let want: string;
      try {
        const req = JSON.parse(buf.slice(0, nl));
        given = Buffer.from(String(req.nonce ?? ""));
        want = String(req.want ?? "ADO_MCP_PAT");
      } catch {
        return socket.destroy();
      }
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply({ ok: false, error: "Invalid key." });
      getSecret(want).then(
        (secret) => reply(secret ? { ok: true, ...secret } : { ok: false, error: "No token set. Run 'ADO Server MCP: Set Personal Access Token' in VS Code." }),
        () => reply({ ok: false, error: "Could not read the token from VS Code." }),
      );
    });
    socket.on("error", () => socket.destroy());
  });
  server.on("listening", () => {
    listening = true;
    starting = false;
    if (process.platform !== "win32") {
      try {
        chmodSync(ipcPath, 0o600);
      } catch (err) {
        console.error(`ADO Server MCP: could not restrict the secret channel: ${(err as Error).message}`);
      }
    }
  });
  server.on("error", (err: NodeJS.ErrnoException) => {
    starting = false;
    if (err.code !== "EADDRINUSE") return console.error(`ADO Server MCP: secret channel failed: ${err.message}`);
    if (process.platform === "win32") return; // another window serves the pipe
    // A Unix socket file can outlive a crashed window: remove it when nobody answers, twice in a row (another window
    // may be replacing it at the same moment).
    const probe = (then: () => void) => {
      const p = connect(ipcPath);
      p.on("connect", () => p.destroy());
      p.on("error", then);
    };
    probe(() =>
      setTimeout(
        () =>
          probe(() => {
            rmSync(ipcPath, { force: true });
            ensureListening();
          }),
        200 + Math.floor(Math.random() * 300),
      ),
    );
  });
  const ensureListening = () => {
    if (listening || starting) return;
    starting = true;
    server.listen(ipcPath);
  };
  ensureListening();
  return {
    path: ipcPath,
    nonce,
    ensureListening,
    dispose: () => {
      if (!listening) return;
      server.close();
      if (process.platform !== "win32") rmSync(ipcPath, { force: true });
    },
  };
}

/** Runs `<command> --version`; resolves the version string, or undefined when it cannot be started. */
function nodeVersion(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, ["--version"], { timeout: 10_000, windowsHide: true }, (err, stdout) => resolve(err ? undefined : stdout.trim()));
  });
}

/**
 * Finds a usable Node: the configured command first. When that is the bare default and cannot be started (often a
 * VS Code window that was open before Node was installed, so its PATH is stale), also tries the standard install
 * location on Windows and macOS.
 */
async function findNode(configured: string): Promise<{ command: string } | { problem: string }> {
  const candidates = [configured];
  if (configured === "node") {
    if (process.platform === "win32") {
      for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")]) {
        if (base) candidates.push(path.join(base, "nodejs", "node.exe"));
      }
    } else candidates.push("/usr/local/bin/node", "/opt/homebrew/bin/node");
  }
  for (const command of candidates) {
    if (command !== configured && !existsSync(command)) continue;
    const version = await nodeVersion(command);
    if (!version) continue;
    const major = Number(/^v(\d+)/.exec(version)?.[1]);
    if (!(major >= MIN_NODE_MAJOR)) {
      return { problem: `ADO Server MCP needs Node.js ${MIN_NODE_MAJOR} or newer; "${command}" is ${version}. Install a newer Node.js or set adoServerMcp.nodePath.` };
    }
    return { command };
  }
  return {
    problem: `ADO Server MCP cannot start Node.js ("${configured}" was not found). Install Node.js ${MIN_NODE_MAJOR} or newer and restart VS Code, or set adoServerMcp.nodePath to the full path of node.`,
  };
}

export function deactivate(): void {}
