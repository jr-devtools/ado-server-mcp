// Copies the built server (../../dist) and its production dependencies into ./server.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(here, "..", "..");
const server = join(here, "server");
if (!existsSync(join(root, "dist", "index.js"))) {
  console.error("Run `npm run build` in the repository root first.");
  process.exit(1);
}
rmSync(server, { recursive: true, force: true });
mkdirSync(server, { recursive: true });
cpSync(join(root, "dist"), join(server, "dist"), { recursive: true });
// package.json carries "type": "module", which dist/ needs.
for (const f of ["package.json", "package-lock.json"]) cpSync(join(root, f), join(server, f));
const r = spawnSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
  cwd: server,
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (r.status !== 0) process.exit(r.status ?? 1);
