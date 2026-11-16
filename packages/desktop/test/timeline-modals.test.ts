import { describe, expect, test } from "bun:test";
import {
	AUTOMATION_TOGGLE_METHOD,
	PLUGIN_MANAGE_METHOD,
	SKILL_ADD_MARKETPLACE_METHOD,
	SKILL_TOGGLE_METHOD,
	addMarketplaceWithRollback,
	areTimelineRowPropsEqual,
	computeTurnDiffSummaryCached,
	computeUnifiedDiffLines,
	createTurnDiffCache,
	derivePlanResolvedChoice,
	derivePsiCardMetrics,
	dispatchPlanApprove,
	dispatchPlanBuildInParallel,
	planDecisionContent,
	dispatchPlanRefine,
	dispatchPsiCommit,
	dispatchPsiNodeUpdate,
	formatNodeCriticality,
	isPlanCtaEligible,
	shouldShowPlanCtaButtons,
	syncPlanLocalChoice,
	toggleAutomationWithRollback,
	togglePluginWithRollback,
	toggleSkillWithRollback,
} from "../src/lib/timeline-modals-logic";
import type {
	OmpAutomationInfo,
	OmpPluginInfo,
	OmpSkillInfo,
	OmpTimelineItem,
	PlanTimelineItem,
	PsiScenarioTimelineItem,
} from "../src/types";

describe("D-06 & D-22: PlanReviewCard CTA eligibility and resolvedChoice synchronization", () => {
	const baseTodoPlan: PlanTimelineItem = {
		kind: "plan",
		id: "plan-todo-1",
		entries: [
			{ content: "Inspect timeline", status: "completed" },
			{ content: "Patch defects", status: "in_progress" },
		],
		timestamp: 1000,
	};

	test("D-06: todo-derived plan items without elicitationRequestId render as read-only checklist with no CTAs", () => {
		expect(isPlanCtaEligible(baseTodoPlan)).toBe(false);
		expect(shouldShowPlanCtaButtons(baseTodoPlan)).toBe(false);
		expect(
			isPlanCtaEligible({
				...baseTodoPlan,
				elicitationRequestId: "",
			}),
		).toBe(false);

		const elicitCalls: Array<{ requestId: string | number; action: string; content?: Record<string, unknown> }> = [];
		const modeCalls: string[] = [];

		expect(
			dispatchPlanApprove({
				item: baseTodoPlan,
				onRespondElicitation: (requestId, action, content) => {
					elicitCalls.push({ requestId, action, content });
				},
			}),
		).toBeUndefined();

		expect(
			dispatchPlanBuildInParallel({
				item: baseTodoPlan,
				onSelectSessionMode: mode => modeCalls.push(mode),
				onRespondElicitation: (requestId, action, content) => {
					elicitCalls.push({ requestId, action, content });
				},
			}),
		).toBeUndefined();

		expect(
			dispatchPlanRefine({
				item: baseTodoPlan,
				refineNote: "Split step 2",
				onRespondElicitation: (requestId, action, content) => {
					elicitCalls.push({ requestId, action, content });
				},
			}),
		).toBeUndefined();

		expect(elicitCalls).toHaveLength(0);
		expect(modeCalls).toHaveLength(0);
	});

	test("D-06 & D-22: plan item with elicitationRequestId shows CTAs until resolvedChoice arrives from props", () => {
		const elicitPlan: PlanTimelineItem = {
			...baseTodoPlan,
			elicitationRequestId: "elic-plan-99",
		};
		expect(isPlanCtaEligible(elicitPlan)).toBe(true);
		expect(shouldShowPlanCtaButtons(elicitPlan, undefined)).toBe(true);

		// Main process resolves the elicitation and updates item.resolvedChoice
		const syncedLocal = syncPlanLocalChoice(undefined, "Approved by main", undefined);
		expect(syncedLocal).toBe("Approved by main");

		const resolvedPlan: PlanTimelineItem = {
			...elicitPlan,
			resolvedChoice: "Approved by main",
		};
		expect(derivePlanResolvedChoice(resolvedPlan, undefined)).toBe("Approved by main");
		expect(shouldShowPlanCtaButtons(resolvedPlan, undefined)).toBe(false);

		// Attempting to click after prop resolution must be a no-op
		let responded = false;
		const choice = dispatchPlanApprove({
			item: resolvedPlan,
			localChoice: syncedLocal,
			onRespondElicitation: () => {
				responded = true;
			},
		});
		expect(choice).toBeUndefined();
		expect(responded).toBe(false);
	});
});

describe("D-19: Card actions fire at most one RPC per user action", () => {
	// T16: Build in Parallel is an approval answer. The agent leaves Plan and arms Multitask itself, so the
	// client must not send the Multitask overlay through the base-mode call (it is not a base mode).
	test("PlanReviewCard Build in Parallel answers the approval once and never sends an overlay as a base mode", () => {
		const item: PlanTimelineItem = {
			kind: "plan",
			id: "plan-1",
			entries: [{ content: "Step 1", status: "pending" }],
			elicitationRequestId: "req-101",
			timestamp: 1000,
		};
		const modeCalls: unknown[] = [];
		const elicitCalls: Array<{ requestId: string | number; action: string; content?: Record<string, unknown> }> = [];
		let bridgeElicitCalls = 0;

		const choice = dispatchPlanBuildInParallel({
			item,
			sessionId: "sess-1",
			onSelectSessionMode: mode => {
				modeCalls.push(mode);
			},
			setExtendedModeBridge: params => {
				modeCalls.push(params);
			},
			onRespondElicitation: (requestId, action, content) => {
				elicitCalls.push({ requestId, action, content });
			},
			respondElicitationBridge: () => {
				bridgeElicitCalls++;
			},
		});

		expect(choice).toBe("Approve and build in parallel (Multitask)");
		expect(modeCalls).toEqual([]);
		expect(elicitCalls).toEqual([
			{ requestId: "req-101", action: "accept", content: planDecisionContent("approve_parallel") },
		]);
		expect(bridgeElicitCalls).toBe(0);
	});

	test("plan decisions carry the answer the agent acts on: only an approval approves", () => {
		expect(planDecisionContent("approve")).toEqual({ value: "Approve and execute", decision: "approve" });
		expect(planDecisionContent("approve_parallel")).toEqual({
			value: "Approve and build in parallel (Multitask)",
			decision: "approve_parallel",
			multitask: true,
		});
		// The agent approves on either the approve value or the approve decision: a refinement carries neither.
		const refine = planDecisionContent("refine", "  Split step 2 ");
		expect(refine).toEqual({ value: "Refine plan", decision: "refine", feedback: "Split step 2" });
	});

	test("PsiScenarioCard node update and commit fire one RPC per action and roll back on unsupported", async () => {
		let callbackUpdateCalls = 0;
		let bridgeUpdateCalls = 0;

		const updateRes = await dispatchPsiNodeUpdate({
			scenarioId: "scen-1",
			sessionId: "sess-1",
			update: {
				nodeId: "n1",
				updateKind: "atms_toggle",
				observedState: 0,
			},
			onUpdatePsiScenario: () => {
				callbackUpdateCalls++;
			},
			acpExt: async () => {
				bridgeUpdateCalls++;
				return {} as never;
			},
		});
		expect(updateRes.ok).toBe(true);
		expect(callbackUpdateCalls).toBe(1);
		expect(bridgeUpdateCalls).toBe(0);

		let callbackCommitCalls = 0;
		let bridgeCommitCalls = 0;
		const commitViaCallback = await dispatchPsiCommit({
			scenarioId: "scen-1",
			sessionId: "sess-1",
			onCommitPsiScenario: () => {
				callbackCommitCalls++;
			},
			acpExt: async () => {
				bridgeCommitCalls++;
				return {} as never;
			},
		});
		expect(commitViaCallback.ok).toBe(true);
		expect(commitViaCallback.committed).toBe(true);
		expect(callbackCommitCalls).toBe(1);
		expect(bridgeCommitCalls).toBe(0);

		// Fallback to bridge when callback omitted, and rollback when unsupported
		const commitUnsupported = await dispatchPsiCommit({
			scenarioId: "scen-1",
			sessionId: "sess-1",
			acpExt: async () => {
				bridgeCommitCalls++;
				return { unsupported: true, error: "Unknown ACP ext method" } as never;
			},
		});
		expect(bridgeCommitCalls).toBe(1);
		expect(commitUnsupported.ok).toBe(false);
		expect(commitUnsupported.committed).toBe(false);
		expect(commitUnsupported.errorMessage).toContain("not supported");
	});
});

describe("D-10: PsiScenarioCard never fabricates numbers or verified flags", () => {
	test("derivePsiCardMetrics reports unknown/unverified when backend omits fields", () => {
		const partialScenario: Partial<PsiScenarioTimelineItem> = {
			kind: "psi_scenario",
			id: "psi-1",
			scenarioId: "scen-1",
			queryText: "Test query",
			queryMode: "predictive",
			outcomeCredal: {
				low: 0.4,
				point: 0.5,
				high: 0.6,
			},
			deBruijnVerifiedF0: false,
			criticalPath: {
				criticalNodeIds: ["n1"],
				criticalityIndexByNode: {},
				makespanD50: 10,
				makespanP90: 15,
				makespanCVaR95: 20,
				bufferConsumptionIndex: 0.2,
				feverZone: "green",
			},
		};

		const metrics = derivePsiCardMetrics(partialScenario);
		expect(metrics.bssLabel).toBe("BSS unknown");
		expect(metrics.bssLabel).not.toContain("0.422");
		expect(metrics.bssLabel).not.toContain("0.215");
		expect(metrics.credalStatusLabel).toBe("unknown");
		expect(metrics.priorGroundingLabel).toBe("unknown");
		expect(metrics.isDeBruijnVerified).toBe(false);
		expect(metrics.isZ3Verified).toBe(false);
		expect(metrics.verificationBadgeLabel).toBe("unverified");
		expect(metrics.hpcBackendLabel).toBeNull();
		expect(metrics.rolloutCountLabel).toBe("rollouts unknown");
		expect(formatNodeCriticality(partialScenario.criticalPath?.criticalityIndexByNode, "n1")).toBe("unknown");
	});

	test("derivePsiCardMetrics displays verified flags and backend metrics only when explicitly present", () => {
		const verifiedScenario: Partial<PsiScenarioTimelineItem> & { z3Consistent?: boolean } = {
			deBruijnVerifiedF0: true,
			z3Consistent: true,
			brierSkillScore: 0.312,
			priorGroundingStatus: "fully_grounded",
			outcomeCredal: {
				low: 0.7,
				point: 0.8,
				high: 0.9,
				epistemicStatus: "calibrated_empirical",
			},
			criticalPath: {
				criticalNodeIds: ["n1"],
				criticalityIndexByNode: { n1: 0.85 },
				makespanD50: 10,
				makespanP90: 15,
				makespanCVaR95: 20,
				bufferConsumptionIndex: 0.2,
				feverZone: "green",
				hpcBackend: "numpy_vectorized",
				rolloutCount: 4096,
			},
		};

		const metrics = derivePsiCardMetrics(verifiedScenario);
		expect(metrics.verificationBadgeLabel).toBe("f=0 · Z3 verified");
		expect(metrics.hpcBackendLabel).toBe("numpy_vectorized");
		expect(metrics.bssLabel).toBe("BSS +0.312");
		expect(metrics.credalStatusLabel).toBe("calibrated_empirical");
		expect(metrics.rolloutCountLabel).toBe("4096 QMC Rollouts");
		expect(formatNodeCriticality(verifiedScenario.criticalPath?.criticalityIndexByNode, "n1")).toBe("85%");
	});

	test("dispatchPsiNodeUpdate does not fabricate +/-0.04/0.08 credal shifts on backend failure", async () => {
		const res = await dispatchPsiNodeUpdate({
			scenarioId: "scen-1",
			update: {
				nodeId: "n1",
				updateKind: "atms_toggle",
				observedState: 1,
			},
			acpExt: async () => ({ unsupported: true }) as never,
		});
		expect(res.ok).toBe(false);
		expect(res.updated).toBeUndefined();
		expect(res.errorMessage).toContain("not supported");
	});
});

describe("D-17: turnDiffSummary per-turn caching and timeline row memo comparator", () => {
	test("computeTurnDiffSummaryCached scopes to current turn and avoids recomputing LCS across streaming updates", () => {
		const cache = createTurnDiffCache();
		let diffCalls = 0;
		const countedDiff = (oldText: string, newText: string) => {
			diffCalls++;
			return computeUnifiedDiffLines(oldText, newText);
		};

		const oldTurnTool: OmpTimelineItem = {
			kind: "tool_call",
			id: "tool-old",
			toolCallId: "tc-old",
			title: "Edit old.ts",
			name: "edit",
			toolKind: "edit",
			status: "completed",
			outputText: "",
			diffs: [{ path: "src/old.ts", oldText: "a\nb", newText: "a\nb\nc\nd" }],
			startedAt: 100,
			completedAt: 200,
		};

		const userPrompt: OmpTimelineItem = {
			kind: "user",
			id: "user-2",
			text: "Now update current.ts",
			timestamp: 300,
		};

		const currentTurnTool1: OmpTimelineItem = {
			kind: "tool_call",
			id: "tool-cur-1",
			toolCallId: "tc-cur-1",
			title: "Edit current.ts",
			name: "edit",
			toolKind: "edit",
			status: "completed",
			outputText: "",
			diffs: [{ path: "src/current.ts", oldText: "line1\nline2", newText: "line1\nline2_mod\nline3" }],
			startedAt: 310,
			completedAt: 350,
		};

		const baseTimeline: OmpTimelineItem[] = [
			{ kind: "user", id: "user-1", text: "First turn", timestamp: 50 },
			oldTurnTool,
			userPrompt,
			currentTurnTool1,
		];

		const firstSummary = computeTurnDiffSummaryCached(baseTimeline, cache, countedDiff);
		expect(firstSummary.filesCount).toBe(1);
		expect(firstSummary.files).toEqual(["src/current.ts"]);
		expect(firstSummary.totalAdded).toBe(2);
		expect(firstSummary.totalDeleted).toBe(1);
		expect(diffCalls).toBe(1);

		// Simulate 25 streaming assistant token updates in the current turn: zero additional diff computations
		for (let step = 1; step <= 25; step++) {
			const streamingTimeline: OmpTimelineItem[] = [
				...baseTimeline,
				{
					kind: "assistant",
					id: "asst-2",
					text: "token ".repeat(step),
					thoughtText: "",
					isStreaming: true,
					timestamp: 360 + step,
				},
			];
			const summary = computeTurnDiffSummaryCached(streamingTimeline, cache, countedDiff);
			expect(summary).toBe(firstSummary);
		}
		expect(diffCalls).toBe(1);

		// Add a second tool_call in the current turn: only the new tool_call diff is computed
		const currentTurnTool2: OmpTimelineItem = {
			kind: "tool_call",
			id: "tool-cur-2",
			toolCallId: "tc-cur-2",
			title: "Edit second.ts",
			name: "edit",
			toolKind: "edit",
			status: "completed",
			outputText: "",
			diffs: [{ path: "src/second.ts", oldText: "x", newText: "y" }],
			startedAt: 400,
			completedAt: 420,
		};
		const secondSummary = computeTurnDiffSummaryCached([...baseTimeline, currentTurnTool2], cache, countedDiff);
		expect(diffCalls).toBe(2);
		expect(secondSummary.filesCount).toBe(2);
		expect(secondSummary.totalAdded).toBe(3);
		expect(secondSummary.totalDeleted).toBe(2);
	});

	test("areTimelineRowPropsEqual skips re-render when item and stable callbacks match", () => {
		const item: OmpTimelineItem = {
			kind: "assistant",
			id: "a-1",
			text: "Hello",
			thoughtText: "",
			timestamp: 100,
		};
		const onOpenInPage = () => {};
		const onOpenChangesTab = () => {};

		expect(
			areTimelineRowPropsEqual({ item, onOpenInPage, onOpenChangesTab }, { item, onOpenInPage, onOpenChangesTab }),
		).toBe(true);

		const updatedItem: OmpTimelineItem = { ...item, text: "Hello world" };
		expect(
			areTimelineRowPropsEqual(
				{ item, onOpenInPage, onOpenChangesTab },
				{ item: updatedItem, onOpenInPage, onOpenChangesTab },
			),
		).toBe(false);
	});
});

describe("D-11 / BC-07: ModalsAndPages toggle and marketplace RPC routing & rollback", () => {
	const samplePlugins: OmpPluginInfo[] = [
		{
			id: "plg-sec",
			name: "Security Scanner",
			description: "Diff scanner",
			version: "1.0.0",
			enabled: false,
			source: "builtin",
		},
	];

	const sampleSkills: OmpSkillInfo[] = [
		{
			name: "browser",
			description: "Browser automation",
			filePath: "/tmp/skills/browser/SKILL.md",
			enabled: true,
			source: "user",
		},
	];

	const sampleAutomations: OmpAutomationInfo[] = [
		{
			id: "auto-1",
			name: "Morning Brief",
			schedule: "0 9 * * 1-5",
			cwd: "/tmp",
			model: "claude",
			effort: "high",
			prompt: "Run morning brief",
			enabled: true,
		},
	];

	test("plugins toggle calls _omp/plugins/manage {id, enabled} and reverts on error", async () => {
		const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
		const okOutcome = await togglePluginWithRollback(samplePlugins, "plg-sec", async (method, params) => {
			calls.push({ method, params });
			return { success: true } as never;
		});

		expect(calls).toEqual([
			{
				method: PLUGIN_MANAGE_METHOD,
				params: { id: "plg-sec", enabled: true },
			},
		]);
		expect(okOutcome.ok).toBe(true);
		expect(okOutcome.final[0]?.enabled).toBe(true);

		const failOutcome = await togglePluginWithRollback(
			samplePlugins,
			"plg-sec",
			async () => ({ unsupported: true, error: "Method unavailable" }) as never,
		);
		expect(failOutcome.ok).toBe(false);
		expect(failOutcome.final[0]?.enabled).toBe(false);
		expect(failOutcome.errorMessage).toContain("not supported");
	});

	test("automations toggle calls _omp/automations/toggle and reverts on failure", async () => {
		const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
		const okOutcome = await toggleAutomationWithRollback(sampleAutomations, "auto-1", async (method, params) => {
			calls.push({ method, params });
			return { ok: true } as never;
		});
		expect(calls).toEqual([
			{
				method: AUTOMATION_TOGGLE_METHOD,
				params: { id: "auto-1", enabled: false },
			},
		]);
		expect(okOutcome.ok).toBe(true);
		expect(okOutcome.final[0]?.enabled).toBe(false);

		const unsupportedOutcome = await toggleAutomationWithRollback(
			sampleAutomations,
			"auto-1",
			async () => ({ unsupported: true }) as never,
		);
		expect(unsupportedOutcome.ok).toBe(false);
		expect(unsupportedOutcome.final[0]?.enabled).toBe(true);
		expect(unsupportedOutcome.errorMessage).toContain("not supported");
	});

	test("skills toggle and addMarketplace revert optimistic UI state and surface clear error on {unsupported:true}", async () => {
		const calls: string[] = [];
		const skillOutcome = await toggleSkillWithRollback(sampleSkills, "browser", async method => {
			calls.push(method);
			return { unsupported: true } as never;
		});
		expect(calls).toEqual([SKILL_TOGGLE_METHOD]);
		expect(skillOutcome.optimistic[0]?.enabled).toBe(false);
		expect(skillOutcome.final[0]?.enabled).toBe(true);
		expect(skillOutcome.ok).toBe(false);
		expect(skillOutcome.errorMessage).toContain('Toggling skill "browser" is not supported');

		const initialMarketplaces = [
			{
				source: "local-skills",
				ref: "local",
				sparsePath: "*",
				status: "Active",
			},
		];
		const newEntry = {
			source: "https://example.com/skills.git",
			ref: "main",
			sparsePath: "skills/",
			status: "Synced",
		};

		const mpOutcome = await addMarketplaceWithRollback(initialMarketplaces, newEntry, async method => {
			calls.push(method);
			return { unsupported: true } as never;
		});
		expect(calls).toEqual([SKILL_TOGGLE_METHOD, SKILL_ADD_MARKETPLACE_METHOD]);
		expect(mpOutcome.optimistic).toHaveLength(2);
		expect(mpOutcome.final).toHaveLength(1);
		expect(mpOutcome.ok).toBe(false);
		expect(mpOutcome.errorMessage).toContain("Adding marketplace");
		expect(mpOutcome.errorMessage).toContain("not supported");
	});
});
