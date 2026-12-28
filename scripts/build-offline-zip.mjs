// Builds build/ado-server-mcp-<version>-offline.zip: an npm tarball that bundles its dependencies (so
// `npm install -g` works without internet), the .vsix and .mcpb (when present) and INSTALL.txt.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createZip } from "./zip.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const v = pkg.version;
const build = join(root, "build");
const stage = join(build, "offline-stage");
const win = process.platform === "win32";
const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, stdio: "inherit", shell: win }).status === 0;

mkdirSync(build, { recursive: true });
if (!run("npm", ["run", "build"], root)) process.exit(1);
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// Bundled tarball: stage the package with its production node_modules and pack it with bundleDependencies.
const pkgStage = join(build, "offline-pkg");
rmSync(pkgStage, { recursive: true, force: true });
mkdirSync(pkgStage, { recursive: true });
cpSync(join(root, "dist"), join(pkgStage, "dist"), { recursive: true });
for (const f of [...pkg.files.filter((f) => f !== "dist"), "package-lock.json"]) {
  if (existsSync(join(root, f))) cpSync(join(root, f), join(pkgStage, f));
}
const staged = { ...pkg, bundleDependencies: Object.keys(pkg.dependencies ?? {}), scripts: {}, devDependencies: {} };
writeFileSync(join(pkgStage, "package.json"), JSON.stringify(staged, null, 2) + "\n");
if (!run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], pkgStage)) {
  console.error("npm ci failed");
  process.exit(1);
}
const tgz = `jr-devtools-ado-server-mcp-${v}.tgz`;
rmSync(join(stage, tgz), { force: true });
if (!run("npm", ["pack", "--pack-destination", stage], pkgStage)) process.exit(1);
rmSync(pkgStage, { recursive: true, force: true });
const files = [tgz];
const mcpb = join(build, `ado-server-mcp-${v}.mcpb`);
const vsixName = `ado-server-mcp-${v}.vsix`;
if (existsSync(join(build, vsixName))) {
  cpSync(join(build, vsixName), join(stage, vsixName));
  files.push(vsixName);
}
if (existsSync(mcpb)) {
  cpSync(mcpb, join(stage, `ado-server-mcp-${v}.mcpb`));
  files.push(`ado-server-mcp-${v}.mcpb`);
}
const has = (ext) => files.find((f) => f.endsWith(ext));
const steps = [`Offline installation of MCP Server for Azure DevOps Server ${v}`, "", "Requirements: Node.js 22 or newer for the npm package and the VS Code extension (Claude Desktop uses its built-in Node).", ""];
steps.push(`1. Command line / any MCP client (npm)`, `     npm install -g ./${tgz}`, `   Then start it with: ado-server-mcp --url https://your-server/DefaultCollection`, `   (set ADO_MCP_PAT first; see README.md in the package for all options).`, "");
if (has(".vsix")) steps.push("2. Visual Studio Code", `     code --install-extension ./${has(".vsix")}`, "   Then set the collection URL in Settings (ADO Server MCP) and run the command", '   "ADO Server MCP: Set Personal Access Token".', "");
if (has(".mcpb")) steps.push("3. Claude Desktop", `   Double-click ${has(".mcpb")} (or drag it into Claude Desktop > Settings > Extensions),`, "   then fill in the collection URL and your personal access token.", "");
steps.push("Activate a Pro licence (needs access to https://licenses.jr-devtools.com, once):", "     ado-server-mcp activate --key <licence-key> --url https://your-server/DefaultCollection", "   On a machine without internet access, request an offline licence file from support@jr-devtools.com", "   and point ADO_MCP_LICENSE (or --license) at it.", "");
writeFileSync(join(stage, "INSTALL.txt"), steps.join("\n"));
files.push("INSTALL.txt");

const out = join(build, `ado-server-mcp-${v}-offline.zip`);
rmSync(out, { force: true });
createZip(out, files, stage);
console.log(`Created ${out} with: ${files.join(", ")}`);
