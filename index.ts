/**
 * pi-autoname — name new sessions from what they are about.
 *
 * One side call after the first settled turn produces a short, subject-focused
 * title and sets it with `pi.setSessionName()`. The title lands in Pi's session
 * picker instead of "first message, truncated".
 *
 * Design notes:
 * - Fires once per session, recorded as a session entry so reload, fork, tree
 *   navigation, and compaction cannot make it fire twice.
 * - Never renames a session that already has a name (yours, `/name`, `--name`,
 *   or a resume), and never touches subagent sessions.
 * - Sends only a bounded excerpt of the conversation: no system prompt, no
 *   tools, no cache writes, lowest thinking level.
 * - A failed or unusable answer is skipped silently. A missing name is a small
 *   problem; a wrong name is a bigger one.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";

const ENTRY_TYPE = "pi-autoname";
/** PI_AUTONAME_DEBUG=1 appends the naming decisions to stderr, for support and CI. */
function debug(...parts: unknown[]): void {
	if (!process.env.PI_AUTONAME_DEBUG) return;
	process.stderr.write(`[pi-autoname] ${parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ")}\n`);
}
/** Names longer than this are rejected rather than truncated mid-word. */
const MAX_NAME_CHARS = 60;
/** Prompt budget: enough to see the subject, far from a full transcript. */
const MAX_PROMPT_CHARS = 3_000;
const DEFAULT_MAX_WORDS = 6;

interface AutoNameSettings {
	enabled: boolean;
	/** "provider/modelId" for the naming call; default: the active model. */
	model?: string;
	/** Word cap for space-separated titles (CJK titles are capped by characters). */
	maxWords: number;
}

function readSettings(pi: ExtensionAPI): AutoNameSettings {
	const raw = (pi.getSettings() as Record<string, unknown> | undefined)?.autoName;
	const block = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const model = typeof block.model === "string" && block.model.includes("/") ? block.model : undefined;
	const maxWords =
		typeof block.maxWords === "number" && Number.isInteger(block.maxWords) && block.maxWords >= 2 && block.maxWords <= 20
			? block.maxWords
			: DEFAULT_MAX_WORDS;
	return { enabled: block.enabled !== false, model, maxWords };
}

function isSubagent(): boolean {
	return Boolean(process.env.PI_SUBAGENT_ID || process.env.PI_SUBAGENT_SESSION);
}

/** Already attempted in this branch? Recorded as a custom entry, so it survives reload and fork. */
function wasAttempted(ctx: ExtensionContext): boolean {
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === ENTRY_TYPE) return true;
	}
	return false;
}

function textOf(message: Message): string {
	if (!("content" in message) || !Array.isArray(message.content)) return "";
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, Math.floor(limit * 0.7))}\n…\n${text.slice(-Math.floor(limit * 0.3))}`;
}

/** The first request states the goal; the last exchange tells what it became. */
function buildExcerpt(ctx: ExtensionContext): string | undefined {
	const messages = ctx.sessionManager
		.buildContextEntries()
		.filter((entry) => entry.type === "message")
		.map((entry) => (entry as { message: Message }).message);

	const users: string[] = [];
	let lastAssistant = "";
	for (const message of messages) {
		if (message.role === "user") {
			const text = textOf(message);
			if (text) users.push(text);
		} else if (message.role === "assistant") {
			const text = textOf(message);
			if (text) lastAssistant = text;
		}
	}
	if (users.length === 0 || !lastAssistant) return undefined;
	// A one-word reply carries no subject; naming it would be invention, not
	// extraction. Wait for a request that actually says what the session is about.
	if (users[0].trim().length < 20 && users.length < 2) return undefined;

	const parts = [`First request:\n${clip(users[0], 1_200)}`];
	if (users.length > 1) parts.push(`Latest request:\n${clip(users[users.length - 1], 800)}`);
	parts.push(`Last reply:\n${clip(lastAssistant, 800)}`);

	let excerpt = parts.join("\n\n");
	if (excerpt.length > MAX_PROMPT_CHARS) excerpt = clip(excerpt, MAX_PROMPT_CHARS);
	return excerpt;
}

const INSTRUCTION =
	"Name this session. Reply with a title only: 3-6 words, no quotes, no trailing punctuation, " +
	"no progress narration, no verbs of intent. State the subject of the work, the way a commit " +
	"subject or a filename would. Use the language the user writes in.";

/** Strip the shapes models wrap titles in, then enforce the size limits. */
export function normalizeName(raw: string, maxWords: number): string | undefined {
	let text = raw.replace(/\s+/gu, " ").trim();
	text = text.replace(/^["'“”‘’`*_]+/u, "").replace(/["'“”‘’`*_]+$/u, "").trim();
	text = text.replace(/[。．.、,，;；:：!！?？]+$/u, "").trim();
	text = text.replace(/^(?:title|session name|name)\s*[:：]\s*/iu, "").trim();
	if (!text) return undefined;

	const hasCjk = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(text);
	if (hasCjk) {
		const chars = [...text];
		return chars.length <= 24 ? text : undefined;
	}
	if (text.split(" ").length > maxWords) return undefined;
	return [...text].length <= MAX_NAME_CHARS ? text : undefined;
}

interface CallOptions {
	model?: string;
	signal?: AbortSignal;
}

async function draftName(
	ctx: ExtensionContext,
	excerpt: string,
	settings: AutoNameSettings,
	options: CallOptions,
): Promise<string | undefined> {
	let model = ctx.model;
	if (settings.model) {
		const [provider, ...rest] = settings.model.split("/");
		const requested = ctx.modelRegistry.find(provider, rest.join("/"));
		if (!requested) return undefined;
		model = requested;
	}
	if (!model) return undefined;

	const context = {
		systemPrompt: "",
		messages: [
			{
				role: "user" as const,
				content: [{ type: "text" as const, text: `${INSTRUCTION}\n\n---\n${excerpt}` }],
				timestamp: Date.now(),
			},
		],
	};
	// Naming must not inherit a long reasoning budget. A hosted endpoint may also
	// ignore the explicit low level and think anyway, so a budget that ran out is
	// retried bigger instead of giving up on the first short answer.
	const smallBudget = model.reasoning ? 1_500 : 120;
	const attempts = [
		{ maxTokens: smallBudget, reasoning: "minimal" as const },
		{ maxTokens: 4_000, reasoning: "minimal" as const },
		{ maxTokens: 4_000, reasoning: undefined },
	];

	for (const attempt of attempts) {
		const requestOptions = {
			maxTokens: attempt.maxTokens,
			cacheRetention: "none" as const,
			sessionId: ctx.sessionManager.getSessionId(),
			...(options.signal ? { signal: options.signal } : {}),
			...(attempt.reasoning === undefined ? {} : { reasoning: attempt.reasoning }),
		};
		try {
			debug("call", `${model.provider}/${model.id}`, "maxTokens", String(attempt.maxTokens), "reasoning", String(attempt.reasoning));
			const response = await ctx.modelRegistry.streamSimple(model, context, requestOptions).result();
			debug("stopReason", response.stopReason, "error", response.errorMessage ?? "-");
			if (response.stopReason !== "stop") continue;
			const text = response.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join(" ");
			debug("raw", JSON.stringify(text));
			const name = normalizeName(text, settings.maxWords);
			debug("normalized", String(name));
			if (name) return name;
		} catch (error) {
			debug("threw", String(error));
		}
	}
	return undefined;
}

export default function (pi: ExtensionAPI) {
	let running = false;

	async function nameSession(ctx: ExtensionContext, force: boolean): Promise<string | undefined> {
		const settings = readSettings(pi);
		if (!settings.enabled && !force) return undefined;
		if (isSubagent()) return undefined;
		if (running) return undefined;
		// `/autoname` is an explicit override: it renames a session that already
		// has a name. The automatic path never touches one.
		if (!force && ctx.sessionManager.getSessionName()) return undefined;
		if (!force && wasAttempted(ctx)) return undefined;

		const excerpt = buildExcerpt(ctx);
		debug("excerpt", excerpt ? `${excerpt.length} chars` : "none");
		if (!excerpt) return undefined;

		running = true;
		try {
			const name = await draftName(ctx, excerpt, settings, { signal: ctx.signal });
			if (!name) {
				pi.appendEntry(ENTRY_TYPE, { skipped: true, at: Date.now() });
				return undefined;
			}
			pi.setSessionName(name);
			pi.appendEntry(ENTRY_TYPE, { name, at: Date.now() });
			return name;
		} finally {
			running = false;
		}
	}

	// `agent_settled` is the only final-idle signal: agent_end may still be
	// followed by a retry, a compaction retry, or queued messages.
	pi.on("agent_settled", async (_event, ctx) => {
		// Print and RPC sessions are named too: the name is what the session
		// picker shows later, and nothing here needs a UI.
		await nameSession(ctx, false);
	});

	pi.registerCommand("autoname", {
		description: "Name this session from its content (works even when already named)",
		handler: async (args, ctx) => {
			const name = await nameSession(ctx, true);
			if (!ctx.hasUI) return;
			ctx.ui.notify(
				name ? `Session named: ${name}` : "No name drafted; the session was left unchanged.",
				name ? "info" : "warning",
			);
		},
	});
}
