import { afterEach, describe, expect, it } from "vitest";
import registerExtension, { normalizeName } from "../index";

const ENTRY_TYPE = "pi-autoname";

interface Harness {
	/** Run the `agent_settled` handler (the automatic path). */
	settle(): Promise<void>;
	/** Run the `/autoname` command handler (the explicit path). */
	command(): Promise<void>;
	names: string[];
	entries: Array<{ customType: string; data: unknown }>;
	streamCalls: unknown[];
}

function conversation(): unknown[] {
	return [
		{
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: "Please explain how the prompt cache works and when it helps." }],
			},
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "A prompt cache reuses the computation of an unchanged prefix." }],
			},
		},
	];
}

function harness(
	options: {
		settings?: Record<string, unknown>;
		sessionName?: string;
		branch?: unknown[];
		entries?: unknown[];
		model?: unknown;
		response?: unknown;
		/** One response per naming call, for retry behavior. */
		responses?: unknown[];
		availableModel?: unknown;
	} = {},
): Harness {
	let settled: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
	let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const names: string[] = [];
	const entries: Array<{ customType: string; data: unknown }> = [];
	const streamCalls: unknown[] = [];
	let responseIndex = 0;

	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
			if (event === "agent_settled") settled = handler;
			return () => {};
		},
		registerCommand(_name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			command = definition.handler;
		},
		getSettings: () => options.settings ?? {},
		setSessionName: (name: string) => names.push(name),
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
	};

	const ctx = {
		sessionManager: {
			getSessionName: () => options.sessionName,
			getBranch: () => options.branch ?? [],
			getSessionId: () => "session-test",
			buildContextEntries: () => options.entries ?? conversation(),
		},
		model: "model" in options ? options.model : { provider: "fake", id: "model", reasoning: false },
		modelRegistry: {
			find: () => options.availableModel,
			streamSimple: (model: unknown, _context: unknown, requestOptions: unknown) => {
				streamCalls.push({ model, requestOptions });
				const next = options.responses
					? options.responses[Math.min(responseIndex++, options.responses.length - 1)]
					: options.response;
				return {
					result: async () =>
						next ?? { stopReason: "stop", content: [{ type: "text", text: "Auth token refresh" }] },
				};
			},
		},
		signal: undefined,
		hasUI: false,
		ui: { notify: () => {} },
	};

	registerExtension(pi as never);

	return {
		settle: async () => {
			await settled?.({}, ctx);
		},
		command: async () => {
			await command?.("", ctx);
		},
		names,
		entries,
		streamCalls,
	};
}

afterEach(() => {
	delete process.env.PI_SUBAGENT_ID;
	delete process.env.PI_SUBAGENT_SESSION;
});

describe("normalizeName", () => {
	it("keeps a plain title", () => {
		expect(normalizeName("Auth token refresh", 6)).toBe("Auth token refresh");
	});

	it("strips quotes, backticks and a title label", () => {
		expect(normalizeName('  "Fix auth flow"  ', 6)).toBe("Fix auth flow");
		expect(normalizeName("`Refactor parser`", 6)).toBe("Refactor parser");
		expect(normalizeName("Title: Session naming", 6)).toBe("Session naming");
	});

	it("drops trailing punctuation and collapses whitespace", () => {
		expect(normalizeName("Add retry logic.\n\n", 6)).toBe("Add retry logic");
		expect(normalizeName("Fix   auth\ttokens", 6)).toBe("Fix auth tokens");
	});

	it("rejects a title over the word cap", () => {
		expect(normalizeName("One two three four five six seven", 6)).toBeUndefined();
		expect(normalizeName("One two three four five six seven", 7)).toBe("One two three four five six seven");
	});

	it("rejects a Latin title over the character cap", () => {
		expect(normalizeName("a".repeat(61), 6)).toBeUndefined();
	});

	it("caps CJK titles by character count instead of words", () => {
		expect(normalizeName("前缀缓存概念解释", 6)).toBe("前缀缓存概念解释");
		expect(normalizeName("这是一段超过二十四个字符的中文标题用于测试字符上限是否生效并且继续延长", 6)).toBeUndefined();
	});

	it("rejects empty input", () => {
		expect(normalizeName("   ", 6)).toBeUndefined();
		expect(normalizeName('""', 6)).toBeUndefined();
	});
});

describe("automatic naming", () => {
	it("names an unnamed session and records the attempt", async () => {
		const h = harness();
		await h.settle();
		expect(h.names).toEqual(["Auth token refresh"]);
		expect(h.entries).toEqual([{ customType: ENTRY_TYPE, data: expect.objectContaining({ name: "Auth token refresh" }) }]);
	});

	it("never renames a session that already has a name", async () => {
		const h = harness({ sessionName: "Mine" });
		await h.settle();
		expect(h.names).toEqual([]);
		expect(h.streamCalls).toEqual([]);
	});

	it("does not attempt twice in one branch", async () => {
		const h = harness({ branch: [{ type: "custom", customType: ENTRY_TYPE, data: { skipped: true } }] });
		await h.settle();
		expect(h.names).toEqual([]);
	});

	it("records a skip when the draft is unusable", async () => {
		const h = harness({ response: { stopReason: "stop", content: [{ type: "text", text: "" }] } });
		await h.settle();
		expect(h.names).toEqual([]);
		expect(h.entries).toEqual([{ customType: ENTRY_TYPE, data: expect.objectContaining({ skipped: true }) }]);
	});

	it("stays silent in subagent sessions", async () => {
		process.env.PI_SUBAGENT_ID = "sub-1";
		const h = harness();
		await h.settle();
		expect(h.names).toEqual([]);
		expect(h.entries).toEqual([]);
	});

	it("waits for a request that states a subject", async () => {
		const short = harness({
			entries: [
				{ type: "message", message: { role: "user", content: [{ type: "text", text: "继续" }] } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的" }] } },
			],
		});
		await short.settle();
		expect(short.names).toEqual([]);
	});

	it("honors enabled: false", async () => {
		const h = harness({ settings: { autoName: { enabled: false } } });
		await h.settle();
		expect(h.names).toEqual([]);
	});

	it("uses the configured model when it can be resolved", async () => {
		const configured = { provider: "other", id: "small", reasoning: false };
		const h = harness({ settings: { autoName: { model: "other/small" } }, availableModel: configured });
		await h.settle();
		expect(h.streamCalls).toHaveLength(1);
		expect((h.streamCalls[0] as { model: unknown }).model).toBe(configured);
	});

	it("skips the naming call when the configured model is unknown", async () => {
		const h = harness({ settings: { autoName: { model: "other/missing" } } });
		await h.settle();
		expect(h.names).toEqual([]);
		expect(h.streamCalls).toEqual([]);
	});

	it("skips when the active model is unavailable", async () => {
		const h = harness({ model: undefined });
		await h.settle();
		expect(h.streamCalls).toEqual([]);
	});

	it("retries a truncated answer with a bigger budget, then records the skip", async () => {
		const retried = harness({
			model: { provider: "fake", id: "reasoner", reasoning: true },
			responses: [{ stopReason: "length", content: [] }, { stopReason: "length", content: [] }, { stopReason: "length", content: [] }],
		});
		await retried.settle();
		expect(retried.streamCalls).toHaveLength(3);
		expect(retried.names).toEqual([]);
		expect(retried.entries).toEqual([{ customType: ENTRY_TYPE, data: expect.objectContaining({ skipped: true }) }]);
	});
});

describe("/autoname", () => {
	it("renames a session that already has a name", async () => {
		const h = harness({ sessionName: "Mine" });
		await h.command();
		expect(h.names).toEqual(["Auth token refresh"]);
	});

	it("works when automatic naming is disabled", async () => {
		const h = harness({ settings: { autoName: { enabled: false } } });
		await h.command();
		expect(h.names).toEqual(["Auth token refresh"]);
	});
});
