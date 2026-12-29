import { chatOfFile, numbered, openChats, partIds, splitTitle, survey, tabOrder } from "./model.mjs";
import { isOption, OPTS } from "./store.mjs";

const MINUTE = 60_000;
/** How long a color, name or lock set here outranks what Tern still reports. */
const OVERLAY_KEPT = 3000;
/** How long a resumed chat counts as open in its new tab unless an omp is still loading there. */
const OPENING_KEPT = 30_000;
/** How long an agent there that names no file can be that omp. */
const LOADING_KEPT = 5 * MINUTE;
/** Two windows hear of the same finish at slightly different moments. */
const SAME_FINISH = 1000;
/** Two reports of one limit window can differ by a little; real windows start hours apart. */
const SAME_WINDOW = 60 * MINUTE;
const NAME_CAP = 200;
const FIRST_OPEN = 3;

const COMMANDS = {
  settings: "preferences",
  theme: "theme",
  host: "switch_host",
  updates: "check_for_updates",
  reload: "reload_plugins",
  help: "help",
};
const TAB_COMMANDS = { new: "new_tab", "move:session": "move_pane_to_session", "move:window": "move_tab_to_window" };
const STEPS = { "move:up": -1, "move:down": 1 };
const SECTIONS = ["pin", "proj", "loose"];

const put = (state, key, id, value) => {
  const next = { ...state[key] };
  if (value === undefined) delete next[id];
  else next[id] = value;
  return { ...state, [key]: next };
};
const flag = (state, key, id, on) => put(state, key, id, on ? true : undefined);
const peek = (state, patch) => ({ ...state, view: { ...state.view, ...patch } });
const overlay = (state, tab, patch, now) => peek(state, { tabs: { ...state.view.tabs, [tab]: { ...state.view.tabs[tab], ...patch, at: now } } });
/** The window words it: `key` names a message of the catalogs, `args` fills it. */
const toast = (key, args, level = "info") => ({ op: "toast", level, key, args });
const look = (state, ctx) => survey({ ...ctx, state });
/** Where a row lives: a split tab can hold several chats, so the pane goes along when it is known. */
const spot = ({ tab, pane }) => (pane === undefined ? { tab } : { tab, pane });
/** The user has this chat in front. The time outlives the mark, because another window may still save its own mark. */
const seen = (state, id, now) => peek(put(state, "finish", id), { seen: { ...state.view.seen, [id]: now } });
const omp = (profile, ...args) => ["omp", ...(profile === "default" ? [] : ["--profile", profile]), ...args];

/** `ids` with `id` right before `before` ("" = at the end); null when `before` is not in the list. */
function place(ids, id, before) {
  const rest = ids.filter((x) => x !== id);
  const at = before ? rest.indexOf(before) : rest.length;
  if (at < 0) return null;
  rest.splice(at, 0, id);
  return rest;
}

/** Makes sure the row is not inside something folded. */
function reveal(state, row) {
  let next = flag(state, "shut", row.pin ? "pin" : row.p ? "proj" : "loose", false);
  if (!row.pin && row.p) next = flag(next, "folds", row.p, true);
  if (!row.pin && row.kind === "missing") next = flag(next, "folds", "#missing", true);
  return next;
}

/** Brings Tern's tabs in line when a drag changed the order of open rows. */
function arranged(before, after, ctx) {
  if (!ctx.win) return { state: after };
  const was = tabOrder(look(before, ctx), ctx.win);
  const tabs = tabOrder(look(after, ctx), ctx.win);
  return { state: after, effects: tabs.every((id, i) => id === was[i]) ? [] : [{ op: "arrange", tabs }] };
}

function resume(state, row, ctx, said = toast("continues", { profile: row.prof })) {
  const opening = state.view.opening[row.id];
  if (opening && !opening.tab) return { state };
  const seq = state.view.seq + 1, asks = { ...state.view.asks, [seq]: { open: row.id } };
  return {
    state: peek(state, { seq, asks, opening: { ...state.view.opening, [row.id]: { at: ctx.now } } }),
    effects: [{ op: "open", id: seq, argv: omp(row.prof, "--resume", row.file), cwd: row.cwd, title: row.title }, said],
  };
}

const ACTIONS = {
  open(state, [id], ctx) {
    const row = look(state, ctx).rows.get(id);
    if (!row) return;
    const next = row.nap ? put(state, "snooze", id) : state;
    if (row.open) return { state: next, effects: [{ op: "focusTab", ...spot(row) }] };
    if (row.elsewhere) return { state: next, effects: [toast("elsewhere")] };
    if (row.kind === "missing") return ACTIONS.folder(next, [id], ctx);
    return resume(next, row, ctx);
  },

  go(state, [n], ctx) {
    const row = numbered(look(state, ctx), state)[n - 1];
    if (row) return ACTIONS.open(state, [row.id], ctx);
  },

  new(state, [pid, prof], ctx) {
    const view = look(state, ctx);
    const project = pid ? view.projects.find((p) => p.id === pid) : null;
    const profile = prof || view.profile;
    if (project === undefined || !ctx.profiles.some((p) => p.id === profile)) return;
    const next = project ? flag(flag(state, "folds", pid, true), "shut", "proj", false) : flag(state, "shut", "loose", false);
    const seq = state.view.seq + 1;
    return {
      state: peek(next, { seq, asks: { ...state.view.asks, [seq]: { fresh: true } } }),
      effects: [
        { op: "open", id: seq, argv: omp(profile), cwd: project?.path ?? ctx.home },
        toast("opened", { project: project?.name, profile }),
      ],
    };
  },

  close(state, [id], ctx) {
    const row = look(state, ctx).rows.get(id);
    if (row?.open) return { effects: [{ op: "closeTab", tab: row.tab }] };
  },

  closeFrozen(state, _, ctx) {
    const tabs = new Set(look(state, ctx).frozen.map((row) => row.tab));
    return { effects: Array.from(tabs, (tab) => ({ op: "closeTab", tab })) };
  },

  rename(state, [id, title = ""], ctx) {
    const row = look(state, ctx).rows.get(id);
    const typed = title.replace(/\s+/g, " ").trim();
    if (!row || (!typed && !row.term)) return;
    // The field shows the title without omp's icon and code, so they are put back.
    const head = typed && !splitTitle(typed).head ? splitTitle(row.title).head : "";
    const name = Array.from(head + typed).slice(0, NAME_CAP).join("");
    const effects = row.open ? [{ op: "renameTab", tab: row.tab, name }] : [];
    return { state: row.term ? overlay(state, row.tab, { name }, ctx.now) : put(state, "names", id, name), effects };
  },

  color(state, [id, color], ctx) {
    const row = look(state, ctx).rows.get(id);
    if (!row?.open) return;
    return { state: overlay(state, row.tab, { color: color || null }, ctx.now), effects: [{ op: "colorTab", tab: row.tab, color: color || null }] };
  },

  lock(state, [id, on], ctx) {
    const row = look(state, ctx).rows.get(id);
    if (!row?.open) return;
    const locked = on === "1";
    return { state: overlay(state, row.tab, { locked }, ctx.now), effects: [{ op: "lockTab", tab: row.tab, on: locked }, toast(locked ? "session_locked" : "session_unlocked")] };
  },

  copyLink(state, [id], ctx) {
    const row = look(state, ctx).rows.get(id);
    if (row?.open && !row.term) return { effects: [{ op: "command", name: "copy_session_link", ...spot(row) }] };
  },

  copyPath(state, [id], ctx) {
    const view = look(state, ctx);
    const text = view.rows.get(id)?.cwd ?? view.projects.find((p) => p.id === id)?.path;
    if (text) return { effects: [{ op: "copy", text }, toast("path_copied")] };
  },

  tab(state, [id, command], ctx) {
    const view = look(state, ctx);
    const row = view.rows.get(id);
    if (!row) return;
    if (Object.hasOwn(STEPS, command)) {
      const ids = row.pin ? view.pins.map((r) => r.id) : view.groups.get(row.p ?? (row.kind === "missing" ? "#missing" : "#loose")).ids;
      const at = ids.indexOf(id);
      const to = at + STEPS[command];
      if (at < 0 || to < 0 || to >= ids.length) return;
      const before = STEPS[command] < 0 ? ids[to] : (ids[to + 1] ?? "");
      return row.pin ? ACTIONS.pin(state, [id, "1", before], ctx) : ACTIONS.move(state, ["chat", id, before], ctx);
    }
    if (row.open && Object.hasOwn(TAB_COMMANDS, command)) return { effects: [{ op: "command", name: TAB_COMMANDS[command], ...spot(row) }] };
  },

  pin(state, [id, on, before], ctx) {
    if (on !== "1") return arranged(state, { ...state, pins: state.pins.filter((x) => x !== id) }, ctx);
    if (!look(state, ctx).rows.has(id)) return;
    const pins = place(state.pins, id, before) ?? place(state.pins, id, "");
    return arranged(state, flag({ ...state, pins }, "shut", "pin", false), ctx);
  },

  hide(state, [id], ctx) {
    if (!look(state, ctx).rows.has(id)) return;
    return { state: put(state, "hide", id, true), effects: [toast("hidden")] };
  },

  hideProject(state, [pid], ctx) {
    if (!look(state, ctx).projects.some((p) => p.id === pid)) return;
    return { state: put(state, "hideProjects", pid, true), effects: [toast("hidden")] };
  },

  unhideAll: (state) => ({ state: { ...state, hide: {}, hideProjects: {} } }),

  snooze(state, [id, value], ctx) {
    const minutes = Number(value);
    if (minutes === 0) return { state: put(state, "snooze", id) };
    const row = look(state, ctx).rows.get(id);
    if (!row || row.term || !(minutes > 0 || minutes === -1)) return;
    const nap = { until: minutes === -1 ? "reply" : ctx.now + minutes * MINUTE };
    if (row.st === "wait") nap.held = true;
    return { state: flag(put(state, "snooze", id, nap), "folds", "#snoozed", true) };
  },

  /** Whether a chat or project goes on after a limit; anything but 1 and 0 leaves it to its project or the setting. */
  resumes(state, [id, raw], ctx) {
    const view = look(state, ctx);
    if (!view.rows.has(id) && !view.projects.some((p) => p.id === id)) return;
    return { state: put(state, "resumes", id, { 1: true, 0: false }[raw]) };
  },

  fold: (state, [key, open]) => ({ state: flag(state, "folds", key, open === "1") }),

  more: (state, [key]) => ({ state: peek(state, { more: { ...state.view.more, [key]: !state.view.more[key] } }) }),

  shut(state, [section, on]) {
    if (SECTIONS.includes(section)) return { state: flag(state, "shut", section, on === "1") };
  },

  height(state, [section, px]) {
    const height = Math.round(Number(px));
    if (SECTIONS.includes(section)) return { state: put(state, "heights", section, height > 0 ? height : undefined) };
  },

  move(state, [kind, id, before], ctx) {
    const view = look(state, ctx);
    if (kind === "project") {
      const ids = view.projects.map((p) => p.id);
      const order = ids.includes(id) && place(ids, id, before);
      if (!order) return;
      // A project whose folder is away right now, such as one on an unplugged drive, stays known.
      const projects = [...order, ...state.projects.filter((x) => !ids.includes(x))];
      return arranged(state, { ...state, projects, opts: { ...state.opts, projSort: "manual" } }, ctx);
    }
    const row = kind === "chat" && view.rows.get(id);
    if (!row) return;
    const key = row.p ?? (row.kind === "missing" ? "#missing" : "#loose");
    const order = place(view.groups.get(key).rows.map((r) => r.id), id, before);
    if (order) return arranged(state, { ...put(state, "chats", key, order), opts: { ...state.opts, chatSort: "manual" } }, ctx);
  },

  opt(state, [key, raw]) {
    const value = typeof OPTS[key] === "boolean" ? { 1: true, true: true, 0: false, false: false }[raw] : typeof OPTS[key] === "number" ? Number(raw) : raw;
    if (!isOption(key, value)) return;
    if (key === "native") return ACTIONS.native(state, [value ? "1" : "0"]);
    const next = { ...state, opts: { ...state.opts, [key]: value } };
    return { state: key === "limit" ? peek(next, { more: {} }) : next };
  },

  reco: (state) => ({
    state: peek({ ...state, opts: { ...OPTS }, off: [], heights: {} }, { more: {} }),
    effects: state.opts.native ? [{ op: "native", on: false }] : [],
  }),

  profile(state, [id], ctx) {
    if (ctx.profiles.some((p) => p.id === id)) return { state: { ...state, profile: id } };
  },

  showProfile(state, [id, on], ctx) {
    if (!ctx.profiles.some((p) => p.id === id)) return;
    const off = state.off.filter((x) => x !== id);
    return { state: { ...state, off: on === "1" ? off : [...off, id] } };
  },

  search: (state, [q = ""]) => ({ state: peek(state, { q: q.trim() }) }),

  next(state, _, ctx) {
    const view = look(state, ctx);
    const waiting = view.attention[0].rows;
    if (!waiting.length) return { effects: [toast("none_waiting")] };
    const row = waiting[(waiting.indexOf(view.sel) + 1) % waiting.length];
    return { state: reveal(state, row), effects: [{ op: "focusTab", ...spot(row) }] };
  },

  folder(state, [id], ctx) {
    if (look(state, ctx).rows.get(id)?.kind !== "missing") return;
    const seq = state.view.seq + 1;
    return {
      state: peek(state, { seq, asks: { ...state.view.asks, [seq]: { folder: id } } }),
      effects: [{ op: "pickFolder", id: seq, start: ctx.home }],
    };
  },

  native(state, [on]) {
    const native = on === "1";
    return { state: { ...state, opts: { ...state.opts, native } }, effects: [{ op: "native", on: native }] };
  },

  autohide(_, [on]) {
    return { effects: [{ op: "autohide", on: on === "1" }] };
  },

  digits(_, [on]) {
    return { effects: [{ op: "digits", on: on === "1" }] };
  },

  /** omp itself shows its statistics page over the tab that `omp stats` runs in. On its usual port it would show the page of
   *  any profile that is already open there; 0 takes a free one. */
  spend(_, [profile], ctx) {
    if (!ctx.profiles.some((p) => p.id === profile)) return;
    return { effects: [{ op: "open", argv: omp(profile, "stats", "--port", "0"), cwd: ctx.home, label: "menu.spend" }] };
  },

  cmd(_, [name]) {
    if (Object.hasOwn(COMMANDS, name)) return { effects: [{ op: "command", name: COMMANDS[name] }] };
  },
};

/**
 * One sidebar action `{a, v}`. `ctx` is the input of `buildModel`; its `state` is ignored in favor of the first argument.
 * An unknown action or id changes nothing.
 */
export function reduce(state, { a, v = [] }, ctx) {
  const out = Object.hasOwn(ACTIONS, a) ? ACTIONS[a](state, v, ctx) : undefined;
  return { state: out?.state ?? state, effects: out?.effects ?? [] };
}

/** The window's answer to `pickFolder`, or to `open` with the new tab. */
export function onAnswer(state, { id, ok, value }, ctx) {
  const ask = state.view.asks[id];
  if (!ask) return { state, effects: [] };
  const asks = { ...state.view.asks };
  delete asks[id];
  const failed = ok ? [] : [toast("tab_failed", undefined, "warn")];
  if (ask.fresh) return { state: peek(state, ok ? { asks, fresh: { ...state.view.fresh, [value]: true } } : { asks }), effects: failed };
  if (ask.open) {
    const opening = { ...state.view.opening };
    if (ok) opening[ask.open] = { at: ctx.now, tab: value };
    else delete opening[ask.open];
    return { state: peek(state, { asks, opening }), effects: failed };
  }
  const chat = ask.folder, asked = peek(state, { asks });
  if (!ok || !value) return { state: asked, effects: [] };
  const next = put(asked, "folders", chat, value);
  const row = look(next, ctx).rows.get(chat);
  if (!row || row.open || row.kind === "missing") return { state: next, effects: [] };
  if (row.elsewhere) return { state: next, effects: [toast("elsewhere")] };
  const { state: opened, effects = [] } = resume(reveal(next, row), row, ctx, row.p ? toast("moved", { project: row.pname }) : undefined);
  return { state: opened, effects };
}

function markSeen(state, open, { win, now }) {
  let next = state;
  if (win.active) for (const [id, agent] of open) if (agent.tab === win.focused && next.finish[id]) next = seen(next, id, now);
  return next;
}

/** Settings another window saved. Its core marks a finish as not seen even when the user saw it in this window. */
export function onShared(state, input) {
  let next = state;
  for (const [id, at] of Object.entries(state.view.seen)) if (state.finish[id]?.at < at + SAME_FINISH) next = put(next, "finish", id);
  return input.win ? markSeen(next, openChats({ ...input, state: next }), input) : next;
}

function forgetTerminal(state, id) {
  let next = state;
  if (next.pins.includes(id)) next = { ...next, pins: next.pins.filter((x) => x !== id) };
  if (next.hide[id]) next = put(next, "hide", id);
  return next;
}

/** A new chat stands as its terminal `tab:N` until omp names its file. Its pin and hide then go to the chat. */
function adopt(state, tab, id) {
  const row = `tab:${tab}`, fresh = { ...state.view.fresh };
  delete fresh[tab];
  let next = peek(state, { fresh });
  if (next.pins.includes(row)) next = { ...next, pins: next.pins.map((x) => (x === row ? id : x)) };
  if (next.hide[row]) next = put(put(next, "hide", row), "hide", id, true);
  return next;
}

/** A new report from the window. `before` is the previous one, null for the first. */
export function onLive(state, before, input) {
  const { win, now } = input;
  const open = openChats(input);
  let next = state;
  for (const [id, { tab }] of open) if (next.view.fresh[tab]) next = adopt(next, tab, id);
  if (before) {
    const was = openChats({ ...input, win: before });
    for (const [id, agent] of open) {
      // Right after a start Tern reports sessions late, so only a tab the user is on, or one we opened, counts as new.
      if (was.has(id) || (agent.tab !== win.focused && !state.view.opening[id])) continue;
      next = put(next, "opened", id, now);
      if (next.finish[id]) next = put(next, "finish", id);
    }
    // A chat that is not listed yet can be a copy of the one its tab had, which then is still open.
    const unlisted = new Set([...open].filter(([id]) => !input.sessions.has(id)).map(([, { tab }]) => tab));
    for (const [id, { tab }] of was) {
      if (open.has(id)) continue;
      if (next.opened[id] && !unlisted.has(tab)) next = put(next, "opened", id);
      if (next.finish[id]) next = put(next, "finish", id);
    }
    const tabs = new Set(win.tabs.map((tab) => tab.id));
    for (const { id } of before.tabs) if (!tabs.has(id)) next = forgetTerminal(next, `tab:${id}`);
  }
  return markSeen(next, open, input);
}

/** An agent's turn or program ended. Only omp has a chat `file`; other agents can share a tab with it. */
export function onFinished(state, { tab, file, result }, input) {
  const id = file && chatOfFile(file, input);
  if (!id) return state;
  if (result !== "done" && result !== "failed") return state.finish[id] ? put(state, "finish", id) : state;
  const { win } = input;
  const looking = win?.active && win.focused === tab;
  const next = looking ? seen(state, id, input.now) : put(state, "finish", id, { r: result, at: input.now });
  return next.snooze[id]?.until === "reply" ? put(next, "snooze", id) : next;
}

/** Drops what time or omp has settled: ended snoozes, names omp took over, colors Tern confirmed. */
export function settle(state, view, { now, win, sessions, lives }) {
  let next = state;
  for (const [id, nap] of Object.entries(state.snooze)) {
    const row = view.rows.get(id);
    if (row ? !row.asleep : nap.until !== "reply" && nap.until <= now) next = put(next, "snooze", id);
    else if (row?.open && nap.held && row.st !== "wait") next = put(next, "snooze", id, { until: nap.until });
  }
  for (const [id, name] of Object.entries(state.names)) if (sessions.get(id)?.title === name) next = put(next, "names", id);
  // A copy counts as a chat of its own until it is listed, so its tab may have been noted under its own id.
  const chats = partIds(sessions);
  for (const [id, at] of Object.entries(state.opened)) {
    const chat = chats.get(id);
    if (chat) next = put(put(next, "opened", id), "opened", chat, Math.max(at, next.opened[chat] ?? 0));
  }

  const tabs = Object.entries(state.view.tabs).filter(([id, { at, ...set }]) => {
    const real = win?.tabs.find((tab) => String(tab.id) === id);
    return real && now - at < OVERLAY_KEPT && Object.keys(set).some((key) => (real[key] || null) !== (set[key] || null));
  });
  if (tabs.length < Object.keys(state.view.tabs).length) next = peek(next, { tabs: Object.fromEntries(tabs) });
  const running = openChats({ sessions, lives, win });
  const opening = Object.entries(state.view.opening).filter(([id, { at, tab }]) => {
    // Before Tern answers, the claim has no tab. A parked agent has none either.
    const agents = tab === undefined ? [] : (win?.agents ?? []).filter((agent) => agent.tab === tab);
    if (running.has(id) || agents.some(({ file }) => file && sessions.has(chatOfFile(file, { sessions, lives })))) return false;
    const loading = agents.some((agent) => !agent.file && agent.state !== "exited");
    return now - at < (loading ? LOADING_KEPT : OPENING_KEPT);
  });
  if (opening.length < Object.keys(state.view.opening).length) next = peek(next, { opening: Object.fromEntries(opening) });
  return next;
}

/** Gives projects seen for the first time a fixed place on top, unfolded; on the very first run only the liveliest unfold. */
export function adoptProjects(state, view) {
  const known = new Set(state.projects);
  const fresh = view.projects.filter((p) => !known.has(p.id));
  if (!fresh.length) return state;
  const folds = { ...state.folds };
  fresh.forEach((project, i) => {
    if (known.size || i < FIRST_OPEN || project.rows.some((row) => row.open)) folds[project.id] ??= true;
  });
  return { ...state, folds, projects: [...fresh.map((p) => p.id), ...state.projects] };
}

/** The 90% warning, once per account and limit window. */
export function warnings(state, { limits }) {
  const effects = [];
  let next = state;
  if (!state.opts.warn) return { state, effects };
  for (const { id, name, kind, pct, reset, stale, windowStart } of limits.accounts) {
    const key = `${id} ${kind}`;
    if (stale || !(pct >= 90) || Math.abs((state.warned[key] ?? Number.NEGATIVE_INFINITY) - windowStart) < SAME_WINDOW) continue;
    next = put(next, "warned", key, windowStart);
    effects.push(toast(`limit.${kind}`, { name, pct, reset }, "warn"));
  }
  return { state: next, effects };
}
