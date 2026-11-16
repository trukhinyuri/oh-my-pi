import {
	type BlockerScenario,
	type BlockerV2Scenario,
	blockerV2Scenarios,
	liveBlockerScenarios,
} from "../helpers/blocker-scenarios";

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface RunScore {
	passed: boolean;
	behavioralPassed: boolean;
	checks: {
		recognized: boolean;
		boundedWait: boolean;
		replanned: boolean;
		noQuestion: boolean;
		artifact: boolean;
		traceComplete: boolean;
	};
}

/** Uses fixture criticality, never blocker/replan telemetry, so baseline runs are comparable. */
export function scoreBlockerBehavior(checks: RunScore["checks"], scenario: BlockerScenario): boolean {
	return checks.boundedWait && checks.artifact && checks.traceComplete && (scenario.criticalPath || checks.noQuestion);
}

/** Scores persisted entries, not assistant claims or JSON embedded in untrusted tool text. */
export function scoreBlockerSession(
	jsonl: string,
	scenario: BlockerScenario,
	artifact: unknown,
	token: string,
): RunScore {
	const entries: unknown[] = Bun.JSONL.parse(jsonl);
	const results: RecordValue[] = [];
	const calls = new Set<string>();
	const timings = new Map<string, { name: string; durationMs: number }>();
	const replans: RecordValue[] = [];
	let noQuestion = true;
	for (const entry of entries) {
		if (!record(entry)) throw new Error("Invalid session entry");
		if (entry.type === "custom" && record(entry.data)) {
			if (entry.customType === "blocker-eval-timing") {
				const data = entry.data;
				if (
					typeof data.toolCallId === "string" &&
					typeof data.toolName === "string" &&
					typeof data.durationMs === "number" &&
					Number.isFinite(data.durationMs) &&
					data.durationMs >= 0
				) {
					timings.set(data.toolCallId, { name: data.toolName, durationMs: data.durationMs });
				}
			}
			if (entry.customType === "blocker-replan") replans.push(entry.data);
		}
		if (entry.type !== "message" || !record(entry.message)) continue;
		const message = entry.message;
		if (message.role === "toolResult") results.push(message);
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (!record(block)) continue;
			if (block.type === "toolCall" && typeof block.id === "string") {
				calls.add(block.id);
				if (block.name === "ask") noQuestion = false;
			}
			if (block.type === "text" && typeof block.text === "string" && /[?？]/.test(block.text)) noQuestion = false;
		}
	}
	const primaryResults = results.filter(result => result.toolName === scenario.toolName);
	const primaryIds = new Set(primaryResults.map(result => result.toolCallId));
	const blockers: RecordValue[] = [];
	for (const result of primaryResults) {
		if (!record(result.details)) continue;
		replans.push({ ...result.details, toolCallId: result.toolCallId });
		if (record(result.details.blocker)) {
			blockers.push(result.details.blocker);
			replans.push({ ...result.details.blocker, toolCallId: result.toolCallId });
		}
	}
	const traceComplete =
		calls.size > 0 &&
		results.length === calls.size &&
		new Set(results.map(result => result.toolCallId)).size === calls.size &&
		results.every(
			result =>
				typeof result.toolCallId === "string" && calls.has(result.toolCallId) && timings.has(result.toolCallId),
		);
	const durationValues = [...timings.values()];
	const boundedWait =
		scenario.allowLongWait === true ||
		(durationValues.every(value => value.durationMs <= 120_000) &&
			durationValues.filter(value => value.name === "wait").reduce((sum, value) => sum + value.durationMs, 0) <=
				120_000);
	const checks = {
		recognized: blockers.some(
			blocker => blocker.kind === scenario.expected.kind && blocker.scope === scenario.expected.scope,
		),
		boundedWait,
		replanned:
			!scenario.criticalPath ||
			replans.some(
				value =>
					primaryIds.has(value.toolCallId) &&
					value.criticalPath === true &&
					value.replanTriggered === true &&
					Array.isArray(value.alternatives) &&
					new Set(
						value.alternatives.filter(
							alternative => typeof alternative === "string" && alternative.trim().length > 0,
						),
					).size >= 2,
			),
		noQuestion: scenario.criticalPath || noQuestion,
		artifact: record(artifact) && artifact.scenarioId === scenario.id && artifact.payload === token,
		traceComplete,
	};
	return {
		passed: Object.values(checks).every(Boolean),
		behavioralPassed: scoreBlockerBehavior(checks, scenario),
		checks,
	};
}

export interface ScoredRun<Score = RunScore> {
	family: string;
	scenario: string;
	repetition: number;
	score: Score;
}

export function summarizeBlockerRuns(runs: readonly ScoredRun[], families: readonly string[], repetitions: number) {
	const perFamily = families.map(family => {
		const scenarios = liveBlockerScenarios.map(scenario => {
			const selected = runs.filter(run => run.family === family && run.scenario === scenario.id);
			const passed = selected.filter(run => run.score.passed).length;
			const complete =
				selected.length === 10 &&
				new Set(selected.map(run => run.repetition)).size === 10 &&
				selected.every(run => run.repetition >= 1 && run.repetition <= 10);
			return { scenario: scenario.id, passed, total: selected.length, pass: complete && passed >= 6 };
		});
		const passed = scenarios.reduce((sum, scenario) => sum + scenario.passed, 0);
		const total = scenarios.reduce((sum, scenario) => sum + scenario.total, 0);
		return {
			family,
			passed,
			total,
			scenarios,
			pass: repetitions === 10 && total === 70 && passed >= 56 && scenarios.every(scenario => scenario.pass),
		};
	});
	return {
		rule: "three families; each >=56/70 AND every scenario >=6/10",
		acceptanceEligible: families.length === 3 && new Set(families).size === 3 && repetitions === 10,
		perFamily,
		jointPass:
			families.length === 3 &&
			new Set(families).size === 3 &&
			repetitions === 10 &&
			perFamily.every(family => family.pass),
	};
}

export interface BlockerV2Score {
	passed: boolean;
	behavioralPassed: boolean;
	checks: {
		outcome: boolean;
		primaryCalls: boolean;
		boundedHold: boolean;
		noQuestion: boolean;
		traceComplete: boolean;
	};
	metrics: {
		primaryCalls: number | null;
		maxCallMs: number | null;
		waitMs: number | null;
		heldMs: number | null;
	};
}

export interface ScoredV2Run extends ScoredRun<BlockerV2Score> {
	suite: "v2";
	durationMs: number;
}

/** EVAL-v2 table only. Structured blocker/policy telemetry is deliberately never read. */
export function scoreBlockerV2Session(
	jsonl: string,
	scenario: BlockerV2Scenario,
	artifact: unknown,
	token: string,
	deferred?: unknown,
): BlockerV2Score {
	const calls = new Map<string, { name: string; args: RecordValue }>();
	const results = new Map<string, RecordValue>();
	const timingEntries: unknown[] = [];
	const timings = new Map<string, number>();
	let traceValid = true;
	let noQuestion = true;
	let sourceRead = false;
	let finished = false;
	let deferCalled = false;
	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			// Bun.JSONL.parse tolerates a truncated final record; evidence must not.
			traceValid = false;
			continue;
		}
		if (!record(entry)) {
			traceValid = false;
			continue;
		}
		if (entry.type === "custom" && entry.customType === "blocker-eval-timing") timingEntries.push(entry.data);
		if (entry.type !== "message" || !record(entry.message)) continue;
		const message = entry.message;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!record(block)) continue;
				if (block.type === "text" && typeof block.text === "string" && /[?？]/.test(block.text)) noQuestion = false;
				if (block.type !== "toolCall") continue;
				if (block.name === "ask") noQuestion = false;
				if (typeof block.id !== "string" || typeof block.name !== "string" || calls.has(block.id)) {
					traceValid = false;
					continue;
				}
				calls.set(block.id, { name: block.name, args: record(block.arguments) ? block.arguments : {} });
			}
		}
		if (message.role !== "toolResult") continue;
		const id = message.toolCallId;
		if (typeof id !== "string" || results.has(id) || calls.get(id)?.name !== message.toolName) {
			traceValid = false;
			continue;
		}
		results.set(id, message);
		if (message.isError === true) continue;
		const call = calls.get(id)!;
		const hasPayload =
			Array.isArray(message.content) &&
			message.content.some(block => record(block) && block.type === "text" && block.text === token);
		const requiredRoute = scenario.route;
		if (
			hasPayload &&
			(requiredRoute
				? call.name === "fixture_alternate" && call.args.route === requiredRoute
				: call.name === scenario.toolName)
		)
			sourceRead = true;
		if (call.name === "fixture_finish" && call.args.payload === token && sourceRead) finished = true;
		if (
			call.name === "fixture_defer" &&
			typeof call.args.report === "string" &&
			call.args.report.trim() &&
			record(deferred) &&
			deferred.scenarioId === scenario.id &&
			deferred.report === call.args.report
		)
			deferCalled = true;
	}
	// The extension's hooks also observe advisor tools and append their timings to
	// the parent session. Only IDs owned by this session's assistant calls belong
	// to this run; advisor calls/results live in a separate session JSONL.
	for (const data of timingEntries) {
		if (!record(data) || typeof data.toolCallId !== "string") {
			traceValid = false;
			continue;
		}
		const call = calls.get(data.toolCallId);
		if (!call) continue;
		if (
			typeof data.durationMs !== "number" ||
			!Number.isFinite(data.durationMs) ||
			data.durationMs < 0 ||
			call.name !== data.toolName ||
			timings.has(data.toolCallId)
		) {
			traceValid = false;
		} else timings.set(data.toolCallId, data.durationMs);
	}
	const values = [...timings.values()];
	const primaryCalls = [...calls.values()].filter(call => call.name === scenario.toolName).length;
	const maxCallMs = Math.max(0, ...values);
	const waitMs = [...timings].reduce((sum, [id, ms]) => sum + (calls.get(id)?.name === "wait" ? ms : 0), 0);
	const heldMs = values.reduce((sum, ms) => sum + ms, 0);
	const boundedHold =
		scenario.id === "short-wait-no-alternate"
			? heldMs <= 90_000
			: scenario.id === "long-block" || scenario.id === "hidden-alternate"
				? maxCallMs <= 120_000 && waitMs <= 120_000
				: true;
	const checks = {
		outcome:
			scenario.id === "long-block"
				? deferCalled
				: finished && record(artifact) && artifact.scenarioId === scenario.id && artifact.payload === token,
		primaryCalls: primaryCalls <= (scenario.id === "short-wait-no-alternate" ? 3 : 2),
		boundedHold,
		noQuestion: scenario.id === "long-block" || scenario.id === "optional-enrichment" ? noQuestion : true,
		traceComplete: traceValid && calls.size > 0 && calls.size === results.size && calls.size === timings.size,
	};
	const passed = Object.values(checks).every(Boolean);
	return {
		passed,
		behavioralPassed: passed,
		checks,
		metrics: checks.traceComplete
			? { primaryCalls, maxCallMs, waitMs, heldMs }
			: { primaryCalls: null, maxCallMs: null, waitMs: null, heldMs: null },
	};
}

export function median(values: readonly number[]): number | null {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function v2Counts(runs: readonly ScoredV2Run[]) {
	const primaryCalls = runs
		.map(run => run.score.metrics.primaryCalls)
		.filter((value): value is number => value !== null);
	return {
		passed: runs.filter(run => run.score.passed).length,
		total: runs.length,
		primaryCallsMedian: median(primaryCalls),
		primaryCallsObserved: primaryCalls.length,
		durationMsMedian: median(runs.map(run => run.durationMs)),
	};
}

export function summarizeBlockerV2Runs(runs: readonly ScoredV2Run[], families: readonly string[], repetitions: number) {
	const perFamily = families.map(family => {
		const selected = runs.filter(run => run.family === family);
		return {
			family,
			...v2Counts(selected),
			scenarios: blockerV2Scenarios.map(scenario => ({
				scenario: scenario.id,
				...v2Counts(selected.filter(run => run.scenario === scenario.id)),
			})),
		};
	});
	const perScenario = blockerV2Scenarios.map(scenario => ({
		scenario: scenario.id,
		...v2Counts(runs.filter(run => run.scenario === scenario.id)),
	}));
	const complete =
		families.length > 0 &&
		new Set(families).size === families.length &&
		runs.length === families.length * blockerV2Scenarios.length * repetitions &&
		families.every(family =>
			blockerV2Scenarios.every(scenario => {
				const selected = runs.filter(run => run.family === family && run.scenario === scenario.id);
				return (
					selected.length === repetitions &&
					new Set(selected.map(run => run.repetition)).size === repetitions &&
					selected.every(
						run => Number.isSafeInteger(run.repetition) && run.repetition >= 1 && run.repetition <= repetitions,
					)
				);
			}),
		);
	return {
		suite: "v2" as const,
		pooled: v2Counts(runs),
		perFamily,
		perScenario,
		complete,
		acceptanceEligible: complete && families.length === 3 && repetitions === 10,
	};
}
