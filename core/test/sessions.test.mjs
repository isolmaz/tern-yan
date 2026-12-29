import assert from "node:assert/strict";
import {
	appendFileSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { currentAccounts } from "../model.mjs";
import { folderKind, profileRoots, projectId, readPeek, SessionIndex } from "../sessions.mjs";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const NOW = Date.UTC(2026, 11, 20, 12);
const CWD = "C:\\work\\app";

function setup(t) {
	const ompHome = mkdtempSync(join(tmpdir(), "oc-sessions-"));
	t.after(() => rmSync(ompHome, { recursive: true, force: true }));
	const cacheFile = join(ompHome, "data", "cache.json");
	const chatFile = (id, agent = "agent") => join(ompHome, agent, "sessions", "-work-app", `2026-12-20_${id}.jsonl`);
	return { ompHome, cacheFile, chatFile, index: new SessionIndex({ ompHome, cacheFile }) };
}

const line = (record) => `${JSON.stringify(record)}\n`;
const stamp = (at) => new Date(at).toISOString();

/** omp's title slot: always 256 bytes, so a long title is cut. */
function slot(title) {
	const record = { type: "title", v: 1, title, pad: "" };
	while (Buffer.byteLength(JSON.stringify(record)) > 255) record.title = Array.from(record.title).slice(0, -1).join("");
	record.pad = " ".repeat(255 - Buffer.byteLength(JSON.stringify(record)));
	return line(record);
}

const header = (id, extra) =>
	line({ type: "session", version: 3, id, timestamp: stamp(NOW - 60 * MINUTE), cwd: CWD, ...extra });

/** A message keeps its id and time in a copy, so here the time makes the id. */
const ask = (at, text = "hello") =>
	line({ type: "message", id: `m${at}`, timestamp: stamp(at), message: { role: "user", content: [{ type: "text", text }] } });

const answer = (at, total, provider = "anthropic") =>
	line({
		type: "message",
		id: `m${at}`,
		timestamp: stamp(at),
		message: { role: "assistant", content: [], provider, model: "m", usage: { cost: { total } }, stopReason: "stop" },
	});

function put(file, text, at) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
	utimesSync(file, at / 1000, at / 1000);
}

function add(file, text, at) {
	appendFileSync(file, text);
	utimesSync(file, at / 1000, at / 1000);
}

/** Replaces bytes in place, keeping the file's size and the given write time. */
function overwrite(file, from, to, at) {
	assert.equal(Buffer.byteLength(from), Buffer.byteLength(to));
	const position = readFileSync(file).indexOf(from);
	assert.ok(position >= 0);
	const handle = openSync(file, "r+");
	writeSync(handle, to, position);
	closeSync(handle);
	utimesSync(file, at / 1000, at / 1000);
}

const costs = (session) => session.spend.map((entry) => entry.cost);

test("lists the chats of every profile that has an agent folder", async (t) => {
	const { ompHome, index, chatFile } = setup(t);
	mkdirSync(join(ompHome, "profiles", "empty"), { recursive: true });
	const first = chatFile("a");
	const second = chatFile("b", join("profiles", "team", "agent"));
	put(first, slot("First") + header("a") + ask(NOW - 9 * MINUTE) + answer(NOW - 8 * MINUTE, 1), NOW);
	put(second, slot("") + header("b"), NOW - 5 * MINUTE);

	assert.deepEqual(
		profileRoots(ompHome).map((root) => root.id),
		["default", "team"],
	);
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual(index.sessions.get("a"), {
		id: "a",
		file: first,
		parts: [{ id: "a", file: first }],
		prof: "default",
		cwd: CWD,
		title: "First",
		lastAt: NOW - 8 * MINUTE,
		spend: [{ at: NOW - 8 * MINUTE, provider: "anthropic", cost: 1 }],
		cost: 1,
	});
	const untitled = index.sessions.get("b");
	assert.equal(untitled.prof, "team");
	assert.equal(untitled.title, null);
	assert.equal(untitled.lastAt, NOW - 5 * MINUTE);
	assert.equal(await index.refresh(NOW), false);
});

test("reads only appended bytes and waits for the rest of a half-written line", async (t) => {
	const { index, chatFile } = setup(t);
	const file = chatFile("a");
	put(file, slot("A") + header("a") + answer(NOW - 9 * MINUTE, 1), NOW - 9 * MINUTE);
	await index.refresh(NOW);

	const last = answer(NOW - 7 * MINUTE, 3);
	overwrite(file, '"total":1', '"total":7', NOW - 8 * MINUTE);
	add(file, answer(NOW - 8 * MINUTE, 2) + last.slice(0, 60), NOW - 8 * MINUTE);
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual(costs(index.sessions.get("a")), [1, 2]);

	add(file, last.slice(60), NOW - 7 * MINUTE);
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual(costs(index.sessions.get("a")), [1, 2, 3]);
	assert.equal(index.sessions.get("a").lastAt, NOW - 7 * MINUTE);
});

test("does not open a file whose size and time are unchanged", async (t) => {
	const { index, chatFile } = setup(t);
	const file = chatFile("a");
	put(file, slot("Old") + header("a") + answer(NOW - 9 * MINUTE, 1), NOW);
	await index.refresh(NOW);
	overwrite(file, '"Old"', '"New"', NOW);
	assert.equal(await index.refresh(NOW), false);
	assert.equal(index.sessions.get("a").title, "Old");
});

test("picks up a title rewritten at the head", async (t) => {
	const { index, chatFile } = setup(t);
	const file = chatFile("a");
	put(file, slot("Before") + header("a") + ask(NOW - 9 * MINUTE), NOW - 9 * MINUTE);
	await index.refresh(NOW);
	overwrite(file, slot("Before"), slot("A longer title, ş"), NOW - 8 * MINUTE);
	assert.equal(await index.refresh(NOW), true);
	assert.equal(index.sessions.get("a").title, "A longer title, ş");
});

test("takes the title of a file without a title slot from its records", async (t) => {
	const { index, chatFile } = setup(t);
	const file = chatFile("a");
	put(file, header("a", { title: "At start" }), NOW - 9 * MINUTE);
	await index.refresh(NOW);
	assert.equal(index.sessions.get("a").title, "At start");
	add(file, line({ type: "title_change", timestamp: stamp(NOW), title: "Renamed" }), NOW);
	await index.refresh(NOW);
	assert.equal(index.sessions.get("a").title, "Renamed");
});

test("gives the whole title when the slot holds only its start", async (t) => {
	const { index, chatFile } = setup(t);
	const change = (title) => line({ type: "title_change", timestamp: stamp(NOW), title, source: "user" });
	const titles = { quotes: '"ı" '.repeat(50).trim(), faces: "😀".repeat(200), plain: "x".repeat(300) };
	for (const [id, title] of Object.entries(titles)) {
		assert.ok(JSON.parse(slot(title)).title.length < title.length);
		put(chatFile(id), slot(title) + header(id) + change(title), NOW - MINUTE);
	}
	put(chatFile("room"), slot("Same start") + header("room") + change("Same start, longer"), NOW - MINUTE);
	await index.refresh(NOW);
	for (const [id, title] of Object.entries(titles)) assert.equal(index.sessions.get(id).title, title, id);
	assert.equal(index.sessions.get("room").title, "Same start", "a slot with room holds the whole title");

	overwrite(chatFile("plain"), slot(titles.plain), slot("xxx"), NOW);
	add(chatFile("plain"), change("xxx"), NOW);
	await index.refresh(NOW);
	assert.equal(index.sessions.get("plain").title, "xxx");
});

test("counts subagent files for their parent, not as chats", async (t) => {
	const { index, chatFile } = setup(t);
	const file = chatFile("a");
	const folder = file.slice(0, -".jsonl".length);
	put(file, slot("A") + header("a") + answer(NOW - 9 * MINUTE, 1), NOW - 9 * MINUTE);
	put(join(folder, "One.jsonl"), slot("") + header("s1", { parentSession: "a" }) + answer(NOW - 8 * MINUTE, 2), NOW);
	const deep = join(folder, "One", "Two.jsonl");
	put(deep, slot("") + header("s2") + answer(NOW - 7 * MINUTE, 4), NOW);
	put(join(folder, "changes.jsonl"), line({ type: "change", path: "x" }), NOW);
	await index.refresh(NOW);
	assert.deepEqual([...index.sessions.keys()], ["a"]);
	assert.deepEqual(costs(index.sessions.get("a")).sort(), [1, 2, 4]);
	assert.equal(index.sessions.get("a").lastAt, NOW - 7 * MINUTE);

	add(deep, answer(NOW + MINUTE, 8), NOW + MINUTE);
	assert.equal(await index.refresh(NOW + MINUTE), true);
	assert.deepEqual(costs(index.sessions.get("a")).sort(), [1, 2, 4, 8]);
	assert.equal(index.sessions.get("a").lastAt, NOW + MINUTE);
});

test("adds model_usage records, which do not count as activity", async (t) => {
	const { index, chatFile } = setup(t);
	const usage = { type: "model_usage", provider: "stencil", usage: { cost: { total: 0.5 } } };
	put(
		chatFile("a"),
		slot("A") + header("a") + answer(NOW - 9 * MINUTE, 1) + line({ ...usage, timestamp: stamp(NOW - MINUTE) }),
		NOW,
	);
	await index.refresh(NOW);
	const session = index.sessions.get("a");
	assert.deepEqual(
		session.spend.map(({ provider, cost }) => [provider, cost]),
		[
			["anthropic", 1],
			["stencil", 0.5],
		],
	);
	assert.equal(session.lastAt, NOW - 9 * MINUTE);
});

test("a costlier background call to another provider does not change the profile's account", async (t) => {
	const { ompHome, cacheFile, index, chatFile } = setup(t);
	const usage = { type: "model_usage", purpose: "title", provider: "stencil", usage: { cost: { total: 5 } } };
	const background = line({ ...usage, timestamp: stamp(NOW - MINUTE) });
	put(chatFile("a"), slot("A") + header("a") + answer(NOW - 9 * MINUTE, 1) + background, NOW);
	await index.refresh(NOW);
	const recorded = {
		accounts: [
			{ id: "anthropic:1", seen: 9 },
			{ id: "stencil:2", seen: 1 },
		],
		byProfile: new Map([
			[
				"default",
				new Map([
					["anthropic", "anthropic:1"],
					["stencil", "stencil:2"],
				]),
			],
		]),
	};
	assert.equal(currentAccounts(index.sessions, recorded, NOW).get("default"), "anthropic:1");

	const restarted = new SessionIndex({ ompHome, cacheFile });
	await restarted.refresh(NOW);
	assert.equal(currentAccounts(restarted.sessions, recorded, NOW).get("default"), "anthropic:1", "the cache keeps the mark");
});

test("does not count the records a forked chat copied from its parent", async (t) => {
	const { index, chatFile } = setup(t);
	const copied = answer(NOW - 90 * MINUTE, 5);
	const file = chatFile("b");
	put(file, slot("B") + header("b", { parentSession: "a" }) + copied + answer(NOW - 9 * MINUTE, 1), NOW);
	put(join(file.slice(0, -".jsonl".length), "One.jsonl"), slot("") + header("s") + copied, NOW);
	await index.refresh(NOW);
	assert.deepEqual(costs(index.sessions.get("b")), [1]);
});

test("an old chat gives its last message time, and later only its new spending", async (t) => {
	const { index, chatFile } = setup(t);
	const file = chatFile("a");
	const filler = line({ type: "custom", data: "x".repeat(200_000) });
	put(file, slot("A") + header("a") + answer(NOW - 40 * DAY, 9) + filler, NOW - 39 * DAY);
	put(join(file.slice(0, -".jsonl".length), "One.jsonl"), slot("") + header("s1") + answer(NOW - 40 * DAY, 5), NOW - 39 * DAY);
	await index.refresh(NOW);
	assert.equal(index.sessions.get("a").cost, undefined);
	assert.equal(index.sessions.get("a").lastAt, NOW - 40 * DAY);
	assert.deepEqual(index.sessions.get("a").spend, []);

	add(file, answer(NOW, 2), NOW);
	await index.refresh(NOW);
	assert.equal(index.sessions.get("a").lastAt, NOW);
	assert.deepEqual(costs(index.sessions.get("a")), [2]);
	assert.equal(index.sessions.get("a").cost, 16);
});

test("starts a file over when it shrank or was replaced", async (t) => {
	const { index, chatFile } = setup(t);
	const file = chatFile("a");
	const start = slot("A") + header("a");
	put(file, start + answer(NOW - 9 * MINUTE, 1) + answer(NOW - 8 * MINUTE, 2), NOW - 8 * MINUTE);
	await index.refresh(NOW);

	put(file, start + answer(NOW - 7 * MINUTE, 3), NOW - 7 * MINUTE);
	await index.refresh(NOW);
	assert.deepEqual(costs(index.sessions.get("a")), [3]);

	put(`${file}.new`, start + [4, 5, 6].map((cost) => answer(NOW - 6 * MINUTE, cost)).join(""), NOW - 6 * MINUTE);
	renameSync(`${file}.new`, file);
	await index.refresh(NOW);
	assert.deepEqual(costs(index.sessions.get("a")), [4, 5, 6]);
});

test("a restart continues from the cache, which holds no message text", async (t) => {
	const { ompHome, cacheFile, index, chatFile } = setup(t);
	const file = chatFile("a");
	put(file, slot("A") + header("a") + ask(NOW - 9 * MINUTE, "private words") + answer(NOW - 8 * MINUTE, 1), NOW);
	await index.refresh(NOW);
	assert.ok(!readFileSync(cacheFile, "utf8").includes("private words"));

	overwrite(file, '"total":1', '"total":7', NOW);
	const restarted = new SessionIndex({ ompHome, cacheFile });
	assert.equal(await restarted.refresh(NOW), true);
	assert.deepEqual(restarted.sessions, index.sessions);

	add(file, answer(NOW, 2), NOW + MINUTE);
	await restarted.refresh(NOW + MINUTE);
	assert.deepEqual(costs(restarted.sessions.get("a")), [1, 2]);
});

test("rebuilds from the session files when the cache is damaged", async (t) => {
	const { cacheFile, index, chatFile } = setup(t);
	put(chatFile("a"), slot("A") + header("a"), NOW);
	put(cacheFile, '{"v":1,"chats":[', NOW);
	await index.refresh(NOW);
	assert.equal(index.sessions.get("a").title, "A");
});

test("a chat copied to another profile stays when one of the two files goes", async (t) => {
	const { index, chatFile } = setup(t);
	const files = [chatFile("a"), chatFile("a", "profiles/team/agent")];
	for (const file of files) put(file, slot("A") + header("a"), NOW);
	await index.refresh(NOW);
	const shown = index.sessions.get("a").file;
	const other = files.find((file) => file !== shown);

	rmSync(shown);
	assert.equal(await index.refresh(NOW), true);
	assert.equal(index.sessions.get("a")?.file, other);
	rmSync(other);
	assert.equal(await index.refresh(NOW), true);
	assert.equal(index.sessions.size, 0);
});

/** The copy omp makes of the chat `old`, `ago` minutes before NOW. `records` start with the ones it took over. */
const copyOf = (old, id, ago, records) =>
	slot(id) + header(id, { timestamp: stamp(NOW - ago * MINUTE), parentSession: old, continuationOf: old }) + records;

/** Each chat of the list with the ids of its files, newest first. */
const families = (index) =>
	Object.fromEntries([...index.sessions].map(([id, { parts }]) => [id, parts.map((part) => part.id)]).sort());

test("a chat and the copies that continue it are one chat under the first id", async (t) => {
	const { ompHome, cacheFile, index, chatFile } = setup(t);
	const first = ask(NOW - 50 * MINUTE) + answer(NOW - 49 * MINUTE, 2);
	const second = first + answer(NOW - 35 * MINUTE, 3);
	put(chatFile("a"), slot("a") + header("a") + first, NOW);
	put(chatFile("b"), copyOf("a", "b", 40, second), NOW);
	put(chatFile("c"), copyOf("b", "c", 30, second + answer(NOW - 20 * MINUTE, 4)), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["c", "b", "a"] });
	const session = index.sessions.get("a");
	assert.deepEqual([session.id, session.file, session.title], ["a", chatFile("c"), "c"]);
	assert.deepEqual(session.parts[2], { id: "a", file: chatFile("a") });
	assert.deepEqual([session.lastAt, session.cost, costs(session).sort()], [NOW - 20 * MINUTE, 9, [2, 3, 4]]);

	const restarted = new SessionIndex({ ompHome, cacheFile });
	await restarted.refresh(NOW);
	assert.deepEqual(restarted.sessions, index.sessions);

	put(chatFile("other"), slot("Other") + header("other"), NOW);
	assert.equal(await index.refresh(NOW), true);
	assert.equal(index.sessions.get("a"), session, "an unchanged chat keeps its object");

	const before = structuredClone(session);
	add(chatFile("c"), answer(NOW, 1), NOW + MINUTE);
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual([index.sessions.get("a").lastAt, index.sessions.get("a").cost], [NOW, 10]);
	assert.deepEqual(session, before, "a published record does not change");
	assert.equal(await index.refresh(NOW), false);
});

test("a copy without a title shows the one its chat has", async (t) => {
	const { index, chatFile } = setup(t);
	const shared = answer(NOW - 50 * MINUTE, 1);
	const untitled = { timestamp: stamp(NOW - 40 * MINUTE), title: undefined, parentSession: "a", continuationOf: "a" };
	put(chatFile("a"), slot("Named later") + header("a") + shared, NOW);
	put(chatFile("b"), slot("") + header("b", untitled) + shared + answer(NOW - 30 * MINUTE, 1), NOW);
	await index.refresh(NOW);
	assert.deepEqual([families(index), index.sessions.get("a").title], [{ a: ["b", "a"] }, "Named later"]);
});

test("a chat and its copy split only when both have turns the other lacks", async (t) => {
	const { index, chatFile } = setup(t);
	const old = answer(NOW - 50 * MINUTE, 1);
	put(chatFile("a"), slot("a") + header("a") + old, NOW - 30 * MINUTE);
	put(chatFile("b"), copyOf("a", "b", 30, old), NOW - 30 * MINUTE);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["b", "a"] }, "omp resumes the later one of two equal files");

	add(chatFile("a"), answer(NOW - 20 * MINUTE, 2), NOW - 20 * MINUTE);
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual(families(index), { a: ["a", "b"] });
	assert.equal(index.sessions.get("a").file, chatFile("a"));

	add(chatFile("b"), answer(NOW - 10 * MINUTE, 4), NOW - 10 * MINUTE);
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual(families(index), { a: ["a"], b: ["b"] });
	assert.deepEqual([index.sessions.get("a").cost, index.sessions.get("b").cost], [3, 4]);
});

/** What a core that starts from the saved cache lists. */
async function restarted({ ompHome, cacheFile }, now) {
	const index = new SessionIndex({ ompHome, cacheFile });
	await index.refresh(now);
	return index.sessions;
}

test("a copy lacks what the original gained before the copy was made", async (t) => {
	const shared = ask(NOW - 50 * MINUTE) + answer(NOW - 48 * MINUTE, 1);
	const missed = ask(NOW - 30 * MINUTE) + answer(NOW - 28 * MINUTE, 1);
	const prompt = ask(NOW - 20 * MINUTE - 300); // omp makes the copy right after it
	const cases = [
		["turns after the copy was made", shared + missed, shared + ask(NOW - 10 * MINUTE) + answer(NOW - 9 * MINUTE, 1), { a: ["a"], b: ["b"] }],
		["a prompt that made the copy", shared + missed, shared + prompt + answer(NOW - 19 * MINUTE, 1), { a: ["a"], b: ["b"] }],
		["such a prompt without an answer yet", shared + missed, shared + prompt, { a: ["a"], b: ["b"] }],
		["no turns of its own", shared + missed, shared, { a: ["a", "b"] }],
		["such a prompt in a copy that lacks nothing", shared, shared + prompt, { a: ["b", "a"] }],
		["the same with its answer", shared, shared + prompt + answer(NOW - 19 * MINUTE, 1), { a: ["b", "a"] }],
	];
	for (const [name, original, copy, expected] of cases) {
		const place = setup(t);
		const { index, chatFile } = place;
		put(chatFile("a"), slot("a") + header("a") + original, NOW);
		put(chatFile("b"), copyOf("a", "b", 20, copy), NOW);
		await index.refresh(NOW);
		assert.deepEqual(families(index), expected, name);
		for (const [id, [newest]] of Object.entries(expected)) assert.equal(index.sessions.get(id).file, chatFile(newest), name);
		assert.deepEqual(await restarted(place, NOW), index.sessions, name);
	}
});

test("a copy of a copy stands alone when the middle file gained turns that it lacks", async (t) => {
	const { index, chatFile } = setup(t);
	const first = answer(NOW - 50 * MINUTE, 1);
	const second = first + answer(NOW - 35 * MINUTE, 1);
	put(chatFile("a"), slot("a") + header("a") + first, NOW);
	put(chatFile("b"), copyOf("a", "b", 40, second + answer(NOW - 25 * MINUTE, 1)), NOW);
	put(chatFile("c"), copyOf("b", "c", 20, second + answer(NOW - 10 * MINUTE, 1)), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["b", "a"], c: ["c"] });
});

test("a turn that reaches the original in a later pass parts it from its copy", async (t) => {
	const place = setup(t);
	const { index, chatFile } = place;
	const shared = answer(NOW - 50 * MINUTE, 1);
	put(chatFile("a"), slot("a") + header("a") + shared, NOW - 30 * MINUTE);
	put(chatFile("b"), copyOf("a", "b", 20, shared + answer(NOW - 10 * MINUTE, 1)), NOW - 10 * MINUTE);
	await index.refresh(NOW);
	add(chatFile("b"), answer(NOW - 5 * MINUTE, 1), NOW - 5 * MINUTE);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["b", "a"] }, "a longer copy still has all of the original");

	add(chatFile("a"), answer(NOW - 21 * MINUTE, 1), NOW);
	assert.equal(await index.refresh(NOW + 10 * MINUTE), true);
	assert.deepEqual(families(index), { a: ["a"], b: ["b"] });
	assert.equal(index.sessions.get("a").file, chatFile("a"));
	assert.deepEqual(await restarted(place, NOW + 10 * MINUTE), index.sessions);
});

test("an old copy is read from its start, where the turns it took over stand", async (t) => {
	const { index, chatFile } = setup(t);
	const shared = answer(NOW - 41 * DAY, 1);
	const filler = line({ type: "custom", data: "x".repeat(200_000) });
	put(chatFile("a"), slot("a") + header("a") + shared, NOW - 41 * DAY);
	put(chatFile("b"), copyOf("a", "b", 40 * 1440, shared + filler + answer(NOW - 39 * DAY, 1)), NOW - 39 * DAY);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["b", "a"] });
});

test("of two copies with own turns one gets its own row, an unused one does not", async (t) => {
	const { index, chatFile } = setup(t);
	const old = answer(NOW - 50 * MINUTE, 1);
	put(chatFile("a"), slot("a") + header("a") + old, NOW);
	put(chatFile("b"), copyOf("a", "b", 40, old + answer(NOW - 9 * MINUTE, 1)), NOW);
	put(chatFile("c"), copyOf("a", "c", 30, old + answer(NOW - 8 * MINUTE, 1)), NOW);
	put(chatFile("d"), copyOf("a", "d", 20, old), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["b", "d", "a"], c: ["c"] });
});

test("copies keep the id of a first file that is gone, unless another chat has it", async (t) => {
	const { index, chatFile } = setup(t);
	const old = answer(NOW - 50 * MINUTE, 1);
	put(chatFile("a"), slot("a") + header("a") + old, NOW);
	put(chatFile("b"), copyOf("a", "b", 40, old), NOW);
	put(chatFile("c"), copyOf("a", "c", 30, old + answer(NOW - 9 * MINUTE, 1)), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["c", "b", "a"] });
	rmSync(chatFile("a"));
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual(families(index), { a: ["c", "b"] });
	rmSync(chatFile("c"));
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual([families(index), index.sessions.get("a").file], [{ a: ["b"] }, chatFile("b")]);

	put(chatFile("a", "profiles/team/agent"), slot("Another") + header("a"), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["a"], b: ["b"] });
	assert.equal(index.sessions.get("a").prof, "team");
});

test("copies of a lost file stay apart when each has turns the other lacks", async (t) => {
	const { index, chatFile } = setup(t);
	const old = answer(NOW - 50 * MINUTE, 1);
	put(chatFile("b"), copyOf("a", "b", 40, old + answer(NOW - 9 * MINUTE, 1)), NOW);
	put(chatFile("c"), copyOf("a", "c", 20, old + answer(NOW - 30 * MINUTE, 1)), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["c"], b: ["b"] });
});

test("files that continue each other or themselves are chats of their own", async (t) => {
	const { index, chatFile } = setup(t);
	for (const [id, old] of [["a", "b"], ["b", "a"], ["c", "c"]]) put(chatFile(id), copyOf(old, id, 30, answer(NOW, 1)), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["a"], b: ["b"], c: ["c"] });
});

test("only a fitting id of a file in the same folder joins two files", async (t) => {
	const { ompHome, index, chatFile } = setup(t);
	put(chatFile("a"), slot("a") + header("a"), NOW);
	put(chatFile("7"), slot("7") + header("7"), NOW);
	put(chatFile("b"), slot("b") + header("b", { continuationOf: 7 }), NOW);
	put(chatFile("c"), slot("c") + header("c", { continuationOf: "x/../a" }), NOW);
	put(join(ompHome, "agent", "sessions", "-other", "2026-12-20_d.jsonl"), copyOf("a", "d", 30, ""), NOW);
	put(chatFile("e", "profiles/team/agent"), copyOf("a", "e", 30, ""), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { 7: ["7"], a: ["a"], b: ["b"], c: ["c"], d: ["d"], e: ["e"] });
});

test("a copy of a chat whose cost is unknown does not pass its own cost off as the whole", async (t) => {
	const { index, chatFile } = setup(t);
	const old = answer(NOW - 40 * DAY, 9);
	put(chatFile("a"), slot("a") + header("a") + old, NOW - 39 * DAY);
	put(chatFile("b"), copyOf("a", "b", 10, old + answer(NOW - 5 * MINUTE, 1)), NOW);
	await index.refresh(NOW);
	assert.deepEqual(families(index), { a: ["b", "a"] });
	assert.deepEqual([index.sessions.get("a").cost, costs(index.sessions.get("a"))], [undefined, [1]]);
});

test("drops a chat whose file is gone and skips files that are not chats", async (t) => {
	const { index, chatFile } = setup(t);
	put(chatFile("a"), slot("A") + header("a"), NOW);
	put(chatFile("junk"), "not json\n", NOW);
	put(chatFile("starting"), slot("Soon").slice(0, 100), NOW - MINUTE);
	await index.refresh(NOW);
	assert.deepEqual([...index.sessions.keys()], ["a"]);

	rmSync(chatFile("a"));
	put(chatFile("starting"), slot("Soon") + header("starting"), NOW);
	assert.equal(await index.refresh(NOW), true);
	assert.deepEqual([...index.sessions.keys()], ["starting"]);
});

test("a header without a text id and folder is not a chat", async (t) => {
	const { index, chatFile } = setup(t);
	put(chatFile("a"), slot("A") + header("a"), NOW);
	for (const [name, extra] of Object.entries({ none: { cwd: undefined }, number: { cwd: 5 }, list: { cwd: [CWD] }, noId: { id: undefined }, oddId: { id: 7 } })) {
		put(chatFile(name), slot(name) + header(name, extra) + ask(NOW), NOW);
	}
	await index.refresh(NOW);
	assert.deepEqual([...index.sessions.keys()], ["a"]);
	put(chatFile("none"), slot("Whole now") + header("none"), NOW + MINUTE);
	await index.refresh(NOW);
	assert.deepEqual([...index.sessions.keys()], ["a", "none"]);
});

test("sorts folders into project, no project and missing", () => {
	const where = { home: "C:\\Users\\me", exists: (path) => !path.includes("gone") };
	const kinds = {
		"C:\\Users\\me": "loose",
		"c:/users/ME/": "loose",
		"C:\\Users\\me\\Desktop": "loose",
		"C:\\Users\\me\\Documents": "loose",
		"C:\\Users\\me\\Downloads": "loose",
		"C:\\Users\\me\\AppData\\Local\\Temp\\gone": "loose",
		"D:\\tmp": "loose",
		"C:\\Users\\me\\Desktop\\app": "project",
		"C:\\work\\template": "project",
		"C:\\work\\gone": "missing",
	};
	for (const [cwd, kind] of Object.entries(kinds)) assert.equal(folderKind(cwd, where), kind, cwd);
});

test("gives one id to every spelling of a folder", () => {
	assert.equal(projectId("C:/Work/App/"), "c:\\work\\app");
	assert.equal(projectId("c:\\work\\app"), "c:\\work\\app");
	assert.equal(projectId("D:\\"), "d:\\");
});

test("keeps the spending of a whole month, the longest limit window", async (t) => {
	const { index, chatFile } = setup(t);
	put(chatFile("a"), slot("A") + header("a") + answer(NOW - 40 * DAY, 9) + answer(NOW - 30 * DAY, 4) + answer(NOW, 1), NOW);
	await index.refresh(NOW);
	assert.deepEqual(costs(index.sessions.get("a")), [4, 1]);
	assert.equal(index.sessions.get("a").cost, 14);

	add(chatFile("a"), answer(NOW, 2), NOW);
	await index.refresh(NOW);
	assert.equal(index.sessions.get("a").cost, 16);
});

test("a title that is not text is passed over", async (t) => {
	const { index, chatFile } = setup(t);
	const odd = { text: "Odd" };
	put(chatFile("a"), line({ type: "title", v: 1, title: odd }) + header("a", { title: "Header" }), NOW);
	put(chatFile("b"), header("b", { title: odd }) + line({ type: "title_change", title: "Changed" }), NOW);
	put(chatFile("c"), header("c", { title: odd }) + line({ type: "title_change", title: odd }), NOW);
	await index.refresh(NOW);
	assert.deepEqual(["a", "b", "c"].map((id) => index.sessions.get(id).title), ["Header", "Changed", null]);
});

test("a chat whose id could name another file is left out", async (t) => {
	const { index, chatFile } = setup(t);
	const ids = ["../../agent/models", "..\\models", "a:b", "", undefined];
	for (const [i, id] of ids.entries()) put(chatFile(`odd${i}`), slot("Odd") + header(id), NOW);
	put(chatFile("a"), slot("A") + header("a"), NOW);
	await index.refresh(NOW);
	assert.deepEqual([...index.sessions.keys()], ["a"]);
});

test("a foreign .jsonl in a chat's folder does not stop the list", async (t) => {
	const { index, chatFile } = setup(t);
	put(chatFile("a"), slot("A") + header("a") + answer(NOW, 1), NOW);
	put(join(chatFile("a").slice(0, -".jsonl".length), "export.jsonl"), line({ type: "message", user: "U1", text: "hi" }), NOW);
	put(chatFile("b"), slot("B") + header("b"), NOW);
	await index.refresh(NOW);
	assert.deepEqual([...index.sessions.keys()].sort(), ["a", "b"]);
	assert.deepEqual(costs(index.sessions.get("a")), [1]);
});

const reply = (at, text, { used, effort, ...message } = {}) =>
	line({
		type: "message",
		timestamp: stamp(at),
		message: {
			role: "assistant",
			content: [{ type: "thinking", thinking: "hidden" }, ...(text ? [{ type: "text", text }] : [{ type: "toolCall", name: "read" }])],
			provider: "anthropic",
			model: "claude-opus-5-6",
			requestControls: effort && { messageIndex: 0, effort: { topLevel: effort, tail: effort } },
			usage: { totalTokens: used, cost: { total: 0 } },
			...message,
		},
	});

const plan = (at, ...tasks) =>
	line({
		type: "message",
		timestamp: stamp(at),
		message: {
			role: "toolResult",
			toolCallId: "toolu_0123456789abcdefghijkl",
			toolName: "todo",
			content: [],
			details: { op: "done", phases: [{ name: "All", tasks: tasks.map(([content, status]) => ({ content, status })) }] },
		},
	});

test("the hover card reads the last answer, its model and tokens, the turn's start and the plan", async (t) => {
	const { chatFile } = setup(t);
	const file = chatFile("a");
	const steer = line({ type: "message", timestamp: stamp(NOW - 3 * MINUTE), message: { role: "user", content: "also this", steering: true } });
	put(
		file,
		header("a") +
			ask(NOW - 50 * MINUTE) +
			reply(NOW - 45 * MINUTE, "Old answer", { used: 10_000, effort: "low", model: "claude-sonnet-5-6" }) +
			ask(NOW - 12 * MINUTE) +
			plan(NOW - 11 * MINUTE, ["One", "in_progress"], ["Two", "pending"]) +
			reply(NOW - 10 * MINUTE, "New answer", { used: 80_000, effort: "high" }) +
			plan(NOW - 9 * MINUTE, ["One", "completed"], ["Two", "in_progress"], ["Three", "pending"], ["Four", "abandoned"]) +
			steer +
			reply(NOW - 2 * MINUTE, "", { used: 90_000, effort: "high" }),
		NOW,
	);
	assert.deepEqual(await readPeek(file), {
		turnAt: NOW - 12 * MINUTE,
		says: "New answer",
		provider: "anthropic",
		model: "claude-opus-5-6",
		effort: "high",
		used: 90_000,
		tasks: { done: 1, total: 3, now: "Two" },
	});

	// A compaction frees memory before the next answer says so.
	add(file, line({ type: "compaction", timestamp: stamp(NOW), tokensBefore: 90_000, tokensAfter: 21_000 }), NOW);
	assert.equal((await readPeek(file)).used, 21_000);
});

test("the hover card passes over odd values and drops an emptied plan", async (t) => {
	const { chatFile } = setup(t);
	const file = chatFile("a");
	const usual = header("a") + ask(NOW - 2 * MINUTE) + plan(NOW - MINUTE, ["One", "in_progress"]) + reply(NOW, "Fine", { used: 900 });
	put(file, usual + line({ type: "compaction", timestamp: stamp(NOW), tokensAfter: "x" }) + reply(NOW, "Still fine", { used: "950" }), NOW);
	const { says, used, tasks } = await readPeek(file);
	assert.deepEqual([says, used, tasks], ["Still fine", 900, { done: 0, total: 1, now: "One" }]);

	const todo = (phases) => line({ type: "message", timestamp: stamp(NOW), message: { role: "toolResult", toolCallId: "c", toolName: "todo", details: { phases } } });
	put(file, usual + todo([{ tasks: [null, { content: "Two", status: "completed" }] }]), NOW);
	assert.deepEqual((await readPeek(file)).tasks, { done: 1, total: 1, now: undefined });
	put(file, usual + todo(undefined), NOW);
	assert.equal((await readPeek(file)).tasks.now, "One");
	put(file, usual + todo([]), NOW);
	assert.equal((await readPeek(file)).tasks, undefined);
});

test("the hover card finds an answer behind megabytes of tool output", async (t) => {
	const { chatFile } = setup(t);
	const file = chatFile("a");
	const output = line({
		type: "message",
		timestamp: stamp(NOW),
		message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "x".repeat(700_000) }] },
	});
	put(file, header("a") + ask(NOW - MINUTE) + reply(NOW, "Far back", { used: 5 }) + output.repeat(3), NOW);
	const { says, turnAt } = await readPeek(file);
	assert.deepEqual([says, turnAt], ["Far back", NOW - MINUTE]);
});
