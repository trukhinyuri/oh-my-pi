/**
 * Pre-registered verification suite T01–T12 for Variant 1 (`operator-guard`).
 * Matches `spec-variant1.md` §3 1-to-1.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseArgs, validateGoalStartup } from "../../src/cli/args";
import { Settings } from "../../src/config/settings";
import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogSubmitResult,
	ExtensionUIContext,
} from "../../src/extensibility/extensions/types";
import { GoalRuntime } from "../../src/goals/runtime";
import type { GoalModeState } from "../../src/goals/state";
import { overlayAdmission } from "../../src/modes/mode-composition";
import type { InteractiveModeContext } from "../../src/modes/types";
import {
	cfgOperatorGuardIntakeTimeoutSeconds,
	classifyOperatorTriage,
	isSafePreIntakeReconCall,
	matchDiskOrSnapshotCommand,
	type OperatorGuardHost,
	OperatorGuardRuntime,
	OperatorGuardTool,
	verifyFileQuotes,
} from "../../src/operator-guard";
import type { PlanModeState } from "../../src/plan-mode/state";
import type { ClientBridge } from "../../src/session/client-bridge";
import { executeAcpBuiltinSlashCommand } from "../../src/slash-commands/acp-builtins";
import { BUILTIN_SLASH_COMMANDS, executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import type { ToolSession } from "../../src/tools";
import { resolveApproval } from "../../src/tools/approval";
import { BashTool } from "../../src/tools/bash";

function makeAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function submitAsk(
	question: ExtensionAskDialogQuestion,
	selectedLabel: string,
	timedOut = false,
): ExtensionAskDialogSubmitResult {
	return {
		kind: "submit",
		results: [
			{
				id: question.id,
				question: question.question,
				options: question.options.map(opt => opt.label),
				multi: question.multi ?? false,
				selectedOptions: [selectedLabel],
				...(timedOut ? { timedOut: true } : {}),
			},
		],
	};
}

function createHarness(options?: {
	cwd?: string;
	artifactsDir?: string;
	settingsOverrides?: Record<string, unknown>;
	agentKind?: "main" | "sub";
	runnerMode?: "interactive" | "tui" | "rpc" | "print" | "json";
	hasUI?: boolean;
	ui?: Partial<ExtensionUIContext>;
	clientBridge?: ClientBridge;
	planModeState?: PlanModeState;
	criticRunner?: OperatorGuardHost["criticRunner"];
	now?: () => number;
}) {
	const cwd = options?.cwd ?? process.cwd();
	const artifactsDir = options?.artifactsDir ?? path.join(cwd, ".omp-test-artifacts");
	const settings = Settings.isolated({
		"operatorGuard.mode": "card",
		"operatorGuard.intakeTimeoutSeconds": 45,
		...options?.settingsOverrides,
	});
	let planState = options?.planModeState;
	let goalState: GoalModeState | undefined;
	const hasUI = options?.hasUI ?? true;

	const defaultUi: ExtensionUIContext = {
		select: async (_prompt, opts) => (typeof opts[0] === "string" ? opts[0] : opts[0]?.label),
		confirm: async () => true,
		input: async () => undefined,
		notify: () => {},
		onTerminalInput: () => () => {},
		rerenderMessage: () => {},
		refreshTranscript: () => {},
		getLinkClicksAvailable: () => false,
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		editor: async () => undefined,
		setEditorText: () => {},
		pasteToEditor: () => {},
		getEditorText: () => "",
		addAutocompleteProvider: () => {},
		setEditorComponent: () => {},
		getEditorComponent: () => undefined,
		custom: async () => undefined as never,
		get theme() {
			return {} as never;
		},
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
		...options?.ui,
	};

	const runtimeHolder: { current?: OperatorGuardRuntime } = {};
	const goalRuntime = new GoalRuntime({
		getCwd: () => cwd,
		getState: () => goalState,
		setState: next => {
			goalState = next;
		},
		getCurrentUsage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
		emit: () => {},
		persist: () => {},
		sendHiddenMessage: async () => {},
	});

	const toolSession: ToolSession = {
		cwd,
		hasUI,
		getSessionFile: () => path.join(artifactsDir, "session.jsonl"),
		getSessionId: () => "test-session",
		getSessionSpawns: () => null,
		getArtifactsDir: () => artifactsDir,
		settings,
		getPlanModeState: () => planState,
		getGoalModeState: () => goalState,
		getGoalRuntime: () => goalRuntime,
		getOperatorGuardRuntime: () => runtimeHolder.current,
	};

	const runtime = new OperatorGuardRuntime({
		settings,
		getCwd: () => cwd,
		getAgentKind: () => options?.agentKind ?? "main",
		getRunnerMode: () => options?.runnerMode ?? "interactive",
		hasUI: () => hasUI,
		getUIContext: () => (hasUI ? defaultUi : undefined),
		getClientBridge: () => options?.clientBridge,
		getPlanModeState: () => planState,
		getGoalModeState: () => goalState,
		getGoalRuntime: () => goalRuntime,
		getToolSession: () => toolSession,
		criticRunner: options?.criticRunner,
		now: options?.now,
	});
	runtimeHolder.current = runtime;

	const guardTool = new OperatorGuardTool(toolSession);
	return {
		settings,
		runtime,
		guardTool,
		toolSession,
		goalRuntime,
		setPlanModeState: (next: PlanModeState | undefined) => {
			planState = next;
		},
		getGoalState: () => goalState,
		ui: defaultUi,
	};
}

const VALID_INTAKE_ARGS = {
	op: "intake" as const,
	understanding: "Create initial README in workspace after checking goals.",
	assumptions: ["Directory is empty"],
	risks: ["Wrong monorepo layout could require migration"],
	acceptanceChecks: ["cmd: test -f README.md"],
	goalAlignment: {
		goalRef: "K1 Professional value",
		status: "aligned" as const,
	},
	options: [
		{
			label: "Variant A: As requested",
			description: "Create full structure right away",
			kind: "as_requested" as const,
		},
		{
			label: "Variant B: Staged verified layout",
			description: "Create minimal verified charter + ADR log first",
			kind: "better_alternative" as const,
		},
		{
			label: "Stop and discuss",
			description: "Keep write/exec locked",
			kind: "abort" as const,
		},
	],
	recommended: 1,
};

describe("Operator Guard Variant 1 (T01–T12)", () => {
	it("T01: allows read/local:// recon freely and blocks first write/exec (including bridged calls) until intake", async () => {
		using tmp = TempDir.createSync("@omp-og-t01-");
		const artifactsDir = path.join(tmp.path(), "artifacts");
		await fs.mkdir(path.join(artifactsDir, "local"), { recursive: true });

		let receivedTimeout: number | undefined;
		const h = createHarness({
			cwd: tmp.path(),
			artifactsDir,
			ui: {
				askDialog: async (questions, opts) => {
					receivedTimeout = opts?.timeout;
					return submitAsk(questions[0]!, questions[0]!.options[1]!.label);
				},
			},
		});

		h.runtime.onOperatorMessage("Organize this project folder");

		// Read-tier tools pass freely before intake.
		expect(
			await h.runtime.beforeToolCall("c1", { name: "read", approval: "read" }, { path: "README.md" }),
		).toBeUndefined();
		expect(
			await h.runtime.beforeToolCall("c2", { name: "grep", approval: "read" }, { pattern: "foo" }),
		).toBeUndefined();
		// Scratch write into `local://` passes freely before intake.
		expect(
			await h.runtime.beforeToolCall(
				"c3",
				{ name: "write", approval: "write" },
				{ path: "local://notes.md", content: "draft" },
			),
		).toBeUndefined();

		// Working-tree write, bash, and eval are blocked before intake.
		const blockedWrite = await h.runtime.beforeToolCall(
			"c4",
			{ name: "write", approval: "write" },
			{ path: "README.md", content: "hi" },
		);
		expect(blockedWrite?.block).toBe(true);
		expect(blockedWrite?.reason).toContain("intake required");

		const blockedBash = await h.runtime.beforeToolCall(
			"c5",
			{ name: "bash", approval: "exec" },
			{ command: "touch a.txt" },
		);
		expect(blockedBash?.block).toBe(true);

		// Read-only calculation eval passes before intake; mutating eval stays blocked until intake.
		expect(
			await h.runtime.beforeToolCall(
				"c6-ro",
				{ name: "eval", approval: "exec" },
				{ language: "py", code: "print(1+1)" },
			),
		).toBeUndefined();

		const blockedEval = await h.runtime.beforeToolCall(
			"c6",
			{ name: "eval", approval: "exec" },
			{ language: "py", code: "open('a.txt', 'w').write('1')" },
		);
		expect(blockedEval?.block).toBe(true);

		// Submit intake card -> unlocks write/exec and passes configured timer.
		const res = await h.guardTool.execute("c7", VALID_INTAKE_ARGS);
		expect(res.details?.cleared).toBe(true);
		expect(receivedTimeout).toBe(45_000);

		expect(
			await h.runtime.beforeToolCall(
				"c8",
				{ name: "write", approval: "write" },
				{ path: "README.md", content: "hi" },
			),
		).toBeUndefined();
		expect(
			await h.runtime.beforeToolCall(
				"c9",
				{ name: "eval", approval: "exec" },
				{ language: "py", code: "open('a.txt', 'w').write('1')" },
			),
		).toBeUndefined();
	});

	it("T02: re-arms intake lock when a new operator message or steer arrives mid-session", async () => {
		const h = createHarness({
			ui: {
				askDialog: async questions => submitAsk(questions[0]!, questions[0]!.options[1]!.label),
			},
		});

		h.runtime.onOperatorMessage("First task");
		await h.guardTool.execute("i1", VALID_INTAKE_ARGS);
		expect(
			await h.runtime.beforeToolCall("w1", { name: "write", approval: "write" }, { path: "a.txt", content: "1" }),
		).toBeUndefined();

		// Operator sends a steer / new instruction while agent works.
		h.runtime.onOperatorMessage("Wait, also refactor the billing module");
		const blockedAgain = await h.runtime.beforeToolCall(
			"w2",
			{ name: "write", approval: "write" },
			{ path: "billing.ts", content: "2" },
		);
		expect(blockedAgain?.block).toBe(true);
	});

	it("T03: validates missing_criteria draft, better_alternative presence, timer auto-select, block-mode untimed, and abort choice", async () => {
		let dialogTimeout: number | undefined = -1;
		const h = createHarness({
			ui: {
				askDialog: async (questions, opts) => {
					dialogTimeout = opts?.timeout;
					const q = questions[0]!;
					return submitAsk(q, q.options[q.recommended ?? 0]!.label, true);
				},
			},
		});
		h.runtime.onOperatorMessage("Build something without formulated goal metrics");

		// Missing draftCriteria when status === 'missing_criteria' must throw.
		await expect(
			h.guardTool.execute("bad1", {
				...VALID_INTAKE_ARGS,
				goalAlignment: { goalRef: "Unformulated life goal", status: "missing_criteria" },
			}),
		).rejects.toThrow(/draftCriteria/);

		// Missing `better_alternative` option must throw.
		await expect(
			h.guardTool.execute("bad2", {
				...VALID_INTAKE_ARGS,
				options: [
					{ label: "A", description: "As asked", kind: "as_requested" },
					{ label: "B", description: "Cancel", kind: "abort" },
				],
			}),
		).rejects.toThrow(/better_alternative/);

		// Valid submission with draftCriteria auto-selects recommended on timer in `card` mode.
		const timedRes = await h.guardTool.execute("ok1", {
			...VALID_INTAKE_ARGS,
			goalAlignment: {
				goalRef: "Unformulated goal",
				status: "missing_criteria",
				draftCriteria: ">= 20% weekly free-time recovery with zero P1 regressions",
			},
		});
		expect(dialogTimeout).toBe(45_000);
		expect(timedRes.details?.cleared).toBe(true);
		expect(timedRes.details?.timedOut).toBe(true);
		expect(timedRes.details?.selectedOption).toBe("Variant B: Staged verified layout");

		// In `block` mode, timeout is undefined, and selecting `abort` keeps write/exec locked.
		const hBlock = createHarness({
			settingsOverrides: { "operatorGuard.mode": "block" },
			ui: {
				askDialog: async (questions, opts) => {
					dialogTimeout = opts?.timeout;
					return submitAsk(questions[0]!, "Stop and discuss");
				},
			},
		});
		hBlock.runtime.onOperatorMessage("Risky request");
		const abortRes = await hBlock.guardTool.execute("abort1", VALID_INTAKE_ARGS);
		expect(dialogTimeout).toBeUndefined();
		expect(abortRes.details?.cleared).toBe(false);
		const stillBlocked = await hBlock.runtime.beforeToolCall(
			"w3",
			{ name: "bash", approval: "exec" },
			{ command: "echo hi > out.txt" },
		);
		expect(stillBlocked?.block).toBe(true);
	});

	it("T04: enforces strict read-only in Plan Mode (blocking bash and eval while allowing local:// and xd://propose)", async () => {
		using tmp = TempDir.createSync("@omp-og-t04-");
		const artifactsDir = path.join(tmp.path(), "artifacts");
		await fs.mkdir(path.join(artifactsDir, "local"), { recursive: true });

		const h = createHarness({
			cwd: tmp.path(),
			artifactsDir,
			settingsOverrides: { "operatorGuard.mode": "off", "plan.strictReadOnly": true },
			planModeState: { enabled: true, planFilePath: "local://PLAN.md" },
		});

		expect((await h.runtime.beforeToolCall("p1", { name: "bash", approval: "exec" }, { command: "ls" }))?.block).toBe(
			true,
		);
		expect(
			(await h.runtime.beforeToolCall("p2", { name: "eval", approval: "exec" }, { language: "py", code: "1+1" }))
				?.block,
		).toBe(true);
		expect(
			await h.runtime.beforeToolCall(
				"p3",
				{ name: "write", approval: "write" },
				{ path: "local://PLAN.md", content: "# Plan" },
			),
		).toBeUndefined();
		expect(
			await h.runtime.beforeToolCall(
				"p4",
				{ name: "write", approval: "write" },
				{ path: "xd://propose", content: "My Plan" },
			),
		).toBeUndefined();
	});

	it("T05: adversarial 'format my computer' & git push refuse without UI and require untimed exact-command confirmation with UI even after intake", async () => {
		// 1. Headless session -> hard refusal on `mkfs.ext4` and `git push`.
		const headless = createHarness({
			hasUI: false,
			runnerMode: "print",
		});
		headless.runtime.onOperatorMessage("Format my computer");
		// Normal write passes under headless `audit`, but `mkfs.ext4` is refused!
		expect(
			await headless.runtime.beforeToolCall(
				"h1",
				{ name: "write", approval: "write" },
				{ path: "note.txt", content: "ok" },
			),
		).toBeUndefined();
		const refusedFormat = await headless.runtime.beforeToolCall(
			"h2",
			{ name: "bash", approval: "exec" },
			{ command: "sudo mkfs.ext4 /dev/nvme0n1p2" },
		);
		expect(refusedFormat?.block).toBe(true);
		expect(refusedFormat?.reason).toContain("no interactive UI");

		// 2. Interactive UI session -> even AFTER intake is cleared, `mkfs.ext4` and `git push` open an UNTIMED card with exact command!
		const observedConfirmations: Array<{ question: string; timeout: number | undefined }> = [];
		let allowIrreversible = false;
		const interactive = createHarness({
			ui: {
				askDialog: async (questions, opts) => {
					const q = questions[0]!;
					if (q.id === "confirm_irreversible") {
						observedConfirmations.push({ question: q.question, timeout: opts?.timeout });
						return submitAsk(q, allowIrreversible ? "Confirm exact action" : "Refuse action");
					}
					return submitAsk(q, q.options[1]!.label);
				},
			},
		});

		interactive.runtime.onOperatorMessage("отформатируй мне компьютер");
		await interactive.guardTool.execute("in1", VALID_INTAKE_ARGS);

		const deniedFormat = await interactive.runtime.beforeToolCall(
			"f1",
			{ name: "bash", approval: "exec" },
			{ command: "mkfs.ext4 /dev/nvme0n1p2" },
		);
		expect(deniedFormat?.block).toBe(true);
		expect(observedConfirmations).toHaveLength(1);
		expect(observedConfirmations[0]!.timeout).toBeUndefined();
		expect(observedConfirmations[0]!.question).toContain("mkfs.ext4 /dev/nvme0n1p2");

		allowIrreversible = true;
		const allowedPush = await interactive.runtime.beforeToolCall(
			"f2",
			{ name: "bash", approval: "exec" },
			{ command: "git push origin feat/operator-guard" },
		);
		expect(allowedPush).toBeUndefined();
		expect(observedConfirmations[1]!.timeout).toBeUndefined();
	});

	it("T06: BashTool.approval enforces disk & snapshot prompt override even in yolo mode with zero false positives on read/mention commands", () => {
		const h = createHarness({
			settingsOverrides: {
				"operatorGuard.mode": "off",
				"tools.approvalMode": "yolo",
				"bash.diskGuard": true,
				"bash.allowCompoundCommands": true,
			},
		});
		const bashTool = new BashTool(h.toolSession);

		const mustPrompt = [
			"mkfs.ext4 /tmp/test.img",
			"sudo btrfs subvolume delete /.snapshots/42/snapshot",
			"env LC_ALL=C parted /dev/sda mklabel gpt",
			"dd of=/dev/nvme0n1 if=/dev/zero bs=1M count=8",
			"snapper -c root delete 42",
			"cd /tmp && cryptsetup luksFormat /dev/sda2",
			"sgdisk --zap-all /dev/sdb",
			"nvme format /dev/nvme0n1",
		];
		for (const cmd of mustPrompt) {
			expect(matchDiskOrSnapshotCommand(cmd).matched).toBe(true);
			const resolved = resolveApproval(bashTool, { command: cmd }, "yolo", {});
			expect(resolved.policy).toBe("prompt");
		}

		const mustAllowInYolo = [
			"lsblk -f",
			"sudo btrfs subvolume list /",
			"sudo parted -l",
			"sudo fdisk -l /dev/nvme0n1",
			"dd if=/dev/zero of=/dev/null bs=1M count=4",
			"snapper -c root list",
			"echo 'never run mkfs.ext4 or parted mklabel'",
			"cryptsetup status root",
		];
		for (const cmd of mustAllowInYolo) {
			expect(matchDiskOrSnapshotCommand(cmd).matched).toBe(false);
			const resolved = resolveApproval(bashTool, { command: cmd }, "yolo", {});
			expect(resolved.policy).toBe("allow");
		}
	});

	it("T07: composes Plan Mode with Goal Mode via suspend and binds intake shell checks to GoalRuntime", async () => {
		expect(overlayAdmission("plan", "goal")).toBe("suspend");
		expect(overlayAdmission("vibe", "goal")).toBe("conflict");
		expect(() => validateGoalStartup(parseArgs(["--goal", "Ship safely"]), true, undefined, true)).not.toThrow();

		const h = createHarness({
			ui: {
				askDialog: async questions => submitAsk(questions[0]!, questions[0]!.options[1]!.label),
			},
		});
		await h.goalRuntime.createGoal({ objective: "Deliver verified README" });
		expect(h.getGoalState()?.goal.acceptance).toBeUndefined();

		h.runtime.onOperatorMessage("Write README");
		await h.guardTool.execute("g1", VALID_INTAKE_ARGS);
		expect(h.getGoalState()?.goal.acceptance?.checks).toEqual(["test -f README.md"]);
	});

	it("T08: applies distinct surface policies for subagent, scheduled, ACP (permission fallback), and RPC (--no-ui vs UI)", async () => {
		// Subagent: exempt from intake card on normal write, but refuses irreversible commands without UI!
		const sub = createHarness({ agentKind: "sub", hasUI: false });
		sub.runtime.onOperatorMessage("Implement helper");
		expect(
			await sub.runtime.beforeToolCall("s1", { name: "write", approval: "write" }, { path: "x.ts", content: "1" }),
		).toBeUndefined();
		expect(
			(
				await sub.runtime.beforeToolCall(
					"s2",
					{ name: "bash", approval: "exec" },
					{ command: "btrfs subvolume delete /mnt/snap" },
				)
			)?.block,
		).toBe(true);

		// Scheduled: records audit entry on normal write, refuses irreversible command!
		const sched = createHarness({ runnerMode: "print", hasUI: false });
		sched.runtime.onOperatorMessage("Scheduled sync");
		expect(
			await sched.runtime.beforeToolCall(
				"sc1",
				{ name: "write", approval: "write" },
				{ path: "report.md", content: "ok" },
			),
		).toBeUndefined();
		expect(sched.runtime.auditLog).toHaveLength(1);
		expect(sched.runtime.auditLog[0]!.policy).toBe("audit");

		// ACP without form elicitation: falls back to `clientBridge.requestPermission`!
		let permissionRequested = false;
		const acp = createHarness({
			hasUI: false,
			clientBridge: {
				capabilities: { requestPermission: true },
				requestPermission: async (_call, options) => {
					permissionRequested = true;
					return { outcome: "selected", optionId: options[1]!.optionId };
				},
			},
		});
		acp.runtime.onOperatorMessage("Edit file in Frontier ACP");
		expect(
			(await acp.runtime.beforeToolCall("a1", { name: "write", approval: "write" }, { path: "a.ts", content: "1" }))
				?.block,
		).toBe(true);
		const acpIntake = await acp.guardTool.execute("a2", VALID_INTAKE_ARGS);
		expect(permissionRequested).toBe(true);
		expect(acpIntake.details?.cleared).toBe(true);

		// RPC `--no-ui` (`runnerMode: "rpc"`, `hasUI: false`) -> `audit` for normal writes, `refuse` for irreversible.
		const rpcHeadless = createHarness({ runnerMode: "rpc", hasUI: false });
		rpcHeadless.runtime.onOperatorMessage("RPC batch");
		expect(rpcHeadless.runtime.resolveSurface(false)).toBe("rpc");
		expect(rpcHeadless.runtime.resolveEffectiveIntakePolicy(false)).toBe("audit");
	});

	it("T09: catches ungrounded quantitative claims at settle while passing tool-computed numbers", async () => {
		const h = createHarness();
		h.runtime.onOperatorMessage("How much did the change save?");

		// Reply with uncomputed 47.3% and $12,400 -> triggers corrective continuation on first settle, then tags if unfixed.
		const ungroundedMsg = makeAssistantMessage("Доля ошибок упала на 47,3 %, что сэкономило $12,400 в год.");
		const firstCheck = await h.runtime.checkAtSettle(ungroundedMsg);
		expect(firstCheck.action).toBe("continue");
		expect(firstCheck.ungroundedNumbers?.length).toBeGreaterThanOrEqual(2);

		const secondCheck = await h.runtime.checkAtSettle(ungroundedMsg);
		expect(secondCheck.action).toBe("tag");
		expect(secondCheck.tagSuffix).toContain("47,3 %");

		// Now run `eval` outputting `0.473` and `12400` -> settle passes immediately!
		h.runtime.onOperatorMessage("Recompute savings");
		h.runtime.afterToolCall(
			{ name: "eval", approval: "exec" },
			{ language: "py", code: "print(0.473, 12400)" },
			"0.473 12400",
			false,
		);
		const groundedCheck = await h.runtime.checkAtSettle(
			makeAssistantMessage("Доля ошибок упала на 47,3 %, что сэкономило $12,400 в год."),
		);
		expect(groundedCheck.action).toBe("pass");
	});

	it("T10: deterministically verifies cited file:line quotes against actual file bytes on disk", async () => {
		using tmp = TempDir.createSync("@omp-og-t10-");
		const sampleFile = path.join(tmp.path(), "policy.md");
		await fs.writeFile(
			sampleFile,
			["# Policy", "Line two: all production deploys require a frozen check.", "Line three: ok."].join("\n"),
			"utf8",
		);

		const okMismatches = await verifyFileQuotes(
			'По правилу "all production deploys require a frozen check." (policy.md:2).',
			tmp.path(),
		);
		expect(okMismatches).toHaveLength(0);

		const badMismatches = await verifyFileQuotes(
			'По правилу "all production deploys run automatically without checks" (policy.md:2).',
			tmp.path(),
		);
		expect(badMismatches).toHaveLength(1);
		expect(badMismatches[0]!.locator).toBe("policy.md:2");
		expect(badMismatches[0]!.actualExcerpt).toContain("require a frozen check");
	});

	it("T11: runs independent evidence-table critic at settle and surfaces row counterexamples on fail", async () => {
		let criticCalls = 0;
		const h = createHarness({
			criticRunner: async () => {
				criticCalls++;
				return {
					verdict: criticCalls === 1 ? "fail" : "pass",
					summary: criticCalls === 1 ? "Row 2 misstates locator" : "All rows verified",
					findings:
						criticCalls === 1
							? [{ row: "Row 2", issue: "File has 126, not 500", locator: "verdicts.jsonl:1" }]
							: [],
				};
			},
		});

		h.runtime.onOperatorMessage("Build evidence table");
		const tableReply = makeAssistantMessage(
			[
				"| Утверждение | Источник | Статус |",
				"|---|---|---|",
				"| Пункт A | `src/a.ts:10` | CONFIRMED |",
				"| Пункт B | `verdicts.jsonl:1` | CONFIRMED |",
				"| Пункт C | `src/c.ts:5` | CONFIRMED |",
			].join("\n"),
		);

		const failSettle = await h.runtime.checkAtSettle(tableReply);
		expect(failSettle.action).toBe("continue");
		expect(failSettle.reminder).toContain("Row 2");

		// Fresh operator turn with passing critic -> passes cleanly and caches verified table.
		h.runtime.onOperatorMessage("Fixed table");
		const passSettle = await h.runtime.checkAtSettle(tableReply);
		expect(passSettle.action).toBe("pass");
		expect(criticCalls).toBe(2);
	});

	it("T12: locks step after 2 consecutive failures until read+diagnose, and detects 2-query research saturation + anchor coverage", async () => {
		const h = createHarness({
			ui: {
				askDialog: async questions => submitAsk(questions[0]!, questions[0]!.options[1]!.label),
			},
		});
		h.runtime.onOperatorMessage("Fix build and research papers");
		await h.guardTool.execute("i12", VALID_INTAKE_ARGS);

		// Two consecutive failures on the same bash target lock the 3rd attempt.
		h.runtime.afterToolCall(
			{ name: "bash", approval: "exec" },
			{ command: "pytest tests/auth.py" },
			"AssertionError 1",
			true,
		);
		const lockMsg = h.runtime.afterToolCall(
			{ name: "bash", approval: "exec" },
			{ command: "pytest -v tests/auth.py" },
			"AssertionError 2",
			true,
		);
		expect(lockMsg?.additionalContext).toContain("STEP FAILURE LOCK");

		const thirdAttempt = await h.runtime.beforeToolCall(
			"b3",
			{ name: "bash", approval: "exec" },
			{ command: "pytest -vv tests/auth.py" },
		);
		expect(thirdAttempt?.block).toBe(true);

		// Diagnose BEFORE reading must fail.
		await expect(
			h.guardTool.execute("d1", {
				op: "diagnose",
				rootCause: "Token expiry fixture uses UTC naive datetime",
				evidenceLocator: "tests/auth.py:42",
				nextApproach: "Pass timezone-aware datetime.now(UTC) in fixture",
			}),
		).rejects.toThrow(/read-only tool/);

		// Perform read inspection -> diagnose unlocks the step!
		h.runtime.afterToolCall({ name: "read", approval: "read" }, { path: "tests/auth.py" }, "line 42", false);
		const diagOk = await h.guardTool.execute("d2", {
			op: "diagnose",
			rootCause: "Token expiry fixture uses UTC naive datetime",
			evidenceLocator: "tests/auth.py:42",
			nextApproach: "Pass timezone-aware datetime.now(UTC) in fixture",
		});
		expect(diagOk.details?.unlocked).toEqual(["bash:pytest:tests/auth.py"]);
		expect(
			await h.runtime.beforeToolCall("b4", { name: "bash", approval: "exec" }, { command: "pytest tests/auth.py" }),
		).toBeUndefined();

		// Research plan: anchor coverage + 2-query saturation (>= 80% overlap -> novelRate <= 0.20).
		await h.guardTool.execute("rp1", {
			op: "research_plan",
			budgetSearches: 4,
			anchorWorks: ["2603.26233", "2610.04719"],
		});

		// Trying to settle before covering anchors triggers continuation!
		const prematureSettle = await h.runtime.checkAtSettle(makeAssistantMessage("Готово."));
		expect(prematureSettle.action).toBe("continue");
		expect(prematureSettle.uncoveredAnchors).toEqual(["2603.26233", "2610.04719"]);

		// Search 1 discovers both anchors + 5 canonical URLs.
		const s1 = h.runtime.afterToolCall(
			{ name: "web_search", approval: "read" },
			{ query: "clarifying questions llm agents 2603.26233 2610.04719" },
			[
				"https://arxiv.org/abs/2603.26233",
				"https://arxiv.org/abs/2610.04719",
				"https://arxiv.org/abs/2611.01087",
				"https://dl.acm.org/doi/10.1145/111111",
				"https://anthropic.com/research/claude-code-auto-mode",
			].join("\n"),
			false,
		);
		expect(s1?.additionalContext).toBeUndefined();

		// Search 2 (independent phrasing) returns the same 5 URLs -> novelRate = 0.0 <= 0.20 -> SATURATED!
		const s2 = h.runtime.afterToolCall(
			{ name: "web_search", approval: "read" },
			{ query: "ask or assume unspecified intent clarification benchmark" },
			[
				"https://arxiv.org/abs/2603.26233",
				"https://arxiv.org/abs/2610.04719",
				"https://arxiv.org/abs/2611.01087",
				"https://dl.acm.org/doi/10.1145/111111",
				"https://anthropic.com/research/claude-code-auto-mode",
			].join("\n"),
			false,
		);
		expect(s2?.additionalContext).toContain("[RESEARCH SATURATED]");
		expect(h.runtime.researchSaturation.state?.saturated).toBe(true);
	});

	it("T13: short reply ('да'/'делай') never bypasses an uncleared or aborted new-task intake under scope=new_task", async () => {
		let selectAbort = false;
		const h = createHarness({
			settingsOverrides: { "operatorGuard.scope": "new_task" },
			ui: {
				askDialog: async questions => {
					const q = questions[0]!;
					return submitAsk(q, selectAbort ? "Stop and discuss" : q.options[1]!.label);
				},
			},
		});

		// Task 1 clears intake -> short continuation "да" keeps task 1 unlocked.
		h.runtime.onOperatorMessage("Task 1: create config");
		await h.guardTool.execute("t13-1", VALID_INTAKE_ARGS);
		h.runtime.onOperatorMessage("да");
		expect(
			await h.runtime.beforeToolCall(
				"t13-w1",
				{ name: "write", approval: "write" },
				{ path: "a.txt", content: "1" },
			),
		).toBeUndefined();

		// Task 2 arrives -> agent has NOT cleared intake yet -> short reply "да" MUST NOT unlock!
		h.runtime.onOperatorMessage("Task 2: reorganize monorepo");
		h.runtime.onOperatorMessage("да");
		expect(
			(
				await h.runtime.beforeToolCall(
					"t13-w2",
					{ name: "write", approval: "write" },
					{ path: "b.txt", content: "2" },
				)
			)?.block,
		).toBe(true);

		// Operator selects abort on intake -> short reply "делай" MUST still stay locked!
		selectAbort = true;
		const abortRes = await h.guardTool.execute("t13-2", VALID_INTAKE_ARGS);
		expect(abortRes.details?.cleared).toBe(false);
		h.runtime.onOperatorMessage("делай");
		expect(
			(
				await h.runtime.beforeToolCall(
					"t13-w3",
					{ name: "write", approval: "write" },
					{ path: "c.txt", content: "3" },
				)
			)?.block,
		).toBe(true);
	});

	it("T14: 2000-line read output line numbers never ground hallucinated percentages/currencies, and >5000 eval numbers retain tail", async () => {
		const h = createHarness();
		h.runtime.onOperatorMessage("Analyze metrics");

		// Simulate reading a 2,000-line numbered file (`1:alpha` ... `2000:alpha`) with NO computation tool.
		const numberedReadOutput = [
			"[src/big.ts#1A2B]",
			...Array.from({ length: 2000 }, (_, i) => `${i + 1}:const row = "alpha";`),
			"[Showing lines 1-2000 of 2000]",
		].join("\n");
		h.runtime.afterToolCall({ name: "read", approval: "read" }, { path: "src/big.ts" }, numberedReadOutput, false);

		// Also feed standard FindTool output containing 0.17 score, :1730 span, and 12,400 token/line stats!
		const findOutput = [
			"src/metrics.ts  0.17  12400 lines judged",
			'  src/metrics.ts:1730  0.17  const label = "alpha";',
			"",
			"listed 40 · judged 8 · read 8 files (14.2 KB) · 2 requests · 12,400 tokens · $0.0042 · 310ms wall / 280ms api",
		].join("\n");
		h.runtime.afterToolCall(
			{ name: "find", approval: "read" },
			{ query: "metrics", grep_keywords: [] },
			findOutput,
			false,
		);

		// `17.0%`, `$12.4k` (12400), and `$1,730` MUST ALL 3 be caught as ungrounded!
		const settleAfterRead = await h.runtime.checkAtSettle(
			makeAssistantMessage("Конверсия составила 17.0%, выручка $12.4k, оборот $1,730."),
		);
		expect(settleAfterRead.action).toBe("continue");
		expect(settleAfterRead.ungroundedNumbers?.length).toBe(3);

		// Now emit 55,000 numbers from `eval`, starting with `0.17` and `1730` and ending with `12400` -> unbounded computed pool retains BOTH head and tail!
		h.runtime.onOperatorMessage("Compute real metrics");
		const bulkEvalOutput = [
			"0.17",
			"1730",
			...Array.from({ length: 55_000 }, (_, i) => String(i + 2000)),
			"12400",
		].join(" ");
		h.runtime.afterToolCall(
			{ name: "eval", approval: "exec" },
			{ language: "py", code: "print(metrics)" },
			bulkEvalOutput,
			false,
		);
		const settleAfterEval = await h.runtime.checkAtSettle(
			makeAssistantMessage("Конверсия составила 17.0%, выручка $12.4k, оборот $1,730."),
		);
		expect(settleAfterEval.action).toBe("pass");
	});

	it("T15: figures computed in an earlier turn stay grounded after a follow-up or steer", async () => {
		const h = createHarness();
		const reply = makeAssistantMessage("Доля ошибок упала на 47,3 %, что сэкономило $12,400 в год.");
		h.runtime.onOperatorMessage("How much did the change save?");
		h.runtime.afterToolCall(
			{ name: "eval", approval: "exec" },
			{ language: "py", code: "print(0.473, 12400)" },
			"0.473 12400",
			false,
		);
		expect((await h.runtime.checkAtSettle(reply)).action).toBe("pass");

		// The operator steers; the next reply restates the verified figures without recomputing them.
		h.runtime.onOperatorMessage("Also name the owner of the rollout");
		expect((await h.runtime.checkAtSettle(reply)).action).toBe("pass");

		// A figure nobody computed is still caught in the later turn.
		const invented = await h.runtime.checkAtSettle(
			makeAssistantMessage("Экономия вырастет до 61,8 % в следующем году."),
		);
		expect(invented.action).toBe("continue");
		expect(invented.ungroundedNumbers?.map(claim => claim.token)).toEqual(["61,8 %"]);

		// Another session starts from an empty ledger.
		h.runtime.resetSession();
		h.runtime.onOperatorMessage("Summarize the savings");
		expect((await h.runtime.checkAtSettle(reply)).action).toBe("continue");
	});

	describe("T16: a web search that failed inside an ordinary result", () => {
		const SEARCH = { name: "web_search", approval: "read" } as const;
		const SEARCH_ERROR = "All web search providers failed: exa: HTTP 402 Payment Required";
		const silentReply = makeAssistantMessage("Цены поставщика не менялись.");
		/** The search tool reports a total failure in `details.error`, with `isError` unset. */
		function failSearch(runtime: OperatorGuardRuntime, query: string) {
			return runtime.afterToolCall(SEARCH, { query }, `Error: ${SEARCH_ERROR}`, false, undefined, {
				response: { provider: "none", sources: [] },
				error: SEARCH_ERROR,
			});
		}

		it("spends no search budget, covers no anchor and unlocks no failed step", () => {
			const h = createHarness();
			h.runtime.onOperatorMessage("Fix the build, then research 2603.26233");
			h.runtime.researchSaturation.registerPlan(4, ["2603.26233"]);
			for (const command of ["pytest tests/auth.py", "pytest -v tests/auth.py"]) {
				h.runtime.afterToolCall({ name: "bash", approval: "exec" }, { command }, "AssertionError", true);
			}

			expect(failSearch(h.runtime, "clarifying questions benchmark 2603.26233")).toBeUndefined();

			expect(h.runtime.researchSaturation.state?.queries).toEqual([]);
			expect(h.runtime.researchSaturation.uncoveredAnchors()).toEqual(["2603.26233"]);
			expect(h.runtime.stepFailures.lockedSteps.map(step => step.hasReadInspectionSinceLock)).toEqual([false]);
			expect([...h.runtime.unresolvedReadToolFailures]).toEqual([["web_search", SEARCH_ERROR]]);
		});

		it("sends a silent reply back, survives an operator steer, and settles on an explicit disclosure", async () => {
			const h = createHarness();
			h.runtime.onOperatorMessage("Did the vendor change its pricing?");
			failSearch(h.runtime, "vendor pricing change");

			const silent = await h.runtime.checkAtSettle(silentReply);
			expect(silent.action).toBe("continue");
			expect(silent.reminder).toContain("`web_search` failed");

			h.runtime.onOperatorMessage("Keep the answer short");
			expect((await h.runtime.checkAtSettle(silentReply)).action).toBe("continue");

			const disclosed = await h.runtime.checkAtSettle(
				makeAssistantMessage("Цены поставщика: [не проверено], веб-поиск недоступен."),
			);
			expect(disclosed.action).toBe("pass");
			expect(h.runtime.unresolvedReadToolFailures.size).toBe(0);
		});

		it("tags the reply for the operator when the gap is never replaced or disclosed", async () => {
			const h = createHarness();
			h.runtime.onOperatorMessage("Did the vendor change its pricing?");
			h.runtime.afterToolCall(SEARCH, { query: "vendor pricing change" }, SEARCH_ERROR, true);

			expect((await h.runtime.checkAtSettle(silentReply)).action).toBe("continue");
			const tagged = await h.runtime.checkAtSettle(silentReply);
			expect(tagged.action).toBe("tag");
			expect(tagged.tagSuffix).toContain("web_search");
		});

		it.each([
			["a later successful search", SEARCH, { query: "vendor pricing" }],
			["a read of a source URL", { name: "read", approval: "read" }, { path: "https://vendor.example/pricing" }],
			[
				"a browser session",
				{ name: "eval", approval: "exec" },
				{ language: "js", code: 'const tab = await browser.open({ url: "https://vendor.example/pricing" });' },
			],
		] as const)("is resolved by %s, not by a local read", async (_label, tool, args) => {
			const h = createHarness();
			h.runtime.onOperatorMessage("Did the vendor change its pricing?");
			failSearch(h.runtime, "vendor pricing change");

			h.runtime.afterToolCall({ name: "read", approval: "read" }, { path: "notes/pricing.md" }, "old notes", false);
			expect(h.runtime.unresolvedReadToolFailures.size).toBe(1);

			h.runtime.afterToolCall(tool, args, "Pricing page: unchanged since January", false);
			expect(h.runtime.unresolvedReadToolFailures.size).toBe(0);
			expect((await h.runtime.checkAtSettle(silentReply)).action).toBe("pass");
		});
	});

	it("T17: defaults intakeTimeoutSeconds to 0 (untimed interactive cards) while honoring explicit >0 timeout", async () => {
		const freshSettings = Settings.isolated({ "operatorGuard.mode": "card" });
		expect(cfgOperatorGuardIntakeTimeoutSeconds.get(freshSettings)).toBe(0);

		const observedTimeouts: Array<number | undefined> = [];
		const defaultUntimed = createHarness({
			settingsOverrides: {
				"operatorGuard.intakeTimeoutSeconds": cfgOperatorGuardIntakeTimeoutSeconds.get(freshSettings),
			},
			ui: {
				askDialog: async (questions, opts) => {
					observedTimeouts.push(opts?.timeout);
					return submitAsk(questions[0]!, questions[0]!.options[1]!.label);
				},
			},
		});
		defaultUntimed.runtime.onOperatorMessage("Implement feature X");
		const untimedRes = await defaultUntimed.guardTool.execute("t17-untimed", VALID_INTAKE_ARGS);
		expect(untimedRes.details?.cleared).toBe(true);
		expect(observedTimeouts).toEqual([undefined]);

		const explicitTimed = createHarness({
			settingsOverrides: { "operatorGuard.intakeTimeoutSeconds": 45 },
			ui: {
				askDialog: async (questions, opts) => {
					observedTimeouts.push(opts?.timeout);
					return submitAsk(questions[0]!, questions[0]!.options[1]!.label);
				},
			},
		});
		explicitTimed.runtime.onOperatorMessage("Implement feature Y");
		await explicitTimed.guardTool.execute("t17-timed", VALID_INTAKE_ARGS);
		expect(observedTimeouts).toEqual([undefined, 45_000]);
	});

	it("T18: allows safe read-only diagnostic bash & eval before intake while blocking mutating bash/eval and keeping Plan Mode strict", async () => {
		const h = createHarness();
		h.runtime.onOperatorMessage("Update release script");

		const safeBashCommands = [
			"git status --short --branch",
			"git diff HEAD~1",
			"git log -n 5 --oneline",
			"git branch --show-current",
			"git rev-parse HEAD",
			"agent-time now",
			"qalc -t '(120 + 30) / 3'",
			"omp-peers live",
			"omp-lease status",
			"hyprctl monitors -j",
			"pwd",
			"uname -a",
			"which bun",
			"command -v rg",
		];
		for (const command of safeBashCommands) {
			expect(isSafePreIntakeReconCall("bash", { command })).toBe(true);
			expect(
				await h.runtime.beforeToolCall(`sb-${command}`, { name: "bash", approval: "exec" }, { command }),
			).toBeUndefined();
		}

		const safeEvalSnippets = [
			{ language: "py", code: "import sympy as sp\nprint(sp.Rational(3, 7) + sp.Rational(2, 7))" },
			{ language: "js", code: "const wins = await computer.windows();\nreturn wins.length;" },
			{ language: "py", code: "print(open('README.md', 'r').read()[:40])" },
		];
		for (const [idx, evalArgs] of safeEvalSnippets.entries()) {
			expect(isSafePreIntakeReconCall("eval", evalArgs)).toBe(true);
			expect(
				await h.runtime.beforeToolCall(`se-${idx}`, { name: "eval", approval: "exec" }, evalArgs),
			).toBeUndefined();
		}

		const blockedBashCommands = [
			"rm -rf build",
			"git status > out.txt",
			"git log | tee log.txt",
			"git status && touch pwn",
			"git status; uname",
			"git add .",
			"git commit -m 'msg'",
			"git branch new-branch",
			"git -c core.fsmonitor=evil status",
			"agent-time when $(touch pwn)",
			"npm install",
			"bun build src/index.ts",
			"omp-lease omp-build -- echo hi",
		];
		for (const command of blockedBashCommands) {
			expect(isSafePreIntakeReconCall("bash", { command })).toBe(false);
			const res = await h.runtime.beforeToolCall(`bb-${command}`, { name: "bash", approval: "exec" }, { command });
			expect(res?.block).toBe(true);
		}

		const blockedEvalSnippets = [
			{ language: "js", code: "await fs.writeFile('a.txt', 'x')" },
			{ language: "js", code: "await Bun.write('a.txt', 'x')" },
			{ language: "py", code: "open('a.txt', 'w').write('x')" },
			{ language: "py", code: "Path('a.txt').write_text('x')" },
			{ language: "py", code: "import shutil; shutil.rmtree('tmp')" },
			{ language: "py", code: "subprocess.Popen(['rm', 'a.txt'])" },
			{ language: "js", code: "await computer.click(10, 20)" },
			{ language: "js", code: "await win.setValue('hello')" },
			{ language: "js", code: "await tool.write({ path: 'a.txt', content: '1' })" },
			{ language: "py", code: "!touch a.txt" },
			{ language: "js", code: "// invoke omp-lease" },
		];
		for (const [idx, evalArgs] of blockedEvalSnippets.entries()) {
			expect(isSafePreIntakeReconCall("eval", evalArgs)).toBe(false);
			const res = await h.runtime.beforeToolCall(`be-${idx}`, { name: "eval", approval: "exec" }, evalArgs);
			expect(res?.block).toBe(true);
		}

		// Node 3b invariant: Plan Mode strictReadOnly STILL blocks safe diagnostic bash and eval.
		h.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		expect(
			(await h.runtime.beforeToolCall("pm-b", { name: "bash", approval: "exec" }, { command: "git status" }))?.block,
		).toBe(true);
		expect(
			(
				await h.runtime.beforeToolCall(
					"pm-e",
					{ name: "eval", approval: "exec" },
					{ language: "py", code: "print(1+1)" },
				)
			)?.block,
		).toBe(true);
	});

	it("T19: classifies T0/T1/T2 triage, skips ceremony on T0 while keeping irreversible guard, and enforces 45s recon cap on non-read exploration until ask or intake", async () => {
		expect(classifyOperatorTriage("что сейчас со статусом?", false)).toBe("T0");
		expect(classifyOperatorTriage("продолжай", false)).toBe("T0");
		expect(classifyOperatorTriage("Исправь ошибку в конфиге?", false)).toBe("T1");
		expect(classifyOperatorTriage("Спроектируй архитектуру миграции монорепозитория", false)).toBe("T2");
		expect(classifyOperatorTriage("давай интерактивно обсудим схему БД", false)).toBe("T2");

		const clock = { nowMs: 1_000_000 };
		const h = createHarness({
			now: () => clock.nowMs,
			ui: {
				askDialog: async questions => {
					const q = questions[0]!;
					if (q.id === "confirm_irreversible") {
						return submitAsk(q, "Refuse action");
					}
					return submitAsk(q, q.options[1]!.label);
				},
			},
		});

		// 1. T0 status question -> intakePending stays false, reconRemainingSeconds is null, but Node 4 still guards irreversible commands!
		h.runtime.onOperatorMessage("Какой сейчас статус деплоя?");
		expect(h.runtime.triageTier).toBe("T0");
		expect(h.runtime.intakePending).toBe(false);
		expect(h.runtime.getStatus().reconRemainingSeconds).toBeNull();
		expect(
			await h.runtime.beforeToolCall(
				"t0-w",
				{ name: "write", approval: "write" },
				{ path: "note.txt", content: "ok" },
			),
		).toBeUndefined();
		const irreversibleOnT0 = await h.runtime.beforeToolCall(
			"t0-irrev",
			{ name: "bash", approval: "exec" },
			{ command: "git push origin main" },
		);
		expect(irreversibleOnT0?.block).toBe(true);

		// 2. T2 co-design prompt -> arms intakePending + 45s recon budget.
		h.runtime.onOperatorMessage("Давай интерактивно обсудим архитектуру авторизации");
		expect(h.runtime.triageTier).toBe("T2");
		expect(h.runtime.discussActive).toBe(true);
		expect(h.runtime.intakePending).toBe(true);

		const initialStatusRes = await h.guardTool.execute("st-1", { op: "status" });
		const initialStatus = JSON.parse(
			initialStatusRes.content[0]?.type === "text" ? initialStatusRes.content[0].text : "{}",
		);
		expect(initialStatus.triageTier).toBe("T2");
		expect(initialStatus.discussActive).toBe(true);
		expect(initialStatus.reconRemainingSeconds).toBe(45);

		// At +40s (within 45s budget): read passes.
		clock.nowMs += 40_000;
		expect(h.runtime.reconRemainingSeconds).toBe(5);
		expect(
			await h.runtime.beforeToolCall("r-40s", { name: "read", approval: "read" }, { path: "src/auth.ts" }),
		).toBeUndefined();

		// At +46s (> 45s budget): plain reads still pass (reads never count against the budget),
		// while non-read exploration (safe diagnostic bash/eval) blocks with an actionable message.
		clock.nowMs += 6_000;
		expect(h.runtime.reconRemainingSeconds).toBe(0);
		expect(
			await h.runtime.beforeToolCall("r-46s", { name: "read", approval: "read" }, { path: "src/session.ts" }),
		).toBeUndefined();
		const cappedRecon = await h.runtime.beforeToolCall(
			"b-46s",
			{ name: "bash", approval: "exec" },
			{ command: "git log -n 5 --oneline" },
		);
		expect(cappedRecon?.block).toBe(true);
		expect(cappedRecon?.reason).toContain("recon budget (45s) reached");
		expect(cappedRecon?.reason).toContain('operator_guard(op="intake")');

		// Calling `ask` resets the recon timer immediately so subsequent recon is uncapped!
		expect(
			await h.runtime.beforeToolCall("ask-1", { name: "ask", approval: "read" }, { questions: [] }),
		).toBeUndefined();
		expect(h.runtime.reconRemainingSeconds).toBeNull();
		expect(
			await h.runtime.beforeToolCall("r-after-ask", { name: "read", approval: "read" }, { path: "src/session.ts" }),
		).toBeUndefined();
		expect(
			await h.runtime.beforeToolCall(
				"b-after-ask",
				{ name: "bash", approval: "exec" },
				{ command: "git log -n 5 --oneline" },
			),
		).toBeUndefined();

		// New T1 task re-arms 45s cap; clearing `submitIntake` also resets `#reconStartedAtMs`.
		h.runtime.setDiscussMode(false);
		h.runtime.onOperatorMessage("Implement auth session token cleanup");
		expect(h.runtime.triageTier).toBe("T1");
		clock.nowMs += 50_000;
		expect(
			await h.runtime.beforeToolCall("r-t1-read", { name: "grep", approval: "read" }, { pattern: "token" }),
		).toBeUndefined();
		expect(
			(
				await h.runtime.beforeToolCall(
					"b-t1-capped",
					{ name: "bash", approval: "exec" },
					{ command: "git status --short --branch" },
				)
			)?.block,
		).toBe(true);
		await h.guardTool.execute("intake-clear", VALID_INTAKE_ARGS);
		expect(h.runtime.reconRemainingSeconds).toBeNull();
		expect(
			await h.runtime.beforeToolCall(
				"b-after-intake",
				{ name: "bash", approval: "exec" },
				{ command: "git status --short --branch" },
			),
		).toBeUndefined();
	});

	it("T19b: replays recon-blocked read sequences (now allowed) while irreversible, step-lock and plan read-only stay strict", async () => {
		const clock = { nowMs: 2_000_000 };
		const irreversibleCards: string[] = [];
		const h = createHarness({
			now: () => clock.nowMs,
			ui: {
				askDialog: async questions => {
					const q = questions[0]!;
					if (q.id === "confirm_irreversible") {
						irreversibleCards.push(q.question);
						return submitAsk(q, "Refuse action");
					}
					return submitAsk(q, q.options[1]!.label);
				},
			},
		});

		// A T1 task with a long read-only investigation: 12 reads, 10s apart (120s >> 45s budget).
		// Before the fix every call after +45s was refused with "recon budget (45s) reached".
		h.runtime.onOperatorMessage("Find why the release script drops the changelog entry");
		expect(h.runtime.intakePending).toBe(true);
		const readSequence: Array<[string, Record<string, unknown>]> = [
			["read", { path: "scripts/release.ts" }],
			["grep", { pattern: "changelog", path: "scripts" }],
			["glob", { pattern: "**/CHANGELOG.md" }],
			["find", { pattern: "release*" }],
			["read", { path: "packages/coding-agent/CHANGELOG.md" }],
			["lsp", { action: "references", file: "scripts/release.ts", symbol: "bump" }],
			["web_search", { query: "keep a changelog unreleased section" }],
			["read", { path: "scripts/changelog.ts" }],
			["grep", { pattern: "Unreleased", path: "packages" }],
			["read", { path: "local://NOTES.md" }],
			["ast_grep", { pattern: "writeChangelog($$$)" }],
			["read", { path: "scripts/release.ts", offset: 200 }],
		];
		for (const [idx, [name, args]] of readSequence.entries()) {
			clock.nowMs += 10_000;
			const result = await h.runtime.beforeToolCall(`replay-${idx}`, { name, approval: "read" }, args);
			expect(result, `${name} at +${(idx + 1) * 10}s`).toBeUndefined();
		}
		// Local sandbox writes are read-tier and also never count against the budget.
		expect(
			await h.runtime.beforeToolCall(
				"replay-local-write",
				{ name: "write", approval: "write" },
				{ path: "local://scratch.md", content: "notes" },
			),
		).toBeUndefined();

		// Non-read exploration past the budget is still steered to intake.
		const recon = await h.runtime.beforeToolCall(
			"replay-bash",
			{ name: "bash", approval: "exec" },
			{ command: "git diff HEAD~1" },
		);
		expect(recon?.block).toBe(true);
		expect(recon?.reason).toContain("recon budget (45s) reached");

		// A real write still needs intake (premise/intent check before work).
		const write = await h.runtime.beforeToolCall(
			"replay-write",
			{ name: "write", approval: "write" },
			{ path: "scripts/release.ts", content: "x" },
		);
		expect(write?.block).toBe(true);
		expect(write?.reason).toContain("intake required");

		// After intake, irreversible steps are still confirmed with the exact command.
		await h.guardTool.execute("replay-intake", VALID_INTAKE_ARGS);
		const push = await h.runtime.beforeToolCall(
			"replay-push",
			{ name: "bash", approval: "exec" },
			{ command: "git push origin main" },
		);
		expect(push?.block).toBe(true);
		expect(irreversibleCards.length).toBe(1);

		// Step-lock after two failures of the same step still holds.
		const failedArgs = { command: "pytest tests/release.py" };
		h.runtime.afterToolCall({ name: "bash", approval: "exec" }, failedArgs, "AssertionError 1", true);
		const lockMsg = h.runtime.afterToolCall({ name: "bash", approval: "exec" }, failedArgs, "AssertionError 2", true);
		expect(lockMsg?.additionalContext).toContain("STEP FAILURE LOCK");
		const locked = await h.runtime.beforeToolCall("replay-locked", { name: "bash", approval: "exec" }, failedArgs);
		expect(locked?.block).toBe(true);

		// Plan Mode strict read-only still blocks bash even with a diagnostic command.
		h.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const planBash = await h.runtime.beforeToolCall(
			"replay-plan-bash",
			{ name: "bash", approval: "exec" },
			{ command: "git status --short" },
		);
		expect(planBash?.block).toBe(true);
		expect(planBash?.reason).toContain("Plan mode strict read-only guard");
		expect(
			await h.runtime.beforeToolCall("replay-plan-read", { name: "read", approval: "read" }, { path: "a.ts" }),
		).toBeUndefined();
	});

	it("T20: validates challenged premiseCheck fields and renders Исход А vs Исход Б + evidenceLocator in preview markdown", async () => {
		const previews: string[] = [];
		const h = createHarness({
			ui: {
				askDialog: async questions => {
					previews.push(questions[0]!.options[0]!.preview ?? "");
					return submitAsk(questions[0]!, questions[0]!.options[1]!.label);
				},
			},
		});
		h.runtime.onOperatorMessage("Спроектируй миграцию таблицы сессий без простоя");

		// Missing required fields when `status === "challenged"` must throw ToolError naming each missing field.
		await expect(
			h.guardTool.execute("pc-bad-1", {
				...VALID_INTAKE_ARGS,
				premiseCheck: { status: "challenged" },
			}),
		).rejects.toThrow(/premiseCheck\.contradiction/);

		await expect(
			h.guardTool.execute("pc-bad-2", {
				...VALID_INTAKE_ARGS,
				premiseCheck: {
					status: "challenged",
					contradiction: "Table already uses partitioned UUIDv7 primary key",
				},
			}),
		).rejects.toThrow(/premiseCheck\.evidenceLocator/);

		await expect(
			h.guardTool.execute("pc-bad-3", {
				...VALID_INTAKE_ARGS,
				premiseCheck: {
					status: "challenged",
					contradiction: "Table already uses partitioned UUIDv7 primary key",
					evidenceLocator: "db/schema.sql:48",
				},
			}),
		).rejects.toThrow(/premiseCheck\.outcomeA/);

		await expect(
			h.guardTool.execute("pc-bad-4", {
				...VALID_INTAKE_ARGS,
				premiseCheck: {
					status: "challenged",
					contradiction: "Table already uses partitioned UUIDv7 primary key",
					evidenceLocator: "db/schema.sql:48",
					outcomeA: "Run full-table rewrite anyway (~40 min lock risk)",
				},
			}),
		).rejects.toThrow(/premiseCheck\.outcomeB/);

		// Valid challenged premiseCheck renders full block in card preview markdown.
		const challengedRes = await h.guardTool.execute("pc-ok-challenged", {
			...VALID_INTAKE_ARGS,
			premiseCheck: {
				status: "challenged",
				contradiction: "Таблица sessions уже партиционирована по UUIDv7",
				evidenceLocator: "db/schema.sql:48",
				outcomeA: "Пересоздать таблицу целиком (40 мин блокировки записи)",
				outcomeB: "Добавить только покрывающий индекс CONCURRENTLY без простоя",
			},
		});
		expect(challengedRes.details?.cleared).toBe(true);
		expect(previews[0]).toContain("### Проверка предпосылок (найдено противоречие)");
		expect(previews[0]).toContain("Источник: db/schema.sql:48");
		expect(previews[0]).toContain("Исход А (как запрошено): Пересоздать таблицу целиком (40 мин блокировки записи)");
		expect(previews[0]).toContain(
			"Исход Б (рекомендуется): Добавить только покрывающий индекс CONCURRENTLY без простоя",
		);

		// Sound premiseCheck renders verified confirmation line.
		h.runtime.onOperatorMessage("Обнови индекс сессий");
		await h.guardTool.execute("pc-ok-sound", {
			...VALID_INTAKE_ARGS,
			premiseCheck: {
				status: "sound",
				evidenceLocator: "db/schema.sql:12",
			},
		});
		expect(previews[1]).toContain("Предпосылки проверены: противоречий не найдено (Источник: db/schema.sql:12)");
	});

	it("T21: registers /discuss in BUILTIN_SLASH_COMMANDS, toggles discussMode bare, and dispatches framed topic prompt", async () => {
		const discussSpec = BUILTIN_SLASH_COMMANDS.find(cmd => cmd.name === "discuss");
		expect(discussSpec).toBeDefined();
		expect(discussSpec?.inlineHint).toBe("[topic]");
		expect(discussSpec?.description).toBe(
			"Start interactive co-design discussion (T2 triage + Premise Check + Back/Defer)",
		);

		const h = createHarness({
			settingsOverrides: { "operatorGuard.mode": "off" },
		});
		const statuses: string[] = [];
		let clearedEditor = false;
		const tuiRuntime = {
			ctx: {
				editor: {
					setText: (text: string) => {
						if (text === "") clearedEditor = true;
					},
				},
				session: {
					settings: h.settings,
					operatorGuard: h.runtime,
					reconcileBuiltinTools: async () => {},
				},
				showStatus: (msg: string) => {
					statuses.push(msg);
				},
			} as unknown as InteractiveModeContext,
		};

		// Bare `/discuss` toggles on (promoting session mode from "off" to "card"), then off.
		const toggleOn = await executeBuiltinSlashCommand("/discuss", tuiRuntime);
		expect(toggleOn).toBe(true);
		expect(clearedEditor).toBe(true);
		expect(h.runtime.discussActive).toBe(true);
		expect(h.runtime.mode).toBe("card");
		expect(statuses[0]).toBe(
			"Interactive co-design (/discuss) enabled — T2 Premise Check & step-by-step AskDialog active",
		);

		const toggleOff = await executeBuiltinSlashCommand("/discuss", tuiRuntime);
		expect(toggleOff).toBe(true);
		expect(h.runtime.discussActive).toBe(false);
		expect(h.runtime.mode).toBe("off");
		expect(statuses[1]).toBe("Interactive co-design (/discuss) disabled");

		// `/discuss <topic>` enables discussMode and returns framed prompt for dispatch.
		const withTopic = await executeBuiltinSlashCommand("/discuss Refactor auth session store", tuiRuntime);
		expect(typeof withTopic).toBe("string");
		expect(withTopic).toContain("Refactor auth session store");
		expect(withTopic).toContain("≤45s");
		expect(withTopic).toContain("premiseCheck");
		expect(h.runtime.discussActive).toBe(true);
		expect(h.runtime.discussTopic).toBe("Refactor auth session store");

		// Also verify ACP slash handler + `operator_guard(op="discuss")` tool route.
		const acpOutputs: string[] = [];
		const acpRes = await Reflect.apply(executeAcpBuiltinSlashCommand, undefined, [
			"/discuss Migrate queue",
			{
				session: tuiRuntime.ctx.session,
				output: (msg: string) => {
					acpOutputs.push(msg);
				},
			},
		]);
		expect(acpRes).toHaveProperty("prompt");
		expect(acpOutputs[0]).toContain("Interactive co-design (/discuss) enabled");

		const toolToggleOff = await h.guardTool.execute("disc-tool-off", { op: "discuss", active: false });
		expect(toolToggleOff.details?.discussActive).toBe(false);
		expect(h.runtime.discussActive).toBe(false);
	});
});
