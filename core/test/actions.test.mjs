import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { adoptProjects, onAnswer, onFinished, onLive, onShared, reduce, settle, warnings } from "../actions.mjs";
import { buildModel, survey } from "../model.mjs";
import { freshState, OPTS, Store } from "../store.mjs";

const NOW = Date.UTC(2026, 0, 10, 12);
const MINUTE = 60_000;
const HOME = "C:\\Users\\me";
const ORBIT = "C:\\projects\\orbit";
const ATLAS = "C:\\projects\\atlas";
const PID = ORBIT.toLowerCase();
const ATLAS_ID = ATLAS.toLowerCase();

const fileOf = (id, prof = "work") => `C:\\omp\\${prof}\\${id}.jsonl`;
const COPY = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
/** The file of `COPY`, which no chat lists by its path. */
const UNLISTED = fileOf(`2026-01-10T12-00-00-000Z_${COPY}`);

/**
 * Input of `reduce` from short chat specs; `tab` opens a chat, `agent` is Tern's state for it. `parts` are the ids of its
 * files, newest first, and `runs` is the one omp has open.
 */
function world({ chats = [], terms = [], opts = {}, state = {}, kinds = {}, focused = null, active = true, ...rest } = {}) {
  const sessions = new Map();
  const lives = new Map();
  const tabs = [];
  const agents = [];
  for (const { id, parts = [id], runs = parts[0], cwd = ORBIT, prof = "work", title = id, ago = 0, tab, agent = "idle", live, ...look } of chats) {
    const files = parts.map((part) => ({ id: part, file: fileOf(part, prof) })), file = fileOf(runs, prof);
    sessions.set(id, { id, file: files[0].file, parts: files, prof, cwd, title, lastAt: NOW - ago * MINUTE, spend: [] });
    if (live) lives.set(runs, { v: 1, id: runs, file, pid: 1, at: NOW, turn: "idle", subs: 0, bg: [], ...live });
    if (!tab) continue;
    if (!tabs.some((t) => t.id === tab)) tabs.push({ id: tab, pos: tabs.length + 1, title, cwd, ...look });
    agents.push({ pane: agents.length + 1, tab, state: agent, file, cwd });
  }
  for (const term of terms) tabs.push({ pos: tabs.length + 1, ...term });
  const fresh = freshState();
  return {
    now: NOW, status: "ready", lang: "en", motion: true, home: HOME,
    state: { ...fresh, profile: "work", ...state, opts: { ...fresh.opts, ...opts }, view: { ...fresh.view, ...state.view } },
    sessions, lives, kinds: new Map(Object.entries(kinds)), profiles: [{ id: "default" }, { id: "team" }, { id: "work" }],
    win: { focused, active, tabs, agents },
    limits: { accounts: [], uses: new Map(), spend: new Map(), paces: new Map() },
    ...rest,
  };
}

const run = (input, a, ...v) => reduce(input.state, { a, v }, input);
const after = (input, state) => buildModel({ ...input, state });
const toast = (key, args, level = "info") => ({ op: "toast", level, key, args });
const unchanged = (input, a, ...v) => {
  const { state, effects } = run(input, a, ...v);
  assert.equal(state, input.state, `${a} keeps the state`);
  assert.deepEqual(effects, [], `${a} has no effect`);
};

test("open focuses an open chat and resumes a closed one once", () => {
  const input = world({ chats: [{ id: "a", tab: 3 }, { id: "b" }, { id: "d", prof: "default" }], terms: [{ id: 8, title: "sh", cwd: ORBIT }] });
  assert.deepEqual(run(input, "open", "a").effects, [{ op: "focusTab", tab: 3, pane: 1 }]);
  assert.deepEqual(run(input, "open", "tab:8").effects, [{ op: "focusTab", tab: 8 }]);
  const first = run(input, "open", "b");
  assert.deepEqual(first.effects, [
    { op: "open", id: 1, argv: ["omp", "--profile", "work", "--resume", fileOf("b")], cwd: ORBIT, title: "b" }, toast("continues", { profile: "work" }),
  ]);
  assert.deepEqual(reduce(first.state, { a: "open", v: ["b"] }, input).effects, [], "a double click opens one tab");
  assert.deepEqual(run(input, "open", "d").effects[0].argv, ["omp", "--resume", fileOf("d", "default")]);
  unchanged(input, "open", "unknown");
});

test("a digit counts the pins and then what is open, as the sidebar shows them", () => {
  const input = world({
    chats: [
      { id: "closed", ago: 1 }, { id: "open", tab: 1, ago: 2 }, { id: "pin", ago: 9 }, { id: "pinned open", tab: 2, ago: 8 },
      { id: "folded", tab: 3, cwd: ATLAS },
    ],
    terms: [{ id: 8, title: "sh" }],
    state: { pins: ["pin", "pinned open"], folds: { [PID]: true } },
  });
  const tabsOf = (change) => {
    const ctx = { ...input, state: { ...input.state, ...change } };
    return [1, 2, 3, 4, 5].map((n) => run(ctx, "go", String(n)).effects[0]).map((effect) => effect?.tab ?? effect?.argv.at(-1));
  };
  assert.deepEqual(tabsOf({}), [fileOf("pin"), 2, 1, 8, undefined]);
  assert.deepEqual(tabsOf({ folds: { [PID]: true, [ATLAS_ID]: true } }).toSorted(), [fileOf("pin"), 2, 1, 3, 8].toSorted());
  assert.deepEqual(tabsOf({ shut: { pin: true } }), [1, 8, undefined, undefined, undefined]);
  assert.deepEqual(tabsOf({ shut: { proj: true, loose: true } }), [fileOf("pin"), 2, undefined, undefined, undefined]);
  unchanged(input, "go", "9");
});

test("a digit counts an open chat whose folder is gone only while that part is unfolded", () => {
  const input = world({ chats: [{ id: "gone", tab: 1, cwd: "X:\\gone" }], terms: [{ id: 8, title: "sh" }], kinds: { "X:\\gone": "missing" } });
  const go = (change, n) => run({ ...input, state: { ...input.state, ...change } }, "go", n).effects[0]?.tab;
  assert.deepEqual([go({}, "1"), go({}, "2")], [8, undefined]);
  assert.deepEqual([go({ folds: { "#missing": true } }, "1"), go({ folds: { "#missing": true } }, "2")], [8, 1]);
  assert.equal(go({ folds: { "#missing": true }, shut: { loose: true } }, "1"), undefined);
});

test("a resumed chat owns its new tab until omp reports, and can be resumed again", () => {
  const input = world({ chats: [{ id: "b" }] });
  const asked = run(input, "open", "b").state;
  const answer = (message) => onAnswer(asked, { id: 1, ...message }, input);

  const failed = answer({ ok: false });
  assert.deepEqual(failed.effects, [toast("tab_failed", undefined, "warn")]);
  assert.equal(reduce(failed.state, { a: "open", v: ["b"] }, input).effects[0].op, "open");

  const { state } = answer({ ok: true, value: 7 });
  const win = { ...input.win, tabs: [{ id: 7, pos: 1, name: "b", cwd: ORBIT }] };
  const started = { ...input, state, win }, rows = survey(started).rows;
  assert.deepEqual([[...rows.keys()], rows.get("b").tab], [["b"], 7], "one row, not a chat and a terminal");
  assert.deepEqual(reduce(state, { a: "open", v: ["b"] }, started).effects, [{ op: "focusTab", tab: 7 }]);
  assert.equal(reduce(state, { a: "open", v: ["b"] }, input).effects[0].op, "open", "its tab was closed");

  const late = { ...started, now: NOW + 30_000 };
  assert.deepEqual([...survey({ ...late, state: settle(state, survey(late), late) }).rows.keys()].sort(), ["b", "tab:7"], "omp never started");
});

test("a resumed chat keeps its new tab while omp loads there, for minutes if it has to", () => {
  const input = world({ chats: [{ id: "b", parts: ["b2", "b"] }, { id: "x" }] });
  const { state } = onAnswer(run(input, "open", "b").state, { id: 1, ok: true, value: 7 }, input);
  /** What a click on `b` does once the core has seen this agent in the new tab, `seconds` after that opened. */
  const click = (agent, seconds) => {
    const win = { ...input.win, tabs: [{ id: 7, pos: 1, name: "b", cwd: ORBIT }], agents: [{ pane: 1, tab: 7, cwd: ORBIT, ...agent }] };
    const later = { ...input, win, now: NOW + seconds * 1000 };
    const settled = settle(state, survey({ ...later, state }), later);
    const { op, tab } = reduce(settled, { a: "open", v: ["b"] }, later).effects[0];
    return [op, tab, Object.keys(settled.view.opening)];
  };
  assert.deepEqual(click({ state: "idle" }, 299), ["focusTab", 7, ["b"]]);
  assert.deepEqual(click({ state: "idle" }, 300), ["open", undefined, []], "an agent that never names a file is not this chat");
  assert.deepEqual(click({ state: "exited" }, 29), ["focusTab", 7, ["b"]]);
  assert.deepEqual(click({ state: "exited" }, 30), ["open", undefined, []]);
  assert.deepEqual(click({ state: "idle", file: fileOf("b2") }, 1), ["focusTab", 7, []]);
  assert.deepEqual(click({ state: "idle", file: fileOf("x") }, 1), ["open", undefined, []], "omp opened another chat there");
  assert.deepEqual(click({ state: "idle", file: UNLISTED }, 29), ["focusTab", 7, ["b"]], "it can be a copy of this chat");
  assert.deepEqual(click({ state: "idle", file: UNLISTED }, 30), ["open", undefined, []]);
});

test("a second click before Tern answers opens nothing while an omp is parked", () => {
  const input = world({ chats: [{ id: "a" }, { id: "b" }] });
  input.win.agents.push({ pane: 5, state: "idle", file: fileOf("a"), cwd: ORBIT });
  const first = run(input, "open", "b");
  assert.equal(first.effects[0].op, "open");
  const settled = settle(first.state, survey({ ...input, state: first.state }), input);
  assert.deepEqual(reduce(settled, { a: "open", v: ["b"] }, input).effects, []);
});

test("a tab goes to the chat omp names there, not to the one it was opened for", () => {
  const input = world({ chats: [{ id: "b" }, { id: "x", tab: 7 }], state: { view: { opening: { b: { at: NOW, tab: 7 } } } } });
  const { rows } = survey(input);
  assert.deepEqual([rows.get("b").open, rows.get("x").tab], [false, 7]);
});

test("a click on a chat goes to the tab that runs any of its files, and resumes the newest when none does", () => {
  const chat = { id: "a", parts: ["c", "b", "a"] };
  for (const runs of chat.parts) {
    const input = world({ chats: [{ ...chat, runs, tab: 3 }] });
    assert.deepEqual(run(input, "open", "a").effects, [{ op: "focusTab", tab: 3, pane: 1 }], runs);
  }
  assert.deepEqual(run(world({ chats: [{ ...chat, runs: "b", live: {} }] }), "open", "a").effects, [toast("elsewhere")]);
  assert.deepEqual(run(world({ chats: [chat] }), "open", "a").effects[0].argv.slice(-2), ["--resume", fileOf("c")]);
});

test("a finish in a copy marks its chat", () => {
  const input = world({ chats: [{ id: "a", parts: ["c", "a"], tab: 1 }], focused: 2 });
  for (const part of ["c", "a"]) {
    assert.deepEqual(onFinished(input.state, { tab: 1, file: fileOf(part), result: "done" }, input).finish, { a: { r: "done", at: NOW } });
  }
});

test("a new chat keeps the pin or hide it got before omp named its file", () => {
  const input = world({ chats: [{ id: "old" }], focused: 7 });
  const asked = run(input, "new", PID);
  assert.deepEqual(onAnswer(asked.state, { id: 1, ok: false }, input).effects, [toast("tab_failed", undefined, "warn")]);

  const { state } = onAnswer(asked.state, { id: 1, ok: true, value: 7 }, input);
  const early = world({ chats: [{ id: "old" }], terms: [{ id: 7, title: "New chat", cwd: ORBIT }], focused: 7 });
  const named = world({ chats: [{ id: "old" }, { id: "n", tab: 7 }], focused: 7 });
  const later = (a, ...v) => onLive(reduce(state, { a, v }, early).state, early.win, named);

  const hidden = later("hide", "tab:7");
  assert.deepEqual([hidden.hide, after(named, hidden).projects[0].ids], [{ n: true }, ["old"]]);
  const pinned = later("pin", "tab:7", "1", "");
  assert.deepEqual([pinned.pins, after(named, pinned).pins], [["n"], ["n"]]);

  const typed = onLive(reduce(early.state, { a: "hide", v: ["tab:7"] }, early).state, early.win, named);
  assert.deepEqual(after(named, typed).projects[0].ids, ["n", "old"], "omp typed into a hidden terminal is a chat of its own");
});

test("open wakes a snoozed chat and leaves one that runs elsewhere alone", () => {
  const input = world({ chats: [{ id: "a", tab: 1 }, { id: "b", live: { turn: "idle" } }], state: { snooze: { a: { until: "reply" } } } });
  assert.deepEqual(run(input, "open", "a").state.snooze, {});
  assert.deepEqual(run(input, "open", "b").effects, [toast("elsewhere")]);
});

test("a missing chat asks for a folder, then resumes there", () => {
  const input = world({ chats: [{ id: "m", cwd: "C:\\old\\pdf", prof: "team" }], kinds: { "C:\\old\\pdf": "missing" } });
  const asked = run(input, "folder", "m");
  assert.deepEqual(asked.effects, [{ op: "pickFolder", id: 1, start: HOME }]);
  assert.deepEqual(run(input, "open", "m"), asked);

  const picked = onAnswer(asked.state, { id: 1, ok: true, value: ATLAS }, input);
  assert.deepEqual(picked.effects, [
    { op: "open", id: 2, argv: ["omp", "--profile", "team", "--resume", fileOf("m", "team")], cwd: ATLAS, title: "m" }, toast("moved", { project: "atlas" }),
  ]);
  assert.deepEqual(picked.state.folders, { m: ATLAS });
  assert.equal(picked.state.folds[ATLAS_ID], true);
  assert.deepEqual(after(input, picked.state).projects.map((p) => p.ids), [["m"]]);

  const cancelled = onAnswer(asked.state, { id: 1, ok: true }, input);
  assert.deepEqual([cancelled.effects, cancelled.state.folders, cancelled.state.view.asks], [[], {}, {}]);
  assert.deepEqual(onAnswer(cancelled.state, { id: 1, ok: true, value: ATLAS }, input).effects, []);
});

test("a missing chat that runs elsewhere is not resumed a second time", () => {
  const old = "C:\\old\\pdf";
  const spec = (live) => world({ chats: [{ id: "m", cwd: old, live }], kinds: { [old]: "missing" } });
  const elsewhere = toast("elsewhere");
  assert.deepEqual(run(spec({ turn: "idle" }), "open", "m").effects, [elsewhere]);

  const closed = spec(), asked = run(closed, "open", "m").state;
  const picked = onAnswer(asked, { id: 1, ok: true, value: ATLAS }, { ...closed, lives: spec({ turn: "idle" }).lives });
  assert.deepEqual(picked.effects, [elsewhere], "it started there while the user picked a folder");
  assert.deepEqual([picked.state.folders, picked.state.view.opening], [{ m: ATLAS }, {}]);
});

test("new starts omp in the project or at home", () => {
  const input = world({ chats: [{ id: "a" }], state: { shut: { proj: true, loose: true } } });
  const inProject = run(input, "new", PID, "");
  assert.deepEqual(inProject.effects, [
    { op: "open", id: 1, argv: ["omp", "--profile", "work"], cwd: ORBIT }, toast("opened", { project: "orbit", profile: "work" }),
  ]);
  assert.deepEqual([inProject.state.folds, inProject.state.shut], [{ [PID]: true }, { loose: true }]);
  const loose = run(input, "new", "", "default");
  assert.deepEqual(loose.effects[0], { op: "open", id: 1, argv: ["omp"], cwd: HOME });
  assert.deepEqual(loose.state.shut, { proj: true });
  assert.deepEqual(run(input, "new", "", "").effects[1], toast("opened", { project: undefined, profile: "work" }));
  unchanged(input, "new", "c:\\unknown", "");
  unchanged(input, "new", "", "unknown");
});

test("close ends open tabs; closeFrozen only fully frozen, unlocked ones", () => {
  const input = world({
    chats: [
      { id: "ice", tab: 1, ago: 1440 }, { id: "cool", tab: 2, ago: 1439 }, { id: "busy", tab: 3, ago: 9000, agent: "working" },
      { id: "locked", tab: 4, ago: 9000, locked: true }, { id: "split1", tab: 5, ago: 9000 }, { id: "split2", tab: 5, ago: 9000, agent: "working" },
      { id: "napping", tab: 6, ago: 9000 }, { id: "closed", ago: 9000 },
    ],
    state: { snooze: { napping: { until: "reply" } } },
  });
  assert.deepEqual(run(input, "closeFrozen").effects, [{ op: "closeTab", tab: 1 }]);
  assert.equal(buildModel(input).frozen, 1);
  assert.deepEqual(run(input, "close", "busy").effects, [{ op: "closeTab", tab: 3 }]);
  unchanged(input, "close", "closed");
});

test("rename shows at once and renames the tab of an open chat", () => {
  const input = world({ chats: [{ id: "a", tab: 1 }, { id: "b" }], terms: [{ id: 8, title: "sh", cwd: ORBIT }] });
  const open = run(input, "rename", "a", "  New\n name ");
  assert.deepEqual(open.effects, [{ op: "renameTab", tab: 1, name: "New name" }]);
  assert.deepEqual([open.state.names, after(input, open.state).chats.a.title], [{ a: "New name" }, "New name"]);
  const closed = run(input, "rename", "b", "Later");
  assert.deepEqual([closed.effects, after(input, closed.state).chats.b.title], [[], "Later"]);
  const terminal = run(input, "rename", "tab:8", "logs");
  assert.deepEqual([terminal.effects, terminal.state.names], [[{ op: "renameTab", tab: 8, name: "logs" }], {}]);
  assert.equal(after(input, terminal.state).chats["tab:8"].title, "logs");
  assert.deepEqual(run(input, "rename", "tab:8", "").effects, [{ op: "renameTab", tab: 8, name: "" }]);
  unchanged(input, "rename", "a", "  ");
});

test("a rename keeps omp's icon and code, unless the new name brings its own", () => {
  const input = world({ chats: [{ id: "a", tab: 1, title: "🎵 TUNE: Levels" }], terms: [{ id: 8, name: "🎵 TUNE: Copy", cwd: ORBIT }] });
  const { state, effects } = run(input, "rename", "a", "Louder");
  assert.deepEqual([state.names, effects[0].name], [{ a: "🎵 TUNE: Louder" }, "🎵 TUNE: Louder"]);
  const { icon, title } = after(input, state).chats.a;
  assert.deepEqual([icon, title], ["🎵", "Louder"]);
  assert.equal(run(input, "rename", "a", "🐛 FIX: Loop").state.names.a, "🐛 FIX: Loop");
  assert.equal(run(input, "rename", "tab:8", "").effects[0].name, "");
  assert.equal(Array.from(run(input, "rename", "a", "x".repeat(300)).state.names.a).length, 200);
});

test("color and lock show before Tern confirms them", () => {
  const input = world({ chats: [{ id: "a", tab: 1, color: "red" }, { id: "b" }] });
  const blue = run(input, "color", "a", "blue");
  assert.deepEqual([blue.effects, after(input, blue.state).chats.a.color], [[{ op: "colorTab", tab: 1, color: "blue" }], "blue"]);
  const none = run(input, "color", "a", "");
  assert.deepEqual([none.effects, after(input, none.state).chats.a.color], [[{ op: "colorTab", tab: 1, color: null }], undefined]);
  const locked = run(input, "lock", "a", "1");
  assert.deepEqual([locked.effects, after(input, locked.state).chats.a.locked], [[{ op: "lockTab", tab: 1, on: true }, toast("session_locked")], true]);
  unchanged(input, "color", "b", "blue");
});

test("copyLink and copyPath", () => {
  const input = world({ chats: [{ id: "a", tab: 1 }, { id: "b" }] });
  assert.deepEqual(run(input, "copyLink", "a").effects, [{ op: "command", name: "copy_session_link", tab: 1, pane: 1 }]);
  for (const id of ["a", PID]) assert.deepEqual(run(input, "copyPath", id).effects, [{ op: "copy", text: ORBIT }, toast("path_copied")]);
});

test("tab runs Tern's actions and moves a row by one", () => {
  const input = world({ chats: [{ id: "a", tab: 1, ago: 1 }, { id: "b", tab: 2, ago: 2 }, { id: "c", ago: 3 }] });
  assert.deepEqual(run(input, "tab", "a", "new").effects, [{ op: "command", name: "new_tab", tab: 1, pane: 1 }]);
  assert.deepEqual(run(input, "tab", "a", "move:window").effects, [{ op: "command", name: "move_tab_to_window", tab: 1, pane: 1 }]);
  assert.deepEqual(run(input, "tab", "a", "move:session").effects, [{ op: "command", name: "move_pane_to_session", tab: 1, pane: 1 }]);
  assert.deepEqual(after(input, run(input, "tab", "b", "move:up").state).projects[0].ids, ["b", "a", "c"]);
  assert.deepEqual(after(input, run(input, "tab", "a", "move:down").state).projects[0].ids, ["b", "a", "c"]);
  const pinned = { ...input, state: { ...input.state, pins: ["a", "b"] } };
  assert.deepEqual(run(pinned, "tab", "b", "move:up").state.pins, ["b", "a"]);
  unchanged(input, "tab", "a", "move:up");
  unchanged(input, "tab", "c", "new");
  unchanged(input, "tab", "a", "unknown");
});

test("pin places a chat and keeps Tern's tabs in the same order", () => {
  const input = world({ chats: [{ id: "a", tab: 1, ago: 1 }, { id: "b", tab: 2, ago: 2 }, { id: "c", tab: 3, ago: 3 }, { id: "d" }], state: { pins: ["a"], shut: { pin: true } } });
  const before = run(input, "pin", "b", "1", "a");
  assert.deepEqual([before.state.pins, before.state.shut, before.effects], [["b", "a"], {}, [{ op: "arrange", tabs: [2, 1, 3] }]]);
  assert.deepEqual(after(input, before.state).pins, ["b", "a"]);
  const last = run(input, "pin", "d", "1", "");
  assert.deepEqual([last.state.pins, last.effects], [["a", "d"], []], "a closed chat moves no tab");
  assert.deepEqual(run(input, "pin", "a", "0", "").state.pins, []);
  unchanged(input, "pin", "unknown", "1", "");
});

test("hide and unhideAll", () => {
  const input = world({ chats: [{ id: "a" }, { id: "b", cwd: ATLAS }] });
  const note = toast("hidden");
  const chat = run(input, "hide", "a");
  const both = reduce(chat.state, { a: "hideProject", v: [ATLAS_ID] }, input);
  assert.deepEqual([chat.effects, both.effects], [[note], [note]]);
  assert.deepEqual([after(input, both.state).projects, after(input, both.state).hidden], [[], { chats: 1, projects: 1 }]);
  assert.equal(after(input, reduce(both.state, { a: "unhideAll" }, input).state).projects.length, 2);
  unchanged(input, "hideProject", "c:\\unknown");
});

test("snooze takes minutes, -1 for the next answer and 0 to wake", () => {
  const input = world({ chats: [{ id: "a" }, { id: "w", tab: 1, agent: "waiting_input" }] });
  const hour = run(input, "snooze", "a", "60").state;
  assert.deepEqual([hour.snooze, hour.folds], [{ a: { until: NOW + 60 * MINUTE } }, { "#snoozed": true }]);
  assert.deepEqual(reduce(hour, { a: "snooze", v: ["a", "0"] }, input).state.snooze, {});
  assert.deepEqual(run(input, "snooze", "a", "-1").state.snooze, { a: { until: "reply" } });
  const waiting = run(input, "snooze", "w", "60").state;
  assert.deepEqual(after(input, waiting).snoozed.ids, ["w"], "a question the user has seen does not wake it");
  unchanged(input, "snooze", "a", "soon");
});

test("fold, more, shut and height", () => {
  const input = world({ chats: Array.from({ length: 7 }, (_, i) => ({ id: `c${i}` })) });
  const open = run(input, "fold", PID, "1").state;
  assert.equal(after(input, open).projects[0].open, true);
  assert.equal(after(input, reduce(open, { a: "fold", v: [PID, "0"] }, input).state).projects[0].open, false);
  assert.equal(after(input, run(input, "fold", "#missing", "1").state).missing.open, true);
  const more = run(input, "more", PID).state;
  assert.equal(after(input, more).projects[0].ids.length, 7);
  assert.equal(after(input, reduce(more, { a: "more", v: [PID] }, input).state).projects[0].ids.length, 5);
  const sized = reduce(run(input, "shut", "loose", "1").state, { a: "height", v: ["pin", "120.4"] }, input).state;
  assert.deepEqual(after(input, sized).sections, { pin: { shut: false, h: 120 }, proj: { shut: false }, loose: { shut: true } });
  assert.deepEqual(reduce(sized, { a: "height", v: ["pin", ""] }, input).state.heights, {});
  unchanged(input, "shut", "unknown", "1");
});

test("move reorders projects and chats by hand", () => {
  const input = world({
    chats: [{ id: "a", tab: 1, ago: 1 }, { id: "b", tab: 2, ago: 2 }, { id: "c", ago: 3 }, { id: "d", ago: 4 }, { id: "p", cwd: ATLAS, tab: 3, ago: 5 }],
    opts: { projSort: "recent" },
  });
  const project = run(input, "move", "project", ATLAS_ID, PID);
  assert.deepEqual([project.state.projects, project.state.opts.projSort], [[ATLAS_ID, PID], "manual"]);
  assert.deepEqual(project.effects, [{ op: "arrange", tabs: [3, 1, 2] }]);

  const chat = run(input, "move", "chat", "b", "a");
  assert.deepEqual([chat.state.chats, chat.state.opts.chatSort], [{ [PID]: ["b", "a", "c", "d"] }, "manual"]);
  assert.deepEqual(chat.effects, [{ op: "arrange", tabs: [2, 1, 3] }]);
  const closed = run(input, "move", "chat", "c", "");
  assert.deepEqual([after(input, closed.state).projects[0].ids, closed.effects], [["a", "b", "d", "c"], []]);
  unchanged(input, "move", "chat", "a", "p");
  unchanged(input, "move", "chat", "a", "a");
});

test("opt takes only known values", () => {
  const input = world({ state: { view: { more: { [PID]: true } } } });
  assert.equal(run(input, "opt", "dense", "true").state.opts.dense, true);
  assert.equal(run(input, "opt", "age", "0").state.opts.age, false);
  assert.equal(run(input, "opt", "fireAt", "late").state.opts.fireAt, "late");
  assert.equal(run(input, "opt", "noticeAt", "tr").state.opts.noticeAt, "tr");
  const limit = run(input, "opt", "limit", "-1").state;
  assert.deepEqual([limit.opts.limit, limit.view.more], [-1, {}]);
  assert.deepEqual(run(input, "opt", "native", "1").effects, [{ op: "native", on: true }]);
  for (const [key, value] of [["dense", "yes"], ["limit", "4"], ["fireAt", "never"], ["unknown", "1"], ["toString", "1"]]) unchanged(input, "opt", key, value);
});

test("reco, profile, showProfile, search, native and cmd", () => {
  const input = world({ opts: { dense: true, native: true }, state: { off: ["team"], heights: { pin: 90 }, pins: ["a"] } });
  const reco = run(input, "reco");
  assert.deepEqual([reco.state.opts, reco.state.off, reco.state.heights, reco.state.pins], [OPTS, [], {}, ["a"]]);
  assert.deepEqual(reco.effects, [{ op: "native", on: false }]);
  assert.equal(after(input, run(input, "profile", "team").state).profile, "team");
  unchanged(input, "profile", "unknown");
  assert.deepEqual(run(input, "showProfile", "team", "1").state.off, []);
  assert.deepEqual(run(input, "showProfile", "work", "0").state.off, ["team", "work"]);
  assert.equal(run(input, "search", " game ").state.view.q, "game");
  assert.equal(run(input, "search").state.view.q, "");
  const native = run(input, "native", "0");
  assert.deepEqual([native.state.opts.native, native.effects], [false, [{ op: "native", on: false }]]);
  assert.deepEqual(run(input, "autohide", "1").effects, [{ op: "autohide", on: true }]);
  assert.deepEqual(run(input, "autohide", "0").effects, [{ op: "autohide", on: false }]);
  assert.deepEqual(run(input, "digits", "1").effects, [{ op: "digits", on: true }]);
  assert.deepEqual(run(input, "digits", "0").effects, [{ op: "digits", on: false }]);
  const open = { op: "open", cwd: input.home, label: "menu.spend" };
  assert.deepEqual(run(input, "spend", "work").effects, [{ ...open, argv: ["omp", "--profile", "work", "stats", "--port", "0"] }]);
  assert.deepEqual(run(input, "spend", "default").effects, [{ ...open, argv: ["omp", "stats", "--port", "0"] }]);
  unchanged(input, "spend", "unknown");
  const commands = { settings: "preferences", theme: "theme", host: "switch_host", updates: "check_for_updates", reload: "reload_plugins", help: "help" };
  for (const [name, id] of Object.entries(commands)) assert.deepEqual(run(input, "cmd", name).effects, [{ op: "command", name: id }]);
  unchanged(input, "cmd", "quit");
  unchanged(input, "unknown");
  unchanged(input, "constructor");
});

test("next walks the waiting chats after the selected one and unfolds their project", () => {
  const chats = [1, 2, 3].map((i) => ({ id: `w${i}`, tab: i, ago: i, agent: "waiting_input" }));
  const go = (focused) => run(world({ chats: [...chats, { id: "idle", tab: 4 }], focused }), "next");
  for (const [focused, tab] of [[4, 1], [1, 2], [2, 3], [3, 1]]) assert.deepEqual(go(focused).effects, [{ op: "focusTab", tab, pane: tab }], `from ${focused}`);
  assert.equal(go(4).state.folds[PID], true);
  const none = run(world({ chats: [{ id: "idle", tab: 4 }] }), "next");
  assert.deepEqual(none.effects, [toast("none_waiting")]);
});

test("in a split tab every action goes to the pane of its chat", () => {
  const input = world({ chats: [{ id: "a", tab: 1, agent: "waiting_input" }, { id: "b", tab: 1, agent: "waiting_input" }], focused: 1 });
  const from = (focusedPane) => ({ ...input, win: { ...input.win, focusedPane } });
  assert.deepEqual(run(from(1), "open", "b").effects, [{ op: "focusTab", tab: 1, pane: 2 }]);
  assert.deepEqual(run(from(1), "next").effects, [{ op: "focusTab", tab: 1, pane: 2 }]);
  assert.deepEqual(run(from(2), "next").effects, [{ op: "focusTab", tab: 1, pane: 1 }]);
  assert.deepEqual(run(from(1), "copyLink", "b").effects, [{ op: "command", name: "copy_session_link", tab: 1, pane: 2 }]);
  assert.deepEqual(run(from(1), "tab", "b", "move:session").effects, [{ op: "command", name: "move_pane_to_session", tab: 1, pane: 2 }]);
});

test("a finish stays marked until its tab is looked at", () => {
  const input = world({ chats: [{ id: "a", tab: 1 }, { id: "b", tab: 2 }], focused: 2 });
  const finish = (result, extra = {}) => onFinished(input.state, { tab: 1, file: fileOf("a"), result }, { ...input, ...extra });
  const done = finish("done");
  assert.deepEqual(done.finish, { a: { r: "done", at: NOW } });
  assert.equal(after(input, done).chats.a.st, "done");
  assert.equal(after(input, finish("failed")).chats.a.st, "err");
  assert.deepEqual(finish("done", { win: { ...input.win, focused: 1 } }).finish, {}, "seen as it finished");
  assert.deepEqual(finish("done", { win: { ...input.win, focused: 1, active: false } }).finish, done.finish, "the window was in the background");
  for (const result of ["exited", "closed"]) assert.deepEqual(onFinished(done, { tab: 1, file: fileOf("a"), result }, input).finish, {});

  const look = (win) => onLive(done, input.win, { ...input, win: { ...input.win, ...win } }).finish;
  assert.deepEqual(look({ focused: 2 }), done.finish);
  assert.deepEqual(look({ focused: 1, active: false }), done.finish);
  assert.deepEqual(look({ focused: 1 }), {});
  assert.deepEqual(look({ tabs: input.win.tabs.slice(1), agents: input.win.agents.slice(1) }), {}, "its tab closed");
});

test("another agent that ends in an omp chat's tab does not touch the chat", () => {
  const snooze = { a: { until: "reply", at: NOW } };
  const input = world({ chats: [{ id: "a", tab: 1 }, { id: "b", tab: 2 }], focused: 2, state: { snooze } });
  for (const result of ["done", "failed"]) {
    const next = onFinished(input.state, { tab: 1, result }, input);
    assert.deepEqual([next.finish, next.snooze], [{}, snooze], result);
  }
});

test("a finish the user saw here stays seen when another window saves its mark", () => {
  const input = world({ chats: [{ id: "a", tab: 1 }, { id: "b", tab: 2 }], focused: 1 });
  const away = { ...input.win, focused: 2 };
  const adopt = (state, at, win) => onShared({ ...state, finish: { a: { r: "done", at } } }, { ...input, win }).finish;
  const kept = (at) => ({ a: { r: "done", at } });

  const watched = onFinished(input.state, { tab: 1, file: fileOf("a"), result: "done" }, input);
  assert.deepEqual(adopt(watched, NOW + 40, input.win), {}, "still in front");
  assert.deepEqual(adopt(watched, NOW + 40, away), {}, "the user went to another tab right after it");
  assert.deepEqual(adopt(watched, NOW + MINUTE, away), kept(NOW + MINUTE), "a later finish");

  const late = { ...input, now: NOW + 500 };
  const visited = onLive({ ...input.state, finish: kept(NOW) }, away, late);
  assert.deepEqual(adopt(visited, NOW + 40, away), {}, "seen half a second after it");

  assert.deepEqual(adopt(input.state, NOW, input.win), {}, "in front when the mark comes");
  assert.deepEqual(adopt(input.state, NOW, { ...input.win, active: false }), kept(NOW), "nobody looked");
  assert.deepEqual(adopt(input.state, NOW, null), kept(NOW), "the window has not reported yet");
});

test("an answer ends a snooze that waits for it", () => {
  const input = world({ chats: [{ id: "a", tab: 1 }], state: { snooze: { a: { until: "reply" } } } });
  assert.deepEqual(onFinished(input.state, { tab: 1, file: fileOf("a"), result: "done" }, input).snooze, {});
});

test("a chat opened just now is not frozen, however old it is", () => {
  const input = world({ chats: [{ id: "a", tab: 1, ago: 9000 }], focused: 1 });
  assert.equal(buildModel(input).chats.a.cold, 3);
  const opened = onLive(input.state, { ...input.win, tabs: [], agents: [] }, input);
  assert.deepEqual([after(input, opened).chats.a.cold, after(input, opened).chats.a.age], [undefined, 0]);
  assert.equal(onLive(input.state, null, input), input.state, "the first report opens nothing");
});

test("an old chat opened just now is not frozen when omp goes on in a copy that is listed later", () => {
  const old = { id: "a", ago: 3 * 1440 };
  const tab = { id: 7, pos: 1, title: "a", cwd: ORBIT, panes: 1 }, agent = { pane: 1, tab: 7, state: "idle", cwd: ORBIT };
  const cases = [
    ["resumed from the list", { state: { view: { opening: { a: { at: NOW, tab: 7 } } } } }, { tabs: [], agents: [] }],
    ["resumed by hand in the tab in front", { focused: 7 }, { agents: [] }],
    ["open for a minute", { state: { opened: { a: NOW - MINUTE } } }, { agents: [{ ...agent, file: fileOf("a") }] }],
  ];
  for (const [name, spec, before] of cases) {
    const early = world({ chats: [old], ...spec });
    Object.assign(early.win, { tabs: [tab], agents: [{ ...agent, file: UNLISTED }] });
    const reported = onLive(early.state, { ...early.win, ...before }, early);
    const waiting = settle(reported, survey({ ...early, state: reported }), early);

    const listed = { ...early, sessions: world({ chats: [{ ...old, parts: [COPY, "a"] }] }).sessions };
    const state = settle(waiting, survey({ ...listed, state: waiting }), listed);
    const { tab: shown, cold } = after(listed, state).chats.a;
    assert.deepEqual([shown, cold], [7, undefined], name);
    assert.deepEqual(reduce(state, { a: "closeFrozen" }, listed).effects, [], name);
    assert.deepEqual(Object.keys(state.opened), ["a"], name);
  }

  const other = world({ chats: [old, { id: "x", tab: 7 }], state: { opened: { a: NOW - MINUTE } } });
  const left = onLive(other.state, { ...other.win, agents: [{ ...agent, file: fileOf("a") }] }, other);
  assert.deepEqual(left.opened, {}, "its tab went on with another chat");
});

test("a closed terminal leaves no pin for the next tab with its number", () => {
  const input = world({ terms: [{ id: 8, title: "sh" }], state: { pins: ["tab:8"], hide: { "tab:8": true } } });
  const next = onLive(input.state, input.win, { ...input, win: { ...input.win, tabs: [] } });
  assert.deepEqual([next.pins, next.hide], [[], {}]);
});

test("settle drops what has come true", () => {
  const input = world({
    chats: [{ id: "over" }, { id: "held", tab: 1 }, { id: "named", title: "Taken over" }, { id: "queued", title: "Old" }, { id: "colored", tab: 2, color: "red" }],
    state: {
      snooze: { over: { until: NOW }, held: { until: NOW + MINUTE, held: true } },
      names: { named: "Taken over", queued: "New" },
      view: { tabs: { 1: { color: "blue", at: NOW }, 2: { color: "red", at: NOW } }, opening: { held: { at: NOW, tab: 1 }, over: { at: NOW } } },
    },
  });
  const next = settle(input.state, survey(input), input);
  assert.deepEqual(next.snooze, { held: { until: NOW + MINUTE } });
  assert.deepEqual(next.names, { queued: "New" });
  assert.deepEqual(next.view.tabs, { 1: { color: "blue", at: NOW } });
  assert.deepEqual(next.view.opening, { over: { at: NOW } });
  const later = { ...input, state: next, now: NOW + 3000 };
  assert.deepEqual(settle(next, survey(later), later).view.tabs, {}, "Tern never confirmed it");
  const calm = world({ chats: [{ id: "a" }] });
  assert.equal(settle(calm.state, survey(calm), calm), calm.state);
});

test("new projects get a fixed place on top", () => {
  const chats = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, cwd: `C:\\p\\${i}`, ago: i, tab: i === 4 ? 1 : undefined }));
  const input = world({ chats });
  const first = adoptProjects(input.state, survey(input));
  assert.deepEqual(first.projects, [0, 1, 2, 3, 4].map((i) => `c:\\p\\${i}`));
  assert.deepEqual(Object.keys(first.folds), ["c:\\p\\0", "c:\\p\\1", "c:\\p\\2", "c:\\p\\4"]);
  const grown = world({ chats: [...chats, { id: "new", cwd: ATLAS, ago: 9 }], state: first });
  const second = adoptProjects(grown.state, survey(grown));
  assert.deepEqual([second.projects[0], second.folds[ATLAS_ID]], [ATLAS_ID, true]);
  assert.equal(adoptProjects(second, survey({ ...grown, state: second })), second);
});

test("the 90% warning comes once per account and window", () => {
  const account = { id: "anthropic:1a2b3c4d", name: "Claude", kind: "5h", pct: 90, reset: 75, seen: 0, level: 2, profiles: ["work"], windowStart: NOW - 225 * MINUTE };
  const input = world();
  const warn = (state, change = {}) => warnings(state, { ...input, limits: { ...input.limits, accounts: [{ ...account, ...change }] } });
  const first = warn(input.state);
  assert.deepEqual(first.effects, [toast("limit.5h", { name: "Claude", pct: 90, reset: 75 }, "warn")]);
  assert.deepEqual(warn(first.state, { pct: 97, windowStart: account.windowStart + MINUTE }).effects, []);
  assert.equal(warn(first.state, { windowStart: account.windowStart + 300 * MINUTE }).effects.length, 1);
  assert.deepEqual(warn(input.state, { pct: 89 }).effects, []);
  assert.deepEqual(warn(input.state, { pct: undefined, stale: true }).effects, []);
  assert.equal(warn(input.state, { kind: "week" }).effects[0].key, "limit.week");
  const muted = { ...input.state, opts: { ...input.state.opts, warn: false } };
  assert.deepEqual(warn(muted).effects, []);
});

test("two windows on one file keep each other's changes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yan-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const one = new Store(dir, { onChange: (before, now) => seen.push([before.opts.dense, now.opts.dense]) });
  one.set({ ...one.state, pins: ["a"], names: { a: "First", b: "Second" }, finish: { a: { r: "done", at: 1 } } });
  one.flush();
  const two = new Store(dir);
  assert.deepEqual(two.state.pins, ["a"]);

  one.set({ ...one.state, pins: ["a", "x"], names: { a: "Changed", b: "Second" }, finish: {}, view: { ...one.state.view, q: "mine" } });
  two.set({ ...two.state, pins: ["y", "a"], names: { a: "First" }, opts: { ...two.state.opts, dense: true } });
  one.flush();
  two.flush();
  one.sync();
  for (const { state } of [one, two, new Store(dir)]) {
    assert.deepEqual([[...state.pins].sort(), state.names, state.finish, state.opts.dense], [["a", "x", "y"], { a: "Changed" }, {}, true]);
  }
  assert.deepEqual(seen, [[false, true]]);
  assert.equal(one.state.view.q, "mine");
  assert.equal(new Store(dir).state.view.q, "", "a search belongs to one window");
});

test("a broken state file is set aside and a foreign one falls back to the defaults", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yan-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broken = '{"pins": ["a", "b"], "opts": {"dense": tr';
  writeFileSync(join(dir, "state.json"), broken);
  const errors = [];
  const store = new Store(dir, { onError: (error) => errors.push(error.name) });
  assert.deepEqual([store.state, errors], [freshState(), ["SyntaxError"]]);
  store.set({ ...store.state, pins: ["c"] });
  store.flush();
  assert.equal(readFileSync(join(dir, "state.json.bad"), "utf8"), broken);
  assert.deepEqual(new Store(dir).state.pins, ["c"]);
  writeFileSync(join(dir, "state.json"), JSON.stringify({ opts: { dense: true, limit: 4, old: 1 }, pins: "a", folds: { [PID]: true } }));
  const { opts, pins, folds } = new Store(dir).state;
  assert.deepEqual([opts, pins, folds], [{ ...OPTS, dense: true }, [], { [PID]: true }]);
});

test("only snoozes with an end are read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yan-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const good = { a: { until: NOW }, b: { until: "reply", held: true } };
  writeFileSync(join(dir, "state.json"), JSON.stringify({ snooze: { ...good, c: null, d: {}, e: 5, f: { until: "soon" }, g: { until: null }, h: [] } }));
  const { state } = new Store(dir);
  assert.deepEqual(state.snooze, good);
  const input = world({ state });
  assert.deepEqual(settle(input.state, survey(input), input).snooze, { b: good.b }, "for chats that are gone");
});

test("a state file that cannot be read is never replaced", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yan-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "state.json"));
  const errors = [];
  const store = new Store(dir, { onError: (error) => errors.push(error.code) });
  store.sync();
  store.set({ ...store.state, pins: ["a"] });
  store.flush();
  assert.equal(errors[0], "EISDIR");
  rmSync(join(dir, "state.json"), { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify({ names: { b: "Kept" } }));
  store.flush();
  const { pins, names } = new Store(dir).state;
  assert.deepEqual([pins, names], [["a"], { b: "Kept" }]);
});

test("a save waits for another window's lock and clears one that was left behind", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yan-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = join(dir, "state.json.lock");
  const store = new Store(dir);
  writeFileSync(lock, "");
  store.set({ ...store.state, pins: ["a"] });
  store.flush();
  assert.deepEqual([existsSync(join(dir, "state.json")), existsSync(lock)], [false, true], "a held lock is respected");
  utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  store.flush();
  assert.deepEqual([new Store(dir).state.pins, existsSync(lock)], [["a"], false]);
});

test("a save that met a lock is made once the lock is gone", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "yan-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = join(dir, "state.json.lock");
  const store = new Store(dir);
  writeFileSync(lock, "");
  store.set({ ...store.state, pins: ["a"] });
  store.flush();
  rmSync(lock);
  for (const end = Date.now() + 3000; !existsSync(join(dir, "state.json")) && Date.now() < end; ) await delay(10);
  assert.deepEqual(new Store(dir).state.pins, ["a"]);
});

test("closing frozen chats spares a tab that holds anything else", () => {
  const old = 2 * 24 * 60;
  const chats = [{ id: "a", tab: 1, ago: old, panes: 1 }, { id: "b", tab: 2, ago: old, panes: 2 }, { id: "c", tab: 3, ago: old, panes: 2 }, { id: "d", tab: 3, ago: old }];
  assert.deepEqual(run(world({ chats }), "closeFrozen").effects, [{ op: "closeTab", tab: 1 }, { op: "closeTab", tab: 3 }]);
});

test("a snoozed question stays asleep while its tab is reported late after a restart", () => {
  const nap = { until: NOW + 24 * 60 * MINUTE, held: true };
  const late = world({ chats: [{ id: "a" }], state: { snooze: { a: nap } } });
  const state = settle(late.state, survey(late), late);
  assert.deepEqual(state.snooze.a, nap);
  const back = world({ chats: [{ id: "a", tab: 1, agent: "waiting_input" }], state: { snooze: state.snooze } });
  assert.equal(survey(back).rows.get("a").asleep, true);
});

test("reordering projects keeps the place of one whose folder is away", () => {
  const input = world({ chats: [{ id: "a" }, { id: "b", cwd: ATLAS }], state: { projects: [PID, "e:\\away", ATLAS_ID] } });
  assert.deepEqual(run(input, "move", "project", ATLAS_ID, PID).state.projects, [ATLAS_ID, PID, "e:\\away"]);
});

test("a chat or project takes its own choice for after a limit, and gives it back", () => {
  const input = world({ chats: [{ id: "a", tab: 1 }] });
  assert.deepEqual(run(input, "resumes", "a", "1").state.resumes, { a: true });
  assert.deepEqual(run(input, "resumes", PID, "0").state.resumes, { [PID]: false });
  assert.deepEqual(run({ ...input, state: run(input, "resumes", "a", "1").state }, "resumes", "a", "").state.resumes, {});
  unchanged(input, "resumes", "nobody", "1");
});
