// yan-bridge: managed by the Yan plugin for Tern; its installer replaces this file.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const POLL_MS = 1_000;
const HEARTBEAT_MS = 30_000;
const TEXT_MAX = 200;
const MASK_MAX = 2000;
const LABEL_MAX = 60;
/** Longest approval with buttons in the sidebar, in characters and lines. */
const GATE_MAX = 240;
const GATE_LINES = 6;
/**
 * Tools whose approval text can hold the whole call, with the arguments it holds or that change nothing about what runs.
 * omp's text leaves out the others, such as `name` of `bash`, which replaces a running service, or the change of an `edit`.
 */
const GATE_ARGS = new Map([
  ["bash", ["command", "i", "timeout", "pty", "notify"]],
  ["eval", ["language", "code", "i", "title", "timeout"]],
  ["write", ["path", "content", "i"]],
]);
/** Any other colon makes a path mean more than a file: a database row, an archive member, an address of omp. */
const FILE_PATH = /^(?:[A-Za-z]:)?[^:]*$/;
/**
 * What a reader cannot see as it is: control and invisible characters, odd blanks, and letters written from right to left,
 * which change the order of what stands around them.
 */
const HIDES =
  /[^\P{C}\n\t]|[^\S \n\t]|[\p{DI}\u2800]|[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFE\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
/** Shorter waits before a retry are not worth telling. */
const WAIT_MIN = 60_000;

/** Emails and account ids that providers quote in their error messages. */
const PRIVATE =
  /[^\s@"'<>()]+@[^\s@"'<>()]+\.[a-z]{2,}|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b(?:org|acct|user)[-_](?=[\w-]*\d)[\w-]{8,}/gi;

/**
 * Keys and passwords: the value of an Authorization or Cookie header, after `Bearer`, after a name such as `…KEY=`,
 * `"password":` or `--token`, in a URL or `-u name:…`, after the one-letter password flag of tools that have one, and keys known
 * by their prefix. Outside a header "Basic" is mostly a word, so there the value needs a digit or `=`. A colon after a
 * plain "key" or "token" is mostly a sentence, so that needs a quote or a hyphenated name.
 */
const SECRET = new RegExp(
  [
    /(?<=\b(?:Authorization|Cookie)["']?\s*:\s*["']?(?:(?:Bearer|Basic|Digest|token)\s+)?)(?!(?:Bearer|Basic|Digest|token)\s)[^\s"'][^"']*/,
    /(?<=\b(?:Bearer|Basic)\s+)(?=[\w.+/~-]*[\d=])[\w.+/=~-]{8,}/,
    /(?<=(?:NAME)\\?["']?\s*=\s*\\?|(?:NAME)\\?["']\s*:\s*\\?|(?:-(?:key|token)|secret|passw(?:or)?d|passphrase)\s*:\s*|\s--?[\w-]*(?:NAME|\bpass|\bpwd)\s+)VALUE/,
    /(?<=:\/\/[^\s:/@]*:)[^\s/@]+(?=@)/,
    /(?<=\s(?:-u|--user|--proxy-user)[\s=]*["']?[^\s:"']+:)[^\s"']+/,
    /(?<=\b(?:mysql\w*|mariadb[\w-]*|mongo\w*|sshpass|(?:docker|podman|helm|az)\s+login)\b[^|;&]*\s-p\s*|\bredis-cli\b[^|;&]*\s-a\s*)VALUE/,
    /\b(?:sk|pk|rk|gh[opsu]|github_pat|glpat|xox[a-z]|hf|npm)[-_](?=[\w-]*\d)[\w-]{8,}/,
    /\b(?:AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{10,}(?:\.[\w-]*)*)/,
  ]
    .map(part => part.source)
    .join("|")
    .replaceAll("NAME", "key|token|secret|passw(?:or)?d|passphrase|[_-](?:pass|pwd)")
    .replaceAll("VALUE", `(?:"[^"]*"?|'[^']*'?|[^\\s"';&|\\\\][^\\s"';&|]*)`),
  "gi",
);

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

/** The payload of omp's `task:subagent:lifecycle` channel, as far as it is read here. */
interface SubagentRun {
  id: string;
  status: "started" | "completed" | "failed" | "aborted";
  parentToolCallId?: string;
  detached?: boolean;
}

function bridgeDir(): string {
  return (
    process.env.YAN_BRIDGE_DIR || join(process.env.YAN_OMP_HOME || join(homedir(), ".omp"), "yan")
  );
}

/** One line of at most `max` characters. */
function cut(text: string, max: number): string {
  const line = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (line.length <= max) return line;
  // The cut must not leave half of a surrogate pair behind.
  return `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** The first words of a text. Masking looks back from every match, so its time grows with the square of the length. */
function start(text: string): string {
  const line = cut(text, MASK_MAX);
  // Half a key may no longer look like one.
  return line.length >= MASK_MAX - 1 && line.endsWith("…") ? line.replace(/ \S*$/, "") : line;
}

/** One line for the sidebar, without secrets and at most `max` characters long. */
export function oneLine(text: string, max: number): string {
  return cut(start(text).replace(SECRET, "…"), max);
}

/** An approval's text if the sidebar can show all of it as it is: short, nothing masked, nothing that hides. */
function shownWhole(text: string): string | undefined {
  const raw = text.replace(/\r\n?/g, "\n");
  const all = raw.trim();
  const fits = all.length <= GATE_MAX && all.split("\n").length <= GATE_LINES;
  return all && fits && !HIDES.test(raw) && all.replace(SECRET, "…") === all ? all : undefined;
}

/** Whether omp's approval text leaves out nothing that this call sets. */
function toldWhole(toolName: string, args: Record<string, unknown> = {}): boolean {
  const told = GATE_ARGS.get(toolName);
  if (!told || !Object.entries(args).every(([key, value]) => !value || told.includes(key))) return false;
  return toolName !== "write" || FILE_PATH.test(String(args.path));
}

function plainText(html: string): string {
  const text = html
    .replace(/<\/?(?:a|b|code|em|i|kbd|mark|s|small|span|strong|sub|sup|u)\b[^>]*>/gi, "")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (entity, hex, decimal, name) => {
      if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : entity;
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    });
  return oneLine(text, TEXT_MAX);
}

/** The question an `ask` form puts first: its legend, else its first paragraph, else all of its text. */
function questionText(args: unknown): string {
  const html = String((args as { html?: unknown } | undefined)?.html ?? "").replace(
    /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/gi,
    "",
  );
  const legend = /<legend\b[^>]*>([\s\S]*?)<\/legend>/i.exec(html)?.[1] ?? "";
  // HTML allows a paragraph without its end tag: the next block closes it.
  const paragraph =
    /<p\b[^>]*>([\s\S]*?)(?=<\/?(?:p|div|fieldset|form|h[1-6]|input|label|ol|pre|select|table|textarea|ul)\b|$)/i.exec(
      html,
    )?.[1] ?? "";
  return plainText(legend) || plainText(paragraph) || plainText(html);
}

/** The core's id of a folder; must match `projectId` in core/sessions.mjs, which is not installed next to this file. */
function projectId(cwd: string): string {
  return cwd
    .replaceAll("/", "\\")
    .replace(/(?<=[^\\:])\\+$/, "")
    .toLowerCase();
}

/** What omp calls the providers of accounts, for the list of limits. */
async function nameProviders(path: string): Promise<void> {
  const { getOAuthProviders } = await import("@oh-my-pi/pi-ai");
  const text = JSON.stringify(Object.fromEntries(getOAuthProviders().map(({ id, name }) => [id, name])));
  if ((await readFile(path, "utf8").catch(() => "")) !== text) await replaceFile(path, text);
}

async function replaceFile(path: string, text: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temp, text);
  await rename(temp, path);
}

export default function yanBridge(pi: ExtensionAPI): void {
  const dir = bridgeDir();
  const livePath = (session: string) => join(dir, "live", `${session}.json`);

  /** Set only while this instance serves an interactive top-level session. */
  let omp: ExtensionContext | undefined;
  let stopWatching: (() => void) | undefined;

  let id: string | undefined;
  let running = false;
  let err: string | undefined;
  let done: string | undefined;
  let review: { id: string; title: string } | undefined;
  /** Running tool calls in batch order; an `ask` call carries its question. */
  const tools = new Map<string, { ask?: string; told?: string }>();
  /** Subagents a tool call waits for, by agent id, with that call's id. */
  const inline = new Map<string, string>();

  let written: string | undefined;
  let writtenAt = 0;
  let renaming = false;

  /** When omp goes on by itself after a limit. */
  let until: number | undefined;
  /** Length of that whole wait in ms. */
  let waits = 0;
  /** The chat stands at a usage limit: its last turn ended there, or the sidebar ended its wait. */
  let limited = false;
  let isLimit: (failure: { errorId?: number; errorMessage?: string }) => boolean = () => false;
  /** The user has just turned it on for this stopped chat, which goes on as soon as omp is idle. */
  let owed = false;
  /** omp has just begun a wait, whose setting may have been turned off meanwhile. */
  let begun = false;
  /** The chat with its folder, and the sidebar's choices, that omp has. */
  let applied: { where: string; text: string } | undefined;
  /** The sidebar's choice covers omp's own setting. */
  let covered = false;
  let queue: Promise<void> = Promise.resolve();

  // Not a static import: an omp without this module would refuse the whole extension.
  import("@oh-my-pi/pi-ai/error").then(({ Flag, is, isUsageLimit }) => {
    isLimit = ({ errorId, errorMessage }) => (errorId === undefined ? isUsageLimit(errorMessage) : is(errorId, Flag.UsageLimit));
  }, () => {});

  /** Runs file work in order; a failed write is due again at the next poll. */
  function enqueue(work: () => Promise<void>): void {
    queue = queue.then(work).catch(() => {
      written = undefined;
    });
  }

  function reset(): void {
    running = false;
    err = done = review = until = undefined;
    limited = owed = begun = false;
    tools.clear();
    inline.clear();
  }

  function retire(): void {
    if (!id) return;
    const path = livePath(id);
    id = undefined;
    enqueue(() => rm(path, { force: true }));
  }

  /** What omp waits for. `gate` is there if the sidebar may answer it; its `s` is the whole text of a tool call. */
  function openQuestion(ctx: ExtensionContext): { text: string; gate?: { id: string; s?: string } } | undefined {
    // `ask` opens its form once every earlier call of its batch has ended.
    const [first] = tools.values();
    if (first?.ask !== undefined) return { text: first.ask };
    // Polled: handlers for `tool_approval_*`, `tool_call` or `tool_result` turn off omp's early task launches.
    const [approval] = ctx.getPendingToolApprovals();
    if (approval) {
      // The name too: what runs inside an `eval` cell may ask under the id of that cell.
      const told = tools.get(approval.toolCallId)?.told === approval.toolName;
      const s = approval.answerable && told ? shownWhole(approval.prompt.full) : undefined;
      return {
        text: oneLine(approval.prompt.compact.replace(/\n+/g, " · "), TEXT_MAX),
        gate: s === undefined ? undefined : { id: approval.approvalId, s },
      };
    }
    // Older versions of omp tell about a plan but take no answer from outside.
    return review && { text: review.title, gate: ctx.resolvePlanReview ? { id: review.id } : undefined };
  }

  function report(ctx: ExtensionContext): void {
    const file = ctx.sessionManager.getSessionFile();
    if (!id || !file) return;

    /** The running subagents by name. */
    const who: string[] = [];
    const bg: { id: string; label: string }[] = [];
    for (const job of ctx.getAsyncJobSnapshot()?.running ?? []) {
      if (job.type === "task") who.push(cut(job.agentId ?? job.id, LABEL_MAX));
      else if (job.type === "bash") bg.push({ id: job.id, label: oneLine(job.command ?? job.label, LABEL_MAX) });
    }
    for (const [agent, call] of inline) if (tools.has(call)) who.push(cut(agent, LABEL_MAX));
    const subs = who.length;

    const use = ctx.getContextUsage?.();
    const max = use?.contextWindow ?? 0;
    // In steps of 1%, so that a growing chat is not written out every second.
    const mem = max > 0 ? { used: Math.round((Math.round(((use?.tokens ?? 0) / max) * 100) * max) / 100), max } : undefined;

    const open = openQuestion(ctx);
    const ask = open?.text;
    const state = {
      v: 1,
      id,
      file,
      cwd: ctx.sessionManager.getCwd(),
      pid: process.pid,
      turn: ask !== undefined ? "waiting" : running || subs > 0 ? "working" : "idle",
      ask,
      plan: (review !== undefined && ask === review.title) || undefined,
      gate: open?.gate,
      subs,
      who,
      mem,
      bg,
      err,
      done,
      until,
      title: cut(pi.getSessionName() ?? "", TEXT_MAX) || undefined,
    };
    const text = JSON.stringify(state);
    const now = Date.now();
    if (text === written && now - writtenAt < HEARTBEAT_MS) return;
    written = text;
    writtenAt = now;
    const path = livePath(id);
    enqueue(() => replaceFile(path, JSON.stringify({ ...state, at: now })));
  }

  /** Takes over what an event changed and reports it. A failure here must never reach omp. */
  function update(change?: () => void): void {
    if (!omp) return;
    try {
      const session = omp.sessionManager.getSessionId();
      // The id comes from the chat file and names files here, so a chat whose id holds a path is not reported.
      const current = /^[\w-]+$/.test(session) ? session : undefined;
      if (current !== id) {
        retire();
        reset();
        id = current;
      }
      change?.();
      report(omp);
    } catch {}
  }

  async function applyRename(): Promise<void> {
    if (!id || renaming) return;
    renaming = true;
    const target = id;
    const path = join(dir, "cmd", `${target}.json`);
    try {
      const text = await readFile(path, "utf8");
      const title: unknown = JSON.parse(text).rename;
      if (id !== target) return;
      if (typeof title === "string" && title.trim()) await pi.setSessionName(title);
      // A newer command may have replaced the applied one meanwhile.
      if ((await readFile(path, "utf8")) === text) await rm(path);
      update();
    } catch {
      // No command, or one that cannot be read yet: the next poll looks again.
    } finally {
      renaming = false;
    }
  }

  /** Gives omp the user's yes or no from the sidebar, if omp still waits for exactly that request. */
  async function applyAnswer(): Promise<void> {
    const target = id;
    if (!target) return;
    const path = join(dir, "cmd", `${target}.answer.json`);
    const { gate, yes } = JSON.parse(await readFile(path, "utf8"));
    // Gone before it is used, so that it counts once.
    await rm(path);
    if (!omp || id !== target) return;
    const open = openQuestion(omp)?.gate;
    if (!open || open.id !== gate) return;
    if (open.s !== undefined) omp.resolveToolApproval(gate, yes === true ? "once" : "deny");
    else if (yes === true) omp.resolvePlanReview(gate, "execute");
    update();
  }

  /** Passes on whether this chat waits for its limit: omp's own `retry.waitForUsageReset`, for this process only. */
  async function applyResume(): Promise<void> {
    const text = await readFile(join(dir, "resume.json"), "utf8");
    const { lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry");
    const setting = lookup("retry.waitForUsageReset");
    if (!omp || !id || !setting) return;
    const { settings } = pi.pi;
    // The context's own `cwd` stays what it was at the start; a chat can move to another folder.
    const folder = projectId(omp.sessionManager.getCwd());
    const where = `${id} ${folder}`;
    let ended = begun;
    begun = false;
    if (where !== applied?.where || text !== applied.text) {
      const { on, own } = JSON.parse(text);
      const moved = applied !== undefined && where !== applied.where;
      applied = { where, text };
      const wait: boolean | undefined = own[id] ?? own[folder] ?? (on || undefined);
      const before = setting.get(settings);
      if (wait !== undefined) setting.override(settings, wait);
      else if (covered) setting.clearOverride(settings);
      covered = wait !== undefined;
      const after = setting.get(settings);
      if (before && !after) ended = true;
      // Only the user's own choice makes a stopped chat go on, never a move to another folder.
      if (before !== after) owed = after && limited && !moved;
    }
    // Up to this ceiling omp waits without the setting too; 0 means that it has none.
    const ceiling = lookup("retry.maxDelayMs")?.get(settings);
    if (ended && !setting.get(settings) && until && ceiling && waits > ceiling) {
      limited = true;
      omp.abort();
    } else if (owed && omp.isIdle()) {
      // omp meets the limit once more and waits this time.
      limited = owed = false;
      pi.sendUserMessage("Continue.");
    }
  }

  function poll(): void {
    update();
    void applyRename();
    applyAnswer().catch(() => {});
    applyResume().catch(() => {});
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || ctx.agent.kind !== "main") return;
    if (!omp) {
      omp = ctx;
      const timer = ctx.setInterval(poll, POLL_MS);
      const unsubscribe = pi.events.on("task:subagent:lifecycle", data => {
        const run = data as SubagentRun;
        update(() => {
          if (run.status !== "started") inline.delete(run.id);
          // Detached runs are listed as jobs.
          else if (!run.detached && run.parentToolCallId) inline.set(run.id, run.parentToolCallId);
        });
      });
      stopWatching = () => {
        ctx.clearTimer(timer);
        unsubscribe();
      };
      // Without the names the list shows the providers' ids.
      nameProviders(join(dir, "providers.json")).catch(() => {});
    }
    update(() => {
      running = !ctx.isIdle();
    });
    void applyRename();
  });

  pi.on("session_switch", () => {
    update(reset);
    void applyRename();
  });
  pi.on("session_branch", () => {
    update(reset);
    void applyRename();
  });

  pi.on("session_shutdown", () => {
    if (!omp) return;
    stopWatching?.();
    omp = undefined;
    retire();
    reset();
    return queue;
  });

  pi.on("agent_start", () =>
    update(() => {
      running = true;
      limited = owed = false;
      err = done = until = undefined;
      tools.clear();
      inline.clear();
    }),
  );

  pi.on("agent_end", event => {
    // omp goes on by itself (a retry, a compaction); a wait for background work does count as an end.
    if (event.willContinue && !event.awaitingAsyncWork) return;
    update(() => {
      running = false;
      err = done = until = undefined;
      tools.clear();
      const last = event.messages.findLast(message => message.role === "assistant");
      if (!last || last.stopReason === "aborted") return;
      if (last.stopReason === "error") {
        limited = isLimit(last);
        err = oneLine(start(last.errorMessage ?? "").replace(PRIVATE, "…"), TEXT_MAX);
        return;
      }
      const answer = last.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
      done = oneLine(/\S.*/.exec(answer)?.[0] ?? "", TEXT_MAX) || undefined;
    });
  });

  pi.on("auto_retry_start", event =>
    update(() => {
      waits = event.delayMs;
      until = waits >= WAIT_MIN && isLimit(event) ? Date.now() + waits : undefined;
      begun = until !== undefined;
    }),
  );
  pi.on("auto_retry_end", () =>
    update(() => {
      until = undefined;
    }),
  );

  pi.on("tool_execution_start", event =>
    update(() => {
      tools.set(event.toolCallId, {
        ask: event.toolName === "ask" ? questionText(event.args) : undefined,
        told: toldWhole(event.toolName, event.args) ? event.toolName : undefined,
      });
    }),
  );
  pi.on("tool_execution_end", event =>
    update(() => {
      tools.delete(event.toolCallId);
    }),
  );

  pi.on("plan_review_requested", event =>
    update(() => {
      review = { id: event.reviewId, title: oneLine(event.title, TEXT_MAX) };
    }),
  );
  pi.on("plan_review_resolved", event =>
    update(() => {
      if (review?.id === event.reviewId) review = undefined;
    }),
  );
}
