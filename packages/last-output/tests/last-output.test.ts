import { afterEach, describe, expect, it, vi } from "vitest";
import registerExtension, {
	STATUS_KEY,
	formatAbsolute,
	formatAge,
	formatLabel,
	lastOutputAt,
	messageTimestamp,
	readSettings,
} from "../index";

const NOW = new Date(2026, 11, 15, 9, 30, 0).getTime(); // local time, so clock asserts stay timezone-free

interface Harness {
	fire(event: string, payload?: unknown): Promise<void>;
	status(): string | undefined;
	statuses: Array<string | undefined>;
	handled: string[];
	/** 模拟会话被替换：此后读 ctx.hasUI 会抛错（Pi 的真实行为）。 */
	goStale(): void;
}

function harness(options: { settings?: Record<string, unknown>; branch?: unknown[]; theme?: boolean } = {}): Harness {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
	const statuses: Array<string | undefined> = [];
	const current: Record<string, string | undefined> = {};
	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
			handlers.set(event, handler);
			return () => {};
		},
		getSettings: () => options.settings ?? {},
	};
	let stale = false;
	const ctx = {
		get hasUI(): boolean {
			if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			return true;
		},
		userMessages: [],
		ui: {
			theme: options.theme === false ? undefined : { fg: (_color: string, text: string) => text },
			setStatus: (key: string, text: string | undefined) => {
				current[key] = text;
				statuses.push(text);
			},
		},
		sessionManager: { getBranch: () => options.branch ?? [] },
	};
	registerExtension(pi as never);
	return {
		fire: async (event: string, payload: unknown = {}) => {
			await handlers.get(event)?.(payload, ctx);
		},
		status: () => current[STATUS_KEY],
		statuses,
		handled: [...handlers.keys()],
		goStale: () => {
			stale = true;
		},
	};
}

function assistantEntry(timestamp: number, text = "done"): unknown {
	return {
		type: "message",
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "assistant", content: [{ type: "text", text }], timestamp },
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("readSettings", () => {
	it("defaults to enabled, both, 15s", () => {
		expect(readSettings(undefined)).toEqual({ enabled: true, format: "both", intervalSeconds: 15 });
	});

	it("honors the documented keys and clamps the interval", () => {
		expect(readSettings({ enabled: false, format: "relative", intervalSeconds: 0 })).toEqual({
			enabled: false,
			format: "relative",
			intervalSeconds: 2,
		});
		expect(readSettings({ intervalSeconds: 99999 }).intervalSeconds).toBe(3600);
	});

	it("ignores unusable values", () => {
		expect(readSettings({ format: "pretty", intervalSeconds: "fast", enabled: "no" })).toEqual({
			enabled: true,
			format: "both",
			intervalSeconds: 15,
		});
	});
});

describe("formatAbsolute", () => {
	it("shows seconds for today", () => {
		expect(formatAbsolute(new Date(2026, 11, 15, 7, 4, 5).getTime(), NOW)).toBe("07:04:05");
	});

	it("shows month-day and minute for an earlier day", () => {
		expect(formatAbsolute(new Date(2026, 11, 13, 23, 11, 42).getTime(), NOW)).toBe("12-13 23:11");
	});
});

describe("formatAge", () => {
	it("stays quiet under a minute", () => {
		expect(formatAge(NOW - 59_000, NOW)).toBeUndefined();
	});

	it("counts minutes, hours and days", () => {
		expect(formatAge(NOW - 60_000, NOW)).toBe("1 分钟前");
		expect(formatAge(NOW - 59 * 60_000, NOW)).toBe("59 分钟前");
		expect(formatAge(NOW - 60 * 60_000, NOW)).toBe("1 小时前");
		expect(formatAge(NOW - 23 * 3_600_000, NOW)).toBe("23 小时前");
		expect(formatAge(NOW - 25 * 3_600_000, NOW)).toBe("1 天前");
	});

	it("never reports a negative age", () => {
		expect(formatAge(NOW + 5_000, NOW)).toBeUndefined();
	});
});

describe("formatLabel", () => {
	it("joins clock and age", () => {
		expect(formatLabel(new Date(2026, 11, 15, 7, 4, 5).getTime(), NOW, "both")).toBe("⏱ 07:04:05 · 2 小时前");
	});

	it("drops the age right after output", () => {
		expect(formatLabel(NOW - 3_000, NOW, "both")).toBe("⏱ " + formatAbsolute(NOW - 3_000, NOW));
	});

	it("honors absolute and relative formats", () => {
		const stamp = new Date(2026, 11, 15, 7, 4, 5).getTime();
		expect(formatLabel(stamp, NOW, "absolute")).toBe("⏱ 07:04:05");
		expect(formatLabel(stamp, NOW, "relative")).toBe("⏱ 2 小时前");
	});
});

describe("lastOutputAt", () => {
	it("returns the newest assistant message", () => {
		const entries = [assistantEntry(1000), { type: "message", message: { role: "user" } }, assistantEntry(2000)];
		expect(lastOutputAt(entries)).toBe(2000);
	});

	it("skips user, system and tool entries", () => {
		const entries = [assistantEntry(1000), { type: "message", message: { role: "toolResult" } }];
		expect(lastOutputAt(entries)).toBe(1000);
	});

	it("falls back to the entry timestamp", () => {
		const entries = [{ type: "message", timestamp: "2026-12-15T01:04:05.000Z", message: { role: "assistant" } }];
		expect(lastOutputAt(entries)).toBe(Date.parse("2026-12-15T01:04:05.000Z"));
	});

	it("returns undefined without assistant output", () => {
		expect(lastOutputAt([])).toBeUndefined();
		expect(lastOutputAt([{ type: "message", message: { role: "user" } }])).toBeUndefined();
	});
});

describe("messageTimestamp", () => {
	it("accepts a positive finite number only", () => {
		expect(messageTimestamp({ timestamp: 1734000000000 })).toBe(1734000000000);
		expect(messageTimestamp({ timestamp: 0 })).toBeUndefined();
		expect(messageTimestamp({ timestamp: "1734000000000" })).toBeUndefined();
		expect(messageTimestamp(undefined)).toBeUndefined();
		expect(messageTimestamp(null)).toBeUndefined();
	});
});

describe("extension", () => {
	it("writes nothing before the first assistant output", async () => {
		const h = harness();
		await h.fire("session_start");
		expect(h.statuses).toEqual([]);
	});

	it("restores the timestamp from the branch on resume", async () => {
		const h = harness({ branch: [assistantEntry(new Date(2026, 11, 15, 7, 4, 5).getTime())] });
		await h.fire("session_start");
		expect(h.status()).toBe(formatLabel(new Date(2026, 11, 15, 7, 4, 5).getTime(), Date.now(), "both"));
	});

	it("paints the message timestamp after a turn", async () => {
		vi.useFakeTimers({ now: NOW });
		const h = harness();
		await h.fire("session_start");
		await h.fire("turn_end", { message: { role: "assistant", timestamp: NOW, content: [] } });
		expect(h.status()).toBe("⏱ " + formatAbsolute(NOW, NOW));
	});

	it("marks a run in flight and clears it when settled", async () => {
		vi.useFakeTimers({ now: NOW });
		const h = harness();
		await h.fire("session_start");
		await h.fire("turn_end", { message: { role: "assistant", timestamp: NOW } });
		await h.fire("agent_start");
		expect(h.status()).toContain("输出中…");
		await h.fire("agent_settled");
		expect(h.status()).not.toContain("输出中…");
	});

	it("refreshes the age on its own", async () => {
		vi.useFakeTimers({ now: NOW });
		const h = harness({ settings: { lastOutput: { intervalSeconds: 15 } } });
		await h.fire("session_start");
		await h.fire("turn_end", { message: { role: "assistant", timestamp: NOW - 50_000 } });
		expect(h.status()).toBe("⏱ " + formatAbsolute(NOW - 50_000, NOW));
		await vi.advanceTimersByTimeAsync(15_000);
		expect(h.status()).toContain("1 分钟前");
	});

	it("stops the timer on shutdown", async () => {
		vi.useFakeTimers({ now: NOW });
		const h = harness();
		await h.fire("session_start");
		await h.fire("turn_end", { message: { role: "assistant", timestamp: NOW } });
		const painted = h.statuses.length;
		await h.fire("session_shutdown");
		await vi.advanceTimersByTimeAsync(120_000);
		expect(h.statuses.length).toBe(painted);
	});

	it("survives a context without a theme", async () => {
		vi.useFakeTimers({ now: NOW });
		const h = harness({ theme: false });
		await h.fire("session_start");
		await h.fire("turn_end", { message: { role: "assistant", timestamp: NOW } });
		expect(h.status()).toBe("⏱ " + formatAbsolute(NOW, NOW));
	});

	it("survives a tick on a stale context", async () => {
		vi.useFakeTimers({ now: NOW });
		const h = harness();
		await h.fire("session_start");
		await h.fire("turn_end", { message: { role: "assistant", timestamp: NOW } });
		h.goStale();
		const painted = h.statuses.length;
		await vi.advanceTimersByTimeAsync(15_000);
		expect(h.statuses.length).toBe(painted);
	});

	it("writes nothing when disabled", async () => {
		vi.useFakeTimers({ now: NOW });
		const h = harness({ settings: { lastOutput: { enabled: false } }, branch: [assistantEntry(NOW)] });
		await h.fire("session_start");
		await h.fire("turn_end", { message: { role: "assistant", timestamp: NOW } });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.statuses).toEqual([]);
	});
});
