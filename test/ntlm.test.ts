import { describe, expect, it } from "vitest";
import {
  computeV2Responses,
  createType1Message,
  createType3Message,
  ntHash,
  ntowfV2,
  parseType2Message,
  splitUser,
} from "../src/auth/ntlm.js";

// Test vectors from MS-NLMP 4.2.1 and 4.2.4 (NTLMv2 authentication).
const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ""), "hex");
const user = "User";
const domain = "Domain";
const password = "Password";
const serverChallenge = hex("01 23 45 67 89 ab cd ef");
const clientChallenge = hex("aa aa aa aa aa aa aa aa");
const time = Buffer.alloc(8);
const avPairs = Buffer.concat([
  hex("02 00 0c 00"),
  Buffer.from("Domain", "utf16le"),
  hex("01 00 0c 00"),
  Buffer.from("Server", "utf16le"),
  hex("00 00 00 00"),
]);

describe("NTLMv2 (MS-NLMP test vectors)", () => {
  it("computes the NT hash", () => {
    expect(ntHash(password).toString("hex")).toBe("a4f49c406510bdcab6824ee7c30fd852");
  });

  it("computes NTOWFv2", () => {
    expect(ntowfV2(password, user, domain).toString("hex")).toBe("0c868a403bfd7a93a3001ef22ef02e3f");
  });

  it("computes LMv2 and NTProofStr", () => {
    const key = ntowfV2(password, user, domain);
    const r = computeV2Responses(key, serverChallenge, clientChallenge, time, avPairs, false);
    expect(r.lmResponse.toString("hex")).toBe("86c35097ac9cec102554764a57cccc19aaaaaaaaaaaaaaaa");
    expect(r.ntProofStr.toString("hex")).toBe("68cd0ab851e51c96aabc927bebef6a1c");
    expect(r.sessionBaseKey.toString("hex")).toBe("8de40ccadbc14a82f15cb0ad0de95ca3");
  });
});

describe("NTLM messages", () => {
  it("builds a type 1 message", () => {
    const buf = Buffer.from(createType1Message(), "base64");
    expect(buf.subarray(0, 8).toString("latin1")).toBe("NTLMSSP\0");
    expect(buf.readUInt32LE(8)).toBe(1);
  });

  it("parses a type 2 message and builds a type 3 message", () => {
    const t2 = Buffer.alloc(48 + avPairs.length);
    Buffer.from("NTLMSSP\0", "latin1").copy(t2, 0);
    t2.writeUInt32LE(2, 8);
    t2.writeUInt32LE(0x00808205, 20);
    serverChallenge.copy(t2, 24);
    t2.writeUInt16LE(avPairs.length, 40);
    t2.writeUInt16LE(avPairs.length, 42);
    t2.writeUInt32LE(48, 44);
    avPairs.copy(t2, 48);
    const parsed = parseType2Message("NTLM " + t2.toString("base64"));
    expect(parsed.serverChallenge.equals(serverChallenge)).toBe(true);
    expect(parsed.targetInfo.equals(avPairs)).toBe(true);

    const t3 = Buffer.from(
      createType3Message(parsed, { username: user, password, domain }, { clientChallenge, timestamp: time }),
      "base64",
    );
    expect(t3.readUInt32LE(8)).toBe(3);
    const ntLen = t3.readUInt16LE(20);
    const ntOff = t3.readUInt32LE(24);
    expect(t3.subarray(ntOff, ntOff + 16).toString("hex")).toBe("68cd0ab851e51c96aabc927bebef6a1c");
    expect(ntLen).toBe(16 + 28 + avPairs.length + 4);
  });

  it("splits user names", () => {
    expect(splitUser("LAB\\alice")).toEqual({ username: "alice", domain: "LAB" });
    expect(splitUser("alice@lab.local")).toEqual({ username: "alice@lab.local", domain: "" });
    expect(splitUser("alice", "LAB")).toEqual({ username: "alice", domain: "LAB" });
  });
});
