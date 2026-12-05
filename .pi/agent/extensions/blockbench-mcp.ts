import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Connects the Blockbench MCP plugin only while Blockbench is running. As an mcp.json entry it
// failed every startup without Blockbench open, and pi warns about every failed server with no
// per-server way to mute it. Must not also be in mcp.json: that entry would take precedence.

const NAME = "blockbench";
const MCP_URL = process.env.PI_BLOCKBENCH_MCP_URL || "http://localhost:3742/bb-mcp";
const POLL_MS = Number(process.env.PI_BLOCKBENCH_MCP_POLL_MS) || 15_000;
const PROBE_TIMEOUT_MS = 1_500;
// One missed probe (Blockbench busy exporting, say) should not tear down a working connection.
const MISSES_BEFORE_DROP = 2;

/**
 * A real MCP initialize, not a port check: anything else bound to the port (a dev server that
 * grabbed it) answers HTTP too. The session the probe opens is closed again right away.
 */
export async function probe(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pi-probe", version: "0" } },
			}),
			signal: AbortSignal.timeout(timeoutMs),
		});
		const body = await res.text();
		const session = res.headers.get("mcp-session-id");
		if (session) {
			void fetch(url, {
				method: "DELETE",
				headers: { "mcp-session-id": session },
				signal: AbortSignal.timeout(timeoutMs),
			}).catch(() => {});
		}
		return res.ok && body.includes('"serverInfo"');
	} catch {
		return false;
	}
}

export default async function (pi: ExtensionAPI) {
	if (process.env.PI_BLOCKBENCH_MCP === "off") return;

	let misses = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let checking = false;

	const registered = () => pi.getMcpServers().some((s) => s.name === NAME);

	const check = async () => {
		if (checking) return;
		checking = true;
		try {
			const up = await probe(MCP_URL);
			if (up) {
				misses = 0;
				if (!registered()) {
					pi.registerMcpServer(NAME, {
						url: MCP_URL,
						description:
							"Blockbench desktop editor: create/edit voxel-style models, textures, animations; export glTF",
					});
				}
			} else if (registered() && ++misses >= MISSES_BEFORE_DROP) {
				misses = 0;
				pi.unregisterMcpServer(NAME);
			}
		} catch {
			// a background check must never reject into an unhandled crash
		} finally {
			checking = false;
		}
	};

	// Awaited during load, so a running Blockbench joins the startup connect like an mcp.json entry.
	// A refused localhost connection fails at once; only a hung server costs the probe timeout.
	await check();

	pi.on("session_start", () => {
		if (timer) clearInterval(timer);
		timer = setInterval(() => void check(), POLL_MS);
		timer.unref?.();
	});

	pi.on("session_shutdown", () => {
		if (timer) clearInterval(timer);
		timer = undefined;
	});
}
