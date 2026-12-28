import { maxBatchText, plainHttpWarning, type Config } from "./config.js";
import { BUY_URL, type Guard } from "./guard.js";
import { Journal } from "./journal.js";
import { GRACE_DAYS } from "./licensing/license.js";
import { FREE_WRITES_PER_MONTH } from "./licensing/usage.js";
import { VERSION } from "./version.js";

/** Text of the status report, shared by the ado_server_status tool and the `status` subcommand. */
export async function statusReport(
  config: Config,
  guard: Guard,
  tools?: string[],
): Promise<{ text: string; error: boolean }> {
  const lines = [`ado-server-mcp ${VERSION}`, `Collection: ${config.collectionUrl}`];
  const httpWarning = plainHttpWarning(config.collectionUrl);
  if (httpWarning) lines.push(`Warning: ${httpWarning}`);
  try {
    const info = await guard.connectionInfo();
    lines.push(`Signed in as: ${info.user || "(unknown)"}`, `Collection id: ${info.instanceId}`);
  } catch (err) {
    return { text: `Cannot reach ${config.collectionUrl}: ${(err as Error).message}`, error: true };
  }
  const plan = await guard.plan();
  if (plan.kind === "pro") {
    const expires = new Date(plan.license.expiresAt);
    const day = (d: Date): string => d.toISOString().slice(0, 10);
    lines.push(`Plan: Pro (${plan.license.tier}), ${plan.inGrace ? "expired on" : "valid until"} ${day(expires)}`, `Licence source: ${plan.source}`);
    const graceEnds = new Date(expires.getTime() + GRACE_DAYS * 86_400_000);
    if (plan.inGrace) {
      lines.push(`Licence expired on ${day(expires)}; grace period until ${day(graceEnds)}, then the free plan applies.`);
    } else if (expires.getTime() - Date.now() <= 30 * 86_400_000) {
      lines.push(`Licence expires on ${day(expires)}: renew it (ado-server-mcp activate) and replace license.lic.`);
    }
  }
  else if (plan.kind === "trial") lines.push(`Plan: trial with all Pro features until ${plan.endsAt.toISOString().slice(0, 10)}`);
  else {
    lines.push(`Plan: free, ${guard.usage.writesThisMonth()} of ${FREE_WRITES_PER_MONTH} write actions used this month. Pro: ${BUY_URL}`);
    if (plan.reason) lines.push(`Licence not used: ${plan.reason}`);
    if (!guard.usage.trialStartedAt()) lines.push("The 14-day trial starts with the first write action.");
  }
  lines.push(
    `Projects: ${config.projects.length ? config.projects.join(", ") : "all"}`,
    `Write tools: ${config.writeDomains.size ? [...config.writeDomains].join(", ") : "off (read-only)"}`,
    `Destructive actions: ${config.enableDestructive ? "enabled (Pro, with confirmation)" : "off"}`,
  );
  const pro = plan.kind !== "free";
  lines.push(
    `Policy: ${config.policySources.length ? config.policySources.join("; ") : "none"}`,
    `Confirm writes: ${config.confirmWrites}${config.confirmWrites === "all" ? " (every write shows a preview first)" : " (only batches and destructive actions)"}`,
  );
  lines.push(`Max items per batch: ${maxBatchText(config)}`);
  for (const w of config.policyWarnings ?? []) lines.push(`Policy warning: ${w}`);
  if (config.deniedActions.length) lines.push(`Denied actions: ${config.deniedActions.join(", ")}`);
  if (config.deniedFields.length) lines.push(`Denied fields: ${config.deniedFields.join(", ")}`);
  lines.push(
    `Audit log: ${!config.auditPath ? "off (not configured)" : pro ? `on, ${config.auditPath}` : "off (needs Pro or trial)"}`,
    `Undo journal: ${new Journal(config.dataDir, config.undoRetentionDays).count()} entries, kept ${config.undoRetentionDays} days${pro ? "" : " (free: only the latest action can be undone)"}`,
  );
  if (config.templates.length) lines.push(`Shared templates: ${pro ? config.templates.length : "off (needs Pro or trial)"}`);
  if (tools) lines.push(`Tools: ${tools.join(", ")}`);
  return { text: lines.join("\n"), error: false };
}
