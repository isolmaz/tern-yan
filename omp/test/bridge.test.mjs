import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { registerHooks } from "node:module";
import bridge from "../yan-bridge.ts";

/** omp's `retry.waitForUsageReset`: the user's own value and what an extension puts over it. */
const setting = {
  own: false,
  over: undefined,
  get: () => setting.over ?? setting.own,
  override: (_scope, value) => (setting.over = value),
  clearOverride: () => (setting.over = undefined),
};
const CEILING = 300_000;
globalThis.yanTest = { "retry.waitForUsageReset": setting, "retry.maxDelayMs": { get: () => CEILING } };
/** What the bridge imports from omp. */
const OMP = {
  "@oh-my-pi/pi-coding-agent/config/registry": "export const lookup = (id) => globalThis.yanTest[id];",
  "@oh-my-pi/pi-ai/error": `
    export const Flag = { Transient: 1, UsageLimit: 8 };
    export const is = (id, flag) => (id & flag) !== 0;
    export const isUsageLimit = (message) => message.includes("usage limit");`,
};
registerHooks({
  resolve: (name, context, next) =>
    Object.hasOwn(OMP, name) ? { url: `data:text/javascript,${encodeURIComponent(OMP[name])}`, shortCircuit: true } : next(name, context),
});

/** Starts the bridge on a recorded omp API; `omp` holds what that API answers. */
function start(t, { mode = "tui", kind = "main", old = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "yan-bridge-"));
  process.env.YAN_BRIDGE_DIR = dir;

  const handlers = new Map();
  const channels = new Map();
  let tick = () => {};
  const omp = {
    id: "s1", title: undefined, jobs: [], approvals: [], renames: [], sent: [], answers: [], aborts: 0, idle: true,
    cwd: "C:\\projects\\orbit",
  };
  setting.own = false;
  setting.over = undefined;

  bridge({
    on: (event, handler) => handlers.set(event, handler),
    events: {
      on(channel, handler) {
        channels.set(channel, handler);
        return () => channels.delete(channel);
      },
    },
    pi: { settings: {} },
    sendUserMessage: (text) => omp.sent.push(text),
    getSessionName: () => omp.title,
    async setSessionName(name) {
      omp.renames.push(name);
      omp.title = name;
    },
  });

  const ctx = {
    mode,
    // As in omp: what the folder was when this context was made.
    cwd: omp.cwd,
    agent: { kind },
    isIdle: () => omp.idle,
    abort: () => (omp.aborts += 1),
    sessionManager: {
      getSessionId: () => omp.id,
      getCwd: () => omp.cwd,
      getSessionFile: () => join("sessions", `${omp.id}.jsonl`),
    },
    getAsyncJobSnapshot: () => ({ running: omp.jobs, recent: [] }),
    getContextUsage: () => omp.usage,
    getPendingToolApprovals: () => omp.approvals,
    resolveToolApproval: (...answer) => omp.answers.push(answer),
    resolvePlanReview: old ? undefined : (...answer) => omp.answers.push(answer),
    setInterval(callback) {
      tick = callback;
      return 1;
    },
    clearTimer() {
      tick = () => {};
    },
  };

  const emit = (type, event = {}) => handlers.get(type)({ type, ...event }, ctx);
  const live = (id = "s1") => {
    try {
      return JSON.parse(readFileSync(join(dir, "live", `${id}.json`), "utf8"));
    } catch {
      return undefined;
    }
  };
  /** Lets the bridge's timer run until `check` holds. */
  const until = async (check) => {
    for (let turn = 0; turn < 500; turn += 1) {
      if (check()) return;
      tick();
      await delay(10);
    }
    assert.fail(`never held: ${check}\nlive: ${JSON.stringify(live(omp.id))}`);
  };
  /** Lets the timer run often enough for the bridge to act on everything it finds. */
  const polls = async () => {
    for (let turn = 0; turn < 8; turn += 1) {
      tick();
      await delay(10);
    }
  };

  t.after(async () => {
    await emit("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  });
  emit("session_start");
  return { dir, omp, emit, live, until, polls, tick: () => tick(), publish: (name, data) => channels.get(name)?.(data) };
}

const user = { role: "user", content: "Go" };
const reply = (text, stopReason = "stop", errorMessage = undefined) => ({
  role: "assistant",
  stopReason,
  errorMessage,
  content: [
    { type: "thinking", thinking: "Not for the sidebar" },
    { type: "text", text },
  ],
});

test("a turn goes from working through a question to done", async (t) => {
  const { emit, live, until } = start(t);
  await until(() => live()?.turn === "idle");
  assert.equal(live().cwd, "C:\\projects\\orbit");
  assert.equal(live().v, 1);
  assert.equal(live().id, "s1");
  assert.equal(live().file, join("sessions", "s1.jsonl"));
  assert.equal(live().pid, process.pid);

  emit("agent_start");
  await until(() => live()?.turn === "working");

  const html =
    "<form><p>Some context</p><fieldset><legend>Save in the <b>browser</b>\n &amp; on the server?</legend><input name=a></fieldset></form>";
  emit("tool_execution_start", { toolCallId: "c1", toolName: "read", args: {} });
  emit("tool_execution_start", { toolCallId: "c2", toolName: "ask", args: { html } });
  await delay(50);
  assert.equal(live().turn, "working", "the form opens after the earlier call of the batch");
  emit("tool_execution_end", { toolCallId: "c1", toolName: "read" });
  await until(() => live()?.turn === "waiting");
  assert.equal(live().ask, "Save in the browser & on the server?");

  emit("tool_execution_end", { toolCallId: "c2", toolName: "ask" });
  await until(() => live()?.turn === "working");
  assert.equal(live().ask, undefined);

  emit("agent_end", { messages: [user, reply("\n\nSaves are on the server.\nDetails follow.")] });
  await until(() => live()?.turn === "idle");
  assert.equal(live().done, "Saves are on the server.");
  assert.equal(live().err, undefined);
});

test("the first paragraph is the question of a form without a legend", async (t) => {
  const { emit, live, until } = start(t);
  emit("agent_start");
  emit("tool_execution_start", {
    toolCallId: "c1",
    toolName: "ask",
    args: { html: `<form><!-- <p>no</p> --><p>Which name?<input name="n"><p>${"x".repeat(300)}</p></form>` },
  });
  await until(() => live()?.ask === "Which name?");

  emit("tool_execution_end", { toolCallId: "c1", toolName: "ask" });
  emit("tool_execution_start", {
    toolCallId: "c2",
    toolName: "ask",
    args: { html: `<form><p>${"x".repeat(300)}</p></form>` },
  });
  await until(() => live()?.ask?.startsWith("xxx"));
  assert.equal(live().ask.length, 200);
});

test("a failed turn reports its error without account data, and only once omp gives up", async (t) => {
  const { emit, live, until } = start(t);
  const failed = [user, reply("", "error", "429 limit reached\nfor someone@example.com in org-12345678abc")];
  emit("agent_start");
  await until(() => live()?.turn === "working");
  emit("agent_end", { messages: failed, willContinue: true });
  await delay(50);
  assert.equal(live().turn, "working");
  assert.equal(live().err, undefined);

  emit("agent_start");
  emit("agent_end", { messages: failed });
  await until(() => live()?.turn === "idle");
  assert.equal(live().err, "429 limit reached for … in …");
  assert.equal(live().done, undefined);

  emit("agent_start");
  await until(() => live()?.turn === "working");
  assert.equal(live().err, undefined);
});

test("a turn the user stops is not an error", async (t) => {
  const { emit, live, until } = start(t);
  emit("agent_start");
  emit("tool_execution_start", { toolCallId: "c1", toolName: "ask", args: { html: "<form><p>Which one?</p></form>" } });
  await until(() => live()?.turn === "waiting");
  emit("agent_end", { messages: [user, reply("Half an ans", "aborted", "Request was aborted")] });
  await until(() => live()?.turn === "idle");
  assert.equal(live().ask, undefined);
  assert.equal(live().err, undefined);
  assert.equal(live().done, undefined);
});

test("background commands are listed until they end", async (t) => {
  const { omp, emit, live, until } = start(t);
  const command = `pnpm dev ${"--flag ".repeat(20)}`;
  emit("agent_start");
  omp.jobs = [
    { id: "j1", type: "bash", label: "pnpm dev", command },
    { id: "j2", type: "bash", label: "pnpm test" },
    { id: "j3", type: "eval", label: "cell" },
  ];
  emit("agent_end", { messages: [user, reply("Started both.")], willContinue: true, awaitingAsyncWork: true });
  await until(() => live()?.bg.length === 2);
  assert.equal(live().turn, "idle");
  assert.equal(live().done, "Started both.");
  assert.equal(live().bg[0].label.length, 60);
  assert.deepEqual(live().bg[1], { id: "j2", label: "pnpm test" });

  omp.jobs = [omp.jobs[1]];
  await until(() => live()?.bg.length === 1);
  assert.equal(live().bg[0].id, "j2");
});

test("subagents count whether they run as jobs or inside a tool call", async (t) => {
  const { omp, emit, live, until, publish } = start(t);
  emit("agent_start");
  omp.jobs = [{ id: "a1", type: "task", label: "Review", agentId: "Reviewer" }];
  emit("tool_execution_start", { toolCallId: "c1", toolName: "task", args: {} });
  publish("task:subagent:lifecycle", { id: "A1", status: "started", parentToolCallId: "c1", detached: true });
  publish("task:subagent:lifecycle", { id: "A2", status: "started", parentToolCallId: "c1" });
  publish("task:subagent:lifecycle", { id: "A3", status: "started", parentToolCallId: "call-of-a-subagent" });
  await until(() => live()?.subs === 2);
  assert.deepEqual(live().who, ["Reviewer", "A2"]);

  publish("task:subagent:lifecycle", { id: "A2", status: "completed", parentToolCallId: "c1" });
  emit("tool_execution_end", { toolCallId: "c1", toolName: "task" });
  emit("agent_end", { messages: [user, reply("Waiting.")], willContinue: true, awaitingAsyncWork: true });
  await until(() => live()?.done === "Waiting.");
  assert.equal(live().subs, 1);
  assert.equal(live().turn, "working");

  omp.jobs = [];
  await until(() => live()?.subs === 0);
  assert.equal(live().turn, "idle");
});

test("the memory in use is reported in steps of 1%", async (t) => {
  const { omp, live, until, tick } = start(t);
  await until(() => live());
  assert.equal(live().mem, undefined);

  omp.usage = { tokens: 41_100, contextWindow: 200_000, percent: 20.55 };
  await until(() => live()?.mem);
  assert.deepEqual(live().mem, { used: 42_000, max: 200_000 });

  const { at } = live();
  omp.usage = { tokens: 42_900, contextWindow: 200_000, percent: 21.45 };
  tick();
  await delay(50);
  assert.equal(live().at, at, "the same step writes no file");

  omp.usage = { tokens: 43_100, contextWindow: 200_000, percent: 21.55 };
  await until(() => live()?.mem.used === 44_000);
});

test("tool approvals and plan reviews wait for the user", async (t) => {
  const { omp, emit, live, until } = start(t);
  emit("agent_start");
  omp.approvals = [{ approvalId: "p1", prompt: { full: "", compact: "Allow tool: bash\nrm -rf build" } }];
  await until(() => live()?.turn === "waiting");
  assert.equal(live().ask, "Allow tool: bash · rm -rf build");
  assert.equal(live().plan, undefined);
  omp.approvals = [];
  await until(() => live()?.turn === "working");

  emit("plan_review_requested", { reviewId: "r1", title: "Move saves" });
  await until(() => live()?.ask === "Move saves");
  assert.equal(live().plan, true);
  emit("plan_review_resolved", { reviewId: "r1", choice: "execute" });
  await until(() => live()?.turn === "working");
});

test("only an approval that the sidebar can show whole may be answered there", async (t) => {
  const { omp, emit, live, until } = start(t);
  emit("agent_start");
  const ask = (approvalId, text, { answerable = true, toolName = "bash", args = {}, call = toolName } = {}) => {
    if (call) emit("tool_execution_start", { toolCallId: approvalId, toolName: call, args });
    omp.approvals = [{ approvalId, toolCallId: approvalId, toolName, answerable, prompt: { full: text, compact: text } }];
  };
  const refused = [
    ["long", `Allow tool: bash\n${"x".repeat(230)}`],
    ["many lines", ["Allow tool: bash", ..."abcdef"].join("\n")],
    ["a key", 'Allow tool: bash\ncurl -H "Authorization: Bearer abcd1234.efgh" https://x.dev'],
    ["reversed text", "Allow tool: bash\nrm -rf \u202Ebuild"],
    ["zero width", "Allow tool: bash\nrm -rf bu\u200Bild"],
    ["an escape", "Allow tool: bash\necho \u001B[8m; rm -rf build"],
    ["a hidden selector", "Allow tool: bash\nnode -e \"run('\uFE01')\""],
    ["a blank that is no space", "Allow tool: bash\nrm -rf build\u00A0dist"],
    ["such a blank at the end", "Allow tool: bash\nrm -rf build\u00A0"],
    ["an empty Braille cell", "Allow tool: bash\nrm -rf build\u2800dist"],
    ["Hebrew", "Allow tool: bash\nmv \u05D0 \u05D1"],
    ["Arabic", "Allow tool: bash\ncat \u0645 > \u0628"],
    ["only omp's dialog answers", "Allow tool: bash\nls", { answerable: false }],
    // omp's own texts, which do not say what is changed or run.
    ["an edit without its change", "Allow tool: edit\nFile: deploy.sh", { toolName: "edit" }],
    ["a debugger call without its code", "Allow tool: debug\nAction: evaluate", { toolName: "debug" }],
    ["a tool of an MCP server", "Allow tool: mcp__db__query", { toolName: "mcp__db__query" }],
    ["a service that replaces a running one", "Allow tool: bash\nCommand: ls", { args: { command: "ls", name: "db" } }],
    ["a kernel wiped first", "Allow tool: eval\nCode: 1", { toolName: "eval", args: { code: "1", reset: true } }],
    ["a database row", "Allow tool: write\nPath: app.db:users:42", { toolName: "write", args: { path: "app.db:users:42", content: "" } }],
    ["a call that omp did not announce", "Allow tool: bash\nCommand: ls", { call: "" }],
    ["a command from inside a cell", "Allow tool: bash\nCommand: ls", { call: "eval" }],
  ];
  for (const [i, [name, text, more]] of refused.entries()) {
    ask("ok", "Allow tool: bash\nrm -rf build\n\tls");
    await until(() => live()?.gate?.s === "Allow tool: bash\nrm -rf build\n\tls");
    ask(`no${i}`, text, more);
    await until(() => live().ask !== "Allow tool: bash · rm -rf build · ls");
    assert.equal(live().gate, undefined, name);
    assert.equal(live().turn, "waiting", name);
  }
  const whole = [
    ["bash", "Allow tool: bash\nCommand: ls", { command: "ls", i: "Listing", timeout: 5, pty: false, name: "" }],
    ["eval", "Allow tool: eval\nLanguage: py\nCode:\nprint('çğş 你好 🔥')", { language: "py", code: "print()", reset: false }],
    ["write", "Allow tool: write\nPath: C:\\x\\a.txt\nContent:\nhi", { path: "C:\\x\\a.txt", content: "hi" }],
  ];
  for (const [toolName, text, args] of whole) {
    ask(toolName, text, { toolName, args });
    await until(() => live()?.gate?.s === text);
  }
});

test("an omp that takes no answer to a plan gets no button for it", async (t) => {
  const { emit, live, until } = start(t, { old: true });
  emit("agent_start");
  emit("plan_review_requested", { reviewId: "r1", title: "Move saves" });
  await until(() => live()?.ask === "Move saves");
  assert.deepEqual([live().plan, live().gate], [true, undefined]);
});

test("an answer from the sidebar reaches the request it was given for, once", async (t) => {
  const { dir, omp, emit, live, until, polls } = start(t);
  const file = join(dir, "cmd", "s1.answer.json");
  const reply = async (gate, yes) => {
    mkdirSync(join(dir, "cmd"), { recursive: true });
    writeFileSync(file, JSON.stringify({ v: 1, gate, yes }));
    await until(() => !existsSync(file));
    await polls();
  };
  const ask = async (approvalId) => {
    emit("tool_execution_start", { toolCallId: approvalId, toolName: "bash", args: { command: "ls" } });
    omp.approvals = [
      { approvalId, toolCallId: approvalId, toolName: "bash", answerable: true, prompt: { full: "Allow tool: bash\nls", compact: "" } },
    ];
    await until(() => live()?.gate?.id === approvalId);
  };
  emit("agent_start");
  await ask("p1");
  await reply("p0", true);
  assert.deepEqual(omp.answers, [], "a request that is gone");
  await reply("p1", true);
  assert.deepEqual(omp.answers, [["p1", "once"]]);
  await ask("p2");
  await reply("p2", false);
  assert.deepEqual(omp.answers.splice(0), [["p1", "once"], ["p2", "deny"]]);

  omp.approvals[0].answerable = false;
  await reply("p2", true);
  assert.deepEqual(omp.answers, [], "omp does not let the sidebar answer it");

  omp.approvals = [];
  emit("plan_review_requested", { reviewId: "r1", title: "Move saves" });
  await until(() => live()?.gate?.id === "r1");
  assert.equal(live().gate.s, undefined);
  await reply("r1", false);
  assert.deepEqual(omp.answers, [], "a plan is only approved from the sidebar");
  await reply("r1", true);
  assert.deepEqual(omp.answers, [["r1", "execute"]]);
});

test("switching the session retires the old file and starts a clean one", async (t) => {
  const { dir, omp, emit, live, until } = start(t);
  emit("agent_start");
  await until(() => live()?.turn === "working");

  omp.id = "s2";
  emit("session_switch", { reason: "new" });
  await until(() => live("s2") && !live("s1"));
  assert.equal(live("s2").turn, "idle");
  assert.equal(live("s2").file, join("sessions", "s2.jsonl"));

  omp.id = "s3";
  emit("session_branch", { reason: "branch" });
  await until(() => live("s3") && !live("s2"));
  assert.deepEqual(readdirSync(join(dir, "live")), ["s3.json"]);
});

test("a rename command is applied once and deleted", async (t) => {
  const { dir, omp, live, until, tick } = start(t);
  const command = join(dir, "cmd", "s1.json");
  mkdirSync(join(dir, "cmd"));
  writeFileSync(join(dir, "cmd", "other.json"), JSON.stringify({ v: 1, rename: "Not this chat" }));
  writeFileSync(command, '{"v":1,"rena');
  tick();
  await delay(50);
  assert.deepEqual(omp.renames, []);

  writeFileSync(command, JSON.stringify({ v: 1, rename: "New name" }));
  tick();
  tick();
  await until(() => !existsSync(command) && live()?.title === "New name");
  tick();
  await delay(50);
  assert.deepEqual(omp.renames, ["New name"]);
  assert.ok(existsSync(join(dir, "cmd", "other.json")));
});

test("a rename queued while the chat was closed is applied when it opens", async (t) => {
  const { dir, omp, emit, until } = start(t);
  mkdirSync(join(dir, "cmd"));
  writeFileSync(join(dir, "cmd", "s2.json"), JSON.stringify({ v: 1, rename: "Queued name" }));
  omp.id = "s2";
  emit("session_switch", { reason: "resume" });
  await until(() => !existsSync(join(dir, "cmd", "s2.json")));
  assert.deepEqual(omp.renames, ["Queued name"]);
});

test("an unchanged state is written again only every 30 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { live, until, tick } = start(t);
  await until(() => live()?.at === 1_000_000);
  t.mock.timers.setTime(1_029_999);
  tick();
  await delay(100);
  assert.equal(live().at, 1_000_000);
  t.mock.timers.setTime(1_030_000);
  await until(() => live()?.at === 1_030_000);
});

test("a chat id with a path in it names no file", async (t) => {
  const { dir, omp, live, until, tick } = start(t);
  await until(() => live());
  const other = join(dir, "other.json");
  writeFileSync(other, JSON.stringify({ rename: "Taken" }));
  omp.id = "../other";
  tick();
  await until(() => !live());
  omp.id = "s2";
  await until(() => live("s2"));
  assert.deepEqual(JSON.parse(readFileSync(other, "utf8")), { rename: "Taken" });
  assert.deepEqual(omp.renames, []);
});

test("shutdown deletes the live file for good", async (t) => {
  const { dir, emit, live, until, tick } = start(t);
  emit("agent_start");
  await until(() => live()?.turn === "working");
  await emit("session_shutdown");
  assert.deepEqual(readdirSync(join(dir, "live")), []);
  tick();
  emit("agent_end", { messages: [user, reply("Late")] });
  await delay(50);
  assert.deepEqual(readdirSync(join(dir, "live")), []);
});

for (const session of [{ kind: "sub" }, { mode: "print" }]) {
  test(`nothing is reported for ${JSON.stringify(session)}`, async (t) => {
    const { dir, emit, tick } = start(t, session);
    emit("agent_start");
    emit("agent_end", { messages: [user, reply("Done")] });
    tick();
    await delay(50);
    assert.deepEqual(readdirSync(dir), []);
  });
}

test("keys and passwords never reach the live file", async (t) => {
  const { omp, emit, live, until } = start(t);
  omp.jobs = [
    { id: "j1", type: "bash", command: "API_KEY=abcd1234 pnpm dev" },
    { id: "j2", type: "bash", command: "deploy --token abcd1234 --region eu" },
    { id: "j3", type: "bash", command: "psql postgres://app:abcd1234@db/main" },
    { id: "j4", type: "bash", command: 'set DB_PASSWORD = "abcd 1234" && run' },
    { id: "j5", type: "bash", command: "pnpm test --filter=token-list" },
  ];
  omp.approvals = [{ approvalId: "p1", prompt: { full: "", compact: 'curl -H "Authorization: Bearer abcd1234.efgh" https://x.dev' } }];
  await until(() => live()?.bg.length === 5);
  assert.deepEqual(live().bg.map((job) => job.label), [
    "API_KEY=… pnpm dev", "deploy --token … --region eu", "psql postgres://app:…@db/main", "set DB_PASSWORD = … && run", "pnpm test --filter=token-list",
  ]);
  assert.equal(live().ask, 'curl -H "Authorization: Bearer …" https://x.dev');
  omp.approvals = [];
  emit("agent_end", { messages: [user, reply("Your key is sk-proj-abcd1234efgh.")] });
  await until(() => live()?.done);
  assert.equal(live().done, "Your key is ….");
});

for (const [command, label] of [
  ['curl -H "X-Api-Key: hunter" x.dev', 'curl -H "X-Api-Key: …" x.dev'],
  ['curl -H "Authorization: token hunter" x.dev', 'curl -H "Authorization: token …" x.dev'],
  ['curl -H "Authorization: hunter" x.dev', 'curl -H "Authorization: …" x.dev'],
  ["curl -H 'Cookie: sid=hunter; b=two' x.dev", "curl -H 'Cookie: …' x.dev"],
  ["curl -u ada:hunter x.dev", "curl -u ada:… x.dev"],
  ["curl --user 'ada:hunter' x.dev", "curl --user 'ada:…' x.dev"],
  ["mysql -uroot -phunter shop", "mysql -uroot -p… shop"],
  ["sshpass -p hunter ssh ada@box", "sshpass -p … ssh ada@box"],
  ["docker login -u ada -p hunter x.dev", "docker login -u ada -p … x.dev"],
  ["redis-cli -a hunter ping", "redis-cli -a … ping"],
  ["MYSQL_PWD=hunter mysql shop", "MYSQL_PWD=… mysql shop"],
  ["DB_PASS=hunter pnpm dev", "DB_PASS=… pnpm dev"],
  ["Connect-Box -Password hunter -Name a", "Connect-Box -Password … -Name a"],
  ['{"password":"hunter","api_key": "two"}', '{"password":…,"api_key": …}'],
  ['curl -d "{\\"token\\":\\"hunter\\"}" x.dev', 'curl -d "{\\"token\\":\\…}" x.dev'],
  ["password: hunter", "password: …"],
  ['export API_KEY="hunter two', "export API_KEY=…"],
  ["docker run -p 8080:80 web", "docker run -p 8080:80 web"],
  ["PWD=/srv/app make", "PWD=/srv/app make"],
  ["Which key: Enter or Space?", "Which key: Enter or Space?"],
  ["mkdir -p src/pass && ls -a", "mkdir -p src/pass && ls -a"],
]) {
  test(`the live file shows ${label}`, async (t) => {
    const { omp, live, until } = start(t);
    omp.jobs = [{ id: "j1", type: "bash", command }];
    await until(() => live()?.bg.length === 1);
    assert.equal(live().bg[0].label, label);
  });
}

test("the chat title is shown as omp stores it", async (t) => {
  const { omp, live, until } = start(t);
  omp.title = "Forgot password: email\nflow";
  await until(() => live()?.title);
  assert.equal(live().title, "Forgot password: email flow");
});

test("a very long command or error does not hold omp up", async (t) => {
  const { omp, emit, live, until } = start(t);
  const began = performance.now();
  omp.jobs = [{ id: "j1", type: "bash", command: `docker login -p abcd1234 && run ${"-p x ".repeat(12_000)}` }];
  await until(() => live()?.bg.length === 1);
  emit("agent_start");
  emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: `Failed ${"x".repeat(60_000)}`, content: [] }] });
  assert.ok(performance.now() - began < 1000, `took ${Math.round(performance.now() - began)} ms`);
  assert.match(live().bg[0].label, /^docker login -p … && run -p x/);
});

test("a secret cut off by the length limit does not show", async (t) => {
  const { omp, live, until } = start(t);
  const hidden = `API_KEY=${"a1".repeat(970)}`;
  omp.jobs = [
    { id: "j1", type: "bash", command: `${hidden} run --region eu-west-1 sk-proj-${"b2".repeat(60)}` },
    { id: "j2", type: "bash", command: `JWT=eyJhbGciOiJSUzI1NiJ9.eyJ${"c3".repeat(1500)}.sig run` },
    { id: "j3", type: "bash", command: `echo ${"d".repeat(1995)}` },
  ];
  await until(() => live()?.bg.length === 3);
  assert.doesNotMatch(live().bg[0].label, /sk-|b2/);
  assert.doesNotMatch(live().bg[1].label, /eyJ|c3/);
  assert.match(live().bg[2].label, /^echo d+…$/);
});

test("a password after Basic is hidden, the word itself in a sentence is not", async (t) => {
  const { omp, live, until } = start(t);
  omp.jobs = [
    { id: "j1", type: "bash", command: "curl -H 'Authorization: Basic dXNlcjpwYXNz' x.dev" },
    { id: "j2", type: "bash", command: "send Bearer abcdefgh1234" },
    { id: "j3", type: "bash", command: "Use Basic authentication or OAuth?" },
    { id: "j4", type: "bash", command: "Basic calculator app" },
  ];
  await until(() => live()?.bg.length === 4);
  assert.deepEqual(live().bg.map((job) => job.label), [
    "curl -H 'Authorization: Basic …' x.dev", "send Bearer …", "Use Basic authentication or OAuth?", "Basic calculator app",
  ]);
});

const choose = (dir, on, own = {}) => writeFileSync(join(dir, "resume.json"), JSON.stringify({ v: 1, on, own }));
const atLimit = { ...reply("", "error", "429 usage limit"), errorId: 8 };
const wait = (delayMs) => ({ delayMs, errorId: 8, errorMessage: "429 usage limit" });
const FOLDER = "c:\\projects\\orbit";

test("a chat waits for its limit when its own choice, its project's or the setting says so, in this order", async (t) => {
  const { dir, omp, until, polls, emit } = start(t);
  choose(dir, false);
  await polls();
  assert.equal(setting.get(), false);
  choose(dir, true);
  await until(() => setting.get() === true);
  choose(dir, true, { [FOLDER]: false });
  await until(() => setting.get() === false);
  choose(dir, true, { [FOLDER]: false, s1: true });
  await until(() => setting.get() === true);
  choose(dir, true, { [FOLDER]: true, s1: false });
  await until(() => setting.get() === false);
  // Another chat in the same omp has no choice of its own.
  omp.id = "s2";
  emit("session_switch");
  await until(() => setting.get() === true);
  assert.deepEqual(omp.sent, []);
});

test("omp's own setting counts again as it is by then, once the sidebar has no choice", async (t) => {
  const { dir, until, polls } = start(t);
  setting.own = true;
  choose(dir, false);
  await polls();
  assert.deepEqual([setting.get(), setting.over], [true, undefined]);
  choose(dir, false, { s1: false });
  await until(() => setting.get() === false);
  choose(dir, false);
  await until(() => setting.get() === true);
  choose(dir, true);
  await until(() => setting.over === true);
  setting.own = false;
  choose(dir, false);
  await until(() => setting.get() === false);
});

test("a chat that already stopped at its limit is asked once to go on", async (t) => {
  const { dir, omp, emit, until, polls, live } = start(t);
  await delay(30);
  emit("agent_start");
  emit("agent_end", { messages: [user, atLimit] });
  choose(dir, true);
  await until(() => omp.sent.length > 0);
  assert.deepEqual(omp.sent, ["Continue."]);

  // omp meets the limit again and now waits; if it stops all the same, nobody asks a second time.
  emit("agent_start");
  emit("auto_retry_start", wait(7_200_000));
  await until(() => live()?.until > Date.now() + 7_000_000);
  emit("auto_retry_end", { success: false });
  emit("agent_end", { messages: [user, atLimit] });
  await until(() => live()?.until === undefined);
  choose(dir, true, { s2: true });
  await polls();
  assert.equal(omp.sent.length, 1);
});

test("a chat that stopped for another reason is left alone", async (t) => {
  const { dir, omp, emit, until, polls } = start(t);
  await delay(30);
  emit("agent_start");
  emit("agent_end", { messages: [user, { ...reply("", "error", "500 overloaded"), errorId: 1 }] });
  choose(dir, true);
  await until(() => setting.get() === true);
  await polls();
  assert.deepEqual(omp.sent, []);
});

test("turning it off ends a wait, and turning it on again takes the chat up", async (t) => {
  const { dir, omp, emit, until, polls, live } = start(t);
  choose(dir, true);
  await until(() => setting.get() === true);
  emit("agent_start");
  emit("auto_retry_start", wait(7_200_000));
  await until(() => live()?.until !== undefined);
  assert.equal(omp.aborts, 0);
  choose(dir, false);
  await until(() => omp.aborts === 1);
  assert.equal(setting.get(), false);
  // omp takes the failed answer out of the chat while it waits, so the end does not name the limit.
  emit("auto_retry_end", { success: false });
  emit("agent_end", { messages: [user, reply("", "aborted")] });
  await polls();
  assert.deepEqual(omp.sent, []);
  choose(dir, true);
  await until(() => omp.sent.length > 0);
  await polls();
  assert.deepEqual([omp.sent, omp.aborts], [["Continue."], 1]);
});

test("a chat follows the choice of the folder it is in now, and a move alone never makes it go on", async (t) => {
  const { dir, omp, emit, live, until, polls } = start(t);
  const atlas = "c:\\projects\\atlas";
  choose(dir, true, { [atlas]: false });
  await until(() => setting.get() === true);
  omp.cwd = "C:\\projects\\atlas";
  await until(() => setting.get() === false);
  assert.equal(live().cwd, omp.cwd);

  emit("agent_start");
  emit("agent_end", { messages: [user, atLimit] });
  omp.cwd = "C:\\projects\\orbit";
  await until(() => setting.get() === true);
  await polls();
  assert.deepEqual(omp.sent, []);

  // Another chat of the stopped project, opened in the same omp.
  omp.id = "s2";
  omp.cwd = "C:\\projects\\atlas";
  emit("session_switch");
  choose(dir, false, { [atlas]: false });
  await polls();
  emit("agent_start");
  emit("agent_end", { messages: [user, atLimit] });
  choose(dir, true, { [atlas]: false });
  await polls();
  assert.deepEqual([omp.sent, setting.get()], [[], false]);
});

test("a chat that is still busy when it is turned on goes on once omp is idle", async (t) => {
  const { dir, omp, emit, until, polls } = start(t);
  choose(dir, false);
  await polls();
  emit("agent_start");
  emit("agent_end", { messages: [user, atLimit] });
  omp.idle = false;
  choose(dir, true);
  await until(() => setting.get() === true);
  await polls();
  assert.deepEqual(omp.sent, []);
  omp.idle = true;
  await until(() => omp.sent.length > 0);
  await polls();
  assert.deepEqual(omp.sent, ["Continue."]);

  // Turned off again, written to by the user, or left for another chat, before omp was idle.
  for (const change of [
    () => choose(dir, false),
    () => (emit("agent_start"), emit("agent_end", { messages: [user, reply("Fine.")] })),
    () => ((omp.id = "s2"), emit("session_switch")),
  ]) {
    choose(dir, false);
    await until(() => setting.get() === false);
    emit("agent_start");
    emit("agent_end", { messages: [user, atLimit] });
    omp.idle = false;
    choose(dir, true);
    await until(() => setting.get() === true);
    change();
    await polls();
    omp.idle = true;
    await polls();
    assert.equal(omp.sent.length, 1);
  }
});

test("a wait that omp begins after it was turned off is ended too", async (t) => {
  const { dir, omp, emit, until, polls } = start(t);
  choose(dir, true);
  await until(() => setting.get() === true);
  emit("agent_start");
  choose(dir, false);
  await until(() => setting.get() === false);
  emit("auto_retry_start", wait(7_200_000));
  assert.equal(omp.aborts, 0, "omp can only be stopped once its wait stands");
  await until(() => omp.aborts > 0);
  await polls();
  assert.equal(omp.aborts, 1);
});

test("a wait that the user ended is not taken up", async (t) => {
  const { dir, omp, emit, until, polls, live } = start(t);
  choose(dir, true);
  await until(() => setting.get() === true);
  emit("agent_start");
  emit("auto_retry_start", wait(7_200_000));
  await until(() => live()?.until !== undefined);
  emit("auto_retry_end", { success: false });
  emit("agent_end", { messages: [user, reply("", "aborted")] });
  await until(() => live()?.until === undefined);
  choose(dir, false);
  await until(() => setting.get() === false);
  choose(dir, true);
  await until(() => setting.get() === true);
  await polls();
  assert.deepEqual([omp.sent, omp.aborts], [[], 0]);
});

test("only a wait for a limit is told, and one that omp makes by itself is not ended", async (t) => {
  const { dir, omp, emit, until, polls, live } = start(t);
  choose(dir, true);
  await until(() => setting.get() === true);
  emit("agent_start");
  for (const retry of [wait(2_000), { delayMs: 90_000, errorId: 1, errorMessage: "529 overloaded" }]) {
    emit("auto_retry_start", retry);
    await polls();
    assert.deepEqual([live().turn, live().until], ["working", undefined]);
  }
  emit("auto_retry_start", wait(CEILING));
  await until(() => live().until !== undefined);
  choose(dir, false);
  await until(() => setting.get() === false);
  await polls();
  assert.equal(omp.aborts, 0);
});
