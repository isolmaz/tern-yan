import { readdirSync, statSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

const DAY = 86_400_000;
/** The longest limit window is a month. */
const SPEND_KEPT = 31 * DAY;
const SAVE_EVERY = 5 * 60_000;
const CHUNK = 1 << 20;
const TAIL = 1 << 16;
const HEAD = 1 << 12;
/** How much of a transcript's end the hover card is read from; the second size only when the first holds no answer. */
const PEEKS = [1 << 20, 1 << 23];
const EXT = ".jsonl";
const CACHE_VERSION = 5;

const TYPE = /^\{"type":"(\w+)"/;
const ROLE = /"message":\{"role":"(\w+)"/;
const USEFUL = new Set(["session", "title_change", "message", "model_usage"]);

const textOf = (value) => (typeof value === "string" ? value : undefined);
const countOf = (value) => (Number.isFinite(value) && value > 0 ? value : undefined);

/** `default` plus every named profile that has an agent folder. */
export function profileRoots(ompHome) {
	const roots = [{ id: "default", dir: join(ompHome, "agent") }];
	let names;
	try {
		names = readdirSync(join(ompHome, "profiles")).sort();
	} catch (error) {
		if (!error.syscall) throw error;
		return roots;
	}
	for (const id of names) {
		const dir = join(ompHome, "profiles", id, "agent");
		if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) roots.push({ id, dir });
	}
	return roots;
}

/** Lower-cased path with `\` separators and no trailing one (a drive root keeps it). */
export function projectId(cwd) {
	return cwd
		.replaceAll("/", "\\")
		.replace(/(?<=[^\\:])\\+$/, "")
		.toLowerCase();
}

export function folderKind(cwd, { home, exists }) {
	const id = projectId(cwd);
	const homeId = projectId(home);
	if (id === homeId || ["desktop", "documents", "downloads"].some((name) => id === `${homeId}\\${name}`)) return "loose";
	if (id.split("\\").some((part) => part === "temp" || part === "tmp")) return "loose";
	return exists(cwd) ? "project" : "missing";
}

/** Runs file work; a file that vanished or is locked gives undefined, so the next pass tries again. */
async function attempt(work) {
	try {
		return await work();
	} catch (error) {
		if (!error.syscall) throw error;
		return undefined;
	}
}

async function withFile(file, work) {
	const handle = await open(file);
	try {
		return await work(handle);
	} finally {
		await handle.close();
	}
}

function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

const isTranscript = (entry) => entry.isFile() && entry.name.endsWith(EXT);

const differs = (track, stats) =>
	!track || track.size !== stats.size || track.mtime !== stats.mtimeMs || track.ino !== stats.ino;

/**
 * Calls `visit` with every complete line in [start, end) and returns the offset after the last one.
 * A line is only valid during the call: its bytes belong to the reused read buffer.
 */
async function eachLine(handle, start, end, visit) {
	const chunk = Buffer.allocUnsafe(Math.min(CHUNK, end - start));
	let position = start;
	let consumed = start;
	let parts = [];
	while (position < end) {
		const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, end - position), position);
		if (bytesRead === 0) break;
		const data = chunk.subarray(0, bytesRead);
		let from = 0;
		for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, from)) {
			const piece = data.subarray(from, at);
			if (parts.length > 0) {
				parts.push(piece);
				visit(Buffer.concat(parts));
				parts = [];
			} else {
				visit(piece);
			}
			from = at + 1;
			consumed = position + from;
		}
		if (from < bytesRead) parts.push(Buffer.from(data.subarray(from)));
		position += bytesRead;
	}
	return consumed;
}

/** Tool results and custom records are most of a file's bytes; their first bytes are enough to skip them. */
function parseUseful(line) {
	const start = line.toString("latin1", 0, 256);
	const type = TYPE.exec(start)?.[1];
	if (type && !USEFUL.has(type)) return null;
	if (type === "message") {
		const role = ROLE.exec(start)?.[1];
		if (role && role !== "user" && role !== "assistant") return null;
	}
	return parseJson(line.toString());
}

function take(record, track, cutoff, since) {
	const at = Date.parse(record?.timestamp);
	let billed;
	switch (record?.type) {
		case "session":
			if (record.parentSession) track.since = at;
			return;
		case "title_change":
			track.title = textOf(record.title);
			return;
		case "model_usage":
			billed = record;
			break;
		case "message":
			if (record.message?.role !== "user" && record.message?.role !== "assistant") return;
			if (at > track.lastAt) track.lastAt = at;
			billed = record.message;
			break;
		default:
			return;
	}
	const cost = billed.usage?.cost?.total;
	if (!(cost > 0 && at >= Math.max(since, track.since))) return;
	if (track.cost !== null) track.cost += cost;
	if (at >= cutoff) {
		const entry = { at, provider: billed.provider, cost };
		// omp's own small calls (titles, stop checks) cost money but do not show which provider the chat runs on.
		if (record.type === "model_usage") entry.background = true;
		track.spend.push(entry);
	}
}

/** How far the plan of a todo record is; undefined for one without tasks. */
function tasksOf(phases) {
	const tasks = phases
		.flatMap((phase) => phase?.tasks ?? [])
		.filter((task) => task && task.status !== "abandoned");
	if (tasks.length === 0) return undefined;
	return {
		done: tasks.filter((task) => task.status === "completed").length,
		total: tasks.length,
		now: textOf(tasks.find((task) => task.status === "in_progress")?.content),
	};
}

function notice(line, seen) {
	const start = line.toString("latin1", 0, 512);
	const type = TYPE.exec(start)?.[1];
	if (type === "compaction") seen.used = countOf(parseJson(line.toString())?.tokensAfter) ?? seen.used;
	if (type !== "message") return;
	const role = ROLE.exec(start)?.[1];
	if (role === "toolResult" && start.includes('"toolName":"todo"')) {
		const phases = parseJson(line.toString())?.message?.details?.phases;
		if (Array.isArray(phases)) seen.tasks = tasksOf(phases);
	}
	if (role !== "user" && role !== "assistant") return;
	const { timestamp, message } = parseJson(line.toString()) ?? {};
	if (role === "user") {
		// What the user adds while omp works does not start a new turn.
		if (message && !message.steering) seen.turnAt = Date.parse(timestamp);
		return;
	}
	const blocks = Array.isArray(message?.content) ? message.content : [];
	const says = blocks.map((block) => (block?.type === "text" ? block.text : "")).join("\n").trim();
	if (says) seen.says = says;
	seen.provider = textOf(message?.provider) ?? seen.provider;
	seen.model = textOf(message?.model) ?? seen.model;
	seen.effort = textOf(message?.requestControls?.effort?.topLevel);
	seen.used = countOf(message?.usage?.totalTokens) ?? seen.used;
}

/** What the end of a transcript tells about its chat: last answer, model, tokens in use, start of the turn and tasks. */
export function readPeek(file) {
	return withFile(file, async (handle) => {
		const { size } = await handle.stat();
		for (const span of PEEKS) {
			const start = Math.max(0, size - span);
			const seen = {};
			await eachLine(handle, start, size, (line) => notice(line, seen));
			if (start === 0 || span === PEEKS.at(-1) || (seen.says && seen.turnAt)) return seen;
		}
	});
}

/** Title slot and session header; null when the file does not start with them or the header names no chat or folder. */
function readHead(file, size) {
	return withFile(file, async (handle) => {
		for (let length = HEAD; ; length *= 8) {
			const records = [];
			await eachLine(handle, 0, Math.min(length, size), (line) => {
				if (records.length < 2) records.push(parseJson(line.toString()));
			});
			const slot = records[0]?.type === "title" ? records.shift() : null;
			const header = records[0];
			if (header?.type === "session") {
				if (typeof header.id !== "string" || typeof header.cwd !== "string") return null;
				// The id names files of the omp part, so it must not hold a path.
				if (!/^[\w-]+$/.test(header.id)) return null;
				return {
					id: header.id,
					cwd: header.cwd,
					slotTitle: textOf(slot?.title),
					// omp cuts a title to fit the slot. A character takes up to 6 bytes there, so a cut leaves less room than that.
					slotCut: slot?.pad?.length < 6,
					headerTitle: textOf(header.title),
					// A forked chat starts with copies of its parent's records, which the parent already counts.
					since: header.parentSession ? Date.parse(header.timestamp) : 0,
				};
			}
			if (records.length > 0 || length >= size) return null;
		}
	});
}

/**
 * Reads what a transcript gained since `track` and returns the new track. `track` itself stays as it is,
 * so a read that fails half way counts nothing twice.
 * A file last written before `cutoff` has no spending to report: only its tail is read, for the last message,
 * and not even that when it was last written before `knownAt`. What it cost in all stays unknown (null) until it is
 * read as a `whole`, or written again.
 */
async function advance(file, track, stats, { cutoff, since, knownAt, whole }) {
	const restart = !track || track.cost === null || track.ino !== stats.ino || stats.size < track.size;
	const cold = restart && !whole && stats.mtimeMs < cutoff;
	const next = {
		ino: stats.ino,
		size: stats.size,
		mtime: stats.mtimeMs,
		offset: restart ? 0 : track.offset,
		lastAt: restart ? 0 : track.lastAt,
		title: restart ? null : track.title,
		since: restart ? 0 : track.since,
		cost: cold ? null : restart ? 0 : track.cost,
		spend: [],
	};
	if (cold && stats.mtimeMs <= knownAt) {
		next.offset = stats.size;
		return next;
	}
	const visit = (line) => take(parseUseful(line), next, cutoff, since);
	await withFile(file, async (handle) => {
		if (!cold) {
			next.offset = await eachLine(handle, next.offset, stats.size, visit);
			return;
		}
		for (let length = TAIL; ; length *= 8) {
			const start = Math.max(0, stats.size - length);
			next.offset = await eachLine(handle, start, stats.size, visit);
			if (next.lastAt > 0 || start === 0) return;
		}
	});
	if (!restart) next.spend = next.spend.length > 0 ? track.spend.concat(next.spend) : track.spend;
	return next;
}

/** A `title_change` record holds the whole title of which the slot may have only the start. */
function titleOf({ slotTitle, slotCut, headerTitle }, changed) {
	if (slotCut && `${changed}`.startsWith(slotTitle)) return changed;
	return slotTitle || changed || headerTitle || null;
}

async function readChat(file, prof, known, stats, cutoff) {
	const head = await readHead(file, stats.size);
	if (!head && !known) {
		return { file, prof, id: null, main: { ino: stats.ino, size: stats.size, mtime: stats.mtimeMs } };
	}
	const { id, cwd, since } = head ?? known;
	const main = await advance(file, known?.main, stats, { cutoff, since, knownAt: 0 });
	return {
		file,
		prof,
		id,
		cwd,
		since,
		title: head ? titleOf(head, main.title) : known.title,
		main,
		subs: known?.subs ?? {},
		activeAt: Math.max(known?.activeAt ?? 0, stats.mtimeMs),
	};
}

/** Updates the chat's subagent tracks; true when one changed. A deleted transcript keeps what it spent. */
async function readSubagents(chat, cutoff) {
	const dir = chat.file.slice(0, -EXT.length);
	const entries = await attempt(() => readdir(dir, { recursive: true, withFileTypes: true }));
	if (!entries) return false;
	const found = await Promise.all(
		entries.filter(isTranscript).map(async (entry) => {
			const file = join(entry.parentPath, entry.name);
			return { file, stats: await attempt(() => stat(file)) };
		}),
	);
	let changed = false;
	const whole = chat.main.cost !== null;
	for (const { file, stats } of found) {
		const name = relative(dir, file), known = chat.subs[name];
		if (!stats || !(differs(known, stats) || (whole && known.cost === null))) continue;
		const track = await attempt(() =>
			advance(file, known, stats, { cutoff, since: chat.since, knownAt: chat.main.lastAt, whole }),
		);
		if (!track) continue;
		chat.subs[name] = track;
		chat.activeAt = Math.max(chat.activeAt, stats.mtimeMs);
		changed = true;
	}
	return changed;
}

/** Every session file with its stats, and the folders that exist but could not be listed this time. */
async function listSessions(roots) {
	const files = [];
	const blocked = [];
	const list = async (dir) => {
		try {
			return await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if (!error.syscall) throw error;
			if (error.code !== "ENOENT") blocked.push(dir + sep);
			return [];
		}
	};
	await Promise.all(
		roots.map(async ({ id: prof, dir }) => {
			const root = join(dir, "sessions");
			const folders = (await list(root)).filter((entry) => entry.isDirectory());
			await Promise.all(
				folders.map(async (folder) => {
					const path = join(root, folder.name);
					const entries = await list(path);
					const nested = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
					await Promise.all(
						entries.filter(isTranscript).map(async (entry) => {
							const file = join(path, entry.name);
							const stats = await attempt(() => stat(file));
							files.push({ file, prof, stats, nested: nested.has(basename(file, EXT)) });
						}),
					);
				}),
			);
		}),
	);
	return { files, blocked };
}

const tracksOf = (chat) => (chat.id === null ? [] : [chat.main, ...Object.values(chat.subs)]);

/**
 * All omp chats of all profiles. `sessions` is live: refresh() adds, removes and replaces its entries,
 * and a Session object never changes once it is in there.
 */
export class SessionIndex {
	sessions = new Map();
	#ompHome;
	#cacheFile;
	#chats = null;
	#running = null;
	#unsaved = false;
	#savedAt = Number.NEGATIVE_INFINITY;

	constructor({ ompHome, cacheFile }) {
		this.#ompHome = ompHome;
		this.#cacheFile = cacheFile;
	}

	/** Resolves to true when `sessions` changed. A call during a running pass joins that pass. */
	refresh(now) {
		this.#running ??= this.#pass(now).finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #pass(now) {
		let changed = this.#chats === null && (await this.#load());
		const cutoff = now - SPEND_KEPT;
		const { files, blocked } = await listSessions(profileRoots(this.#ompHome));
		const present = new Set();
		for (const { file, prof, stats, nested } of files) {
			present.add(file);
			if (!stats) continue;
			let chat = this.#chats.get(file);
			const written = differs(chat?.main, stats);
			if (written) {
				const known = chat?.id ? chat : null;
				chat = await attempt(() => readChat(file, prof, known, stats, cutoff));
				if (!chat) continue;
				this.#chats.set(file, chat);
				this.#unsaved = true;
			}
			if (chat.id === null) continue;
			// Subagents only write while their chat is in use, so quiet chats cost one stat.
			const look = nested && (written || now - chat.activeAt < DAY);
			const subsWritten = look && (await readSubagents(chat, cutoff));
			if (subsWritten) this.#unsaved = true;
			if ((written || subsWritten) && this.#publish(chat)) changed = true;
		}
		for (const chat of this.#chats.values()) {
			if (present.has(chat.file) || blocked.some((dir) => chat.file.startsWith(dir))) continue;
			this.#chats.delete(chat.file);
			this.#unsaved = true;
			if (this.sessions.get(chat.id)?.file === chat.file) {
				this.sessions.delete(chat.id);
				const copy = Array.from(this.#chats.values()).find((other) => other.id === chat.id);
				if (copy) this.#publish(copy);
				changed = true;
			}
		}
		if (this.#unsaved && now - this.#savedAt >= SAVE_EVERY) await this.#save(now, cutoff);
		return changed;
	}

	#publish(chat) {
		const tracks = tracksOf(chat);
		const session = {
			id: chat.id,
			file: chat.file,
			prof: chat.prof,
			cwd: chat.cwd,
			title: chat.title,
			lastAt: Math.max(...tracks.map((track) => track.lastAt)) || Math.round(chat.main.mtime),
			spend: tracks.flatMap((track) => track.spend),
			cost: chat.main.cost === null ? undefined : tracks.reduce((sum, track) => sum + (track.cost ?? 0), 0),
		};
		const old = this.sessions.get(chat.id);
		if (
			old &&
			["file", "prof", "cwd", "title", "lastAt", "cost"].every((key) => old[key] === session[key]) &&
			old.spend.length === session.spend.length &&
			old.spend.every((entry, index) => entry === session.spend[index])
		) {
			return false;
		}
		this.sessions.set(chat.id, session);
		return true;
	}

	async #load() {
		this.#chats = new Map();
		const text = await attempt(() => readFile(this.#cacheFile, "utf8"));
		const cache = text ? parseJson(text) : null;
		if (cache?.v !== CACHE_VERSION) return false;
		for (const chat of cache.chats) {
			this.#chats.set(chat.file, chat);
			if (chat.id !== null) this.#publish(chat);
		}
		return this.sessions.size > 0;
	}

	async #save(now, cutoff) {
		for (const track of [...this.#chats.values()].flatMap(tracksOf)) {
			if (track.spend[0]?.at < cutoff) track.spend = track.spend.filter((entry) => entry.at >= cutoff);
		}
		const temp = `${this.#cacheFile}.${process.pid}.tmp`;
		const saved = await attempt(async () => {
			await mkdir(dirname(this.#cacheFile), { recursive: true });
			await writeFile(temp, JSON.stringify({ v: CACHE_VERSION, chats: [...this.#chats.values()] }));
			await rename(temp, this.#cacheFile);
			return true;
		});
		this.#unsaved = !saved;
		this.#savedAt = now;
	}
}
