#!/usr/bin/env node
/**
 * Offline tests for blockbench-mcp.ts. No pi host, no Blockbench, no network:
 *
 *   node .pi/agent/extensions/blockbench-mcp.test.mjs
 *
 * Same harness as session-title.test.mjs: the extension is loaded through pi's own jiti from a
 * sandbox whose `node_modules` symlinks pi's packages. Blockbench is a local stub server that can
 * play a real MCP endpoint, an unrelated web server on the same port (the Next.js 404 that started
 * this), or be shut down; `registerMcpServer` and friends are faked.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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
const SANDBOX = mkdtempSync(join(tmpdir(), "blockbench-mcp-test-"));
mkdirSync(join(SANDBOX, "node_modules", "@earendil-works"), { recursive: true });
symlinkSync(dep("@earendil-works/pi-tui"), join(SANDBOX, "node_modules", "@earendil-works", "pi-tui"));
symlinkSync(PI_DIR, join(SANDBOX, "node_modules", "@earendil-works", "pi-coding-agent"));
const BUILT = join(SANDBOX, "blockbench-mcp.ts");
writeFileSync(BUILT, readFileSync(join(import.meta.dirname, "blockbench-mcp.ts")));

// ---------------------------------------------------------------- stub ----

/** mode: "mcp" answers initialize like the plugin, "web" is a foreign 404 page, "hang" never answers. */
const stub = { mode: "mcp", deletes: [], requests: 0 };
const server = createServer((req, res) => {
	stub.requests++;
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		if (stub.mode === "hang") return;
		if (stub.mode === "web") {
			res.writeHead(404, { "content-type": "text/html" }).end("<!DOCTYPE html><html>not found</html>");
			return;
		}
		if (req.method === "DELETE") {
			stub.deletes.push(req.headers["mcp-session-id"]);
			res.writeHead(200).end();
			return;
		}
		const id = JSON.parse(body).id;
		res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s${stub.requests}` }).end(
			JSON.stringify({ jsonrpc: "2.0", id, result: { serverInfo: { name: "Blockbench MCP", version: "1" } } }),
		);
	});
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;
const URL = `http://127.0.0.1:${PORT}/bb-mcp`;

// Read at module load, so set before the import.
process.env.PI_BLOCKBENCH_MCP_URL = URL;
process.env.PI_BLOCKBENCH_MCP_POLL_MS = "40";
const { createJiti } = await import(join(dep("jiti"), "lib", "jiti.mjs"));
const mod = await createJiti(import.meta.url, { fsCache: false, moduleCache: false }).import(BUILT);
const extension = mod.default;
const { probe } = mod;

// ---------------------------------------------------------------- fakes ----

function host() {
	const state = { handlers: new Map(), servers: new Map(), log: [] };
	const pi = {
		on: (event, h) => state.handlers.set(event, [...(state.handlers.get(event) ?? []), h]),
		getMcpServers: () => [...state.servers].map(([name, config]) => ({ name, config })),
		registerMcpServer: (name, config) => {
			state.servers.set(name, config);
			state.log.push(`+${name}`);
		},
		unregisterMcpServer: (name) => {
			state.servers.delete(name);
			state.log.push(`-${name}`);
		},
	};
	const emit = (event) => {
		for (const h of state.handlers.get(event) ?? []) h({}, {});
	};
	return { pi, state, emit };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 1000) => {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) assert.fail("timed out waiting");
		await wait(10);
	}
};

let failures = 0;
async function test(name, fn) {
	stub.mode = "mcp";
	stub.deletes = [];
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (error) {
		failures++;
		console.log(`FAIL ${name}\n     ${error.message}`);
	}
}

// ---------------------------------------------------------------- tests ----

await test("probe accepts a real MCP endpoint and closes the session it opened", async () => {
	assert.equal(await probe(URL), true);
	await until(() => stub.deletes.length === 1);
	assert.match(stub.deletes[0], /^s\d+$/);
});

await test("probe rejects a foreign web server on the same port", async () => {
	stub.mode = "web";
	assert.equal(await probe(URL), false);
});

await test("probe rejects a refused port", async () => {
	const s = createServer();
	await new Promise((r) => s.listen(0, "127.0.0.1", r));
	const dead = `http://127.0.0.1:${s.address().port}/bb-mcp`;
	await new Promise((r) => s.close(r));
	assert.equal(await probe(dead), false);
});

await test("probe gives up on a hung server", async () => {
	stub.mode = "hang";
	const start = Date.now();
	assert.equal(await probe(URL, 100), false);
	assert.ok(Date.now() - start < 1000);
});

await test("registers during load when Blockbench is up, with the configured URL", async () => {
	const { pi, state } = host();
	await extension(pi);
	assert.deepEqual(state.log, ["+blockbench"]);
	assert.equal(state.servers.get("blockbench").url, URL);
});

await test("stays silent at load when Blockbench is down", async () => {
	stub.mode = "web";
	const { pi, state } = host();
	await extension(pi);
	assert.deepEqual(state.log, []);
});

await test("connects when Blockbench appears mid-session and drops it after two missed probes", async () => {
	stub.mode = "web";
	const { pi, state, emit } = host();
	await extension(pi);
	emit("session_start");
	await wait(100);
	assert.deepEqual(state.log, []);
	stub.mode = "mcp";
	await until(() => state.log.length === 1);
	assert.deepEqual(state.log, ["+blockbench"]);
	await wait(100);
	assert.deepEqual(state.log, ["+blockbench"], "a steady server is not re-registered");
	stub.mode = "web";
	await until(() => state.log.length === 2);
	assert.deepEqual(state.log, ["+blockbench", "-blockbench"]);
	emit("session_shutdown");
});

await test("a single missed probe keeps the connection", async () => {
	const { pi, state } = host();
	await extension(pi);
	const { handlers } = state;
	// Drive checks by hand: start polling, flip down for just under two intervals, then back up.
	for (const h of handlers.get("session_start")) h({}, {});
	stub.mode = "web";
	await wait(55);
	stub.mode = "mcp";
	await wait(150);
	for (const h of handlers.get("session_shutdown")) h({}, {});
	assert.deepEqual(state.log, ["+blockbench"]);
});

await test("session_shutdown stops polling", async () => {
	const { pi, state, emit } = host();
	await extension(pi);
	emit("session_start");
	emit("session_shutdown");
	await wait(30); // the load probe's fire-and-forget DELETE may still be landing
	const before = stub.requests;
	stub.mode = "web";
	await wait(150);
	assert.equal(stub.requests, before);
	assert.deepEqual(state.log, ["+blockbench"]);
});

await test("PI_BLOCKBENCH_MCP=off does nothing at all", async () => {
	process.env.PI_BLOCKBENCH_MCP = "off";
	try {
		const { pi, state } = host();
		const before = stub.requests;
		await extension(pi);
		assert.equal(stub.requests, before);
		assert.deepEqual(state.log, []);
		assert.equal(state.handlers.size, 0);
	} finally {
		delete process.env.PI_BLOCKBENCH_MCP;
	}
});

server.close();
server.closeAllConnections();
rmSync(SANDBOX, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
