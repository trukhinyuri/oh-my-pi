/**
 * End-to-end AgentSession + ExtensionRunner integration test for Operator Guard:
 * proves `AgentSession.#beforeToolCall`, `ExtensionRunner` bridged preflight,
 * `createTools` hidden `operator_guard` exposure, and settle enforcement.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { Type } from "@sinclair/typebox";
import { GoalTool } from "@oh-my-pi/pi-coding-agent/goals/tools/goal-tool";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

describe("Operator Guard AgentSession + ExtensionRunner integration", () => {
	const sharedDir = TempDir.createSync("@omp-og-session-shared-");
	afterAll(() => {
		sharedDir.removeSync();
	});

	it("mounts hidden operator_guard when mode !== 'off' and enforces preflight on bridged ExtensionRunner calls", async () => {
		resetSettingsForTest();
		using dir = TempDir.createSync("@omp-og-session-");
		await Settings.init({ inMemory: true, cwd: dir.path() });

		const authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected model");

		const settingsOff = Settings.isolated({ "operatorGuard.mode": "off" });
		const tsOff: ToolSession = {
			cwd: dir.path(),
			hasUI: true,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: settingsOff,
		};
		const toolsWhenOff = await createTools(tsOff, ["read", "write"]);
		expect(toolsWhenOff.some(t => t.name === "operator_guard")).toBe(false);

		const settingsCard = Settings.isolated({
			"operatorGuard.mode": "card",
			"operatorGuard.intakeTimeoutSeconds": 30,
		});
		const sessionHolder: { current?: AgentSession } = {};
		const tsCard: ToolSession = {
			cwd: dir.path(),
			hasUI: true,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: settingsCard,
			getOperatorGuardRuntime: () => sessionHolder.current?.operatorGuard,
		};
		const toolsWhenCard = await createTools(tsCard, ["read", "write"]);
		expect(toolsWhenCard.some(t => t.name === "operator_guard")).toBe(true);

		const sessionManager = SessionManager.create(dir.path(), dir.path());
		const extensionRunner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			dir.path(),
			sessionManager,
			modelRegistry,
		);
		const toolRegistry = new Map<string, Tool>(toolsWhenCard.map(t => [t.name, t] as const));

		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: toolsWhenCard,
					messages: [],
				},
			}),
			sessionManager,
			settings: settingsCard,
			modelRegistry,
			toolRegistry,
			extensionRunner,
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
		});
		sessionHolder.current = session;

		try {
			const uiContext: ExtensionUIContext = {
				select: async (_p, opts) => (typeof opts[0] === "string" ? opts[0] : opts[0]?.label),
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
				askDialog: async questions => {
					const q = questions[0]!;
					return {
						kind: "submit",
						results: [
							{
								id: q.id,
								question: q.question,
								options: q.options.map(o => o.label),
								multi: q.multi ?? false,
								selectedOptions: [q.options[1]!.label],
							},
						],
					};
				},
			};
			extensionRunner.initialize(
				{
					sendMessage: () => {},
					sendUserMessage: async () => {},
					appendEntry: () => {},
					setLabel: () => {},
					getActiveTools: () => [],
					getAllTools: () => [],
					setActiveTools: async () => {},
					getCommands: () => [],
					setModel: async () => false,
					getThinkingLevel: () => undefined,
					setThinkingLevel: () => {},
					getSessionName: () => undefined,
					setSessionName: async () => {},
				},
				{
					getModel: () => undefined,
					isIdle: () => true,
					abort: () => {},
					hasPendingMessages: () => false,
					shutdown: () => {},
					getContextUsage: () => undefined,
					compact: async () => {},
					getSystemPrompt: () => [],
				},
				undefined,
				uiContext,
				"tui",
			);
			session.operatorGuard.onOperatorMessage("Write a charter file");

			const writeTool = toolRegistry.get("write")!;
			const guardTool = toolRegistry.get("operator_guard")!;

			// Bridged preflight (used by `eval` `await tool.write(...)` and extensions) MUST block before intake!
			const bridgedBeforeIntake = await extensionRunner.runToolCallPreflightBefore("bridge-1", writeTool, {
				path: "CHARTER.md",
				content: "hi",
			});
			expect(bridgedBeforeIntake?.block).toBe(true);

			// Submit intake via real `operator_guard` tool -> bridged preflight now allows `write`!
			const intakeRes = await guardTool.execute("intake-1", {
				op: "intake",
				understanding: "Create CHARTER.md after verifying alignment.",
				assumptions: ["Empty workspace"],
				risks: ["Layout mismatch"],
				acceptanceChecks: ["cmd: test -f CHARTER.md"],
				goalAlignment: { goalRef: "K1", status: "aligned" },
				options: [
					{ label: "A: Direct", description: "Write directly", kind: "as_requested" },
					{ label: "B: Staged", description: "Write staged charter", kind: "better_alternative" },
					{ label: "Abort", description: "Stop", kind: "abort" },
				],
				recommended: 1,
			});
			expect(isRecord(intakeRes.details) && intakeRes.details.cleared).toBe(true);

			const bridgedAfterIntake = await extensionRunner.runToolCallPreflightBefore("bridge-2", writeTool, {
				path: "CHARTER.md",
				content: "hi",
			});
			expect(bridgedAfterIntake).toBeUndefined();
			await extensionRunner.runToolCallPreflightAfter(
				"bridge-2",
				{ content: [{ type: "text", text: "ok" }] },
				undefined,
				false,
			);

			// Real `ExtensionToolWrapper.execute` on a non-throwing tool returning `{ isError: true }` (like BashTool/EditTool)!
			const nonThrowingFailEditTool = {
				name: "edit",
				label: "Edit",
				description: "Edit test stub",
				parameters: Type.Object({ path: Type.String() }),
				approval: "write" as const,
				execute: async () => ({
					content: [{ type: "text" as const, text: "Patch failed with code 88.4" }],
					details: undefined,
					isError: true,
				}),
			};
			const wrappedEdit = new ExtensionToolWrapper(nonThrowingFailEditTool, extensionRunner);
			const fail1 = await wrappedEdit.execute("wrap-f1", { path: "BROKEN.md" });
			expect(fail1.isError).toBe(true);
			const fail2 = await wrappedEdit.execute("wrap-f2", { path: "BROKEN.md" });
			expect(fail2.isError).toBe(true);

			// 3rd call through `ExtensionToolWrapper.execute` MUST throw ToolError from StepFailureTracker!
			await expect(wrappedEdit.execute("wrap-f3", { path: "BROKEN.md" })).rejects.toThrow(
				"failed 2 times consecutively",
			);
			expect(session.operatorGuard.epistemicLedger.findUngroundedClaims("Доля 88.4%.")).toHaveLength(1);

			// RPC goal created OR reconciled during Plan Mode stays suspended until Plan Mode exits!
			toolRegistry.set("goal", new GoalTool(tsCard));
			const rpcGoals = new RpcGoalController(session);
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			const createdInPlan = await rpcGoals.handle({ op: "create", objective: "Ship after plan" });
			expect(createdInPlan.state?.enabled).toBe(false);
			await expect(rpcGoals.handle({ op: "resume" })).rejects.toThrow("Exit plan mode");

			await rpcGoals.reconcile({ preserveActiveGoal: true });
			await rpcGoals.settled();
			expect(session.getGoalModeState()?.enabled).toBe(false);
			expect(session.getEnabledToolNames()).not.toContain("goal");

			session.setPlanModeState(undefined);
			await rpcGoals.settled();
			expect(session.getGoalModeState()?.enabled).toBe(true);
			expect(session.getEnabledToolNames()).toContain("goal");
		} finally {
			await session.dispose();
		}
	});
});
