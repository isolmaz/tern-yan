import { existsSync, readdirSync, readFileSync, rmSync, statSync, watch } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { modelInfo } from "./catalog.mjs";
import { adoptProjects, onAnswer, onFinished, onLive, onShared, reduce, settle, warnings } from "./actions.mjs";
import { attribute, paces, readAccounts } from "./limits.mjs";
import { buildModel, currentAccounts, heartbeats, partIds, prose, survey } from "./model.mjs";
import { folderKind, profileRoots, projectId, readPeek, SessionIndex } from "./sessions.mjs";
import { Store, writeAtomic } from "./store.mjs";

const MODEL_GAP = 50;
const LOADING_EVERY = 100;
const LIVES_EVERY = 2000;
const SESSIONS_EVERY = 5000;
const LIMITS_EVERY = 30_000;
const AGES_EVERY = 60_000;
const WATCH_SETTLE = 20;
/** A pointer that only crosses a chat has left it by then. */
const PEEK_SETTLE = 80;
/** Longest answer and task name on the hover card, in characters. */
const SAYS_MAX = 260;
const TASK_MAX = 60;
/** Folders on this computer answer within milliseconds; the first list does not wait longer for a share that is off. */
const FOLDERS_WAIT = 500;

const home = homedir();
const ompHome = process.env.YAN_OMP_HOME || join(home, ".omp");
const bridge = process.env.YAN_BRIDGE_DIR || join(ompHome, "yan");
const liveDir = join(bridge, "live");

/** Everything the model is built from; `state` always equals `store.state`. */
const input = {
  now: Date.now(), status: "loading", lang: "en", motion: true, home, state: null,
  sessions: new Map(), lives: new Map(), win: null, kinds: new Map(), profiles: [],
  limits: { accounts: [], uses: new Map(), spend: new Map(), paces: new Map() },
  peek: null, // the chat under the pointer: {id, seen}
};
let store = null;
let index;
let recorded = { accounts: [], byProfile: new Map(), spans: new Map() };

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
// Error messages can hold paths, so only the code or the type is reported.
const complain = (what, error) => process.stderr.write(`yan: ${what} (${error.code ?? error.name})\n`);

let publishing = null;
let publishedAt = 0; // on the clock that nobody can set back
let sent = "";
let rev = 0;

function schedule() {
  publishing ??= setTimeout(publish, Math.max(0, publishedAt + MODEL_GAP - performance.now()));
}

let told = "";
let untold = false; // the last write failed, which is reported once

/** Tells the omp part which chats and projects go on by themselves after a limit; it acts on this without a running core too. */
function tellResumes() {
  const { state } = input;
  const own = { ...state.resumes };
  // omp looks its choice up by its own id, which is that of a copy when it runs one.
  for (const [part, id] of partIds(input.sessions)) own[part] = state.resumes[id];
  // An id that is a chat of its own as well, in another profile, takes this choice only without one of its own.
  for (const { id, parts } of input.sessions.values()) own[parts[0].id] ??= state.resumes[id];
  const text = JSON.stringify({ v: 1, on: state.opts.resume, own });
  if (text === told) return;
  // Settings that cannot be read yet are no choice of the user, and another window may just have saved a newer one.
  if (!store.sync()) {
    setTimeout(schedule, LIVES_EVERY);
    return;
  }
  // Saved first: another window that reads an older choice would write that one back.
  store.flush();
  if (input.state !== state) return; // the change is published next
  try {
    writeAtomic(join(bridge, "resume.json"), text);
    told = text;
    untold = false;
  } catch (error) {
    if (!untold) complain("could not save which chats go on after a limit", error);
    untold = true;
    setTimeout(schedule, LIVES_EVERY);
  }
}

function publish() {
  publishing = null;
  publishedAt = performance.now();
  input.now = Date.now();
  learnFolders();
  let view = survey(input);
  let state = settle(input.state, view, input);
  if (input.status === "ready" && input.win) state = adoptProjects(state, view);
  if (state !== input.state) {
    input.state = state;
    store.set(state);
    view = survey(input);
  }
  if (input.status === "ready") tellResumes();
  seekFiles();
  const model = buildModel(input, view);
  const body = JSON.stringify(model);
  if (body === sent) return;
  sent = body;
  model.rev = ++rev;
  send({ t: "model", m: model });
}

const lost = new Set(); // folders the last look did not find
const looking = new Set(); // folders waiting for a look or being looked at
const looks = new Map(); // drive or server -> the end of its last look

/** What is known of a folder now, "it exists" at first. A look in the background brings what changed. */
function exists(cwd) {
  if (!looking.has(cwd)) {
    looking.add(cwd);
    // A server that is off holds a file thread for many seconds and Node has four, so each place gets one look at a time.
    const place = /^\\\\[^\\]+|^[a-z]:/.exec(projectId(cwd))?.[0];
    looks.set(place, (looks.get(place) ?? Promise.resolve()).then(() => look(cwd)));
  }
  return !lost.has(cwd);
}

async function look(cwd) {
  const found = await access(cwd).then(() => true, () => false);
  looking.delete(cwd);
  if (found === !lost.has(cwd)) return;
  if (found) lost.delete(cwd);
  else lost.add(cwd);
  input.kinds.set(cwd, found ? "project" : "missing");
  schedule();
}

function learn(cwd) {
  if (cwd && !input.kinds.has(cwd)) input.kinds.set(cwd, folderKind(cwd, { home, exists }));
}

function learnFolders() {
  for (const { cwd } of input.sessions.values()) learn(cwd);
  for (const cwd of Object.values(input.state.folders)) learn(cwd);
  for (const { cwd } of input.win?.agents ?? []) learn(cwd);
  for (const { cwd } of input.lives.values()) learn(cwd);
}

function commit({ state, effects = [] }) {
  const { names } = input.state;
  input.state = state;
  store.set(state);
  for (const [id, name] of Object.entries(state.names)) if (names[id] !== name) queueRename(id, name);
  for (const effect of effects) send({ t: "do", ...effect });
  schedule();
}

/** Renames the file omp resumes next, and every copy of the chat that an omp runs now. */
function queueRename(id, rename) {
  const running = (heartbeats(input).get(id) ?? []).map((live) => live.id);
  try {
    for (const part of new Set([input.sessions.get(id)?.parts[0].id ?? id, ...running])) {
      writeAtomic(join(bridge, "cmd", `${part}.json`), JSON.stringify({ v: 1, rename }));
    }
  } catch (error) {
    complain("could not queue a rename", error);
  }
}

/** Passes the user's yes or no on to the omp whose request, `gate`, the card showed. */
function answer(id, gate, yes) {
  const live = survey(input).rows.get(id)?.live;
  if (live?.gate?.id !== gate) return;
  try {
    writeAtomic(join(bridge, "cmd", `${live.id}.answer.json`), JSON.stringify({ v: 1, gate, yes: yes === "1" }));
  } catch (error) {
    complain("could not pass an answer on", error);
  }
}

const models = new Map(); // profile, provider and model -> what omp's catalog says

function describeModel(prof, { provider, model }) {
  const key = `${prof} ${provider} ${model}`;
  let info = models.get(key);
  if (!info) {
    const root = profileRoots(ompHome).find(({ id }) => id === prof);
    info = root ? modelInfo(root.dir, provider, model) : {};
    // omp may list the model later.
    if (info.name) models.set(key, info);
  }
  return { model: info.name ?? model.split("/").at(-1), max: info.max };
}

let peeks = 0;
let wanted = ""; // the chat of the last request, whose card may still be on its way

/** Reads the hover card's facts of one chat; an empty id ends it. Its text stays in memory and never reaches a file. */
async function peek(id) {
  const turn = ++peeks;
  wanted = id;
  let next = null;
  if (id && id !== input.peek?.id) await pause(PEEK_SETTLE);
  if (turn !== peeks) return;
  if (id) {
    next = { id, seen: {} };
    const session = input.sessions.get(id), file = session?.file ?? input.lives.get(id)?.file;
    try {
      if (file) {
        const { says, tasks, provider, model, ...seen } = await readPeek(file);
        next.seen = seen;
        if (model) Object.assign(seen, describeModel(session?.prof, { provider, model }));
        if (says || tasks) {
          // Loaded here so that a Node.js that cannot run TypeScript loses only the card's texts.
          const { oneLine } = await import("../omp/yan-bridge.ts");
          if (says) seen.says = oneLine(prose(says), SAYS_MAX);
          if (tasks) seen.tasks = { ...tasks, now: tasks.now && oneLine(tasks.now, TASK_MAX) };
        }
      }
    } catch (error) {
      complain("could not read a chat", error);
    }
  }
  if (turn !== peeks || (!next && !input.peek)) return;
  input.peek = next;
  schedule();
}

let refreshing = false;
let refreshAgain = false;

/** `fresh` asks for a pass that starts after this call, not one already under way. */
async function refreshSessions(fresh = false) {
  if (refreshing) {
    refreshAgain ||= fresh;
    return;
  }
  refreshing = true;
  try {
    do {
      refreshAgain = false;
      if (await index.refresh(Date.now())) {
        weigh();
        schedule();
        if (wanted) peek(wanted);
      }
    } while (refreshAgain);
  } catch (error) {
    complain("could not read the chats", error);
  } finally {
    refreshing = false;
  }
}

const sought = new Set(); // files of agents that are in the list, or that one pass has looked for

/** Brings a chat that omp has just written into the list at once: until then a copy counts as a chat of its own. */
function seekFiles() {
  if (input.status !== "ready") return; // the first pass is still reading
  let missing = false;
  for (const { file } of input.win?.agents ?? []) {
    // omp names a file before it writes it, and one that is not there yet is no reason for a pass.
    if (!file || sought.has(file) || !existsSync(file)) continue;
    sought.add(file);
    missing ||= !Array.from(input.sessions.values()).some(({ parts }) => parts.some((part) => part.file === file));
  }
  if (missing) refreshSessions(true);
}

function weigh() {
  const { accounts, byProfile } = recorded, now = Date.now();
  input.limits = {
    accounts,
    uses: currentAccounts(input.sessions, recorded, now),
    spend: attribute(input.sessions, accounts, byProfile),
    paces: paces(input.sessions, recorded, now),
  };
}

/** The providers' names, which the omp part takes from omp; none before it ran. */
function readProviders() {
  try {
    const names = Object.entries(JSON.parse(readFileSync(join(bridge, "providers.json"), "utf8")));
    return Object.fromEntries(names.filter(([, name]) => typeof name === "string"));
  } catch {
    return {};
  }
}

function refreshLimits() {
  input.now = Date.now();
  try {
    const roots = profileRoots(ompHome);
    input.profiles = roots.map(({ id }) => ({ id }));
    recorded = readAccounts(roots, input.now, readProviders());
    weigh();
  } catch (error) {
    complain("could not read the limits", error);
  }
  input.kinds = new Map();
  learnFolders();
  commit(warnings(input.state, input));
}

const liveFiles = new Map(); // file name -> {stamp, live}

const isText = (value) => value === undefined || typeof value === "string";

/** The shape the bridge writes. Anything else in its folder does not count. */
const isLive = (value) =>
  typeof value?.id === "string" && typeof value.file === "string" && [value.pid, value.at, value.subs].every(Number.isFinite) &&
  Array.isArray(value.bg) && value.bg.every((job) => typeof job?.label === "string") &&
  [value.cwd, value.ask, value.err, value.done, value.title].every(isText) &&
  (value.until === undefined || Number.isFinite(value.until)) &&
  (value.plan === undefined || value.plan === true) &&
  (value.gate === undefined || (typeof value.gate?.id === "string" && isText(value.gate.s))) &&
  (value.mem === undefined || [value.mem?.used, value.mem?.max].every(Number.isFinite)) &&
  (value.who === undefined || (Array.isArray(value.who) && value.who.every((name) => typeof name === "string")));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readLiveFile(name) {
  const known = liveFiles.get(name);
  let stamp = known?.stamp;
  let live = known?.live;
  try {
    const { mtimeMs, size } = statSync(join(liveDir, name));
    stamp = `${mtimeMs}:${size}`;
    if (stamp !== known?.stamp) live = JSON.parse(readFileSync(join(liveDir, name), "utf8"));
  } catch {
    // Being replaced right now: the last good content stands until the next look.
    return known;
  }
  if (!isLive(live)) return undefined;
  if (!isAlive(live.pid)) {
    // An omp that was killed leaves its last question or answer behind.
    try {
      rmSync(join(liveDir, name), { force: true });
    } catch {
      // Another window's core is deleting it too; the next look tries again.
    }
    return undefined;
  }
  return stamp === known?.stamp ? known : { stamp, live };
}

function readLives() {
  let names = [];
  try {
    names = readdirSync(liveDir).filter((name) => name.endsWith(".json"));
  } catch {
    // No bridge has run yet.
  }
  let changed = false;
  const present = new Set(names);
  for (const name of liveFiles.keys()) if (!present.has(name)) changed = liveFiles.delete(name);
  for (const name of names) {
    const entry = readLiveFile(name);
    if (entry === liveFiles.get(name)) continue;
    if (entry) liveFiles.set(name, entry);
    else liveFiles.delete(name);
    changed = true;
  }
  if (!changed) return;
  input.lives = new Map(Array.from(liveFiles.values(), ({ live }) => [live.id, live]));
  schedule();
}

let watcher = null;
let watchTimer = null;

function watchLives() {
  if (watcher || !existsSync(liveDir)) return;
  try {
    watcher = watch(liveDir, () => {
      watchTimer ??= setTimeout(() => {
        watchTimer = null;
        readLives();
      }, WATCH_SETTLE);
    });
  } catch {
    return; // The timed read covers it until the next try.
  }
  watcher.on("error", () => {
    watcher?.close();
    watcher = null;
  });
}

function start(data) {
  store = new Store(data, {
    onChange(before, after) {
      input.state = onShared(after, input);
      store.set(input.state);
      if (before.opts.native !== after.opts.native) send({ t: "do", op: "native", on: after.opts.native });
      schedule();
    },
    onError: (error) => complain("could not read or save the settings", error),
  });
  input.state = store.state;
  index = new SessionIndex({ ompHome, cacheFile: join(data, "cache.json") });
  input.sessions = index.sessions;
  input.profiles = profileRoots(ompHome).map(({ id }) => ({ id }));
  watchLives();
  readLives();
  schedule();
  // The index fills from its cache early in the first pass; these builds show it before the pass ends.
  const loading = setInterval(schedule, LOADING_EVERY);
  refreshSessions().then(async () => {
    learnFolders();
    await Promise.race([Promise.all(looks.values()), pause(FOLDERS_WAIT)]);
    clearInterval(loading);
    input.status = "ready";
    refreshLimits();
    setInterval(refreshSessions, SESSIONS_EVERY);
    setInterval(refreshLimits, LIMITS_EVERY);
  });
  setInterval(() => {
    watchLives();
    readLives();
    seekFiles();
    store.sync();
  }, LIVES_EVERY);
  setInterval(schedule, AGES_EVERY);
}

// Luau writes an empty list as an empty object.
const listOf = (value) => (Array.isArray(value) ? value : []);

const HANDLERS = {
  hello({ data, lang }) {
    if (store) return;
    input.lang = lang;
    start(data);
  },
  live({ lang, motion, confirmClose, focused, focusedPane, active, tabs, agents, tern }) {
    const before = input.win;
    input.lang = lang;
    input.motion = motion !== false;
    input.win = {
      focused: focused ?? null, focusedPane: focusedPane ?? null, active: active === true, tabs: listOf(tabs), agents: listOf(agents), tern, confirmClose,
    };
    commit({ state: onLive(input.state, before, input) });
  },
  finished(message) {
    commit({ state: onFinished(input.state, message, input) });
    refreshSessions(true);
  },
  ui({ a, v }) {
    if (a === "peek") {
      peek(String(listOf(v)[0] ?? ""));
      return;
    }
    if (a === "answer") {
      answer(...listOf(v).map(String));
      return;
    }
    learnFolders();
    commit(reduce(input.state, { a, v: listOf(v).map(String) }, input));
  },
  done(message) {
    learnFolders();
    if (typeof message.value === "string") {
      // The window has just listed this folder, which an earlier look here may have missed.
      lost.delete(message.value);
      input.kinds.delete(message.value);
      learn(message.value);
    }
    commit(onAnswer(input.state, message, input));
  },
};

function receive(line) {
  if (!line.trim()) return;
  try {
    const message = JSON.parse(line);
    if (!Object.hasOwn(HANDLERS, message.t) || (!store && message.t !== "hello")) return;
    input.now = Date.now();
    HANDLERS[message.t](message);
  } catch (error) {
    complain("ignored an input line", error);
  }
}

function quit() {
  store?.flush();
  process.exit(0);
}

process.on("uncaughtException", (error) => {
  complain("stopped", error);
  process.exit(1);
});
process.stdout.on("error", quit);
createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY }).on("line", receive).on("close", quit);
