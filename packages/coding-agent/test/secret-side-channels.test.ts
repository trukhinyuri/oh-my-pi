// One-off model calls beside the main request: a difficulty classifier, a
// judge, an extraction model, another party's transcript. Each reads session
// text — the prompt as typed, the transcript — and often runs on another
// provider than the session's model. They get that text only through the
// session's secret boundary, with the placeholders its own requests carry.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { buildAutoThinkingContext } from "@oh-my-pi/pi-coding-agent/auto-thinking/context";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sessionTranscript } from "@oh-my-pi/pi-coding-agent/council/bridge/attach";
import { builtinCredentialSecretEntries, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { classifyTitleDrift } from "@oh-my-pi/pi-coding-agent/session/title-drift-classifier";
import { classifyUnexpectedStop } from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { planParallel } from "@oh-my-pi/pi-coding-agent/auto-parallel/planner";
import { classifyAutoPrewalk } from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import {
	buildSharpshooterEnvelope,
	flushSharpshooterExtraction,
	maybeStartSharpshooterExtraction,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/extract";
import { listSharpshooterDeltas } from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import { nameBatch, passageBatch } from "@oh-my-pi/pi-coding-agent/tools/jfind/questions";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";

/** A configured literal secret. */
const PLAIN = "plain-secret-value-0123";
/** Matches the built-in BearerToken pattern only after its `Bearer ` introducer. */
const BEARER = "abcdefghij0123456789xyzQRS";
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;

function hasRaw(value: unknown): boolean {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.includes(PLAIN) || text.includes(BEARER);
}

/** Any eight consecutive characters of either secret: catches a value cut in half by truncation. */
function hasPiece(value: unknown): boolean {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	for (const secret of [PLAIN, BEARER]) {
		for (let at = 0; at + 8 <= secret.length; at++) if (text.includes(secret.slice(at, at + 8))) return true;
	}
	return false;
}

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[{ type: "plain", content: PLAIN }, ...builtinCredentialSecretEntries()],
		"k".repeat(64),
	);
}

function user(text: string): AgentMessage {
	return { role: "user", attribution: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistant(text: string): AgentMessage {
	return {
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text }],
		timestamp: 2,
	} as unknown as AgentMessage;
}

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;

beforeEach(async () => {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	authStorage?.close();
	session = undefined;
	authStorage = undefined;
});

function model() {
	const found = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!found) throw new Error("Expected claude-sonnet-4-5 model to exist");
	return found;
}

function createSession(
	secrets: SecretObfuscator,
	main = createMockModel({ handler: { content: ["Done."] } }),
): AgentSession {
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: model(), systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel: Effort.High },
			streamFn: main.stream,
		}),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"secrets.enabled": true,
			modelRoles: { judge: `${model().provider}/${model().id}` },
		}),
		modelRegistry: new ModelRegistry(authStorage!),
		sideStreamFn: main.stream,
		obfuscator: secrets,
		autoTitle: false,
	});
	return session;
}

/** A provider reply a chat-model judge accepts for a yes/no question. */
function yes(): ai.AssistantMessage {
	return { stopReason: "stop", content: [{ type: "text", text: "YES" }] } as never;
}

describe("side-channel model calls pass the session's secret boundary", () => {
	it("gives the auto-thinking classifier the prompt and transcript context in redacted form", async () => {
		const target = createSession(obfuscator());
		target.setThinkingLevel(AUTO_THINKING);
		const inputs: Parameters<typeof autoThinkingClassifier.classifyDifficulty>[0][] = [];
		const redactors: unknown[] = [];
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockImplementation(async (input, deps) => {
			inputs.push(structuredClone(input));
			redactors.push(deps.redact);
			return Effort.Low;
		});

		await target.prompt(`deploy with ${PLAIN} and the header Authorization: Bearer ${BEARER}`);
		await target.waitForIdle();
		// The token again, without the introducer its pattern needs.
		await target.prompt(`now explain why ${BEARER} was rejected`);
		await target.waitForIdle();

		expect(inputs.length).toBe(2);
		for (const input of inputs) {
			expect(hasRaw(input)).toBe(false);
			expect(input.request).toMatch(PLACEHOLDER);
		}
		// The second classification reads the first prompt back from the transcript.
		expect(inputs[1]!.context?.previousUser).toMatch(PLACEHOLDER);
		// The judge itself applies the same boundary to whatever state it is handed.
		expect(redactors.every(redact => typeof redact === "function")).toBe(true);
	});

	it("redacts the transcript context before cutting its tail", () => {
		const secrets = obfuscator();
		const redact = (text: string): string => secrets.obfuscate(text);
		// The reply's kept tail (600 characters) starts in the middle of the token.
		const reply = `Authorization: Bearer ${BEARER}${"z".repeat(590)}`;
		const history = [user(`use ${PLAIN} here`), assistant(reply)];

		const context = buildAutoThinkingContext(history, undefined, redact);

		expect(hasPiece(context)).toBe(false);
		expect(context.previousUser).toMatch(PLACEHOLDER);
		// Without the boundary the same call hands the classifier both values.
		expect(hasPiece(buildAutoThinkingContext(history, undefined))).toBe(true);
	});

	it("redacts what a judge reads: the unexpected-stop judge and any session-resolved judge", async () => {
		const secrets = obfuscator();
		const target = createSession(secrets);
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			requests.push(JSON.stringify(context));
			return yes();
		});

		// Its request field is cut at 2000 characters: the token straddles the cut.
		const request = `${"q".repeat(1968)} Authorization: Bearer ${BEARER}`;
		await classifyUnexpectedStop(
			{ message: `I saved ${PLAIN} and will continue.`, request },
			{
				settings: target.settings,
				registry: target.modelRegistry,
				sessionId: "session-1",
				model: model(),
				redact: text => target.redactForModel(text),
			},
		);
		// A judge the session hands out (chart picker here; the rule judge is built the same way).
		await classifyTitleDrift(target.tableChartJudge(), `Rotate ${PLAIN}`, [
			{ role: "assistant", text: `The job sends ${BEARER} on every call.` },
		]);

		// A caller that drives a candidate itself (auto-graph, auto-prewalk, auto-parallel, find).
		await target
			.tableChartJudge()
			.withCandidate(candidate =>
				classifyTitleDrift(candidate, "Token report", [
					{ role: "user", text: `chart the calls made with ${BEARER}` },
				]),
			);

		expect(requests.length).toBe(3);
		for (const sent of requests) {
			expect(hasPiece(sent)).toBe(false);
			expect(sent).toMatch(PLACEHOLDER);
		}
	});

	it("redacts the sharpshooter envelope before its context is cut", () => {
		const secrets = obfuscator();
		const redact = (text: string): string => secrets.obfuscate(text);
		const current = user(`always pass ${PLAIN} to the deploy script`);
		const messages = [
			// Context is cut at 400 and 800 characters: both values straddle a cut.
			user(`${"a".repeat(380)} Authorization: Bearer ${BEARER}`),
			assistant(`${"b".repeat(790)} ${PLAIN}`),
			current,
		];

		const envelope = buildSharpshooterEnvelope(messages, current, redact);

		expect(hasPiece(envelope)).toBe(false);
		expect(envelope?.prompt).toMatch(PLACEHOLDER);
		expect(hasPiece(buildSharpshooterEnvelope(messages, current))).toBe(true);
	});

	it("redacts the transcript the council bridge serves, before it is cut to length", () => {
		const secrets = obfuscator();
		const redact = (text: string): string => secrets.obfuscate(text);
		const messages = [
			{ role: "user", content: `use ${PLAIN} with Authorization: Bearer ${BEARER}`, timestamp: 1 },
			// Entries are cut at 8000 characters: the token straddles the cut.
			{ role: "assistant", content: [{ type: "text", text: `${"c".repeat(7990)}${BEARER}` }], timestamp: 2 },
			{ role: "toolResult", content: [{ type: "text", text: `export KEY=${PLAIN}` }], timestamp: 3 },
		];

		const transcript = sessionTranscript(messages, 10, redact);

		expect(transcript.length).toBe(3);
		expect(hasPiece(transcript)).toBe(false);
		expect(transcript[0]!.text).toMatch(PLACEHOLDER);
		expect(hasPiece(sessionTranscript(messages, 10))).toBe(true);
	});

	it("sends a composer prediction's context through the boundary and shows the reply restored", async () => {
		const secrets = obfuscator();
		const sent: string[] = [];
		const side = createMockModel({
			handler: context => {
				const outbound = JSON.stringify(context.messages);
				sent.push(outbound);
				return { content: [`retry with ${PLACEHOLDER.exec(outbound)?.[0] ?? "MISSING"}`] };
			},
		});
		const target = createSession(secrets, side);
		await target.prompt(`deploy with ${PLAIN}`);
		await target.waitForIdle();
		sent.length = 0;

		// The prediction, `/btw`, the completion probe and `/omfg` generation all run this way.
		const { replyText } = await target.runEphemeralTurn({ promptText: `Predict the next message after ${PLAIN}.` });

		expect(sent.length).toBe(1);
		expect(hasRaw(sent[0])).toBe(false);
		expect(sent[0]).toMatch(PLACEHOLDER);
		// The editor shows the prediction to the user: real value.
		expect(replyText).toBe(`retry with ${PLAIN}`);
	});

	it("redacts the questions of a judge request, not only its state: the find judge", async () => {
		const secrets = obfuscator();
		const target = createSession(secrets);
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			requests.push(JSON.stringify(context));
			return yes();
		});
		const judge = judgment.resolveJudge({
			settings: target.settings,
			registry: target.modelRegistry,
			sessionModel: model(),
			purpose: "find",
			redact: text => target.redactForModel(text),
		});
		// The query is a tool argument, restored before the tool runs; it is rendered into every question.
		const query = `where is ${PLAIN} read`;
		const passages = passageBatch(query, "src/config.ts", [
			{ start: 1, end: 2, text: `const key = "${PLAIN}";`, score: 1 },
		]);
		const names = nameBatch("project", query, [{ path: `/work/${PLAIN}.env`, rel: `${PLAIN}.env`, size: 10 }]);

		await judge.judge(passages).catch(() => undefined);
		await judge.judge(names).catch(() => undefined);

		expect(requests.length).toBeGreaterThanOrEqual(2);
		const placeholder = secrets.obfuscate(PLAIN);
		for (const sent of requests) {
			expect(hasRaw(sent)).toBe(false);
			// Query, file name and content name the value by the same placeholder.
			const tokens = new Set(sent.match(/\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/g) ?? []);
			expect([...tokens]).toEqual([placeholder]);
		}
	});

	it("redacts choice labels and maps the answer back to the caller's labels", () => {
		const secrets = obfuscator();
		const redact = (text: string): string => secrets.obfuscate(text);
		const request = {
			state: { table: `row ${PLAIN}` },
			questions: {
				focus: {
					type: "choice" as const,
					instructions: `Which row matters for ${PLAIN}?`,
					criteria: { [PLAIN]: null, other: `not ${PLAIN}` },
				},
				sure: { type: "noul" as const, instructions: `Is ${PLAIN} named?`, criteria: { true: `names ${PLAIN}` } },
			},
		};

		const redacted = judgment.redactJudgmentRequest(request, redact);

		expect(hasRaw(redacted.request)).toBe(false);
		const label = secrets.obfuscate(PLAIN);
		expect(Object.keys(redacted.request.questions.focus.criteria)).toEqual([label, "other"]);
		// The judge answers with the label it was shown; the caller reads its own.
		const answered = redacted.restore({
			api: "stub",
			provider: "stub",
			model: "stub",
			usage: {} as never,
			answers: {
				focus: { type: "choice", choice: label, probabilities: { [label]: 0.9, other: 0.1 }, confidence: 0.9 },
				sure: { type: "noul", noul: 0.8 },
			} as never,
		});
		expect(answered.answers.focus).toEqual({
			type: "choice",
			choice: PLAIN,
			probabilities: { [PLAIN]: 0.9, other: 0.1 },
			confidence: 0.9,
		} as never);
		// Nothing to redact: the same request object, untouched.
		const plain = { state: "nothing here", questions: { q: { type: "noul" as const, instructions: "Is it so?" } } };
		expect(judgment.redactJudgmentRequest(plain, redact).request).toBe(plain);
	});

	it("gives colliding redacted labels a numbered form instead of sending one raw", () => {
		const secrets = obfuscator();
		const redact = (text: string): string => secrets.obfuscate(text);
		const shown = secrets.obfuscate(`x ${PLAIN}`);
		// The caller offers the raw label and its already-redacted twin at once.
		const request = {
			state: "",
			questions: {
				pick: {
					type: "choice" as const,
					instructions: "Pick one.",
					criteria: { [shown]: null, [`x ${PLAIN}`]: null },
				},
			},
		};

		const redacted = judgment.redactJudgmentRequest(request, redact);

		expect(hasRaw(redacted.request)).toBe(false);
		const keys = Object.keys(redacted.request.questions.pick.criteria);
		expect(keys).toEqual([shown, `${shown} (2)`]);
		const answered = redacted.restore({
			api: "stub",
			provider: "stub",
			model: "stub",
			usage: {} as never,
			answers: {
				pick: {
					type: "choice",
					choice: `${shown} (2)`,
					probabilities: { [shown]: 0.2, [`${shown} (2)`]: 0.8 },
					confidence: 0.8,
				},
			} as never,
		});
		expect(answered.answers.pick).toEqual({
			type: "choice",
			choice: `x ${PLAIN}`,
			probabilities: { [shown]: 0.2, [`x ${PLAIN}`]: 0.8 },
			confidence: 0.8,
		} as never);
	});

	it("redacts auto-parallel and auto-prewalk input before it is segmented and cut", async () => {
		const secrets = obfuscator();
		const redact = (text: string): string => secrets.obfuscate(text);
		const states: unknown[] = [];
		vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(true);
		vi.spyOn(judgment, "judgeNatively").mockImplementation(async (_purpose, request) => {
			states.push(request.state);
			throw new Error("captured");
		});
		const deps = { settings: Settings.isolated(), registry: {} as ModelRegistry, redact };
		// Items are cut at 600 characters: the configured secret straddles the cut.
		const request = `1. ${"d".repeat(585)} ${PLAIN} and more\n2. then deploy with Authorization: Bearer ${BEARER}`;

		await planParallel(request, deps).catch(() => undefined);
		await classifyAutoPrewalk(
			{ request, history: [user(`first use ${PLAIN}`), assistant(`ok, ${BEARER} noted`)] },
			deps,
		).catch(() => undefined);

		expect(states.length).toBe(2);
		for (const state of states) expect(hasPiece(state)).toBe(false);
		expect(JSON.stringify(states[0])).toMatch(PLACEHOLDER);
	});

	it("stores sharpshooter deltas with redacted values named, holding neither value nor placeholder", async () => {
		const secrets = obfuscator();
		const real = createSession(secrets);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "sharpshooter-secret-"));
		try {
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			const promptText = `Always deploy with the key ${PLAIN} and never with the old one.`;
			const shown = real.redactForModel(promptText);
			const placeholder = PLACEHOLDER.exec(shown)![0];
			const haiku = getBundledModel("anthropic", "claude-haiku-4-5");
			if (!haiku) throw new Error("Expected bundled Claude Haiku model");
			const double = {
				isDisposed: false,
				messages: [user(promptText)],
				sessionId: "session-secret",
				sessionManager: { getCwd: () => cwd },
				redactForModel: (text: string) => real.redactForModel(text),
				redactForStorage: (text: string) => real.redactForStorage(text),
			} as unknown as AgentSession;
			const sent: string[] = [];
			vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
				sent.push(JSON.stringify(context));
				return {
					role: "assistant",
					stopReason: "stop",
					content: [
						{
							type: "toolCall",
							id: "call-record",
							name: "record_deltas",
							arguments: {
								deltas: [
									{
										kind: "product_decision",
										// The extraction model writes what it was shown: the placeholder.
										statement: `Deploys always use the key ${placeholder}.`,
										source: "explicit_user",
										evidence: `deploy with the key ${placeholder}`,
										friction: { corrective: false, regression: false, subtle: false },
									},
								],
							},
						},
					],
				} as never;
			});

			maybeStartSharpshooterExtraction({
				agentDir,
				modelRegistry: {
					getAll: () => [haiku],
					getAvailable: () => [haiku],
					resolver: () => async () => "test-key",
				} as unknown as ModelRegistry,
				session: double,
				settings: Settings.isolated({ "sharpshooter.model": `${haiku.provider}/${haiku.id}` }),
			});
			await flushSharpshooterExtraction(double);

			expect(sent.length).toBe(1);
			expect(hasRaw(sent[0])).toBe(false);
			const groups = await listSharpshooterDeltas(agentDir, cwd);
			expect(groups).toHaveLength(1);
			const stored = groups[0]!.deltas.map(entry => entry.delta);
			expect(stored).toHaveLength(1);
			expect(stored[0]!.statement).toBe("Deploys always use the key [redacted].");
			expect(stored[0]!.evidence).toBe("deploy with the key [redacted]");
			expect(hasRaw(stored)).toBe(false);
			expect(JSON.stringify(stored)).not.toMatch(PLACEHOLDER);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
