import { createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PRODUCT_ID = "ado-server-mcp";

/** A licence stays valid this many days after expiresAt (the end of the paid period), so a late renewal does not stop anyone. */
export const GRACE_DAYS = 14;

/**
 * Ed25519 public keys (SPKI PEM) of licences issued by licenses.jr-devtools.com.
 * The matching private key lives only in the licence Worker. Add a new key here before rotating, so licences
 * signed with the old key keep working until they expire.
 */
export const LICENSE_PUBLIC_KEYS: string[] = [
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAJmiu9JP9MhY1IIJGA44wtqdT04qgeH6G/kdYLUnEvro=\n-----END PUBLIC KEY-----\n",
];

export interface LicensePayload {
  v: 1;
  product: string;
  licenseId: string;
  tier: "team" | "business" | "enterprise";
  /** Collection instance id from _apis/connectionData, lower-case GUID. */
  collectionId: string;
  customer?: string;
  issuedAt: string;
  expiresAt: string;
}

export type LicenseCheck =
  | { ok: true; payload: LicensePayload; /** True after expiresAt, within the grace period. */ inGrace: boolean }
  | { ok: false; reason: string };

/**
 * A licence is "<base64url(payload JSON)>.<base64url(signature)>", either inline or in a file.
 * Verification is offline: signature, product, expiry and collection id.
 */
export function readLicense(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (existsSync(v)) return readFileSync(v, "utf8").trim();
  return v;
}

export function verifyLicense(
  token: string,
  collectionId: string,
  now: Date = new Date(),
  keys: string[] = LICENSE_PUBLIC_KEYS,
): LicenseCheck {
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false, reason: "Licence has an invalid format." };
  const [p, s] = parts;
  const payloadBytes = Buffer.from(p, "base64url");
  const sig = Buffer.from(s, "base64url");
  const valid = keys.some((pem) => {
    try {
      return verify(null, payloadBytes, createPublicKey(pem), sig);
    } catch {
      return false;
    }
  });
  if (!valid) return { ok: false, reason: "Licence signature is not valid." };
  let payload: LicensePayload;
  try {
    payload = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return { ok: false, reason: "Licence content is not readable." };
  }
  if (!isPayload(payload)) return { ok: false, reason: "Licence content is not readable." };
  if (payload.product !== PRODUCT_ID) return { ok: false, reason: "Licence is for another product." };
  const expires = Date.parse(payload.expiresAt);
  const graceEnds = expires + GRACE_DAYS * 86_400_000;
  if (Number.isNaN(expires) || graceEnds < now.getTime()) {
    const ends = Number.isNaN(expires) ? "?" : new Date(graceEnds).toISOString().slice(0, 10);
    return { ok: false, reason: `Licence expired on ${payload.expiresAt.slice(0, 10)} (grace period ended ${ends}).` };
  }
  if (payload.collectionId.toLowerCase() !== collectionId.toLowerCase()) {
    return { ok: false, reason: "Licence belongs to another collection." };
  }
  return { ok: true, payload, inGrace: expires < now.getTime() };
}

const TIERS: ReadonlySet<string> = new Set(["team", "business", "enterprise"]);

/** Shape check after the signature check, so a well-signed but malformed payload cannot crash the server. */
function isPayload(p: unknown): p is LicensePayload {
  if (!p || typeof p !== "object") return false;
  const o = p as Record<string, unknown>;
  return (
    o.v === 1 &&
    typeof o.product === "string" &&
    typeof o.licenseId === "string" &&
    typeof o.tier === "string" &&
    TIERS.has(o.tier) &&
    typeof o.collectionId === "string" &&
    o.collectionId.length > 0 &&
    typeof o.issuedAt === "string" &&
    typeof o.expiresAt === "string" &&
    (o.customer === undefined || typeof o.customer === "string")
  );
}

/** Where `activate` stores the licence and where the server looks when no licence is configured. */
export function licenseFilePath(dataDir: string): string {
  return join(dataDir, "license.lic");
}
