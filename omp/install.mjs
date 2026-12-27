// Usage: node install.mjs [--remove] [--dry-run]
// Copies yan-bridge.ts into the extensions folder of every omp profile, or removes it again.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const FILE = "yan-bridge.ts";
/** How the bridge file starts; a file with our name but without it belongs to someone else. */
const MARKER = "// yan-bridge:";
const FOREIGN = "unchanged (another extension uses this file name)";

const { values: options } = parseArgs({
  options: { remove: { type: "boolean" }, "dry-run": { type: "boolean" } },
});
const dryRun = options["dry-run"] === true;
const home = process.env.YAN_OMP_HOME || join(homedir(), ".omp");
const source = readFileSync(new URL(FILE, import.meta.url));

function profiles() {
  const root = join(home, "profiles");
  const named = existsSync(root) ? readdirSync(root).sort().map((name) => [name, join(root, name, "agent")]) : [];
  return [["default", join(home, "agent")], ...named].filter(([, agentDir]) => existsSync(agentDir));
}

function apply(agentDir) {
  const folder = join(agentDir, "extensions");
  const target = join(folder, FILE);
  const current = existsSync(target) ? readFileSync(target) : undefined;
  if (current && !current.toString("utf8").startsWith(MARKER)) return FOREIGN;

  if (options.remove) {
    if (!current) return "unchanged";
    if (!dryRun) rmSync(target);
    return "removed";
  }

  if (current?.equals(source)) return "unchanged";
  if (!dryRun) {
    mkdirSync(folder, { recursive: true });
    // omp may start at any moment and must not import half a file.
    const temp = `${target}.tmp`;
    writeFileSync(temp, source);
    renameSync(temp, target);
  }
  return current ? "updated" : "installed";
}

const found = profiles();
if (found.length === 0) {
  console.error(`No omp profiles in ${home}`);
  process.exitCode = 1;
}
for (const [name, agentDir] of found) {
  const result = apply(agentDir);
  if (result === FOREIGN && !options.remove) process.exitCode = 1;
  console.log(`${name}: ${result}${dryRun ? " (dry run)" : ""}`);
}
