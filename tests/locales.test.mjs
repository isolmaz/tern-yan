import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const DIR = join(ROOT, "locales");
function read(tag) {
	const texts = new Map();
	for (const [group, messages] of Object.entries(JSON.parse(readFileSync(join(DIR, `${tag}.json`), "utf8")))) {
		for (const [key, text] of Object.entries(messages)) texts.set(`${group}.${key}`, text);
	}
	return texts;
}

const tags = readdirSync(DIR).map((name) => name.replace(/\.json$/, ""));
const english = read("en");
const placeholders = (text) => [...new Set(Array.from(text.matchAll(/\{(\w+)\}/g), ([, name]) => name))].sort();

/** What a message says for each plural form, with its `#` as `{n}`. One without a plural has only `other`. */
function sayings(text) {
	const start = text.indexOf("{n, plural,");
	if (start < 0) return { other: text };
	const branches = {}, head = /\s*(?:(\w+)\s*\{|\})/y;
	head.lastIndex = start + "{n, plural,".length;
	for (;;) {
		const form = head.exec(text);
		assert.ok(form, `a broken plural: ${text}`);
		if (!form[1]) break;
		const from = head.lastIndex;
		let end = from;
		for (let depth = 1; depth > 0; end++) {
			assert.ok(end < text.length, `a brace is missing: ${text}`);
			if (text[end] === "{") depth++;
			else if (text[end] === "}") depth--;
		}
		branches[form[1]] = text.slice(from, end - 1).replaceAll("#", "{n}");
		head.lastIndex = end;
	}
	const rest = text.slice(head.lastIndex);
	return Object.fromEntries(Object.entries(branches).map(([form, words]) => [form, text.slice(0, start) + words + rest]));
}

for (const tag of tags) {
	test(`${tag} has every text, with the same placeholders and all plural forms`, () => {
		const texts = read(tag), rules = new Intl.PluralRules(tag);
		assert.deepEqual([...texts.keys()].sort(), [...english.keys()].sort());
		for (const [key, source] of english) {
			const text = texts.get(key), wanted = placeholders(sayings(source).other), said = sayings(text);
			assert.ok(text.trim(), key);
			// In a message a straight apostrophe before a brace starts a quote.
			assert.doesNotMatch(text, /'[{}#]/, key);
			for (const [form, words] of Object.entries(said)) {
				// "One chat" and the dual of some languages need no number.
				const spare = ["zero", "one", "two"].includes(form) ? ["n"] : [];
				const found = placeholders(words);
				assert.deepEqual(found.filter((name) => !spare.includes(name)), wanted.filter((name) => !spare.includes(name)), `${key} ${form}`);
				assert.doesNotMatch(words.replace(/\{\w+\}/g, ""), /[{}]/, key);
			}
			if (source.includes("{n, plural,")) for (let n = 0; n <= 200; n++) assert.ok(said[rules.select(n)], `${key} says nothing for ${n}`);
		}
	});
}

test("every text the code names exists", () => {
	const code = readdirSync(join(ROOT, "ui")).filter((name) => name.endsWith(".luau")).map((name) => readFileSync(join(ROOT, "ui", name), "utf8")).join("\n");
	const named = Array.from(code.matchAll(/"((?:fx|peek|list|menu|shell)\.[\w.]*\w)"/g), ([, key]) => `ui.${key}`);
	assert.ok(named.length > 100);
	assert.deepEqual(named.filter((key) => !english.has(key)), []);

	const window = readFileSync(join(ROOT, "window.luau"), "utf8"), core = readFileSync(join(ROOT, "core", "actions.mjs"), "utf8");
	const said = [...window.matchAll(/\bsay\("([\w.]+)"/g), ...core.matchAll(/\btoast\((?:locked \? )?"(\w+)"/g)].map(([, key]) => `win.say.${key}`);
	assert.ok(said.length > 15);
	assert.deepEqual(said.filter((key) => !english.has(key)), []);
});
