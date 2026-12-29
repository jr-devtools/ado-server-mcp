// Builds build/ado-server-mcp-<version>.mcpb: dist + production node_modules + manifest.
// Uses `npx @anthropic-ai/mcpb pack` when available, otherwise the built-in zip writer.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createZip } from "./zip.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const stage = join(root, "build", "mcpb-stage");
const out = join(root, "build", `ado-server-mcp-${pkg.version}.mcpb`);
const win = process.platform === "win32";

function run(cmd, args, cwd, opts = {}) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: win, ...opts });
  return r.status === 0;
}

if (!run("npm", ["run", "build"], root)) process.exit(1);
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true });
for (const f of ["package.json", "package-lock.json", "LICENSE.md", "PRIVACY.md", "SECURITY.md", "README.md"]) {
  if (existsSync(join(root, f))) cpSync(join(root, f), join(stage, f));
}
cpSync(join(root, "packages", "mcpb", "icon.png"), join(stage, "icon.png"));
const manifest = JSON.parse(readFileSync(join(root, "packages", "mcpb", "manifest.json"), "utf8"));
manifest.version = pkg.version;
writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

if (!run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage)) {
  console.error("npm ci failed");
  process.exit(1);
}
rmSync(out, { force: true });
let packed = false;
if (run("npx", ["--yes", "@anthropic-ai/mcpb", "pack", stage, out], root, { stdio: ["ignore", "inherit", "inherit"] }) && existsSync(out)) {
  packed = true;
} else {
  console.error("@anthropic-ai/mcpb not available; using the built-in zip writer");
  createZip(out, ["."], stage);
  packed = existsSync(out);
}
if (!packed) {
  console.error("Could not create the .mcpb.");
  process.exit(1);
}
console.log(`Created ${out}`);
