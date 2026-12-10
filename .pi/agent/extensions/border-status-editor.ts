import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Component, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { getCapabilities, hyperlink, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Published by next-prompt.ts; duplicated rather than imported so neither extension loads the other.
const SUGGESTION_CHANNEL = "next-prompt:suggestion";
// The fake cursor Editor draws at the end of an empty line; ghost text goes right after it.
const EMPTY_CURSOR = "\x1b[7m \x1b[0m";

function fitBorder(
	left: string,
	right: string,
	width: number,
	border: (text: string) => string,
	fill: (text: string) => string = border,
): string {
	if (width <= 0) return "";
	if (width === 1) return border("─");

	let leftText = left;
	let rightText = right;
	const fixedWidth = 2;
	const minimumGap = 3;

	while (
		fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
		visibleWidth(rightText) > 0
	) {
		rightText = truncateToWidth(rightText, Math.max(0, visibleWidth(rightText) - 1), "");
	}
	while (
		fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
		visibleWidth(leftText) > 0
	) {
		leftText = truncateToWidth(leftText, Math.max(0, visibleWidth(leftText) - 1), "");
	}

	const gapWidth = Math.max(0, width - fixedWidth - visibleWidth(leftText) - visibleWidth(rightText));
	return `${border("─")}${leftText}${fill("─".repeat(gapWidth))}${rightText}${border("─")}`;
}

function formatCwd(cwd: string): string {
	const home = process.env.HOME;
	if (home && cwd.startsWith(home)) {
		return `~${cwd.slice(home.length)}`;
	}
	return cwd;
}

function formatContext(ctx: ExtensionContext): string {
	const usage = ctx.getContextUsage();
	const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
	if (!contextWindow || !usage || usage.percent === null) {
		return "?%";
	}
	return `${Math.round(usage.percent)}%/${(contextWindow / 1000).toFixed(0)}k`;
}

type ThemeColor = "error" | "thinkingHigh" | "warning" | "text";

// From oh-my-pi: a level starts at its percent or its token count, whichever comes first, so a
// 1M window warns at 150k used rather than 500k — quality degrades long before the window is full.
const CONTEXT_LEVELS: readonly { color: ThemeColor; percent: number; tokens: number }[] = [
	{ color: "error", percent: 90, tokens: 500_000 },
	{ color: "thinkingHigh", percent: 70, tokens: 270_000 },
	{ color: "warning", percent: 50, tokens: 150_000 },
];

export function contextColor(percent: number | null, contextWindow: number): ThemeColor {
	if (percent === null || !Number.isFinite(percent) || percent <= 0) return "text";
	for (const level of CONTEXT_LEVELS) {
		const start = contextWindow > 0 ? Math.min(level.percent, (level.tokens / contextWindow) * 100) : level.percent;
		if (percent >= start) return level.color;
	}
	return "text";
}

export interface GitCounts {
	unstaged: number;
	staged: number;
	untracked: number;
}

export function parsePorcelain(stdout: string): GitCounts {
	const counts: GitCounts = { unstaged: 0, staged: 0, untracked: 0 };
	for (const line of stdout.split("\n")) {
		if (line.length < 2) continue;
		const x = line[0];
		const y = line[1];
		if (x === "?" && y === "?") {
			counts.untracked++;
			continue;
		}
		if (x !== " ") counts.staged++;
		if (y !== " ") counts.unstaged++;
	}
	return counts;
}

export type CacheState =
	| { state: "warm"; expiresAt: number }
	| { state: "cold"; reason: "expired" | "model changed" | "thinking changed" | "compacted" };

interface BranchEntry {
	type: string;
	timestamp?: string;
	kind?: string;
	provider?: string;
	model?: string;
	usage?: { cacheRead?: number; cacheWrite?: number };
	message?: { role?: string; provider?: string; model?: string; usage?: { cacheRead?: number; cacheWrite?: number } };
}

/**
 * The prompt cache as of `now`, from the session branch: the newest request that read or wrote the
 * cache (an assistant message, or a refresh by pi's own cache warmer, logged as a `cache_warm` usage
 * entry) plus the model's TTL. A model/thinking change or compaction after that request means the next
 * one re-sends the prefix. Null when nothing was cached or the model has no known TTL.
 */
export function cacheState(
	branch: readonly BranchEntry[],
	model: { provider?: string; id?: string; promptCache?: { short?: number; long?: number } } | undefined,
	now: number,
	retention: "short" | "long" = process.env.PI_CACHE_RETENTION === "long" ? "long" : "short",
): CacheState | null {
	const ttlSeconds = model?.promptCache?.[retention];
	if (!ttlSeconds) return null;
	let changed: "model changed" | "thinking changed" | "compacted" | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "model_change") changed ??= "model changed";
		else if (entry.type === "thinking_level_change") changed ??= "thinking changed";
		else if (entry.type === "compaction") changed ??= "compacted";
		const request =
			entry.type === "message" && entry.message?.role === "assistant"
				? { usage: entry.message.usage, provider: entry.message.provider, model: entry.message.model }
				: entry.type === "usage" && entry.kind === "cache_warm"
					? { usage: entry.usage, provider: entry.provider, model: entry.model }
					: undefined;
		if (!request || !((request.usage?.cacheRead ?? 0) + (request.usage?.cacheWrite ?? 0) > 0)) continue;
		if (changed) return { state: "cold", reason: changed };
		if (request.model !== model?.id || (request.provider && request.provider !== model?.provider)) {
			return { state: "cold", reason: "model changed" };
		}
		const at = Date.parse(entry.timestamp ?? "");
		if (!Number.isFinite(at)) return null;
		const expiresAt = at + ttlSeconds * 1000;
		return expiresAt > now ? { state: "warm", expiresAt } : { state: "cold", reason: "expired" };
	}
	return null;
}

export function formatRemaining(ms: number): string {
	const minutes = Math.max(1, Math.ceil(ms / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const rest = minutes % 60;
	return rest ? `${Math.floor(minutes / 60)}h${rest.toString().padStart(2, "0")}m` : `${Math.floor(minutes / 60)}h`;
}

const DROP_ORDER = ["cwd", "counts", "pr"] as const;

/**
 * Render with the fewest segments dropped that fits `maxWidth`, dropping in `order`. Whole segments go
 * before anything is cut mid-word; if even the minimum overflows, fitBorder truncates what is left.
 */
export function fitSegments(render: (dropped: ReadonlySet<string>) => string, order: readonly string[], maxWidth: number): string {
	const dropped = new Set<string>();
	let text = render(dropped);
	for (const segment of order) {
		if (visibleWidth(text) <= maxWidth) break;
		dropped.add(segment);
		text = render(dropped);
	}
	return text;
}

function formatThinking(level: string): string {
	return level === "off" ? "off" : level;
}

const SHORT_THINKING: Record<string, string> = { minimal: "min", medium: "med" };

/** `anthropic/claude-opus-5-5 · medium` → `opus-5-5 · med`, for when the full label would crowd out context and branch. */
export function compactModelLabel(id: string | undefined, thinking: string): string {
	const model = id ? id.replace(/^claude-/, "") : "no model";
	return `${model} · ${SHORT_THINKING[thinking] ?? formatThinking(thinking)}`;
}

/**
 * A phone-sized pane: narrow, or short (an on-screen keyboard takes half the rows). `PI_COMPACT=1|0`
 * forces it either way. Duplicated in todo-md.ts and recap.ts; extensions do not import each other.
 */
export function isCompact(columns: number | undefined, rows: number | undefined): boolean {
	const force = process.env.PI_COMPACT;
	if (force === "1" || force === "on") return true;
	if (force === "0" || force === "off") return false;
	return (columns ?? Infinity) < 72 || (rows ?? Infinity) < 36;
}

function formatElapsed(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}m${seconds.toString().padStart(2, "0")}s`;
}

interface PullRequest {
	number: number;
	state: string;
	isDraft: boolean;
	url?: string;
}

// The URL is written inside an OSC 8 sequence, so anything that could end it early is refused.
const SAFE_URL = /^https:\/\/[^\s\x00-\x1f\x7f-\x9f]+$/;

const PR_RECHECK_MS = 60_000;

function parsePullRequest(stdout: string): PullRequest | undefined {
	try {
		const data = JSON.parse(stdout) as Partial<PullRequest>;
		if (typeof data.number !== "number") return undefined;
		return {
			number: data.number,
			state: String(data.state ?? "OPEN"),
			isDraft: data.isDraft === true,
			url: typeof data.url === "string" && SAFE_URL.test(data.url) ? data.url : undefined,
		};
	} catch {
		return undefined;
	}
}

class EmptyFooter implements Component {
	render(): string[] {
		return [];
	}

	invalidate(): void {}
}

export default function (pi: ExtensionAPI) {
	let isWorking = false;
	let workStart = 0;
	let spinnerIndex = 0;
	let spinnerTimer: ReturnType<typeof setInterval> | undefined;
	let activeTui: TUI | undefined;
	let sessionGeneration = 0;
	const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
	let suggestion: string | null = null;
	let cache: CacheState | null = null;
	let cacheTimer: ReturnType<typeof setInterval> | undefined;

	// Recomputed from the branch on events and on a tick rather than per render: the spinner renders
	// every 80ms, and the tick is what notices a refresh by pi's cache warmer, which fires no event.
	const computeCache = (ctx: ExtensionContext) => {
		try {
			cache = cacheState(ctx.sessionManager.getBranch() as BranchEntry[], ctx.model, Date.now());
		} catch {
			// a stale ctx after session replacement; the next session recomputes
		}
		activeTui?.requestRender();
	};
	// The change entries land as the event fires, so read the branch a tick later.
	const computeCacheSoon = (_event: unknown, ctx: ExtensionContext) => void setTimeout(() => computeCache(ctx), 0);
	pi.on("message_end", computeCacheSoon);
	pi.on("session_compact", computeCacheSoon);
	pi.on("model_select", computeCacheSoon);
	pi.on("thinking_level_select", computeCacheSoon);

	pi.events.on(SUGGESTION_CHANNEL, (data) => {
		const text = (data as { text?: unknown } | undefined)?.text;
		suggestion = typeof text === "string" && text ? text : null;
		activeTui?.requestRender();
	});

	const stopSpinner = () => {
		if (spinnerTimer) {
			clearInterval(spinnerTimer);
			spinnerTimer = undefined;
		}
	};

	pi.on("agent_start", () => {
		isWorking = true;
		workStart = Date.now();
		stopSpinner();
		spinnerTimer = setInterval(() => {
			spinnerIndex = (spinnerIndex + 1) % spinnerFrames.length;
			activeTui?.requestRender();
		}, 80);
		activeTui?.requestRender();
	});

	pi.on("agent_end", () => {
		isWorking = false;
		stopSpinner();
		activeTui?.requestRender();
	});

	pi.on("session_shutdown", () => {
		sessionGeneration++;
		stopSpinner();
		if (cacheTimer) clearInterval(cacheTimer);
		cacheTimer = undefined;
		cache = null;
		activeTui = undefined;
	});

	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setWorkingVisible(false);
		ctx.ui.setFooter(() => new EmptyFooter());

		// ctx is invalidated on session replacement and every getter on it throws
		// once stale. pi.on() has no unsubscribe, so the agent_end handler below
		// outlives its session: gate deferred work on this session still being the
		// current one, and read cwd eagerly while ctx is known good.
		const generation = ++sessionGeneration;
		const sessionCwd = ctx.cwd;
		const isCurrent = () => generation === sessionGeneration;

		computeCache(ctx);
		if (cacheTimer) clearInterval(cacheTimer);
		cacheTimer = setInterval(() => {
			if (isCurrent()) computeCache(ctx);
		}, 15_000);
		cacheTimer.unref?.();

		let branch: string | undefined;
		let counts: GitCounts = { unstaged: 0, staged: 0, untracked: 0 };
		let pr: PullRequest | undefined;
		let prBranch: string | undefined;
		let prCheckedAt = 0;
		let prInFlight = false;

		// gh hits the network, so it runs apart from the git refresh and is throttled:
		// always on a branch change, otherwise at most once a minute (catches a PR
		// opened mid-session). A failed lookup keeps the last answer; only gh saying
		// there is no PR clears it.
		const refreshPullRequest = async () => {
			const forBranch = branch;
			if (!forBranch) {
				pr = undefined;
				prBranch = undefined;
				return;
			}
			const branchChanged = forBranch !== prBranch;
			if (prInFlight || (!branchChanged && Date.now() - prCheckedAt < PR_RECHECK_MS)) return;
			if (branchChanged) pr = undefined;
			prInFlight = true;
			try {
				const result = await pi
					.exec("gh", ["pr", "view", forBranch, "--json", "number,state,isDraft,url"], {
						cwd: sessionCwd,
						timeout: 10_000,
					})
					.catch(() => undefined);
				if (!isCurrent() || forBranch !== branch || !result) return;
				if (result.code === 0) {
					pr = parsePullRequest(result.stdout);
				} else if (/no pull requests found/i.test(result.stderr ?? "")) {
					pr = undefined;
				} else {
					return;
				}
				prBranch = forBranch;
				prCheckedAt = Date.now();
				activeTui?.requestRender();
			} finally {
				prInFlight = false;
			}
		};

		const refreshBranch = async () => {
			if (!isCurrent()) return;
			try {
				const result = await pi
					.exec("git", ["branch", "--show-current"], { cwd: sessionCwd })
					.catch(() => undefined);
				if (!isCurrent()) return;
				const stdout = result?.stdout.trim();
				branch = stdout && stdout.length > 0 ? stdout : undefined;
				const status = await pi
					.exec("git", ["status", "--porcelain"], { cwd: sessionCwd })
					.catch(() => undefined);
				if (!isCurrent()) return;
				counts = parsePorcelain(status?.stdout ?? "");
				activeTui?.requestRender();
				void refreshPullRequest().catch(() => {});
			} catch {
				// a background refresh must never reject into an unhandled crash
			}
		};
		void refreshBranch();
		pi.on("agent_end", () => void refreshBranch());

		class BorderStatusEditor extends CustomEditor {
			constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
				super(tui, theme, keybindings, { paddingX: 2 });
				activeTui = tui;
			}

			/** Ghost text shows only in an empty editor with no autocomplete open, so Tab/→ have nothing else to do. */
			private ghost(): string | null {
				if (!suggestion || !isCurrent() || this.getText() !== "" || this.isShowingAutocomplete()) return null;
				return suggestion;
			}

			handleInput(data: string): void {
				const ghost = this.ghost();
				if (ghost && (matchesKey(data, "tab") || matchesKey(data, "right"))) {
					suggestion = null;
					this.setText(ghost);
					activeTui?.requestRender();
					return;
				}
				super.handleInput(data);
			}

			private withGhost(line: string, ghost: string, width: number): string {
				const at = line.indexOf(EMPTY_CURSOR);
				if (at === -1) return line;
				const prefix = line.slice(0, at + EMPTY_CURSOR.length);
				const room = width - visibleWidth(prefix) - 1;
				if (room < 4) return line;
				const text = ctx.ui.theme.fg("dim", truncateToWidth(ghost, room, "…"));
				const body = prefix + text;
				return body + " ".repeat(Math.max(0, width - visibleWidth(body)));
			}

			render(width: number): string[] {
				const lines = super.render(width);
				if (lines.length < 2) return lines;
				if (!isCurrent()) return lines;

				try {
					const thm = ctx.ui.theme;
					const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
					const thinking = pi.getThinkingLevel();
					const topLeft = isWorking
						? thm.fg("accent", ` ${spinnerFrames[spinnerIndex]} ${formatElapsed(Date.now() - workStart)} `)
						: "";
					const topRight = !cache
						? ""
						: cache.state === "warm" && cache.expiresAt > Date.now()
							? thm.fg("muted", ` cache ${formatRemaining(cache.expiresAt - Date.now())} `)
							: thm.fg("warning", ` cache cold (${cache.state === "cold" ? cache.reason : "expired"}) `);
					const fullLeft = thm.fg("accent", ` ${model} · ${formatThinking(thinking)} `);
					const prColor =
						pr?.state === "MERGED"
							? "accent"
							: pr?.state === "CLOSED"
								? "error"
								: pr?.isDraft
									? "muted"
									: "success";
					const text = (s: string) => thm.fg("text", s);
					const usage = ctx.getContextUsage();
					const contextText = thm.fg(
						contextColor(usage?.percent ?? null, usage?.contextWindow ?? ctx.model?.contextWindow ?? 0),
						formatContext(ctx),
					);
					const countText = [
						counts.unstaged ? thm.fg("warning", `*${counts.unstaged}`) : "",
						counts.staged ? thm.fg("success", `+${counts.staged}`) : "",
						counts.untracked ? thm.fg("muted", `?${counts.untracked}`) : "",
					]
						.filter(Boolean)
						.join(" ");
					const prLabel = pr ? thm.fg(prColor, `#${pr.number}`) : "";
					const prText =
						pr && prBranch === branch
							? pr.url && getCapabilities().hyperlinks
								? hyperlink(prLabel, pr.url)
								: prLabel
							: "";
					// Context and branch are pinned; the rest drop, in DROP_ORDER, before anything is cut mid-word.
					const renderRight = (dropped: ReadonlySet<string>) => {
						const parts = [` ${contextText}`];
						if (!dropped.has("cwd")) parts.push(text(formatCwd(sessionCwd)));
						let head = parts.join(text(" · "));
						if (branch) {
							const inner = [text(branch)];
							if (countText && !dropped.has("counts")) inner.push(countText);
							if (prText && !dropped.has("pr")) inner.push(prText);
							head += `${dropped.has("cwd") ? text(" · ") : text(" ")}${text("(")}${inner.join(" ")}${text(")")}`;
						}
						return `${head} `;
					};
					// The model label is the one thing that never drops, so on a narrow pane it would push out
					// the pinned context and branch; shorten it rather than let fitBorder cut those.
					const pinned = visibleWidth(renderRight(new Set(DROP_ORDER)));
					const bottomLeft =
						width - 5 - visibleWidth(fullLeft) < pinned
							? thm.fg("accent", ` ${compactModelLabel(ctx.model?.id, thinking)} `)
							: fullLeft;
					const rightRoom = width - 2 - visibleWidth(bottomLeft) - 3;
					const bottomRight = fitSegments(renderRight, DROP_ORDER, rightRoom);
					const borderColor = (text: string) => this.borderColor(text);

					const top = fitBorder(topLeft, topRight, width, borderColor);
					const bottom = fitBorder(bottomLeft, bottomRight, width, borderColor);
					// Autocomplete rows are appended after the bottom border; keep them below ours.
					const acHeight = ((this as any).renderedAutocompleteHeight as number | undefined) ?? 0;
					const borderIndex = lines.length - 1 - acHeight;
					const content = lines.slice(1, borderIndex);
					const ghost = this.ghost();
					if (ghost && content.length > 0) content[0] = this.withGhost(content[0], ghost, width);
					const autocomplete = lines.slice(borderIndex + 1);
					// The blank rows around the input are padding; on a phone they are two rows of transcript.
					if (isCompact(width, activeTui?.terminal.rows)) return [top, ...content, bottom, ...autocomplete];
					return [top, "", ...content, "", bottom, ...autocomplete];
				} catch {
					return lines;
				}
			}
		}

		ctx.ui.setEditorComponent((tui, theme, keybindings) => new BorderStatusEditor(tui, theme, keybindings));
	});
}
