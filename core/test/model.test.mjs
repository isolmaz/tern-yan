import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModel, chatOfFile, currentAccounts, prose, survey } from "../model.mjs";
import { freshState } from "../store.mjs";

const NOW = Date.UTC(2026, 0, 10, 12);
const MINUTE = 60_000;
const HOME = "C:\\Users\\me";
const ORBIT = "C:\\projects\\orbit";
const PID = "c:\\projects\\orbit";
const CLAUDE = "anthropic:1a2b3c4d";

/**
 * Input of `buildModel` from short chat specs; `tab` opens a chat, `agent` is Tern's state for it. `parts` are the ids of
 * its files, newest first, and `runs` is the one omp has open. A chat in two tabs is listed once for each.
 */
function world({ chats = [], terms = [], opts = {}, state = {}, kinds = {}, focused = null, ...rest } = {}) {
  const sessions = new Map();
  const lives = new Map();
  const spend = new Map();
  const paces = new Map();
  const tabs = [];
  const agents = [];
  for (const {
    id, parts = [id], runs = parts[0], cwd = ORBIT, prof = "work", title = id, ago = 0, tab, agent = "idle", live, use, pace = use, cost = use, ...look
  } of chats) {
    const files = parts.map((part) => ({ id: part, file: `C:\\omp\\${prof}\\${part}.jsonl` }));
    const { file } = files.find((part) => part.id === runs);
    sessions.set(id, { id, file: files[0].file, parts: files, prof, cwd, title, lastAt: NOW - ago * MINUTE, spend: [] });
    if (live) lives.set(runs, { v: 1, id: runs, file, pid: 1, at: NOW, turn: "idle", subs: 0, bg: [], ...live });
    if (cost) spend.set(id, use === undefined ? { acct: CLAUDE, cost } : { acct: CLAUDE, cost, use });
    if (pace !== undefined) paces.set(id, { acct: CLAUDE, use: pace });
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
    win: { focused, active: true, tabs, agents, tern: { theme: "titanium", font: "Geist", size: 14, width: 329 } },
    limits: { accounts: [], uses: new Map(), spend, paces },
    ...rest,
  };
}

const model = (spec) => buildModel(world(spec));
const project = (m, id = PID) => m.projects.find((p) => p.id === id);
const range = (n, make) => Array.from({ length: n }, (_, i) => make(i + 1));

test("omp's icon and code leave the title, and only those", () => {
  const table = [
    ["\u{F02A2} SHIP: Publish it", "\u{F02A2}", "Publish it"],
    ["🎵 TUNE: Sound levels", "🎵", "Sound levels"],
    ["⚙️ CI2: Speed: up", "⚙️", "Speed: up"],
    ["👩‍💻 DEV: Pair up", "👩‍💻", "Pair up"],
    ["🇹🇷 TRNS: Turkish texts", "🇹🇷", "Turkish texts"],
    ["\u23fb PWR: Sleep", "\u23fb", "Sleep"],
    ["♥ LOVE: Letter", "♥", "Letter"],
    ["\u2600\ufe0e SUN: Shine", "\u2600\ufe0e", "Shine"],
    ["🎵🎵 TUNE: Twice", undefined, "🎵🎵 TUNE: Twice"],
    ["FIX: The login loop", undefined, "FIX: The login loop"],
    ["🎵 Sound levels", undefined, "🎵 Sound levels"],
    ["🎵 TUNE: ", undefined, "🎵 TUNE: "],
    ["Şu PR: bakalım", undefined, "Şu PR: bakalım"],
  ];
  for (const [title, icon, name] of table) {
    const { a, "tab:2": tab } = model({ chats: [{ id: "a", title }], terms: [{ id: 2, name: title }] }).chats;
    assert.deepEqual([a.icon, a.title], [icon, name], title);
    assert.deepEqual([tab.icon, tab.title], [icon, name], title);
  }
});

test("the icon and code do not count when chats are sorted by name, and search still finds them", () => {
  const chats = [{ id: "z", title: "🎵 AAA: Zebra", tab: 1 }, { id: "m", title: "Mango", tab: 2 }, { id: "a", title: "🎵 ZZZ: Apple", tab: 3 }];
  assert.deepEqual(project(model({ chats, opts: { chatSort: "az" } })).ids, ["a", "m", "z"]);
  assert.deepEqual(model({ chats, state: { view: { q: "zzz" } } }).search.ids, ["a"]);
});

test("a question counts as asked by Tern's card only when no other pane off screen waits", () => {
  const chats = [{ id: "a", tab: 1, agent: "waiting_input" }, { id: "b", tab: 2 }];
  const lone = (spec, change = () => {}) => {
    const input = world({ chats, focused: 2, ...spec });
    input.win.focusedPane = 2;
    change(input.win);
    const m = buildModel(input);
    return [m.need, m.lone];
  };
  const other = (win) => win.agents.push({ pane: 9, tab: 9, state: "waiting_input" });
  assert.deepEqual(lone({}), ["a", true]);
  assert.deepEqual(lone({ terms: [{ id: 9, title: "claude" }] }, other), ["a", undefined]);
  assert.deepEqual(lone({ chats: [chats[0], { ...chats[1], agent: "waiting_input" }] }), ["a", true], "the pane on screen has no card");
  const untold = [{ ...chats[0], agent: "working", live: { ask: "Which one?" } }, chats[1]];
  assert.deepEqual(lone({ chats: untold }), ["a", undefined], "Tern does not know of it");
  assert.deepEqual(lone({ chats: untold, terms: [{ id: 9, title: "claude" }] }, other), ["a", undefined], "the one card is another agent's");
});

test("the open list has every tab, waiting chats first, hidden and snoozed ones too", () => {
  const m = model({
    chats: [
      { id: "idle", tab: 1, ago: 1 }, { id: "asks", tab: 2, agent: "waiting_input", ago: 90 }, { id: "closed" },
      { id: "hidden", tab: 3, ago: 2 }, { id: "asleep", tab: 4, ago: 3 }, { id: "gone", tab: 5, ago: 4, cwd: "C:\\gone" }, { id: "off", tab: 6, ago: 5, prof: "team" },
    ],
    terms: [{ id: 7, title: "sh", what: "git" }],
    kinds: { "C:\\gone": "missing" }, opts: { gone: false },
    state: { hide: { hidden: true }, snooze: { asleep: { until: NOW + 60 * MINUTE } }, off: ["team"], pins: ["idle"] },
  });
  assert.deepEqual(m.open, ["asks", "idle", "hidden", "asleep", "gone", "off", "tab:7"]);
  assert.deepEqual(m.open.filter((id) => !m.chats[id]), []);
  assert.equal(m.chats["tab:7"].what, "git");
  assert.deepEqual(m.open.filter((id) => m.chats[id].hidden), ["hidden", "gone", "off"]);
});

test("status takes the first rule that fits", () => {
  const bg = [{ id: "j1", label: "pnpm test" }];
  const failed = { r: "failed", at: NOW };
  const done = { r: "done", at: NOW };
  const table = [
    ["no tab", { tab: undefined, live: { turn: "working", ask: "Which one?" } }, null, "closed"],
    ["program ended", { agent: "exited" }, done, "closed"],
    ["Tern waits", { agent: "waiting_input", live: { turn: "working" } }, failed, "wait"],
    ["question in the live file", { agent: "working", live: { ask: "Which one?" } }, null, "wait"],
    ["question 90 s old", { live: { ask: "Which one?", at: NOW - 90_000 } }, null, "wait"],
    ["question older than 90 s", { live: { ask: "Which one?", at: NOW - 90_001 } }, null, "idle"],
    ["background command while Tern says working", { agent: "working", live: { bg } }, null, "bg"],
    ["the same after an old failure", { agent: "working", live: { bg } }, failed, "bg"],
    ["background command while Tern says idle", { live: { bg } }, null, "bg"],
    ["unseen finish before the background command", { live: { bg } }, done, "done"],
    ["unseen failure before the background command", { live: { bg } }, failed, "err"],
    ["stale background command", { live: { bg, at: NOW - 90_001 } }, null, "idle"],
    ["Tern works", { agent: "working" }, failed, "work"],
    ["live file works", { live: { turn: "working", bg } }, done, "work"],
    ["stuck: no heartbeat", { live: { turn: "working", at: NOW - 90_001 } }, null, "idle"],
    ["failed, not seen", {}, failed, "err"],
    ["done, not seen", {}, done, "done"],
    ["open", {}, null, "idle"],
  ];
  for (const [name, chat, mark, expected] of table) {
    const m = model({ chats: [{ id: "a", tab: 1, ...chat }], state: { finish: mark ? { a: mark } : {} } });
    assert.equal(m.chats.a.st, expected, name);
  }
});

test("a background command counts as work when its status is switched off", () => {
  const chat = { id: "a", tab: 1, agent: "working", live: { bg: [{ id: "j1", label: "pnpm test" }] } };
  assert.equal(model({ chats: [chat], opts: { bg: false } }).chats.a.st, "work");
});

test("the status line is one plain line of at most 160 characters", () => {
  const line = (chat, extra = {}) => model({ chats: [{ id: "a", tab: 1, ...chat }], ...extra }).chats.a.line;
  const done = { state: { finish: { a: { r: "done", at: NOW } } } };
  const failed = { state: { finish: { a: { r: "failed", at: NOW } } } };
  assert.deepEqual(line({ live: { ask: "Browser\n or server?" } }), { k: "ask", s: "Browser or server?" });
  assert.equal(line({ live: { ask: "Browser?" } }, { opts: { ask: false } }), undefined);
  assert.deepEqual(line({ live: { done: "## **Ready** to merge `main`, *two* notes" } }, done), { k: "done", s: "Ready to merge main, two notes" });
  assert.deepEqual(line({ live: { done: "- Fixed #12, 2 * 3 > 5" } }, done), { k: "done", s: "Fixed #12, 2 * 3 > 5" });
  assert.equal(line({}, done), undefined);
  assert.deepEqual(line({ live: { err: "Overloaded" } }, failed), { k: "err", s: "Overloaded" });
  assert.equal(line({}, failed), undefined);
  assert.deepEqual(line({ live: { bg: [{ id: "1", label: "pnpm test" }, { id: "2", label: "vite" }] } }), { k: "bg", s: "pnpm test, vite" });
  assert.equal(line({ live: { ask: "x".repeat(160) } }).s, "x".repeat(160));
  assert.equal(line({ live: { ask: "x".repeat(161) } }).s, `${"x".repeat(159)}…`);
});

test("a folder decides the group; a picked folder brings a missing chat back", () => {
  const chats = [
    { id: "a" }, { id: "b", cwd: "c:/Projects/ORBIT/" }, { id: "home", cwd: HOME }, { id: "gone", cwd: "C:\\old\\pdf" }, { id: "moved", cwd: "C:\\old\\pdf" },
  ];
  const kinds = { [HOME]: "loose", "C:\\old\\pdf": "missing" };
  const m = model({ chats, kinds, state: { folders: { moved: ORBIT } } });
  assert.deepEqual(m.projects.map((p) => p.id), [PID]);
  assert.deepEqual(project(m).ids, ["a", "b", "moved"]);
  assert.deepEqual(m.loose, { ids: ["home"], more: 0 });
  assert.deepEqual(m.missing, { ids: ["gone"], more: 0, total: 1, open: false });
  assert.equal(m.chats.gone.missing, true);
  assert.equal(m.chats.gone.pname, "pdf");
  assert.equal("p" in m.chats.gone, false);
  assert.equal("pname" in m.chats.home, false);
  assert.deepEqual(model({ chats, kinds, opts: { gone: false } }).missing.ids, []);
});

test("projects that share a name show their parent folder", () => {
  const m = model({ chats: [{ id: "a", cwd: "C:\\one\\web" }, { id: "b", cwd: "C:\\two\\Web", ago: 1 }, { id: "c", ago: 2 }] });
  assert.deepEqual(m.projects.map((p) => p.name), ["one/web", "two/Web", "orbit"]);
  assert.equal(m.chats.a.pname, "one/web");
});

test("a project lists open chats and the newest closed ones", () => {
  const chats = [{ id: "open", tab: 1, ago: 500 }, ...range(7, (i) => ({ id: `c${i}`, ago: i }))];
  const closed = (n) => range(n, (i) => `c${i}`);
  for (const [limit, shown] of [[0, 0], [3, 3], [5, 5], [10, 7], [-1, 7]]) {
    const p = project(model({ chats, opts: { limit } }));
    assert.deepEqual([p.ids, p.more], [["open", ...closed(shown)], 7 - shown], `limit ${limit}`);
  }
  assert.equal(project(model({ chats, state: { view: { more: { [PID]: true } } } })).more, 0);
});

test("pinned, snoozed and hidden chats appear only in their own place", () => {
  const chats = [...range(4, (i) => ({ id: `c${i}`, ago: i })), { id: "off", prof: "team" }, { id: "x", cwd: "C:\\projects\\x" }];
  const state = { pins: ["c1"], snooze: { c2: { until: NOW + 10 * MINUTE } }, hide: { c3: true }, off: ["team"], hideProjects: { "c:\\projects\\x": true } };
  const m = model({ chats, state });
  assert.deepEqual(m.pins, ["c1"]);
  assert.equal(m.chats.c1.pin, true);
  assert.deepEqual(m.snoozed, { ids: ["c2"], total: 1, open: false });
  assert.deepEqual(m.projects.map((p) => p.ids), [["c4"]]);
  assert.deepEqual(m.hidden, { chats: 1, projects: 1 });
  assert.deepEqual(m.profiles.map((p) => [p.id, p.chats, p.shown]), [["default", 0, true], ["team", 1, false], ["work", 5, true]]);
});

test("a project stays while its only chat is pinned and goes when all its chats are hidden", () => {
  assert.deepEqual(project(model({ chats: [{ id: "a" }], state: { pins: ["a"] } })).ids, []);
  assert.equal(project(model({ chats: [{ id: "a" }], state: { hide: { a: true } } })), undefined);
});

test("chats sort by recent, title or hand", () => {
  const mixed = [
    { id: "closed" }, { id: "openOld", tab: 1, ago: 50 }, { id: "wait", tab: 2, agent: "waiting_input", ago: 900 }, { id: "openNew", tab: 3, ago: 5 },
  ];
  const terms = [{ id: 9, title: "pnpm dev", cwd: ORBIT }];
  assert.deepEqual(project(model({ chats: mixed, terms })).ids, ["wait", "openNew", "openOld", "tab:9", "closed"]);
  const names = ["Zebra", "ışık", "İnci", "çam", "cam", "Ilgaz"].map((title, i) => ({ id: `${i}`, title }));
  const az = model({ chats: names, opts: { chatSort: "az", limit: -1 }, lang: "tr" });
  assert.deepEqual(project(az).ids.map((id) => az.chats[id].title), ["cam", "çam", "Ilgaz", "ışık", "İnci", "Zebra"]);
  const words = ["Zebra", "Öl", "Apfel"].map((title, i) => ({ id: `${i}`, title }));
  const sorted = (lang) => project(model({ chats: words, opts: { chatSort: "az", limit: -1 }, lang })).ids.map((id) => words[id].title);
  assert.deepEqual([sorted("de"), sorted("sv")], [["Apfel", "Öl", "Zebra"], ["Apfel", "Zebra", "Öl"]]);
  const hand = { chats: range(3, (i) => ({ id: `c${i}`, ago: i })), opts: { chatSort: "manual" }, state: { chats: { [PID]: ["c3", "c1"] } } };
  assert.deepEqual(project(model(hand)).ids, ["c2", "c3", "c1"]);
});

test("projects sort by hand, recent or name", () => {
  const chats = ["beta", "alfa", "çay"].map((name, i) => ({ id: name, cwd: `C:\\p\\${name}`, ago: i }));
  const order = (projSort, projects = []) => model({ chats, opts: { projSort }, state: { projects } }).projects.map((p) => p.name);
  assert.deepEqual(order("recent"), ["beta", "alfa", "çay"]);
  assert.deepEqual(order("az"), ["alfa", "beta", "çay"]);
  assert.deepEqual(order("manual", ["c:\\p\\çay", "c:\\p\\beta"]), ["alfa", "çay", "beta"]);
});

test("search ignores case and the Turkish i, and reaches every chat", () => {
  const chats = [{ id: "a", title: "Işık ayarı" }, { id: "b", title: "İşık planı", ago: 1 }, { id: "c", title: "Other", cwd: "C:\\p\\Iris", ago: 2 }];
  const state = { hide: { a: true }, snooze: { b: { until: "reply" } } };
  const find = (q) => model({ chats, state: { ...state, view: { q } } }).search;
  for (const q of ["ışık", "IŞIK", "işik"]) assert.deepEqual(find(q), { q, ids: ["a", "b"], total: 2 }, q);
  assert.deepEqual(find("ıRİS").ids, ["c"]);
  assert.deepEqual(find("nothing"), { q: "nothing", ids: [], total: 0 });
  assert.equal(find(""), undefined);
  const many = model({ chats: range(61, (i) => ({ id: `c${i}` })), state: { view: { q: "orbit" } } }).search;
  assert.deepEqual([many.ids.length, many.total], [60, 61]);
});

test("fire levels follow the account percent a chat used", () => {
  const steps = { early: [5, 15, 30], normal: [10, 25, 45], late: [20, 40, 60] };
  for (const [fireAt, limits] of Object.entries(steps)) {
    limits.forEach((use, i) => {
      const hot = (value) => model({ chats: [{ id: "a", tab: 1, use: value }], opts: { fireAt } }).chats.a.hot ?? 0;
      assert.deepEqual([hot(use - 1), hot(use)], [i, i + 1], `${fireAt} ${use}`);
    });
  }
});

test("only the hottest burning chat reaches level 3", () => {
  const m = model({
    chats: [
      { id: "top", tab: 1, use: 60 }, { id: "second", tab: 2, use: 50 }, { id: "closed", use: 90 }, { id: "frozen", tab: 3, use: 70, ago: 60 },
    ],
  });
  assert.deepEqual(["top", "second", "closed", "frozen"].map((id) => m.chats[id].hot), [3, 2, undefined, undefined]);
  assert.equal(m.chats.frozen.cold, 1);
  assert.equal(model({ chats: [{ id: "a", tab: 1, use: 60 }], opts: { fire: false } }).chats.a.hot, undefined);
});

test("fire goes by speed, or by what was used since the reset when that is chosen", () => {
  const chats = [{ id: "a", tab: 1, use: 3, pace: 30 }];
  const fire = (opts) => { const { use, hot } = model({ chats, opts }).chats.a; return { use, hot }; };
  assert.deepEqual(fire({}), { use: 30, hot: 2 });
  assert.deepEqual(fire({ fireBy: "since" }), { use: 3, hot: undefined });
});

test("ice levels follow the minutes an open chat stayed idle", () => {
  const steps = { early: [30, 120, 480], normal: [60, 360, 1440], late: [180, 720, 2880] };
  for (const [iceAt, limits] of Object.entries(steps)) {
    limits.forEach((ago, i) => {
      const cold = (value) => model({ chats: [{ id: "a", tab: 1, ago: value }], opts: { iceAt } }).chats.a.cold ?? 0;
      assert.deepEqual([cold(ago - 1), cold(ago)], [i, i + 1], `${iceAt} ${ago}`);
    });
  }
  assert.equal(model({ chats: [{ id: "a", ago: 5000 }] }).chats.a.cold, undefined);
  assert.equal(model({ chats: [{ id: "a", tab: 1, ago: 5000, agent: "waiting_input" }] }).chats.a.cold, undefined);
  assert.equal(model({ chats: [{ id: "a", tab: 1, ago: 5000 }], opts: { ice: false } }).chats.a.cold, undefined);
});

test("project fire mixes running chats with the project's share", () => {
  const burn = (running, share, opts) =>
    project(model({
      chats: [
        ...range(running, (i) => ({ id: `r${i}`, tab: i, agent: "working", cost: i === 1 ? share : 0 })),
        { id: "other", cwd: "C:\\p\\other", cost: 100 - share },
      ],
      opts,
    }));
  for (const [running, share, blaze] of [[1, 100, 0], [2, 34, 1], [2, 35, 1], [2, 54, 1], [2, 55, 2], [3, 60, 2], [3, 75, 3], [4, 80, 3]]) {
    const p = burn(running, share);
    assert.deepEqual([p.running, p.share, p.blaze], [running, share, blaze], `${running} running, ${share}%`);
  }
  assert.equal(burn(4, 80, { fireProj: false }).blaze, 0);
  assert.equal(burn(4, 80, { fire: false }).blaze, 0);
  const hot = project(model({ chats: [{ id: "a", tab: 1, use: 50, cost: 80 }, { id: "b", cwd: "C:\\p\\other", cost: 20 }] }));
  assert.deepEqual([hot.running, hot.blaze], [0, 2]);
});

test("a project does not burn for chats that are pinned or hidden", () => {
  const chats = [
    { id: "a", tab: 1, use: 60, cost: 60, agent: "working" },
    { id: "b", tab: 2, use: 30, cost: 30, agent: "working" },
    { id: "c", tab: 3, cost: 10 },
  ];
  const seen = (state) => {
    const p = project(model({ chats, state }));
    return [p.running, p.share, p.blaze];
  };
  assert.deepEqual(seen({}), [2, 100, 2]);
  assert.deepEqual(seen({ pins: ["a", "b"] }), [0, 10, 0]);
  assert.deepEqual(seen({ pins: ["a"], hide: { b: true } }), [0, 10, 0]);
  assert.equal(model({ chats, state: { pins: ["a", "b"] } }).chats.a.hot, 3);
});

test("the master switch removes every effect", () => {
  const chats = [{ id: "hot", tab: 1, use: 60, agent: "working" }, { id: "warm", tab: 2, agent: "working" }, { id: "cold", tab: 3, ago: 5000 }];
  const on = model({ chats });
  assert.deepEqual([on.chats.hot.hot, on.chats.cold.cold, project(on).blaze, on.frozen], [3, 3, 2, 1]);
  const off = model({ chats, opts: { fxAll: false } });
  assert.deepEqual([off.chats.hot.hot, off.chats.cold.cold, project(off).blaze, off.frozen], [undefined, undefined, 0, 0]);
});

test("a snooze ends on time, on a new question, or on an answer", () => {
  const until = NOW + 10 * MINUTE;
  const table = [
    ["running", { until }, "idle", {}, 10],
    ["over", { until: NOW }, "idle", {}, null],
    ["a new question", { until }, "waiting_input", {}, null],
    ["a new question, wake off", { until }, "waiting_input", { wake: false }, 10],
    ["it was waiting already", { until, held: true }, "waiting_input", {}, 10],
    ["until it answers", { until: "reply" }, "working", {}, -1],
    ["answered with a question", { until: "reply" }, "waiting_input", { wake: false }, null],
  ];
  for (const [name, nap, agent, opts, left] of table) {
    const m = model({ chats: [{ id: "a", tab: 1, agent }], opts, state: { snooze: { a: nap } } });
    assert.deepEqual([m.snoozed.ids, m.chats.a.until ?? null], [left === null ? [] : ["a"], left], name);
  }
});

test("attention groups what needs the user; the need card skips the chat on screen", () => {
  const spec = {
    chats: [
      { id: "w1", tab: 1, agent: "waiting_input", ago: 5 }, { id: "w2", tab: 2, agent: "waiting_input", ago: 20 }, { id: "w3", tab: 3, agent: "waiting_input", ago: 30 },
      { id: "e", tab: 4 }, { id: "d", tab: 5 }, { id: "k", tab: 6, agent: "working" }, { id: "b", tab: 7, live: { bg: [{ id: "1", label: "x" }] } },
      { id: "quiet", tab: 8 }, { id: "hidden", tab: 9, agent: "waiting_input" },
    ],
    state: { hide: { hidden: true }, finish: { e: { r: "failed", at: NOW }, d: { r: "done", at: NOW } } },
  };
  const m = model({ ...spec, focused: 1 });
  assert.deepEqual(m.attention, {
    count: 3,
    groups: [
      { st: "wait", ids: ["w1", "w2", "w3"] }, { st: "err", ids: ["e"] }, { st: "done", ids: ["d"] }, { st: "work", ids: ["k"] }, { st: "bg", ids: ["b"] },
    ],
  });
  assert.deepEqual([m.sel, m.need], ["w1", "w2"]);
  assert.equal(model({ ...spec, focused: 8 }).need, "w1");
  assert.deepEqual(project(m).sum, { wait: 3, err: 1, done: 1, work: 1 });
});

test("a row asks before closing when that would end running work in its tab", () => {
  const bg = [{ id: "j1", label: "pnpm test" }];
  const term = { id: 9, title: "pnpm dev", cwd: ORBIT };
  const other = (state) => (win) => win.agents.push({ pane: 50, tab: 9, state, cwd: ORBIT, command: "claude" });
  const table = [
    ["idle panes side by side", { chats: [{ id: "a", tab: 1, panes: 2 }, { id: "b", tab: 1 }], terms: [term] }, []],
    ["a closed chat", { chats: [{ id: "a", live: { turn: "working" } }] }, []],
    ["it waits for an answer", { chats: [{ id: "a", tab: 1, agent: "waiting_input" }, { id: "b", tab: 2 }] }, ["a"]],
    ["it works", { chats: [{ id: "a", tab: 1, agent: "working" }] }, ["a"]],
    ["a background command", { chats: [{ id: "a", tab: 1, live: { bg } }] }, ["a"]],
    ["a background command after an unseen finish", { chats: [{ id: "a", tab: 1, live: { bg } }], state: { finish: { a: { r: "done", at: NOW } } } }, ["a"]],
    ["a background command in a stale live file", { chats: [{ id: "a", tab: 1, live: { bg, at: NOW - 90_001 } }] }, []],
    ["the chat in the next pane works", { chats: [{ id: "a", tab: 1 }, { id: "b", tab: 1, agent: "working" }, { id: "c", tab: 2 }] }, ["a", "b"]],
    ["the shell in the next pane runs a command", { chats: [{ id: "a", tab: 1, busy: true }] }, ["a"]],
    ["a terminal runs a command", { terms: [{ ...term, busy: true }] }, ["tab:9"]],
    ["another agent works", { terms: [term] }, ["tab:9"], other("working")],
    ["another agent waits", { terms: [term] }, ["tab:9"], other("waiting_input")],
    ["another agent is idle", { terms: [term] }, [], other("idle")],
    ["another agent has ended", { terms: [term] }, [], other("exited")],
    ["the question is switched off", { chats: [{ id: "a", tab: 1, agent: "working" }], terms: [{ ...term, busy: true }], opts: { confirm: false } }, []],
    ["Tern never asks", { chats: [{ id: "a", tab: 1, agent: "working" }] }, [], (win) => { win.confirmClose = "never"; }],
    ["Tern always asks", { chats: [{ id: "a", tab: 1 }, { id: "b" }], terms: [term] }, ["a", "tab:9"], (win) => { win.confirmClose = "always"; }],
    ["Tern asks for running work", { chats: [{ id: "a", tab: 1 }, { id: "b", tab: 2, agent: "working" }] }, ["b"], (win) => { win.confirmClose = "running"; }],
  ];
  for (const [name, spec, expected, change] of table) {
    const input = world(spec);
    change?.(input.win);
    const { chats } = buildModel(input);
    assert.deepEqual(Object.keys(chats).filter((id) => chats[id].ask), expected, name);
  }
});

test("in a split tab the chat in the focused pane is the selected one", () => {
  const input = world({ chats: [{ id: "a", tab: 1, agent: "waiting_input" }, { id: "b", tab: 1, agent: "waiting_input" }, { id: "c", tab: 2 }], focused: 1 });
  for (const [focusedPane, sel, need] of [[1, "a", "b"], [2, "b", "a"], [77, "a", "b"], [null, "a", "b"]]) {
    const m = buildModel({ ...input, win: { ...input.win, focusedPane } });
    assert.deepEqual([m.sel, m.need], [sel, need], `pane ${focusedPane}`);
  }
});

test("terminals sit under the project that holds their folder", () => {
  const terms = [
    { id: 5, title: "pnpm dev", cwd: "c:/Projects/orbit/src" }, { id: 6, name: "logs", title: "tail", cwd: "D:\\elsewhere" }, { id: 7, title: "ssh", cwd: ORBIT, remote: true },
  ];
  const m = model({ chats: [{ id: "a" }], terms, focused: 6 });
  assert.deepEqual(project(m).ids, ["tab:5", "a"]);
  assert.deepEqual(m.loose.ids, ["tab:6", "tab:7"]);
  assert.deepEqual(m.chats["tab:5"], { id: "tab:5", title: "pnpm dev", st: "idle", prof: "default", p: PID, pname: "orbit", age: 0, term: true, tab: 5 });
  assert.equal(m.chats["tab:6"].title, "logs");
  assert.equal(m.sel, "tab:6");
  assert.deepEqual(model({ chats: [{ id: "a" }], terms, opts: { terms: false } }).loose.ids, []);
});

test("with plain terminals hidden, the tab of an agent without a chat still has a row", () => {
  const input = world({ terms: [{ id: 5, title: "sh" }, { id: 6, title: "remote omp", remote: true }, { id: 7, title: "left" }], opts: { terms: false } });
  input.win.agents.push({ pane: 6, tab: 6, state: "waiting_input" }, { pane: 7, tab: 7, state: "exited" });
  assert.deepEqual(buildModel(input).loose.ids, ["tab:6"]);
});

test("a chat in several tabs has the one in front, else the one with its newest file; the others stay as terminals", () => {
  const spec = (...runs) => runs.map((part, i) => ({ id: "a", parts: ["c", "b", "a"], runs: part, tab: i + 1 }));
  const places = (chats, more) => {
    const m = model({ chats, ...more });
    return [m.chats.a.tab, project(m).ids.filter((id) => id !== "a").sort()];
  };
  assert.deepEqual(places(spec("a", "c", "b")), [2, ["tab:1", "tab:3"]]);
  assert.deepEqual(places(spec("a", "c", "b"), { focused: 3 }), [3, ["tab:1", "tab:2"]]);
  assert.deepEqual(places(spec("a", "b")), [1, ["tab:2"]]);
  const hidden = { terms: [{ id: 9, title: "sh", cwd: ORBIT }], opts: { terms: false } };
  assert.deepEqual(places(spec("a", "c"), hidden), [2, ["tab:1"]], "it can still be closed when plain terminals are hidden");
});

test("a chat shows what the omp in its tab reports, not another one that has a copy open", () => {
  const chat = { id: "a", parts: ["c", "a"], tab: 1 };
  const chats = [{ ...chat, runs: "a", tab: undefined, live: { ask: "Asked elsewhere" } }, { ...chat, live: { ask: "Asked here" } }];
  assert.deepEqual(model({ chats }).chats.a.line, { k: "ask", s: "Asked here" });
  assert.equal(model({ chats: [chats[0], chat] }).chats.a.st, "idle");
});

test("a heartbeat belongs to the chat of its file when two profiles hold the same ids", () => {
  const parts = ["c", "a"];
  const { rows } = survey(world({ chats: [{ id: "a", parts, tab: 1, live: { ask: "Which one?" } }, { id: "c", parts, prof: "team" }] }));
  assert.deepEqual([rows.get("a").st, rows.get("c").st, rows.get("c").elsewhere], ["wait", "closed", false]);
});

test("a chat runs elsewhere when any of its files has a fresh heartbeat but no tab", () => {
  const elsewhere = (runs, at) => survey(world({ chats: [{ id: "a", parts: ["c", "b", "a"], runs, live: { at } }] })).rows.get("a").elsewhere;
  assert.deepEqual(["a", "b", "c"].map((runs) => elsewhere(runs, NOW)), [true, true, true]);
  assert.equal(elsewhere("b", NOW - 90_001), false);
});

test("a file is known by the id in its name when the list has it elsewhere", () => {
  const copy = "11111111-2222-4333-8444-555555555555";
  const input = world({ chats: [{ id: "a", parts: [copy, "a"] }] });
  assert.equal(chatOfFile(`C:\\moved\\2026-01-10T12-00-00-000Z_${copy}.jsonl`, input), "a");
});

test("a chat omp has not written yet already has its row", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const input = world();
  const file = `C:\\omp\\profiles\\team\\agent\\sessions\\x\\2026-01-10T12-00-00-000Z_${id}.jsonl`;
  input.win.tabs.push({ id: 4, pos: 1, title: "omp", cwd: ORBIT });
  input.win.agents.push({ pane: 1, tab: 4, state: "idle", file, cwd: ORBIT });
  assert.deepEqual(buildModel(input).chats[id], { id, st: "idle", prof: "team", p: PID, pname: "orbit", age: 0, tab: 4 });
});

test("the default profile is the chosen one, else omp's own", () => {
  assert.equal(model({ state: { profile: "team" } }).profile, "team");
  assert.equal(model({ state: { profile: null } }).profile, "default");
  assert.equal(model({ state: { profile: "removed" } }).profile, "default");
});

test("a folder keeps the system's own separators", () => {
  const table = [
    ["/Users/ada/code/app/", "/Users/ada/code/app", "app"],
    ["/", "/", "/"],
    ["C:/code/app/", "C:\\code\\app", "app"],
    ["C:\\", "C:\\", "C:\\"],
    ["\\\\server\\share\\app", "\\\\server\\share\\app", "app"],
  ];
  for (const [cwd, path, name] of table) {
    const { rows, projects } = survey(world({ chats: [{ id: "a", cwd }] }));
    assert.deepEqual([rows.get("a").cwd, projects[0].path, projects[0].name], [path, path, name], cwd);
  }
});

test("a profile's account is the one it spent the most on in the last 5 hours", () => {
  const CLAUDE_ID = "anthropic:1";
  const GO_ID = "opencode-go:2";
  const SPAN = 300 * MINUTE;
  const polled = new Map([["anthropic", CLAUDE_ID], ["opencode-go", GO_ID]]);
  const accounts = [{ id: CLAUDE_ID, seen: 9 }, { id: GO_ID, seen: 1 }];
  const table = [
    ["a later, cheaper entry changes nothing", [[[MINUTE, "anthropic", 2]], [[0, "opencode-go", 0.0024]]], CLAUDE_ID],
    ["costs add up over chats", [[[3 * MINUTE, "anthropic", 2]], [[2 * MINUTE, "anthropic", 2], [MINUTE, "opencode-go", 3]]], CLAUDE_ID],
    ["exactly 5 hours ago still counts", [[[SPAN, "anthropic", 9], [0, "opencode-go", 1]]], CLAUDE_ID],
    ["older than 5 hours does not", [[[SPAN + 1, "anthropic", 9], [0, "opencode-go", 1]]], GO_ID],
    ["an old profile uses its newest", [[[2 * SPAN, "anthropic", 1], [3 * SPAN, "opencode-go", 50]]], CLAUDE_ID],
    ["its provider has no account", [[[0, "unlimited", 5], [0, "anthropic", 1]]], undefined],
    ["only background calls: the newest reading", [[[0, "anthropic", 1, true]]], GO_ID],
    ["no spending: the newest reading", [[]], GO_ID],
  ];
  for (const [name, chats, expected] of table) {
    const sessions = new Map(chats.map((spend, i) => [`${i}`, {
      prof: "work", spend: spend.map(([ago, provider, cost, background]) => ({ at: NOW - ago, provider, cost, ...(background && { background }) })),
    }]));
    assert.equal(currentAccounts(sessions, { accounts, byProfile: new Map([["work", polled]]) }, NOW).get("work"), expected, name);
  }
});

test("the model has the contract's fields and no others", () => {
  const input = world({
    chats: [
      { id: "a", tab: 1, agent: "waiting_input", live: { ask: "Which one?", subs: 2 }, use: 50, color: "blue", locked: true }, { id: "b", tab: 2, ago: 5000 },
      { id: "c", ago: 3 }, { id: "gone", cwd: "C:\\old" }, { id: "nap", ago: 1 },
    ],
    terms: [{ id: 9, title: "pnpm dev", cwd: ORBIT }],
    kinds: { "C:\\old": "missing" },
    state: { pins: ["c"], snooze: { nap: { until: "reply" } }, heights: { pin: 120 }, shut: { loose: true }, view: { q: "a" } },
    focused: 2,
  });
  const account = { id: CLAUDE, name: "Claude", kind: "5h", pct: 62, reset: 130, week: 31, unused: 40, seen: 1, level: 0, profiles: ["work"] };
  input.limits.accounts = [{ ...account, stale: undefined, windowStart: NOW }];
  input.limits.uses = new Map([["work", CLAUDE]]);
  const m = buildModel(input);
  assert.deepEqual(JSON.parse(JSON.stringify(m)), m, "no undefined members");
  assert.deepEqual(Object.keys(m).sort(), [
    "accounts", "acct", "attention", "chats", "frozen", "hidden", "lone", "loose", "missing", "motion", "need", "open", "opts", "pins", "profile", "profiles",
    "projects", "rev", "search", "sections", "sel", "snoozed", "status", "tern",
  ]);
  assert.deepEqual(m.chats.a, {
    id: "a", title: "a", st: "wait", prof: "work", p: PID, pname: "orbit", age: 0, tab: 1, color: "blue", locked: true, ask: true, subs: 2,
    line: { k: "ask", s: "Which one?" }, use: 50, acct: CLAUDE, hot: 3,
  });
  assert.deepEqual(m.chats.b, { id: "b", title: "b", st: "idle", prof: "work", p: PID, pname: "orbit", age: 5000, tab: 2, cold: 3 });
  assert.deepEqual(m.chats.nap, { id: "nap", title: "nap", st: "closed", prof: "work", p: PID, pname: "orbit", age: 1, until: -1 });
  assert.deepEqual(m.accounts, [account]);
  assert.deepEqual(m.profiles.at(-1), { id: "work", chats: 5, shown: true, acct: CLAUDE });
  assert.deepEqual(Object.keys(m.projects[0]), ["id", "name", "path", "open", "ids", "more", "sum", "blaze", "running", "share"]);
  assert.deepEqual(m.sections, { pin: { shut: false, h: 120 }, proj: { shut: false }, loose: { shut: true } });
  const listed = [m.pins, m.projects[0].ids, m.loose.ids, m.missing.ids, m.snoozed.ids, m.search.ids, m.attention.groups.flatMap((g) => g.ids), [m.sel, m.need]].flat();
  assert.deepEqual([...new Set(listed)].sort(), Object.keys(m.chats).sort());
});

test("the hover card tells what fits the chat's state", () => {
  const seen = { says: "All 12 checks pass.", turnAt: NOW - 12.5 * MINUTE, used: 90_000, model: "claude-opus-5-6", effort: "high", tasks: { done: 2, total: 5, now: "Write tests" } };
  const peek = (chat, spec = {}) => model({ chats: [{ id: "a", tab: 1, ago: 3, ...chat }], peek: { id: "a", seen }, ...spec }).peek;
  const failed = { state: { finish: { a: { r: "failed", at: NOW } } } };

  const mem = { used: 82_000, max: 200_000 };
  const work = peek({ agent: "working", live: { turn: "working", subs: 2, who: ["Tester", "Writer"], mem } });
  assert.deepEqual(work, {
    id: "a", min: 12, says: { k: "said", s: "All 12 checks pass." }, ...mem,
    model: "claude-opus-5-6", effort: "high", tasks: seen.tasks, who: ["Tester", "Writer"],
  });

  assert.deepEqual(peek({ live: { ask: "Which one?" } }).says, { k: "ask", s: "Which one?" });
  assert.deepEqual(peek({ live: { ask: "Which one?" } }, { state: { opts: { ask: false } } }).says, { k: "ask", s: "Which one?" });
  assert.deepEqual(peek({ live: { err: "429 limit reached" } }, failed).says, { k: "err", s: "429 limit reached" });
  assert.deepEqual(peek({}, failed).says, { k: "err", s: undefined });
  assert.deepEqual(peek({ live: { err: "" } }, failed).says, { k: "err", s: undefined });
  assert.deepEqual(peek({ live: { ask: "Move saves", plan: true } }).says, { k: "plan", s: "Move saves" });
  assert.deepEqual(peek({ live: { mem: { ...mem, says: 5 } } }).says, { k: "said", s: "All 12 checks pass." });

  // Nothing runs in a closed chat, so its size comes from omp's catalog, when the model is there.
  const closed = peek({ tab: undefined });
  assert.deepEqual([closed.min, closed.used, closed.max, closed.who], [3, 90_000, undefined, undefined]);
  const listed = peek({ tab: undefined }, { peek: { id: "a", seen: { ...seen, max: 1_000_000 } } });
  assert.deepEqual([listed.used, listed.max], [90_000, 1_000_000]);
});

test("a chat without a file yet is placed by the folder omp runs in, not by the one Tern knows", () => {
  const place = (live) => {
    const input = world({ kinds: { [HOME]: "loose" } });
    const file = "C:\\omp\\work\\2026-12-20_01a2b9db-76ca-779b-b0cf-0ac1cbe7bef1.jsonl", id = "01a2b9db-76ca-779b-b0cf-0ac1cbe7bef1";
    input.win.tabs = [{ id: 1, pos: 1, title: "omp", cwd: HOME }];
    input.win.agents = [{ pane: 1, tab: 1, state: "idle", file, cwd: HOME }];
    if (live) input.lives.set(id, { v: 1, id, file, pid: 1, at: NOW, turn: "idle", subs: 0, bg: [], ...live });
    const m = buildModel(input);
    return [m.chats[id].pname, m.loose.ids.length];
  };
  assert.deepEqual(place({ cwd: ORBIT }), ["orbit", 0]);
  assert.deepEqual(place({}), [undefined, 1]);
  assert.deepEqual(place(undefined), [undefined, 1]);
});

test("a plan review is told apart from a question", () => {
  const m = model({ chats: [{ id: "a", tab: 1, live: { ask: "Move saves", plan: true } }, { id: "b", tab: 2, live: { ask: "Which one?" } }] });
  assert.deepEqual([m.chats.a.line, m.chats.b.line], [{ k: "plan", s: "Move saves" }, { k: "ask", s: "Which one?" }]);
});

test("a long answer full of asterisks is read at once", () => {
  const start = performance.now();
  prose("*a ".repeat(70_000));
  assert.ok(performance.now() - start < 1000);
  assert.equal(prose("The *second* and *third one* of 2 * 3 * 4"), "The second and third one of 2 * 3 * 4");
});

test("the last answer stays out of the hover card when it is turned off, a question does not", () => {
  const spec = (live) => ({ chats: [{ id: "a", tab: 1, live }], opts: { peekSays: false }, peek: { id: "a", seen: { says: "Private text" } } });
  assert.equal(JSON.stringify(model(spec())).includes("Private text"), false);
  assert.deepEqual(model(spec({ ask: "Which one?" })).peek.says, { k: "ask", s: "Which one?" });
});

test("the hover card tells what a chat cost, and comes for listed and unlisted chats alike", () => {
  const input = world({ chats: range(9, (i) => ({ id: `c${i}`, ago: i })), peek: { id: "c9", seen: {} } });
  input.sessions.get("c9").cost = 1.604;
  const m = buildModel(input);
  assert.equal(project(m).ids.includes("c9"), false);
  assert.deepEqual([m.peek.cost, m.chats.c9.title], [1.6, "c9"]);
  assert.equal(buildModel({ ...input, peek: { id: "gone", seen: {} } }).peek, undefined);
});

test("prose keeps the sentences of an answer", () => {
  const text = "## Done\n\n- **All** `12` checks pass\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---\n```sh\npnpm test\n```\n> Next: *ship* it";
  assert.equal(prose(text), "Done All 12 checks pass pnpm test Next: ship it");
});

test("a chat that waits for its limit tells when it goes on, and what it and its project chose", () => {
  const until = NOW + 130 * MINUTE;
  const m = model({
    chats: [
      { id: "a", tab: 1, agent: "working", live: { turn: "working", until } },
      { id: "b", tab: 2, agent: "working", live: { turn: "working", until: NOW - MINUTE } },
      { id: "c", tab: 3, live: { until } },
    ],
    state: { resumes: { a: false, [PID]: true } },
  });
  assert.deepEqual([m.chats.a.resumeIn, m.chats.b.resumeIn, m.chats.c.resumeIn], [130, undefined, undefined]);
  assert.deepEqual([m.chats.a.resume, m.chats.b.resume, project(m).resume], [false, undefined, true]);
});
