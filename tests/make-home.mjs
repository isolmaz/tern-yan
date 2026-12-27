// Builds a throwaway omp home for offscreen runs: node make-home.mjs <dir>
// <dir> is new, empty or made by an earlier run, whose "omp" and "projects" folders are then built again.
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("usage: node make-home.mjs <dir>");
const marker = join(root, ".yan-sample-home");
mkdirSync(root, { recursive: true });
if (readdirSync(root).length > 0 && !existsSync(marker)) throw new Error(`${root} is not empty and this script did not make it`);
writeFileSync(marker, "");

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const now = Date.now();
const omp = join(root, "omp"), work = join(root, "projects");
for (const dir of [omp, work]) rmSync(dir, { recursive: true, force: true });
const agentDir = prof => prof === "default" ? join(omp, "agent") : join(omp, "profiles", prof, "agent");
const project = name => join(work, name);
let serial = 0;

function chat({ prof, cwd, title, age, cost = 0, provider = "anthropic", turns = 3 }) {
	const id = `00000000-0000-7000-8000-${String(++serial).padStart(12, "0")}`;
	const last = now - age, start = last - turns * 2 * MIN;
	const iso = ms => new Date(ms).toISOString();
	const lines = [
		{ type: "title", v: 1, title, source: "auto", updatedAt: iso(start), pad: " ".repeat(80) },
		{ type: "session", version: 3, id, timestamp: iso(start), cwd, title, titleSource: "auto" },
	];
	for (let i = 0; i < turns; i++) {
		const at = start + (i + 1) * 2 * MIN;
		lines.push({ type: "message", id: `u${i}`, parentId: null, timestamp: iso(at - MIN), message: { role: "user", content: [{ type: "text", text: "sample" }], timestamp: at - MIN } });
		lines.push({ type: "message", id: `a${i}`, parentId: `u${i}`, timestamp: iso(at), message: { role: "assistant", content: [{ type: "text", text: "sample" }], provider, model: "sample-model", stopReason: "stop", timestamp: at, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost / turns } } } });
	}
	const dir = join(agentDir(prof), "sessions", cwd.replace(/[:\\/]+/g, "-"));
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${iso(start).replace(/[:.]/g, "-")}_${id}.jsonl`);
	writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
	utimesSync(file, last / 1000, last / 1000);
}

function limits(prof, rows) {
	mkdirSync(agentDir(prof), { recursive: true });
	const db = new DatabaseSync(join(agentDir(prof), "agent.db"));
	db.exec("CREATE TABLE usage_history (id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL, provider TEXT NOT NULL, account_key TEXT NOT NULL, email TEXT, account_id TEXT, limit_id TEXT NOT NULL, label TEXT NOT NULL, window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER)");
	const add = db.prepare("INSERT INTO usage_history (recorded_at, provider, account_key, limit_id, label, window_label, used_fraction, status, resets_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?)");
	for (const r of rows) add.run(now - r.ago, r.provider, r.key, r.id, r.label, r.window, r.used, now + r.resets);
	db.close();
}

for (const name of ["orbit", "pixel", "loader", "atlas", "lens"]) mkdirSync(project(name), { recursive: true });

chat({ prof: "work", cwd: project("orbit"), title: "Açılış sayfası düzeni", age: 4 * MIN, cost: 2 });
chat({ prof: "team", cwd: project("orbit"), title: "Ödeme akışı tasarımı", age: 2 * MIN, cost: 1 });
chat({ prof: "work", cwd: project("orbit"), title: "Test ortamı kurulumu", age: 1 * MIN, cost: 9 });
for (const [i, title] of ["Simge takımı", "Fiyat sayfası metni", "Önbellek hatası", "Menü geçişleri", "Renk ayarları", "Üyelik formu", "Yükleme ekranı"].entries())
	chat({ prof: ["lab", "work", "side"][i % 3], cwd: project("orbit"), title, age: (3 + i * 2) * DAY });
chat({ prof: "team", cwd: project("pixel"), title: "PR kontrolü", age: HOUR, cost: 1 });
chat({ prof: "work", cwd: project("pixel"), title: "Project setup", age: 12 * MIN, cost: 1 });
chat({ prof: "default", cwd: project("lens"), title: "Zoom on hover", age: 3 * HOUR });
chat({ prof: "work", cwd: project("loader"), title: "İndirme kuyruğu", age: 5 * HOUR });
chat({ prof: "work", cwd: project("atlas"), title: "Harita filtresi", age: 20 * MIN, cost: 1 });
chat({ prof: "default", cwd: join(root, "temp", "x1"), title: "Regex sorusu", age: 26 * HOUR });
chat({ prof: "lab", cwd: join(root, "temp", "x2"), title: "Hızlı çeviri", age: 4 * DAY });
chat({ prof: "default", cwd: project("bills-old"), title: "Eski fatura aracı", age: 35 * DAY });

const claude = (ago, used) => [
	{ ago, provider: "anthropic", key: "shared-key", id: "anthropic:5h", label: "Claude 5 Hour", window: "5 Hour", used, resets: 130 * MIN },
	{ ago, provider: "anthropic", key: "shared-key", id: "anthropic:7d", label: "Claude 7 Day", window: "7 Day", used: 0.31, resets: 3 * DAY },
];
limits("work", [...claude(50 * MIN, 0.4), ...claude(25 * MIN, 0.51), ...claude(1 * MIN, 0.62), { ago: 3 * MIN, provider: "stencil", key: "pass-key", id: "stencil:5h", label: "omp pass", window: "5 Hour", used: 0.91, resets: 75 * MIN }]);
limits("team", claude(30 * MIN, 0.5));
limits("default", claude(9 * HOUR, 0.2));
limits("lab", [{ ago: 30 * HOUR, provider: "opencode-go", key: "go-key", id: "rolling-5h", label: "5 Hour limit", window: "5 Hour", used: 0.7, resets: -25 * HOUR }]);
mkdirSync(agentDir("side"), { recursive: true });
console.log(omp);
