import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** Group Policy / Intune location of the machine policy (see packages/admx). */
export const REGISTRY_KEY = "HKLM\\SOFTWARE\\Policies\\JR DevTools\\ado-server-mcp";

/**
 * Parses the output of `reg query <key> /v <name>` and returns the data of that value, or undefined when the output
 * has no such value. REG_MULTI_SZ data is shown by reg.exe with literal `\0` between the lines: those become "\n".
 */
export function parseRegQuery(output: string, name: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s+(\S+)\s+(REG_[A-Z_]+)(?:\s{4}(.*))?$/);
    if (!m || m[1].toLowerCase() !== name.toLowerCase()) continue;
    const data = m[3] ?? "";
    if (m[2] !== "REG_MULTI_SZ") return data;
    const lines = data.split("\\0");
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.join("\n");
  }
  return undefined;
}

/** Reads one policy value from the registry (Windows only). A missing key or value means "not set". */
export function readRegistryPolicyValue(name: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  // Absolute path, so a reg.exe earlier in PATH or in the working directory cannot hide the policy.
  const reg = join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "reg.exe");
  let out: string;
  try {
    out = execFileSync(reg, ["query", REGISTRY_KEY, "/v", name], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch (err) {
    // reg.exe exits with 1 when the key or value does not exist. Anything else (blocked, missing) must not silently drop
    // the policy: fail closed.
    if ((err as { status?: number }).status === 1) return undefined;
    throw new Error(`Cannot read the machine policy from the registry (${REGISTRY_KEY}): ${(err as Error).message}`);
  }
  return parseRegQuery(out, name);
}
