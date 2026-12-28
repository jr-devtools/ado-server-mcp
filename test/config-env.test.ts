import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, maxBatchText, mergePolicy, plainHttpWarning, type Config } from "../src/config.js";

const load = (env: Record<string, string>): Config =>
  loadConfig(["--url", "https://ado.example.local/DefaultCollection", "--data-dir", mkdtempSync(join(tmpdir(), "adocfg-"))], { ADO_MCP_PAT: "x", ...env }, { machineSources: [] }) as Config;

describe("unfilled MCP bundle placeholders", () => {
  it("treats ${user_config.*} values as not set", () => {
    const c = load({ ADO_MCP_CA_FILE: "${user_config.ca_file}", ADO_MCP_PROJECTS: "${user_config.projects}", ADO_MCP_READ_ONLY: "${user_config.read_only}" });
    expect(c.caFile).toBeUndefined();
    expect(c.projects).toEqual([]);
    expect(c.writeDomains.size).toBeGreaterThan(0);
  });

  it("keeps real values", () => {
    const c = load({ ADO_MCP_PROJECTS: "Demo", ADO_MCP_READ_ONLY: "true" });
    expect(c.projects).toEqual(["demo"]);
    expect(c.writeDomains.size).toBe(0);
  });
});

describe("plainHttpWarning", () => {
  it("warns for http:// to another machine", () => {
    expect(plainHttpWarning("http://ado-server/DefaultCollection")).toMatch(/unencrypted/);
    expect(plainHttpWarning("HTTP://10.0.0.5:8080/tfs/DefaultCollection")).toMatch(/unencrypted/);
  });

  it("is quiet for https:// and loopback", () => {
    expect(plainHttpWarning("https://ado-server/DefaultCollection")).toBeUndefined();
    expect(plainHttpWarning("http://localhost:8080/DefaultCollection")).toBeUndefined();
    expect(plainHttpWarning("http://127.0.0.1/DefaultCollection")).toBeUndefined();
    expect(plainHttpWarning("http://[::1]/DefaultCollection")).toBeUndefined();
  });
});

describe("maxBatch source", () => {
  it("names the policy that lowered the limit, and keeps the strictest", () => {
    let c = load({});
    expect(maxBatchText(c)).toBe("50");
    c = mergePolicy(c, { maxBatch: 2 }, "machine: registry");
    c = mergePolicy(c, { maxBatch: 10 }, "collection: Demo/ado-server-mcp-policy");
    expect(c.maxBatch).toBe(2);
    expect(maxBatchText(c)).toBe("2 (set by machine: registry)");
  });
});
