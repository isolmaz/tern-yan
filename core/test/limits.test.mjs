import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { attribute, paces, readAccounts as readNamed, spendInWindow } from "../limits.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 20, 12);

const TABLE = `CREATE TABLE IF NOT EXISTS usage_history (
	id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL, provider TEXT NOT NULL,
	account_key TEXT NOT NULL, email TEXT, account_id TEXT, limit_id TEXT NOT NULL, label TEXT NOT NULL,
	window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER)`;

/** Creates one profile per entry of `profiles`, each with its own database holding the given rows. */
/** What omp calls the logins it knows; Antigravity's is not among them. */
const NAMES = {
	anthropic: "Anthropic (Claude Pro/Max)",
	"opencode-go": "OpenCode Go",
	"openai-codex": "ChatGPT Plus/Pro (Codex Subscription)",
};
const readAccounts = (roots, now) => readNamed(roots, now, NAMES);

function setup(t, profiles) {
	const home = mkdtempSync(join(tmpdir(), "oc-limits-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return Object.entries(profiles).map(([id, rows]) => {
		const dir = join(home, id, "agent");
		mkdirSync(dir, { recursive: true });
		const db = new DatabaseSync(join(dir, "agent.db"));
		db.exec(TABLE);
		const insert = db.prepare(
			`INSERT INTO usage_history (recorded_at, provider, account_key, limit_id, label, window_label, used_fraction, resets_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const row of rows) {
			insert.run(row.at, row.provider, row.key, row.limit, row.limit, row.window, row.used, row.resets);
		}
		db.close();
		return { id, dir };
	});
}

const five = (at, used, resets, extra) => ({
	at,
	used,
	resets,
	provider: "anthropic",
	key: "key-one",
	limit: "anthropic:5h",
	window: "5 Hour",
	...extra,
});
const week = (at, used, resets, extra) =>
	five(at, used, resets, { limit: "anthropic:7d", window: "7 Day", ...extra });

const only = (t, rows) => {
	const { accounts } = readAccounts(setup(t, { default: rows }), NOW);
	assert.equal(accounts.length, 1);
	return accounts[0];
};

const chat = (id, prof, ...spend) => [
	id,
	{ id, prof, spend: spend.map(([at, provider, cost]) => ({ at, provider, cost })) },
];

test("merges one account used by two profiles, newest reading first", (t) => {
	const resets = NOW + 2 * HOUR;
	const { accounts, byProfile } = readAccounts(
		setup(t, {
			default: [five(NOW - 3 * MINUTE, 0.62, resets), week(NOW - 3 * MINUTE, 0.31, NOW + 3 * DAY)],
			team: [five(NOW - 9 * DAY, 0.95, NOW - 9 * DAY + HOUR), week(NOW - 9 * DAY, 0.8, NOW - 4 * DAY)],
			none: [],
		}),
		NOW,
	);
	assert.equal(accounts.length, 1);
	const { id, ...account } = accounts[0];
	assert.match(id, /^anthropic:[0-9a-f]{8}$/);
	assert.deepEqual(account, {
		name: "Anthropic",
		kind: "5h",
		pct: 62,
		reset: 120,
		week: 31,
		seen: 3,
		level: 1,
		profiles: ["default", "team"],
		windowStart: resets - 5 * HOUR,
	});
	assert.equal(byProfile.get("default").get("anthropic"), id);
	assert.equal(byProfile.get("team").get("anthropic"), id);
	assert.equal(byProfile.get("none").size, 0);
});

test("a profile belongs to the account it used last", (t) => {
	const resets = NOW + HOUR;
	const { accounts, byProfile } = readAccounts(
		setup(t, {
			default: [five(NOW - 2 * DAY, 0.1, NOW - DAY, { key: "key-old" }), five(NOW, 0.2, resets, { key: "key-new" })],
		}),
		NOW,
	);
	assert.equal(accounts.length, 2);
	assert.equal(accounts.find((account) => account.pct === 20).id, byProfile.get("default").get("anthropic"));
});

test("ignores custom rows, limits of a single model and accounts unseen for 14 days", (t) => {
	const resets = NOW + HOUR;
	const { accounts } = readAccounts(
		setup(t, {
			default: [
				week(NOW, 0.4, NOW + DAY),
				week(NOW, 0.99, NOW + DAY, { limit: "anthropic:7d:fable" }),
				five(NOW, 0.5, resets, { provider: "opencode-go", limit: "rolling-5h" }),
				five(NOW, 1, resets, { provider: "opencode-go", limit: "peak", window: "OFF-PEAK 1x" }),
				five(NOW - 15 * DAY, 0.5, resets, { provider: "stencil", limit: "stencil:5h" }),
			],
		}),
		NOW,
	);
	assert.deepEqual(
		accounts.map(({ name, kind, pct }) => [name, kind, pct]),
		[
			["Anthropic", "week", 40],
			["OpenCode Go", "5h", 50],
		],
	);
});

test("a stale account goes after 3 days, one whose window still runs stays", (t) => {
	const go = (at, resets, key) => five(at, 0.5, resets, { provider: "opencode-go", limit: "rolling-5h", key });
	const { accounts, byProfile } = readAccounts(
		setup(t, {
			default: [go(NOW - 3 * DAY, NOW - 2 * DAY, "key-gone")],
			team: [go(NOW - 3 * DAY + MINUTE, NOW - 2 * DAY, "key-stale")],
			lab: [week(NOW - 6 * DAY, 0.4, NOW + DAY)],
		}),
		NOW,
	);
	assert.deepEqual(
		accounts.map(({ name, stale, pct }) => [name, stale, pct]),
		[
			["OpenCode Go", true, undefined],
			["Anthropic", undefined, 40],
		],
	);
	assert.equal(byProfile.get("default").size, 0);
	assert.equal(byProfile.get("team").get("opencode-go"), accounts[0].id);
});

test("accounts that share a name show up to two of their profiles", (t) => {
	const go = (key) => five(NOW, 0.5, NOW + HOUR, { provider: "opencode-go", limit: "rolling-5h", key });
	const { accounts } = readAccounts(
		setup(t, {
			default: [five(NOW, 0.5, NOW + HOUR), go("key-one")],
			team: [go("key-two")],
			side: [go("key-two")],
			work: [go("key-three")],
			lab: [go("key-three")],
			lab2: [go("key-three")],
			lab3: [go("key-three")],
		}),
		NOW,
	);
	assert.deepEqual(
		accounts.map((account) => account.name),
		["Anthropic", "OpenCode Go (default)", "OpenCode Go (team, side)", "OpenCode Go (work, lab +2)"],
	);
});

test("two accounts of one provider in one profile keep their numbers", (t) => {
	const one = five(NOW - 10 * MINUTE, 0.2, NOW + HOUR);
	const two = five(NOW, 0.7, NOW + HOUR, { key: "key-two" });
	const named = (rows) =>
		readAccounts(setup(t, { default: rows }), NOW).accounts.map(({ id, name }) => `${id} ${name}`).sort();
	const names = named([one, two]);
	assert.deepEqual(names.map((text) => text.slice(text.indexOf(" ") + 1)), ["Anthropic (default)", "Anthropic (default) 2"]);
	assert.deepEqual(named([{ ...two, at: NOW - 20 * MINUTE }, one]), names, "read in the other order");
});

test("a limit omp stopped reading gives way to the ones it still reads", (t) => {
	const weekly = only(t, [five(NOW - 4 * DAY, 0.4, NOW - 4 * DAY + HOUR), week(NOW, 0.93, NOW + 2 * DAY)]);
	assert.deepEqual([weekly.kind, weekly.pct], ["week", 93]);

	const renamed = [
		five(NOW - 2 * DAY, 0.96, NOW - 2 * DAY + HOUR, { limit: "anthropic:old" }),
		five(NOW, 0.95, NOW + HOUR),
	];
	assert.equal(only(t, renamed).pct, 95);

	const missedOnce = [five(NOW - 61 * MINUTE, 0.5, NOW + HOUR), week(NOW, 0.3, NOW + DAY)];
	assert.equal(only(t, missedOnce).kind, "5h", "missing from a single reading");
});

test("Antigravity reports its shared Claude & GPT limit, other providers their fullest one", (t) => {
	const antigravity = (limit, used) =>
		five(NOW, used, NOW + HOUR, { provider: "google-antigravity", limit: `google-antigravity:${limit}` });
	const cursor = (limit, used) => five(NOW, used, NOW + DAY, { provider: "cursor", limit, window: "Monthly" });
	const { accounts } = readAccounts(
		setup(t, {
			default: [
				antigravity("google:default:gemini-5h", 0.9),
				antigravity("anthropic:default:3p-5h", 0.3),
				cursor("cursor:usd:api", 0.2),
				cursor("cursor:usd:auto", 0.7),
			],
		}),
		NOW,
	);
	assert.deepEqual(
		accounts.map(({ name, kind, pct }) => [name, kind, pct]),
		[
			["google-antigravity", "5h", 30],
			["cursor", "month", 70],
		],
	);
});

test("a window that already reset shows no percent", (t) => {
	const account = only(t, [
		five(NOW - 90 * MINUTE, 0.5, NOW - 20 * MINUTE),
		five(NOW - 60 * MINUTE, 0.95, NOW - 20 * MINUTE),
		week(NOW - 60 * MINUTE, 0.4, NOW + DAY),
	]);
	assert.equal(account.stale, true);
	assert.equal(account.level, 0);
	assert.equal(account.week, 40);
	assert.equal(account.windowStart, NOW - 20 * MINUTE);
	for (const key of ["pct", "reset", "eta"]) assert.ok(!(key in account), key);
});

test("a reading taken before the window opened holds for one window", (t) => {
	const fresh = only(t, [five(NOW - HOUR, 0, null)]);
	assert.equal(fresh.pct, 0);
	assert.ok(!("reset" in fresh));
	assert.equal(only(t, [five(NOW - 6 * HOUR, 0, null)]).stale, true);
});

test("warns from 60 and from 90 percent", (t) => {
	const level = (used) => only(t, [five(NOW, used, NOW + HOUR)]).level;
	assert.deepEqual([0.59, 0.6, 0.89, 0.9, 1].map(level), [0, 1, 1, 2, 2]);
});

test("tells when the limit is full at the current pace", (t) => {
	const resets = NOW + 200 * MINUTE;
	const eta = (...rows) => only(t, rows).eta;
	assert.equal(eta(five(NOW - 30 * MINUTE, 0.4, resets), five(NOW, 0.5, resets + 1000)), 150);
	assert.equal(eta(five(NOW - 61 * MINUTE, 0.2, resets), five(NOW - MINUTE, 0.6, resets)), 59);
});

test("gives no time to full without a rising trend that ends before the reset", (t) => {
	const resets = NOW + 200 * MINUTE;
	const eta = (...rows) => only(t, rows).eta;
	const half = five(NOW, 0.5, resets);
	assert.equal(eta(five(NOW - 30 * MINUTE, 0.4, NOW + 100 * MINUTE), five(NOW, 0.5, NOW + 100 * MINUTE)), undefined);
	assert.equal(eta(five(NOW - 30 * MINUTE, 0.5, resets), half), undefined);
	assert.equal(eta(five(NOW - 30 * MINUTE, 0.6, resets), half), undefined);
	assert.equal(eta(five(NOW - 4 * MINUTE, 0.4, resets), half), undefined);
	assert.equal(eta(five(NOW - 30 * MINUTE, 0.1, NOW - 10 * MINUTE), half), undefined);
	assert.equal(eta(half), undefined);
});

test("tells what part of the limit goes unused at the current pace", (t) => {
	const resets = NOW + 100 * MINUTE;
	const outlook = (...rows) => {
		const { eta, unused } = only(t, rows);
		return { eta, unused };
	};
	const half = five(NOW, 0.5, resets);
	assert.deepEqual(outlook(five(NOW - 30 * MINUTE, 0.44, resets), half), { eta: undefined, unused: 30 });
	assert.deepEqual(outlook(five(NOW - 40 * MINUTE, 0.44, resets), five(NOW - 10 * MINUTE, 0.5, resets)), { eta: undefined, unused: 28 });
	assert.deepEqual(outlook(five(NOW - 30 * MINUTE, 0.5, resets), half), { eta: undefined, unused: 50 });
	assert.deepEqual(outlook(five(NOW - 30 * MINUTE, 0.3, resets), half), { eta: 75, unused: undefined });
	assert.deepEqual(outlook(half), { eta: undefined, unused: undefined });
	assert.deepEqual(outlook(five(NOW - 30 * MINUTE, 0.9, resets), five(NOW, 1, resets)), { eta: undefined, unused: undefined });
});

test("skips a missing or locked database for this round", (t) => {
	const roots = setup(t, {
		default: [five(NOW, 0.5, NOW + HOUR)],
		team: [five(NOW, 0.4, NOW + HOUR, { key: "key-two" })],
	});
	const writer = new DatabaseSync(join(roots[1].dir, "agent.db"));
	writer.exec("BEGIN EXCLUSIVE");
	const all = [...roots, { id: "gone", dir: join(roots[0].dir, "nowhere") }];
	try {
		const { accounts, byProfile } = readAccounts(all, NOW);
		assert.deepEqual(
			accounts.map((account) => account.pct),
			[50],
		);
		assert.equal(byProfile.get("team").size, 0);
	} finally {
		writer.exec("ROLLBACK");
		writer.close();
	}
	assert.equal(readAccounts(all, NOW).accounts.length, 2);
});

test("splits an account's percent over the chats of all its profiles", (t) => {
	const { accounts, byProfile } = readAccounts(
		setup(t, { default: [five(NOW, 0.62, NOW + HOUR)], team: [five(NOW, 0.62, NOW + HOUR)] }),
		NOW,
	);
	const inside = NOW - HOUR;
	const sessions = new Map([
		chat("a", "default", [inside, "anthropic", 1], [NOW - 5 * HOUR, "anthropic", 100]),
		chat("b", "team", [inside, "anthropic", 0.5], [inside, "anthropic", 0.5]),
		chat("c", "team", [inside, "anthropic", 1], [inside, "unlimited", 50]),
		chat("d", "team", [NOW - 5 * HOUR, "anthropic", 3]),
	]);
	const result = attribute(sessions, accounts, byProfile, NOW);
	assert.deepEqual([...result.keys()], ["a", "b", "c"]);
	const uses = [...result.values()].map((entry) => entry.use);
	assert.equal(
		uses.reduce((sum, use) => sum + use),
		62,
	);
	assert.ok(uses.every((use) => use === 20 || use === 21));
	assert.deepEqual(result.get("a"), { acct: accounts[0].id, cost: 1, use: result.get("a").use });

	const spent = spendInWindow(sessions, accounts, byProfile);
	assert.deepEqual([...spent.bySession], [["a", 1], ["b", 1], ["c", 1]]);
	assert.deepEqual([...spent.byAccount.keys()], [accounts[0].id]);
});

test("a chat on several accounts reports the highest use, and a stale account only cost", (t) => {
	const codex = { provider: "openai-codex", limit: "openai-codex:primary", window: "30 days" };
	const go = { provider: "opencode-go", limit: "rolling-5h" };
	const { accounts, byProfile } = readAccounts(
		setup(t, {
			default: [
				five(NOW, 0.1, NOW + HOUR),
				five(NOW, 0.8, NOW + DAY, codex),
				five(NOW - 2 * HOUR, 0.9, NOW - HOUR, go),
			],
		}),
		NOW,
	);
	const at = NOW - MINUTE;
	const result = attribute(
		new Map([
			chat("both", "default", [at, "anthropic", 6], [at, "openai-codex", 1], [at, "opencode-go", 2]),
			chat("stale", "default", [at, "opencode-go", 3]),
		]),
		accounts,
		byProfile,
		NOW,
	);
	const idOf = (name) => accounts.find((account) => account.name === name).id;
	assert.deepEqual(result.get("both"), { acct: idOf("ChatGPT Plus/Pro"), cost: 9, use: 80 });
	assert.deepEqual(result.get("stale"), { acct: idOf("OpenCode Go"), cost: 3 });
});

test("reading leaves the databases as they were and creates none", (t) => {
	const roots = setup(t, { default: [five(NOW, 0.5, NOW + HOUR)] });
	const file = join(roots[0].dir, "agent.db"), before = readFileSync(file);
	const bare = join(roots[0].dir, "..", "bare");
	mkdirSync(bare);
	assert.equal(readAccounts([...roots, { id: "bare", dir: bare }], NOW).accounts.length, 1);
	assert.deepEqual(readFileSync(file), before);
	assert.deepEqual(readdirSync(bare), []);
});

/** `paces` over one profile's readings, as {chat: use}. */
const pacesOf = (t, rows, ...chats) => {
	const result = paces(new Map(chats), readAccounts(setup(t, { default: rows }), NOW), NOW);
	return Object.fromEntries(Array.from(result, ([id, { use }]) => [id, use]));
};

test("speed is known right after a reset, from what earlier windows cost", (t) => {
	const reset = NOW - 10 * MINUTE;
	const rows = [five(reset - MINUTE, 0.5, reset), five(NOW, 0, reset + 5 * HOUR)];
	const chats = [chat("old", "default", [NOW - 3 * HOUR, "anthropic", 96]), chat("busy", "default", [reset - 2 * MINUTE, "anthropic", 4])];
	// $100 took 50%, so $4 in half an hour goes at $40, or 20%, in 5 hours.
	assert.deepEqual(pacesOf(t, rows, ...chats), { busy: 20 });
});

test("speed counts the last 30 minutes only and fades with time", (t) => {
	const rows = [five(NOW - HOUR, 0.4, NOW + HOUR)];
	const base = chat("base", "default", [NOW - 2 * HOUR, "anthropic", 80]);
	const at = (minutes) => pacesOf(t, rows, base, chat("a", "default", [NOW - minutes * MINUTE, "anthropic", 6]));
	assert.deepEqual(at(29), { a: 30 });
	assert.deepEqual(at(30), {});
});

test("spending on top of a full limit does not make a dollar look cheaper", (t) => {
	const reset = NOW + HOUR;
	const rows = [five(NOW - 2 * HOUR, 1, reset), five(NOW - HOUR, 1, reset)];
	const chats = [chat("a", "default", [NOW - 3 * HOUR, "anthropic", 100], [NOW - 90 * MINUTE, "anthropic", 300], [NOW - MINUTE, "anthropic", 1])];
	assert.deepEqual(pacesOf(t, rows, ...chats), { a: 10 });
});

test("a reset time that keeps moving does not count the same use twice", (t) => {
	const rows = [five(NOW - 2 * HOUR, 0.2, NOW + HOUR), five(NOW - HOUR, 0.4, NOW + HOUR + 5 * MINUTE)];
	const chats = [chat("a", "default", [NOW - 3 * HOUR, "anthropic", 50], [NOW - 90 * MINUTE, "anthropic", 50], [NOW - MINUTE, "anthropic", 2])];
	assert.deepEqual(pacesOf(t, rows, ...chats), { a: 8 });
});

test("a weekly limit is measured over 5 hours too, and without a reading there is no speed", (t) => {
	const spent = [[NOW - DAY, "anthropic", 200], [NOW - MINUTE, "anthropic", 5]];
	assert.deepEqual(pacesOf(t, [week(NOW - HOUR, 0.4, NOW + 3 * DAY)], chat("a", "default", ...spent)), { a: 10 });
	assert.deepEqual(pacesOf(t, [five(NOW - HOUR, 0, NOW + HOUR)], chat("a", "default", ...spent)), {});
	assert.deepEqual(pacesOf(t, [], chat("a", "default", ...spent)), {});
});

test("a chat on two accounts goes by the faster one", (t) => {
	const go = { provider: "opencode-go", limit: "rolling-5h", key: "key-go" };
	const roots = setup(t, { default: [five(NOW - HOUR, 0.2, NOW + HOUR), five(NOW - HOUR, 0.8, NOW + HOUR, go)] });
	const recorded = readAccounts(roots, NOW);
	const both = chat("both", "default", ...["anthropic", "opencode-go"].flatMap((p) => [[NOW - 2 * HOUR, p, 100], [NOW - MINUTE, p, 2]]));
	const { id } = recorded.accounts.find(({ name }) => name === "OpenCode Go");
	assert.deepEqual(paces(new Map([both]), recorded, NOW).get("both"), { use: 16, acct: id });
});
