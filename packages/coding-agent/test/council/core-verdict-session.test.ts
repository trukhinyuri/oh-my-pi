import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type Message, type UserMessage, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import {
	buildVerdictPrompt,
	createVerdictSession,
	sessionOrderingRunner,
	runVerdict,
	VERDICT_SYSTEM_PROMPT,
} from "@oh-my-pi/pi-coding-agent/council/deliberation/verdict";
import type { VerdictInput } from "@oh-my-pi/pi-coding-agent/council/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const INPUT: VerdictInput = {
	issue: {
		id: "iss_test0000000001",
		question: "Переносить ли кластер в новый дата-центр в ноябре?",
		domain: "reliability",
	},
	options: [
		"Перенести кластер в новый дата-центр в ноябре по плану.",
		"Оставить кластер в текущем дата-центре до весны.",
	],
	evidence: {
		queries: [{ id: "q_aaaaaaaaaaaa", optionIndex: 0, text: "перенос кластера" }],
		items: [
			{
				id: "ev_aaaaaaaaaaaa",
				text: "Окно обслуживания нового ДЦ закрыто до 15 ноября.",
				source: "https://example.org/dc",
				kind: "tool_result",
				tag: "O",
				queryId: "q_aaaaaaaaaaaa",
				authoredBy: "third_party",
			},
		],
	},
	facts: [],
	lens: { domains: ["reliability"], checklist: ["Как выглядит откат?"] },
};

function userTexts(messages: readonly Message[]): string[] {
	return messages
		.filter((m): m is UserMessage => m.role === "user")
		.map(m =>
			typeof m.content === "string" ? m.content : m.content.map(c => (c.type === "text" ? c.text : "")).join(""),
		);
}

describe("I1 clean verdict context", () => {
	beforeAll(() => registerMockApi("council-test"));
	afterAll(() => unregisterCustomApis("council-test"));

	it("sends exactly buildVerdictPrompt(I) with the council-only system prompt, no context files, no memory", async () => {
		using dir = TempDir.createSync("@council-v-");
		// A context file and a project rules dir next to the verdict cwd must not be discovered.
		await Bun.write(path.join(dir.path(), "AGENTS.md"), "LEAK_AGENTS_MD Yuri prefers option B");
		const model = createMockModel({
			provider: "mock",
			handler: {
				content: [
					'{"choice":"A","confidence":0.8,"reasons":["Окно закрыто до 15 ноября."],"evidence_ids":["ev_aaaaaaaaaaaa"],"flip_condition":"окно открыто"}',
				],
			},
		});
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
		const cwd = path.join(dir.path(), "verdict-cwd");

		const handle = await createVerdictSession({ model, modelRegistry, cwd, computeTimeoutMs: 5_000 });
		try {
			expect(handle.session.systemPrompt).toEqual([VERDICT_SYSTEM_PROMPT]);
			expect(handle.session.getActiveToolNames()).toEqual(["council_compute"]);
			expect(handle.session.getMnemopiSessionState()).toBeUndefined();
			expect(handle.session.getHindsightSessionState()).toBeUndefined();
			expect(cfgMemoryBackend.get(handle.session.settings)).toBe("off");
			const prompt = buildVerdictPrompt(INPUT, [1, 0]);
			await handle.session.prompt(prompt);
			expect(model.calls.length).toBe(1);
			const request = model.calls[0].context;
			// The whole provider request: system prompt, messages and tools — nothing else.
			expect(request.systemPrompt).toEqual([VERDICT_SYSTEM_PROMPT]);
			expect(request.messages.length).toBe(1);
			expect(userTexts(request.messages)).toEqual([prompt]);
			expect((request.tools ?? []).map(tool => tool.name)).toEqual(["council_compute"]);
			expect(JSON.stringify(request)).not.toContain("LEAK_AGENTS_MD");
			expect(JSON.stringify(request)).not.toContain("system-reminder");
		} finally {
			await handle.session.dispose();
		}

		const runnerModel = createMockModel({
			provider: "mock",
			handler: ctx => {
				const text = userTexts(ctx.messages)[0] ?? "";
				// Option "Оставить…" sits at letter A in ordering [1,0] and at B in [0,1].
				const letter = text.includes("A. Оставить") ? "A" : "B";
				return {
					content: [
						`{"choice":"${letter}","confidence":0.9,"reasons":["Откат проще."],"evidence_ids":[],"flip_condition":"x"}`,
					],
				};
			},
		});
		const verdict = await runVerdict(
			INPUT,
			sessionOrderingRunner(INPUT, { model: runnerModel, modelRegistry, cwd, computeTimeoutMs: 5_000 }),
			new AbortController().signal,
		);
		expect(runnerModel.calls.map(c => userTexts(c.context.messages)[0]).sort()).toEqual(
			[buildVerdictPrompt(INPUT, [0, 1]), buildVerdictPrompt(INPUT, [1, 0])].sort(),
		);
		expect(verdict.choice).toBe(1);
		expect(verdict.orderingAgreement).toBe(1);
		auth.close();
	});

	it("I15: a council_compute call from V runs in the sandbox and its stdout returns to V", async () => {
		using dir = TempDir.createSync("@council-v-");
		const model = createMockModel({
			provider: "mock",
			handler: ctx => {
				const last = ctx.messages.at(-1);
				if (last?.role !== "toolResult") {
					return {
						content: [
							{
								type: "toolCall",
								name: "council_compute",
								arguments: { python: "print(40 * 1000 * 0.09)", purpose: "egress cost" },
							},
						],
					};
				}
				return {
					content: ['{"choice":"A","confidence":0.9,"reasons":["3600"],"evidence_ids":[],"flip_condition":"x"}'],
				};
			},
		});
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
		const handle = await createVerdictSession({
			model,
			modelRegistry,
			cwd: path.join(dir.path(), "verdict-cwd"),
			computeTimeoutMs: 20_000,
		});
		try {
			await handle.session.prompt(buildVerdictPrompt(INPUT, [0, 1]));
			expect(handle.computeRuns).toHaveLength(1);
			expect(handle.computeRuns[0]).toMatchObject({ exitCode: 0, stdout: "3600.0\n", purpose: "egress cost" });
			const toolResult = model.calls.at(-1)?.context.messages.at(-1);
			expect(toolResult?.role).toBe("toolResult");
			expect(JSON.stringify(toolResult)).toContain("3600.0");
		} finally {
			await handle.session.dispose();
			auth.close();
		}
	});
});
