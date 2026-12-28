import { connect } from "node:net";

/**
 * Secret handover from the VS Code extension. Some MCP hosts (the Copilot agent host in VS Code 1.151+) start
 * extension-provided servers from the static definition and never let the extension add the secret, so the
 * extension passes only a local channel (named pipe / Unix socket) and a random key kept in VS Code's SecretStorage.
 * The server asks the extension for the secret over that channel; the secret itself never appears in a definition or
 * file. The key is stable across VS Code sessions because VS Code caches server definitions; it only works while the
 * extension is running, for the same OS user.
 *
 * Protocol: one JSON line each way. Request {"nonce": "...", "want": "ADO_MCP_PAT"}; reply
 * {"ok": true, "name": "ADO_MCP_PAT", "value": "..."} or {"ok": false, "error": "..."}.
 */
export const SECRET_NAMES = ["ADO_MCP_PAT", "ADO_MCP_PASSWORD"] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

const MAX_REPLY = 64 * 1024;

/** Thrown when nothing listens on the channel (yet): the caller may retry. */
class ChannelUnavailable extends Error {}

/**
 * Asks the extension for the secret. Retries while the channel does not exist yet: VS Code can start the server from
 * its cached definition before the extension has activated.
 */
export async function fetchSecret(
  ipcPath: string,
  nonce: string,
  want: SecretName,
  timeoutMs = 120_000,
  waitForChannelMs = 30_000,
): Promise<{ name: SecretName; value: string }> {
  const deadline = Date.now() + waitForChannelMs;
  for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
    try {
      return await fetchOnce(ipcPath, nonce, want, timeoutMs);
    } catch (err) {
      if (!(err instanceof ChannelUnavailable) || Date.now() + delay > deadline) throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

function fetchOnce(ipcPath: string, nonce: string, want: SecretName, timeoutMs: number): Promise<{ name: SecretName; value: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(ipcPath);
    let buf = "";
    let done = false;
    const finish = (err?: Error, result?: { name: SecretName; value: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(result!);
    };
    // Generous timeout: the extension may first ask the user to enter the token.
    const timer = setTimeout(() => finish(new Error("The VS Code extension did not hand over the token in time.")), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ nonce, want }) + "\n"));
    socket.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_REPLY) return finish(new Error("Invalid reply from the VS Code extension."));
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let msg: { ok?: unknown; name?: unknown; value?: unknown; error?: unknown };
      try {
        msg = JSON.parse(buf.slice(0, nl));
      } catch {
        return finish(new Error("Invalid reply from the VS Code extension."));
      }
      if (msg.ok === true && typeof msg.value === "string" && msg.value && msg.name === want) {
        return finish(undefined, { name: msg.name as SecretName, value: msg.value });
      }
      finish(new Error(typeof msg.error === "string" && msg.error ? msg.error : "The VS Code extension has no token."));
    });
    socket.on("error", (err: NodeJS.ErrnoException) =>
      finish(
        err.code === "ENOENT" || err.code === "ECONNREFUSED"
          ? new ChannelUnavailable("Cannot reach the VS Code extension for the token. Is VS Code still running?")
          : new Error(`Cannot reach the VS Code extension for the token: ${err.message}`),
      ),
    );
    socket.on("end", () => finish(new Error("The VS Code extension closed the connection without a token.")));
  });
}

/**
 * When ADO_MCP_SECRET_IPC and ADO_MCP_SECRET_NONCE are set and no PAT or password is, fetch the secret from the
 * extension and put it in `env` (this process only). Returns true when a secret was fetched.
 */
export async function loadSecretFromIpc(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): Promise<boolean> {
  const ipc = env.ADO_MCP_SECRET_IPC?.trim();
  const nonce = env.ADO_MCP_SECRET_NONCE?.trim();
  // The channel key is not needed after this point: keep it out of the environment of anything this process starts.
  delete env.ADO_MCP_SECRET_IPC;
  delete env.ADO_MCP_SECRET_NONCE;
  if (!ipc || !nonce) return false;
  if (SECRET_NAMES.some((n) => env[n]?.trim())) return false;
  const want: SecretName = authFromArgs(argv)?.toLowerCase() === "ntlm" ? "ADO_MCP_PASSWORD" : "ADO_MCP_PAT";
  const { name, value } = await fetchSecret(ipc, nonce, want);
  env[name] = value;
  return true;
}

function authFromArgs(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--auth") return argv[i + 1];
    if (argv[i].startsWith("--auth=")) return argv[i].slice("--auth=".length);
  }
  return undefined;
}
