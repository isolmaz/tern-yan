import { existsSync, readdirSync, readFileSync, rmSync, statSync, watch } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { adoptProjects, onAnswer, onFinished, onLive, onShared, reduce, settle, warnings } from "./actions.mjs";
import { attribute, paces, readAccounts } from "./limits.mjs";
import { buildModel, currentAccounts, survey } from "./model.mjs";
import { folderKind, profileRoots, projectId, SessionIndex } from "./sessions.mjs";
import { Store, writeAtomic } from "./store.mjs";

const MODEL_GAP = 50;
const LOADING_EVERY = 100;
const LIVES_EVERY = 2000;
const SESSIONS_EVERY = 5000;
const LIMITS_EVERY = 30_000;
const AGES_EVERY = 60_000;
const WATCH_SETTLE = 20;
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
}

function commit({ state, effects = [] }) {
  const { names } = input.state;
  input.state = state;
  store.set(state);
  for (const [id, name] of Object.entries(state.names)) if (names[id] !== name) queueRename(id, name);
  for (const effect of effects) send({ t: "do", ...effect });
  schedule();
}

function queueRename(id, rename) {
  try {
    writeAtomic(join(bridge, "cmd", `${id}.json`), JSON.stringify({ v: 1, rename }));
  } catch (error) {
    complain("could not queue a rename", error);
  }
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
      }
    } while (refreshAgain);
  } catch (error) {
    complain("could not read the chats", error);
  } finally {
    refreshing = false;
  }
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

function refreshLimits() {
  input.now = Date.now();
  try {
    const roots = profileRoots(ompHome);
    input.profiles = roots.map(({ id }) => ({ id }));
    recorded = readAccounts(roots, input.now);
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
  [value.ask, value.err, value.done, value.title].every(isText);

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
    store.sync();
  }, LIVES_EVERY);
  setInterval(schedule, AGES_EVERY);
}

// Luau writes an empty list as an empty object.
const listOf = (value) => (Array.isArray(value) ? value : []);

const HANDLERS = {
  hello({ data, lang }) {
    if (store) return;
    input.lang = lang === "tr" ? "tr" : "en";
    start(data);
  },
  live({ lang, motion, confirmClose, focused, focusedPane, active, tabs, agents, tern }) {
    const before = input.win;
    input.lang = lang === "tr" ? "tr" : "en";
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
