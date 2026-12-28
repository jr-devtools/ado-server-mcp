import type { AdoClient } from "./client.js";
import { DOMAINS, mergePolicy, type Config } from "./config.js";
import { parsePolicy } from "./policy.js";
import { enc, values } from "./tools/common.js";

/** Name of the Git repository that holds the collection policy (matched case-insensitively). */
export const POLICY_REPO = "ado-server-mcp-policy";
const POLICY_FILE = "/policy.json";
const LICENSE_FILE = "/license.lic";

const status = (err: unknown): number | undefined => (err as { status?: number }).status;

/**
 * Merges the collection policy (file /policy.json in the repository ado-server-mcp-policy, any project) into the config.
 * No such repository means no collection policy. Anything else that goes wrong throws: fail closed.
 */
export async function applyCollectionPolicy(config: Config, client: AdoClient): Promise<Config> {
  const loc = config.collectionPolicyLocation;
  const name = loc?.repository ?? POLICY_REPO;
  const where = loc?.project ? `project ${loc.project}` : "the collection";
  let repos: any[];
  try {
    const path = loc?.project ? `${enc(loc.project)}/_apis/git/repositories` : "_apis/git/repositories";
    repos = values(await client.request<any>({ path, apiVersion: "7.0" }));
  } catch (err) {
    if (status(err) === 404 && !loc?.project) return requireCheck(config, name);
    // A wrong PAT or password is the real problem here: say that first, not something about policies.
    if (status(err) === 401) throw err;
    throw Object.assign(new Error(
      `Listing the repositories failed: ${(err as Error).message.replace(/[.\s]*$/, "")}. ` +
        `The server needs this to check for a collection policy (repository ${name} in ${where}) and does not start without it.`,
    ), { upstream: true });
  }
  const hits = repos.filter((r) => String(r?.name ?? "").toLowerCase() === name.toLowerCase());
  if (hits.length === 0) return requireCheck(config, name);
  // Several repositories with this name (e.g. one created by a contributor in another project): all of them apply.
  // A collection policy can only add restrictions, so an extra one cannot loosen the administrator's policy, and
  // failing instead would let anyone stop the server for everybody. Pin the project in the machine policy to avoid it.
  hits.sort((a, b) => String(a.project?.name ?? "").localeCompare(String(b.project?.name ?? "")));
  // Strict (fail closed on a missing or broken policy.json) when an administrator pinned the location or requires the
  // policy. Otherwise a broken repository is skipped with a warning: by default any contributor can create a repository
  // with this name, and a broken one must not stop the server for the whole collection.
  const strict = Boolean(loc || config.collectionPolicyRequiredBy);
  let out = config;
  let applied = 0;
  for (const repo of hits) {
    let policy;
    try {
      policy = await readPolicy(client, repo, name);
    } catch (err) {
      if (strict || (err as { upstream?: boolean }).upstream) throw err;
      const message = (err as Error).message.replace(/[.\s]*$/, "");
      const warning = `Ignored ${label(repo, name)}: ${message}. Pin the project with "collectionPolicy" in the machine policy to make this an error.`;
      out = { ...out, policyWarnings: [...(out.policyWarnings ?? []), warning] };
      continue;
    }
    out = mergePolicy(out, policy, `collection: ${label(repo, name)}`);
    applied++;
    const token = await readLicenseFile(client, repo, name);
    if (token) out = { ...out, policyLicenses: [...out.policyLicenses, { token, source: `collection: ${label(repo, name)} (license.lic)` }] };
  }
  return applied ? out : requireCheck(out, name);
}

const label = (repo: any, name: string): string => `${repo.project?.name ?? repo.project?.id ?? "?"}/${repo.name ?? name}`;

async function readPolicy(client: AdoClient, repo: any, name: string) {
  const where = label(repo, name);
  let raw: string;
  try {
    raw = await client.request<string>({
      path: `${enc(repo.project?.id ?? repo.project?.name)}/_apis/git/repositories/${enc(repo.id)}/items`,
      query: { path: POLICY_FILE, $format: "text" },
      apiVersion: "7.0",
      text: true,
    });
  } catch (err) {
    const why = status(err) === 404 ? `${POLICY_FILE} does not exist on the default branch` : (err as Error).message;
    throw Object.assign(new Error(`Cannot read the collection policy in ${where}: ${why}.`), { upstream: status(err) !== 404 });
  }
  const policy = parsePolicy(raw, `collection policy ${where}${POLICY_FILE}`, DOMAINS);
  if (policy.collectionPolicy) throw new Error(`Invalid collection policy ${where}${POLICY_FILE}: "collectionPolicy" can only be set in the machine policy.`);
  return policy;
}

/** The optional /license.lic next to /policy.json. 404 means no licence; any other error fails closed like policy.json. */
async function readLicenseFile(client: AdoClient, repo: any, name: string): Promise<string | undefined> {
  try {
    const raw = await client.request<string>({
      path: `${enc(repo.project?.id ?? repo.project?.name)}/_apis/git/repositories/${enc(repo.id)}/items`,
      query: { path: LICENSE_FILE, $format: "text" },
      apiVersion: "7.0",
      text: true,
    });
    return String(raw ?? "").trim() || undefined;
  } catch (err) {
    if (status(err) === 404) return undefined;
    throw Object.assign(new Error(`Cannot read ${LICENSE_FILE} in ${label(repo, name)}: ${(err as Error).message}.`), { upstream: true });
  }
}

function requireCheck(config: Config, name: string): Config {
  if (config.collectionPolicyRequiredBy) {
    const where = config.collectionPolicyLocation?.project ? ` in project ${config.collectionPolicyLocation.project}` : "";
    throw new Error(
      `A collection policy is required by ${config.collectionPolicyRequiredBy} but no repository ${name}${where} was found or readable. ` +
        `Ask your Azure DevOps administrator to create the repository ${name}${where} with a file ${POLICY_FILE}, and to give you read access.`,
    );
  }
  return config;
}
