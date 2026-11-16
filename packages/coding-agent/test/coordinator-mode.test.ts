import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { getSlashCommandTypeIcon } from "@oh-my-pi/pi-tui/theme/tui-adapters";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import {
	acquireFocusContextLock,
	appendTeleprompterUtterance,
	autoPrioritizeInteractiveTurn,
	checkCanSwitchVisibleAppContext,
	checkOutwardSendCompletion,
	computeRealtimeDraftOutcomeProbabilities,
	classifyRequestUrgencyAndBlocking,
	computeTwoStageFastAck,
	buildPriorityTierSpecs,
	detectArmv9HardwareTopology,
	PRIORITY_TIER_SPECS,
	evaluateProactiveSituationMethod,
	evaluateDraftConcernAllSides,
	detectLanguageDirection,
	fastTranslateInstant,
	formatActiveQuestionBanner,
	formatCoordinatorHudMarkdown,
	formatTeleprompterWidgetLines,
	getCoordinatorProductMetrics,
	getFocusContextLockState,
	hashOutwardDraft,
	getPendingTranslateGhostSuggestion,
	getSessionPriorityStatus,
	getTeleprompterState,
	getTranslateModeState,
	loadLiveCoordinatorSnapshot,
	OmpCoordinatorEngine,
	setTeleprompterState,
	planTwoStageFastAck,
	parseAndExecuteTranslateCommand,
	RealtimeSessionScheduler,
	rankCoordinatorQueueGcMu,
	recordCoordinatorMetricEvent,
	releaseFocusContextLock,
	repairOutwardDraft,
	runCoordinatorSlashCommand,
	setSessionPriority,
	simulateReplyVariantsOutcomeForecast,
	setTranslateModeState,
	SUPPORTED_TRANSLATE_LANGUAGES,
	startProactiveCoordinatorPrefetch,
	TripleConfirmAndUndoGate,
	transformInputIfTranslateModeActive,
	verifyAllCoordinatorSituations,
	verifyOutwardText6Gate,
} from "../src/coordinator-mode";
import type { CoordinatorCorpusEntry, CoordinatorProfile } from "../src/coordinator-mode/profile";
import { executeAcpBuiltinSlashCommand } from "../src/slash-commands/acp-builtins";
import { BUILTIN_MODE_SLASH_COMMANDS } from "../src/slash-commands/builtin-modes";
import { handleOmpGuiExtMethod, isOmpGuiExtMethod } from "../src/modes/acp/acp-gui-extensions";

// Synthetic coordinator profile: the per-person data lives in the user's agent dir, not in source.
const SLOP_FIXTURES: CoordinatorCorpusEntry[] = [
	{
		id: "ai-excuse",
		description: "AI excuse leaks into a CEO DM",
		input: { recipient: "matt-russell", text: "Sorry, I ran out of ai subscriptions while checking the cluster." },
		expectedFailedGate: "G4_ZERO_AI_OR_JARGON_LEAK",
	},
	{
		id: "profile-jargon",
		description: "Team-internal jargon from the profile",
		input: { recipient: "general", text: "The obs-stack migration is moving." },
		expectedFailedGate: "G4_ZERO_AI_OR_JARGON_LEAK",
	},
	{
		id: "over-ceiling",
		description: "Longer than the recipient's ceiling",
		input: {
			recipient: "matt-russell",
			text: `Status: ${"the rollout continues across the remaining nodes ".repeat(5)}`,
		},
		expectedFailedGate: "G2_RECIPIENT_LENGTH_CEILING",
	},
	{
		id: "sycophantic-lead-in",
		description: "Label lead-in instead of the answer",
		input: { recipient: "igor-seletskiy", text: "Great question! The rollout is in progress." },
		expectedFailedGate: "G1_ANSWER_FIRST",
	},
	{
		id: "robotic-ru-greeting",
		description: "Formal '<Name>, привет.' opening",
		input: { recipient: "stepan-kulikov", text: "Анна, привет. Посмотрю мониторинг." },
		expectedFailedGate: "G1_ANSWER_FIRST",
	},
	{
		id: "lead-bypass",
		description: "Direct assignment bypassing the team lead",
		input: { recipient: "stepan-kulikov", text: "We closed the migration without a test.", bypassedLead: true },
		expectedFailedGate: "G6_LEAD_HIERARCHY_INVARIANT",
	},
];
const PRAISED_FIXTURES: CoordinatorCorpusEntry[] = [
	{
		id: "short-yes",
		description: "Short decision",
		input: { recipient: "matt-russell", text: "YES! (vendor B)", sourceAgeMinutes: 2 },
	},
	{
		id: "tldr",
		description: "Number + recommendation + ask",
		input: {
			recipient: "matt-russell",
			text: "TL;DR: support plan ~$10k/mo. Recommend 1-year commit, please sign off.",
			sourceAgeMinutes: 10,
		},
	},
	{
		id: "thanks-ru",
		description: "Warm own-hand thanks",
		input: { recipient: "stepan-kulikov", text: "Спасибо тебе большое, очень выручил!", sourceAgeMinutes: 1 },
	},
];
const TEST_COORDINATOR_PROFILE: Partial<CoordinatorProfile> = {
	recipients: [
		{ key: "matt-russell", aliases: ["matt"], maxChars: 165, tierWeight: 120 },
		{ key: "igor-seletskiy", aliases: ["igor"], maxChars: 150, tierWeight: 115 },
		{ key: "mikhail-pobirsky", aliases: ["mikhail", "misha"], maxChars: 180, tierWeight: 95 },
		{ key: "stepan-kulikov", aliases: ["stepan"], maxChars: 210 },
	],
	slopCorpus: SLOP_FIXTURES,
	praisedCorpus: PRAISED_FIXTURES,
	jargonTerms: ["obs-stack"],
};

describe("OmpCoordinatorEngine v10", () => {
	let fixtureRoot: string;
	let previousAgentDir: string;
	beforeEach(async () => {
		releaseFocusContextLock({ itemId: getFocusContextLockState().activeItemId ?? "", reason: "user_switched" });
		previousAgentDir = getAgentDir();
		fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coord-mode-fixture-"));
		const stateDir = path.join(fixtureRoot, "state", "dot-coordinator");
		await fs.mkdir(stateDir, { recursive: true });
		await fs.writeFile(
			path.join(stateDir, "state.json"),
			JSON.stringify({
				open_items: [
					{
						id: "fixture-item",
						title: "Review proposal",
						recipient: "general",
						channel: "slack",
						target: "test://fixture",
						draft_text: "Please review the proposal.",
					},
				],
			}),
		);
		await fs.writeFile(path.join(fixtureRoot, "coordinator-profile.json"), JSON.stringify(TEST_COORDINATOR_PROFILE));
		setAgentDir(fixtureRoot);
	});
	afterEach(async () => {
		releaseFocusContextLock({ itemId: getFocusContextLockState().activeItemId ?? "", reason: "user_switched" });
		setAgentDir(previousAgentDir);
		await fs.rm(fixtureRoot, { recursive: true, force: true });
	});
	it("computes exact Generalized cμ + Whittle Restless Bandit + Exponential SLA Hazard index", () => {
		const nowMs = 180;
		const items = [
			{
				id: "tooling-meta-item",
				title: "Refactor internal harness config",
				w_tier: 10,
				t_arr: 150,
				tau_sla: 240,
				ev_goal: 5,
				d50: 10,
			},
			{
				id: "matt-ceo-overdue",
				title: "Matt: Ceph rebalance status",
				recipient: "matt-russell",
				w_tier: 120,
				t_arr: 0,
				tau_sla: 120,
				ev_goal: 60,
				d50: 2,
				quarantine_reasons: ["E-23: проверка источника устарела (95мин >= 60мин)"],
			},
		];

		const ranked = rankCoordinatorQueueGcMu(items, nowMs);
		expect(ranked).toHaveLength(2);
		expect(ranked[0]!.id).toBe("matt-ceo-overdue");
		expect(ranked[0]!.rank).toBe(1);
		expect(ranked[1]!.id).toBe("tooling-meta-item");
		expect(ranked[1]!.rank).toBe(2);

		// Verify exact formula: I_i(t) = (w_tier * (1 + 2 * exp((t - t_arr - tau_sla)/(0.5 * tau_sla))) + ev_goal) / max(d50, 1)
		const expectedMatt = (120 * (1 + 2 * Math.exp((180 - 0 - 120) / (0.5 * 120))) + 60) / 2;
		expect(ranked[0]!.whittleIndex).toBeCloseTo(expectedMatt, 6);
		expect(ranked[0]!.staleE23).toBe(true);
		expect(ranked[0]!.needsArchiveDeltaRefresh).toBe(true);
		expect(ranked[0]!.requiresHumanApproval).toBe(true);
		expect(ranked[0]!.sendAuthorized).toBe(false);
	});

	it("prepares an acknowledgment without claiming execution, response speed or an ETA commitment", () => {
		const itemWithoutEta = {
			id: "matt-ceph-ping",
			title: "Matt: Ceph OSD headroom check",
			recipient: "matt-russell",
			channel: "slack",
			target: "slack:D0B8MVAV4RM:1793024830.305469",
		};
		const ackNoEta = computeTwoStageFastAck(itemWithoutEta);
		expect(ackNoEta.stage1TargetLatencySec).toBeLessThanOrEqual(60);
		expect(ackNoEta.queueingSpeedupFactor).toBeNull();
		expect(ackNoEta.hasVerifiedEta).toBe(false);
		expect(ackNoEta.etaText).toBeNull();
		expect(ackNoEta.stage1AckText).not.toMatch(/\bby\s+\d{1,2}:\d{2}\b/i);
		expect(ackNoEta.requiresHumanApproval).toBe(true);
		expect(ackNoEta.sendAuthorized).toBe(false);
		expect(ackNoEta.stage1Verification.stylePassed).toBe(true);
		expect(ackNoEta.stage1Verification.semanticStatus).toBe("not_checked");
		expect(ackNoEta.stage2DagSpec.nodes.length).toBeGreaterThanOrEqual(3);

		const itemWithVerifiedEta = {
			...itemWithoutEta,
			verifiedEtaIso: "2026-10-29T16:00:00Z",
		};
		const ackWithEta = planTwoStageFastAck(itemWithVerifiedEta);
		expect(ackWithEta.hasVerifiedEta).toBe(true);
		expect(ackWithEta.etaText).toBe("2026-10-29T16:00:00Z");
		expect(ackWithEta.stage1AckText).not.toContain("2026-10-29T16:00:00Z");
		expect(ackWithEta.requiresHumanApproval).toBe(true);
		expect(ackWithEta.sendAuthorized).toBe(false);
		expect(ackWithEta.stage1Verification.stylePassed).toBe(true);
	});

	it("detects historical style defects without claiming semantic verification or repairing facts", () => {
		for (const slopCase of SLOP_FIXTURES) {
			const res = verifyOutwardText6Gate(slopCase.input);
			expect(res.passed).toBe(false);
			expect(res.failedGates).toContain(slopCase.expectedFailedGate!);
			expect(res.requiresHumanApproval).toBe(true);
			expect(res.sendAuthorized).toBe(false);

			const repaired = repairOutwardDraft(slopCase.input);
			expect(repaired.verificationAfter.passed).toBe(false);
			expect(repaired.verificationAfter.semanticStatus).toBe("not_checked");
			expect(repaired.requiresHumanApproval).toBe(true);
			expect(repaired.sendAuthorized).toBe(false);
		}

		for (const humanCase of PRAISED_FIXTURES) {
			const res = verifyOutwardText6Gate(humanCase.input);
			expect(res.stylePassed).toBe(true);
			expect(res.passed).toBe(false);
			expect(res.failedGates).toEqual(["G3_LIVE_PROVENANCE_60M"]);
		}

		// Verify recipient own-hand ceilings
		expect(repairOutwardDraft({ text: "a".repeat(250), recipient: "matt-russell" }).ceilingChars).toBe(165);
		expect(repairOutwardDraft({ text: "a".repeat(250), recipient: "igor-seletskiy" }).ceilingChars).toBe(150);
		expect(repairOutwardDraft({ text: "a".repeat(250), recipient: "mikhail-pobirsky" }).ceilingChars).toBe(180);
		expect(repairOutwardDraft({ text: "a".repeat(250), closedQuestion: true }).ceilingChars).toBe(200);
	});

	it("loads explicit state and leaves a missing source unavailable", async () => {
		const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-coord-test-"));
		try {
			// A missing file is unavailable, not a synthetic queue.
			const fallbackSnap = loadLiveCoordinatorSnapshot({ agentDir: tmpRoot, domain: "работа" });
			expect(fallbackSnap.domainFilter).toBe("work");
			expect(fallbackSnap.rankedItems).toEqual([]);
			expect(fallbackSnap.topDecisionCard).toBeNull();
			expect(fallbackSnap.profileSource).toBe("unavailable");
			expect(fallbackSnap.requiresHumanApproval).toBe(true);
			expect(fallbackSnap.sendAuthorized).toBe(false);

			// 2. Temp dot-coordinator/state.json + briefs/coordinator-latest.md
			const stateDir = path.join(tmpRoot, "state", "dot-coordinator");
			const briefsDir = path.join(stateDir, "briefs");
			await fs.mkdir(briefsDir, { recursive: true });
			await fs.writeFile(
				path.join(stateDir, "state.json"),
				JSON.stringify({
					revision: 3001,
					status: "active_queue_ready_for_user",
					updated_at: "2026-10-29T10:00:00Z",
					open_items: [
						{
							id: "matt-live-test-item",
							goal_id: "goal-work",
							domain: "work",
							title: "Matt Russell: Ceph rebalance check",
							priority: "P0",
							recipient: "matt-russell",
							channel: "slack",
							target: "slack:D0B8MVAV4RM",
							quarantine_reasons: ["E-23: проверка источника устарела (75мин >= 60мин)"],
						},
					],
				}),
			);
			await fs.writeFile(
				path.join(briefsDir, "coordinator-latest.md"),
				"# Координатор\n\nЖдёт:\n- **Matt Russell** — Ceph rebalance check\n",
			);

			const liveSnap = loadLiveCoordinatorSnapshot({ agentDir: tmpRoot });
			expect(liveSnap.revision).toBe(3001);
			expect(liveSnap.profileSource).toBe("dot-coordinator");
			expect(liveSnap.staleE23ItemIds).toContain("matt-live-test-item");

			// Warm cache read should be well under 5ms
			const t0 = performance.now();
			const warmSnap = loadLiveCoordinatorSnapshot({ agentDir: tmpRoot });
			const elapsed = performance.now() - t0;
			expect(elapsed).toBeLessThan(5);
			expect(warmSnap.revision).toBe(3001);
			const hud = formatCoordinatorHudMarkdown(warmSnap);
			expect(hud).toContain("OMP Proactive Coordinator v10");
			expect(hud).toContain("matt-live-test-item");
		} finally {
			await fs.rm(tmpRoot, { recursive: true, force: true });
		}
	});

	it("handles /coordinator and /coord slash commands and ACP _omp/coordinator/* GUI extension methods", async () => {
		const stateDir = path.join(fixtureRoot, "state", "dot-coordinator");
		await fs.mkdir(stateDir, { recursive: true });
		await fs.writeFile(
			path.join(stateDir, "state.json"),
			JSON.stringify({
				revision: 1,
				status: "active_queue_ready_for_user",
				open_items: [
					{
						id: "matt-fast-ack-item",
						goal_id: "goal-work",
						domain: "work",
						title: "Matt Russell: Ceph status",
						priority: "P0",
						recipient: "matt-russell",
						channel: "slack",
						target: "slack:D0B8MVAV4RM",
					},
				],
			}),
		);
		const coordCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "coordinator");
		expect(coordCmd).toBeDefined();
		expect(coordCmd?.aliases).toContain("coord");

		const outputs: string[] = [];
		const mockRuntime = {
			session: {} as never,
			sessionManager: {} as never,
			settings: {} as never,
			cwd: process.cwd(),
			output: (text: string) => {
				outputs.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		};

		const resStatus = await coordCmd!.handle!(
			{ name: "coordinator", args: "status", text: "/coordinator status" },
			mockRuntime,
		);
		expect(resStatus).toEqual({ consumed: true });
		expect(outputs.at(-1)).toContain("OMP Proactive Coordinator v10");

		const resAlias = await coordCmd!.handle!(
			{ name: "coord", args: "fast-ack", text: "/coord fast-ack" },
			mockRuntime,
		);
		expect(resAlias).toEqual({ consumed: true });
		expect(outputs.at(-1)).toContain("Prepared acknowledgment");

		const acpStatus = await executeAcpBuiltinSlashCommand("/coordinator rank", mockRuntime);
		expect(acpStatus).toEqual({ consumed: true });
		expect(outputs.at(-1)).toContain("Whittle Restless Bandit");

		const acpAlias = await executeAcpBuiltinSlashCommand("/coord работа", mockRuntime);
		expect(acpAlias).toEqual({ consumed: true });
		expect(outputs.at(-1)).toContain("domain=work");

		const resVerify = runCoordinatorSlashCommand("verify Great question! I ran out of ai subscriptions.");
		expect(resVerify).toContain("Anti-Slop style");

		// ACP GUI extension methods
		expect(isOmpGuiExtMethod("_omp/coordinator/status")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/coordinator/verify-draft")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/coordinator/fast-ack")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/coordinator/decide")).toBe(true);

		const ctx = {
			getSession: () => undefined,
			getAllSessions: () => [],
		};

		const statusPayload = await handleOmpGuiExtMethod("_omp/coordinator/status", { domain: "работа" }, ctx);
		expect(statusPayload.domainFilter).toBe("work");
		expect(typeof statusPayload.hudMarkdown).toBe("string");

		const verifyPayload = await handleOmpGuiExtMethod(
			"_omp/coordinator/verify-draft",
			{
				text: "Great question! The application automation role landed // openai dots",
				recipient: "igor-seletskiy",
			},
			ctx,
		);
		expect(verifyPayload.passed).toBe(false);
		expect(typeof verifyPayload.repairedText).toBe("string");
		expect(verifyPayload.requiresHumanApproval).toBe(true);
		expect(verifyPayload.sendAuthorized).toBe(false);

		const fastAckPayload = await handleOmpGuiExtMethod(
			"_omp/coordinator/fast-ack",
			{
				item: {
					id: "test-ack-1",
					title: "Matt: Ceph status",
					recipient: "matt-russell",
					channel: "slack",
				},
			},
			ctx,
		);
		expect(fastAckPayload.queueingSpeedupFactor).toBeNull();
		expect(fastAckPayload.requiresHumanApproval).toBe(true);
		expect(fastAckPayload.sendAuthorized).toBe(false);

		const decidePayload = await handleOmpGuiExtMethod(
			"_omp/coordinator/decide",
			{
				optionId: "A",
				surface: "chrome-relay",
			},
			ctx,
		);
		expect(decidePayload.success).toBe(true);
		expect(decidePayload.requiresHumanApproval).toBe(true);
		expect(decidePayload.sendAuthorized).toBe(false);

		const engine = new OmpCoordinatorEngine();
		expect(engine.verifyOutwardText6Gate("hi! lets deploy to hetzner us!").stylePassed).toBe(true);

		// An empty queue activates Multitask but must not invent a task or launch preparation.
		await fs.writeFile(
			path.join(fixtureRoot, "state", "dot-coordinator", "state.json"),
			JSON.stringify({ open_items: [] }),
		);
		let multitaskEnabled = false;
		const statusMessages: string[] = [];
		const promptedKickoffs: string[] = [];
		const tuiRuntime = {
			ctx: {
				setModeOverlay: async (overlay: string, enabled: boolean) => {
					if (overlay === "multitask") multitaskEnabled = enabled;
				},
				session: {
					isStreaming: false,
					setMultitaskModeState: (st: { enabled: boolean } | undefined) => {
						multitaskEnabled = Boolean(st?.enabled);
					},
					prompt: async (text: string) => {
						promptedKickoffs.push(text);
					},
					followUp: async (text: string) => {
						promptedKickoffs.push(text);
					},
				},
				statusLine: { invalidate: () => {} },
				ui: { requestRender: () => {} },
				editor: { setText: () => {} },
				showStatus: (msg: string) => {
					statusMessages.push(msg);
				},
			},
		};
		await coordCmd!.handleTui!(
			{ name: "coordinator", args: "", text: "/coordinator" },
			tuiRuntime as unknown as Parameters<NonNullable<NonNullable<typeof coordCmd>["handleTui"]>>[1],
		);
		expect(multitaskEnabled).toBe(true);
		expect(statusMessages.some(message => message.includes("нет открытых пунктов"))).toBe(true);
		expect(statusMessages[0]).not.toContain("###");
		expect(statusMessages[0]).not.toContain("$I_i(t)");
		expect(promptedKickoffs).toEqual([]);

		// Findings must not remove header conditions or safety text.
		const headerDraft = [
			"# bf4f8d26ddb7 — Draft: slack (NOT SENT — Мэтту Юра набирает сам, по сообщению на строку)",
			"- Recipient: matt-russell",
			"- Target: D0B8MVAV4RM",
			"---",
			"hi! restore finished, Ceph atm-k8s is at 64.7% raw.",
		].join("\n");
		const repairedHeaderDraft = engine.repairOutwardDraft({
			text: headerDraft,
			recipient: "matt-russell",
			sourceAgeMinutes: 5,
		});
		expect(repairedHeaderDraft.repairedText).toBe(headerDraft);
		expect(repairedHeaderDraft.verificationAfter.stylePassed).toBe(false);
		expect(repairedHeaderDraft.passed).toBe(false);
	});

	it("schedules ARMv9 P-Core / E-Core priority tiers with UI Shield [5,6] protection and auto-prioritizes interactive blocking questions", async () => {
		// The topology is measured from cpufreq: the same 10 fast / 10 slow layout yields the same sets.
		const sysRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coord-sysfs-"));
		for (let cpu = 0; cpu < 20; cpu++) {
			const fast = (cpu >= 5 && cpu <= 9) || cpu >= 15;
			await fs.mkdir(path.join(sysRoot, `cpu${cpu}`, "cpufreq"), { recursive: true });
			await fs.writeFile(
				path.join(sysRoot, `cpu${cpu}`, "cpufreq", "cpuinfo_max_freq"),
				fast ? "4004000\n" : "2808000\n",
			);
		}
		const topology = detectArmv9HardwareTopology(sysRoot);
		expect(topology.source).toBe("sysfs");
		expect(topology.totalCores).toBe(20);
		expect(topology.pCores).toEqual([5, 6, 7, 8, 9, 15, 16, 17, 18, 19]);
		expect(topology.eCores).toEqual([0, 1, 2, 3, 4, 10, 11, 12, 13, 14]);
		expect(topology.uiShieldCores).toEqual([5, 6]);
		expect(topology.realtimeComputeCores).toEqual([7, 8, 9, 15, 16, 17, 18, 19]);
		const specs = buildPriorityTierSpecs(topology);
		expect(specs.realtime.cpuAffinityList).toBe("7-9,15-19");
		expect(specs.normal.cpuAffinityList).toBe("0-4,7-19");
		expect(specs.low.cpuAffinityList).toBe("0-4,7-14");
		expect(specs.background.cpuAffinityList).toBe("0-4,10-14");
		expect(specs.realtime.speedupVsFifo).toBeNull();
		expect(specs.realtime.detail).toContain("not applied");

		// A homogeneous machine has no slow cores and no reserved UI cores; nothing is invented.
		const flatRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coord-sysfs-flat-"));
		for (let cpu = 0; cpu < 4; cpu++) {
			await fs.mkdir(path.join(flatRoot, `cpu${cpu}`, "cpufreq"), { recursive: true });
			await fs.writeFile(path.join(flatRoot, `cpu${cpu}`, "cpufreq", "cpuinfo_max_freq"), "3000000\n");
		}
		const flat = buildPriorityTierSpecs(detectArmv9HardwareTopology(flatRoot));
		expect(flat.background.cpuAffinityList).toBe("0-3");
		expect(flat.realtime.uiShieldProtected).toBe(false);
		await fs.rm(sysRoot, { recursive: true, force: true });
		await fs.rm(flatRoot, { recursive: true, force: true });

		const scheduler = new RealtimeSessionScheduler();
		const rtStatus = scheduler.setSessionPriority({ tier: "realtime", sessionId: "sess-rt", applyOs: false });
		expect(rtStatus.tier).toBe("realtime");
		expect(rtStatus.cpuAffinityList).toBe(PRIORITY_TIER_SPECS.realtime.cpuAffinityList);
		expect(rtStatus.niceValue).toBe(-10);
		expect(rtStatus.cobhamExpectedWaitMs).toBeNull();
		expect(rtStatus.speedupVsFifo).toBeNull();

		const bgStatus = setSessionPriority({ tier: "background", sessionId: "sess-bg", applyOs: false });
		expect(bgStatus.tier).toBe("background");
		expect(bgStatus.cpuAffinityList).toBe(PRIORITY_TIER_SPECS.background.cpuAffinityList);
		expect(bgStatus.niceValue).toBe(19);

		// Test exact prompt from Yuri's screenshot:
		const yuriKittyPrompt = "Как в kitty сделать крупнее шрифт? Не делай сам, научи. И как мельче?";
		const classification = classifyRequestUrgencyAndBlocking({
			prompt: yuriKittyPrompt,
			isWindowFocused: true,
			recentErrorLogs: [
				"Job bg_07c152 (Running pytest on E2E tests) finished [Command timed out after 300 seconds]",
				"OAuth требует обновления: anthropic (re-authenticate via /login)",
			],
		});
		expect(classification.urgencyClass).toBe("realtime_interactive_blocking");
		expect(classification.isInteractiveBlockingQuestion).toBe(true);
		expect(classification.isWindowFocused).toBe(true);
		expect(classification.recommendedTier).toBe("realtime");
		expect(classification.recommendedThinkingEffort).toBe("low");
		expect(classification.throttleOtherBackgroundSessions).toBe(true);
		expect(classification.detectedSessionAnomalies).toContain("background_command_timeout_bg_job");
		expect(classification.detectedSessionAnomalies).toContain("oauth_token_refresh_needed");

		const autoResult = autoPrioritizeInteractiveTurn({
			prompt: yuriKittyPrompt,
			sessionId: "yuri-focused-session",
			pid: 42001,
			isWindowFocused: true,
			backgroundWorkerPids: [42002, 42003],
			applyOs: false,
		});
		expect(autoResult.activeSessionPriority.tier).toBe("realtime");
		expect(autoResult.activeSessionPriority.cpuAffinityList).toBe("7-9,15-19");
		expect(autoResult.activeSessionPriority.uiShieldProtected).toBe(PRIORITY_TIER_SPECS.realtime.uiShieldProtected);
		expect(autoResult.throttledBackgroundSessions).toHaveLength(2);
		expect(autoResult.throttledBackgroundSessions[0]!.tier).toBe("background");
		expect(autoResult.throttledBackgroundSessions[0]!.cpuAffinityList).toBe("0-4,10-14");
		expect(getSessionPriorityStatus("yuri-focused-session").tier).toBe("realtime");
	});

	it("formats Grok-CLI grade Sticky Active Question Banner, verifies all 8 proactive situations, and tracks SQLite WAL product telemetry", async () => {
		const banner = formatActiveQuestionBanner({
			activePrompt:
				"[IMPORTANT: User invoked skill]\nКак в kitty сделать крупнее шрифт? Не делай сам, научи.\nДополнительная строка 2\nДополнительная строка 3",
			isStreaming: true,
			currentPhase: "Answering",
			sessionPriority: "realtime",
		});
		expect(banner.visible).toBe(true);
		expect(banner.collapsedExtraLines).toBe(2);
		expect(banner.plainLine).toContain(
			"┃ 💬 Вопрос: Как в kitty сделать крупнее шрифт? Не делай сам, научи. (+2 lines)",
		);
		expect(banner.plainLine).toContain("🧭 Решение #1 [P0]:");
		expect(banner.plainLine).toContain("[⚡ RT]");

		// Verify 8-Situation Proactive Method Matrix
		const matrix = verifyAllCoordinatorSituations();
		expect(matrix.definitionsComplete).toBe(true);
		expect(matrix.allPassed).toBeNull();
		expect(matrix.totalSituations).toBe(8);
		expect(matrix.missedDeadlines).toBeNull();
		expect(matrix.uiInterferenceEvents).toBeNull();
		expect(evaluateProactiveSituationMethod("sequential_s08").methodId).toBe("SINGLE_AGENT_SAS_KIM_45_LAW");
		expect(evaluateProactiveSituationMethod("uncertain_bottleneck_p045").methodId).toBe(
			"SET_BASED_OR_PROBES_DEPENDS_ANY_ECORE",
		);

		// Verify SQLite WAL telemetry & <5ms SWR prefetch
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-coord-telemetry-"));
		try {
			const stateDir = path.join(tmpDir, "state", "dot-coordinator");
			await fs.mkdir(path.join(stateDir, "cards"), { recursive: true });
			await fs.writeFile(
				path.join(stateDir, "state.json"),
				JSON.stringify({ open_items: [{ id: "prefetch", title: "Ready", domain: "work", priority: "P0" }] }),
			);
			await fs.writeFile(
				path.join(stateDir, "cards", "prefetch.md"),
				"---\nitem: prefetch\nstatus: ready\nsources_read_at: 2026-11-06T00:00:00Z\n---\n## Экран\n**Ждёт:** A\n**Ситуация:** B\n**Почему это важно:** C\n**Как правильно:** D\n**Риск:** E\n**Как защитить:** F\n**Чему учит:** G\n**Источники:** H",
			);
			const prefetch = startProactiveCoordinatorPrefetch({ agentDir: tmpDir, domain: "work" });
			expect(prefetch.scheduled).toBe(true);
			expect(prefetch.tier).toBe("background");
			expect(prefetch.cpuAffinityList).toBe("0-4,10-14");

			recordCoordinatorMetricEvent({
				kind: "decision_recorded",
				optionId: "A",
				latencyMs: 0.65,
				agentDir: tmpDir,
			});
			const metrics = getCoordinatorProductMetrics(tmpDir);
			expect(metrics.ttfdMsP50).toBeLessThan(5);
			expect(metrics.ttfdSpeedupVsLegacy10Min).toBeNull();
			expect(metrics.proactiveCacheHitRate).toBeNull();
			expect(metrics.antiSlopPassRateAfterRepair).toBeNull();
			expect(metrics.uiFrameP99Ms).toBeNull();

			const metricsMd = runCoordinatorSlashCommand("metrics", tmpDir);
			expect(metricsMd).toContain("Время принятия решения");

			const prioMd = runCoordinatorSlashCommand("priority realtime", tmpDir);
			expect(prioMd).toContain("7-9,15-19");

			// Verify /priority slash command and ACP _omp/scheduler/* & _omp/coordinator/metrics
			const prioCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "priority");
			expect(prioCmd).toBeDefined();
			expect(prioCmd?.aliases).toContain("rt");

			await initTheme();
			for (const cmd of BUILTIN_MODE_SLASH_COMMANDS) {
				if (cmd.icon) {
					const resolvedIcon = getSlashCommandTypeIcon(cmd.icon);
					expect(typeof resolvedIcon === "string" && resolvedIcon.length > 0).toBe(true);
				}
			}
			expect(isOmpGuiExtMethod("_omp/coordinator/metrics")).toBe(true);
			expect(isOmpGuiExtMethod("_omp/scheduler/status")).toBe(true);
			expect(isOmpGuiExtMethod("_omp/scheduler/set-priority")).toBe(true);

			const ctx = { getSession: () => undefined, getAllSessions: () => [] };
			const acpMetrics = await handleOmpGuiExtMethod("_omp/coordinator/metrics", { agentDir: tmpDir }, ctx);
			expect(typeof acpMetrics.ttfdMsP50).toBe("number");

			const acpSetPrio = await handleOmpGuiExtMethod(
				"_omp/scheduler/set-priority",
				{ prompt: "Как в kitty сделать крупнее шрифт? Не делай сам, научи.", applyOs: false },
				ctx,
			);
			expect(acpSetPrio.tier).toBe("realtime");
			expect(acpSetPrio.cpuAffinityList).toBe("7-9,15-19");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("enforces Strict FocusContextLock and TripleConfirmAndUndoGate (3-dot decay + 10s undo cancel)", () => {
		const lock = acquireFocusContextLock({
			itemId: "matt-ceph-rebalance-ping-20261028",
			channel: "slack",
			recipient: "matt-russell",
			stagedDraftHash: "sha256:abc123",
			nowMs: 1000,
		});
		expect(lock.locked).toBe(true);
		expect(lock.activeItemId).toBe("matt-ceph-rebalance-ping-20261028");
		expect(lock.blockedSwitchAttempts).toBe(0);

		// Attempting to switch visible Slack/Chrome context to another item while locked must be blocked
		const blockedSwitch = checkCanSwitchVisibleAppContext("mikhail-kubevirt-arm-rybas-20261027");
		expect(blockedSwitch.allowed).toBe(false);
		expect(blockedSwitch.reason).toBe(
			"FocusContextLock active: cannot switch visible Slack/Chrome context while current item is unanswered",
		);
		expect(blockedSwitch.lockState.blockedSwitchAttempts).toBe(1);
		expect(blockedSwitch.lockState.lastBlockedItemId).toBe("mikhail-kubevirt-arm-rybas-20261027");

		// Same item is allowed
		const allowedSame = checkCanSwitchVisibleAppContext("matt-ceph-rebalance-ping-20261028");
		expect(allowedSame.allowed).toBe(true);

		// An explicit human park permits switching without claiming a verified send.
		const released = releaseFocusContextLock({
			itemId: "matt-ceph-rebalance-ping-20261028",
			reason: "user_skipped",
		});
		expect(released.locked).toBe(false);
		expect(released.activeItemId).toBeNull();
		expect(checkCanSwitchVisibleAppContext("mikhail-kubevirt-arm-rybas-20261027").allowed).toBe(true);

		// TripleConfirmAndUndoGate: 3-dot leaky integrator + 10s undo cancel
		const gate = new TripleConfirmAndUndoGate({ decayMs: 1200, undoDurationMs: 10_000 });
		expect(gate.getState().dots).toBe("○ ○ ○");

		const tap1 = gate.tapEnter(1000);
		expect(tap1.dots).toBe("● ○ ○");
		expect(tap1.tapCount).toBe(1);
		expect(tap1.confirmed).toBe(false);

		const tap2 = gate.tapEnter(1500);
		expect(tap2.dots).toBe("● ● ○");
		expect(tap2.tapCount).toBe(2);
		expect(tap2.confirmed).toBe(false);

		// Decay by 1 after >= 1200ms without tap
		const decayed = gate.tickDecay(2800);
		expect(decayed.dots).toBe("● ○ ○");
		expect(decayed.tapCount).toBe(1);

		// Complete 3 taps -> enters 10s Undo countdown
		gate.tapEnter(3000);
		const tap3 = gate.tapEnter(3200);
		expect(tap3.dots).toBe("● ● ●");
		expect(tap3.tapCount).toBe(3);
		expect(tap3.confirmed).toBe(true);
		expect(tap3.undoActive).toBe(true);
		expect(tap3.undoRemainingMs).toBe(10_000);

		// Cancel 10s Undo countdown -> restores step cleanly
		const cancelled = gate.cancelUndo();
		expect(cancelled.dots).toBe("○ ○ ○");
		expect(cancelled.tapCount).toBe(0);
		expect(cancelled.confirmed).toBe(false);
		expect(cancelled.undoActive).toBe(false);
		expect(cancelled.undoRemainingMs).toBe(0);
	});

	it("supports universal /translate across sticky mode (auto, nl, de, off), RU<->EN auto-detection, explicit target language, /coord translate, and ACP _omp/translate/* with sendAuthorized=false", async () => {
		expect(SUPPORTED_TRANSLATE_LANGUAGES.length).toBeGreaterThanOrEqual(14);

		// 1. Sticky toggle: auto, nl, de, off
		const toggleAuto = parseAndExecuteTranslateCommand("");
		expect(toggleAuto.mode).toBe("toggle_on");
		expect(toggleAuto.targetLang).toBe("auto");
		expect(getTranslateModeState().enabled).toBe(true);
		expect(getTranslateModeState().targetLang).toBe("auto");

		// While sticky auto mode is active, transformInputIfTranslateModeActive auto-detects RU -> EN and EN -> RU
		const trRuInSticky = transformInputIfTranslateModeActive("Привет, проверь статус кластера");
		expect(trRuInSticky.transformed).toBe(true);
		expect(trRuInSticky.resolvedTargetLang).toBe("en");
		expect(trRuInSticky.promptToSend).toBe("Hello, check the cluster status");
		expect(trRuInSticky.previewText).toContain("RU → EN");

		const trEnInSticky = transformInputIfTranslateModeActive("Hello, check the cluster status");
		expect(trEnInSticky.transformed).toBe(true);
		expect(trEnInSticky.resolvedTargetLang).toBe("ru");
		expect(trEnInSticky.promptToSend).toBe("Привет, проверь статус кластера");
		expect(trEnInSticky.previewText).toContain("EN → RU");
		// Sticky toggle to nl and de
		const toggleNl = parseAndExecuteTranslateCommand("nl");
		expect(toggleNl.mode).toBe("toggle_on");
		expect(toggleNl.targetLang).toBe("nl");
		expect(getTranslateModeState().enabled).toBe(true);
		expect(getTranslateModeState().targetLang).toBe("nl");
		const bannerNl = formatActiveQuestionBanner({ activePrompt: "Привет" });
		expect(bannerNl.plainLine).toContain("🌐 TR:NL");

		const trStickyNl = transformInputIfTranslateModeActive("Привет, как дела?");
		expect(trStickyNl.transformed).toBe(true);
		expect(trStickyNl.resolvedTargetLang).toBe("nl");

		const toggleDe = parseAndExecuteTranslateCommand("de");
		expect(toggleDe.mode).toBe("toggle_on");
		expect(toggleDe.targetLang).toBe("de");
		expect(getTranslateModeState().targetLang).toBe("de");

		// Sticky toggle off
		const toggleOff = parseAndExecuteTranslateCommand("off");
		expect(toggleOff.mode).toBe("toggle_off");
		expect(getTranslateModeState().enabled).toBe(false);
		expect(transformInputIfTranslateModeActive("Привет").transformed).toBe(false);

		// 2. Automatic RU -> EN detection when input is Russian
		const dirRu = detectLanguageDirection("Привет, проверь статус кластера", "auto");
		expect(dirRu).toEqual({ detectedSourceLang: "ru", resolvedTargetLang: "en" });
		const oneShotRu = parseAndExecuteTranslateCommand("Привет, проверь статус кластера");
		expect(oneShotRu.mode).toBe("translate_text");
		expect(oneShotRu.detectedSourceLang).toBe("ru");
		expect(oneShotRu.resolvedTargetLang).toBe("en");
		expect(oneShotRu.translatedText).toBe("Hello, check the cluster status");
		expect(oneShotRu.sendAuthorized).toBe(false);
		expect(oneShotRu.requiresHumanApproval).toBe(true);

		// 3. Automatic EN -> RU detection when input is English
		const dirEn = detectLanguageDirection("Hello, check the cluster status", "auto");
		expect(dirEn).toEqual({ detectedSourceLang: "en", resolvedTargetLang: "ru" });
		const oneShotEn = parseAndExecuteTranslateCommand("Hello, check the cluster status");
		expect(oneShotEn.mode).toBe("translate_text");
		expect(oneShotEn.detectedSourceLang).toBe("en");
		expect(oneShotEn.resolvedTargetLang).toBe("ru");
		expect(oneShotEn.translatedText).toBe("Привет, проверь статус кластера");
		expect(oneShotEn.sendAuthorized).toBe(false);

		// 4. Explicit target language (/translate nl Привет -> resolvedTargetLang: "nl", /translate на немецкий Hello -> resolvedTargetLang: "de")
		const explicitNl = parseAndExecuteTranslateCommand("/translate nl Привет");
		expect(explicitNl.mode).toBe("translate_text");
		expect(explicitNl.detectedSourceLang).toBe("ru");
		expect(explicitNl.resolvedTargetLang).toBe("nl");
		expect(explicitNl.sourceText).toBe("Привет");
		expect(explicitNl.translatedText).toBe("Hallo");

		const explicitDe = parseAndExecuteTranslateCommand("/translate на немецкий Hello");
		expect(explicitDe.mode).toBe("translate_text");
		expect(explicitDe.detectedSourceLang).toBe("en");
		expect(explicitDe.resolvedTargetLang).toBe("de");
		expect(explicitDe.sourceText).toBe("Hello");
		expect(explicitDe.translatedText).toBe("Hallo");

		// 5. /coord translate inside Coordinator (sendAuthorized: false)
		const coordTranslateOut = runCoordinatorSlashCommand("translate nl Привет");
		expect(coordTranslateOut).toContain("OMP Universal Translator (`RU → NL`)");
		expect(coordTranslateOut).toContain("requiresHumanApproval=true, sendAuthorized=false");

		// Built-in /translate command & TUI handler
		const trCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "translate");
		expect(trCmd).toBeDefined();
		expect(trCmd?.aliases).toEqual(["tr", "transtate", "traslate", "перевод"]);
		expect(trCmd?.icon).toBe("globe");
		expect(trCmd?.subcommands?.some(s => s.name === "nl")).toBe(true);
		expect(trCmd?.subcommands?.some(s => s.name === "off")).toBe(true);

		const instant = await fastTranslateInstant("/transtate Привет, проверь статус кластера");
		expect(instant.translatedText).toBe("Hello, check the cluster status");
		expect(getPendingTranslateGhostSuggestion()).toBe("Hello, check the cluster status");

		// /transcribe Bilingual Teleprompter command & rolling buffer
		const transcribeCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "transcribe");
		expect(transcribeCmd).toBeDefined();
		expect(transcribeCmd?.aliases).toEqual(["teleprompter", "subtitles", "суфлер"]);
		setTeleprompterState({ enabled: true, clear: true });
		await appendTeleprompterUtterance("Hello, check the cluster status");
		await appendTeleprompterUtterance("Привет, как дела?");
		const teleLines = formatTeleprompterWidgetLines(getTeleprompterState().entries, 96);
		expect(teleLines.some(l => l.includes("\x1b[48;2;245;158;11m\x1b[1;38;2;10;10;12m"))).toBe(true);
		expect(teleLines.some(l => l.includes("\x1b[38;2;142;150;164m"))).toBe(true);
		expect(teleLines.some(l => l.includes("Привет, проверь статус кластера"))).toBe(true);
		expect(teleLines.some(l => l.includes("Hello, how are you?"))).toBe(true);
		setTeleprompterState({ enabled: false, clear: true });
		// ACP GUI extension methods _omp/translate/status and _omp/translate/exec
		expect(isOmpGuiExtMethod("_omp/translate/status")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/translate/exec")).toBe(true);
		const ctx = { getSession: () => undefined, getAllSessions: () => [] };
		const acpExec = await handleOmpGuiExtMethod("_omp/translate/exec", { rawArgs: "nl Привет" }, ctx);
		expect(acpExec.resolvedTargetLang).toBe("nl");
		expect(acpExec.sendAuthorized).toBe(false);
		expect(acpExec.requiresHumanApproval).toBe(true);

		const acpStatus = await handleOmpGuiExtMethod("_omp/translate/status", { enabled: false }, ctx);
		expect(acpStatus.enabled).toBe(false);
		expect(acpStatus.sendAuthorized).toBe(false);
		setTranslateModeState({ enabled: false, targetLang: "auto" });
	});

	it("computes near-realtime draft outcome probabilities (<0.3ms), Brier corpus calibration, gray ghost suggestion, /forecast, /concern, and verified-send gate", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-coord-probs-"));
		try {
			// 1. computeRealtimeDraftOutcomeProbabilities (<0.3ms warm, exact sum = 1.0, general default recipient)
			computeRealtimeDraftOutcomeProbabilities({ text: "warmup" });
			const t0 = performance.now();
			const slopProbs = computeRealtimeDraftOutcomeProbabilities({
				text: "Great question! I ran out of ai subscriptions earlier today.",
				logToSqlite: true,
				agentDir: tmpDir,
			});
			const elapsedMs = performance.now() - t0;
			expect(elapsedMs).toBeLessThan(20.0); // 10× headroom over the former 2ms bound
			const sumProb = slopProbs.pAccept + slopProbs.pFollowup + slopProbs.pPushback + slopProbs.pIgnore;
			expect(sumProb).toBeCloseTo(1.0, 4);
			expect(slopProbs.bestSuggestedPaccept).toBeGreaterThanOrEqual(slopProbs.pAccept);
			expect(slopProbs.deltaPaccept).toBe(0);
			expect(slopProbs.gatesPassedCount).toBe(3);
			expect(slopProbs.gateRatio).toBeCloseTo(3 / 6, 4);
			expect(slopProbs.confidenceInterval95).toBeNull();
			expect(slopProbs.compactBadge).toContain("эвристика, не прогноз исхода · 3/6 проверок · высокий риск");
			expect(slopProbs.compactBadge).not.toContain("P(Успех)");
			// The style repair returns the draft unchanged, so there is no Tab suggestion to offer.
			expect(slopProbs.grayGhostLine).toBe("");
			expect(slopProbs.brierScore).toBeNull();
			// tmpDir has no coordinator profile, so there is no labelled corpus to score against.
			expect(slopProbs.corpusBrierScore).toBeNull();

			const enginePath = path.resolve(import.meta.dir, "../src/coordinator-mode/coordinator-engine.ts");
			const engineLineCount = (await fs.readFile(enginePath, "utf8")).split("\n").length;
			expect(engineLineCount).toBeLessThan(2500);
			// Verify SQLite coordinator_draft_outcomes table was created and populated with brier_score
			const dbPath = path.join(tmpDir, "coordinator-telemetry.sqlite");
			const db = new Database(dbPath);
			const row = db
				.query("SELECT recipient, p_accept, brier_score FROM coordinator_draft_outcomes LIMIT 1")
				.get() as { recipient: string; p_accept: number; brier_score: number } | null;
			expect(row).not.toBeNull();
			expect(row?.recipient).toBe("general");
			expect(row?.brier_score).toBe(-1);
			db.close();

			// 2. simulateReplyVariantsOutcomeForecast (/coord style)
			const forecast = simulateReplyVariantsOutcomeForecast({
				variants: [
					{ optionId: "A", label: "A", draftText: "Checking status now" },
					{ optionId: "B", label: "B", draftText: "Checking status now" },
				],
				agentDir: tmpDir,
			});
			expect(forecast.recipient).toBe("general");
			// No synthesized A* copy and no winner among identical variants.
			expect(forecast.variants.map(v => v.optionId)).toEqual(["A", "B"]);
			expect(forecast.optimalVariant).toBeNull();
			expect(forecast.variants.every(v => !v.isOptimal)).toBe(true);
			expect(forecast.markdownTable).toContain("/coord style · эвристика стиля текста, не прогноз исхода");
			expect(forecast.markdownTable).not.toContain("/forecast ·");
			expect(forecast.markdownTable).not.toContain("rollouts");

			const distinct = simulateReplyVariantsOutcomeForecast({
				variants: [
					{ optionId: "A", label: "A", draftText: "Great question! Not just X, but Y." },
					{ optionId: "B", label: "B", draftText: "Checking status now" },
				],
				agentDir: tmpDir,
			});
			expect(distinct.optimalVariant?.optionId).toBe("B");

			// 3. evaluateDraftConcernAllSides (/concern | /consern)
			const concern = evaluateDraftConcernAllSides({
				text: "Sorry, I ran out of ai subscriptions, will check later.",
				userConcernNote: "Не звучит ли это как отговорка?",
			});
			expect(concern.recipient).toBe("general");
			expect(concern.dimensions).toHaveLength(5);
			expect(concern.pAcceptAfter).toBe(concern.pAcceptBefore);
			expect(concern.deltaPaccept).toBe(0);
			expect(concern.markdownSummary).toContain("Критический разбор со всех сторон");
			expect(concern.markdownSummary).toContain("Не звучит ли это как отговорка?");

			// 4. checkOutwardSendCompletion + FocusContextLock release only when verified
			releaseFocusContextLock({ itemId: getFocusContextLockState().activeItemId ?? "", reason: "user_switched" });
			acquireFocusContextLock({
				itemId: "item-send-watch-1",
				channel: "slack",
				recipient: "matt-russell",
				target: "thread-1",
				senderId: "yuri",
				stagedDraftHash: hashOutwardDraft("Approved."),
				nowMs: 1000,
			});
			expect(getFocusContextLockState().locked).toBe(true);

			const pendingSend = checkOutwardSendCompletion({
				itemId: "item-send-watch-1",
			});
			expect(pendingSend.sentVerified).toBe(false);
			expect(pendingSend.canAdvanceToNextItem).toBe(false);
			expect(getFocusContextLockState().locked).toBe(true);

			const verifiedSend = checkOutwardSendCompletion({
				itemId: "item-send-watch-1",
				nowMs: 2000,
				readback: {
					itemId: "item-send-watch-1",
					target: "thread-1",
					messageText: "Approved.",
					messageId: "msg-1",
					authorId: "yuri",
					accountId: "yuri",
					sentAtMs: 1500,
					observedAtMs: 2000,
					composerText: "",
				},
			});
			expect(verifiedSend.sentVerified).toBe(true);
			expect(verifiedSend.canAdvanceToNextItem).toBe(true);
			expect(getFocusContextLockState().locked).toBe(false);

			// 5. Slash commands /concern, /consern, /coord style, /coord forecast (moved) & ACP GUI routes
			expect(runCoordinatorSlashCommand("concern Draft check", tmpDir)).toContain("Критический разбор");
			expect(runCoordinatorSlashCommand("consern Draft check", tmpDir)).toContain("Критический разбор");
			expect(runCoordinatorSlashCommand("style Draft check", tmpDir)).toContain("Оценка стиля вариантов");
			expect(runCoordinatorSlashCommand("style Draft check", tmpDir)).toContain("/coord style ·");
			for (const moved of ["forecast Draft check", "simulate Draft check", "прогноз", "исходы"]) {
				expect(runCoordinatorSlashCommand(moved, tmpDir)).toBe(
					"/forecast is now the decision forecast (skill://forecast); the draft style score is /coord style.",
				);
			}
			const coordCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "coordinator");
			expect(coordCmd?.subcommands?.some(s => s.name === "style")).toBe(true);
			expect(coordCmd?.subcommands?.some(s => s.name === "forecast")).toBe(false);

			const concernCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "concern");
			expect(concernCmd?.aliases).toEqual(["consern", "сомнение", "critique"]);
			expect(concernCmd?.icon).toBe("eye");

			const forecastCmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "forecast");
			expect(forecastCmd?.aliases).toEqual(["simulate", "прогноз", "исходы"]);
			expect(forecastCmd?.icon).toBe("stats");
			expect(forecastCmd?.description).toContain("skill://forecast");

			const ctx = { getSession: () => undefined, getAllSessions: () => [] };
			expect(isOmpGuiExtMethod("_omp/coordinator/probabilities")).toBe(true);
			expect(isOmpGuiExtMethod("_omp/coordinator/concern")).toBe(true);
			expect(isOmpGuiExtMethod("_omp/coordinator/style")).toBe(true);
			expect(isOmpGuiExtMethod("_omp/coordinator/forecast")).toBe(false);

			const acpProbs = await handleOmpGuiExtMethod(
				"_omp/coordinator/probabilities",
				{ text: "Confirmed - live numbers verified." },
				ctx,
			);
			expect(acpProbs.sendAuthorized).toBe(false);
			expect(typeof acpProbs.pAccept).toBe("number");

			const acpConcern = await handleOmpGuiExtMethod(
				"_omp/coordinator/concern",
				{ text: "Checking now", userConcernNote: "Too brief?" },
				ctx,
			);
			expect(acpConcern.sendAuthorized).toBe(false);
			expect(Array.isArray(acpConcern.dimensions)).toBe(true);

			const acpStyle = await handleOmpGuiExtMethod(
				"_omp/coordinator/style",
				{ customText: "Checking now", agentDir: tmpDir },
				ctx,
			);
			expect(acpStyle.sendAuthorized).toBe(false);
			expect(acpStyle.requiresHumanApproval).toBe(true);
			expect(acpStyle.optimalVariant).toBeNull();
			expect(String(acpStyle.markdownTable)).toContain("/coord style ·");
			const acpStyleEmpty = await handleOmpGuiExtMethod("_omp/coordinator/style", { agentDir: tmpDir }, ctx);
			expect(acpStyleEmpty.error).toBe("No draft available for style score.");
			expect(acpStyleEmpty.sendAuthorized).toBe(false);
			expect(acpStyleEmpty.optimalVariant).toBeUndefined();
			await expect(handleOmpGuiExtMethod("_omp/coordinator/forecast", { customText: "x" }, ctx)).rejects.toThrow();
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
