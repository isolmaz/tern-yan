import { projectId } from "./sessions.mjs";

const MINUTE = 60_000;
const LIVE_STALE = 90_000;
const SPEND_SPAN = 300 * MINUTE;
const SEARCH_CAP = 60;
const LINE_CAP = 160;
const HEAT = { early: [5, 15, 30], normal: [10, 25, 45], late: [20, 40, 60] };
const COLD = { early: [30, 120, 480], normal: [60, 360, 1440], late: [180, 720, 2880] };
const ATTENTION = ["wait", "err", "done", "work", "bg"];
const ACCOUNT = ["id", "name", "kind", "pct", "reset", "week", "eta", "unused", "seen", "level", "profiles"];

const collators = new Map(); // Tern's language -> its alphabet
function alphabet(lang) {
  if (!collators.has(lang)) collators.set(lang, new Intl.Collator(lang));
  return collators.get(lang);
}
const reach = (steps, value) => steps.filter((step) => value >= step).length;
const pathKey = (path) => path.replaceAll("/", "\\").toLowerCase();
const baseName = (path) => path.slice(Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1) || path;
/** A folder without a trailing separator, in the system's own writing: only Windows paths get `\`. */
const folderPath = (cwd) =>
  (/^([a-z]:|[\\/]{2})/i.test(cwd) ? cwd.replaceAll("/", "\\") : cwd).replace(/(?<=[^:\\/])[\\/]+$/, "");

export const fold = (text) => text.normalize("NFC").replace(/[Iıİ]/g, "i").toLowerCase();

export const defaultProfile = (state, profiles) => profiles.some(({ id }) => id === state.profile) ? state.profile : "default";

/** The chat of each session id of omp that is not a chat's own id: those of the copies in which omp continued it. */
export function partIds(sessions) {
  const ids = new Map();
  for (const { id, parts } of sessions.values()) for (const part of parts) if (!sessions.has(part.id)) ids.set(part.id, id);
  return ids;
}

function fileIds({ sessions, lives }) {
  const files = new Map(), ids = partIds(sessions);
  for (const live of lives.values()) if (live.file) files.set(pathKey(live.file), ids.get(live.id) ?? live.id);
  for (const { id, parts } of sessions.values()) for (const { file } of parts) files.set(pathKey(file), id);
  return { files, ids };
}

function idIn({ files, ids }, file) {
  const known = files.get(pathKey(file));
  if (known) return known;
  // omp reports the path before it writes the first record, so the id in the file name fills the gap.
  const id = /_([0-9a-f-]{36})\.jsonl$/i.exec(file)?.[1];
  return ids.get(id) ?? id ?? null;
}

export const chatOfFile = (file, input) => idIn(fileIds(input), file);

/** The heartbeats of every omp that runs a chat: chat id -> live files. Each holds omp's own id, which can be that of a copy. */
export function heartbeats(input) {
  const ids = fileIds(input);
  return Map.groupBy(input.lives.values(), ({ file }) => idIn(ids, file));
}

/** Chats running in this window's tabs: chat id -> agent row. Of several tabs, the focused one or the one with the newest file counts. */
export function openChats(input) {
  const open = new Map(), { win } = input;
  if (!win) return open;
  const tabs = new Set(win.tabs.map((tab) => tab.id)), ids = fileIds(input), fits = new Map();
  for (const agent of win.agents) {
    if (agent.state === "exited" || !agent.file || !tabs.has(agent.tab)) continue;
    const id = idIn(ids, agent.file);
    if (!id) continue;
    const session = input.sessions.get(id), newest = session && pathKey(session.file) === pathKey(agent.file);
    const fit = (agent.tab === win.focused ? 2 : 0) + (newest ? 1 : 0);
    if (fit <= fits.get(id)) continue;
    fits.set(id, fit);
    open.set(id, agent);
  }
  // A resumed chat owns its new tab until omp names a listed chat there. A file not listed yet can be a copy of this one.
  const named = new Set(win.agents.filter(({ file }) => file && input.sessions.has(idIn(ids, file))).map((agent) => agent.tab));
  for (const [id, { tab }] of Object.entries(input.state?.view.opening ?? {})) {
    if (tabs.has(tab) && !named.has(tab) && !open.has(id)) open.set(id, { tab, state: "idle" });
  }
  return open;
}

/**
 * The account each profile works with: profile id -> account id. That is the provider its chats spent the most on in
 * the last 5 hours, else the one they spent on last. Background calls do not count, they often go to another provider.
 * omp records the limits of every provider it knows, so the newest reading only stands in for a profile without any
 * spending. A profile whose provider has no account gets no entry.
 */
export function currentAccounts(sessions, { accounts, byProfile }, now) {
  const spent = new Map();
  for (const { prof, spend } of sessions.values()) {
    for (const entry of spend) {
      if (entry.background) continue;
      let mine = spent.get(prof);
      if (!mine) spent.set(prof, mine = { last: entry, costs: new Map() });
      if (entry.at > mine.last.at) mine.last = entry;
      if (entry.at >= now - SPEND_SPAN) mine.costs.set(entry.provider, (mine.costs.get(entry.provider) ?? 0) + entry.cost);
    }
  }
  const uses = new Map();
  for (const [profile, latest] of byProfile) {
    const ids = new Set(latest.values()), mine = spent.get(profile);
    const most = mine && [...mine.costs].sort((a, b) => b[1] - a[1])[0]?.[0];
    const id = mine ? latest.get(most ?? mine.last.provider) : accounts.filter((a) => ids.has(a.id)).sort((a, b) => a.seen - b.seen)[0]?.id;
    if (id) uses.set(profile, id);
  }
  return uses;
}

function status(agent, live, mark, opts) {
  if (!agent) return "closed";
  if (agent.state === "waiting_input" || live?.ask || live?.turn === "waiting") return "wait";
  // omp keeps its run open while a background command is pending, so Tern may still say "working" here.
  if (live?.turn === "idle" && live.bg?.length && !(mark && agent.state === "idle")) return opts.bg ? "bg" : "work";
  if (agent.state === "working" || live?.turn === "working") return "work";
  return mark ? (mark.r === "failed" ? "err" : "done") : "idle";
}

const plain = (markdown) => markdown?.trim().replace(/^(?:#{1,6}\s+|>\s*|[-*]\s+)+/, "").replace(/`+|\*\*+/g, "").replace(/\*(?=\S)([^*\n]+)(?<=\S)\*/g, "$1");

/** The running text of an answer: without its tables, code fences and rules. */
export const prose = (markdown) => markdown.split("\n").filter((line) => !/^\s*(?:\||```|~~~|:::|[-*_]{3,}\s*$)/.test(line)).map(plain).filter(Boolean).join(" ");

function lineOf(st, live, opts) {
  const [k, raw] = {
    wait: [live?.plan ? "plan" : "ask", opts.ask && live?.ask],
    err: ["err", live?.err],
    done: ["done", plain(live?.done)],
    bg: ["bg", live?.bg?.map((job) => job.label).join(", ")],
  }[st] ?? [];
  const text = raw ? raw.replace(/\s+/g, " ").trim() : "";
  if (!text) return undefined;
  const chars = [...text];
  return { k, s: chars.length > LINE_CAP ? chars.slice(0, LINE_CAP - 1).join("") + "…" : text };
}

function sleeps(nap, st, now, opts) {
  if (!nap || (nap.until !== "reply" && nap.until <= now)) return false;
  return !(st === "wait" && !nap.held && (opts.wake || nap.until === "reply"));
}

const rank = (row) => row.st === "wait" ? 0 : row.open ? 1 : 2;
const byActivity = (a, b) => b.activity - a.activity || (a.id < b.id ? -1 : 1);
const byRecent = (a, b) => rank(a) - rank(b) || byActivity(a, b);
const byTitle = (titles) => (a, b) => titles.compare(a.name, b.name) || byActivity(a, b);
const byProjectName = (titles) => (a, b) => titles.compare(a.name, b.name) || (a.id < b.id ? -1 : 1);
const byProjectActivity = (titles) => (a, b) => b.activity - a.activity || byProjectName(titles)(a, b);

// Ids that were never placed come first, in the fallback order.
function byHand(order, fallback) {
  const at = new Map(order.map((id, i) => [id, i]));
  return (a, b) => (at.get(a.id) ?? -1) - (at.get(b.id) ?? -1) || fallback(a, b);
}

// One emoji, or one glyph of a Nerd Font; its power symbols lie outside the private use area.
const HEAD = /^(\p{RGI_Emoji}|\p{Extended_Pictographic}\ufe0e?|\p{Co}|[\u23fb-\u23fe\u2b58]) [\p{Lu}\d]+: (?=\S)/v;

/** omp can head a title with an icon and a short code, as in "🎵 TUNE: Sound levels". `name` is what follows that `head`. */
export function splitTitle(title = "") {
  const [head = "", icon] = HEAD.exec(title) ?? [];
  return { head, icon, name: title.slice(head.length) };
}

/** Every chat with its status, place and levels, plus the sorted groups. `buildModel` prints it, actions read it. */
export function survey(input) {
  const { now, lang, state, sessions, win, kinds, limits, profiles } = input, { opts } = state;
  const open = openChats(input), beats = heartbeats(input), rows = new Map(), places = new Map(), groups = new Map();
  const tabs = new Map((win?.tabs ?? []).map((tab) => [tab.id, { ...tab, ...state.view.tabs[tab.id] }]));
  const pinned = new Set(state.pins), off = new Set(state.off);
  for (const key of ["#loose", "#missing"]) groups.set(key, { id: key, rows: [] });

  const placeOf = (cwd) => {
    let place = places.get(cwd);
    if (!place) {
      const path = folderPath(cwd);
      places.set(cwd, place = { kind: kinds.get(cwd) ?? "project", id: projectId(cwd), path, name: baseName(path) });
    }
    return place;
  };

  const enter = (row, tab) => {
    ({ icon: row.icon, name: row.name } = splitTitle(row.title));
    if (tab) {
      row.tab = tab.id;
      if (tab.color) row.color = tab.color;
      if (tab.locked) row.locked = true;
    }
    row.pin = pinned.has(row.id);
    row.hidden = !!state.hide[row.id] || !!state.hideProjects[row.p] || (!row.term && off.has(row.prof)) || (row.kind === "missing" && !opts.gone);
    row.nap = state.snooze[row.id];
    row.asleep = sleeps(row.nap, row.st, now, opts);
    row.listed = !row.hidden && !row.asleep;
    row.cold = opts.fxAll && opts.ice && row.st === "idle" && !row.term && !row.asleep ? reach(COLD[opts.iceAt], row.age) : 0;
    row.hot = opts.fxAll && opts.fire && row.open && !row.term && !row.cold ? reach(HEAT[opts.fireAt], row.use ?? 0) : 0;
    rows.set(row.id, row);
    groups.get(row.p ?? (row.kind === "missing" ? "#missing" : "#loose")).rows.push(row);
  };

  const addChat = (id, session, agent) => {
    const fresh = (beats.get(id) ?? []).filter(({ at }) => now - at <= LIVE_STALE), elsewhere = !agent && fresh.length > 0;
    const live = agent && (agent.file ? fresh.find(({ file }) => pathKey(file) === pathKey(agent.file)) : fresh[0]);
    const mark = agent && state.finish[id], st = status(agent, live, mark, opts);
    const activity = st === "work" ? now : Math.max(session.lastAt, mark?.at ?? 0, (agent && state.opened[id]) || 0);
    const spent = limits.spend.get(id), heat = opts.fireBy === "since" ? spent : limits.paces.get(id);
    let place = placeOf(session.cwd);
    if (place.kind === "missing" && state.folders[id]) place = placeOf(state.folders[id]);
    const row = {
      id, title: state.names[id] || live?.title || session.title || undefined,
      st, prof: session.prof, file: session.file, cwd: place.path, kind: place.kind, open: !!agent, elsewhere, activity,
      pane: agent?.pane, runs: st === "wait" || st === "work" || st === "bg" || live?.bg?.length > 0,
      age: Math.max(0, Math.floor((now - activity) / MINUTE)),
      subs: opts.subs && live?.subs > 0 ? live.subs : 0,
      line: lineOf(st, live, opts),
      gate: st === "wait" ? live?.gate : undefined,
      resume: state.resumes[id], resumeIn: st === "work" && live?.until > now ? Math.ceil((live.until - now) / MINUTE) : 0,
      acct: heat?.acct, use: heat?.use, cost: spent?.cost ?? 0, live,
    };
    if (place.kind === "missing") row.pname = place.name;
    if (place.kind === "project") {
      row.p = place.id;
      const project = groups.get(place.id);
      if (!project) groups.set(place.id, { id: place.id, name: place.name, path: place.path, rows: [], activity });
      else if (activity > project.activity) Object.assign(project, { activity, path: place.path, name: place.name });
    }
    enter(row, agent && tabs.get(agent.tab));
  };

  for (const [id, session] of sessions) addChat(id, session, open.get(id));
  for (const [id, agent] of open) {
    if (rows.has(id)) continue;
    const prof = /[\\/]profiles[\\/]([^\\/]+)[\\/]agent[\\/]/.exec(agent.file)?.[1] ?? "default";
    // omp writes the chat's file with the first answer. Until then its own folder counts, which Tern may not know yet.
    const cwd = beats.get(id)?.[0].cwd ?? agent.cwd ?? input.home;
    addChat(id, { file: agent.file, prof, cwd, title: null, lastAt: now }, agent);
  }

  // A terminal belongs to the closest project folder that holds it; it never makes a project of its own.
  const projectAround = (cwd) => {
    for (let id = projectId(cwd); ;) {
      if (groups.has(id)) return id;
      const cut = id.lastIndexOf("\\");
      if (cut < 0) return undefined;
      id = id.slice(0, cut);
    }
  };
  const taken = new Set([...open.values()].map((agent) => agent.tab));
  // The tab of an agent without a chat row, such as a second tab of a chat or a remote omp, is no plain terminal: no other row leads to it.
  const agentTabs = new Set((win?.agents ?? []).filter((agent) => agent.state !== "exited").map((agent) => agent.tab));
  for (const tab of tabs.values()) {
    if (taken.has(tab.id) || !(opts.terms || agentTabs.has(tab.id))) continue;
    const p = tab.cwd && !tab.remote ? projectAround(tab.cwd) : undefined;
    const row = {
      id: `tab:${tab.id}`, title: tab.name || tab.title || tab.program || "Terminal", st: "idle", prof: "default", term: true, what: tab.what,
      cwd: tab.cwd ?? input.home, kind: p ? "project" : "loose", open: true, elsewhere: false, activity: 0, age: 0, subs: 0, cost: 0,
    };
    if (p) row.p = p;
    enter(row, tab);
  }

  let top;
  for (const row of rows.values()) if (row.hot && (!top || row.use > top.use || (row.use === top.use && byActivity(row, top) < 0))) top = row;
  for (const row of rows.values()) if (row !== top) row.hot = Math.min(row.hot, 2);

  const projects = [...groups.values()].filter((group) => group.path);
  const twins = new Map();
  for (const { name } of projects) twins.set(fold(name), (twins.get(fold(name)) ?? 0) + 1);
  for (const project of projects) {
    if (twins.get(fold(project.name)) < 2) continue;
    const parent = baseName(project.path.slice(0, -project.name.length - 1));
    if (parent) project.name = `${parent}/${project.name}`;
  }
  const titles = alphabet(lang), lively = byProjectActivity(titles);
  projects.sort(opts.projSort === "az" ? byProjectName(titles) : opts.projSort === "manual" ? byHand(state.projects, lively) : lively);

  let total = 0;
  for (const { cost } of limits.spend.values()) total += cost;
  for (const group of groups.values()) {
    group.rows.sort(opts.chatSort === "az" ? byTitle(titles) : opts.chatSort === "manual" ? byHand(state.chats[group.id] ?? [], byRecent) : byRecent);
    group.list = group.rows.filter((row) => row.listed && !row.pin);
    group.ids = group.list.map((row) => row.id);
    if (opts.limit >= 0 && !state.view.more[group.id]) {
      const newest = new Set(group.list.filter((row) => !row.open).sort(byActivity).slice(0, opts.limit));
      group.ids = group.list.filter((row) => row.open || newest.has(row)).map((row) => row.id);
    }
    if (!group.path) continue;
    for (const row of group.rows) row.pname = group.name;
    // Only what stands under the project heats it: a pinned chat burns in its own section.
    let cost = 0;
    group.running = 0;
    for (const row of group.list) {
      cost += row.cost;
      if (row.st === "work") group.running++;
    }
    group.share = total ? Math.round(100 * cost / total) : 0;
    const burns = opts.fxAll && opts.fire && opts.fireProj && (group.running > 1 || group.list.some((row) => row.hot));
    group.blaze = burns ? Math.min(3, Math.ceil((reach([2, 3, 4], group.running) + reach([35, 55, 75], group.share)) / 2)) : 0;
  }

  const all = [...rows.values()], listed = all.filter((row) => row.listed).sort(byActivity);
  // Closing a tab ends everything in it, so every row of a tab with running work asks first.
  const working = new Set(all.filter((row) => row.open && row.runs).map((row) => row.tab));
  for (const { id, busy } of tabs.values()) if (busy) working.add(id);
  for (const { tab, state } of win?.agents ?? []) if (state !== "idle" && state !== "exited") working.add(tab);
  const always = win?.confirmClose === "always", never = win?.confirmClose === "never";
  for (const row of all) row.ask = opts.confirm && !never && row.open && (always || working.has(row.tab));
  // For the same reason a tab counts as frozen only when it holds nothing but frozen chats.
  const awake = new Set(all.filter((row) => row.open && (row.cold !== 3 || row.locked)).map((row) => row.tab));
  const chatsIn = new Map();
  for (const { tab } of open.values()) chatsIn.set(tab, (chatsIn.get(tab) ?? 0) + 1);
  for (const { id, panes } of tabs.values()) if (panes > (chatsIn.get(id) ?? 0)) awake.add(id);
  const focused = win?.focused ?? null, shown = focused === null ? [] : all.filter((row) => row.open && row.tab === focused);
  return {
    rows, groups, projects,
    profile: defaultProfile(state, profiles),
    pins: state.pins.map((id) => rows.get(id)).filter((row) => row?.listed),
    // Hidden and snoozed ones too: a chat that is open can always be found here.
    open: all.filter((row) => row.open).sort(byRecent),
    snoozed: all.filter((row) => row.asleep && !row.hidden).sort((a, b) => (a.nap.until === "reply") - (b.nap.until === "reply") || a.nap.until - b.nap.until || byActivity(a, b)),
    attention: ATTENTION.map((st) => ({ st, rows: listed.filter((row) => row.st === st) })),
    frozen: listed.filter((row) => row.cold === 3 && !awake.has(row.tab)),
    sel: shown.find((row) => row.pane === win.focusedPane) ?? shown[0],
  };
}

/** What Ctrl+1 to 9 count, from top to bottom: the pins, then the open chats and terminals that nothing folds away. */
export function numbered(view, { shut, folds }) {
  const open = (group) => group.list.filter((row) => row.open);
  return [
    ...(shut.pin ? [] : view.pins),
    ...(shut.proj ? [] : view.projects.filter((p) => folds[p.id]).flatMap(open)),
    ...(shut.loose ? [] : open(view.groups.get("#loose"))),
    ...(shut.loose || !folds["#missing"] ? [] : open(view.groups.get("#missing"))),
  ];
}

/** Tern's tab ids in the order the sidebar shows them; tabs it does not show keep their order at the end. */
export function tabOrder(view, win) {
  const ids = new Set();
  const lists = [view.pins, ...view.projects.map((p) => p.list), view.groups.get("#loose").list, view.groups.get("#missing").list];
  for (const list of lists) for (const row of list) if (row.open) ids.add(row.tab);
  for (const tab of [...win.tabs].sort((a, b) => a.pos - b.pos)) ids.add(tab.id);
  return [...ids];
}

function printChat(row, now) {
  const chat = { id: row.id, st: row.st, prof: row.prof };
  if (row.name) chat.title = row.name;
  if (row.icon) chat.icon = row.icon;
  if (row.p) chat.p = row.p;
  if (row.pname) chat.pname = row.pname;
  chat.age = row.age;
  if (row.term) chat.term = true;
  if (row.what) chat.what = row.what;
  if (row.open) chat.tab = row.tab;
  if (row.color) chat.color = row.color;
  if (row.locked) chat.locked = true;
  if (row.ask) chat.ask = true;
  if (row.subs) chat.subs = row.subs;
  if (row.line) chat.line = row.line;
  if (row.gate) chat.gate = row.gate;
  if (row.resume !== undefined) chat.resume = row.resume;
  if (row.resumeIn) chat.resumeIn = row.resumeIn;
  if (row.use) chat.use = row.use;
  if (row.acct) chat.acct = row.acct;
  if (row.hot) chat.hot = row.hot;
  if (row.cold) chat.cold = row.cold;
  if (row.pin) chat.pin = true;
  if (row.hidden) chat.hidden = true;
  if (row.asleep) chat.until = row.nap.until === "reply" ? -1 : Math.ceil((row.nap.until - now) / MINUTE);
  if (row.kind === "missing") chat.missing = true;
  return chat;
}

/** The facts of the hover card. `seen` is what `readPeek` found in the chat's file. */
function printPeek(row, seen, { now, sessions, state: { opts } }) {
  const { live, st } = row, out = { id: row.id, min: row.age };
  const [k, s] = st === "wait" ? [live?.plan ? "plan" : "ask", live?.ask] : st === "err" ? ["err", live?.err] : ["said", opts.peekSays && seen.says];
  if (s || k === "err") out.says = { k, s: s || undefined };
  if (st === "work" && seen.turnAt) out.min = Math.max(0, Math.floor((now - seen.turnAt) / MINUTE));
  if (live?.mem) Object.assign(out, { used: live.mem.used, max: live.mem.max });
  else if (seen.used) Object.assign(out, { used: seen.used, max: seen.max });
  const cost = sessions.get(row.id)?.cost;
  if (cost >= 0.005) out.cost = Math.round(cost * 100) / 100;
  if (seen.model) out.model = seen.model;
  if (seen.effort) out.effort = seen.effort;
  if (seen.tasks) out.tasks = seen.tasks;
  if (row.subs && live?.who?.length) out.who = live.who;
  return out;
}

function printAccount(account) {
  const out = {};
  for (const key of ACCOUNT) if (account[key] != null) out[key] = account[key];
  return out;
}

export function buildModel(input, view = survey(input)) {
  const { state, now, limits } = input, chats = {};
  const refer = (ids) => {
    for (const id of ids) chats[id] ??= printChat(view.rows.get(id), now);
    return ids;
  };
  const idsOf = (rows) => refer(rows.map((row) => row.id));
  const section = (id) => state.heights[id] ? { shut: !!state.shut[id], h: state.heights[id] } : { shut: !!state.shut[id] };
  const counted = (group) => ({ ids: refer(group.ids), more: group.list.length - group.ids.length });

  const counts = new Map();
  for (const { prof } of input.sessions.values()) counts.set(prof, (counts.get(prof) ?? 0) + 1);
  const acct = limits.uses.get(view.profile);
  const model = {
    rev: 0, motion: input.motion, status: input.status,
    opts: { ...state.opts }, profile: view.profile,
    tern: input.win?.tern ?? { theme: "", font: "", size: 14, width: 0 },
    profiles: input.profiles.map(({ id }) => {
      const profile = { id, chats: counts.get(id) ?? 0, shown: !state.off.includes(id) };
      if (limits.uses.has(id)) profile.acct = limits.uses.get(id);
      return profile;
    }),
    accounts: limits.accounts.map(printAccount),
  };
  if (acct) model.acct = acct;
  if (view.sel) model.sel = refer([view.sel.id])[0];
  model.chats = chats;
  model.pins = idsOf(view.pins);
  model.open = idsOf(view.open);
  model.projects = view.projects.filter((p) => !state.hideProjects[p.id] && p.rows.some((row) => !row.hidden)).map((p) => {
    const sum = { wait: 0, err: 0, done: 0, work: 0 };
    for (const { st } of p.list) if (st in sum) sum[st]++;
    const project = { id: p.id, name: p.name, path: p.path, open: !!state.folds[p.id], ...counted(p), sum, blaze: p.blaze, running: p.running, share: p.share };
    if (state.resumes[p.id] !== undefined) project.resume = state.resumes[p.id];
    return project;
  });
  const missing = view.groups.get("#missing");
  model.loose = counted(view.groups.get("#loose"));
  model.missing = { ...counted(missing), total: missing.list.length, open: !!state.folds["#missing"] };
  model.snoozed = { ids: idsOf(view.snoozed), total: view.snoozed.length, open: !!state.folds["#snoozed"] };
  model.sections = { pin: section("pin"), proj: section("proj"), loose: section("loose") };
  model.attention = {
    count: view.attention[0].rows.length,
    groups: view.attention.filter((group) => group.rows.length).map(({ st, rows }) => ({ st, ids: idsOf(rows) })),
  };
  const need = view.attention[0].rows.find((row) => row !== view.sel);
  if (need) {
    model.need = need.id;
    // Tern has a card for every waiting pane but the one on screen. With just one, that card is for this chat.
    const asking = input.win.agents.filter((agent) => agent.state === "waiting_input" && agent.pane !== input.win.focusedPane);
    if (asking.length === 1 && asking[0].pane === need.pane) model.lone = true;
  }
  const { q } = state.view;
  if (q) {
    const wanted = fold(q), hits = [...view.rows.values()].filter((row) => fold(`${row.title ?? ""} ${row.pname ?? ""}`).includes(wanted)).sort(byRecent);
    model.search = { q, ids: idsOf(hits.slice(0, SEARCH_CAP)), total: hits.length };
  }
  const peeked = input.peek && view.rows.get(input.peek.id);
  if (peeked) {
    refer([peeked.id]);
    model.peek = printPeek(peeked, input.peek.seen, input);
  }
  model.frozen = view.frozen.length;
  model.hidden = {
    chats: Object.keys(state.hide).filter((id) => view.rows.has(id)).length,
    projects: Object.keys(state.hideProjects).filter((id) => view.groups.has(id)).length,
  };
  return model;
}
