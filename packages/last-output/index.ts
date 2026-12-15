/**
 * pi-last-output — keep the time of the last assistant output visible in the footer.
 *
 * Built for people who keep several Pi windows open: on returning to a window,
 * one glance at the footer says whether this is the window you were just talking
 * to, instead of re-reading the transcript.
 *
 * Design notes:
 * - Footer status via `ctx.ui.setStatus()`, refreshed on a timer, because Pi
 *   enables terminal focus reporting only alongside mouse mode and handles
 *   `CSI I` / `CSI O` internally: focus changes never reach an extension.
 * - The timestamp comes from the assistant message itself (`message.timestamp`),
 *   not from the handler's own clock, so a resumed session shows real history.
 * - Text only; no status is written before the first assistant output, and
 *   nothing at all in non-TUI modes (`-p`, `--json`).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const STATUS_KEY = "pi-last-output";

export type LastOutputFormat = "both" | "absolute" | "relative";

export interface LastOutputSettings {
	enabled: boolean;
	format: LastOutputFormat;
	intervalSeconds: number;
}

const DEFAULT_INTERVAL_SECONDS = 15;
const MIN_INTERVAL_SECONDS = 2;
const MAX_INTERVAL_SECONDS = 3600;

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

/** Settings live under `lastOutput` in Pi's settings file. Anything unusable falls back to the default. */
export function readSettings(raw: unknown): LastOutputSettings {
	const block = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const format: LastOutputFormat =
		block.format === "absolute" || block.format === "relative" ? block.format : "both";
	const requested = block.intervalSeconds;
	const intervalSeconds =
		typeof requested === "number" && Number.isFinite(requested)
			? Math.min(MAX_INTERVAL_SECONDS, Math.max(MIN_INTERVAL_SECONDS, Math.round(requested)))
			: DEFAULT_INTERVAL_SECONDS;
	return { enabled: block.enabled !== false, format, intervalSeconds };
}

/** Clock time in the local zone; seconds only on the same day, otherwise month-day and minute. */
export function formatAbsolute(timestamp: number, now: number): string {
	const then = new Date(timestamp);
	const current = new Date(now);
	const sameDay =
		then.getFullYear() === current.getFullYear() &&
		then.getMonth() === current.getMonth() &&
		then.getDate() === current.getDate();
	const clock = `${pad(then.getHours())}:${pad(then.getMinutes())}:${pad(then.getSeconds())}`;
	if (sameDay) return clock;
	return `${pad(then.getMonth() + 1)}-${pad(then.getDate())} ${pad(then.getHours())}:${pad(then.getMinutes())}`;
}

/** Coarse age, or `undefined` while the output is fresher than a minute (the clock already says it). */
export function formatAge(timestamp: number, now: number): string | undefined {
	const seconds = Math.floor(Math.max(0, now - timestamp) / 1000);
	if (seconds < 60) return undefined;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.floor(hours / 24)} 天前`;
}

/** The footer text: `⏱ 12:34:56 · 3 分钟前`, trimmed to the configured format. */
export function formatLabel(timestamp: number, now: number, format: LastOutputFormat): string {
	const absolute = format === "relative" ? undefined : formatAbsolute(timestamp, now);
	const age = format === "absolute" ? undefined : formatAge(timestamp, now);
	return `⏱ ${[absolute, age].filter((part): part is string => Boolean(part)).join(" · ")}`;
}

export function messageTimestamp(message: unknown): number | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	const stamp = (message as { timestamp?: unknown }).timestamp;
	return typeof stamp === "number" && Number.isFinite(stamp) && stamp > 0 ? stamp : undefined;
}

/**
 * Timestamp of the newest assistant message on the current branch, so a resumed
 * session shows the real last output instead of a blank footer. Falls back to the
 * session entry timestamp for messages stored without one.
 */
export function lastOutputAt(entries: readonly unknown[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index] as { type?: unknown; timestamp?: unknown; message?: unknown } | undefined;
		if (!entry || entry.type !== "message") continue;
		const message = entry.message as { role?: unknown } | undefined;
		if (message?.role !== "assistant") continue;
		const stamp = messageTimestamp(message);
		if (stamp !== undefined) return stamp;
		const parsed = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

export default function (pi: ExtensionAPI) {
	// Settings are read on session_start, not at load time: Pi rejects "action"
	// calls such as getSettings() while extensions are still loading.
	let settings: LastOutputSettings = readSettings(undefined);
	let active = false;
	let lastAt: number | undefined;
	let running = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let ctx: ExtensionContext | undefined;

	/** Repaint from stored state. A throwing stale context (session swapped under the timer) is ignored. */
	function paint(): void {
		const current = ctx;
		if (!active || lastAt === undefined) return;
		const text = formatLabel(lastAt, Date.now(), settings.format) + (running ? " · 输出中…" : "");
		try {
			// hasUI is a getter on the context: it throws for a stale context, so it must be inside the try.
			if (!current?.hasUI) return;
			const theme = current.ui.theme as { fg?: (color: string, text: string) => string } | undefined;
			current.ui.setStatus(STATUS_KEY, theme?.fg ? theme.fg("dim", text) : text);
		} catch {
			// A context that outlived its session is not worth reporting.
		}
	}

	function stopTimer(): void {
		if (timer) clearInterval(timer);
		timer = undefined;
	}

	function startTimer(): void {
		stopTimer();
		timer = setInterval(paint, settings.intervalSeconds * 1000);
		timer.unref?.();
	}

	pi.on("session_start", async (_event, context) => {
		settings = readSettings((pi.getSettings() as Record<string, unknown> | undefined)?.lastOutput);
		active = settings.enabled;
		if (!active) {
			stopTimer();
			ctx = undefined;
			return;
		}
		ctx = context;
		lastAt = lastOutputAt(context.sessionManager.getBranch());
		running = false;
		paint();
		if (context.hasUI) startTimer();
	});

	pi.on("turn_end", async (event, context) => {
		if (!active) return;
		ctx = context;
		lastAt = messageTimestamp(event.message) ?? Date.now();
		paint();
	});

	pi.on("agent_start", async (_event, context) => {
		if (!active) return;
		ctx = context;
		running = true;
		paint();
	});

	pi.on("agent_settled", async (_event, context) => {
		if (!active) return;
		ctx = context;
		running = false;
		paint();
	});

	pi.on("session_shutdown", async () => {
		stopTimer();
	});
}
