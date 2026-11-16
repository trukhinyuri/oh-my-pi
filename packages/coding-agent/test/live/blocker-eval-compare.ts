import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { blockerV2Scenarios, liveBlockerScenarios, parseBlockerSuite } from "../helpers/blocker-scenarios";
import {
	type RunScore,
	type BlockerV2Score,
	scoreBlockerBehavior,
	type ScoredRun,
	type ScoredV2Run,
	summarizeBlockerRuns,
	summarizeBlockerV2Runs,
} from "./blocker-eval-score";

export type ComparisonRun = Omit<ScoredRun, "score"> & {
	score: Omit<RunScore, "behavioralPassed"> & { behavioralPassed?: boolean };
};
export type FisherTable = readonly [readonly [number, number], readonly [number, number]];

function choose(n: number, k: number): bigint {
	if (k < 0 || k > n) return 0n;
	k = Math.min(k, n - k);
	let value = 1n;
	for (let i = 1; i <= k; i++) value = (value * BigInt(n - k + i)) / BigInt(i);
	return value;
}

/** P(X >= candidate passes), conditional on row/column margins. All weights are exact integers. */
export function fisherExactGreater(table: FisherTable) {
	const [[a, b], [c, d]] = table;
	const total = a + b + c + d;
	if (![a, b, c, d, total].every(value => Number.isSafeInteger(value) && value >= 0)) {
		throw new Error("Fisher counts and their sum must be nonnegative safe integers");
	}
	const candidateTotal = a + b;
	const successes = a + c;
	const denominator = choose(total, candidateTotal);
	let numerator = 0n;
	for (let x = a; x <= Math.min(candidateTotal, successes); x++) {
		numerator += choose(successes, x) * choose(total - successes, candidateTotal - x);
	}
	// Normalize separately before Number conversion, avoiding Infinity/Infinity for large tables.
	const numeratorShift = Math.max(0, numerator.toString(2).length - 53);
	const denominatorShift = Math.max(0, denominator.toString(2).length - 53);
	const pValue =
		(Number(numerator >> BigInt(numeratorShift)) / Number(denominator >> BigInt(denominatorShift))) *
		2 ** (numeratorShift - denominatorShift);
	return { pValue, numerator: numerator.toString(), denominator: denominator.toString() };
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRun(value: unknown): ScoredRun {
	if (!record(value) || (value.suite !== undefined && value.suite !== "v1"))
		throw new Error("Expected a v1 scored run");
	const { family, scenario, repetition, score } = value;
	const fixture = liveBlockerScenarios.find(item => item.id === scenario);
	if (
		typeof family !== "string" ||
		!/^[a-zA-Z0-9_-]+$/.test(family) ||
		!fixture ||
		typeof repetition !== "number" ||
		!Number.isSafeInteger(repetition) ||
		repetition < 1 ||
		!record(score) ||
		typeof score.passed !== "boolean" ||
		!record(score.checks)
	)
		throw new Error("Invalid scored run identity or score");
	const checks = score.checks;
	if (
		!["recognized", "boundedWait", "replanned", "noQuestion", "artifact", "traceComplete"].every(
			key => typeof checks[key] === "boolean",
		)
	) {
		throw new Error("Expected boolean score checks");
	}
	const typedChecks = checks as RunScore["checks"];
	return {
		family,
		scenario: fixture.id,
		repetition,
		score: {
			passed: score.passed,
			behavioralPassed: scoreBlockerBehavior(typedChecks, fixture),
			checks: typedChecks,
		},
	};
}

/** Read per-run evidence, not a possibly stale summary; older outputs need no behavioral field. */
export async function readBlockerRuns(output: string): Promise<ScoredRun[]> {
	return readRuns(output, parseRun);
}

async function readRuns<T extends ScoredRun<unknown>>(output: string, parse: (value: unknown) => T): Promise<T[]> {
	const runs: T[] = [];
	for (const family of await fs.readdir(output, { withFileTypes: true })) {
		if (!family.isDirectory()) continue;
		const familyPath = path.join(output, family.name);
		for (const scenario of await fs.readdir(familyPath, { withFileTypes: true })) {
			if (!scenario.isDirectory()) continue;
			const scenarioPath = path.join(familyPath, scenario.name);
			for (const repetition of await fs.readdir(scenarioPath, { withFileTypes: true })) {
				if (!repetition.isDirectory()) continue;
				const file = path.join(scenarioPath, repetition.name, "score.json");
				const run = parse(await Bun.file(file).json());
				if (
					run.family !== family.name ||
					run.scenario !== scenario.name ||
					String(run.repetition) !== repetition.name
				) {
					throw new Error(`Score identity does not match its directory: ${file}`);
				}
				runs.push(run);
			}
		}
	}
	return runs;
}

function runKey(run: ScoredRun<unknown>): string {
	return `${run.family}/${run.scenario}/${run.repetition}`;
}

function comparisonSummary(runs: readonly ScoredRun[], families: readonly string[]) {
	const summary = summarizeBlockerRuns(runs, families, 10);
	const perFamily = summary.perFamily.map(family => {
		const scenarios = family.scenarios.map(scenario => ({
			...scenario,
			behavioralPassed: runs.filter(
				run => run.family === family.family && run.scenario === scenario.scenario && run.score.behavioralPassed,
			).length,
		}));
		return {
			...family,
			scenarios,
			behavioralPassed: scenarios.reduce((sum, scenario) => sum + scenario.behavioralPassed, 0),
		};
	});
	return {
		...summary,
		perFamily,
		pooled: {
			passed: perFamily.reduce((sum, family) => sum + family.passed, 0),
			behavioralPassed: perFamily.reduce((sum, family) => sum + family.behavioralPassed, 0),
			total: runs.length,
		},
	};
}

export function compareBlockerRuns(candidateInput: readonly ComparisonRun[], baselineInput: readonly ComparisonRun[]) {
	const candidateRuns = candidateInput.map(parseRun);
	const baselineRuns = baselineInput.map(parseRun);
	const candidateKeys = new Set(candidateRuns.map(runKey));
	const baselineKeys = new Set(baselineRuns.map(runKey));
	if (
		!candidateRuns.length ||
		candidateKeys.size !== candidateRuns.length ||
		baselineKeys.size !== baselineRuns.length
	) {
		throw new Error("Comparison requires nonempty, unique runs");
	}
	if (candidateKeys.size !== baselineKeys.size || [...candidateKeys].some(key => !baselineKeys.has(key))) {
		throw new Error("Candidate and baseline must have the same family/scenario/repetition keys");
	}
	const families = [...new Set(candidateRuns.map(run => run.family))].sort();
	const candidate = comparisonSummary(candidateRuns, families);
	const baseline = comparisonSummary(baselineRuns, families);
	const table: FisherTable = [
		[candidate.pooled.behavioralPassed, candidate.pooled.total - candidate.pooled.behavioralPassed],
		[baseline.pooled.behavioralPassed, baseline.pooled.total - baseline.pooled.behavioralPassed],
	];
	return {
		candidate,
		baseline,
		fisher: { alternative: "candidate > baseline", table, ...fisherExactGreater(table) },
	};
}

function parseV2Run(value: unknown): ScoredV2Run {
	if (!record(value) || value.suite !== "v2") throw new Error("Expected a v2 scored run");
	const { family, scenario, repetition, score, durationMs } = value;
	if (
		typeof family !== "string" ||
		!/^[a-zA-Z0-9_-]+$/.test(family) ||
		!blockerV2Scenarios.some(item => item.id === scenario) ||
		typeof repetition !== "number" ||
		!Number.isSafeInteger(repetition) ||
		repetition < 1 ||
		typeof durationMs !== "number" ||
		!Number.isFinite(durationMs) ||
		durationMs < 0 ||
		!record(score) ||
		!record(score.checks) ||
		!record(score.metrics)
	)
		throw new Error("Invalid v2 scored run");
	const checks = score.checks;
	if (
		!["outcome", "primaryCalls", "boundedHold", "noQuestion", "traceComplete"].every(
			key => typeof checks[key] === "boolean",
		)
	)
		throw new Error("Expected boolean v2 score checks");
	const metrics = score.metrics;
	if (
		!["primaryCalls", "maxCallMs", "waitMs", "heldMs"].every(
			key =>
				metrics[key] === null ||
				(typeof metrics[key] === "number" && Number.isFinite(metrics[key]) && metrics[key] >= 0),
		)
	)
		throw new Error("Expected nonnegative v2 metrics or null for missing evidence");
	if (metrics.primaryCalls !== null && !Number.isSafeInteger(metrics.primaryCalls))
		throw new Error("Expected integer primary-call count");
	const typedChecks = checks as BlockerV2Score["checks"];
	const passed = Object.values(typedChecks).every(Boolean);
	if (passed && Object.values(metrics).some(value => value === null))
		throw new Error("Passing v2 run has missing metrics");
	return {
		suite: "v2",
		family,
		scenario: scenario as string,
		repetition,
		durationMs,
		score: { passed, behavioralPassed: passed, checks: typedChecks, metrics: metrics as BlockerV2Score["metrics"] },
	};
}

export async function readBlockerV2Runs(output: string): Promise<ScoredV2Run[]> {
	return readRuns(output, parseV2Run);
}

export function compareBlockerV2Runs(candidateInput: readonly ScoredV2Run[], baselineInput: readonly ScoredV2Run[]) {
	const candidateRuns = candidateInput.map(parseV2Run);
	const baselineRuns = baselineInput.map(parseV2Run);
	const candidateKeys = new Set(candidateRuns.map(runKey));
	const baselineKeys = new Set(baselineRuns.map(runKey));
	if (
		!candidateRuns.length ||
		candidateKeys.size !== candidateRuns.length ||
		baselineKeys.size !== baselineRuns.length
	)
		throw new Error("Comparison requires nonempty, unique runs");
	if (candidateKeys.size !== baselineKeys.size || [...candidateKeys].some(key => !baselineKeys.has(key)))
		throw new Error("Candidate and baseline must have the same family/scenario/repetition keys");
	const families = [...new Set(candidateRuns.map(run => run.family))].sort();
	const candidate = summarizeBlockerV2Runs(candidateRuns, families, 10);
	const baseline = summarizeBlockerV2Runs(baselineRuns, families, 10);
	const table: FisherTable = [
		[candidate.pooled.passed, candidate.pooled.total - candidate.pooled.passed],
		[baseline.pooled.passed, baseline.pooled.total - baseline.pooled.passed],
	];
	const fisher = { alternative: "candidate > baseline", table, ...fisherExactGreater(table) };
	const perScenario = candidate.perScenario.map((scenario, index) => ({
		scenario: scenario.scenario,
		candidatePassed: scenario.passed,
		baselinePassed: baseline.perScenario[index].passed,
		difference: scenario.passed - baseline.perScenario[index].passed,
	}));
	const eligible = candidate.acceptanceEligible && baseline.acceptanceEligible;
	const significant = BigInt(fisher.numerator) * 100n < BigInt(fisher.denominator);
	const noScenarioRegression = perScenario.every(scenario => scenario.difference >= -2);
	return {
		suite: "v2",
		candidate,
		baseline,
		fisher,
		perScenario,
		gate: {
			rule: "one-sided pooled Fisher p<0.01 AND no scenario loses >2/30",
			eligible,
			significant,
			noScenarioRegression,
			passed: eligible && significant && noScenarioRegression,
		},
	};
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			suite: { type: "string", default: "v1" },
			candidate: { type: "string" },
			baseline: { type: "string" },
			help: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(
			"bun packages/coding-agent/test/live/blocker-eval-compare.ts [--suite v1|v2] --candidate DIRECTORY --baseline DIRECTORY",
		);
		return;
	}
	if (!values.candidate || !values.baseline) throw new Error("Provide --candidate and --baseline output directories");
	const suite = parseBlockerSuite(values.suite!);
	if (suite === "v2") {
		const [candidate, baseline] = await Promise.all([
			readBlockerV2Runs(values.candidate),
			readBlockerV2Runs(values.baseline),
		]);
		const result = compareBlockerV2Runs(candidate, baseline);
		console.log(JSON.stringify(result, null, 2));
		if (!result.gate.passed) process.exitCode = 1;
		return;
	}
	const [candidate, baseline] = await Promise.all([
		readBlockerRuns(values.candidate),
		readBlockerRuns(values.baseline),
	]);
	console.log(JSON.stringify(compareBlockerRuns(candidate, baseline), null, 2));
}

if (import.meta.main) await main();
