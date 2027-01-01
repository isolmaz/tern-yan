import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SAVE_DELAY = 150;
const LOCK_RETRY = 20;
const LOCK_STALE = 2000;
const LOCK_TRIES = 250;

export const OPTS = {
  dense: false, age: true, icons: false, tag: "diff", ask: true, subs: true, colors: true,
  limit: 5, chatSort: "recent", projSort: "manual",
  terms: true, gone: true, bg: true, confirm: true, wake: true, newTab: true, native: false,
  fxAll: true, fxState: true, fxColor: true, fire: true, fireProj: true, fireBy: "pace", fireAt: "normal",
  ice: true, iceAt: "normal", warn: true, noticeAt: "bl", resume: false,
  peek: true, peekMore: false, peekSays: true, peekFx: "full", peekAt: "normal",
};

const CHOICES = {
  tag: ["diff", "always", "off"], limit: [0, 3, 5, 10, -1],
  chatSort: ["recent", "az", "manual"], projSort: ["manual", "recent", "az"],
  fireBy: ["pace", "since"], fireAt: ["early", "normal", "late"], iceAt: ["early", "normal", "late"],
  noticeAt: ["bl", "tl", "br", "tr"],
  peekFx: ["full", "calm", "off"], peekAt: ["fast", "normal", "slow"],
};

export const isOption = (key, value) => Object.hasOwn(OPTS, key) && (CHOICES[key]?.includes(value) ?? typeof value === "boolean");

const blank = () => ({
  opts: { ...OPTS },
  profile: null,     // null = not chosen yet
  off: [],           // hidden profiles
  pins: [],          // chat ids in order
  projects: [],      // project ids in the user's order
  chats: {},         // project id | "#loose" | "#missing" -> chat ids in the user's order
  folds: {},         // project id | "#missing" | "#snoozed" -> true when open
  shut: {},          // section -> true when closed
  heights: {},       // section -> px
  hide: {},          // chat id -> true
  hideProjects: {},  // project id -> true
  resumes: {},       // chat or project id -> whether it goes on after a limit, where it differs from the setting
  snooze: {},        // chat id -> {until: ms | "reply", held?: true when it was already waiting}
  names: {},         // chat id -> name omp has not taken over yet
  folders: {},       // chat id -> folder picked for a chat whose own folder is gone
  finish: {},        // chat id -> {r: "done" | "failed", at: ms}, removed once seen
  opened: {},        // chat id -> ms its tab appeared
  warned: {},        // account and window kind -> start of the window already warned about
});

const KEYS = Object.keys(blank());

/** Prefs plus `view`, the part that belongs to one window and is never saved. */
export const freshState = () => ({ ...blank(), view: { q: "", more: {}, tabs: {}, opening: {}, fresh: {}, seen: {}, asks: {}, seq: 0 } });

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNap = (value) => value?.until === "reply" || Number.isFinite(value?.until);
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const saved = (state) => Object.fromEntries(KEYS.map((key) => [key, state[key]]));

function revive(raw) {
  const prefs = blank();
  if (!isMap(raw)) return prefs;
  for (const key of KEYS) {
    if (key === "opts" || key === "profile") continue;
    if (Array.isArray(prefs[key]) ? Array.isArray(raw[key]) : isMap(raw[key])) prefs[key] = raw[key];
  }
  prefs.resumes = Object.fromEntries(Object.entries(prefs.resumes).filter(([, on]) => typeof on === "boolean"));
  prefs.snooze = Object.fromEntries(Object.entries(prefs.snooze).filter(([, nap]) => isNap(nap)));
  if (typeof raw.profile === "string") prefs.profile = raw.profile;
  for (const [key, value] of Object.entries(raw.opts ?? {})) if (isOption(key, value)) prefs.opts[key] = value;
  return prefs;
}

/** Three-way merge: what changed here since `base` wins, everything else comes from `theirs`. */
export function merge(base, mine, theirs) {
  if (same(mine, base)) return theirs;
  if (Array.isArray(base) && Array.isArray(mine) && Array.isArray(theirs)) {
    const kept = mine.filter((x) => theirs.includes(x) || !base.includes(x));
    return kept.concat(theirs.filter((x) => !base.includes(x) && !kept.includes(x)));
  }
  if (!isMap(base) || !isMap(mine) || !isMap(theirs)) return mine;
  const out = { ...theirs };
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    const value = merge(base[key], mine[key], theirs[key]);
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Temp file + rename. Windows refuses the rename while a reader has the target open, so it gets a few tries. */
export function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  const handle = openSync(temp, "w");
  try {
    writeFileSync(handle, text);
    // Without this a power cut can leave the renamed file full of zeros.
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  for (let tries = 5; ; tries--) {
    try {
      return renameSync(temp, file);
    } catch (error) {
      if (tries <= 1) {
        rmSync(temp, { force: true });
        throw error;
      }
      pause(10);
    }
  }
}

export class Store {
  #file;
  #lock;
  #onChange;
  #onError;
  #base = blank();
  #stamp = "";
  #timer = null;
  #tries = 0;

  /** `onChange(before, after)` runs when another window's change arrives. */
  constructor(dir, { onChange = () => {}, onError = () => {} } = {}) {
    this.#file = join(dir, "state.json");
    this.#lock = `${this.#file}.lock`;
    this.#onChange = onChange;
    this.#onError = onError;
    mkdirSync(dir, { recursive: true });
    this.state = freshState();
    try {
      this.#pull();
    } catch {
      // The first look or save reads it.
    }
  }

  set(state) {
    const dirty = KEYS.some((key) => state[key] !== this.state[key]);
    this.state = state;
    if (dirty) this.#schedule(SAVE_DELAY);
  }

  /** Takes over what another window saved; false while the file cannot be read. */
  sync() {
    try {
      this.#adopt();
      return true;
    } catch {
      // Locked by someone right now: the next look or save reads it.
      return false;
    }
  }

  /** Saves pending changes now, or as soon as it can while another window holds the lock. */
  flush() {
    clearTimeout(this.#timer);
    this.#timer = null;
    if (same(saved(this.state), this.#base)) return;
    for (let tries = 0; tries < 25; tries++) {
      if (this.#save()) return;
      pause(LOCK_RETRY);
    }
    this.#schedule(LOCK_RETRY);
  }

  #schedule(delay) {
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      if (this.#save()) this.#tries = 0;
      else if (++this.#tries < LOCK_TRIES) this.#schedule(LOCK_RETRY);
      else this.#tries = 0;
    }, delay);
  }

  #stat() {
    const { mtimeMs, size } = statSync(this.#file);
    return `${mtimeMs}:${size}`;
  }

  #adopt() {
    const before = this.state;
    if (this.#pull()) this.#onChange(before, this.state);
  }

  /** Throws when the file exists but cannot be read, so that a save never replaces what it did not see. */
  #pull() {
    let stamp, text, raw;
    try {
      stamp = this.#stat();
      if (stamp === this.#stamp) return false;
      text = readFileSync(this.#file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    try {
      raw = JSON.parse(text);
    } catch (error) {
      renameSync(this.#file, `${this.#file}.bad`);
      this.#onError(error);
      return false;
    }
    const mine = saved(this.state), theirs = revive(raw), next = merge(this.#base, mine, theirs);
    this.#base = theirs;
    this.#stamp = stamp;
    if (same(next, mine)) return false;
    this.state = { ...this.state, ...next };
    return true;
  }

  #save() {
    try {
      closeSync(openSync(this.#lock, "wx"));
    } catch {
      this.#dropStaleLock();
      return false;
    }
    try {
      this.#adopt();
      const mine = saved(this.state);
      if (!same(mine, this.#base)) {
        writeAtomic(this.#file, JSON.stringify(mine));
        this.#base = mine;
        this.#stamp = this.#stat();
      }
      return true;
    } catch (error) {
      if (!this.#tries) this.#onError(error);
      return false;
    } finally {
      rmSync(this.#lock, { force: true });
    }
  }

  // A core that was killed while saving leaves its lock behind.
  #dropStaleLock() {
    try {
      if (Date.now() - statSync(this.#lock).mtimeMs > LOCK_STALE) rmSync(this.#lock, { force: true });
    } catch {
      // The other window released it in the meantime.
    }
  }
}
