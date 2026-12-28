import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchSecret, loadSecretFromIpc } from "../src/secret-ipc.js";

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

const newPath = () => (process.platform === "win32" ? `\\\\.\\pipe\\adotest-${Date.now()}-${Math.random()}` : join(mkdtempSync(join(tmpdir(), "adoipc-")), "s.sock"));

function listen(path: string, handler: (req: { nonce?: string; want?: string }) => object | undefined): Promise<void> {
  const server = createServer((s) => {
    let buf = "";
    s.on("data", (c) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const out = handler(JSON.parse(buf.slice(0, nl)));
      if (out === undefined) s.end();
      else s.end(JSON.stringify(out) + "\n");
    });
  });
  servers.push(server);
  return new Promise((r) => server.listen(path, () => r()));
}

const broker = (req: { nonce?: string; want?: string }) =>
  req.nonce === "n1" ? { ok: true, name: req.want, value: req.want === "ADO_MCP_PASSWORD" ? "pw" : "pat" } : { ok: false, error: "Invalid key." };

describe("secret handover from the VS Code extension", () => {
  it("fetches the requested secret with the right key", async () => {
    const path = newPath();
    await listen(path, broker);
    await expect(fetchSecret(path, "n1", "ADO_MCP_PAT")).resolves.toEqual({ name: "ADO_MCP_PAT", value: "pat" });
    await expect(fetchSecret(path, "n1", "ADO_MCP_PASSWORD")).resolves.toEqual({ name: "ADO_MCP_PASSWORD", value: "pw" });
    await expect(fetchSecret(path, "wrong", "ADO_MCP_PAT")).rejects.toThrow("Invalid key.");
  });

  it("refuses a secret of another kind than requested", async () => {
    const path = newPath();
    await listen(path, () => ({ ok: true, name: "ADO_MCP_PAT", value: "x" }));
    await expect(fetchSecret(path, "n", "ADO_MCP_PASSWORD")).rejects.toThrow();
  });

  it("waits for a channel that is not there yet", async () => {
    const path = newPath();
    setTimeout(() => void listen(path, broker), 400);
    await expect(fetchSecret(path, "n1", "ADO_MCP_PAT", 5_000, 5_000)).resolves.toEqual({ name: "ADO_MCP_PAT", value: "pat" });
  });

  it("gives up when the channel never appears, or closes early", async () => {
    await expect(fetchSecret(newPath(), "n", "ADO_MCP_PAT", 1_000, 300)).rejects.toThrow("Cannot reach the VS Code extension");
    const path = newPath();
    await listen(path, () => undefined);
    await expect(fetchSecret(path, "n", "ADO_MCP_PAT")).rejects.toThrow("closed the connection");
  });

  it("asks for the password with --auth ntlm, leaves an own secret alone, and removes the channel variables", async () => {
    const path = newPath();
    await listen(path, broker);
    const env: NodeJS.ProcessEnv = { ADO_MCP_SECRET_IPC: path, ADO_MCP_SECRET_NONCE: "n1" };
    expect(await loadSecretFromIpc(env, ["node", "index.js", "--auth", "ntlm"])).toBe(true);
    expect(env.ADO_MCP_PASSWORD).toBe("pw");
    expect(env.ADO_MCP_SECRET_NONCE).toBeUndefined();
    expect(env.ADO_MCP_SECRET_IPC).toBeUndefined();
    const given: NodeJS.ProcessEnv = { ADO_MCP_SECRET_IPC: path, ADO_MCP_SECRET_NONCE: "n1", ADO_MCP_PAT: "own" };
    expect(await loadSecretFromIpc(given, ["node", "index.js"])).toBe(false);
    expect(given.ADO_MCP_PAT).toBe("own");
    expect(await loadSecretFromIpc({}, [])).toBe(false);
  });
});
