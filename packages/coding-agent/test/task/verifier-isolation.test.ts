import { beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import {
	decorrelateVerifierModelPatterns,
	inferModelFamily,
	isVerificationSubagent,
	nextVerifierPanelIndex,
	resetVerifierPanelIndexForTest,
	sanitizeVerifierText,
	VERIFICATION_SUBAGENT_NAMES,
} from "@oh-my-pi/pi-coding-agent/task/verifier-isolation";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";

const VERIFIER_AGENT: AgentDefinition = {
	name: "verifier",
	description: "Verification specialist",
	systemPrompt: "Verify claims independently.",
	source: "bundled",
	tools: ["read", "grep", "glob"],
	model: [
		"google-antigravity/gemini-4-argon:high",
		"anthropic/claude-opus-4-6:high",
		"openai-codex/gpt-5.4-high:xhigh",
		"kimi-code/kimi-for-coding:high",
	],
};

const WORKER_AGENT: AgentDefinition = {
	name: "worker",
	description: "Worker specialist",
	systemPrompt: "Execute assigned work.",
	source: "bundled",
	tools: ["read", "edit", "write"],
	model: ["google-antigravity/gemini-4-argon:high", "anthropic/claude-opus-4-6:high"],
};

function createSession(
	options: {
		activeModel?: string;
		crossFamilyVerification?: boolean;
		isolateVerifierContext?: boolean;
	} = {},
): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"task.maxRecursionDepth": 2,
			"task.isolation.enabled": false,
			...(options.crossFamilyVerification !== undefined
				? { "task.crossFamilyVerification": options.crossFamilyVerification }
				: {}),
			...(options.isolateVerifierContext !== undefined
				? { "task.isolateVerifierContext": options.isolateVerifierContext }
				: {}),
		}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => [VERIFIER_AGENT, WORKER_AGENT],
		getActiveModelString: () => options.activeModel,
	} as unknown as ToolSession;
}

describe("verifier-isolation", () => {
	beforeEach(() => {
		resetVerifierPanelIndexForTest();
		vi.restoreAllMocks();
	});

	describe("isVerificationSubagent", () => {
		it("recognizes all verification and review subagent names case-insensitively", () => {
			for (const name of VERIFICATION_SUBAGENT_NAMES) {
				expect(isVerificationSubagent(name)).toBe(true);
				expect(isVerificationSubagent(`  ${name.toUpperCase()}  `)).toBe(true);
			}
			expect(isVerificationSubagent("worker")).toBe(false);
			expect(isVerificationSubagent("scout")).toBe(false);
			expect(isVerificationSubagent(undefined)).toBe(false);
		});
	});

	describe("inferModelFamily", () => {
		it("extracts canonical model families across providers and thinking suffixes", () => {
			expect(inferModelFamily("anthropic/claude-opus-4-6:high")).toBe("claude");
			expect(inferModelFamily("claude-opus-5-5")).toBe("claude");
			expect(inferModelFamily("google-antigravity/gemini-4-argon:max")).toBe("gemini");
			expect(inferModelFamily("gemini-4-argon")).toBe("gemini");
			expect(inferModelFamily("openai-codex/gpt-5.4-high:xhigh")).toBe("gpt");
			expect(inferModelFamily("openai/o3-pro:high")).toBe("gpt");
			expect(inferModelFamily("xai/grok-4:high")).toBe("grok");
			expect(inferModelFamily("kimi-code/kimi-for-coding:high")).toBe("kimi");
			expect(inferModelFamily("moonshot/k2-thinking")).toBe("kimi");
			expect(inferModelFamily("deepseek/deepseek-r1:high")).toBe("deepseek");
			expect(inferModelFamily("openrouter/qwen/qwen3-coder:exacto")).toBe("qwen");
			expect(inferModelFamily("zai/glm-5")).toBe("glm");
			expect(inferModelFamily("minimax/minimax-m2.5")).toBe("minimax");
			expect(inferModelFamily("mistral/codestral-latest")).toBe("mistral");
		});
	});

	describe("decorrelateVerifierModelPatterns", () => {
		const candidatePool = [
			"google-antigravity/gemini-4-argon:high",
			"anthropic/claude-opus-4-6:high",
			"openai-codex/gpt-5.4-high:xhigh",
			"kimi-code/kimi-for-coding:high",
		];

		it("is a no-op for single-pattern lists", () => {
			expect(
				decorrelateVerifierModelPatterns(
					["google-antigravity/gemini-4-argon:high"],
					"google-antigravity/gemini-4-argon",
					0,
				),
			).toEqual(["google-antigravity/gemini-4-argon:high"]);
		});

		it("demotes same-family models when parent is gemini-4-argon", () => {
			const ordered = decorrelateVerifierModelPatterns(candidatePool, "google-antigravity/gemini-4-argon", 0);
			expect(ordered).toEqual([
				"anthropic/claude-opus-4-6:high",
				"openai-codex/gpt-5.4-high:xhigh",
				"kimi-code/kimi-for-coding:high",
				"google-antigravity/gemini-4-argon:high",
			]);
		});

		it("demotes same-family models when parent is claude-opus-5-5", () => {
			const ordered = decorrelateVerifierModelPatterns(candidatePool, "anthropic/claude-opus-5-5", 0);
			expect(ordered).toEqual([
				"google-antigravity/gemini-4-argon:high",
				"openai-codex/gpt-5.4-high:xhigh",
				"kimi-code/kimi-for-coding:high",
				"anthropic/claude-opus-4-6:high",
			]);
		});

		it("rotates across 3 distinct cross-family groups for multi-verifier panels", () => {
			const panel0 = decorrelateVerifierModelPatterns(candidatePool, "google-antigravity/gemini-4-argon", 0);
			const panel1 = decorrelateVerifierModelPatterns(candidatePool, "google-antigravity/gemini-4-argon", 1);
			const panel2 = decorrelateVerifierModelPatterns(candidatePool, "google-antigravity/gemini-4-argon", 2);

			expect(inferModelFamily(panel0[0]!)).toBe("claude");
			expect(inferModelFamily(panel1[0]!)).toBe("gpt");
			expect(inferModelFamily(panel2[0]!)).toBe("kimi");
			expect(panel0.at(-1)).toBe("google-antigravity/gemini-4-argon:high");
			expect(panel1.at(-1)).toBe("google-antigravity/gemini-4-argon:high");
			expect(panel2.at(-1)).toBe("google-antigravity/gemini-4-argon:high");
		});
	});

	describe("sanitizeVerifierText", () => {
		it("strips <thinking> blocks, _thinking:_ lines, and self-assigned verdict banners while preserving evidence", () => {
			const raw = [
				"<thinking>",
				"I already wrote the code so it is definitely right.",
				"</thinking>",
				"<think>Short think tag that must also be stripped</think>",
				"_thinking:_ Quick internal justification that might anchor the verifier.",
				"Changed `packages/coding-agent/src/task/structured-subagent.ts:453` to decorrelate verifier models.",
				"",
				"**Verdict**: PASS — everything looks great",
				"**Verdict:** PASS — colon inside bold is also stripped",
				"Gate Status: CONFIRMED",
				"Overall_Correctness: patch is correct",
				"",
				"Observed test output: 4 passed in 12ms.",
			].join("\n");

			const cleaned = sanitizeVerifierText(raw);
			expect(cleaned).not.toContain("<thinking>");
			expect(cleaned).not.toContain("definitely right");
			expect(cleaned).not.toContain("_thinking:_");
			expect(cleaned).not.toContain("Verdict");
			expect(cleaned).not.toContain("Gate Status");
			expect(cleaned).not.toContain("Overall_Correctness");
			expect(cleaned).toContain(
				"Changed `packages/coding-agent/src/task/structured-subagent.ts:453` to decorrelate verifier models.",
			);
			expect(cleaned).toContain("Observed test output: 4 passed in 12ms.");
			expect(cleaned).not.toMatch(/\n{3,}/);
			expect(sanitizeVerifierText("**Verdict:** PASS\nev")).toBe("ev");
			expect(sanitizeVerifierText("status - ok to merge? no\nkeep")).toBe("status - ok to merge? no\nkeep");
		});
	});

	describe("structured-subagent integration", () => {
		it("decorrelates verifier model overrides in resolveEffectiveSubagentPolicy and sanitizes context in runStructuredSubagent", async () => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [VERIFIER_AGENT, WORKER_AGENT],
				projectAgentsDir: null,
			});
			const session = createSession({ activeModel: "google-antigravity/gemini-4-argon" });

			const policy0 = await resolveEffectiveSubagentPolicy({
				session,
				invocationKind: "task",
				agent: "verifier",
				assignment: "Verify the patch.",
				index: 0,
			});
			const policy1 = await resolveEffectiveSubagentPolicy({
				session,
				invocationKind: "task",
				agent: "verifier",
				assignment: "Verify the patch.",
				index: 1,
			});
			expect(policy0.modelOverride?.[0]).toBe("anthropic/claude-opus-4-6:high");
			expect(policy1.modelOverride?.[0]).toBe("openai-codex/gpt-5.4-high:xhigh");
			expect(policy0.modelOverride?.at(-1)).toBe("google-antigravity/gemini-4-argon:high");

			const dispatched: executorModule.ExecutorOptions[] = [];
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				dispatched.push(options);
				return {
					index: options.index ?? 0,
					id: options.id,
					agent: options.agent.name,
					agentSource: options.agent.source,
					task: options.task,
					exitCode: 0,
					output: '{"verified":true}',
					stderr: "",
					truncated: false,
					durationMs: 5,
					tokens: 10,
					requests: 1,
				} satisfies SingleResult;
			});

			const req: StructuredSubagentRequest = {
				session,
				invocationKind: "task",
				agent: "verifier",
				context: "<thinking>My secret reasoning</thinking>\nVerdict: PASS\nArtifact at /tmp/out.json",
				assignment: "_thinking:_ Assume it works\nCheck /tmp/out.json line 10",
			};
			const settled = await runStructuredSubagent(req);
			expect(dispatched).toHaveLength(1);
			expect(dispatched[0]?.context).toBe("Artifact at /tmp/out.json");
			expect(dispatched[0]?.assignment).toBe("Check /tmp/out.json line 10");
			expect(dispatched[0]?.task).not.toContain("_thinking:_");
			await fs.rm(settled.artifactsDir, { recursive: true, force: true });
		});

		it("increments nextVerifierPanelIndex when request.index is omitted", () => {
			expect(nextVerifierPanelIndex()).toBe(0);
			expect(nextVerifierPanelIndex()).toBe(1);
			resetVerifierPanelIndexForTest();
			expect(nextVerifierPanelIndex()).toBe(0);
		});
	});
});
