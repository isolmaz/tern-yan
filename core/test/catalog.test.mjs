import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { modelInfo } from "../catalog.mjs";

function catalog(t, rows) {
	const dir = mkdtempSync(join(tmpdir(), "oc-catalog-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const db = new DatabaseSync(join(dir, "models.db"));
	db.exec("CREATE TABLE model_cache (provider_id TEXT, updated_at INTEGER, models TEXT)");
	const insert = db.prepare("INSERT INTO model_cache VALUES (?, ?, ?)");
	for (const [provider, at, ...models] of rows) insert.run(provider, at, JSON.stringify(models));
	db.close();
	return dir;
}

const flash = (name, contextWindow) => ({ id: "deepseek/flash", name, contextWindow });

test("a model's name and size come from its own provider's newest list", (t) => {
	const dir = catalog(t, [
		["opencode-go:v3:old", 1, flash("Flash 1", 100)],
		["opencode-go:v3:new", 3, { id: "other", name: "Other" }, flash("Flash 2", 200)],
		["opencode", 9, flash("Wrong provider", 300)],
		["anthropic", 2, { id: "claude-opus-5-6", name: "Claude Opus 5.6", contextWindow: 1_000_000 }],
	]);
	assert.deepEqual(modelInfo(dir, "opencode-go", "deepseek/flash"), { name: "Flash 2", max: 200 });
	assert.deepEqual(modelInfo(dir, "anthropic", "claude-opus-5-6"), { name: "Claude Opus 5.6", max: 1_000_000 });
});

test("an unknown model, a size of nothing and a missing catalog tell nothing", (t) => {
	const dir = catalog(t, [["local", 1, { id: "tiny", name: "Tiny", contextWindow: 0 }]]);
	assert.deepEqual(modelInfo(dir, "local", "gone"), {});
	assert.deepEqual(modelInfo(dir, "local", "tiny"), { name: "Tiny" });
	assert.deepEqual(modelInfo(join(dir, "nowhere"), "local", "tiny"), {});
});
