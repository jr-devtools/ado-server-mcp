import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSubcommand } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { AdoClient } from "../src/client.js";
import { Guard } from "../src/guard.js";

const COLLECTION_ID = "11111111-2222-3333-4444-555555555555";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();

function makeToken(over: Record<string, unknown> = {}, key = privateKey): string {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      product: "ado-server-mcp",
      licenseId: "L1",
      tier: "team",
      collectionId: COLLECTION_ID,
      customer: "Acme",
      issuedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2099-01-01T00:00:00Z",
      ...over,
    }),
  );
  return `${payload.toString("base64url")}.${sign(null, payload, key).toString("base64url")}`;
}

let ado: http.Server;
let api: http.Server;
let adoUrl = "";
let apiUrl = "";
let apiRequests: any[] = [];
let apiReply: { status: number; body: unknown } = { status: 200, body: {} };

function listen(s: http.Server): Promise<string> {
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as any).port}`)));
}

beforeAll(async () => {
  ado = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("_apis/connectionData")) {
      res.end(JSON.stringify({ instanceId: COLLECTION_ID, authenticatedUser: { providerDisplayName: "Tester" } }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  api = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      apiRequests.push({ method: req.method, url: req.url, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
      res.statusCode = apiReply.status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(apiReply.body));
    });
  });
  adoUrl = await listen(ado);
  apiUrl = (await listen(api)) + "/v1/offline-license";
});
afterAll(() => {
  ado.close();
  api.close();
});

let dataDir = "";
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  apiRequests = [];
  dataDir = mkdtempSync(join(tmpdir(), "activate-"));
  env = { ADO_MCP_PAT: "x", ADO_MCP_LICENSE_API: apiUrl };
});
const args = () => ["--key", "KEY-123", "--url", adoUrl + "/DefaultCollection", "--data-dir", dataDir];

describe("activate", () => {
  it("stores a verified licence with mode 600", async () => {
    const token = makeToken();
    apiReply = { status: 200, body: { license: token } };
    const r = await runSubcommand("activate", args(), { env, keys: [pem] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("team");
    expect(r.out).toContain("2099-01-01");
    expect(apiRequests[0].method).toBe("POST");
    expect(apiRequests[0].body).toMatchObject({ license_key: "KEY-123", collection_id: COLLECTION_ID });
    expect(apiRequests[0].body.app_version).toBeTruthy();
    const file = join(dataDir, "license.lic");
    expect(readFileSync(file, "utf8").trim()).toBe(token);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("--output writes the licence there and prints the commit hint", async () => {
    const token = makeToken();
    apiReply = { status: 200, body: { license: token } };
    const out = join(dataDir, "sub", "central.lic");
    const r = await runSubcommand("activate", [...args(), "--output", out], { env, keys: [pem] });
    expect(r.code).toBe(0);
    expect(readFileSync(out, "utf8").trim()).toBe(token);
    expect(existsSync(join(dataDir, "license.lic"))).toBe(false);
    expect(r.out).toContain("commit this file as license.lic to the repository ado-server-mcp-policy");
    expect(r.out).toContain('"license"');
  });

  it("reports an API error and writes nothing", async () => {
    apiReply = { status: 403, body: { error: "Key is not valid" } };
    const r = await runSubcommand("activate", args(), { env, keys: [pem] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("Key is not valid");
    expect(existsSync(join(dataDir, "license.lic"))).toBe(false);
  });

  it("rejects a token signed with another key", async () => {
    const other = generateKeyPairSync("ed25519");
    apiReply = { status: 200, body: { license: makeToken({}, other.privateKey) } };
    const r = await runSubcommand("activate", args(), { env, keys: [pem] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("signature");
    expect(existsSync(join(dataDir, "license.lic"))).toBe(false);
  });

  it("rejects a token for another collection", async () => {
    apiReply = { status: 200, body: { license: makeToken({ collectionId: "99999999-0000-0000-0000-000000000000" }) } };
    const r = await runSubcommand("activate", args(), { env, keys: [pem] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("another collection");
  });

  it("needs a key", async () => {
    const r = await runSubcommand("activate", ["--url", adoUrl, "--data-dir", dataDir], { env, keys: [pem] });
    expect(r.code).toBe(2);
  });
});

describe("licence file fallback and status", () => {
  it("Guard.plan uses <dataDir>/license.lic when no licence is configured", async () => {
    apiReply = { status: 200, body: { license: makeToken() } };
    await runSubcommand("activate", args(), { env, keys: [pem] });
    const config = loadConfig(["--url", adoUrl, "--data-dir", dataDir], env) as any;
    const client = new AdoClient(config);
    try {
      const guard = new Guard(config, client, undefined, [pem]);
      const plan = await guard.plan();
      expect(plan.kind).toBe("pro");
    } finally {
      client.close();
    }
  });

  it("status prints plan info without MCP", async () => {
    const r = await runSubcommand("status", ["--url", adoUrl, "--data-dir", dataDir], { env });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Signed in as: Tester");
    expect(r.out).toContain("Plan: free");
  });
});
