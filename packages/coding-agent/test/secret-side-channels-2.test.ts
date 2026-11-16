// More model requests and stores beside the main request, fed with text the
// session's own model only reads redacted: the edit repair model, the judge a
// cell calls, the Spotlight ranker, the commit-message model of an isolated
// task, and the consolidation of stored preferences.
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { attemptEditAutoRepair } from "@oh-my-pi/pi-coding-agent/edit/auto-repair";
import { sessionJudge } from "@oh-my-pi/pi-coding-agent/eval/judgment-bridge";
import { builtinCredentialSecretEntries, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { PLACEHOLDER_RE } from "@oh-my-pi/pi-coding-agent/secrets/placeholder";
import { runSharpshooterConsolidation } from "@oh-my-pi/pi-coding-agent/sharpshooter/consolidate";
import { appendSharpshooterDelta } from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import type { SharpshooterDelta } from "@oh-my-pi/pi-coding-agent/sharpshooter/types";
import type { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { RecordingScorer } from "@oh-my-pi/pi-coding-agent/spotlight/scorer";
import { SpeechEnhancer } from "@oh-my-pi/pi-coding-agent/tts/speech-enhancer";
import { makeIsolationCommitMessage } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** A configured literal secret. */
const PLAIN = "plain-secret-value-0123";
/** Matches the built-in BearerToken pattern only after its `Bearer ` introducer. */
const BEARER = "abcdefghij0123456789xyzQRS";
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;

function hasRaw(value: unknown): boolean {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.includes(PLAIN) || text.includes(BEARER);
}

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[{ type: "plain", content: PLAIN, friendlyName: "DeployKey" }, ...builtinCredentialSecretEntries()],
		"k".repeat(64),
	);
}

/** The boundary a session hands its tools, over `secrets`: what `AgentSession` wires into `ToolSession`. */
function boundary(secrets: SecretObfuscator) {
	const redactForModel = (text: string): string => secrets.obfuscate(text);
	return {
		redactForModel,
		restoreFromModel: (text: string): string => secrets.deobfuscate(text),
		redactForStorage: (text: string): string => {
			let stored = redactForModel(text).replace(PLACEHOLDER_RE, token =>
				secrets.deobfuscate(token) === token ? token : "[redacted]",
			);
			for (const token of secrets.unresolvedPlaceholders(stored)) stored = stored.replaceAll(token, "[redacted]");
			return stored;
		},
	};
}

function localModel(): Model<Api> {
	return {
		id: "repair-model",
		name: "Repair Model",
		api: "openai-responses",
		provider: "llama.cpp",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as Model<Api>;
}

function smolSession(secrets: SecretObfuscator | undefined, overrides: Record<string, unknown> = {}): ToolSession {
	const model = localModel();
	const settings = Settings.isolated({ "edit.autoRepair.enabled": true, ...overrides });
	settings.setModelRole("smol", "llama.cpp/repair-model");
	return {
		settings,
		modelRegistry: {
			getAvailable: () => [model],
			getAll: () => [model],
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as ModelRegistry,
		getSessionId: () => "sess",
		getActiveModel: () => model,
		...(secrets ? boundary(secrets) : {}),
	} as unknown as ToolSession;
}

function requestText(context: unknown): string {
	return JSON.stringify(context);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("edit auto-repair", () => {
	const PREV = [
		"export function beta(b: number): number {",
		`\tconst key = "${PLAIN}";`,
		"\tconst doubled = b * 2;",
		"\treturn doubled + key.length;",
		"}",
	].join("\n");
	const BROKEN = PREV.replace("const doubled = b * 2;", "const doubled = (b * 3;");
	const REPAIRED = PREV.replace("const doubled = b * 2;", "const doubled = (b * 3);");

	it("sends the repair model the redacted region and writes the real value back, byte for byte", async () => {
		using tempDir = TempDir.createSync("@omp-edit-repair-secret-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		const secrets = obfuscator();
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const sent = requestText(context);
			requests.push(sent);
			// The repair model answers in the terms it was given: the placeholder.
			const token = PLACEHOLDER.exec(sent)?.[0] ?? "NO_PLACEHOLDER";
			return createAssistantMessage(REPAIRED.replace(PLAIN, () => token));
		});
		let written: string | undefined;

		const outcome = await attemptEditAutoRepair({
			session: smolSession(secrets),
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: (async (_path: string, content: string) => {
				written = content;
				return { finalContent: content };
			}) as never,
		});

		expect(requests.length).toBe(1);
		expect(hasRaw(requests[0])).toBe(false);
		expect(requests[0]).toMatch(PLACEHOLDER);
		expect(outcome).toBeDefined();
		// The file gets the value, not a token: identical to the intended source.
		expect(written).toBe(REPAIRED);
	}, 20_000);

	it("repairs as before when the session has no secret boundary", async () => {
		using tempDir = TempDir.createSync("@omp-edit-repair-plain-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage(REPAIRED));
		let written: string | undefined;

		await attemptEditAutoRepair({
			session: smolSession(undefined),
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: (async (_path: string, content: string) => {
				written = content;
				return { finalContent: content };
			}) as never,
		});

		expect(written).toBe(REPAIRED);
	}, 20_000);
});

describe("other side requests", () => {
	it("redacts the request of the judge a cell calls", async () => {
		const secrets = obfuscator();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const session = {
			settings: Settings.isolated({ modelRoles: { judge: `${model.provider}/${model.id}` } }),
			modelRegistry: new ModelRegistry(auth),
			getActiveModel: () => model,
			getSessionId: () => "sess",
			sessionManager: undefined,
			...boundary(secrets),
		} as unknown as ToolSession;
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			requests.push(requestText(context));
			return { stopReason: "stop", content: [{ type: "text", text: "YES" }] } as never;
		});

		await sessionJudge({ session }, "judge")
			.judge({
				state: { output: `curl -H "Authorization: Bearer ${BEARER}" printed ${PLAIN}` },
				questions: { ok: { type: "noul", instructions: `Does the output show ${PLAIN}?` } },
			})
			.catch(() => undefined);
		auth.close();

		expect(requests.length).toBeGreaterThan(0);
		for (const sent of requests) {
			expect(hasRaw(sent)).toBe(false);
			expect(sent).toMatch(PLACEHOLDER);
		}
	});

	it("redacts what Spotlight is sent: tool output lines, the task and the agent's own words", async () => {
		const secrets = obfuscator();
		const requests: unknown[] = [];
		const client = {
			model: "ranker",
			rank: async (request: { items: string[] }) => {
				requests.push(structuredClone(request));
				return { scores: { line: request.items.map(() => 0.5) }, ms: 1, inputTokens: 1, costUsd: 0 };
			},
		} as unknown as SpotlightClient;
		const scorer = new RecordingScorer(client, "off" as never, text => secrets.obfuscate(text));

		const scores = await scorer.score([`export KEY=${PLAIN}`, `Authorization: Bearer ${BEARER}`, "plain line"], {
			task: `rotate ${PLAIN}`,
			said: `I will read the file that holds ${PLAIN}.`,
			intent: "Reading the deploy config",
			commands: [`grep ${PLAIN} deploy.sh`],
			source: `cat deploy.sh # ${PLAIN}`,
		} as never);

		expect(scores).toEqual([0.5, 0.5, 0.5]);
		expect(requests.length).toBe(1);
		expect(hasRaw(requests[0])).toBe(false);
		expect(JSON.stringify(requests[0])).toMatch(PLACEHOLDER);
		expect(hasRaw(scorer.params)).toBe(false);
		// Without a boundary the same call sends the values.
		const open = new RecordingScorer(client, "off" as never);
		await open.score([`export KEY=${PLAIN}`], { task: "", said: "", intent: "", commands: [], source: "" } as never);
		expect(hasRaw(requests[1])).toBe(true);
	});

	it("redacts the block the speech rewrite model reads and restores what the voice says", async () => {
		const secrets = obfuscator();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({ modelRoles: { tiny: `${model.provider}/${model.id}` } });
		const registry = new ModelRegistry(auth, undefined, { settings });
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const sent = requestText(context);
			requests.push(sent);
			return {
				stopReason: "stop",
				content: [{ type: "text", text: `The key is ${PLACEHOLDER.exec(sent)?.[0] ?? "MISSING"}.` }],
			} as never;
		});
		const { redactForModel, restoreFromModel } = boundary(secrets);

		// The block is display text: the value is in it.
		const spoken = await new SpeechEnhancer({
			settings,
			registry,
			sessionId: "session-1",
			redactForModel,
			restoreFromModel,
		}).rewrite(`**The key is \`${PLAIN}\`.**`);
		auth.close();

		expect(requests.length).toBe(1);
		expect(hasRaw(requests[0])).toBe(false);
		expect(spoken).toBe(`The key is ${PLAIN}.`);
	});

	it("redacts the diff an isolated task's commit-message model reads, and names the value in the message", async () => {
		const secrets = obfuscator();
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const sent = requestText(context);
			requests.push(sent);
			return createAssistantMessage(`feat: add deploy key ${PLACEHOLDER.exec(sent)?.[0] ?? "MISSING"}`);
		});
		const build = makeIsolationCommitMessage(smolSession(secrets, { "task.isolation.commits": "ai" }))();
		expect(build).toBeDefined();

		const message = await build!(`+++ b/deploy.sh\n+export KEY=${PLAIN}\n`);

		expect(requests.length).toBeGreaterThan(0);
		for (const sent of requests) expect(hasRaw(sent)).toBe(false);
		// The message goes into git history: no value and no token.
		expect(message).toBe("feat: add deploy key [redacted]");
	});
});

describe("sharpshooter consolidation", () => {
	function delta(statement: string): SharpshooterDelta {
		return {
			v: 1,
			kind: "architecture_decision",
			statement,
			source: "explicit_user",
			evidence: statement,
			friction: { corrective: false, regression: false, subtle: true },
			sessionId: "session-a",
			ts: 1,
		};
	}

	it("redacts stored deltas on the way to the model and stores the consolidated files redacted", async () => {
		using root = TempDir.createSync("@sharpshooter-consolidate-secret-");
		const agentDir = path.join(root.path(), "agent");
		const cwd = path.join(root.path(), "project");
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(auth, path.join(root.path(), "models.yml"));
		const secrets = obfuscator();
		// What an earlier version stored: one delta with the value, one with a placeholder
		// another process minted, which resolves to nothing here.
		const dead = "$$DEPLOYKEY_AB12CD34EF56:L$$";
		await appendSharpshooterDelta(agentDir, cwd, delta(`Deploys always use the key ${PLAIN}.`));
		await appendSharpshooterDelta(agentDir, cwd, { ...delta(`Never rotate ${dead} by hand.`), ts: 2 });
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			requests.push(requestText(context));
			return {
				...createAssistantMessage(""),
				stopReason: "toolUse",
				content: [
					{
						type: "toolCall",
						id: "replace-1",
						name: "replace_memory_files",
						// A model that still wrote the value: it must not reach the store.
						arguments: { files: [{ name: "architecture.md", content: `- Deploys use ${PLAIN}.\n` }] },
					},
				],
			} as never;
		});

		const result = await runSharpshooterConsolidation({
			agentDir,
			cwd,
			settings: Settings.isolated({ "sharpshooter.model": "anthropic/claude-haiku-4-5" }),
			modelRegistry,
			sessionId: "01900000-0000-7000-8000-000000000001",
			force: true,
			redactForStorage: boundary(secrets).redactForStorage,
		});
		auth.close();

		expect(result).toMatchObject({ ran: true, deltas: 2 });
		expect(requests.length).toBe(1);
		expect(hasRaw(requests[0])).toBe(false);
		expect(requests[0]).not.toContain(dead);
		expect(requests[0]).toContain("Deploys always use the key [redacted].");
		expect(requests[0]).toContain("Never rotate [redacted] by hand.");
		const stored = await Bun.file(sharpshooterMemoryFilePath(agentDir, cwd, "architecture.md")).text();
		expect(stored).toContain("- Deploys use [redacted].");
		expect(hasRaw(stored)).toBe(false);
	});
});

describe("unresolved placeholders without a friendly name", () => {
	it("recognizes a generated unnamed token and leaves look-alikes alone", () => {
		// A secret configured without a name, as environment secrets are.
		const unnamed = "another-plain-value-777";
		const entries = [{ type: "plain" as const, content: unnamed }];
		// What a process that knows it mints: no name, a tag and a hint.
		const minted = new SecretObfuscator(entries, "k".repeat(64)).obfuscate(unnamed);
		expect(minted).toMatch(/^\$\$[A-Z0-9]{12}:[ULCM]\$\$$/);
		// An obfuscator that never saw that value (another configuration): the token resolves to nothing.
		const other = obfuscator();
		expect(other.deobfuscate(`echo ${minted}`)).toBe(`echo ${minted}`);
		expect(other.unresolvedPlaceholders(`echo ${minted}`)).toEqual([minted]);
		// The one that minted it resolves it.
		const same = new SecretObfuscator(entries, "k".repeat(64));
		expect(same.unresolvedPlaceholders(`echo ${minted}`)).toEqual([]);

		for (const text of [
			// A Makefile recipe and a shell: escaped dollars around a variable.
			"\t@echo $$VAR$$ $$HOME $$(PWD) $$$$",
			// A template token of exactly twelve letters, with and without a hint-like suffix.
			"$$DATABASEHOST$$ $$DATABASEHOST:M$$",
			// Twelve mixed characters but no hint: could be anyone's template id.
			"$$ORDER2024ID1$$",
			// Twelve digits with a hint: a value without letters gets no hint, so this is not ours.
			"$$123456789012:M$$",
			// Display math.
			"$$E = mc^2$$ and $$x_1 + x_2:M$$",
			// Wrong tag length.
			"$$AB12CD34EF5:M$$ $$AB12CD34EF567:M$$",
		]) {
			expect(other.unresolvedPlaceholders(text)).toEqual([]);
		}
	});
});
