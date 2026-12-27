import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPT = join(import.meta.dirname, "..", "..", "tests", "make-home.mjs");
const make = (dir) => spawnSync(process.execPath, [SCRIPT, dir], { encoding: "utf8" });

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "yan-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a folder with someone else's files is refused and stays as it is", (t) => {
  const root = scratch(t);
  mkdirSync(join(root, "projects"));
  writeFileSync(join(root, "projects", "thesis.txt"), "mine");
  const { status, stderr } = make(root);
  assert.notEqual(status, 0);
  assert.match(stderr, /not empty/);
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), ["projects", join("projects", "thesis.txt")]);
  assert.equal(readFileSync(join(root, "projects", "thesis.txt"), "utf8"), "mine");
});

test("a sample home is made in a new or empty folder and can be made again", (t) => {
  const root = scratch(t);
  for (const dir of [root, join(root, "deep", "new")]) {
    const first = make(dir);
    assert.deepEqual([first.status, first.stdout.trim()], [0, join(dir, "omp")], first.stderr);
    writeFileSync(join(dir, "omp", "left-by-a-run"), "");
    writeFileSync(join(dir, "note.txt"), "mine");
    const again = make(dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(existsSync(join(dir, "omp", "left-by-a-run")), false);
    assert.equal(existsSync(join(dir, "omp", "agent", "agent.db")), true);
    assert.equal(readFileSync(join(dir, "note.txt"), "utf8"), "mine");
  }
});
