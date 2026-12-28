import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdoClient } from "../src/client.js";
import { applyCollectionPolicy } from "../src/collection-policy.js";
import { loadConfig, type Config } from "../src/config.js";
import { Guard } from "../src/guard.js";
import { startHttpServer, type RunningServer } from "../src/http-server.js";
import { UsageStore } from "../src/licensing/usage.js";
import type { PolicySourceRef } from "../src/policy.js";
import { statusReport } from "../src/status.js";

const COLLECTION_ID = "c1";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
const token = (over: Record<string, unknown> = {}, key = privateKey): string => {
  const p = Buffer.from(
    JSON.stringify({ v: 1, product: "ado-server-mcp", licenseId: "L", tier: "team", collectionId: COLLECTION_ID, issuedAt: "2026-01-01", expiresAt: "2027-12-01", ...over }),
  );
  return p.toString("base64url") + "." + sign(null, p, key).toString("base64url");
};
const NOW = new Date("2027-01-01T00:00:00Z");

let licenseFile: { status: number; body: string } = { status: 404, body: "" };
let ado: http.Server;
let baseUrl = "";
beforeAll(async () => {
  ado = http.createServer((req, res) => {
    const send = (status: number, data: unknown, text = false) => {
      res.writeHead(status, { "Content-Type": text ? "text/plain" : "application/json" });
      res.end(text ? String(data) : JSON.stringify(data));
    };
    const url = new URL(req.url!, "http://x");
    const p = decodeURIComponent(url.pathname.replace(/^\/Coll/, ""));
    if (p === "/_apis/connectionData") return send(200, { instanceId: COLLECTION_ID, authenticatedUser: { id: "u1", providerDisplayName: "Tester" } });
    if (p === "/_apis/git/repositories") return send(200, { value: [{ id: "r1", name: "ado-server-mcp-policy", project: { id: "p1", name: "Platform" } }] });
    if (/\/items$/.test(p)) {
      const file = url.searchParams.get("path");
      if (file === "/policy.json") return send(200, "{}", true);
      if (file === "/license.lic") return licenseFile.status === 200 ? send(200, licenseFile.body, true) : send(licenseFile.status, { message: "x" });
    }
    send(404, { message: "no route " + p });
  });
  await new Promise<void>((r) => ado.listen(0, "127.0.0.1", () => r()));
  baseUrl = `http://127.0.0.1:${(ado.address() as any).port}/Coll`;
});
afterAll(() => ado.close());
beforeEach(() => {
  licenseFile = { status: 404, body: "" };
});

const machine = (policy: unknown): PolicySourceRef[] => {
  const file = join(mkdtempSync(join(tmpdir(), "adocl-")), "policy.json");
  writeFileSync(file, JSON.stringify(policy));
  return [{ label: `machine: ${file}`, file }];
};
const cfg = (machineSources: PolicySourceRef[] = []) =>
  loadConfig(["--url", baseUrl, "--data-dir", mkdtempSync(join(tmpdir(), "adocl-d-"))], { ADO_MCP_PAT: "x" }, { machineSources }) as Config;
const withClient = async <T>(config: Config, fn: (client: AdoClient) => Promise<T>): Promise<T> => {
  const client = new AdoClient(config);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
};
const planOf = (config: Config) => withClient(config, (client) => new Guard(config, client, undefined, [pem]).plan(NOW));

describe("central licence sources", () => {
  it("uses a licence from a machine policy key", async () => {
    const plan = await planOf(cfg(machine({ license: token() })));
    expect(plan).toMatchObject({ kind: "pro", inGrace: false });
    expect((plan as any).source).toContain("machine:");
  });

  it("uses license.lic from the collection policy repository", async () => {
    licenseFile = { status: 200, body: token() + "\n" };
    const config = await withClient(cfg(), (c) => applyCollectionPolicy(cfg(), c));
    expect(config.policyLicenses).toHaveLength(1);
    const plan = await planOf(config);
    expect(plan).toMatchObject({ kind: "pro" });
    expect((plan as any).source).toBe("collection: Platform/ado-server-mcp-policy (license.lic)");
  });

  it("treats a missing license.lic (404) as no licence", async () => {
    const config = await withClient(cfg(), (c) => applyCollectionPolicy(cfg(), c));
    expect(config.policyLicenses).toEqual([]);
    expect((await planOf(config)).kind).toBe("free");
  });

  it("fails closed when license.lic cannot be read (500)", async () => {
    licenseFile = { status: 500, body: "" };
    await expect(withClient(cfg(), (c) => applyCollectionPolicy(cfg(), c))).rejects.toThrow(/license\.lic/);
  });

  it("picks the valid licence that expires last", async () => {
    const config = cfg(machine({ license: token({ expiresAt: "2027-06-01" }) }));
    licenseFile = { status: 200, body: token({ expiresAt: "2028-06-01" }) };
    const plan = await planOf(await withClient(config, (c) => applyCollectionPolicy(config, c)));
    expect(plan).toMatchObject({ kind: "pro" });
    expect((plan as any).license.expiresAt).toBe("2028-06-01");
    expect((plan as any).source).toContain("license.lic");
  });

  it("prefers a licence that is not in grace over a longer-listed one in grace", async () => {
    const config = cfg(machine({ license: token({ expiresAt: "2026-12-25" }) }));
    licenseFile = { status: 200, body: token({ expiresAt: "2027-02-01" }) };
    const plan = await planOf(await withClient(config, (c) => applyCollectionPolicy(config, c)));
    expect(plan).toMatchObject({ kind: "pro", inGrace: false });
  });

  it("ignores an invalid licence when another is valid, and reports the first failure when none is", async () => {
    const other = generateKeyPairSync("ed25519");
    const bad = token({}, other.privateKey);
    const config = cfg(machine({ license: bad }));
    licenseFile = { status: 200, body: token() };
    const merged = await withClient(config, (c) => applyCollectionPolicy(config, c));
    expect(await planOf(merged)).toMatchObject({ kind: "pro" });
    const none = await planOf(cfg(machine({ license: bad })));
    expect(none).toEqual({ kind: "free", reason: "Licence signature is not valid." });
  });

  it("says when the --license file does not exist", async () => {
    const config = cfg();
    config.license = join(tmpdir(), "does-not-exist", "license.lic");
    expect(await planOf(config)).toEqual({ kind: "free", reason: `Licence file not found: ${config.license}` });
  });
});

describe("status", () => {
  const statusFor = async (expiresAt: string, now: Date) => {
    const config = cfg(machine({ license: token({ expiresAt }) }));
    return withClient(config, async (client) => {
      const guard = new Guard(config, client, undefined, [pem]);
      const real = guard.plan.bind(guard);
      guard.plan = () => real(now);
      return (await statusReport(config, guard)).text;
    });
  };
  const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

  it("shows the source and warns within 30 days of expiry", async () => {
    const d = days(10);
    const text = await statusFor(d, new Date());
    expect(text).toContain("Licence source: machine:");
    expect(text).toContain(`Licence expires on ${d.slice(0, 10)}: renew it (ado-server-mcp activate) and replace license.lic.`);
  });

  it("does not warn when expiry is far away", async () => {
    expect(await statusFor(days(200), new Date())).not.toContain("renew it");
  });

  it("explains the grace period", async () => {
    const d = days(-5);
    const end = new Date(Date.parse(d) + 14 * 86_400_000).toISOString().slice(0, 10);
    const text = await statusFor(d, new Date());
    expect(text).toContain(`Licence expired on ${d.slice(0, 10)}; grace period until ${end}, then the free plan applies.`);
  });
});

describe("central mode startup", () => {
  const running: RunningServer[] = [];
  afterAll(async () => {
    for (const r of running) await r.close();
  });
  const start = async (config: Config, servicePat?: string) => {
    const r = await startHttpServer(config, { port: 0, host: "127.0.0.1", allowedOrigins: [], servicePat, licenseKeys: [pem] });
    running.push(r);
    return r;
  };

  it("with a service PAT sees a licence in the collection policy repository", async () => {
    licenseFile = { status: 200, body: token({ expiresAt: "2099-01-01" }) };
    const config = cfg();
    await start(config, "svc");
    expect(new UsageStore(config.dataDir).trialStartedAt()).toBeUndefined();
  });

  it("with a service PAT and no licence anywhere it starts the trial", async () => {
    const config = cfg();
    await start(config, "svc");
    expect(new UsageStore(config.dataDir).trialStartedAt()).toBeDefined();
  });

  it("with a service PAT refuses an expired licence once the trial is over", async () => {
    licenseFile = { status: 200, body: token({ expiresAt: "2020-01-01" }) };
    await expect(start(cfg(), "svc")).rejects.toThrow(/Pro licence/);
  });

  it("without a service PAT it starts even without a licence", async () => {
    const config = cfg();
    new UsageStore(config.dataDir).startTrial(new Date("2020-01-01"));
    await expect(start(config)).resolves.toBeDefined();
  });
});
