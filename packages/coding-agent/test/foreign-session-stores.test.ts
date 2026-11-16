import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ClaudeSessionStore } from "../src/session/claude-session-store";
import { CodexSessionStore } from "../src/session/codex-session-store";
import { persistForeignSession } from "../src/session/foreign-session-import";
import type { ForeignSessionInfo } from "../src/session/foreign-session-store";
import { convertToLlm } from "../src/session/messages";
import { buildSessionContext } from "../src/session/session-context";
import type { SessionEntry } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";

let tempRoot: string;
let originalClaudeConfigDir: string | undefined;

beforeEach(async () => {
	tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-foreign-sessions-"));
	originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
	delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (originalClaudeConfigDir === undefined) {
		delete process.env.CLAUDE_CONFIG_DIR;
	} else {
		process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
	}
	await fs.rm(tempRoot, { recursive: true, force: true });
});

async function writeJsonl(filePath: string, records: Record<string, unknown>[]): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await Bun.write(filePath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
}

// Codex stores rollouts it no longer writes as zstd-compressed `.jsonl.zst` files.
async function writeCompressedJsonl(filePath: string, records: Record<string, unknown>[]): Promise<void> {
	await Bun.write(filePath, Bun.zstdCompressSync(`${records.map(record => JSON.stringify(record)).join("\n")}\n`));
}

function codexRollout(meta: Record<string, unknown>, prompts: string[]): Record<string, unknown>[] {
	return [
		{ type: "session_meta", timestamp: "2026-01-01T00:00:00.000Z", payload: meta },
		...prompts.map(prompt => ({
			type: "response_item",
			timestamp: "2026-01-01T00:00:01.000Z",
			payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] },
		})),
	];
}

function importedPrompts(manager: SessionManager): string[] {
	return manager.getEntries().flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string") {
			return [];
		}
		return entry.message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
	});
}

// Claude Code's documented project-dir encoding: every non-alphanumeric
// character becomes `-` (drive colons, separators, dots, underscores, spaces).
function encodeProjectDir(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

async function createClaudeFixture(): Promise<{ info: ForeignSessionInfo; store: ClaudeSessionStore }> {
	const root = path.join(tempRoot, ".claude");
	const cwd = path.join(tempRoot, "project-with-hyphen");
	const id = "11111111-1111-4111-8111-111111111111";
	const projectDirectory = encodeProjectDir(cwd);
	const sessionPath = path.join(root, "projects", projectDirectory, `${id}.jsonl`);
	await writeJsonl(path.join(root, "history.jsonl"), [
		{ sessionId: id, timestamp: 1_767_225_600_000, display: "First prompt", project: cwd },
		{ sessionId: id, timestamp: 1_767_225_603_000, display: "Second prompt", project: cwd },
	]);
	await writeJsonl(sessionPath, [
		{
			type: "user",
			uuid: "claude-user",
			parentUuid: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd,
			message: { content: "First prompt" },
		},
		{
			type: "assistant",
			uuid: "claude-assistant",
			parentUuid: "claude-user",
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				id: "msg_claude",
				model: "claude-sonnet-4-5",
				stop_reason: "tool_use",
				usage: { input_tokens: 10, output_tokens: 5 },
				content: [
					{ type: "thinking", thinking: "Inspect the file", signature: "sig" },
					{ type: "text", text: "I will inspect it." },
					{ type: "tool_use", id: "tool-claude", name: "read", input: { path: "file.ts" } },
				],
			},
		},
		{
			type: "user",
			uuid: "claude-result",
			parentUuid: "claude-assistant",
			timestamp: "2026-01-01T00:00:02.000Z",
			message: {
				content: [
					{ type: "text", text: "Preserve this before the result." },
					{ type: "tool_result", tool_use_id: "tool-claude", content: "file contents" },
					{ type: "text", text: "Preserve this after the result." },
				],
			},
		},
		{ type: "custom-title", customTitle: "Imported Claude", timestamp: "2026-01-01T00:00:03.000Z" },
	]);
	const store = new ClaudeSessionStore(root);
	const info = (await store.list())[0];
	if (!info) throw new Error("Claude fixture was not listed");
	return { info, store };
}

async function loadClaudeModelHistory(models: string[]): Promise<SessionManager> {
	const file = path.join(tempRoot, "claude-model-history.jsonl");
	await writeJsonl(file, [
		{
			type: "user",
			uuid: "u",
			parentUuid: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { content: "hello" },
		},
		...models.map((model, index) => ({
			type: "assistant",
			uuid: `a${index}`,
			parentUuid: index === 0 ? "u" : `a${index - 1}`,
			timestamp: "2026-01-01T00:00:01.000Z",
			isApiErrorMessage: model === "<synthetic>",
			message: {
				model,
				content: [{ type: "text", text: model === "<synthetic>" ? "API Error: fixture" : "hello" }],
			},
		})),
	]);
	return new ClaudeSessionStore(tempRoot).load({
		source: "claude",
		id: "fixture",
		path: file,
		cwd: tempRoot,
		created: new Date(),
		modified: new Date(),
	});
}

describe("ClaudeSessionStore", () => {
	it("lists and imports the /rename title sidecar over the transcript's older title", async () => {
		const { info, store } = await createClaudeFixture();
		await Bun.write(
			path.join(path.dirname(info.path), info.id, "custom-title.json"),
			JSON.stringify({ customTitle: "Renamed session" }),
		);

		const listed = (await store.list()).find(item => item.id === info.id);
		if (!listed) throw new Error("sidecar fixture was not listed");
		expect(listed.title).toBe("Renamed session");
		expect(listed.firstMessage).toBe("First prompt");
		const manager = await store.load(listed);
		expect(manager.getSessionName()).toBe("Renamed session");
		expect(manager.titleSource).toBe("user");
	});

	it("lists an unindexed session at the cwd its transcript recorded", async () => {
		const root = path.join(tempRoot, ".claude");
		const cwd = path.join(tempRoot, "my-project.dir");
		const id = "33333333-3333-4333-8333-333333333333";
		// No history entry, and a directory name whose "-" separators are ambiguous.
		await writeJsonl(path.join(root, "projects", encodeProjectDir(cwd), `${id}.jsonl`), [
			{ type: "file-history-snapshot", timestamp: "2026-01-01T00:00:00.000Z" },
			{
				type: "user",
				uuid: "u",
				parentUuid: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				cwd,
				message: { content: "." },
			},
		]);

		const info = (await new ClaudeSessionStore(root).list()).find(item => item.id === id);
		expect(info?.cwd).toBe(cwd);
	});

	it("bounds cwd discovery to the transcript prefix before using the encoded fallback", async () => {
		const root = path.join(tempRoot, ".claude");
		const cwd = path.join(tempRoot, "late-project.dir");
		const encoded = encodeProjectDir(cwd);
		const id = "55555555-5555-4555-8555-555555555555";
		await writeJsonl(path.join(root, "projects", encoded, `${id}.jsonl`), [
			{ type: "file-history-snapshot", snapshot: "x".repeat(128 * 1024) },
			{ type: "user", cwd, message: { content: "." } },
		]);

		const info = (await new ClaudeSessionStore(root).list()).find(item => item.id === id);
		// The encoded fallback only round-trips POSIX-absolute names; a Windows
		// drive-letter prefix (`C--…`) is not decodable and is returned verbatim.
		expect(info?.cwd).toBe(process.platform === "win32" ? encoded : encoded.replaceAll("-", path.sep));
	});

	it("prefers the history index cwd over the transcript's", async () => {
		const root = path.join(tempRoot, ".claude");
		const indexedCwd = path.join(tempRoot, "indexed-project");
		const id = "44444444-4444-4444-8444-444444444444";
		await writeJsonl(path.join(root, "history.jsonl"), [
			{ sessionId: id, timestamp: 1_767_225_600_000, display: ".", project: indexedCwd },
		]);
		await writeJsonl(path.join(root, "projects", encodeProjectDir(indexedCwd), `${id}.jsonl`), [
			{
				type: "user",
				uuid: "u",
				parentUuid: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: path.join(tempRoot, "somewhere-else"),
				message: { content: "." },
			},
		]);

		const info = (await new ClaudeSessionStore(root).list()).find(item => item.id === id);
		expect(info?.cwd).toBe(indexedCwd);
	});

	it("imports an API error as a failed turn", async () => {
		const root = path.join(tempRoot, ".claude");
		const cwd = path.join(tempRoot, "overloaded");
		const id = "22222222-2222-4222-8222-222222222222";
		await writeJsonl(path.join(root, "history.jsonl"), [
			{ sessionId: id, timestamp: 1_767_225_600_000, display: ".", project: cwd },
		]);
		await writeJsonl(path.join(root, "projects", encodeProjectDir(cwd), `${id}.jsonl`), [
			{
				type: "user",
				uuid: "u",
				parentUuid: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd,
				message: { content: "." },
			},
			{
				type: "assistant",
				uuid: "a",
				parentUuid: "u",
				timestamp: "2026-01-01T00:00:01.000Z",
				isApiErrorMessage: true,
				apiErrorStatus: 529,
				error: "server_error",
				// Claude Code stamps a completed stop_reason on the record even
				// though nothing was answered.
				message: {
					id: "msg_err",
					model: "claude-sonnet-4-5",
					stop_reason: "stop_sequence",
					content: [{ type: "text", text: "API Error: 529 Overloaded." }],
				},
			},
		]);
		const store = new ClaudeSessionStore(root);
		const info = (await store.list())[0];
		if (!info) throw new Error("Overloaded fixture was not listed");
		const manager = await store.load(info);

		const assistant = manager.getEntries().find(e => e.type === "message" && e.message.role === "assistant");
		if (assistant?.type !== "message" || assistant.message.role !== "assistant") {
			throw new Error("Missing imported assistant");
		}
		expect(assistant.message.stopReason).toBe("error");
		expect(assistant.message.errorStatus).toBe(529);
	});

	it("keeps the real model when a trailing synthetic error follows it", async () => {
		const manager = await loadClaudeModelHistory(["claude-sonnet-4-5", "<synthetic>"]);
		expect(manager.buildSessionContext().models.default).toBe("anthropic/claude-sonnet-4-5");
	});

	it("leaves model selection unset when only synthetic errors were imported", async () => {
		const manager = await loadClaudeModelHistory(["<synthetic>"]);
		expect(manager.buildSessionContext().models.default).toBeUndefined();
		expect(
			manager
				.getEntries()
				.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.model === "<synthetic>" &&
						entry.message.stopReason === "error",
				),
		).toBe(true);
	});

	it("does not replay a non-Claude turn's thinking signature to Anthropic", async () => {
		// Claude Code behind a gateway records other vendors' models in the same
		// transcript. The gateway minted their signatures; Anthropic cannot verify them.
		const file = path.join(tempRoot, "claude-gateway-history.jsonl");
		const prompt = (uuid: string, parentUuid: string | null, content: string) => ({
			type: "user",
			uuid,
			parentUuid,
			message: { content },
		});
		const answer = (uuid: string, parentUuid: string, model: string, signature: string) => ({
			type: "assistant",
			uuid,
			parentUuid,
			message: {
				model,
				stop_reason: "end_turn",
				content: [
					{ type: "thinking", thinking: `${model} reasoning`, signature },
					{ type: "text", text: `${model} answer` },
				],
			},
		});
		await writeJsonl(file, [
			prompt("u1", null, "Remember the codeword."),
			answer("a1", "u1", "claude-opus-5-5", "claude-signature"),
			prompt("u2", "a1", "What is 2+2?"),
			answer("a2", "u2", "gpt-6.1-sol", "gateway-signature"),
			prompt("u3", "a2", "Thanks."),
		]);
		const manager = await new ClaudeSessionStore(tempRoot).load({
			source: "claude",
			id: "gateway",
			path: file,
			cwd: tempRoot,
			created: new Date(),
			modified: new Date(),
		});
		const model = getBundledModel("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the bundled anthropic/claude-opus-5-5 model");
		const bodies: Array<{ messages?: Array<{ content: string | Array<{ type: string; signature?: string }> }> }> = [];
		const stream = streamSimple(
			model,
			{ messages: convertToLlm(manager.buildSessionContext().messages) },
			{
				apiKey: "test-key",
				fetch: async (_url, init) => {
					bodies.push(JSON.parse(requestBodyText(init) ?? "{}"));
					return new Response(JSON.stringify({ error: { message: "Request captured" } }), { status: 400 });
				},
			},
		);
		await stream.result();

		const request = bodies.find(body => body.messages !== undefined);
		const replayedSignatures = (request?.messages ?? []).flatMap(message =>
			typeof message.content === "string"
				? []
				: message.content.filter(block => block.type === "thinking").map(block => block.signature),
		);
		expect(replayedSignatures).toEqual(["claude-signature"]);
	});

	it("uses current history metadata and converts linked messages in memory", async () => {
		const { info, store } = await createClaudeFixture();

		expect(info.firstMessage).toBe("First prompt");
		expect(info.messageCount).toBe(2);
		expect(info.cwd).toBe(path.join(tempRoot, "project-with-hyphen"));
		const manager = await store.load(info);
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionName()).toBe("Imported Claude");
		const entries = manager.getEntries();
		const messages = entries.filter(entry => entry.type === "message");
		expect(messages.map(entry => entry.message.role)).toEqual(["user", "assistant", "user", "toolResult", "user"]);
		const assistant = messages.find(entry => entry.message.role === "assistant");
		if (assistant?.message.role !== "assistant") throw new Error("Missing imported Claude assistant");
		const call = assistant.message.content.find(block => block.type === "toolCall");
		expect(call).toMatchObject({ id: "tool-claude", name: "read", arguments: { path: "file.ts" } });
		const beforeResult = messages[2];
		if (beforeResult?.message.role !== "user") throw new Error("Missing pre-result Claude follow-up");
		expect(beforeResult.message.content).toEqual([{ type: "text", text: "Preserve this before the result." }]);
		const result = messages[3];
		if (result?.message.role !== "toolResult") throw new Error("Missing imported Claude tool result");
		expect(result.message.toolCallId).toBe("tool-claude");
		const afterResult = messages[4];
		if (afterResult?.message.role !== "user") throw new Error("Missing post-result Claude follow-up");
		expect(afterResult.message.content).toEqual([{ type: "text", text: "Preserve this after the result." }]);
		expect(
			entries.some(entry => entry.type === "model_change" && entry.model === "anthropic/claude-sonnet-4-5"),
		).toBe(true);
		expect(messages[0]?.timestamp).toBe("2026-01-01T00:00:00.000Z");
	});

	it("recognizes legacy history keys and .projects storage", async () => {
		const root = path.join(tempRoot, ".claude");
		const cwd = path.join(tempRoot, "legacy");
		const id = "22222222-2222-4222-8222-222222222222";
		const sessionPath = path.join(root, ".projects", encodeProjectDir(cwd), `${id}.jsonl`);
		await writeJsonl(path.join(root, "history.jsonl"), [
			{ session_id: id, ts: 1_735_689_600_000, text: "Legacy prompt" },
		]);
		await writeJsonl(sessionPath, [
			{
				type: "user",
				uuid: "legacy-user",
				parentUuid: null,
				timestamp: "2025-01-01T00:00:00.000Z",
				cwd,
				message: { content: "Legacy prompt" },
			},
		]);

		const sessions = await new ClaudeSessionStore(root).list();

		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.firstMessage).toBe("Legacy prompt");
		expect(sessions[0]?.created.toISOString()).toBe("2025-01-01T00:00:00.000Z");
	});

	it.each(["project-with-hyphen", "my_project.v2"])(
		"defaults to CLAUDE_CONFIG_DIR and maps %s to its registered project path",
		async name => {
			const root = path.join(tempRoot, "relocated-claude");
			const nativeCwd = path.join(tempRoot, name);
			const cwd = process.platform === "win32" ? nativeCwd.replaceAll("\\", "/") : nativeCwd;
			const id = "22222222-2222-4222-8222-333333333333";
			const encoded = encodeProjectDir(cwd);
			process.env.CLAUDE_CONFIG_DIR = root;
			await Bun.write(path.join(root, ".claude.json"), JSON.stringify({ projects: { [cwd]: {} } }));
			await writeJsonl(path.join(root, "projects", encoded, `${id}.jsonl`), [
				{
					type: "user",
					uuid: "relocated-user",
					parentUuid: null,
					timestamp: "2025-01-01T00:00:00.000Z",
					message: { content: "Relocated prompt" },
				},
			]);

			const sessions = await new ClaudeSessionStore().list();

			expect(sessions).toHaveLength(1);
			expect(sessions[0]?.cwd).toBe(cwd);
			expect(sessions[0]?.path).toBe(path.join(root, "projects", encoded, `${id}.jsonl`));
		},
	);
});

describe("CodexSessionStore", () => {
	// A response item the way current Codex writes it: `kinds` labels each content part with its source.
	function codexMessage(role: "user" | "assistant", texts: string[], kinds?: string[]): Record<string, unknown> {
		return {
			type: "response_item",
			timestamp: "2026-01-01T00:00:01.000Z",
			payload: {
				type: "message",
				role,
				content: texts.map(text => ({ type: role === "user" ? "input_text" : "output_text", text })),
				...(kinds && { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } }),
			},
		};
	}

	async function loadCodexRollout(records: Record<string, unknown>[]): Promise<SessionManager> {
		const id = "66666666-6666-4666-8666-666666666666";
		const cwd = path.join(tempRoot, "codex-project");
		const sessionPath = path.join(tempRoot, ".codex", "sessions", "2026", "01", "01", `rollout-${id}.jsonl`);
		await writeJsonl(sessionPath, [
			{ type: "session_meta", timestamp: "2026-01-01T00:00:00.000Z", payload: { id, cwd } },
			...records,
		]);
		return new CodexSessionStore(path.join(tempRoot, ".codex")).load({
			source: "codex",
			id,
			path: sessionPath,
			cwd,
			created: new Date(0),
			modified: new Date(0),
		});
	}

	it("skips the context Codex adds to user messages", async () => {
		// Codex writes AGENTS.md instructions, environment context and selected skills as user-role items and labels
		// each content part with its source. Imported as user turns, that context reads to the next model as text the
		// user typed. Items Codex itself counts as user input stay.
		const manager = await loadCodexRollout([
			codexMessage(
				"user",
				[
					"# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nRun the tests.\n</INSTRUCTIONS>",
					"<environment_context />",
				],
				["agents_md.instructions", "environments.environment_context"],
			),
			// Codex counts every item below as user input: typed text, notes that stand in for media, unknown or
			// empty labels, an item with at least one user part, and items whose labels do not cover every part.
			codexMessage("user", ["Fix the failing test"], ["user.text"]),
			codexMessage("user", ["image could not be prepared"], ["images.preparation_error"]),
			codexMessage("user", ["image omitted"], ["images.unsupported"]),
			codexMessage("user", ["audio omitted"], ["audio.unsupported"]),
			codexMessage("user", ["source not recorded"], ["unknown"]),
			codexMessage("user", ["empty label"], [""]),
			codexMessage(
				"user",
				["<skill>review</skill>", "and review it", "<codex_internal_context />"],
				["skills.selected_skill_instructions", "user.text", "goal.internal_context"],
			),
			codexMessage(
				"user",
				["<environment_context />", "one label for two parts"],
				["environments.environment_context"],
			),
			codexMessage("user", ["unlabelled prompt"]),
		]);

		const userTexts = manager.getEntries().flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string") {
				return [];
			}
			return entry.message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
		});
		expect(userTexts).toEqual([
			"Fix the failing test",
			"image could not be prepared",
			"image omitted",
			"audio omitted",
			"source not recorded",
			"empty label",
			"<skill>review</skill>",
			"and review it",
			"<codex_internal_context />",
			"<environment_context />",
			"one label for two parts",
			"unlabelled prompt",
		]);
	});

	it("rolls back the turn Codex rolled back after an interrupted turn", async () => {
		// Codex can add a turn-aborted note as a user-role item when the user interrupts a turn, and its own rollback
		// does not count such items as turns. Counted as the last user turn, the note was rolled back instead, and the
		// interrupted turn the user had dropped in Codex came back.
		const manager = await loadCodexRollout([
			codexMessage("user", ["first prompt"], ["user.text"]),
			codexMessage("assistant", ["first answer"]),
			codexMessage("user", ["interrupted prompt"], ["user.text"]),
			codexMessage("assistant", ["partial answer"]),
			codexMessage(
				"user",
				["<turn_aborted>The user interrupted the turn.</turn_aborted>"],
				["generic.turn_aborted"],
			),
			{
				type: "event_msg",
				timestamp: "2026-01-01T00:00:02.000Z",
				payload: { type: "thread_rolled_back", num_turns: 1 },
			},
		]);

		const messages = buildSessionContext(manager.getEntries()).messages;
		expect(messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(messages[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "first prompt" }] });
	});

	it("lists current indexed sessions without opening rollout files", async () => {
		const root = path.join(tempRoot, ".codex");
		await fs.mkdir(root, { recursive: true });
		const database = new Database(path.join(root, "state_5.sqlite"));
		try {
			database.run(
				"CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, first_user_message TEXT)",
			);
			database.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)", [
				"33333333-3333-4333-8333-333333333333",
				"sessions/missing.jsonl",
				1_767_225_600,
				1_767_225_660,
				path.join(tempRoot, "codex-project"),
				"Indexed Codex",
				"Indexed prompt",
			]);
		} finally {
			database.close();
		}

		const sessions = await new CodexSessionStore(root).list();

		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			id: "33333333-3333-4333-8333-333333333333",
			title: "Indexed Codex",
			firstMessage: "Indexed prompt",
		});
		expect(sessions[0]?.modified.toISOString()).toBe("2026-01-01T00:01:00.000Z");
	});

	it("leaves out the threads Codex starts itself when listing its state database", async () => {
		// Codex records why it created each thread. Listing its guardian reviews, subagents and memory
		// consolidation runs would offer them in the import picker as if a user had started them. Each hidden row
		// carries a single mark, so every mark is checked on its own.
		const root = path.join(tempRoot, ".codex");
		await fs.mkdir(root, { recursive: true });
		const threads: Array<[id: string, source: string, threadSource: string | null]> = [
			["55555555-5555-4555-8555-555555555551", "vscode", "user"],
			["55555555-5555-4555-8555-555555555552", "cli", null],
			["55555555-5555-4555-8555-555555555553", "vscode", "guardian_review"],
			["55555555-5555-4555-8555-555555555554", "vscode", "subagent"],
			["55555555-5555-4555-8555-555555555555", "vscode", "memory_consolidation"],
			["55555555-5555-4555-8555-555555555556", '{"subagent":"review"}', null],
			["55555555-5555-4555-8555-555555555557", '{"internal":"guardian"}', null],
		];
		const database = new Database(path.join(root, "state_5.sqlite"));
		try {
			database.run(
				"CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT, title TEXT, first_user_message TEXT, thread_source TEXT)",
			);
			for (const [index, [id, source, threadSource]] of threads.entries()) {
				database.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
					id,
					`sessions/${id}.jsonl`,
					1_767_225_600,
					1_767_225_660 - index,
					source,
					path.join(tempRoot, "codex-project"),
					null,
					"",
					threadSource,
				]);
			}
		} finally {
			database.close();
		}

		const sessions = await new CodexSessionStore(root).list();

		expect(sessions.map(session => session.id)).toEqual([
			"55555555-5555-4555-8555-555555555551",
			"55555555-5555-4555-8555-555555555552",
		]);
	});

	it("leaves out the threads Codex starts itself when scanning rollouts", async () => {
		// Without a state database the same marks come from each rollout's session_meta, where a `source` mark is an
		// object rather than JSON text. Each hidden rollout carries a single mark.
		const root = path.join(tempRoot, ".codex");
		const userId = "66666666-6666-4666-8666-666666666661";
		const rollouts: Array<[id: string, meta: Record<string, unknown>]> = [
			[userId, { source: "cli" }],
			["66666666-6666-4666-8666-666666666662", { source: "vscode", thread_source: "subagent" }],
			["66666666-6666-4666-8666-666666666663", { source: { subagent: { other: "guardian" } } }],
		];
		for (const [id, meta] of rollouts) {
			await writeJsonl(path.join(root, "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${id}.jsonl`), [
				{
					type: "session_meta",
					timestamp: "2026-01-01T00:00:00.000Z",
					payload: { id, cwd: path.join(tempRoot, "codex-project"), ...meta },
				},
			]);
		}

		const sessions = await new CodexSessionStore(root).list();

		expect(sessions.map(session => session.id)).toEqual([userId]);
	});

	it("does not fall back to a rollout scan when the state database holds only Codex's own threads", async () => {
		// An older database (`source`, no `thread_source`). Falling back to the rollout scan because nothing a user
		// started is indexed would read every rollout file and list threads the database does not hold.
		const root = path.join(tempRoot, ".codex");
		await fs.mkdir(root, { recursive: true });
		const database = new Database(path.join(root, "state_5.sqlite"));
		try {
			database.run(
				"CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT, title TEXT, first_user_message TEXT)",
			);
			database.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
				"77777777-7777-4777-8777-777777777771",
				"sessions/missing.jsonl",
				1_767_225_600,
				1_767_225_660,
				'{"subagent":{"other":"guardian"}}',
				path.join(tempRoot, "codex-project"),
				"Guardian review",
				"",
			]);
		} finally {
			database.close();
		}
		const unindexedId = "77777777-7777-4777-8777-777777777772";
		await writeJsonl(
			path.join(root, "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${unindexedId}.jsonl`),
			[
				{
					type: "session_meta",
					timestamp: "2026-01-01T00:00:00.000Z",
					payload: { id: unindexedId, cwd: path.join(tempRoot, "codex-project"), source: "cli" },
				},
			],
		);

		expect(await new CodexSessionStore(root).list()).toEqual([]);
	});

	it("lists and converts legacy rollouts with complete tool linkage", async () => {
		const root = path.join(tempRoot, ".codex");
		const cwd = path.join(tempRoot, "codex-project");
		const id = "44444444-4444-4444-8444-444444444444";
		const sessionPath = path.join(root, ".sessions", "2025", "01", "01", `rollout-${id}.jsonl`);
		await writeJsonl(path.join(root, "session_index.jsonl"), [
			{ id, thread_name: "Legacy Codex", updated_at: "2025-01-01T00:00:12.000Z" },
		]);
		const replacementHistory = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Retained context" }] },
			{ type: "compaction", encrypted_content: "encrypted-compaction" },
		];
		await writeJsonl(sessionPath, [
			{ type: "session_meta", timestamp: "2025-01-01T00:00:00.000Z", payload: { id, cwd } },
			{ type: "turn_context", timestamp: "2025-01-01T00:00:01.000Z", payload: { model: "gpt-5.3-codex" } },
			{
				type: "response_item",
				timestamp: "2025-01-01T00:00:02.000Z",
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect" }] },
			},
			{
				type: "response_item",
				timestamp: "2025-01-01T00:00:03.000Z",
				payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Plan" }] },
			},
			{
				type: "response_item",
				timestamp: "2025-01-01T00:00:04.000Z",
				payload: { type: "function_call", call_id: "call-codex", name: "read", arguments: '{"path":"file.ts"}' },
			},
			{
				type: "response_item",
				timestamp: "2025-01-01T00:00:05.000Z",
				payload: { type: "function_call_output", call_id: "call-codex", output: "file contents" },
			},
			{
				type: "compacted",
				timestamp: "2025-01-01T00:00:06.000Z",
				payload: { message: "", replacement_history: replacementHistory },
			},
			{ type: "turn_context", timestamp: "2025-01-01T00:00:07.000Z", payload: { model: "gpt-5.3-codex" } },
			{
				type: "response_item",
				timestamp: "2025-01-01T00:00:08.000Z",
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
			},
			{
				type: "event_msg",
				timestamp: "2025-01-01T00:00:09.000Z",
				payload: { type: "web_search_end", call_id: "call-web", query: "docs", action: { query: "docs" } },
			},
			{
				type: "response_item",
				timestamp: "2025-01-01T00:00:10.000Z",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] },
			},
			{
				type: "event_msg",
				timestamp: "2025-01-01T00:00:11.000Z",
				payload: { type: "thread_name_updated", thread_name: "Imported Codex" },
			},
		]);
		const store = new CodexSessionStore(root);
		const info = (await store.list())[0];
		if (!info) throw new Error("Codex fixture was not listed");

		const manager = await store.load(info);

		expect(info.title).toBe("Legacy Codex");
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionName()).toBe("Imported Codex");
		const entries = manager.getEntries();
		expect(entries.some(entry => entry.type === "model_change" && entry.model === "openai-codex/gpt-5.3-codex")).toBe(
			true,
		);
		const compaction = entries.find(entry => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("Missing imported Codex compaction");
		expect(compaction.firstKeptEntryId).toBe(compaction.id);
		expect(compaction.preserveData).toEqual({
			openaiRemoteCompaction: {
				provider: "openai-codex",
				replacementHistory,
				compactionItem: replacementHistory[1],
			},
		});
		const activeContext = buildSessionContext(entries);
		expect(activeContext.messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(activeContext.messages[1]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "Continue" }],
		});
		const activeSummary = activeContext.messages[0];
		if (activeSummary?.role !== "compactionSummary") throw new Error("Missing active Codex compaction context");
		expect(activeSummary.providerPayload).toEqual({
			type: "openaiResponsesHistory",
			provider: "openai-codex",
			items: replacementHistory,
		});
		const transcript = buildSessionContext(entries, undefined, undefined, { transcript: true });
		expect(transcript.messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"toolResult",
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(transcript.messages[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "Inspect" }],
		});
		const calls = new Set<string>();
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) if (block.type === "toolCall") calls.add(block.id);
		}
		let resultCount = 0;
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
			resultCount += 1;
			expect(calls.has(entry.message.toolCallId)).toBe(true);
		}
		expect(calls).toEqual(new Set(["call-codex", "call-web"]));
		expect(resultCount).toBe(2);
	});

	it("loads compressed rollouts whichever form the state database recorded", async () => {
		const root = path.join(tempRoot, ".codex");
		const cwd = path.join(tempRoot, "codex-project");
		const day = path.join(root, "sessions", "2026", "01", "01");
		// Recorded as .jsonl, compressed by Codex afterwards.
		const stale = "55555555-5555-4555-8555-555555555555";
		// Recorded as .jsonl.zst.
		const compressed = "66666666-6666-4666-8666-666666666666";
		// Recorded as .jsonl.zst, restored to .jsonl by Codex to append a turn; the plain file is current.
		const restored = "77777777-7777-4777-8777-777777777777";
		await writeCompressedJsonl(
			path.join(day, `rollout-${stale}.jsonl.zst`),
			codexRollout({ id: stale, cwd }, ["stale path"]),
		);
		await writeCompressedJsonl(
			path.join(day, `rollout-${compressed}.jsonl.zst`),
			codexRollout({ id: compressed, cwd }, ["compressed path"]),
		);
		await writeCompressedJsonl(
			path.join(day, `rollout-${restored}.jsonl.zst`),
			codexRollout({ id: restored, cwd }, ["before append"]),
		);
		await writeJsonl(
			path.join(day, `rollout-${restored}.jsonl`),
			codexRollout({ id: restored, cwd }, ["before append", "after append"]),
		);
		const database = new Database(path.join(root, "state_5.sqlite"));
		try {
			database.run(
				"CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, first_user_message TEXT)",
			);
			for (const [id, recorded] of [
				[stale, `rollout-${stale}.jsonl`],
				[compressed, `rollout-${compressed}.jsonl.zst`],
				[restored, `rollout-${restored}.jsonl.zst`],
			]) {
				database.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)", [
					id,
					path.join(day, recorded),
					1_767_225_600,
					1_767_225_600,
					cwd,
					null,
					null,
				]);
			}
		} finally {
			database.close();
		}

		const store = new CodexSessionStore(root);
		const imported: Record<string, string[]> = {};
		for (const info of await store.list()) imported[info.id] = importedPrompts(await store.load(info));

		expect(imported).toEqual({
			[stale]: ["stale path"],
			[compressed]: ["compressed path"],
			[restored]: ["before append", "after append"],
		});
	});

	it("lists compressed rollouts in the rollout scan, once per thread", async () => {
		const root = path.join(tempRoot, ".codex");
		const cwd = path.join(tempRoot, "codex-project");
		const archived = path.join(root, "archived_sessions");
		const compressed = "88888888-8888-4888-8888-888888888888";
		const restored = "99999999-9999-4999-8999-999999999999";
		// No id in the metadata: the id comes from the file name.
		await writeCompressedJsonl(
			path.join(archived, `rollout-2026-01-01T00-00-00-${compressed}.jsonl.zst`),
			codexRollout({ cwd }, ["archived prompt"]),
		);
		await writeCompressedJsonl(
			path.join(archived, `rollout-2026-01-01T00-00-01-${restored}.jsonl.zst`),
			codexRollout({ id: restored, cwd }, ["before append"]),
		);
		await writeJsonl(
			path.join(archived, `rollout-2026-01-01T00-00-01-${restored}.jsonl`),
			codexRollout({ id: restored, cwd }, ["before append", "after append"]),
		);
		const store = new CodexSessionStore(root);

		const sessions = (await store.list()).sort((left, right) => left.id.localeCompare(right.id));

		expect(sessions.map(info => [info.id, path.basename(info.path)])).toEqual([
			[compressed, `rollout-2026-01-01T00-00-00-${compressed}.jsonl.zst`],
			[restored, `rollout-2026-01-01T00-00-01-${restored}.jsonl`],
		]);
		const [archivedInfo] = sessions;
		if (!archivedInfo) throw new Error("Compressed Codex rollout was not listed");
		expect(importedPrompts(await store.load(archivedInfo))).toEqual(["archived prompt"]);
	});
});

describe("foreign session persistence", () => {
	it("writes a fresh OMP identity with source provenance", async () => {
		const { info, store } = await createClaudeFixture();
		const sessionDir = path.join(tempRoot, "omp-sessions");

		const persisted = await persistForeignSession(store, info, { sessionDir, suppressBreadcrumb: true });
		const sessionFile = persisted.getSessionFile();
		if (!sessionFile) throw new Error("Imported session was not persisted");
		await persisted.close();
		const reopened = await SessionManager.open(sessionFile, sessionDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getSessionId()).not.toBe(info.id);
			expect(reopened.getSessionName()).toBe("Imported Claude");
			const provenance = reopened
				.getEntries()
				.find(entry => entry.type === "custom" && entry.customType === "foreign_session_import");
			expect(provenance).toMatchObject({
				data: { source: "claude", sourceId: info.id, sourcePath: info.path, sourceCwd: info.cwd },
			});
		} finally {
			await reopened.close();
		}
	});
});

describe("Codex import provider", () => {
	const threadId = "55555555-5555-4555-8555-555555555555";

	async function loadCodexRollout(records: Record<string, unknown>[]): Promise<SessionEntry[]> {
		const file = path.join(tempRoot, ".codex", "sessions", `rollout-2026-10-26T10-00-00-${threadId}.jsonl`);
		await writeJsonl(file, records);
		const manager = await new CodexSessionStore(path.join(tempRoot, ".codex")).load({
			source: "codex",
			id: threadId,
			path: file,
			cwd: tempRoot,
			created: new Date("2026-10-26T10:00:00.000Z"),
			modified: new Date("2026-10-26T10:05:00.000Z"),
		});
		return manager.getEntries();
	}

	function turn(text: string, model?: string): Record<string, unknown>[] {
		return [
			...(model ? [{ type: "turn_context", payload: { model } }] : []),
			{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
			{
				type: "response_item",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `${text} done` }] },
			},
		];
	}

	function settingsApplied(provider: string, model: string, owner?: string): Record<string, unknown> {
		return {
			type: "event_msg",
			payload: {
				type: "thread_settings_applied",
				...(owner ? { thread_id: owner } : {}),
				thread_settings: { model, model_provider_id: provider },
			},
		};
	}

	function assistantLabels(entries: SessionEntry[]): string[] {
		return entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant"
				? [`${entry.message.provider}/${entry.message.model}`]
				: [],
		);
	}

	it("records the custom provider Codex ran the thread on", async () => {
		const entries = await loadCodexRollout([
			{ type: "session_meta", payload: { id: threadId, cwd: tempRoot, model_provider: "azure" } },
			...turn("Inspect", "gpt-5.6-sol"),
		]);

		expect(assistantLabels(entries)).toEqual(["azure/gpt-5.6-sol"]);
		expect(buildSessionContext(entries).models.default).toBe("azure/gpt-5.6-sol");
	});

	it("follows the provider changes Codex records for the thread", async () => {
		const entries = await loadCodexRollout([
			{ type: "session_meta", payload: { id: threadId, cwd: tempRoot, model_provider: "azure" } },
			...turn("First", "gpt-5.5"),
			settingsApplied("openai", "gpt-5.6-sol", threadId),
			...turn("Second", "gpt-5.6-sol"),
			settingsApplied("ollama", "qwen3-coder"),
			...turn("Third"),
			settingsApplied("lmstudio", "other-model", "66666666-6666-4666-8666-666666666666"),
		]);

		expect(assistantLabels(entries)).toEqual(["azure/gpt-5.5", "openai-codex/gpt-5.6-sol", "ollama/qwen3-coder"]);
		expect(buildSessionContext(entries).models.default).toBe("ollama/qwen3-coder");
	});
});
