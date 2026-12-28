// NTLMv2 client (MS-NLMP), for Azure DevOps Server behind IIS Windows authentication.
// Node 17+ ships OpenSSL 3, which no longer offers MD4, so the NT hash uses js-md4.
// Only NTLMv2 is implemented: NTLMv1 is disabled by default on Windows Server 2025 and refused by many domains.
import { createHmac, randomBytes } from "node:crypto";
import { md4 } from "js-md4";

const SIGNATURE = Buffer.from("NTLMSSP\0", "ascii");

export const Flags = {
  UNICODE: 0x00000001,
  REQUEST_TARGET: 0x00000004,
  NTLM: 0x00000200,
  ALWAYS_SIGN: 0x00008000,
  EXTENDED_SESSIONSECURITY: 0x00080000,
  TARGET_INFO: 0x00800000,
  VERSION: 0x02000000,
  N128: 0x20000000,
  N56: 0x80000000,
} as const;

const TYPE1_FLAGS =
  Flags.UNICODE |
  Flags.REQUEST_TARGET |
  Flags.NTLM |
  Flags.ALWAYS_SIGN |
  Flags.EXTENDED_SESSIONSECURITY |
  Flags.TARGET_INFO |
  Flags.N128 |
  Flags.N56;

export interface NtlmCredentials {
  username: string;
  password: string;
  domain: string;
  workstation?: string;
}

export interface Type2Message {
  flags: number;
  serverChallenge: Buffer;
  targetInfo: Buffer;
  targetName: string;
}

/** Type 1 (NEGOTIATE) message, base64. Domain and workstation are not sent. */
export function createType1Message(): string {
  const buf = Buffer.alloc(32);
  SIGNATURE.copy(buf, 0);
  buf.writeUInt32LE(1, 8);
  buf.writeUInt32LE(TYPE1_FLAGS >>> 0, 12);
  // Empty DomainNameFields (16) and WorkstationFields (24): length 0, offset 32.
  buf.writeUInt32LE(32, 20);
  buf.writeUInt32LE(32, 28);
  return buf.toString("base64");
}

/** Parses the Type 2 (CHALLENGE) message from a WWW-Authenticate header value (with or without the "NTLM " prefix). */
export function parseType2Message(header: string): Type2Message {
  const b64 = header.replace(/^\s*(NTLM|Negotiate)\s+/i, "").trim();
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 32 || !buf.subarray(0, 8).equals(SIGNATURE) || buf.readUInt32LE(8) !== 2) {
    throw new Error("Invalid NTLM challenge from server");
  }
  const flags = buf.readUInt32LE(20);
  const serverChallenge = Buffer.from(buf.subarray(24, 32));
  let targetName = "";
  const tnLen = buf.readUInt16LE(12);
  const tnOff = buf.readUInt32LE(16);
  if (tnLen > 0 && tnOff + tnLen <= buf.length) {
    const raw = buf.subarray(tnOff, tnOff + tnLen);
    targetName = flags & Flags.UNICODE ? raw.toString("utf16le") : raw.toString("latin1");
  }
  let targetInfo: Buffer = Buffer.alloc(0);
  if (buf.length >= 48) {
    const tiLen = buf.readUInt16LE(40);
    const tiOff = buf.readUInt32LE(44);
    if (tiLen > 0 && tiOff + tiLen <= buf.length) targetInfo = Buffer.from(buf.subarray(tiOff, tiOff + tiLen));
  }
  return { flags, serverChallenge, targetInfo, targetName };
}

export function ntHash(password: string): Buffer {
  return Buffer.from(md4.create().update(Buffer.from(password, "utf16le")).arrayBuffer());
}

function hmacMd5(key: Buffer, ...data: Buffer[]): Buffer {
  const h = createHmac("md5", key);
  for (const d of data) h.update(d);
  return h.digest();
}

/** NTOWFv2: HMAC_MD5(NT hash, UNICODE(Uppercase(user) + domain)). */
export function ntowfV2(password: string, username: string, domain: string): Buffer {
  return hmacMd5(ntHash(password), Buffer.from(username.toUpperCase() + domain, "utf16le"));
}

/** Reads MsvAvTimestamp (AvId 7) from target info, if present. */
export function findAvTimestamp(targetInfo: Buffer): Buffer | undefined {
  let pos = 0;
  while (pos + 4 <= targetInfo.length) {
    const id = targetInfo.readUInt16LE(pos);
    const len = targetInfo.readUInt16LE(pos + 2);
    if (id === 0) break;
    if (id === 7 && len === 8) return Buffer.from(targetInfo.subarray(pos + 4, pos + 12));
    pos += 4 + len;
  }
  return undefined;
}

/** Current time as Windows FILETIME (100 ns since 1601-01-01), little-endian. */
export function fileTimeNow(): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE((BigInt(Date.now()) + 11644473600000n) * 10000n);
  return buf;
}

export interface V2Responses {
  ntResponse: Buffer;
  lmResponse: Buffer;
  ntProofStr: Buffer;
  sessionBaseKey: Buffer;
}

/** Computes the NTLMv2 and LMv2 responses (MS-NLMP 3.3.2). */
export function computeV2Responses(
  responseKeyNT: Buffer,
  serverChallenge: Buffer,
  clientChallenge: Buffer,
  timestamp: Buffer,
  targetInfo: Buffer,
  zeroLmResponse: boolean,
): V2Responses {
  const temp = Buffer.concat([
    Buffer.from([0x01, 0x01, 0, 0, 0, 0, 0, 0]),
    timestamp,
    clientChallenge,
    Buffer.alloc(4),
    targetInfo,
    Buffer.alloc(4),
  ]);
  const ntProofStr = hmacMd5(responseKeyNT, serverChallenge, temp);
  const ntResponse = Buffer.concat([ntProofStr, temp]);
  const lmResponse = zeroLmResponse
    ? Buffer.alloc(24)
    : Buffer.concat([hmacMd5(responseKeyNT, serverChallenge, clientChallenge), clientChallenge]);
  const sessionBaseKey = hmacMd5(responseKeyNT, ntProofStr);
  return { ntResponse, lmResponse, ntProofStr, sessionBaseKey };
}

/** Type 3 (AUTHENTICATE) message, base64. */
export function createType3Message(
  type2: Type2Message,
  creds: NtlmCredentials,
  opts: { clientChallenge?: Buffer; timestamp?: Buffer } = {},
): string {
  const clientChallenge = opts.clientChallenge ?? randomBytes(8);
  const avTimestamp = findAvTimestamp(type2.targetInfo);
  const timestamp = opts.timestamp ?? avTimestamp ?? fileTimeNow();
  const key = ntowfV2(creds.password, creds.username, creds.domain);
  const { ntResponse, lmResponse } = computeV2Responses(
    key,
    type2.serverChallenge,
    clientChallenge,
    timestamp,
    type2.targetInfo,
    avTimestamp !== undefined,
  );

  const domain = Buffer.from(creds.domain, "utf16le");
  const user = Buffer.from(creds.username, "utf16le");
  const workstation = Buffer.from((creds.workstation ?? "").toUpperCase(), "utf16le");
  const sessionKey = Buffer.alloc(0);
  const flags =
    (Flags.UNICODE | Flags.NTLM | Flags.ALWAYS_SIGN | Flags.EXTENDED_SESSIONSECURITY | Flags.TARGET_INFO | Flags.N128 | Flags.N56) &
    (type2.flags | Flags.UNICODE | Flags.NTLM);

  const headerLen = 64;
  const payloads = [lmResponse, ntResponse, domain, user, workstation, sessionKey];
  const total = headerLen + payloads.reduce((n, p) => n + p.length, 0);
  const buf = Buffer.alloc(total);
  SIGNATURE.copy(buf, 0);
  buf.writeUInt32LE(3, 8);
  let offset = headerLen;
  const fieldPositions = [12, 20, 28, 36, 44, 52];
  payloads.forEach((p, i) => {
    const at = fieldPositions[i];
    buf.writeUInt16LE(p.length, at);
    buf.writeUInt16LE(p.length, at + 2);
    buf.writeUInt32LE(offset, at + 4);
    p.copy(buf, offset);
    offset += p.length;
  });
  buf.writeUInt32LE(flags >>> 0, 60);
  return buf.toString("base64");
}

/** Splits "DOMAIN\\user" or "user@domain" into parts; an explicit domain wins. */
export function splitUser(username: string, domain?: string): { username: string; domain: string } {
  if (username.includes("\\")) {
    const [d, u] = username.split("\\", 2);
    return { username: u, domain: domain ?? d };
  }
  if (username.includes("@") && domain === undefined) {
    // UPN: send as-is with an empty domain, which Windows accepts.
    return { username, domain: "" };
  }
  return { username, domain: domain ?? "" };
}
