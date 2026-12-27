import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../install.mjs", import.meta.url));
const source = readFileSync(new URL("../yan-bridge.ts", import.meta.url));

/** An omp home with three profiles; `work` already has an extension of its own. */
function ompHome(t) {
  const home = mkdtempSync(join(tmpdir(), "yan-install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agents = [join(home, "agent"), join(home, "profiles", "play", "agent"), join(home, "profiles", "work", "agent")];
  for (const agent of agents) {
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "config.yml"), "theme: dark\r\n");
  }
  mkdirSync(join(home, "profiles", "leftover"));
  mkdirSync(join(agents[2], "extensions"));
  writeFileSync(join(agents[2], "extensions", "mine.ts"), "export default () => {};\n");

  const run = (...args) => {
    const { status, stdout } = spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, YAN_OMP_HOME: home },
      encoding: "utf8",
    });
    return { status, lines: stdout.trim().split(/\r?\n/) };
  };
  const files = agents.map((agent) => join(agent, "extensions", "yan-bridge.ts"));
  const othersUntouched = () => {
    for (const agent of agents) assert.equal(readFileSync(join(agent, "config.yml"), "utf8"), "theme: dark\r\n");
    assert.equal(readFileSync(join(agents[2], "extensions", "mine.ts"), "utf8"), "export default () => {};\n");
  };
  return { home, files, run, othersUntouched };
}

test("installs into every profile, updates old copies and leaves the rest alone", (t) => {
  const { home, files, run, othersUntouched } = ompHome(t);
  assert.deepEqual(run(), { status: 0, lines: ["default: installed", "play: installed", "work: installed"] });
  for (const file of files) assert.ok(readFileSync(file).equals(source));
  assert.deepEqual(readdirSync(join(home, "profiles", "work", "agent", "extensions")).sort(), [
    "mine.ts",
    "yan-bridge.ts",
  ]);
  assert.deepEqual(readdirSync(join(home, "profiles", "leftover")), []);

  assert.deepEqual(run().lines, ["default: unchanged", "play: unchanged", "work: unchanged"]);

  writeFileSync(files[1], `${source.toString("utf8").split("\n", 1)[0]}\nexport default () => {};\n`);
  assert.deepEqual(run().lines, ["default: unchanged", "play: updated", "work: unchanged"]);
  assert.ok(readFileSync(files[1]).equals(source));
  othersUntouched();
});

test("a dry run reports the work and does none of it", (t) => {
  const { files, run } = ompHome(t);
  assert.deepEqual(run("--dry-run").lines, [
    "default: installed (dry run)",
    "play: installed (dry run)",
    "work: installed (dry run)",
  ]);
  for (const file of files) assert.ok(!existsSync(file));

  run();
  assert.equal(run("--remove", "--dry-run").lines[0], "default: removed (dry run)");
  for (const file of files) assert.ok(existsSync(file));
});

test("removes only our file", (t) => {
  const { files, run, othersUntouched } = ompHome(t);
  run();
  assert.deepEqual(run("--remove"), { status: 0, lines: ["default: removed", "play: removed", "work: removed"] });
  for (const file of files) assert.ok(!existsSync(file));
  assert.equal(run("--remove").lines[0], "default: unchanged");
  othersUntouched();
});

test("a foreign file with our name is neither replaced nor removed", (t) => {
  const { files, run } = ompHome(t);
  const foreign = "export default () => {}; // yan-bridge: not ours\n";
  mkdirSync(join(files[0], ".."));
  writeFileSync(files[0], foreign);

  const installed = run();
  assert.equal(installed.status, 1);
  assert.match(installed.lines[0], /^default: unchanged \(/);
  assert.equal(installed.lines[1], "play: installed");
  assert.equal(run("--remove").status, 0);
  assert.equal(readFileSync(files[0], "utf8"), foreign);
});
