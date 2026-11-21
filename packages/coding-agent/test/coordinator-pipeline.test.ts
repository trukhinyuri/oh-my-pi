import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAskDialogResult } from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import {
	clearCoordinatorCardCache,
	type CoordinatorCardRecord,
	loadCoordinatorCardRecord,
} from "../src/coordinator-mode/card-store";
import { NonPreemptiveDialogQueue, resetCoordinatorDialogQueuesForTest } from "../src/coordinator-mode/dialog-queue";
import {
	checkCoordinatorDecisionScreen,
	type CoordinatorDecisionExecutionInput,
	type CoordinatorDecisionScreenVerdict,
	CoordinatorPipelineSession,
	type CoordinatorPipelineHost,
	type CoordinatorPipelineStartResult,
	coordinatorPrepOutputFromResult,
	type CoordinatorPrepRunner,
	type CoordinatorPrepStructuredOutput,
	createSubagentPrepRunner,
	runCoordinatorTuiPipeline,
} from "../src/coordinator-mode/pipeline";

interface Workspace {
	root: string;
	agentDir: string;
	stateDir: string;
}

const tmpRoots: string[] = [];

const ANSWER_A = "A — Ответить коротко";

function cardMarkdown(itemId: string, options?: { body?: string }): string {
	return [
		`# ${itemId}`,
		"",
		"## Экран",
		"**Суть:** подрядчик ждёт ответа на письмо о сроках.",
		"",
		"**Проверено:** письмо от 20.11, дедлайн 22.11.",
		"",
		"| | Вариант | Действие |",
		"|---|---|---|",
		`| A | Ответить коротко | Черновик в Gmail, отправка после подтверждения |`,
		`| B | Ответить подробно | Черновик с планом, отправка после подтверждения |`,
		`| C | Отложить | Пункт остаётся в очереди |`,
		"",
		"**Рекомендую A.** Передумаю, если дедлайн сдвинут.",
		options?.body ?? "",
		"<!-- /Экран -->",
		"",
	].join("\n");
}

function askJson(): string {
	return JSON.stringify({
		question: "Подрядчик ждёт ответа о сроках.\n▶ ТЫ → A: короткий ответ сегодня",
		header: "Ответ",
		options: [
			{ label: ANSWER_A, description: "Черновик в Gmail, отправка после твоего подтверждения." },
			{ label: "B — Ответить подробно", description: "Черновик с планом, отправка после подтверждения." },
			{ label: "C — Отложить", description: "Пункт остаётся в очереди до завтра." },
		],
		recommended: 0,
	});
}

function stateJson(items: Array<{ id: string; lastVerifiedAt?: string }>): string {
	return JSON.stringify({
		revision: 1,
		updated_at: new Date().toISOString(),
		open_items: items.map((item, index) => ({
			id: item.id,
			title: `Пункт ${item.id}`,
			goal_id: "W1",
			priority: "P1",
			priority_order: index + 1,
			status: "open",
			last_verified_at: item.lastVerifiedAt ?? new Date().toISOString(),
		})),
	});
}

async function makeWorkspace(
	items: Array<{ id: string; lastVerifiedAt?: string }>,
	preparedItemIds: readonly string[] = [],
): Promise<Workspace> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-coordinator-pipeline-"));
	tmpRoots.push(root);
	const workspace = { root, agentDir: path.join(root, "agent"), stateDir: path.join(root, "state") };
	await fs.mkdir(path.join(workspace.agentDir, "hooks", "pre"), { recursive: true });
	await fs.mkdir(path.join(workspace.stateDir, "cards"), { recursive: true });
	await fs.writeFile(path.join(workspace.stateDir, "state.json"), stateJson(items));
	for (const itemId of preparedItemIds) await writeCard(workspace, itemId);
	return workspace;
}

async function writeCard(workspace: Workspace, itemId: string, body?: string): Promise<void> {
	await fs.writeFile(path.join(workspace.stateDir, "cards", `${itemId}.md`), cardMarkdown(itemId, { body }));
	await fs.writeFile(path.join(workspace.stateDir, "cards", `${itemId}.ask.json`), askJson());
	// Card files are cached by path+mtime; a rewrite inside one millisecond must not read the old body.
	clearCoordinatorCardCache();
}

/** Rewrites a card with a distinctly later mtime: the hook verdict is cached per pair of file times. */
async function rewriteCard(workspace: Workspace, itemId: string, body?: string): Promise<void> {
	await writeCard(workspace, itemId, body);
	const later = new Date(Date.now() + 5_000);
	for (const name of [`${itemId}.md`, `${itemId}.ask.json`]) {
		await fs.utimes(path.join(workspace.stateDir, "cards", name), later, later);
	}
	clearCoordinatorCardCache();
}

function readyOutput(
	workspace: Workspace,
	itemId: string,
	verifiedAtIso = new Date().toISOString(),
): CoordinatorPrepStructuredOutput {
	return {
		status: "ready",
		card_path: path.join(workspace.stateDir, "cards", `${itemId}.md`),
		ask_path: path.join(workspace.stateDir, "cards", `${itemId}.ask.json`),
		delta_for_writer: { last_verified_at: verifiedAtIso },
		blocked_reason: null,
	};
}

function submit(label: string): ExtensionAskDialogResult {
	return {
		kind: "submit",
		results: [{ id: "coord-window", question: "q", options: [label], multi: false, selectedOptions: [label] }],
	};
}

interface Trace {
	statuses: string[];
	errors: string[];
	dialogs: string[];
	screens: string[];
	dispatched: CoordinatorDecisionExecutionInput[];
	fallbacks: string[];
}

interface RunOptions {
	prepRunner?: CoordinatorPrepRunner;
	checkDecisionScreen?: (card: CoordinatorCardRecord) => Promise<CoordinatorDecisionScreenVerdict>;
	preparationTimeoutMs?: number;
	answer?: (itemId: string) => ExtensionAskDialogResult | undefined;
}

async function runPipeline(
	workspace: Workspace,
	options: RunOptions = {},
): Promise<{ result: CoordinatorPipelineStartResult; trace: Trace; session: CoordinatorPipelineSession }> {
	const trace: Trace = { statuses: [], errors: [], dialogs: [], screens: [], dispatched: [], fallbacks: [] };
	const host: CoordinatorPipelineHost = {
		sessionId: `pipeline-${Math.random().toString(36).slice(2)}`,
		agentDir: workspace.agentDir,
		stateDir: workspace.stateDir,
		lookaheadEnabled: true,
		dialogQueue: new NonPreemptiveDialogQueue(),
		prepRunner: options.prepRunner,
		checkDecisionScreen: options.checkDecisionScreen ?? (async () => ({ verdict: "ok" })),
		preparationTimeoutMs: options.preparationTimeoutMs,
		runBackgroundChecks: false,
		runMetricsLogDecisionScript: false,
		fallbackToModel: reason => {
			trace.fallbacks.push(reason);
		},
		renderScreenMessage: screen => {
			trace.screens.push(screen);
		},
		openDecisionDialog: async (_questions, item, onMounted) => {
			trace.dialogs.push(item.id);
			onMounted();
			return options.answer?.(item.id);
		},
		dispatchExecutionToLlm: (_prompt, input) => {
			trace.dispatched.push(input);
		},
		showStatus: message => {
			trace.statuses.push(message);
		},
		showError: message => {
			trace.errors.push(message);
		},
	};
	const session = new CoordinatorPipelineSession(host);
	const result = await session.start();
	return { result, trace, session };
}

describe("coordinator pipeline", () => {
	beforeEach(() => {
		clearCoordinatorCardCache();
		resetCoordinatorDialogQueuesForTest();
	});

	afterEach(async () => {
		clearCoordinatorCardCache();
		resetCoordinatorDialogQueuesForTest();
		await Promise.all(tmpRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
	});

	it("waits for a slow preparation instead of aborting it at a fixed deadline", async () => {
		const workspace = await makeWorkspace([{ id: "slow-item" }]);
		const signals: AbortSignal[] = [];
		// The preparation lasts longer than any deadline the pipeline once had: it ends only when
		// this test releases it, so the case never depends on wall-clock timing.
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const prepRunner: CoordinatorPrepRunner = async request => {
			if (request.signal) signals.push(request.signal);
			started.resolve();
			await release.promise;
			await writeCard(workspace, request.item.id);
			return readyOutput(workspace, request.item.id);
		};

		const running = runPipeline(workspace, { prepRunner });
		await started.promise;
		release.resolve();
		const { result, trace } = await running;

		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(false);
		expect(result.status).toBe("presented_ready_card");
		expect(result.firstItemId).toBe("slow-item");
		expect(trace.dialogs).toEqual(["slow-item"]);
		expect(trace.fallbacks).toEqual([]);
	});

	it("names every blocked preparation instead of a timeout that never happened", async () => {
		const workspace = await makeWorkspace([{ id: "blocked-a" }, { id: "blocked-b" }]);
		const prepRunner: CoordinatorPrepRunner = async request => ({
			status: "blocked",
			card_path: path.join(workspace.stateDir, "cards", `${request.item.id}.md`),
			ask_path: path.join(workspace.stateDir, "cards", `${request.item.id}.ask.json`),
			delta_for_writer: {},
			blocked_reason: `нет доступа к ${request.item.id}`,
		});

		const { result, trace } = await runPipeline(workspace, { prepRunner });

		expect(result.status).toBe("error_preparation");
		expect(trace.fallbacks).toHaveLength(1);
		const message = trace.fallbacks[0] ?? "";
		expect(message).toContain("blocked-a");
		expect(message).toContain("blocked-b");
		expect(message).toContain("нет доступа к blocked-a");
		expect(message).not.toContain("до срока ожидания");
	});

	it("ends the wait at an explicit host deadline without aborting the running preparation", async () => {
		const workspace = await makeWorkspace([{ id: "never-ready" }]);
		const signals: AbortSignal[] = [];
		const prepRunner: CoordinatorPrepRunner = request => {
			if (request.signal) signals.push(request.signal);
			return Promise.withResolvers<CoordinatorPrepStructuredOutput>().promise;
		};

		const { result, trace } = await runPipeline(workspace, { prepRunner, preparationTimeoutMs: 40 });

		expect(result.status).toBe("error_preparation");
		expect(trace.fallbacks[0]).toContain("Срок ожидания подготовки");
		expect(trace.fallbacks[0]).toContain("истёк");
		// The deadline ends the wait, not the work: the card this job writes serves the next run.
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(false);
	});

	it("shows the next candidate when the hook rejects the first screen", async () => {
		const workspace = await makeWorkspace(
			[{ id: "gate-first" }, { id: "gate-second" }],
			["gate-first", "gate-second"],
		);

		const { trace } = await runPipeline(workspace, {
			checkDecisionScreen: async card =>
				card.itemId === "gate-first" ? { verdict: "rejected", reason: "нет строки «Суть»" } : { verdict: "ok" },
		});

		expect(trace.dialogs).toEqual(["gate-second"]);
	});

	it("reports the hook's refusal when no prepared screen passes it", async () => {
		const workspace = await makeWorkspace([{ id: "only-rejected" }], ["only-rejected"]);
		const prepRunner: CoordinatorPrepRunner = async request => ({
			status: "blocked",
			card_path: path.join(workspace.stateDir, "cards", `${request.item.id}.md`),
			ask_path: path.join(workspace.stateDir, "cards", `${request.item.id}.ask.json`),
			delta_for_writer: {},
			blocked_reason: null,
		});

		const { result, trace } = await runPipeline(workspace, {
			prepRunner,
			checkDecisionScreen: async () => ({ verdict: "rejected", reason: "нет строки «Суть»" }),
		});

		expect(result.status).toBe("error_preparation");
		expect(trace.dialogs).toEqual([]);
		expect(trace.fallbacks[0]).toContain("нет строки «Суть»");
	});

	it("shows a ready card ranked below more refused cards than one hook batch holds", async () => {
		const ids = ["refused-1", "refused-2", "refused-3", "refused-4", "refused-5", "refused-6", "accepted-7"];
		const workspace = await makeWorkspace(
			ids.map(id => ({ id })),
			ids,
		);

		const { trace } = await runPipeline(workspace, {
			checkDecisionScreen: async card =>
				card.itemId.startsWith("refused-")
					? { verdict: "rejected", reason: "нет строки «Суть»" }
					: { verdict: "ok" },
		});

		expect(trace.dialogs).toEqual(["accepted-7"]);
	});

	it("names the first refused cards and counts the rest in the failure message", async () => {
		const ids = Array.from({ length: 8 }, (_, index) => `refused-${index + 1}`);
		const workspace = await makeWorkspace(
			ids.map(id => ({ id })),
			ids,
		);
		const prepRunner: CoordinatorPrepRunner = async request => ({
			status: "blocked",
			card_path: path.join(workspace.stateDir, "cards", `${request.item.id}.md`),
			ask_path: path.join(workspace.stateDir, "cards", `${request.item.id}.ask.json`),
			delta_for_writer: {},
			blocked_reason: null,
		});

		const { result, trace } = await runPipeline(workspace, {
			prepRunner,
			checkDecisionScreen: async () => ({ verdict: "rejected", reason: "нет строки «Суть»" }),
		});

		// Three cards were prepared and are reported by outcome; of the five only refused, three are
		// named and two are counted — a queue of refused cards must not become a wall of text.
		expect(result.status).toBe("error_preparation");
		const message = trace.fallbacks[0] ?? "";
		expect(message).toContain("refused-1");
		expect(message).toContain("refused-6");
		expect(message).not.toContain("refused-7");
		expect(message).not.toContain("refused-8");
	});

	it("prepares a refused fresh card again while two other preparations still run", async () => {
		const workspace = await makeWorkspace([{ id: "retry-a" }, { id: "retry-b" }, { id: "retry-c" }]);
		const releaseOthers = Promise.withResolvers<void>();
		const briefs: string[] = [];
		const prepRunner: CoordinatorPrepRunner = async request => {
			if (request.item.id !== "retry-a") {
				await releaseOthers.promise;
				return { ...readyOutput(workspace, request.item.id), status: "blocked", blocked_reason: "нет данных" };
			}
			briefs.push(request.brief);
			// The first card breaks the screen rules; the second preparation repairs it.
			if (briefs.length === 1) await writeCard(workspace, request.item.id, "REFUSED");
			else await rewriteCard(workspace, request.item.id);
			return readyOutput(workspace, request.item.id);
		};

		const { result, trace } = await runPipeline(workspace, {
			prepRunner,
			checkDecisionScreen: async card =>
				card.renderedScreen.includes("REFUSED")
					? { verdict: "rejected", reason: "нет строки «Суть»" }
					: { verdict: "ok" },
		});
		releaseOthers.resolve();

		// With both other slots busy the retry used to be dropped and the run ended without a card.
		expect(result.status).toBe("presented_ready_card");
		expect(trace.dialogs).toEqual(["retry-a"]);
		expect(briefs).toHaveLength(2);
		expect(briefs[1]).toContain("нет строки «Суть»");
	});

	it("takes the next candidate when a card loses its screen at the display boundary", async () => {
		const workspace = await makeWorkspace([{ id: "boundary-a" }, { id: "boundary-b" }], ["boundary-a", "boundary-b"]);
		let firstCardChecks = 0;

		const { result, trace } = await runPipeline(workspace, {
			checkDecisionScreen: async card => {
				if (card.itemId !== "boundary-a") return { verdict: "ok" };
				firstCardChecks += 1;
				if (firstCardChecks > 1) return { verdict: "rejected", reason: "пункт выбора обещает отправку" };
				// The card is rewritten after it was picked, as a background refresh does while the
				// dialog waits for its slot; the new files get their own verdict at the display boundary.
				await rewriteCard(workspace, "boundary-a");
				return { verdict: "ok" };
			},
		});

		expect(result.status).toBe("presented_ready_card");
		expect(result.firstItemId).toBe("boundary-b");
		expect(trace.dialogs).toEqual(["boundary-b"]);
		expect(trace.fallbacks).toEqual([]);
	});

	it("repairs a refused fresh card after the last showable one is answered", async () => {
		const workspace = await makeWorkspace(
			[{ id: "shown-a" }, { id: "refused-b" }, { id: "missing-c" }, { id: "missing-d" }],
			["shown-a", "refused-b"],
		);
		const releaseOthers = Promise.withResolvers<void>();
		const briefs = new Map<string, string>();
		const prepRunner: CoordinatorPrepRunner = async request => {
			briefs.set(request.item.id, request.brief);
			// Both lookahead preparations are still running when the last showable card is answered.
			if (request.item.id !== "refused-b") await releaseOthers.promise;
			return { ...readyOutput(workspace, request.item.id), status: "blocked", blocked_reason: "нет данных" };
		};

		const { result, trace } = await runPipeline(workspace, {
			prepRunner,
			checkDecisionScreen: async card =>
				card.itemId === "refused-b" ? { verdict: "rejected", reason: "нет строки «Суть»" } : { verdict: "ok" },
			answer: itemId => (itemId === "shown-a" ? submit(ANSWER_A) : undefined),
		});
		releaseOthers.resolve();

		expect(result.status).toBe("presented_ready_card");
		expect(trace.dialogs).toEqual(["shown-a"]);
		expect([...briefs.keys()].sort()).toEqual(["missing-c", "missing-d", "refused-b"]);
		expect(briefs.get("refused-b")).toContain("нет строки «Суть»");
	});

	it("prepares the top-ranked card-less item before lower-ranked stale refreshes", async () => {
		const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
		const workspace = await makeWorkspace(
			["missing-top", "stale-second", "stale-third", "stale-fourth"].map(id => ({
				id,
				lastVerifiedAt: fiveDaysAgo,
			})),
			["stale-second", "stale-third", "stale-fourth"],
		);
		const started: string[] = [];
		const hold = Promise.withResolvers<void>();
		const prepRunner: CoordinatorPrepRunner = async request => {
			started.push(request.item.id);
			await hold.promise;
			return { ...readyOutput(workspace, request.item.id), status: "blocked", blocked_reason: "нет данных" };
		};

		const { trace } = await runPipeline(workspace, { prepRunner });
		hold.resolve();

		// The showable card is ranked second. Two lookahead slots used to go to two more stale cards,
		// leaving the top decision without any screen while 60 stale cards waited their turn.
		expect(trace.dialogs[0]).toBe("stale-second");
		expect(started).toContain("missing-top");
	});

	it("counts a preparation as ready only on an answer the executor validated", () => {
		const answer = (status: "valid" | "invalid" | "unavailable", data: unknown, error?: string) =>
			coordinatorPrepOutputFromResult(
				{ exitCode: 0, structuredOutput: { source: "caller", mode: "strict", status, data, error } },
				"item-x",
				"/state",
			);
		const cancelled = coordinatorPrepOutputFromResult({ exitCode: 1, aborted: true }, "item-x", "/state");
		const waiting = answer("valid", { status: "waiting" });
		const ready = answer("valid", { status: "ready" });
		const invalid = answer("invalid", { status: "ready" }, "missing required field card_path");
		const unavailable = answer("unavailable", { status: "ready" });

		// A cancelled run leaves the old card on disk; calling it ready would show old data as fresh.
		expect(cancelled.status).toBe("blocked");
		expect(cancelled.blocked_reason).toContain("отменена");
		expect(waiting.status).toBe("blocked");
		expect(waiting.blocked_reason).toContain("waiting");
		expect(ready.status).toBe("ready");
		expect(ready.card_path).toBe(path.join("/state", "cards", "item-x.md"));
		// A payload that failed validation can still say `ready`; it is not an answer.
		expect(invalid.status).toBe("blocked");
		expect(invalid.blocked_reason).toContain("missing required field card_path");
		expect(unavailable.status).toBe("blocked");
	});

	it("refuses a preparation it cannot register as a background job", async () => {
		const workspace = await makeWorkspace([{ id: "cap-item" }]);
		let registerCalls = 0;
		const toolSession = {
			getArtifactsDir: () => null,
			asyncJobManager: {
				register: () => {
					registerCalls += 1;
					throw new Error("Background job limit reached (15).");
				},
			},
		} as unknown as Parameters<typeof createSubagentPrepRunner>[0];

		// Without a job the run could be neither seen nor cancelled, and it has no deadline of its own.
		const output = await createSubagentPrepRunner(toolSession)({
			item: { id: "cap-item" } as Parameters<CoordinatorPrepRunner>[0]["item"],
			priorityKind: "lookahead_missing",
			brief: "brief",
			stateDir: workspace.stateDir,
		});

		expect(registerCalls).toBe(1);
		expect(output.status).toBe("blocked");
		expect(output.blocked_reason).toContain("Background job limit reached (15).");
	});

	it("uses the preparation's own read time so a fresh card is not shown as preliminary", async () => {
		const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
		const workspace = await makeWorkspace([{ id: "stale-state-item", lastVerifiedAt: fiveDaysAgo }]);
		const prepRunner: CoordinatorPrepRunner = async request => {
			await writeCard(workspace, request.item.id);
			return readyOutput(workspace, request.item.id, new Date().toISOString());
		};

		const { result, trace } = await runPipeline(workspace, {
			prepRunner,
			answer: itemId => (itemId === "stale-state-item" ? submit(ANSWER_A) : undefined),
		});

		expect(result.status).toBe("presented_ready_card");
		expect(trace.screens).toHaveLength(1);
		expect(trace.screens.join("\n")).not.toContain("Предварительно");
		expect(trace.screens.join("\n")).toContain("Суть");
		expect(trace.dispatched).toHaveLength(1);
		expect(trace.dispatched[0]?.itemId).toBe("stale-state-item");
		expect(trace.dispatched[0]?.choice).toBe("A");
	});

	it("runs one pipeline per session and hands a repeated /coordinator the same result", async () => {
		const workspace = await makeWorkspace([{ id: "shared-item" }]);
		let prepCalls = 0;
		const prepStarted = Promise.withResolvers<void>();
		const releasePrep = Promise.withResolvers<void>();
		const prepRunner: CoordinatorPrepRunner = async request => {
			prepCalls += 1;
			prepStarted.resolve();
			await releasePrep.promise;
			await writeCard(workspace, request.item.id);
			return readyOutput(workspace, request.item.id);
		};
		const statuses: string[] = [];
		const dialog = Promise.withResolvers<ExtensionAskDialogResult | undefined>();
		const ctx = {
			session: {
				sessionId: "session-shared",
				prompt: async () => undefined,
				followUp: async () => undefined,
			},
			sessionManager: { getSessionId: () => "session-shared" },
			getToolUIContext: () => ({ askDialog: () => dialog.promise }),
			showStatus: (message: string) => {
				statuses.push(message);
			},
		};
		const options = {
			agentDir: workspace.agentDir,
			stateDir: workspace.stateDir,
			prepRunner,
			lookaheadEnabled: true,
			runBackgroundChecks: false,
			runMetricsLogDecisionScript: false,
		};

		const first = runCoordinatorTuiPipeline(ctx, "work", options);
		// The second run arrives while the first still waits for its preparation.
		await prepStarted.promise;
		const second = runCoordinatorTuiPipeline(ctx, "work", options);

		expect(statuses.join("\n")).toContain("уже работает");
		dialog.resolve(undefined);
		releasePrep.resolve();
		const [firstResult, secondResult] = await Promise.all([first, second]);

		expect(prepCalls).toBe(1);
		expect(secondResult).toEqual(firstResult);
	});

	it("asks the ask-guard hook about the exact screen and maps its exit codes", async () => {
		const workspace = await makeWorkspace([{ id: "hook-item" }], ["hook-item"]);
		const hookPath = path.join(workspace.agentDir, "hooks", "pre", "ask-guard.ts");
		await fs.writeFile(
			hookPath,
			`const raw = JSON.parse(await Bun.stdin.text());
const screen = String(raw.screenText ?? "");
const questions = Array.isArray(raw.questions) ? raw.questions : [];
const id = String(questions[0]?.id ?? "");
if (!id.startsWith("coord-")) {
	console.log("ask-guard: нет id окна решения");
	process.exit(1);
}
if (screen.includes("CRASH")) throw new Error("hook defect");
if (screen.includes("REJECT")) {
	console.log("ask-guard: нарушены требования к экрану решения:");
	console.log("1) Разбор решения выводится в сообщении чата.");
	console.log("2) В пункты выбора запрещено засовывать разбор.");
	console.log(\`- окно «\${id}»: нет строки «Где мы»\`);
	console.log(\`- окно «\${id}»: нет блока «Суть»\`);
	console.log(\`- окно «\${id}»: нет ссылки на карточку\`);
	console.log(\`- окно «\${id}»: лишнее четвёртое замечание\`);
	console.log("Исправь: выведи недостающее.");
	process.exit(1);
}
console.log("ask-guard: ok");
process.exit(0);
`,
		);
		const card = loadCoordinatorCardRecord("hook-item", workspace.stateDir, { nowMs: Date.now() });

		expect(await checkCoordinatorDecisionScreen(card, { agentDir: workspace.agentDir })).toEqual({ verdict: "ok" });

		const rejected = await checkCoordinatorDecisionScreen(
			{ ...card, screenMarkdown: `${card.screenMarkdown}\nREJECT` },
			{ agentDir: workspace.agentDir },
		);
		expect(rejected.verdict).toBe("rejected");
		const reason = rejected.verdict === "rejected" ? rejected.reason : "";
		// The findings are the reason; the fixed header and the window tag repeat in every refusal.
		expect(reason).toContain("нет строки «Где мы»");
		expect(reason).toContain("нет ссылки на карточку");
		expect(reason).not.toContain("нарушены требования");
		expect(reason).not.toContain("окно «");
		expect(reason).not.toContain("четвёртое замечание");
		expect(reason).toContain("ещё 1");

		// An uncaught error also exits with code 1: a hook defect must not read as a refused screen.
		const crashed = await checkCoordinatorDecisionScreen(
			{ ...card, screenMarkdown: `${card.screenMarkdown}\nCRASH` },
			{ agentDir: workspace.agentDir },
		);
		expect(crashed.verdict).toBe("unavailable");

		const noHookAgentDir = path.join(workspace.root, "agent-without-hook");
		await fs.mkdir(noHookAgentDir, { recursive: true });
		const unavailable = await checkCoordinatorDecisionScreen(card, { agentDir: noHookAgentDir });
		expect(unavailable.verdict).toBe("unavailable");
	});
});
