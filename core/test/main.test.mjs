import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { projectId } from "../sessions.mjs";

const MAIN = join(import.meta.dirname, "..", "main.mjs");
// A real folder outside any temp folder, wherever this repository is, so its chats form a project.
const PROJECT = dirname(process.execPath);
const PID = projectId(PROJECT);
const GONE = join(homedir(), "yan-test-folder-that-does-not-exist");
const CHAT = "11111111-2222-4333-8444-555555555555";
const LOST = "66666666-7777-4888-9999-000000000000";
const COPY = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const WAIT = 10_000;

function omp(t) {
  const root = mkdtempSync(join(tmpdir(), "yan-core-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const home = join(root, "omp");
  mkdirSync(join(home, "agent"), { recursive: true });
  mkdirSync(join(home, "profiles", "work", "agent"), { recursive: true });
  mkdirSync(join(home, "yan", "live"), { recursive: true });
  return { home, data: join(root, "data") };
}

/** `old` makes it the copy in which omp continues that chat. */
function writeChat(agentDir, { id, cwd, title, old }) {
  const timestamp = new Date(Date.now() - 10 * 60_000).toISOString();
  const file = join(agentDir, "sessions", "folder", `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  const records = [
    { type: "title", v: 1, title },
    { type: "session", version: 3, id, timestamp, cwd, parentSession: old, continuationOf: old },
    { type: "message", id: "m1", parentId: null, timestamp, message: { role: "user", content: "text" } },
  ];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  return file;
}

/** `preload` is module code that runs in the core's process before it. */
function startCore(t, { home, data }, preload = "") {
  const env = { ...process.env, YAN_OMP_HOME: home, YAN_BRIDGE_DIR: join(home, "yan") };
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, MAIN], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const messages = [];
  let errors = "";
  let wake = () => {};
  let read = 0;
  child.stderr.setEncoding("utf8").on("data", (text) => {
    errors += text;
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    messages.push(JSON.parse(line));
    wake();
  });
  const send = (message) => child.stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
  /** The next unread message that fits; the ones before it count as read. */
  const next = async (what, fits) => {
    const deadline = Date.now() + WAIT;
    for (;;) {
      while (read < messages.length) {
        const message = messages[read++];
        if (fits(message)) return message;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no message: ${what}; stderr: ${errors}`);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, left);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  };
  return {
    messages, send,
    errors: () => errors,
    ui: (a, ...v) => send({ t: "ui", a, v }),
    model: async (what, fits = () => true) => (await next(what, (message) => message.t === "model" && fits(message.m))).m,
    todo: async (op) => next(op, (message) => message.t === "do" && message.op === op),
    stop: async () => {
      const closed = once(child, "close");
      child.stdin.end();
      return (await closed)[0];
    },
  };
}

const live = (file, change = {}) => ({
  t: "live", lang: "en", motion: true, focused: 1, active: true, tern: { theme: "titanium", font: "Geist", size: 14, width: 329 },
  tabs: [{ id: 1, pos: 1, title: "shell", cwd: PROJECT, panes: 1 }, { id: 7, pos: 2, title: "omp", cwd: PROJECT, panes: 1 }],
  agents: [{ pane: 9, tab: 7, state: "idle", file, cwd: PROJECT }],
  ...change,
});

test("the core follows a chat from first model to exit", async (t) => {
  const paths = omp(t);
  const file = writeChat(join(paths.home, "profiles", "work", "agent"), { id: CHAT, cwd: PROJECT, title: "Save game design" });
  const lost = writeChat(join(paths.home, "agent"), { id: LOST, cwd: GONE, title: "Old invoice tool" });
  const scan = join(paths.home, "scan");
  // The chat folders answer once the file is there, so the first model always comes before the chats.
  const core = startCore(t, paths, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { existsSync, promises: { readdir } } = fs;
    fs.promises.readdir = async (...args) => {
      while (!existsSync(${JSON.stringify(scan)})) await new Promise((resolve) => setTimeout(resolve, 10));
      return readdir(...args);
    };
    syncBuiltinESMExports();
  `);

  core.send({ t: "hello", data: paths.data, lang: "en" });
  assert.equal((await core.model("first")).status, "loading");
  writeFileSync(scan, "");
  const ready = await core.model("ready", (m) => m.status === "ready");
  assert.deepEqual([ready.profile, ready.projects.map((p) => p.id), ready.projects[0].ids, ready.missing.ids], ["default", [PID], [CHAT], [LOST]]);
  assert.deepEqual([ready.chats[CHAT].title, ready.chats[CHAT].st, ready.chats[CHAT].age], ["Save game design", "closed", 10]);

  core.send(live(file, { agents: [{ pane: 9, tab: 7, state: "working", file, cwd: PROJECT }] }));
  const working = await core.model("working", (m) => m.chats[CHAT].st === "work");
  assert.deepEqual([working.chats[CHAT].tab, working.sel, working.projects[0].ids], [7, "tab:1", [CHAT, "tab:1"]]);
  assert.ok(working.rev > ready.rev);

  core.send(live(file));
  core.send({ t: "finished", pane: 9, tab: 7, file, result: "done" });
  await core.model("done", (m) => m.chats[CHAT].st === "done");
  core.send(live(file, { focused: 7 }));
  assert.equal((await core.model("seen", (m) => m.sel === CHAT)).chats[CHAT].st, "idle");

  core.send("{broken");
  core.ui("rename", CHAT, "New name");
  assert.deepEqual(await core.todo("renameTab"), { t: "do", op: "renameTab", tab: 7, name: "New name" });
  await core.model("renamed", (m) => m.chats[CHAT].title === "New name");
  assert.deepEqual(JSON.parse(readFileSync(join(paths.home, "yan", "cmd", `${CHAT}.json`), "utf8")), { v: 1, rename: "New name" });

  core.ui("open", LOST);
  const ask = await core.todo("pickFolder");
  core.send({ t: "done", id: ask.id, ok: true, value: PROJECT });
  const open = await core.todo("open");
  assert.deepEqual([open.argv, open.cwd, open.title], [["omp", "--resume", lost], PROJECT, "Old invoice tool"]);
  core.send({ t: "done", id: open.id, ok: true, value: 12 });
  const shell = live(file);
  core.send({ ...shell, tabs: [...shell.tabs, { id: 12, pos: 3, title: "omp", cwd: PROJECT, panes: 1 }] });
  const owned = await core.model("the new tab belongs to the chat", (m) => m.chats[LOST].tab === 12);
  assert.equal(owned.chats["tab:12"], undefined);
  assert.equal(owned.missing.total, 0);
  assert.ok(owned.projects[0].ids.includes(LOST));

  core.ui("close", CHAT);
  assert.equal((await core.todo("closeTab")).tab, 7);
  core.send(live(file, { tabs: [], agents: [], focused: null }));
  await core.model("closed", (m) => m.chats[CHAT].st === "closed");

  assert.equal(await core.stop(), 0);
  assert.equal(core.errors(), "yan: ignored an input line (SyntaxError)\n");
  assert.ok(core.messages.every((message) => message.t === "model" || message.t === "do"));
  const saved = JSON.parse(readFileSync(join(paths.data, "state.json"), "utf8"));
  assert.deepEqual([saved.names, saved.folders, saved.finish], [{ [CHAT]: "New name" }, { [LOST]: PROJECT }, {}]);
});

test("the hover card follows one chat, hides its keys and keeps its text out of our files", async (t) => {
  const paths = omp(t);
  const agent = join(paths.home, "agent");
  const file = writeChat(agent, { id: CHAT, cwd: PROJECT, title: "First" });
  writeChat(agent, { id: LOST, cwd: PROJECT, title: "Second" });
  const say = (text) =>
    appendFileSync(file, `${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text }], provider: "anthropic", model: "claude-opus-5-6", usage: { totalTokens: 900, cost: { total: 0.25 } } } })}\n`);
  say("Use API_KEY=abc123secret to **log in**");
  const tasks = [{ content: "Set API_KEY=abc123secret", status: "in_progress" }];
  appendFileSync(file, `${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "toolResult", toolCallId: "c1", toolName: "todo", details: { phases: [{ tasks }] } } })}\n`);
  const db = new DatabaseSync(join(agent, "models.db"));
  db.exec("CREATE TABLE model_cache (provider_id TEXT, updated_at INTEGER, models TEXT)");
  db.prepare("INSERT INTO model_cache VALUES ('anthropic', 1, ?)").run(JSON.stringify([{ id: "claude-opus-5-6", name: "Claude Opus 5.6", contextWindow: 1000 }]));
  db.close();
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  const ready = await core.model("ready", (m) => m.status === "ready");
  assert.equal(ready.peek, undefined);

  // The pointer only crosses the second chat on its way to the first one.
  core.ui("peek", LOST);
  core.ui("peek", CHAT);
  const first = await core.model("the card", (m) => m.peek);
  assert.equal(first.peek.id, CHAT);
  assert.deepEqual([first.peek.says, first.peek.used, first.peek.cost], [{ k: "said", s: "Use API_KEY=… to log in" }, 900, 0.25]);
  assert.deepEqual([first.peek.model, first.peek.max], ["Claude Opus 5.6", 1000]);
  assert.deepEqual(first.peek.tasks, { done: 0, total: 1, now: "Set API_KEY=…" });

  say("A newer answer");
  await core.model("the newer answer", (m) => m.peek?.says.s === "A newer answer");

  core.ui("peek", "");
  await core.model("no card", (m) => !m.peek);
  assert.equal(core.messages.some((message) => message.m?.peek?.id === LOST), false);
  assert.equal(await core.stop(), 0);
  const written = readdirSync(paths.data, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(written.length > 0);
  for (const entry of written) assert.equal(readFileSync(join(entry.parentPath, entry.name), "utf8").includes("newer answer"), false, entry.name);
  assert.equal(core.errors(), "");
});

/** Module code for `startCore` that makes every read of one chat take 600 ms. */
const slowly = (id) => `
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  const { open } = fs;
  fs.open = async (file, ...rest) => {
    if (String(file).includes("${id}")) await new Promise((done) => setTimeout(done, 600));
    return open(file, ...rest);
  };
  syncBuiltinESMExports();
`;

test("a slow read does not bring back the card of a chat the pointer has left", async (t) => {
  const paths = omp(t);
  const agent = join(paths.home, "agent");
  writeChat(agent, { id: CHAT, cwd: PROJECT, title: "First" });
  writeChat(agent, { id: LOST, cwd: PROJECT, title: "Second" });
  const core = startCore(t, paths, slowly(LOST));
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready");

  core.ui("peek", LOST);
  await new Promise((done) => setTimeout(done, 250));
  core.ui("peek", CHAT);
  await core.model("the other card", (m) => m.peek?.id === CHAT);
  await new Promise((done) => setTimeout(done, 800));
  assert.equal(await core.stop(), 0);
  assert.equal(core.messages.some((message) => message.m?.peek?.id === LOST), false);
});

test("a chat written while another one's card is on its way does not take the card back", async (t) => {
  const paths = omp(t);
  const agent = join(paths.home, "agent");
  const file = writeChat(agent, { id: CHAT, cwd: PROJECT, title: "First" });
  writeChat(agent, { id: LOST, cwd: PROJECT, title: "Second" });
  const core = startCore(t, paths, slowly(LOST));
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready");
  core.ui("peek", CHAT);
  await core.model("the first card", (m) => m.peek?.id === CHAT);

  core.ui("peek", LOST);
  appendFileSync(file, `${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: "more" } })}\n`);
  // The end of a turn has the core read the chats at once, which finds the new message.
  core.send({ t: "finished", tab: 1, file, result: "completed" });
  await core.model("the second card", (m) => m.peek?.id === LOST);
  assert.equal(await core.stop(), 0);
});

test("a chat opens in its old folder once the window finds that again", async (t) => {
  const paths = omp(t);
  writeChat(join(paths.home, "agent"), { id: LOST, cwd: GONE, title: "Old invoice tool" });
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  core.send(live(null, { tabs: [], agents: [], focused: null }));
  await core.model("missing", (m) => m.missing.ids.includes(LOST));
  core.ui("open", LOST);
  const ask = await core.todo("pickFolder");
  core.send({ t: "done", id: ask.id, ok: true, value: GONE });
  assert.equal((await core.todo("open")).cwd, GONE);
  assert.equal(await core.stop(), 0);
});

test("a chat in the second pane of a tab can be selected and reached", async (t) => {
  const paths = omp(t);
  const agentDir = join(paths.home, "profiles", "work", "agent");
  const files = [CHAT, LOST].map((id) => writeChat(agentDir, { id, cwd: PROJECT, title: id }));
  const core = startCore(t, paths);
  const split = (focusedPane) => live(null, {
    focused: 7, focusedPane, agents: files.map((file, i) => ({ pane: 20 + i, tab: 7, state: "idle", file, cwd: PROJECT })),
  });
  core.send({ t: "hello", data: paths.data, lang: "en" });
  core.send(split(20));
  await core.model("first pane", (m) => m.status === "ready" && m.sel === CHAT);
  core.ui("open", LOST);
  assert.deepEqual(await core.todo("focusTab"), { t: "do", op: "focusTab", tab: 7, pane: 21 });
  core.send(split(21));
  await core.model("second pane", (m) => m.sel === LOST);
  assert.equal(await core.stop(), 0);
});

test("the list keeps up when the clock is set back an hour", async (t) => {
  const paths = omp(t);
  const file = writeChat(join(paths.home, "profiles", "work", "agent"), { id: CHAT, cwd: PROJECT, title: "Save game design" });
  const flag = join(paths.home, "clock-is-back");
  const core = startCore(t, paths, `
    import { existsSync } from "node:fs";
    const now = Date.now;
    Date.now = () => now() - (existsSync(${JSON.stringify(flag)}) ? 3_600_000 : 0);
  `);
  const state = (st) => live(file, { agents: [{ pane: 9, tab: 7, state: st, file, cwd: PROJECT }] });
  core.send({ t: "hello", data: paths.data, lang: "en" });
  core.send(state("idle"));
  await core.model("ready", (m) => m.status === "ready" && m.chats[CHAT].st === "idle");
  writeFileSync(flag, "");
  for (const [agent, st] of [["working", "work"], ["idle", "idle"], ["working", "work"]]) {
    core.send(state(agent));
    await core.model(st, (m) => m.chats[CHAT].st === st);
  }
  assert.equal(await core.stop(), 0);
});

test("a folder on a share that does not answer holds nothing up", async (t) => {
  const paths = omp(t);
  const agentDir = join(paths.home, "profiles", "work", "agent");
  const SHARE = "\\\\yan-test.invalid\\work\\old";
  writeChat(agentDir, { id: CHAT, cwd: PROJECT, title: "Here" });
  writeChat(agentDir, { id: LOST, cwd: SHARE, title: "On the share" });
  const answer = join(paths.home, "share-answer");
  // The share answers what the file says, and nothing while there is no file. The timed look comes sooner than in real use.
  const core = startCore(t, paths, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { existsSync, promises: { access } } = fs;
    const every = setInterval;
    const asked = (path) => String(path) === ${JSON.stringify(SHARE)};
    fs.existsSync = (path) => asked(path) ? !!Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000) && false : existsSync(path);
    fs.promises.access = async (path) => {
      if (!asked(path)) return access(path);
      while (!existsSync(${JSON.stringify(answer)})) await new Promise((resolve) => setTimeout(resolve, 20));
      if (fs.readFileSync(${JSON.stringify(answer)}, "utf8") !== "there") throw new Error("gone");
    };
    globalThis.setInterval = (work, ms) => every(work, ms === 30_000 ? 100 : ms);
    syncBuiltinESMExports();
  `);
  const places = (m) => [m.projects.flatMap((p) => p.ids).sort(), m.missing.ids];

  core.send({ t: "hello", data: paths.data, lang: "en" });
  assert.deepEqual(places(await core.model("ready", (m) => m.status === "ready")), [[CHAT, LOST], []], "not known yet is not missing");
  core.ui("copyPath", LOST);
  assert.equal((await core.todo("copy")).text, SHARE);

  writeFileSync(answer, "gone");
  await core.model("the share says no", (m) => m.missing.ids.includes(LOST));
  rmSync(answer);
  const seen = core.messages.length;
  await new Promise((resolve) => setTimeout(resolve, 500));
  core.ui("search", "share");
  assert.deepEqual(places(await core.model("silent again", (m) => m.search)), [[CHAT], [LOST]]);
  assert.ok(core.messages.slice(seen).every(({ m }) => !m || m.missing.ids.includes(LOST)), "the last answer stands");

  writeFileSync(answer, "there");
  await core.model("the share is back", (m) => m.missing.total === 0);
  assert.equal(await core.stop(), 0);
  assert.equal(core.errors(), "");
});

test("a long new name gives way to a later rename inside omp", async (t) => {
  const paths = omp(t);
  const agentDir = join(paths.home, "profiles", "work", "agent");
  const file = writeChat(agentDir, { id: CHAT, cwd: PROJECT, title: "Before" });
  const [, ...body] = readFileSync(file, "utf8").split("\n");
  /** What omp does on a rename: a slot of 256 bytes with as much of the title as fits, and a record with all of it. A message follows. */
  const rename = (title, minutesAgo) => {
    const slot = { type: "title", v: 1, title, source: "user", updatedAt: new Date().toISOString(), pad: "" };
    while (Buffer.byteLength(JSON.stringify(slot)) > 255) slot.title = slot.title.slice(0, -1);
    slot.pad = " ".repeat(255 - Buffer.byteLength(JSON.stringify(slot)));
    body.splice(-1, 0, JSON.stringify({ type: "title_change", id: `t${body.length}`, timestamp: slot.updatedAt, title, source: "user" }));
    const timestamp = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    body.splice(-1, 0, JSON.stringify({ type: "message", id: `m${body.length}`, parentId: null, timestamp, message: { role: "user", content: "text" } }));
    writeFileSync(file, [JSON.stringify(slot), ...body].join("\n"));
  };
  rename("Before", 10); // A slot of full size, so later renames only append.
  const long = `Şarkı listesi ${"uzun ".repeat(40)}`.slice(0, 199).trim();
  const core = startCore(t, paths);
  const look = () => core.send({ t: "finished", pane: 9, tab: 7, file, result: "exited" });
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready");
  core.ui("rename", CHAT, long);
  await core.model("the new name", (m) => m.chats[CHAT].title === long);
  rename(JSON.parse(readFileSync(join(paths.home, "yan", "cmd", `${CHAT}.json`), "utf8")).rename, 5);
  look();
  await core.model("omp took the name over", (m) => m.chats[CHAT].age === 5 && m.chats[CHAT].title === long);
  rename("Named in omp", 1);
  look();
  await core.model("omp's name", (m) => m.chats[CHAT].title === "Named in omp");
  assert.equal(await core.stop(), 0);
});

test("a chat that finishes in front of the user stays seen with two windows", async (t) => {
  const paths = omp(t);
  const file = writeChat(join(paths.home, "profiles", "work", "agent"), { id: CHAT, cwd: PROJECT, title: "Save game design" });
  const [front, back] = [startCore(t, paths), startCore(t, paths)];
  for (const [core, change] of [[front, { focused: 7 }], [back, { active: false }]]) {
    core.send({ t: "hello", data: paths.data, lang: "en" });
    core.send(live(file, change));
    await core.model("ready", (m) => m.status === "ready" && m.chats[CHAT].st === "idle");
  }
  for (const core of [front, back]) core.send({ t: "finished", pane: 9, tab: 7, file, result: "done" });
  front.send(live(file)); // The user goes to another tab.
  await back.model("marked by the other window", (m) => m.chats[CHAT].st === "done");
  await back.model("cleared by the one in front", (m) => m.chats[CHAT].st === "idle");
  assert.ok(front.messages.every(({ m }) => m?.chats[CHAT]?.st !== "done"));
  assert.deepEqual([await front.stop(), await back.stop()], [0, 0]);
});

test("the bridge's live files reach the model", async (t) => {
  const paths = omp(t);
  const file = writeChat(join(paths.home, "profiles", "work", "agent"), { id: CHAT, cwd: PROJECT, title: "Save game design" });
  const core = startCore(t, paths);
  const put = (name, change) =>
    writeFileSync(join(paths.home, "yan", "live", name), JSON.stringify({ v: 1, id: CHAT, file, pid: process.pid, at: Date.now(), turn: "idle", subs: 0, bg: [], ...change }));

  core.send({ t: "hello", data: paths.data, lang: "en" });
  core.send(live(file));
  await core.model("open", (m) => m.status === "ready" && m.chats[CHAT]?.st === "idle");
  put(`${CHAT}.json.1.tmp`, { ask: "Not finished" });
  put(`${CHAT}.json`, { turn: "waiting", ask: "Browser or server?" });
  const waiting = await core.model("question", (m) => m.need === CHAT);
  assert.deepEqual([waiting.chats[CHAT].st, waiting.chats[CHAT].line], ["wait", { k: "ask", s: "Browser or server?" }]);
  const { pid } = spawnSync(process.execPath, ["--version"]);
  put(`${CHAT}.json`, { turn: "waiting", ask: "Left by a killed omp", pid });
  await core.model("answered", (m) => m.chats[CHAT].st === "idle");
  assert.equal(existsSync(join(paths.home, "yan", "live", `${CHAT}.json`)), false);
  assert.equal(await core.stop(), 0);
  assert.equal(core.errors(), "");
});

test("malformed records are left out and the rest is shown", async (t) => {
  const paths = omp(t);
  const agentDir = join(paths.home, "profiles", "work", "agent");
  const file = writeChat(agentDir, { id: CHAT, cwd: PROJECT, title: "Save game design" });
  writeChat(agentDir, { id: LOST, title: "Header without a folder" });
  mkdirSync(paths.data);
  writeFileSync(join(paths.data, "state.json"), JSON.stringify({ snooze: { [LOST]: null } }));
  const core = startCore(t, paths);
  const put = (name, change) =>
    writeFileSync(join(paths.home, "yan", "live", name), JSON.stringify({ v: 1, id: CHAT, file, pid: process.pid, at: Date.now(), turn: "waiting", subs: 0, bg: [], ...change }));

  core.send({ t: "hello", data: paths.data, lang: "en" });
  core.send(live(file));
  const ready = await core.model("ready", (m) => m.status === "ready" && m.chats[CHAT]?.st === "idle");
  assert.equal(LOST in ready.chats, false);
  const odd = [{ bg: {} }, { bg: undefined }, { bg: [null] }, { bg: [{ id: "1" }] }, { ask: 5 }, { err: {} }, { done: [] }, { title: 7 }, { file: 7 }, { at: "now" }, { subs: "2" }, { pid: null }];
  for (const [i, change] of odd.entries()) {
    // The folder lists it after the good one, so it would win if it counted.
    put("odd.json", { ask: "From the odd file", ...change });
    put(`${CHAT}.json`, { ask: `Question ${i}` });
    await core.model(JSON.stringify(change), (m) => m.chats[CHAT].line?.s === `Question ${i}`);
  }
  assert.equal(await core.stop(), 0);
  assert.equal(core.errors(), "");
});

test("an answer on the card is passed on only for the request the chat still has", async (t) => {
  const paths = omp(t);
  const file = writeChat(join(paths.home, "profiles", "work", "agent"), { id: CHAT, cwd: PROJECT, title: "Save game design" });
  const reply = join(paths.home, "yan", "cmd", `${CHAT}.answer.json`);
  const put = (change) =>
    writeFileSync(join(paths.home, "yan", "live", `${CHAT}.json`), JSON.stringify({ v: 1, id: CHAT, file, pid: process.pid, at: Date.now(), turn: "waiting", subs: 0, bg: [], ask: "ls", ...change }));
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  core.send(live(file));
  put({ gate: { id: "p1", s: "Allow tool: bash\nls" } });
  const asked = await core.model("the request", (m) => m.chats[CHAT]?.gate);
  assert.deepEqual(asked.chats[CHAT].gate, { id: "p1", s: "Allow tool: bash\nls" });

  core.ui("answer", CHAT, "p0", "1");
  core.ui("answer", LOST, "p1", "1");
  core.ui("opt", "resume", "1");
  await core.model("both were read", (m) => m.opts.resume === true);
  assert.equal(existsSync(join(paths.home, "yan", "cmd")), false);

  for (const [yes, told] of [["0", false], ["1", true]]) {
    core.ui("answer", CHAT, "p1", yes);
    core.ui("opt", "resume", yes);
    core.ui("opt", "subs", yes);
    await core.model("the answer was read", (m) => m.opts.resume === told && m.opts.subs === told);
    assert.deepEqual(JSON.parse(readFileSync(reply, "utf8")), { v: 1, gate: "p1", yes: told });
  }

  put({ turn: "working", ask: undefined });
  await core.model("no request", (m) => m.chats[CHAT].st === "work" && !m.chats[CHAT].gate);
  assert.equal(await core.stop(), 0);
  assert.equal(core.errors(), "");
});

test("a pinned chat that omp continues in a copy keeps its row, and what the user does there reaches that omp", async (t) => {
  const paths = omp(t);
  const agentDir = join(paths.home, "profiles", "work", "agent");
  const old = writeChat(agentDir, { id: CHAT, cwd: PROJECT, title: "Save game design" });
  const copy = writeChat(agentDir, { id: COPY, cwd: PROJECT, title: "Save game design", old: CHAT });
  mkdirSync(paths.data);
  writeFileSync(join(paths.data, "state.json"), JSON.stringify({ pins: [CHAT] }));
  const put = (id, file, change) =>
    writeFileSync(join(paths.home, "yan", "live", `${id}.json`), JSON.stringify({ v: 1, id, file, pid: process.pid, at: Date.now(), turn: "waiting", subs: 0, bg: [], ...change }));
  const told = (name) => JSON.parse(readFileSync(join(paths.home, "yan", name), "utf8"));
  put(COPY, copy, { ask: "ls", gate: { id: "p1", s: "Allow tool: bash\nls" } });
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  core.send(live(copy));
  const ready = await core.model("the request of the copy", (m) => m.status === "ready" && m.chats[CHAT]?.gate);
  assert.deepEqual([ready.pins, ready.chats[CHAT].tab, COPY in ready.chats], [[CHAT], 7, false]);

  core.ui("open", CHAT);
  assert.deepEqual(await core.todo("focusTab"), { t: "do", op: "focusTab", tab: 7, pane: 9 });

  core.ui("answer", CHAT, "p1", "1");
  core.ui("resumes", CHAT, "1");
  await core.model("the choice", (m) => m.chats[CHAT].resume === true);
  assert.deepEqual(told(join("cmd", `${COPY}.answer.json`)), { v: 1, gate: "p1", yes: true });
  assert.deepEqual(told("resume.json").own, { [CHAT]: true, [COPY]: true });
  core.ui("resumes", CHAT, "");
  await core.model("no choice", (m) => m.chats[CHAT].resume === undefined);
  assert.deepEqual(told("resume.json").own, {});

  core.ui("rename", CHAT, "New name");
  await core.todo("renameTab");
  assert.deepEqual(told(join("cmd", `${COPY}.json`)), { v: 1, rename: "New name" });
  assert.deepEqual(readdirSync(join(paths.home, "yan", "cmd")).sort(), [`${COPY}.answer.json`, `${COPY}.json`]);

  // The tab goes back to the first file, whose omp learns the name too.
  put(CHAT, old, { ask: "Asked in the first file" });
  core.send(live(old));
  await core.model("the first file's question", (m) => m.chats[CHAT].line?.s === "Asked in the first file");
  core.ui("rename", CHAT, "Newer name");
  await core.todo("renameTab");
  for (const id of [CHAT, COPY]) assert.deepEqual(told(join("cmd", `${id}.json`)), { v: 1, rename: "Newer name" });

  assert.equal(await core.stop(), 0);
  assert.equal(core.messages.some((message) => message.op === "open"), false);
  assert.equal(core.errors(), "");
});

test("the choice to go on after a limit reaches omp also when another profile has the same files", async (t) => {
  const paths = omp(t);
  for (const agentDir of [join(paths.home, "agent"), join(paths.home, "profiles", "work", "agent")]) {
    writeChat(agentDir, { id: CHAT, cwd: PROJECT, title: "Same files" });
    writeChat(agentDir, { id: COPY, cwd: PROJECT, title: "Same files", old: CHAT });
  }
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  const ready = await core.model("ready", (m) => m.status === "ready");
  assert.deepEqual(Object.keys(ready.chats).sort(), [CHAT, COPY]);
  core.ui("resumes", COPY, "1");
  await core.model("the choice", (m) => m.chats[COPY].resume === true);
  const own = () => JSON.parse(readFileSync(join(paths.home, "yan", "resume.json"), "utf8")).own;
  assert.deepEqual(own(), { [COPY]: true });
  // Both rows go on in a file with the copy's id, so omp looks there for the other row's choice too.
  core.ui("resumes", COPY, "");
  await core.model("no choice", (m) => m.chats[COPY].resume === undefined);
  core.ui("resumes", CHAT, "1");
  await core.model("the other choice", (m) => m.chats[CHAT].resume === true);
  assert.deepEqual(own(), { [CHAT]: true, [COPY]: true });
  assert.equal(await core.stop(), 0);
});

test("a cache from before copies were followed is read anew", async (t) => {
  const paths = omp(t);
  const agentDir = join(paths.home, "agent"), cacheFile = join(paths.data, "cache.json");
  writeChat(agentDir, { id: CHAT, cwd: PROJECT, title: "First" });
  writeChat(agentDir, { id: COPY, cwd: PROJECT, title: "First", old: CHAT });
  const chats = async () => {
    const core = startCore(t, paths);
    core.send({ t: "hello", data: paths.data, lang: "en" });
    const ready = await core.model("ready", (m) => m.status === "ready");
    assert.equal(await core.stop(), 0);
    return Object.keys(ready.chats);
  };
  assert.deepEqual(await chats(), [CHAT]);

  // Version 5 has the same records without the link to the first file.
  const cache = JSON.parse(readFileSync(cacheFile, "utf8"));
  assert.equal(cache.chats.length, 2);
  for (const chat of cache.chats) delete chat.continuationOf;
  writeFileSync(cacheFile, JSON.stringify({ ...cache, v: 5 }));
  assert.deepEqual(await chats(), [CHAT]);
});

test("a file that an agent names joins the list as soon as it is there, with one pass", async (t) => {
  const paths = omp(t);
  const agentDir = join(paths.home, "agent");
  writeChat(agentDir, { id: CHAT, cwd: PROJECT, title: "First" });
  const late = writeChat(agentDir, { id: LOST, cwd: PROJECT, title: "Written late" });
  const aside = join(paths.home, "aside"), log = join(paths.home, "passes");
  renameSync(late, aside);
  writeFileSync(log, "");
  // The timed pass over the chats never comes, the short timer comes often, and each pass leaves a mark.
  const core = startCore(t, paths, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { appendFileSync, promises: { readdir } } = fs;
    const every = setInterval;
    globalThis.setInterval = (work, ms) => every(work, { 2000: 50, 5000: 2 ** 30 }[ms] ?? ms);
    fs.promises.readdir = async (dir, ...rest) => {
      if (String(dir) === ${JSON.stringify(join(agentDir, "sessions"))}) appendFileSync(${JSON.stringify(log)}, ".");
      return readdir(dir, ...rest);
    };
    syncBuiltinESMExports();
  `);
  const passes = () => readFileSync(log, "utf8").length;
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready" && m.chats[CHAT]);
  assert.equal(passes(), 1);

  core.send(live(writeChat(agentDir, { id: COPY, cwd: PROJECT, title: "First", old: CHAT })));
  const joined = await core.model("the copy is the chat", (m) => m.chats[CHAT]?.tab === 7);
  assert.deepEqual([COPY in joined.chats, passes()], [false, 2]);

  core.send(live(late));
  await core.model("a chat without a file", (m) => m.chats[LOST]?.tab === 7);
  await pause(300);
  assert.equal(passes(), 2, "a file that is not written yet starts no pass");
  renameSync(aside, late);
  await core.model("the written chat", (m) => m.chats[LOST].title === "Written late");
  await pause(300);
  assert.equal(passes(), 3);
  assert.equal(await core.stop(), 0);
  assert.equal(core.errors(), "");
});

// Two windows delete the same leftover at once, and Windows refuses one of them.
test("a leftover live file that cannot be deleted yet does not stop the list", { skip: process.platform !== "win32" }, async (t) => {
  const paths = omp(t);
  const file = writeChat(join(paths.home, "profiles", "work", "agent"), { id: CHAT, cwd: PROJECT, title: "Save game design" });
  const left = join(paths.home, "yan", "live", `${CHAT}.json`);
  const { pid } = spawnSync(process.execPath, ["--version"]);
  writeFileSync(left, JSON.stringify({ v: 1, id: CHAT, file, pid, at: Date.now(), turn: "waiting", ask: "Old", subs: 0, bg: [] }));
  const holder = spawn("powershell", ["-NoProfile", "-Command", "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); 'held'; [void][Console]::In.ReadLine(); $f.Close()"], {
    env: { ...process.env, HELD: left },
    stdio: ["pipe", "pipe", "inherit"],
  });
  await once(holder.stdout, "data");
  const core = startCore(t, paths);
  try {
    core.send({ t: "hello", data: paths.data, lang: "en" });
    core.send(live(file));
    await core.model("the list", (m) => m.status === "ready" && m.chats[CHAT]?.st === "idle");
    assert.equal(existsSync(left), true);
  } finally {
    holder.stdin.end("\n");
    await once(holder, "exit");
  }
  const deadline = Date.now() + WAIT;
  while (existsSync(left) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(existsSync(left), false);
  assert.equal(await core.stop(), 0);
  assert.equal(core.errors(), "");
});

test("a nearly full account warns once, also after a restart", async (t) => {
  const paths = omp(t);
  const db = new DatabaseSync(join(paths.home, "agent", "agent.db"));
  db.exec("CREATE TABLE usage_history (id INTEGER PRIMARY KEY, recorded_at, provider, account_key, limit_id, window_label, used_fraction, resets_at)");
  db.prepare("INSERT INTO usage_history (recorded_at, provider, account_key, limit_id, window_label, used_fraction, resets_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(Date.now() - 60_000, "anthropic", "test-key", "anthropic:5h", "5h", 0.95, Date.now() + 60 * 60_000);
  db.close();

  writeFileSync(join(paths.home, "yan", "providers.json"), JSON.stringify({ anthropic: "Anthropic (Claude Pro/Max)" }));

  const first = startCore(t, paths);
  first.send({ t: "hello", data: paths.data, lang: "tr" });
  const toast = await first.todo("toast");
  assert.deepEqual([toast.level, toast.key, toast.args.name, toast.args.pct], ["warn", "limit.5h", "Anthropic", 95]);
  const model = await first.model("ready", (m) => m.status === "ready");
  assert.deepEqual(model.accounts.map((a) => [a.id === model.acct, a.pct, a.level, "windowStart" in a]), [[true, 95, 2, false]]);
  assert.equal(await first.stop(), 0);

  const second = startCore(t, paths);
  second.send({ t: "hello", data: paths.data, lang: "tr" });
  await second.model("ready", (m) => m.status === "ready");
  assert.equal(second.messages.some((message) => message.op === "toast"), false);
  assert.equal(await second.stop(), 0);
});

test("the omp part learns the setting and the choices of chats and projects", async (t) => {
  const paths = omp(t);
  writeChat(join(paths.home, "agent"), { id: CHAT, cwd: PROJECT, title: "First" });
  const told = () => JSON.parse(readFileSync(join(paths.home, "yan", "resume.json"), "utf8"));
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready");
  assert.deepEqual(told(), { v: 1, on: false, own: {} });
  core.ui("resumes", PID, "0");
  await core.model("the project's choice", (m) => m.projects[0].resume === false);
  core.ui("resumes", CHAT, "1");
  await core.model("the chat's choice", (m) => m.chats[CHAT].resume === true);
  core.ui("opt", "resume", "1");
  await core.model("the setting", (m) => m.opts.resume === true);
  assert.deepEqual(told(), { v: 1, on: true, own: { [PID]: false, [CHAT]: true } });
  core.ui("resumes", PID, "");
  await core.model("no choice for the project", (m) => m.projects[0].resume === undefined);
  assert.deepEqual(told().own, { [CHAT]: true });
  assert.equal(await core.stop(), 0);
});

test("a choice that could not be written reaches the omp part once it can be", async (t) => {
  const paths = omp(t);
  const file = join(paths.home, "yan", "resume.json");
  // A folder of this name refuses the file on every system.
  mkdirSync(join(file, "held"), { recursive: true });
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready");
  core.ui("opt", "resume", "1");
  await core.model("the setting", (m) => m.opts.resume === true);
  rmSync(file, { recursive: true });
  for (const deadline = Date.now() + WAIT; !existsSync(file) && Date.now() < deadline; ) await pause(20);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).on, true);
  assert.equal(await core.stop(), 0);
  assert.equal(core.errors().match(/could not save which chats go on/g).length, 1);
});

test("settings that cannot be read yet do not tell the omp part to stop waiting", async (t) => {
  const paths = omp(t);
  const file = join(paths.home, "yan", "resume.json"), saved = join(paths.data, "state.json");
  mkdirSync(join(saved, "held"), { recursive: true });
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready");
  await pause(300);
  assert.equal(existsSync(file), false);
  rmSync(saved, { recursive: true });
  writeFileSync(saved, JSON.stringify({ opts: { resume: true } }));
  await core.model("the saved setting", (m) => m.opts.resume === true);
  for (const deadline = Date.now() + WAIT; !existsSync(file) && Date.now() < deadline; ) await pause(20);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).on, true);
  assert.equal(await core.stop(), 0);
});

test("a choice is saved for the other windows before the omp part learns it", async (t) => {
  const paths = omp(t);
  const file = join(paths.home, "yan", "resume.json");
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready");
  core.ui("opt", "resume", "1");
  for (const deadline = Date.now() + WAIT; !JSON.parse(readFileSync(file, "utf8")).on && Date.now() < deadline; ) await pause(1);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).on, true);
  assert.equal(JSON.parse(readFileSync(join(paths.data, "state.json"), "utf8")).opts.resume, true);
  assert.equal(await core.stop(), 0);
});

test("a window does not write back a setting that another window has just changed", async (t) => {
  const paths = omp(t);
  writeChat(join(paths.home, "agent"), { id: CHAT, cwd: PROJECT, title: "First" });
  const file = join(paths.home, "yan", "resume.json"), saved = join(paths.data, "state.json");
  mkdirSync(paths.data);
  writeFileSync(saved, JSON.stringify({ opts: { resume: true } }));
  const core = startCore(t, paths);
  core.send({ t: "hello", data: paths.data, lang: "en" });
  await core.model("ready", (m) => m.status === "ready" && m.opts.resume === true && m.chats[CHAT]);
  writeFileSync(saved, JSON.stringify({ opts: { resume: false } }));
  core.ui("resumes", CHAT, "1");
  const seen = new Set();
  for (const deadline = Date.now() + 400; Date.now() < deadline; await pause(2)) {
    const { on, own } = JSON.parse(readFileSync(file, "utf8"));
    if (CHAT in own) seen.add(on);
  }
  assert.deepEqual([...seen], [false]);
  assert.equal(await core.stop(), 0);
});
