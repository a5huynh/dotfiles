#!/usr/bin/env node
/**
 * Offline tests for border-status-editor.ts's status segments. No pi host, no git, no network:
 *
 *   node .pi/agent/extensions/border-status-editor.test.mjs
 *
 * Same harness as session-title.test.mjs: loaded through pi's own jiti from a sandbox whose
 * `node_modules` symlinks pi's packages, so the real CustomEditor and visibleWidth are exercised.
 * The pure helpers (context level, porcelain counts, cache state, segment fitting) are tested
 * directly; the render tests fake `pi.exec` (git, gh), the session branch and the theme, which
 * tags each colored span as `<color>text</>` so colors are assertable.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function findPiDir() {
	let bin = realpathSync(execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim());
	const current = join(dirname(dirname(bin)), "install", "current-version");
	if (existsSync(current)) {
		const version = readFileSync(current, "utf8").trim();
		bin = realpathSync(join(dirname(current), "releases", version, "node_modules", ".bin", "pi"));
	}
	const dir = dirname(dirname(dirname(bin)));
	assert.ok(existsSync(join(dir, "package.json")), `pi package not found at ${dir}`);
	return dir;
}

const PI_DIR = findPiDir();
const dep = (name) =>
	[join(PI_DIR, "node_modules", name), join(dirname(dirname(PI_DIR)), name)].find((p) => existsSync(p)) ??
	assert.fail(`${name} not found beside pi at ${PI_DIR}`);
const SANDBOX = mkdtempSync(join(tmpdir(), "border-status-test-"));
mkdirSync(join(SANDBOX, "node_modules", "@earendil-works"), { recursive: true });
symlinkSync(dep("@earendil-works/pi-tui"), join(SANDBOX, "node_modules", "@earendil-works", "pi-tui"));
symlinkSync(PI_DIR, join(SANDBOX, "node_modules", "@earendil-works", "pi-coding-agent"));
const BUILT = join(SANDBOX, "border-status-editor.ts");
writeFileSync(BUILT, readFileSync(join(import.meta.dirname, "border-status-editor.ts")));

delete process.env.PI_CACHE_RETENTION;
// Link support is detected from the environment and cached on first use; pin a terminal that has it.
process.env.TERM_PROGRAM = "rex";
delete process.env.TMUX;
if (process.env.TERM?.startsWith("screen") || process.env.TERM?.startsWith("tmux")) process.env.TERM = "xterm-256color";
const { createJiti } = await import(join(dep("jiti"), "lib", "jiti.mjs"));
const mod = await createJiti(import.meta.url, { fsCache: false, moduleCache: false }).import(BUILT);
const { contextColor, parsePorcelain, cacheState, formatRemaining, fitSegments } = mod;

let failures = 0;
async function test(name, fn) {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (error) {
		failures++;
		console.log(`FAIL ${name}\n     ${error.message}`);
	}
}

// ------------------------------------------------------------ helpers ----

await test("context color: by percent on a 200k window", () => {
	assert.equal(contextColor(null, 200_000), "text");
	assert.equal(contextColor(30, 200_000), "text");
	assert.equal(contextColor(55, 200_000), "warning");
	assert.equal(contextColor(75, 200_000), "thinkingHigh");
	assert.equal(contextColor(95, 200_000), "error");
});

await test("context color: a 1M window warns by token count, not percent", () => {
	assert.equal(contextColor(14, 1_000_000), "text"); // 140k
	assert.equal(contextColor(16, 1_000_000), "warning"); // 160k ≥ 150k
	assert.equal(contextColor(28, 1_000_000), "thinkingHigh"); // 280k ≥ 270k
	assert.equal(contextColor(51, 1_000_000), "error"); // 510k ≥ 500k
});

await test("porcelain counts staged, unstaged and untracked separately", () => {
	const out = [" M a.ts", "M  b.ts", "MM c.ts", "A  d.ts", "?? e.ts", "?? f/", " D g.ts", "R  h -> i", ""].join("\n");
	assert.deepEqual(parsePorcelain(out), { unstaged: 3, staged: 4, untracked: 2 });
	assert.deepEqual(parsePorcelain(""), { unstaged: 0, staged: 0, untracked: 0 });
});

const MODEL = { provider: "anthropic", id: "claude-x", promptCache: { short: 300, long: 3600 } };
const T0 = Date.parse("2026-01-01T00:00:00Z");
const at = (ms) => new Date(T0 + ms).toISOString();
const assistant = (ms, { model = "claude-x", provider = "anthropic", cacheRead = 100, cacheWrite = 0 } = {}) => ({
	type: "message",
	timestamp: at(ms),
	message: { role: "assistant", provider, model, usage: { cacheRead, cacheWrite } },
});
const user = (ms) => ({ type: "message", timestamp: at(ms), message: { role: "user" } });

await test("cache: warm until the TTL runs out after the last cached request", () => {
	const branch = [user(0), assistant(1000)];
	assert.deepEqual(cacheState(branch, MODEL, T0 + 60_000), { state: "warm", expiresAt: T0 + 1000 + 300_000 });
	assert.deepEqual(cacheState(branch, MODEL, T0 + 302_000), { state: "cold", reason: "expired" });
});

await test("cache: long retention uses the long TTL", () => {
	const branch = [assistant(0)];
	assert.deepEqual(cacheState(branch, MODEL, T0 + 600_000, "long"), { state: "warm", expiresAt: T0 + 3_600_000 });
});

await test("cache: a refresh by pi's cache warmer extends it", () => {
	const branch = [
		assistant(0),
		{ type: "usage", kind: "cache_warm", timestamp: at(280_000), provider: "anthropic", model: "claude-x", usage: { cacheRead: 100 } },
	];
	assert.deepEqual(cacheState(branch, MODEL, T0 + 400_000), { state: "warm", expiresAt: T0 + 580_000 });
});

await test("cache: model change, thinking change and compaction after the request make it cold", () => {
	assert.deepEqual(cacheState([assistant(0), { type: "model_change" }], MODEL, T0 + 1000), {
		state: "cold",
		reason: "model changed",
	});
	assert.deepEqual(cacheState([assistant(0), { type: "thinking_level_change" }], MODEL, T0 + 1000), {
		state: "cold",
		reason: "thinking changed",
	});
	assert.deepEqual(cacheState([assistant(0), { type: "compaction" }, user(10)], MODEL, T0 + 1000), {
		state: "cold",
		reason: "compacted",
	});
});

await test("cache: a change before the last request does not count", () => {
	const branch = [assistant(0), { type: "thinking_level_change" }, assistant(5000)];
	assert.equal(cacheState(branch, MODEL, T0 + 6000).state, "warm");
});

await test("cache: last request on another model reads as model changed", () => {
	assert.deepEqual(cacheState([assistant(0, { model: "other" })], MODEL, T0 + 1000), {
		state: "cold",
		reason: "model changed",
	});
});

await test("cache: nothing to show without cache usage or a known TTL", () => {
	assert.equal(cacheState([], MODEL, T0), null);
	assert.equal(cacheState([assistant(0, { cacheRead: 0, cacheWrite: 0 })], MODEL, T0 + 1000), null);
	assert.equal(cacheState([assistant(0)], { ...MODEL, promptCache: undefined }, T0 + 1000), null);
	assert.equal(cacheState([assistant(0)], undefined, T0 + 1000), null);
});

await test("cache: an uncached request (errored turn) is skipped, not treated as the last request", () => {
	const branch = [assistant(0), assistant(2000, { cacheRead: 0 })];
	assert.deepEqual(cacheState(branch, MODEL, T0 + 3000), { state: "warm", expiresAt: T0 + 300_000 });
});

await test("remaining time rounds up to whole minutes", () => {
	assert.equal(formatRemaining(10_000), "1m");
	assert.equal(formatRemaining(240_001), "5m");
	assert.equal(formatRemaining(3_600_000), "1h");
	assert.equal(formatRemaining(3_900_000), "1h05m");
});

await test("fitSegments drops whole segments in order until it fits", () => {
	const render = (d) => ["ctx", d.has("a") ? "" : "aaaa", d.has("b") ? "" : "bbbb"].filter(Boolean).join(" ");
	assert.equal(fitSegments(render, ["a", "b"], 20), "ctx aaaa bbbb");
	assert.equal(fitSegments(render, ["a", "b"], 9), "ctx bbbb");
	assert.equal(fitSegments(render, ["a", "b"], 3), "ctx");
	assert.equal(fitSegments(render, ["a", "b"], 1), "ctx", "the pinned remainder is returned for fitBorder to cut");
});

// ------------------------------------------------------------- render ----

// Real (zero-width) escapes, so visibleWidth measures what a terminal would; tags() maps them back
// to `<color>text</>` for readable assertions.
const CODES = { text: 37, accent: 36, warning: 33, success: 32, muted: 90, dim: 2, error: 31, thinkingHigh: 35 };
const NAMES = Object.fromEntries(Object.entries(CODES).map(([k, v]) => [String(v), k]));
const theme = { fg: (c, s) => `\x1b[${CODES[c] ?? 39}m${s}\x1b[39m`, bold: (s) => s };
const tags = (s) => s.replace(/\x1b\[(\d+)m/g, (_, n) => (n === "39" ? "</>" : `<${NAMES[n] ?? n}>`));
const strip = (s) => s.replace(/\x1b\[\d+m/g, "").replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "");
const OSC8_OPEN = "\x1b]8;;";

const PR_URL = "https://github.com/a5huynh/dotfiles/pull/57";
const GH_PR = JSON.stringify({ number: 57, state: "OPEN", isDraft: false, url: PR_URL });

async function host({ porcelain = " M a\n M b\nA  c\n?? d\n", branch: entries = [], percent = 10, gh = GH_PR, model = MODEL, rows = 40 } = {}) {
	const handlers = new Map();
	const pi = {
		on: (e, h) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
		events: { on() {} },
		getThinkingLevel: () => "high",
		exec: async (cmd, args) => {
			if (cmd === "gh") return { code: 0, stdout: gh, stderr: "" };
			if (args[0] === "branch") return { code: 0, stdout: "feat/x\n", stderr: "" };
			return { code: 0, stdout: porcelain, stderr: "" };
		},
	};
	mod.default(pi);
	let factory;
	const ctx = {
		cwd: `${process.env.HOME}/work/repo`,
		model: { ...model, contextWindow: 200_000 },
		getContextUsage: () => ({ percent, tokens: percent * 2000, contextWindow: 200_000 }),
		sessionManager: { getBranch: () => entries },
		ui: { theme, setWorkingVisible() {}, setFooter() {}, setEditorComponent: (f) => (factory = f) },
	};
	for (const h of handlers.get("session_start")) h({}, ctx);
	await new Promise((r) => setTimeout(r, 30));
	const tui = { requestRender() {}, terminal: { rows, columns: 200 } };
	const edTheme = {
		borderColor: (s) => s,
		selectList: { selectedPrefix: (s) => s, selectedText: (s) => s, description: (s) => s, scrollInfo: (s) => s, noMatch: (s) => s },
	};
	const editor = factory(tui, edTheme, { matches: () => false, getKeys: () => [] });
	const shutdown = () => {
		for (const h of handlers.get("session_shutdown")) h({}, ctx);
	};
	return { editor, shutdown };
}

await test("bottom border: colored context, file counts and PR beside the branch", async () => {
	const { editor, shutdown } = await host({ percent: 60 });
	const lines = editor.render(160);
	const bottom = tags(lines.at(-1));
	assert.match(bottom, /<warning>60%\/200k<\/>/);
	assert.match(bottom, /<warning>\*2<\/> <success>\+1<\/> <muted>\?1<\/>/);
	assert.match(bottom, /<success>#57<\/>/);
	assert.match(strip(lines.at(-1)), /60%\/200k · ~\/work\/repo \(feat\/x \*2 \+1 \?1 #57\) ─$/);
	shutdown();
});

await test("the PR number is an OSC 8 link to the PR, closed right after the label", async () => {
	const { editor, shutdown } = await host();
	const bottom = editor.render(160).at(-1);
	assert.ok(bottom.includes(`\x1b]8;;${PR_URL}\x1b\\\x1b[32m#57\x1b[39m\x1b]8;;\x1b\\`), JSON.stringify(bottom));
	shutdown();
});

await test("a URL that could break out of the escape is not linked", async () => {
	for (const url of ["javascript:alert(1)", `${PR_URL}\x07\x1b]0;pwned`, `${PR_URL} x`, "http://example.com"]) {
		const { editor, shutdown } = await host({ gh: JSON.stringify({ number: 57, state: "OPEN", isDraft: false, url }) });
		const bottom = editor.render(160).at(-1);
		assert.ok(!bottom.includes(OSC8_OPEN), `linked ${JSON.stringify(url)}`);
		assert.match(strip(bottom), /#57\)/);
		shutdown();
	}
});

await test("the link adds no width: borders fill the line exactly", async () => {
	const { editor, shutdown } = await host();
	const { visibleWidth } = await import(join(dep("@earendil-works/pi-tui"), "dist", "index.js"));
	for (const w of [160, 66, 58, 52]) assert.equal(visibleWidth(editor.render(w).at(-1)), w, `width ${w}`);
	shutdown();
});

await test("a clean tree shows no counts", async () => {
	const { editor, shutdown } = await host({ porcelain: "" });
	assert.match(strip(editor.render(160).at(-1)), /\(feat\/x #57\) ─$/);
	shutdown();
});

await test("narrowing drops cwd, then counts, then PR; context and branch stay", async () => {
	const { editor, shutdown } = await host();
	const at = (w) => strip(editor.render(w).at(-1));
	assert.match(at(160), /10%\/200k · ~\/work\/repo \(feat\/x \*2 \+1 \?1 #57\)/);
	assert.match(at(66), /10%\/200k · \(feat\/x \*2 \+1 \?1 #57\)/);
	assert.match(at(58), /10%\/200k · \(feat\/x #57\)/);
	// Here the full model label would crowd out the branch, so it shortens and the segments come back.
	assert.match(at(52), /^─ x · high ─+ 10%\/200k · \(feat\/x \*2 \+1 \?1 #57\) ─$/);
	assert.match(at(40), /10%\/200k · \(feat\/x #57\)/);
	assert.match(at(36), /10%\/200k · \(feat\/x\)/);
	shutdown();
});

await test("top border: cache countdown while warm, reason once cold", async () => {
	const now = Date.now();
	const iso = (ms) => new Date(now + ms).toISOString();
	const warm = [{ type: "message", timestamp: iso(-60_000), message: { role: "assistant", provider: "anthropic", model: "claude-x", usage: { cacheRead: 5 } } }];
	let h = await host({ branch: warm });
	assert.match(tags(h.editor.render(160)[0]), /<muted> cache 4m <\/>/);
	h.shutdown();
	h = await host({ branch: [...warm, { type: "thinking_level_change" }] });
	assert.match(tags(h.editor.render(160)[0]), /<warning> cache cold \(thinking changed\) <\/>/);
	h.shutdown();
	h = await host({ branch: [] });
	assert.doesNotMatch(h.editor.render(160)[0], /cache/);
	h.shutdown();
});

await test("compactModelLabel drops the provider and claude- prefix and shortens the level", () => {
	assert.equal(mod.compactModelLabel("claude-opus-5-5", "medium"), "opus-5-5 · med");
	assert.equal(mod.compactModelLabel("claude-opus-5-5", "minimal"), "opus-5-5 · min");
	assert.equal(mod.compactModelLabel("gpt-6", "xhigh"), "gpt-6 · xhigh");
	assert.equal(mod.compactModelLabel(undefined, "off"), "no model · off");
});

await test("isCompact: narrow or short, and PI_COMPACT forces either way", () => {
	assert.equal(mod.isCompact(200, 40), false);
	assert.equal(mod.isCompact(45, 40), true);
	assert.equal(mod.isCompact(64, 58), true, "an iPhone in portrait, keyboard down");
	assert.equal(mod.isCompact(80, 40), false, "a desktop split");
	assert.equal(mod.isCompact(200, 20), true);
	assert.equal(mod.isCompact(undefined, undefined), false);
	process.env.PI_COMPACT = "1";
	assert.equal(mod.isCompact(200, 40), true);
	process.env.PI_COMPACT = "0";
	assert.equal(mod.isCompact(45, 20), false);
	delete process.env.PI_COMPACT;
});

await test("a phone-width pane shortens the model label so context and branch still fit", async () => {
	const { editor, shutdown } = await host({ model: { ...MODEL, id: "claude-opus-5-5" } });
	const wide = strip(editor.render(160).at(-1));
	assert.match(wide, /anthropic\/claude-opus-5-5 · high/);
	const narrow = strip(editor.render(45).at(-1));
	assert.match(narrow, / opus-5-5 · high .*10%\/200k · \(feat\/x\) ─$/, narrow);
	shutdown();
});

await test("padding rows around the input go on a narrow or short pane", async () => {
	let h = await host();
	let lines = h.editor.render(160);
	assert.equal(lines[1], "", "desktop keeps the top padding row");
	assert.equal(lines.at(-2), "", "desktop keeps the bottom padding row");
	const desktop = lines.length;
	assert.equal(h.editor.render(50).length, desktop - 2, "narrow drops both");
	h.shutdown();
	h = await host({ rows: 20 });
	lines = h.editor.render(160);
	assert.equal(lines.length, desktop - 2, "short drops both");
	assert.notEqual(lines[1], "");
	h.shutdown();
});

rmSync(SANDBOX, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
