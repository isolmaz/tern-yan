import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const KEPT = 14 * DAY;
const STALE_KEPT = 3 * DAY;
const LENGTH = { "5h": 5 * HOUR, week: 7 * DAY, month: 30 * DAY };

// omp records an account every 60 to 61 minutes, so an exact hour would never hold two samples.
const PACE_SPAN = 65 * MINUTE;
const PACE_MIN_SPAN = 5 * MINUTE;
// Fire by speed: what a chat spent in the last RECENT, drawn out over AHEAD.
const RECENT = 30 * MINUTE;
const AHEAD = 5 * HOUR;
// Providers report the same reset time a few seconds apart.
const SAME_RESET = MINUTE;

const ROWS = `
	SELECT recorded_at, provider, account_key, limit_id, window_label, used_fraction, resets_at
	FROM usage_history
	WHERE recorded_at >= ? AND used_fraction IS NOT NULL
	ORDER BY recorded_at, id`;

function windowKind(label) {
	if (/^5\s*h/i.test(label)) return "5h";
	if (/^(7\s*d|week)/i.test(label)) return "week";
	if (/^(30\s*d|month)/i.test(label)) return "month";
	return null;
}

/** `anthropic:7d:fable` and `openai-codex:spark:primary` cover one model; the shared limits have two parts. */
const isModelLimit = ({ provider, limit_id }) =>
	(provider === "anthropic" || provider === "openai-codex") && limit_id.split(":").length > 2;

/** A busy, missing or older database gives no rows this round. */
function readRows(dir, since) {
	let db;
	try {
		db = new DatabaseSync(join(dir, "agent.db"), { readOnly: true, timeout: 100 });
		return db.prepare(ROWS).all(since);
	} catch (error) {
		if (error.code !== "ERR_SQLITE_ERROR") throw error;
		return [];
	} finally {
		db?.close();
	}
}

const accountId = (provider, key) => `${provider}:${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;

const percent = (fraction) => Math.min(100, Math.max(0, Math.round(fraction * 100)));

/** A reading without a reset time was taken before the window opened, so it holds for one window at most. */
const endsAt = (row, kind) => row.resets_at ?? row.recorded_at + LENGTH[kind];

/** Antigravity's `3p` rows are the shared Claude & GPT limit; otherwise the fullest limit counts. */
function outranks(row, other) {
	const shared = row.limit_id.includes(":3p-");
	if (shared !== other.limit_id.includes(":3p-")) return shared;
	return row.used_fraction > other.used_fraction;
}

/**
 * Where the pace of the latest samples leads: `eta`, the minutes until the limit is full, or `unused`, the percent of it
 * that is left when it resets. Neither without samples to tell a pace from.
 */
function outlook(rows, now) {
	const last = rows.at(-1);
	if (last.resets_at === null || last.used_fraction >= 1 || now - last.recorded_at > PACE_SPAN) return {};
	const samples = rows.filter(
		(row) =>
			row.resets_at !== null &&
			Math.abs(row.resets_at - last.resets_at) <= SAME_RESET &&
			last.recorded_at - row.recorded_at <= PACE_SPAN,
	);
	if (last.recorded_at - samples[0].recorded_at < PACE_MIN_SPAN) return {};
	let meanAt = 0;
	let meanUsed = 0;
	for (const row of samples) {
		meanAt += (row.recorded_at - last.recorded_at) / samples.length;
		meanUsed += row.used_fraction / samples.length;
	}
	let covariance = 0;
	let variance = 0;
	for (const row of samples) {
		const offset = row.recorded_at - last.recorded_at - meanAt;
		covariance += offset * (row.used_fraction - meanUsed);
		variance += offset * offset;
	}
	const slope = Math.max(0, covariance / variance);
	const left = 1 - last.used_fraction;
	const unused = left - slope * (last.resets_at - last.recorded_at);
	if (unused >= 0) return { unused: percent(unused) };
	return { eta: Math.max(0, Math.round((last.recorded_at + left / slope - now) / MINUTE)) };
}

/** How much of the limit went between two moments: one {from, to, used} per window read in the last 3 days. */
function usedSpans(rows, kind, now) {
	const spans = [];
	let reset;
	let start;
	for (const { recorded_at: at, resets_at, used_fraction } of rows) {
		if (resets_at === null || at < now - STALE_KEPT) continue;
		if (reset === undefined || Math.abs(resets_at - reset) > SAME_RESET) {
			const opened = resets_at - LENGTH[kind];
			// Spending from before the oldest readings may be gone, so such a window counts from its first reading.
			start = opened < now - KEPT ? used_fraction : 0;
			spans.push({ from: start ? at : opened, to: at, used: 0 });
		}
		reset = resets_at;
		const span = spans.at(-1);
		// A full limit reads the same whatever is spent on top of it.
		if (start + span.used >= 1) continue;
		span.to = at;
		span.used = used_fraction - start;
	}
	return spans;
}

function describe(id, { provider, profiles, limits }, names, now) {
	const windows = {};
	for (const rows of limits.values()) rows.sort((a, b) => a.recorded_at - b.recorded_at);
	const newest = Math.max(...Array.from(limits.values(), (rows) => rows.at(-1).recorded_at));
	for (const rows of limits.values()) {
		// omp reads all limits of an account together, so one missing from the newest readings no longer applies.
		if (newest - rows.at(-1).recorded_at > PACE_SPAN) continue;
		const kind = windowKind(rows.at(-1).window_label);
		if (!windows[kind] || outranks(rows.at(-1), windows[kind].at(-1))) windows[kind] = rows;
	}
	const kind = ["5h", "week", "month"].find((name) => windows[name]);
	const last = windows[kind].at(-1);
	const end = endsAt(last, kind);
	const spans = usedSpans(windows[kind], kind, now);
	const account = {
		id,
		// omp names a login: `Anthropic (Claude Pro/Max)`.
		name: names[provider]?.replace(/\s*\(.*$/, "") || provider,
		kind,
		seen: Math.max(0, Math.floor((now - last.recorded_at) / MINUTE)),
		level: 0,
		profiles: [...profiles],
	};
	if (end <= now) {
		account.stale = true;
		account.windowStart = Math.max(end, now - LENGTH[kind]);
	} else {
		account.windowStart = end - LENGTH[kind];
		account.pct = percent(last.used_fraction);
		account.level = account.pct >= 90 ? 2 : account.pct >= 60 ? 1 : 0;
		if (last.resets_at !== null) account.reset = Math.ceil((end - now) / MINUTE);
		Object.assign(account, outlook(windows[kind], now));
	}
	const week = kind === "5h" && windows.week?.at(-1);
	if (week && endsAt(week, "week") > now) account.week = percent(week.used_fraction);
	return { account, spans };
}

/**
 * Accounts that share a name get the profiles that have them, two at most: `Claude (team, lab +1)`. Those of one
 * profile are numbered in the order of their ids, which no new reading changes.
 */
function tellApart(accounts) {
	const counts = new Map();
	for (const { name } of accounts) counts.set(name, (counts.get(name) ?? 0) + 1);
	for (const account of accounts) {
		if (counts.get(account.name) < 2) continue;
		const { profiles } = account;
		const rest = profiles.length > 2 ? ` +${profiles.length - 2}` : "";
		account.name += ` (${profiles.slice(0, 2).join(", ")}${rest})`;
	}
	const taken = new Map();
	for (const account of accounts.toSorted((a, b) => (a.id < b.id ? -1 : 1))) {
		const { name } = account;
		const number = (taken.get(name) ?? 0) + 1;
		taken.set(name, number);
		if (number > 1) account.name = `${name} ${number}`;
	}
}

/**
 * Accounts recorded by any profile in the last 14 days, and each profile's newest account per provider. An account
 * whose window has reset goes after 3 days without a new reading, from both.
 * `windowStart` (ms) is where the main window began; for a stale account, the earliest its next one can have.
 * `spans` holds what `paces` needs to turn spending into a part of the limit, by account id.
 * `names` are the providers as omp calls them.
 */
export function readAccounts(roots, now, names = {}) {
	const found = new Map();
	const byProfile = new Map();
	for (const { id: profile, dir } of roots) {
		const latest = new Map();
		for (const row of readRows(dir, now - KEPT)) {
			if (!windowKind(row.window_label) || isModelLimit(row)) continue;
			const id = accountId(row.provider, row.account_key);
			let account = found.get(id);
			if (!account) {
				account = { provider: row.provider, profiles: new Set(), limits: new Map() };
				found.set(id, account);
			}
			account.profiles.add(profile);
			const rows = account.limits.get(row.limit_id);
			if (rows) rows.push(row);
			else account.limits.set(row.limit_id, [row]);
			latest.set(row.provider, id);
		}
		byProfile.set(profile, latest);
	}
	const accounts = [];
	const spans = new Map();
	for (const [id, limits] of found) {
		const described = describe(id, limits, names, now);
		if (described.account.stale && described.account.seen >= STALE_KEPT / MINUTE) continue;
		accounts.push(described.account);
		spans.set(id, described.spans);
	}
	tellApart(accounts);
	const kept = new Set(accounts.map(({ id }) => id));
	for (const latest of byProfile.values()) {
		for (const [provider, id] of latest) if (!kept.has(id)) latest.delete(provider);
	}
	return { accounts, byProfile, spans };
}

/** What each chat spent inside the main window of the account that paid for it. */
export function spendInWindow(sessions, accounts, byProfile) {
	const starts = new Map(accounts.map((account) => [account.id, account.windowStart]));
	const bySession = new Map();
	const byAccount = new Map();
	for (const session of sessions.values()) {
		const providers = byProfile.get(session.prof);
		if (!providers) continue;
		for (const { at, provider, cost } of session.spend) {
			const id = providers.get(provider);
			const start = starts.get(id);
			if (start === undefined || at < start) continue;
			let costs = byAccount.get(id);
			if (!costs) {
				costs = new Map();
				byAccount.set(id, costs);
			}
			costs.set(session.id, (costs.get(session.id) ?? 0) + cost);
			bySession.set(session.id, (bySession.get(session.id) ?? 0) + cost);
		}
	}
	return { bySession, byAccount };
}

/** Splits `pct` by cost into whole numbers that add up to it; the largest fractions round up. */
function split(costs, pct) {
	let total = 0;
	for (const cost of costs.values()) total += cost;
	let left = pct;
	const parts = Array.from(costs, ([id, cost]) => {
		const exact = (pct * cost) / total;
		const whole = Math.floor(exact);
		left -= whole;
		return { id, whole, rest: exact - whole };
	});
	parts.sort((a, b) => b.rest - a.rest);
	return parts.map(({ id, whole }, index) => [id, index < left ? whole + 1 : whole]);
}

/**
 * Chat id -> {use, acct, cost}. `use` is the chat's part of its account's percent and `acct` that account; a chat
 * on several accounts reports the highest one. `cost` covers all of them. No `use` when no account has a percent.
 */
export function attribute(sessions, accounts, byProfile) {
	const { bySession, byAccount } = spendInWindow(sessions, accounts, byProfile);
	const result = new Map();
	for (const { id: acct, pct } of accounts) {
		const costs = byAccount.get(acct);
		if (!costs) continue;
		const uses = pct === undefined ? Array.from(costs.keys(), (id) => [id]) : split(costs, pct);
		for (const [id, use] of uses) {
			const best = result.get(id);
			if (best && (use ?? -1) <= (best.use ?? -1)) continue;
			const entry = { acct, cost: bySession.get(id) };
			if (use !== undefined) entry.use = use;
			result.set(id, entry);
		}
	}
	return result;
}

/**
 * Chat id -> {use, acct}: the part of its account's limit the chat would use in 5 hours if it went on like in the last
 * 30 minutes. A chat on several accounts reports the highest one. What a dollar takes from a limit comes from the
 * windows of the last days, so it is known right after a reset too.
 */
export function paces(sessions, { byProfile, spans }, now) {
	const paid = new Map();
	for (const { id, prof, spend } of sessions.values()) {
		const providers = byProfile.get(prof);
		if (!providers) continue;
		for (const { at, provider, cost } of spend) {
			const acct = providers.get(provider);
			if (!spans.has(acct)) continue;
			let sums = paid.get(acct);
			if (!sums) {
				sums = { read: 0, recent: new Map() };
				paid.set(acct, sums);
			}
			// Some limits move their reset with every reading; their windows overlap, and each brings its own `used`.
			for (const { from, to } of spans.get(acct)) if (at >= from && at <= to) sums.read += cost;
			if (at > now - RECENT) sums.recent.set(id, (sums.recent.get(id) ?? 0) + cost);
		}
	}
	const result = new Map();
	for (const [acct, { read, recent }] of paid) {
		let used = 0;
		for (const span of spans.get(acct)) used += span.used;
		if (!read || used <= 0) continue;
		for (const [id, cost] of recent) {
			const use = Math.round((100 * used * cost * AHEAD) / (read * RECENT));
			if (use > (result.get(id)?.use ?? -1)) result.set(id, { use, acct });
		}
	}
	return result;
}
