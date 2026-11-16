import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import {
	acquireFocusContextLock,
	checkOutwardSendCompletion,
	getFocusContextLockState,
	hashOutwardDraft,
	releaseFocusContextLock,
	type OutwardSendReadback,
} from "../src/coordinator-mode/focus-lock";
import {
	OmpCoordinatorEngine,
	getCoordinatorProductMetrics,
	loadLiveCoordinatorSnapshot,
	repairOutwardDraft,
	verifyOutwardText6Gate,
	computeTwoStageFastAck,
	runCoordinatorSlashCommand,
} from "../src/coordinator-mode/coordinator-engine";
import { handleCoordinatorSendCompletion, handleOmpGuiExtMethod } from "../src/modes/acp/acp-gui-extensions";
import { BUILTIN_MODE_SLASH_COMMANDS } from "../src/slash-commands/builtin-modes";
import {
	computeRealtimeDraftOutcomeProbabilities,
	recordDraftOutcomeObservation,
	simulateReplyVariantsOutcomeForecast,
} from "../src/coordinator-mode/forecast";
import {
	getTelemetryDb,
	recordCoordinatorMetricEvent,
	resolveTelemetryDbPath,
} from "../src/coordinator-mode/telemetry";

const draft = "Approved, provided the recovery test passes.";
const readback: OutwardSendReadback = {
	itemId: "active",
	target: "slack:channel:thread",
	messageText: draft,
	messageId: "message-1",
	authorId: "yuri",
	accountId: "yuri",
	sentAtMs: 2000,
	observedAtMs: 3000,
	composerText: "",
};
function stage() {
	return acquireFocusContextLock({
		itemId: "active",
		target: readback.target,
		senderId: "yuri",
		stagedDraftHash: hashOutwardDraft(draft),
		nowMs: 1000,
	});
}
function clear() {
	releaseFocusContextLock({ itemId: getFocusContextLockState().activeItemId ?? "", reason: "user_switched" });
}

describe("coordinator focus/readback truth boundary", () => {
	beforeEach(clear);
	afterEach(clear);

	it("refuses implicit acquisition of another item and retains staged binding", () => {
		stage();
		const refused = acquireFocusContextLock({ itemId: "other", target: "elsewhere" });
		expect(refused.activeItemId).toBe("active");
		expect(refused.target).toBe(readback.target);
		expect(refused.stagedDraftHash).toBe(hashOutwardDraft(draft));
		expect(refused.blockedSwitchAttempts).toBe(1);
	});

	it("treats missing observations and legacy booleans as unknown, not sent", async () => {
		stage();
		const absent = checkOutwardSendCompletion({ itemId: "active", nowMs: 3000 });
		expect(absent.composerCleared).toBeNull();
		expect(absent.canAdvanceToNextItem).toBe(false);
		const legacy = await handleCoordinatorSendCompletion(
			{
				itemId: "active",
				composerText: "",
				latestThreadMessageAuthorIsYuri: true,
				userConfirmedSent: true,
			},
			{} as Parameters<typeof handleCoordinatorSendCompletion>[1],
		);
		expect(legacy.sentVerified).toBe(false);
		expect(getFocusContextLockState().locked).toBe(true);
	});

	const invalid: Array<[string, Partial<OutwardSendReadback>]> = [
		["wrong item", { itemId: "other" }],
		["wrong target", { target: "slack:other:thread" }],
		["wrong text", { messageText: "Approved." }],
		["wrong author", { authorId: "other" }],
		["self-asserted account", { authorId: "other", accountId: "other" }],
		["empty message id", { messageId: "" }],
		["older than staged draft", { sentAtMs: 999 }],
		["invalid timestamp", { sentAtMs: Number.NaN }],
		["future observation", { observedAtMs: 3001 }],
		["message after observation", { sentAtMs: 3001 }],
		["composer not empty", { composerText: draft }],
	];
	for (const [name, change] of invalid) {
		it(`retains focus for ${name}`, () => {
			stage();
			expect(
				checkOutwardSendCompletion({
					itemId: "active",
					nowMs: 3000,
					readback: { ...readback, ...change },
				}).canAdvanceToNextItem,
			).toBe(false);
			expect(getFocusContextLockState().locked).toBe(true);
		});
	}
	for (const field of ["composerText", "sentAtMs", "observedAtMs"] as const) {
		it(`rejects a missing ${field} at the transport boundary`, async () => {
			stage();
			const incomplete = { ...readback } as Partial<OutwardSendReadback>;
			delete incomplete[field];
			const result = await handleCoordinatorSendCompletion(
				{ itemId: "active", readback: incomplete },
				{} as Parameters<typeof handleCoordinatorSendCompletion>[1],
			);
			expect(result.sentVerified).toBe(false);
		});
	}
	it("rejects stale observations and wrong caller item", () => {
		stage();
		expect(checkOutwardSendCompletion({ itemId: "active", nowMs: 100000, readback }).sentVerified).toBe(false);
		expect(checkOutwardSendCompletion({ itemId: "other", nowMs: 3000, readback }).sentVerified).toBe(false);
		expect(getFocusContextLockState().locked).toBe(true);
	});
	it("accepts a matching readback after a manual send without a confirmation boolean", () => {
		stage();
		const result = checkOutwardSendCompletion({ itemId: "active", nowMs: 3000, readback });
		expect(result.sentVerified).toBe(true);
		expect(result.canAdvanceToNextItem).toBe(true);
		expect(getFocusContextLockState().locked).toBe(false);
		expect(acquireFocusContextLock({ itemId: "next" }).activeItemId).toBe("next");
	});
	it("requires a new readback after editing the draft", () => {
		stage();
		acquireFocusContextLock({ itemId: "active", stagedDraftHash: hashOutwardDraft("Changed."), nowMs: 2500 });
		expect(checkOutwardSendCompletion({ itemId: "active", nowMs: 3000, readback }).sentVerified).toBe(false);
	});
	it("preserves explicit human switching and parking without claiming sent", () => {
		stage();
		releaseFocusContextLock({ itemId: "active", reason: "user_skipped" });
		expect(acquireFocusContextLock({ itemId: "next" }).activeItemId).toBe("next");
		releaseFocusContextLock({ itemId: "next", reason: "user_switched" });
		expect(acquireFocusContextLock({ itemId: "chosen" }).activeItemId).toBe("chosen");
	});
	it("does not expose sent_verified as a boolean release bypass", () => {
		stage();
		releaseFocusContextLock({ itemId: "active", reason: "sent_verified" } as unknown as Parameters<
			typeof releaseFocusContextLock
		>[0]);
		expect(getFocusContextLockState().locked).toBe(true);
	});
	it("allows background snapshot preparation but records no refused decision", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coordinator-truth-"));
		try {
			await fs.mkdir(path.join(root, "state", "dot-coordinator"), { recursive: true });
			// The sending account comes from the user's profile; the readback must match it.
			await fs.writeFile(
				path.join(root, "coordinator-profile.json"),
				JSON.stringify({ relayByDomain: { default: "sender@example.com" } }),
			);
			await fs.writeFile(
				path.join(root, "state", "dot-coordinator", "state.json"),
				JSON.stringify({
					open_items: [
						{
							id: "fixture-next",
							title: "Review proposal",
							recipient: "general",
							channel: "slack",
							target: "test://next",
							draft_text: "Please review the proposal.",
						},
					],
				}),
			);
			stage();
			const snapshot = loadLiveCoordinatorSnapshot({ agentDir: root });
			expect(snapshot.topDecisionCard).not.toBeNull();
			expect(getFocusContextLockState().activeItemId).toBe("active");
			const before = getCoordinatorProductMetrics(root).decisionsRecorded;
			const result = new OmpCoordinatorEngine().applyDecision({
				agentDir: root,
				customDraftText: "Please review the proposal.",
			});
			expect(result.success).toBe(false);
			expect(result.stagedText).toBe("");
			expect(getCoordinatorProductMetrics(root).decisionsRecorded).toBe(before);
			expect(getFocusContextLockState().activeItemId).toBe("active");
			releaseFocusContextLock({ itemId: "active", reason: "user_switched" });
			const accepted = new OmpCoordinatorEngine().applyDecision({
				agentDir: root,
				customDraftText: "Please review the proposal.",
				nowMs: 1000,
			});
			expect(accepted.success).toBe(true);
			expect(accepted.verification.semanticStatus).toBe("not_checked");
			expect(
				checkOutwardSendCompletion({
					itemId: accepted.itemId,
					nowMs: 3000,
					readback: {
						...readback,
						itemId: accepted.itemId,
						target: accepted.target,
						messageText: accepted.stagedText,
						authorId: accepted.deliveryTarget.relayEmail,
						accountId: accepted.deliveryTarget.relayEmail,
					},
				}).sentVerified,
			).toBe(true);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("coordinator style is not semantic evidence", () => {
	for (const text of ["", "   ", "TODO", "TBD", "PLACEHOLDER"]) {
		it(`does not verify ${JSON.stringify(text)}`, () => {
			const result = verifyOutwardText6Gate({ text, sourceAgeMinutes: 0, answersAskedQuestion: true });
			expect(result.passed).toBe(false);
			expect(result.stylePassed).toBe(false);
			expect(result.semanticStatus).toBe("not_checked");
		});
	}
	it("reports a good style control without fabricating facts", () => {
		const result = verifyOutwardText6Gate("Please review the proposal.");
		expect(result.stylePassed).toBe(true);
		expect(result.passed).toBe(false);
		expect(result.semanticStatus).toBe("not_checked");
		expect(result.gates.G3_LIVE_PROVENANCE_60M.passed).toBe(false);
	});
	it("does not synthesize an empty answer or delete conditions to pass a ceiling", () => {
		expect(repairOutwardDraft("").repairedText).toBe("");
		const text = `${"Review the proposal. ".repeat(20)}Only if the recovery test passes.`;
		const result = repairOutwardDraft({ text, maxChars: 80 });
		expect(result.repairedText).toBe(text);
		expect(result.verificationAfter.gates.G2_RECIPIENT_LENGTH_CEILING.passed).toBe(false);
	});
	it("preserves stale evidence, unanswered questions and uncertainty markers after repair", () => {
		const text = "Without a test, this stays unknown. NOT_CHECKED. The date was my guess, not an agreement.";
		const result = repairOutwardDraft({
			text,
			sourceAgeMinutes: 90,
			factsCheckedAgeMinutes: 90,
			quarantineReasons: ["E-23"],
			answersAskedQuestion: false,
			unverifiedDatesOrNumbers: true,
			ledgerOnlyAttribution: true,
			inventedForecastDates: true,
			bypassedLead: true,
		});
		expect(result.repairedText).toBe(text);
		for (const gate of ["G1_ANSWER_FIRST", "G3_LIVE_PROVENANCE_60M", "G6_LEAD_HIERARCHY_INVARIANT"] as const) {
			expect(result.verificationAfter.gates[gate].passed).toBe(false);
		}
	});
	for (const text of [
		"Plan approved.\n- Status: do NOT deploy until OPS-123 closes",
		"Готово. Если будут вопросы по миграции, не трогай прод до пятницы.",
		"  Do not restart; only after approval.\n",
		"# abcdef123 — Draft: test\n- Facts: Do NOT delete backups\n---\nWait.",
		"Not just pause, but do not deploy. Буду рад помочь, но прод не трогай.",
	]) {
		it(`preserves all prohibition bytes: ${JSON.stringify(text)}`, () => {
			const result = repairOutwardDraft(text);
			expect(result.repairedText).toBe(text);
			expect(result.text).toBe(text);
			expect(result.verificationAfter).toEqual(result.verificationBefore);
		});
	}
});

describe("observations rather than synthetic telemetry", () => {
	it("starts unknown and keeps distinct measurements and destinations isolated", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-metrics-truth-"));
		try {
			const empty = getCoordinatorProductMetrics(root);
			expect(empty.totalEvents).toBe(0);
			expect(empty.ttfdMsP50).toBeNull();
			expect(empty.proactiveCacheHitRate).toBeNull();
			expect(empty.antiSlopPassRateAfterRepair).toBeNull();
			expect(empty.uiFrameP99Ms).toBeNull();
			recordCoordinatorMetricEvent({ kind: "hud_render", latencyMs: 1, agentDir: root });
			recordCoordinatorMetricEvent({ kind: "antislop_repair", agentDir: root });
			expect(getCoordinatorProductMetrics(root).ttfdMsP50).toBeNull();
			expect(getCoordinatorProductMetrics(root).antiSlopPassRateAfterRepair).toBeNull();
			recordCoordinatorMetricEvent({ kind: "decision_recorded", optionId: "A", latencyMs: 42, agentDir: root });
			recordCoordinatorMetricEvent({ kind: "ui_frame", latencyMs: 8, agentDir: root });
			recordCoordinatorMetricEvent({ kind: "cache_hit", agentDir: root });
			recordCoordinatorMetricEvent({ kind: "cache_miss", agentDir: root });
			recordCoordinatorMetricEvent({
				kind: "antislop_repair",
				passedBefore: false,
				passedAfter: true,
				agentDir: root,
			});
			const actual = getCoordinatorProductMetrics(root);
			expect(actual.ttfdMsP50).toBe(42);
			expect(actual.uiFrameP99Ms).toBe(8);
			expect(actual.proactiveCacheHitRate).toBe(1 / 2);
			expect(actual.antiSlopPassRateBeforeRepair).toBe(0);
			expect(actual.antiSlopPassRateAfterRepair).toBe(1);
			expect(actual.ttfdSpeedupVsLegacy10Min).toBeNull();
			expect(actual.focusEfficiencyScore).toBeNull();
			expect(getCoordinatorProductMetrics(path.join(root, "other")).totalEvents).toBe(0);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("never uses lint, predictions, simulations or legacy inferred labels as observed outcomes", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-outcomes-truth-"));
		try {
			const prediction = computeRealtimeDraftOutcomeProbabilities({
				text: "Please review the proposal.",
				recipient: "general",
				logToSqlite: true,
				agentDir: root,
			});
			expect(prediction.predictionId).not.toBeNull();
			expect(prediction.brierScore).toBeNull();
			expect(prediction.confidenceInterval95).toBeNull();
			const db = getTelemetryDb(resolveTelemetryDbPath(root))!;
			db.query("UPDATE coordinator_draft_outcomes SET observed_outcome = 1").run();
			simulateReplyVariantsOutcomeForecast({ customText: "Please review the proposal.", agentDir: root });
			const unknown = computeRealtimeDraftOutcomeProbabilities({ text: draft, agentDir: root });
			expect(unknown.loggedOutcomesCount).toBe(0);
			expect(unknown.brierScore).toBeNull();
			expect(unknown.confidenceInterval95).toBeNull();
			expect(
				recordDraftOutcomeObservation({
					predictionId: prediction.predictionId!,
					outcome: "accepted",
					sourceReference: "",
					observedAtMs: Date.now(),
					agentDir: root,
				}),
			).toBe(false);
			expect(
				recordDraftOutcomeObservation({
					predictionId: prediction.predictionId!,
					outcome: "accepted",
					sourceReference: "test://human-reply/1",
					observedAtMs: Date.now(),
					agentDir: root,
				}),
			).toBe(true);
			const observed = computeRealtimeDraftOutcomeProbabilities({ text: draft, agentDir: root });
			expect(observed.loggedOutcomesCount).toBe(1);
			expect(observed.brierScore).toBeCloseTo((prediction.pAccept - 1) ** 2);
			expect(observed.confidenceInterval95).not.toBeNull();
			expect(
				computeRealtimeDraftOutcomeProbabilities({
					text: draft,
					recipient: "matt-russell",
					agentDir: root,
				}).loggedOutcomesCount,
			).toBe(0);
			expect(
				recordDraftOutcomeObservation({
					predictionId: prediction.predictionId!,
					outcome: "not_accepted",
					sourceReference: "test://human-reply/2",
					observedAtMs: Date.now(),
					agentDir: root,
				}),
			).toBe(false);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("does not invent a suggestion or simulated factual draft from empty input", () => {
		expect(computeRealtimeDraftOutcomeProbabilities({ text: "" }).bestSuggestedText).toBe("");
		expect(() => simulateReplyVariantsOutcomeForecast({})).toThrow("requires an actual draft");
		const suggestion = computeRealtimeDraftOutcomeProbabilities({ text: "Please review." }).bestSuggestedText;
		expect(suggestion).not.toContain("verified live");
		expect(suggestion).not.toContain("owner tracked");
	});
});

describe("queue and reachable focus controls", () => {
	beforeEach(clear);
	afterEach(clear);
	const ctx = { getSession: () => undefined, getAllSessions: () => [] };
	it("keeps missing, invalid, empty and closed queues empty, without invented targets", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-empty-"));
		try {
			const stateDir = path.join(root, "state", "dot-coordinator");
			const stateFile = path.join(stateDir, "state.json");
			await fs.mkdir(stateDir, { recursive: true });
			for (const [source, expected] of [
				[undefined, "unavailable"],
				["{broken", "unavailable"],
				["{}", "unavailable"],
				[JSON.stringify({ open_items: [] }), "queue_empty"],
				[JSON.stringify({ open_items: [{ id: "closed", title: "Closed", status: "done" }] }), "queue_empty"],
			] as const) {
				if (source !== undefined) await fs.writeFile(stateFile, source);
				const snap = loadLiveCoordinatorSnapshot({ agentDir: root });
				expect(snap.status).toBe(expected);
				expect(snap.rankedItems).toEqual([]);
				expect(snap.topDecisionCard).toBeNull();
				expect(snap.queueingSpeedupFactor).toBeNull();
				expect(() => new OmpCoordinatorEngine().applyDecision({ agentDir: root })).toThrow("empty or unavailable");
				const ack = await handleOmpGuiExtMethod("_omp/coordinator/fast-ack", { agentDir: root }, ctx);
				expect(ack.success).toBe(false);
				expect(ack.fastAck).toBeNull();
			}
			expect(runCoordinatorSlashCommand("concern", root)).toBe("No draft available for concern review.");
			expect(runCoordinatorSlashCommand("verify", root)).toBe("No draft available for verification.");
			const methods = runCoordinatorSlashCommand("situations", root);
			expect(methods).toContain("live outcomes not checked");
			expect(methods).not.toMatch(/8\/8 PASS|0 Missed Deadlines/);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("answers /coord style without a draft instead of throwing, and routes /forecast to the skill", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-forecast-empty-"));
		const previousAgentDir = getAgentDir();
		try {
			await fs.mkdir(path.join(root, "state", "dot-coordinator"), { recursive: true });
			expect(runCoordinatorSlashCommand("style", root)).toBe("No draft available for style score.");
			for (const moved of ["forecast", "simulate", "прогноз", "исходы"]) {
				expect(runCoordinatorSlashCommand(moved, root)).toBe(
					"/forecast is now the decision forecast (skill://forecast); the draft style score is /coord style.",
				);
			}
			const forecastCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "forecast");
			const warnings: string[] = [];
			const statuses: string[] = [];
			const tuiRuntime = {
				ctx: {
					editor: { setText: () => {} },
					statusLine: { invalidate: () => {} },
					ui: { requestRender: () => {} },
					showStatus: (msg: string) => statuses.push(msg),
					showWarning: (msg: string) => warnings.push(msg),
				},
			} as unknown as Parameters<NonNullable<NonNullable<typeof forecastCmd>["handleTui"]>>[1];
			setAgentDir(root);
			// The TUI dispatch is fire-and-forget: a throw here killed the whole session.
			const empty = await forecastCmd!.handleTui!({ name: "forecast", args: "", text: "/forecast" }, tuiRuntime);
			expect(empty).toEqual({ prompt: "/skill:forecast" });
			expect(warnings).toEqual([]);
			expect(statuses).toEqual([]);
			const routed = await forecastCmd!.handleTui!(
				{ name: "forecast", args: "Please review the proposal.", text: "/forecast Please review the proposal." },
				tuiRuntime,
			);
			expect(routed).toEqual({ prompt: "/skill:forecast Please review the proposal." });
			expect(statuses).toEqual([]);
		} finally {
			setAgentDir(previousAgentDir);
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("prepares real items, refuses retargeting, parks via CLI and switches via ACP", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-switch-"));
		try {
			const stateDir = path.join(root, "state", "dot-coordinator");
			await fs.mkdir(stateDir, { recursive: true });
			const items = ["x", "y"].map(id => ({
				id,
				title: `Question ${id}`,
				domain: "work",
				recipient: "general",
				channel: "slack",
				target: `test://${id}`,
				draft_text: `Review ${id}; do NOT deploy.`,
			}));
			await fs.writeFile(path.join(stateDir, "state.json"), JSON.stringify({ open_items: items }));
			const engine = new OmpCoordinatorEngine();
			const x = engine.applyDecision({ agentDir: root, itemId: "x" });
			expect(x.success).toBe(true);
			expect(x.stagedText).toBe(items[0]!.draft_text);
			expect(engine.applyDecision({ agentDir: root, itemId: "y" }).success).toBe(false);
			expect(() => engine.applyDecision({ agentDir: root, itemId: "x", expectedTarget: "test://y" })).toThrow(
				"destination changed",
			);
			expect(runCoordinatorSlashCommand("park x", root)).toContain("unverified");
			expect(engine.applyDecision({ agentDir: root, itemId: "y" }).success).toBe(true);
			const refused = await handleOmpGuiExtMethod(
				"_omp/coordinator/release-focus",
				{ itemId: "x", reason: "user_switched" },
				ctx,
			);
			expect(refused.success).toBe(false);
			const sentByBoolean = await handleOmpGuiExtMethod(
				"_omp/coordinator/release-focus",
				{ itemId: "y", reason: "sent_verified" },
				ctx,
			);
			expect(sentByBoolean.success).toBe(false);
			const switched = await handleOmpGuiExtMethod(
				"_omp/coordinator/release-focus",
				{ itemId: "y", reason: "user_switched" },
				ctx,
			);
			expect(switched.success).toBe(true);
			expect(switched.sentVerified).toBe(false);
			expect(engine.applyDecision({ agentDir: root, itemId: "x" }).success).toBe(true);
			expect(loadLiveCoordinatorSnapshot({ agentDir: root, itemId: "y" }).topDecisionCard?.itemId).toBe("y");
			expect(getFocusContextLockState().activeItemId).toBe("x");
			expect(loadLiveCoordinatorSnapshot({ agentDir: root, domain: "family" }).rankedItems).toEqual([]);
			const ack = computeTwoStageFastAck(items[0]!);
			expect(ack.stage1AckText).not.toMatch(/checking|right now|сверяю|проверяю|verified/i);
			expect(ack.queueingSpeedupFactor).toBeNull();
			expect(runCoordinatorSlashCommand("fast-ack x", root)).not.toMatch(/480\.6|1526|3\.175|<60s/);
			expect(runCoordinatorSlashCommand("fast-ack missing-item", root)).toBe("No active coordinator items found.");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("review edge boundaries", () => {
	beforeEach(clear);
	afterEach(clear);
	it("retains valid ids without title using source summary, ask, brief or id", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-title-source-"));
		try {
			const stateDir = path.join(root, "state", "dot-coordinator");
			await fs.mkdir(path.join(stateDir, "briefs"), { recursive: true });
			const sourceItems = [
				{ id: "summary-item", summary: "Do NOT deploy until approval." },
				{ id: "ask-item", decision_ask: "Wait for the restore test." },
				{ id: "brief-item" },
				{ id: "id-only" },
			].map(item => ({
				...item,
				recipient: "general",
				channel: "slack",
				target: `test://${item.id}`,
				draft_text: "Please review the proposal.",
			}));
			await fs.writeFile(path.join(stateDir, "state.json"), JSON.stringify({ open_items: sourceItems }));
			await fs.writeFile(
				path.join(stateDir, "briefs", "coordinator-latest.md"),
				"Готово к решению:\n1. P1 · work · `Do not restart before restore.` [card](cards/brief-item.md)\n",
			);
			const snapshot = loadLiveCoordinatorSnapshot({ agentDir: root });
			expect(Object.fromEntries(snapshot.rankedItems.map(item => [item.id, item.title]))).toEqual({
				"summary-item": "Do NOT deploy until approval.",
				"ask-item": "Wait for the restore test.",
				"brief-item": "Do not restart before restore.",
				"id-only": "id-only",
			});
			const engine = new OmpCoordinatorEngine();
			expect(engine.applyDecision({ agentDir: root, itemId: "summary-item" }).success).toBe(true);
			clear();
			const refused = engine.applyDecision({ agentDir: root, itemId: "ask-item", customDraftText: "TODO" });
			expect(refused.success).toBe(false);
			expect(refused.reason).toContain("style");
			sourceItems[0]!.target = "";
			await fs.writeFile(path.join(stateDir, "state.json"), JSON.stringify({ open_items: sourceItems }));
			const missingTarget = engine.applyDecision({ agentDir: root, itemId: "summary-item" });
			expect(missingTarget.success).toBe(false);
			expect(missingTarget.reason).toBe("Item has no destination target.");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("exports actual surviving focus and never labels style consequences as observed approval", async () => {
		stage();
		const status = await handleOmpGuiExtMethod(
			"_omp/coordinator/status",
			{ agentDir: "/nonexistent-coordinator-test-root" },
			{ getSession: () => undefined, getAllSessions: () => [] },
		);
		expect(status.focus).toEqual(getFocusContextLockState());
		// A tmp agentDir keeps the style log out of the live coordinator-telemetry.sqlite.
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-style-tmp-"));
		try {
			const forecast = simulateReplyVariantsOutcomeForecast({
				customText: "Please review the proposal.",
				agentDir: root,
			});
			for (const variant of forecast.variants) {
				expect(variant.causalConsequence).toContain("не подтверждены");
				expect(variant.causalConsequence).not.toMatch(/мгновенный апрув|живые цифры|G6 PASS|закрытие слота\)/);
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
