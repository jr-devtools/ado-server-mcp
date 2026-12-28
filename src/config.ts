import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadPolicySource, machinePolicySources, type Policy, type PolicySourceRef, type Template } from "./policy.js";

export const DOMAINS = ["core", "wit", "work", "repos", "pipelines", "testplan", "wiki", "search"] as const;
export type Domain = (typeof DOMAINS)[number];

export type AuthConfig =
  | { kind: "pat"; pat: string }
  | { kind: "ntlm"; username: string; password: string; domain?: string; workstation?: string };

export interface Config {
  /** Collection URL without trailing slash, e.g. https://ado.example.local/DefaultCollection */
  collectionUrl: string;
  auth: AuthConfig;
  /** Lower-cased project names; empty means all projects. */
  projects: string[];
  /** Domains whose write tools are registered. */
  writeDomains: Set<Domain>;
  /** Domains whose tools are registered at all. */
  domains: Set<Domain>;
  /** Opt-in destructive actions (delete, vote, complete). Needs Pro or trial. */
  enableDestructive: boolean;
  /** Extra CA certificates (PEM file). NODE_EXTRA_CA_CERTS also works. */
  caFile?: string;
  useSystemCa: boolean;
  /** Licence file path or the licence itself (base64). */
  license?: string;
  dataDir: string;
  /** Max items one batch write may touch. */
  maxBatch: number;
  /** Where maxBatch comes from: a policy source or "--max-batch"; undefined for the default. */
  maxBatchSource?: string;
  /** Max characters returned by one tool call. */
  maxOutput: number;
  /** "all": every write asks for confirmation first. "batch": only more than one item, and destructive actions. */
  confirmWrites: "all" | "batch";
  /** Lower-cased field reference names that may not be written (policy). */
  deniedFields: string[];
  /** Lower-cased "tool" or "tool:action" entries that are blocked (policy). */
  deniedActions: string[];
  /** JSONL audit log (policy audit.path or --audit-log). Works with Pro or trial only. */
  auditPath?: string;
  /** Shared templates from the policy (Pro). */
  templates: Template[];
  /** Days the undo journal keeps entries. */
  undoRetentionDays: number;
  /** True when the CLI or any policy demanded confirmWrites "all": a later "batch" can no longer relax it. */
  confirmWritesLocked: boolean;
  /** True once a policy set audit.path (the first source wins). */
  auditPathLocked?: boolean;
  /** True once a policy set undoRetentionDays (the first source wins). */
  undoRetentionLocked?: boolean;
  /** Licence tokens found in policies (key "license") and in the collection policy repository (license.lic). */
  policyLicenses: Array<{ token: string; source: string }>;
  /** Policy sources that were applied, e.g. "machine: /etc/ado-server-mcp/policy.json", "user: /path", "collection: Project/repo". */
  policySources: string[];
  /** Set (to the source) when a machine or user policy has requireCollectionPolicy: true. */
  collectionPolicyRequiredBy?: string;
  /** Location of the collection policy, set only by a machine policy (collectionPolicy). Default: any project, fixed name. */
  collectionPolicyLocation?: { project?: string; repository?: string; source: string };
  /** Policy sources that were skipped (shown by status and on stderr at startup). */
  policyWarnings?: string[];
}

/**
 * Merges one policy into the config; the most restrictive setting wins and a policy never relaxes what is already set.
 * Call in order: machine sources, user policy, collection policy (earlier sources win where a value is "first wins").
 */
export function mergePolicy(config: Config, policy: Policy, source: string): Config {
  const c: Config = { ...config, writeDomains: new Set(config.writeDomains), policySources: [...config.policySources, source] };
  if (policy.readOnly) c.writeDomains = new Set();
  if (policy.allowWrite) {
    const allowed = new Set(policy.allowWrite.map((d) => d.toLowerCase()));
    for (const d of [...c.writeDomains]) if (!allowed.has(d)) c.writeDomains.delete(d);
  }
  if (policy.projects?.length) {
    const pp = policy.projects.map((p) => p.trim().toLowerCase());
    if (c.projects.length) {
      c.projects = c.projects.filter((p) => pp.includes(p));
      if (!c.projects.length) throw new Error(`${source} and the other settings have no project in common.`);
    } else c.projects = pp;
  }
  if (policy.maxBatch !== undefined && policy.maxBatch < c.maxBatch) {
    c.maxBatch = policy.maxBatch;
    c.maxBatchSource = source;
  }
  if (policy.confirmWrites === "all") {
    c.confirmWrites = "all";
    c.confirmWritesLocked = true;
  } else if (policy.confirmWrites === "batch" && !c.confirmWritesLocked) c.confirmWrites = "batch";
  if (policy.enableDestructive === false || policy.readOnly) c.enableDestructive = false;
  const norm = (l: string[] | undefined): string[] => (l ?? []).map((f) => f.trim().toLowerCase()).filter(Boolean);
  c.deniedFields = [...new Set([...c.deniedFields, ...norm(policy.deniedFields)])];
  c.deniedActions = [...new Set([...c.deniedActions, ...norm(policy.deniedActions)])];
  // A collection policy is a file in a Git repository: it may not choose files on the user's machine.
  const fromCollection = source.startsWith("collection:");
  if (policy.audit?.path && !c.auditPathLocked && !fromCollection) {
    c.auditPath = policy.audit.path;
    c.auditPathLocked = true;
  }
  if (policy.templates?.length) {
    const have = new Set(c.templates.map((t) => t.name.toLowerCase()));
    c.templates = [...c.templates];
    for (const t of policy.templates) {
      if (have.has(t.name.toLowerCase())) continue;
      have.add(t.name.toLowerCase());
      c.templates.push(t);
    }
  }
  if (policy.undoRetentionDays !== undefined && !c.undoRetentionLocked && !fromCollection) {
    c.undoRetentionDays = policy.undoRetentionDays;
    c.undoRetentionLocked = true;
  }
  if (policy.license) c.policyLicenses = [...c.policyLicenses, { token: policy.license, source }];
  if (policy.requireCollectionPolicy && !source.startsWith("collection:")) c.collectionPolicyRequiredBy ??= source;
  if (policy.collectionPolicy) {
    // Only an administrator may move the collection policy: from a user or collection policy this would be a way around it.
    if (!source.startsWith("machine:")) throw new Error(`${source}: "collectionPolicy" can only be set in the machine policy.`);
    const loc = { project: policy.collectionPolicy.project, repository: policy.collectionPolicy.repository, source };
    const prev = c.collectionPolicyLocation;
    if (prev && (prev.project?.toLowerCase() !== loc.project?.toLowerCase() || prev.repository?.toLowerCase() !== loc.repository?.toLowerCase())) {
      throw new Error(`"collectionPolicy" differs between ${prev.source} and ${source}: keep one.`);
    }
    c.collectionPolicyLocation = prev ?? loc;
    c.collectionPolicyRequiredBy ??= source;
  }
  return c;
}

const HELP = `ado-server-mcp: MCP server for Azure DevOps Server (on-premises)

Usage: ado-server-mcp --url <collection-url> [options]
       ado-server-mcp serve --url <collection-url> [options]   (central server, Pro; see below)

Connection
  --url <url>              Collection URL, e.g. https://ado.example.local/DefaultCollection  (env ADO_MCP_URL)
  --auth <pat|ntlm>        Authentication (default: pat when ADO_MCP_PAT is set, else ntlm)
                           PAT:  env ADO_MCP_PAT
                           NTLM: env ADO_MCP_USERNAME (DOMAIN\\user or user@domain), ADO_MCP_PASSWORD, ADO_MCP_DOMAIN
  --ca-file <path>         Extra trusted CA certificates (PEM), for an internal CA (env ADO_MCP_CA_FILE)
  --use-system-ca          Also trust the operating system certificate store (Node 22.15+)

Safety
  --projects <A,B>         Only allow these projects (env ADO_MCP_PROJECTS)
  --domains <list>         Only load these domains: ${DOMAINS.join(",")}
  --read-only              Do not load any write tools  (env ADO_MCP_READ_ONLY=true)
  --allow-write <list>     Only load write tools for these domains (default: all loaded domains)
  --enable-destructive     Also load delete / approve / complete actions (Pro or trial, always asks to confirm)
  --max-batch <n>          Max work items per batch write (default 50)
  --confirm-writes <mode>  all (default): every write shows a preview and needs a confirm token first;
                           batch: only writes that touch more than one item, and destructive actions
  --policy <path>          Extra policy file (JSON); it can only add restrictions (env ADO_MCP_POLICY).
                           The machine policy always applies as well: /etc/ado-server-mcp/policy.json, or on
                           Windows %ProgramData%\\JR DevTools\\ado-server-mcp\\policy.json and the registry
                           policy (HKLM\\SOFTWARE\\Policies\\JR DevTools\\ado-server-mcp). A collection policy
                           (Git repository "ado-server-mcp-policy", file /policy.json) applies too. Most restrictive wins.
  --audit-log <path>       Append one JSON line per write action (never values) to this file (Pro or trial)

Licence
  --license <path|key>     Pro licence file or key (env ADO_MCP_LICENSE). A licence can also come from a policy
                           (key "license") or from the file /license.lic in the policy repository.

Other
  --data-dir <path>        Where usage and trial state is kept (default ~/.jr-devtools/ado-server-mcp)
  --help                   Show this help
`;

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function domainList(value: string | undefined, flag: string): Domain[] {
  const items = list(value).map((s) => s.toLowerCase());
  for (const d of items) {
    if (!(DOMAINS as readonly string[]).includes(d)) throw new Error(`Unknown domain "${d}" in ${flag}. Use: ${DOMAINS.join(", ")}`);
  }
  return items as Domain[];
}

export interface LoadConfigOptions {
  /** For tests only: replaces the machine policy sources. Deliberately not reachable from the command line or environment. */
  machineSources?: PolicySourceRef[];
}

/** Warning for a collection URL that sends the PAT or password unencrypted to another machine, else undefined. */
/** "2 (set by machine: ...)", or just the number for the default. */
export function maxBatchText(config: Pick<Config, "maxBatch" | "maxBatchSource">): string {
  return config.maxBatchSource ? `${config.maxBatch} (set by ${config.maxBatchSource})` : String(config.maxBatch);
}

/** Message for a write that touches more items than maxBatch allows. */
export function batchLimitMessage(config: Pick<Config, "maxBatch" | "maxBatchSource">, what: string): string {
  return `${what}; the maximum per batch is ${maxBatchText(config)}. Ask the user before splitting the work into smaller batches: each batch gets its own preview and confirmation.`;
}

export function plainHttpWarning(collectionUrl: string): string | undefined {
  let u: URL;
  try {
    u = new URL(collectionUrl);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:") return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || /^127\./.test(host)) return undefined;
  return "the collection URL uses http://, so the PAT or password is sent unencrypted over the network. Use https:// where you can.";
}

export function loadConfig(argv: string[], env: NodeJS.ProcessEnv = process.env, opts: LoadConfigOptions = {}): Config | "help" {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: "string" },
      auth: { type: "string" },
      "ca-file": { type: "string" },
      "use-system-ca": { type: "boolean" },
      projects: { type: "string" },
      domains: { type: "string" },
      "read-only": { type: "boolean" },
      "allow-write": { type: "string" },
      "enable-destructive": { type: "boolean" },
      "max-batch": { type: "string" },
      policy: { type: "string" },
      "audit-log": { type: "string" },
      "confirm-writes": { type: "string" },
      license: { type: "string" },
      "data-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) return "help";

  // An unfilled placeholder (e.g. "${user_config.ca_file}" from an MCP bundle whose optional field was left empty)
  // counts as not set.
  const envv = (k: string): string | undefined => {
    const v = env[k]?.trim();
    return v && !/^\$\{[^}]*\}$/.test(v) ? v : undefined;
  };
  const url = (values.url ?? env.ADO_MCP_URL ?? "").trim().replace(/\/+$/, "");
  if (!url) throw new Error("Missing collection URL. Pass --url https://server/Collection or set ADO_MCP_URL.");
  if (!/^https?:\/\//i.test(url)) throw new Error(`Collection URL must start with http:// or https:// (got "${url}")`);

  const authKind = (values.auth ?? (env.ADO_MCP_PAT ? "pat" : "ntlm")).toLowerCase();
  let auth: AuthConfig;
  if (authKind === "pat") {
    const pat = env.ADO_MCP_PAT ?? "";
    if (!pat) throw new Error("Missing personal access token. Set ADO_MCP_PAT.");
    auth = { kind: "pat", pat };
  } else if (authKind === "ntlm") {
    const username = env.ADO_MCP_USERNAME ?? "";
    const password = env.ADO_MCP_PASSWORD ?? "";
    if (!username || !password) {
      throw new Error("NTLM needs ADO_MCP_USERNAME and ADO_MCP_PASSWORD (or set ADO_MCP_PAT to use a personal access token).");
    }
    auth = { kind: "ntlm", username, password, domain: env.ADO_MCP_DOMAIN || undefined };
  } else {
    throw new Error(`Unknown --auth "${authKind}". Use pat or ntlm.`);
  }

  const domainsArg = domainList(values.domains, "--domains");
  const domains = new Set<Domain>(domainsArg.length ? domainsArg : DOMAINS);
  let writeDomains: Set<Domain>;
  const readOnly = Boolean(values["read-only"]) || /^(1|true|yes)$/i.test(envv("ADO_MCP_READ_ONLY") ?? "");
  if (readOnly) writeDomains = new Set();
  else if (values["allow-write"] !== undefined) writeDomains = new Set(domainList(values["allow-write"], "--allow-write"));
  else writeDomains = new Set(domains);
  for (const d of [...writeDomains]) if (!domains.has(d)) writeDomains.delete(d);

  const maxBatch = Number(values["max-batch"] ?? 50);
  if (!Number.isInteger(maxBatch) || maxBatch < 1 || maxBatch > 500) throw new Error("--max-batch must be between 1 and 500");

  const cliConfirm = values["confirm-writes"]?.toLowerCase();
  if (cliConfirm !== undefined && cliConfirm !== "all" && cliConfirm !== "batch") throw new Error('--confirm-writes must be "all" or "batch".');

  const projects = list(values.projects ?? envv("ADO_MCP_PROJECTS")).map((p) => p.toLowerCase());

  let config: Config = {
    collectionUrl: url,
    auth,
    projects,
    domains,
    writeDomains,
    enableDestructive: Boolean(values["enable-destructive"]) && !readOnly,
    caFile: values["ca-file"] || envv("ADO_MCP_CA_FILE"),
    useSystemCa: Boolean(values["use-system-ca"]),
    license: values.license || envv("ADO_MCP_LICENSE"),
    dataDir: values["data-dir"] ?? env.ADO_MCP_DATA_DIR ?? join(homedir(), ".jr-devtools", "ado-server-mcp"),
    maxBatch,
    maxBatchSource: values["max-batch"] !== undefined ? "--max-batch" : undefined,
    maxOutput: 60_000,
    confirmWrites: cliConfirm === "batch" ? "batch" : "all",
    confirmWritesLocked: cliConfirm === "all",
    deniedFields: [],
    deniedActions: [],
    auditPath: values["audit-log"] || envv("ADO_MCP_AUDIT_LOG"),
    templates: [],
    undoRetentionDays: 30,
    policySources: [],
    policyLicenses: [],
  };

  // Policies: the machine sources always apply (fail closed), the user policy is merged on top. The collection policy is
  // added later by applyCollectionPolicy(). The most restrictive setting wins; nothing is ever ignored.
  const sources: Array<{ ref: PolicySourceRef; label: string }> = [];
  for (const ref of opts.machineSources ?? machinePolicySources(env)) sources.push({ ref, label: ref.label });
  const userPath = values.policy || envv("ADO_MCP_POLICY");
  if (userPath) sources.push({ ref: { label: `user: ${userPath}`, file: userPath }, label: `user: ${userPath}` });
  for (const { ref, label } of sources) config = mergePolicy(config, loadPolicySource(ref, DOMAINS), label);
  return config;
}

export const helpText = HELP;
