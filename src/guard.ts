import { createHash, randomBytes } from "node:crypto";
import type { AdoClient } from "./client.js";
import type { Config, Domain } from "./config.js";
import { existsSync } from "node:fs";
import { LICENSE_PUBLIC_KEYS, licenseFilePath, readLicense, verifyLicense, type LicensePayload } from "./licensing/license.js";
import { FREE_WRITES_PER_MONTH, TRIAL_DAYS, UsageStore } from "./licensing/usage.js";

export const BUY_URL = "https://jr-devtools.com/azure-devops-server-mcp/pricing/";

export class PolicyError extends Error {}

/** Field reference names: at least two dot-separated parts, e.g. System.Title or Custom.ReleaseNotes. */
const REFERENCE_NAME = /^[a-z_][\w-]*(\.[\w-]+)+$/i;

export type Plan =
  | { kind: "pro"; license: LicensePayload; inGrace: boolean; source: string }
  | { kind: "trial"; endsAt: Date }
  | { kind: "free"; reason?: string };

export interface ConnectionInfo {
  instanceId: string;
  user: string;
  /** Identity id of the authenticated user (connectionData authenticatedUser.id). Empty when unknown. */
  userId: string;
}

/** Decides whether a write may run: domain and project allowlists, opt-in actions, free quota, trial and licence. */
export class Guard {
  readonly usage: UsageStore;
  private connection?: Promise<ConnectionInfo>;
  private planCache?: { at: number; plan: Plan };
  private readonly confirmations = new Map<string, { hash: string; expires: number }>();

  constructor(
    private readonly config: Config,
    private readonly client: AdoClient,
    usage?: UsageStore,
    private readonly licenseKeys: string[] = LICENSE_PUBLIC_KEYS,
  ) {
    this.usage = usage ?? new UsageStore(config.dataDir);
  }

  connectionInfo(): Promise<ConnectionInfo> {
    this.connection ??= this.client
      .request<any>({ path: "_apis/connectionData", apiVersion: "7.0-preview.1" })
      .then((d) => ({
        instanceId: String(d?.instanceId ?? ""),
        user: d?.authenticatedUser?.providerDisplayName ?? d?.authenticatedUser?.customDisplayName ?? "",
        userId: String(d?.authenticatedUser?.id ?? ""),
      }))
      .catch((err) => {
        this.connection = undefined;
        throw err;
      });
    return this.connection;
  }

  // ---- projects -------------------------------------------------------------------------------

  projectAllowed(project: string | undefined | null): boolean {
    if (!this.config.projects.length || !project) return true;
    return this.config.projects.includes(project.toLowerCase());
  }

  assertProject(project: string | undefined | null): void {
    if (this.config.projects.length && !project) {
      throw new PolicyError(`A project is required because this server only allows: ${this.config.projects.join(", ")}.`);
    }
    if (!this.projectAllowed(project)) {
      throw new PolicyError(`Project "${project}" is not in the allowed list (${this.config.projects.join(", ")}).`);
    }
  }

  // ---- policy: denied actions and fields -------------------------------------------------------

  /** Throws when the policy denies this tool, this "tool:action", or one of the fields. Case-insensitive. */
  assertAllowed(tool: string, action?: string | null, fields?: string[]): void {
    const where = this.config.policySources.length ? ` by the policy (${this.config.policySources.join("; ")})` : " by the policy";
    const t = tool.toLowerCase();
    const a = action ? `${t}:${String(action).toLowerCase()}` : undefined;
    const hit = this.config.deniedActions.find((d) => d === t || d === a);
    if (hit) throw new PolicyError(`"${a && hit === a ? a : t}" is denied${where}.`);
    for (const f of fields ?? []) {
      const ref = f.replace(/^\/?fields\//i, "").trim().toLowerCase();
      // Azure DevOps also accepts display names ("Priority") in patch paths. With denied fields in force, only accept
      // reference names ("Microsoft.VSTS.Common.Priority"), so a display name cannot slip past the list.
      if (this.config.deniedFields.length && !REFERENCE_NAME.test(ref)) {
        throw new PolicyError(`Use the field reference name instead of "${f}" (for example System.Title): the policy denies some fields.`);
      }
      if (this.config.deniedFields.includes(ref)) throw new PolicyError(`Writing the field "${f.replace(/^\/?fields\//i, "")}" is denied${where}.`);
    }
  }

  /** Starts the 14-day trial when it has not started yet (first write or first use of a Pro-only feature). */
  ensureTrialStarted(now = new Date()): void {
    if (!this.usage.trialStartedAt()) {
      this.usage.startTrial(now);
      this.planCache = undefined;
    }
  }

  /** True with a Pro licence or during the trial. */
  async pro(now = new Date()): Promise<boolean> {
    return (await this.plan(now)).kind !== "free";
  }

  // ---- plan -------------------------------------------------------------------------------------

  async plan(now = new Date()): Promise<Plan> {
    if (this.planCache && now.getTime() - this.planCache.at < 10 * 60_000) return this.planCache.plan;
    let reason: string | undefined;
    const candidates = this.licenseCandidates();
    if (candidates.length) {
      const { instanceId } = await this.connectionInfo();
      let best: { payload: LicensePayload; inGrace: boolean; source: string } | undefined;
      for (const c of candidates) {
        if (c.missing) {
          reason ??= `Licence file not found: ${c.missing}`;
          continue;
        }
        const check = verifyLicense(c.token, instanceId, now, this.licenseKeys);
        if (!check.ok) {
          reason ??= check.reason;
          continue;
        }
        if (!best || (best.inGrace && !check.inGrace) || (best.inGrace === check.inGrace && check.payload.expiresAt > best.payload.expiresAt)) {
          best = { payload: check.payload, inGrace: check.inGrace, source: c.source };
        }
      }
      if (best) return this.cache(now, { kind: "pro", license: best.payload, inGrace: best.inGrace, source: best.source });
    }
    const started = this.usage.trialStartedAt();
    if (started) {
      const endsAt = new Date(started.getTime() + TRIAL_DAYS * 86_400_000);
      if (endsAt > now) return this.cache(now, { kind: "trial", endsAt });
    }
    return this.cache(now, { kind: "free", reason });
  }

  /** All licence tokens that may apply: --license/env, <dataDir>/license.lic, policy key "license", collection license.lic. */
  private licenseCandidates(): Array<{ token: string; source: string; missing?: string }> {
    const out: Array<{ token: string; source: string; missing?: string }> = [];
    const configured = this.config.license?.trim();
    if (configured && looksLikePath(configured) && !existsSync(configured)) {
      out.push({ token: "", source: "--license / ADO_MCP_LICENSE", missing: configured });
    } else if (configured) {
      const token = readLicense(configured);
      if (token) out.push({ token, source: "--license / ADO_MCP_LICENSE" });
    }
    const file = licenseFilePath(this.config.dataDir);
    if (existsSync(file)) {
      const token = readLicense(file);
      if (token) out.push({ token, source: file });
    }
    for (const l of this.config.policyLicenses) out.push({ token: l.token.trim(), source: l.source });
    return out;
  }

  private cache(now: Date, plan: Plan): Plan {
    this.planCache = { at: now.getTime(), plan };
    return plan;
  }

  /**
   * Call before a write. `count` is the number of items the call changes (a batch of 10 counts as 10).
   * Starts the trial on the first write ever.
   */
  async beforeWrite(
    opts: {
      domain: Domain;
      project?: string | null;
      count: number;
      destructive?: boolean;
      tool?: string;
      action?: string | null;
      fields?: string[];
      /** False for undo: it does not use up the free monthly limit. Default true. */
      countsTowardQuota?: boolean;
    },
    now = new Date(),
  ): Promise<void> {
    if (opts.tool) this.assertAllowed(opts.tool, opts.action, opts.fields);
    else if (opts.fields?.length) this.assertAllowed("", null, opts.fields);
    if (!this.config.writeDomains.has(opts.domain)) {
      throw new PolicyError(`Write actions for "${opts.domain}" are turned off on this server.`);
    }
    this.assertProject(opts.project);
    this.ensureTrialStarted(now);
    const plan = await this.plan(now);
    if (opts.destructive) {
      if (!this.config.enableDestructive) {
        throw new PolicyError("This action is turned off. An administrator can enable it with --enable-destructive (Pro).");
      }
      if (plan.kind === "free") throw new PolicyError(`This action needs a Pro licence. See ${BUY_URL}`);
    }
    if (plan.kind !== "free" || opts.countsTowardQuota === false) return;
    const used = this.usage.writesThisMonth(now);
    if (used + opts.count > FREE_WRITES_PER_MONTH) {
      const left = Math.max(0, FREE_WRITES_PER_MONTH - used);
      throw new PolicyError(
        `The free plan allows ${FREE_WRITES_PER_MONTH} write actions per user per month; ${left} left and this call needs ${opts.count}. ` +
          `Reading stays unlimited. A Pro licence for the collection removes the limit: ${BUY_URL}` +
          (plan.reason ? ` (Licence not used: ${plan.reason})` : ""),
      );
    }
  }

  afterWrite(count: number, now = new Date()): void {
    if (count > 0) this.usage.addWrites(count, now);
  }

  // ---- two-step confirmation ------------------------------------------------------------------

  /** Returns a token that confirms exactly these arguments within 10 minutes. */
  issueConfirmation(tool: string, args: unknown): string {
    const now = Date.now();
    for (const [t, e] of this.confirmations) if (e.expires <= now) this.confirmations.delete(t);
    const token = randomBytes(8).toString("hex");
    this.confirmations.set(token, { hash: hashArgs(tool, args), expires: Date.now() + 10 * 60_000 });
    return token;
  }

  /**
   * True when the token was issued for these exact arguments; the token is then used up. A call with other arguments
   * leaves it valid, so a corrected retry with the previewed arguments still works.
   */
  consumeConfirmation(tool: string, args: unknown, token: string | undefined): boolean {
    if (!token) return false;
    const entry = this.confirmations.get(token);
    if (!entry) return false;
    if (entry.expires <= Date.now()) {
      this.confirmations.delete(token);
      return false;
    }
    if (entry.hash !== hashArgs(tool, args)) return false;
    this.confirmations.delete(token);
    return true;
  }
}

/** A --license value that is meant as a file path (not an inline licence token). */
function looksLikePath(v: string): boolean {
  return /[\\/]/.test(v) || /\.lic$/i.test(v);
}

function hashArgs(tool: string, args: unknown): string {
  const clean = JSON.parse(JSON.stringify(args ?? {}));
  delete clean.confirmToken;
  return createHash("sha256").update(tool + "\n" + stableStringify(clean)).digest("hex");
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stableStringify((v as any)[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}
