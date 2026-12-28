import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
import { REGISTRY_KEY, readRegistryPolicyValue } from "./policy-registry.js";
import { z } from "zod";

export const templateSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    workItemType: z.string().min(1),
    fields: z.record(z.string(), z.unknown()).default({}),
    children: z
      .array(z.object({ workItemType: z.string().min(1), title: z.string(), fields: z.record(z.string(), z.unknown()).optional() }).strict())
      .optional(),
  })
  .strict();
export type Template = z.infer<typeof templateSchema>;

export const policySchema = z
  .object({
    readOnly: z.boolean().optional(),
    allowWrite: z.array(z.string()).optional(),
    projects: z.array(z.string()).optional(),
    maxBatch: z.number().int().min(1).max(500).optional(),
    confirmWrites: z.enum(["all", "batch"]).optional(),
    deniedFields: z.array(z.string()).optional(),
    deniedActions: z.array(z.string()).optional(),
    enableDestructive: z.boolean().optional(),
    audit: z.object({ path: z.string().min(1) }).strict().optional(),
    templates: z.array(templateSchema).optional(),
    undoRetentionDays: z.number().int().min(1).max(3650).optional(),
    /** A Pro licence token for the collection. Safe in any source: a token cannot be forged. */
    license: z.string().trim().min(1).optional(),
    /** In a machine or user policy: refuse to start when the collection has no ado-server-mcp-policy repository. Ignored in a collection policy. */
    requireCollectionPolicy: z.boolean().optional(),
    /** Machine policy only: where the collection policy repository lives. Implies requireCollectionPolicy. */
    collectionPolicy: z
      .object({ project: z.string().trim().min(1).optional(), repository: z.string().trim().min(1).optional() })
      .strict()
      .optional(),
  })
  .strict();
export type Policy = z.infer<typeof policySchema>;

/** Machine policy file locations; every one that exists applies. */
export function defaultPolicyFiles(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") {
    // Only the fixed path: ProgramData can be overridden by a user-level environment variable, and anything found
    // through it would be trusted as a machine policy.
    void env;
    return [win32.join("C:\\ProgramData", "JR DevTools", "ado-server-mcp", "policy.json")];
  }
  return ["/etc/ado-server-mcp/policy.json"];
}

/** A policy source that still has to be read: a file, or the JSON text itself (registry). */
export type PolicySourceRef = { label: string; file: string } | { label: string; json: string };

/**
 * The machine (administrator-managed) policy sources that are present: the default policy file and, on Windows,
 * the registry values PolicyFile and PolicyJson. All of them apply. Never influenced by options or environment
 * variables of the user (the fixed C:\\ProgramData path is always checked).
 */
export function machinePolicySources(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  registry: (name: string) => string | undefined = readRegistryPolicyValue,
): PolicySourceRef[] {
  const out: PolicySourceRef[] = [];
  for (const file of defaultPolicyFiles(env, platform).filter((f) => existsSync(f))) out.push({ label: `machine: ${file}`, file });
  if (platform === "win32") {
    const pf = registry("PolicyFile");
    if (pf?.trim()) {
      const path = expandEnv(pf.trim());
      out.push({ label: `machine: ${path} (registry ${REGISTRY_KEY}, PolicyFile)`, file: path });
    }
    const pj = registry("PolicyJson");
    if (pj?.trim()) out.push({ label: `machine: registry ${REGISTRY_KEY} (PolicyJson)`, json: pj });
  }
  return out;
}

/**
 * Expands %NAME% references in a REG_EXPAND_SZ value (reg.exe returns them unexpanded). Only machine-fixed values are
 * used: environment variables can be set per user, and a path built from them would be trusted as a machine policy.
 * Other references stay as they are, so the file is not found and the server refuses to start (fail closed).
 */
function expandEnv(value: string): string {
  const fixed: Record<string, string> = { programdata: "C:\\ProgramData", systemdrive: "C:", systemroot: "C:\\Windows", windir: "C:\\Windows" };
  return value.replace(/%([^%]+)%/g, (m, name: string) => fixed[name.toLowerCase()] ?? m);
}

/** Reads and validates a policy file. Throws a clear error: an invalid policy must stop the server. */
export function loadPolicy(path: string, domains: readonly string[]): Policy {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Cannot read policy file ${path}: ${(err as Error).message}`);
  }
  return parsePolicy(raw, `policy file ${path}`, domains);
}

/** Parses and validates policy JSON. `what` names the source in error messages. */
export function parsePolicy(raw: string, what: string, domains: readonly string[]): Policy {
  let json: unknown;
  try {
    json = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`${cap(what)} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = policySchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid ${what}: ${issues}`);
  }
  for (const d of parsed.data.allowWrite ?? []) {
    if (!domains.includes(d.toLowerCase())) throw new Error(`Invalid ${what}: unknown domain "${d}" in allowWrite. Use: ${domains.join(", ")}`);
  }
  return parsed.data;
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Loads a policy source (file or inline JSON). Throws on an unreadable or invalid source. */
export function loadPolicySource(ref: PolicySourceRef, domains: readonly string[]): Policy {
  return "file" in ref ? loadPolicy(ref.file, domains) : parsePolicy(ref.json, `policy from ${ref.label}`, domains);
}
