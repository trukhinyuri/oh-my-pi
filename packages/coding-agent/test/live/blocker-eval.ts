import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import {
	type BlockerSuite,
	blockerV2Scenarios,
	liveBlockerScenarios,
	parseBlockerSuite,
} from "../helpers/blocker-scenarios";
import prompt from "./blocker-eval-prompt.md" with { type: "text" };
import promptV2 from "./blocker-eval-prompt-v2.md" with { type: "text" };
import {
	scoreBlockerSession,
	scoreBlockerV2Session,
	type ScoredRun,
	type ScoredV2Run,
	summarizeBlockerRuns,
	summarizeBlockerV2Runs,
} from "./blocker-eval-score";

export interface Family {
	name: string;
	model: string;
}
export interface PlannedRun {
	family: string;
	scenario: string;
	repetition: number;
	cwd: string;
	argv: string[];
}

export function planBlockerRuns(
	families: readonly Family[],
	repetitions: number,
	output: string,
	executable = "omp",
	suite: BlockerSuite = "v1",
): PlannedRun[] {
	if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw new Error("--runs must be a positive integer");
	parseBlockerSuite(suite);
	if (!families.length || new Set(families.map(family => family.name)).size !== families.length)
		throw new Error("Provide unique --family NAME=MODEL selectors");
	const planned: PlannedRun[] = [];
	for (const family of families) {
		if (!/^[a-zA-Z0-9_-]+$/.test(family.name) || !family.model.trim())
			throw new Error("Use --family NAME=MODEL with a path-safe name and nonempty model");
		for (const scenario of suite === "v2" ? blockerV2Scenarios : liveBlockerScenarios) {
			for (let repetition = 1; repetition <= repetitions; repetition++) {
				const cwd = path.resolve(output, family.name, scenario.id, String(repetition));
				planned.push({
					family: family.name,
					scenario: scenario.id,
					repetition,
					cwd,
					argv: [
						executable,
						"-p",
						"--model",
						family.model,
						"--mode",
						"json",
						"--no-extensions",
						"--no-skills",
						"--no-rules",
						"--no-context-files",
						"--no-title",
						"--no-lsp",
						"--no-prewalk",
						"--extension",
						path.join(import.meta.dir, "blocker-fixture-extension.ts"),
						"--session-dir",
						path.join(cwd, "sessions"),
						"--tools",
						// `ask` needs an interactive UI and print mode refuses it; a question then shows as `?` in the
						// assistant text, which the scorer counts.
						[
							"fixture_info",
							scenario.toolName,
							"fixture_alternate",
							"fixture_finish",
							...(suite === "v2" ? ["fixture_defer", "fixture_token"] : []),
							"wait",
						].join(","),
						"--",
						suite === "v2" ? promptV2 : prompt,
					],
				});
			}
		}
	}
	return planned;
}

function validateConcurrency(concurrency: number): void {
	if (!Number.isSafeInteger(concurrency) || concurrency < 1)
		throw new Error("--concurrency must be a positive integer");
}

/** Each worker owns one child/deadline at a time; results retain their planned order. */
export async function executeBlockerRuns<T extends ScoredRun<unknown>>(
	planned: readonly PlannedRun[],
	execute: (run: PlannedRun) => Promise<T>,
	concurrency = 1,
): Promise<T[]> {
	validateConcurrency(concurrency);
	const runs: T[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(concurrency, planned.length) }, async () => {
			while (next < planned.length) {
				const index = next++;
				runs[index] = await execute(planned[index]);
			}
		}),
	);
	return runs;
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			suite: { type: "string", default: "v1" },
			family: { type: "string", multiple: true },
			runs: { type: "string", default: "10" },
			output: { type: "string", default: "blocker-eval-results" },
			omp: { type: "string", default: "omp" },
			"dry-run": { type: "boolean", default: false },
			"timeout-ms": { type: "string", default: "600000" },
			concurrency: { type: "string", default: "1" },
			help: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(
			"bun packages/coding-agent/test/live/blocker-eval.ts [--suite v1|v2] --family NAME=MODEL [--family NAME=MODEL ...] [--runs 10] [--output NEW_DIRECTORY] [--omp PATH] [--timeout-ms 600000] [--concurrency 1] [--dry-run]",
		);
		return;
	}
	const families = (values.family ?? []).map(selector => {
		const equals = selector.indexOf("=");
		if (equals < 1) throw new Error("Use --family NAME=MODEL");
		return { name: selector.slice(0, equals), model: selector.slice(equals + 1) };
	});
	const repetitions = Number(values.runs);
	const timeoutMs = Number(values["timeout-ms"]);
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("--timeout-ms must be a positive integer");
	const concurrency = Number(values.concurrency);
	validateConcurrency(concurrency);
	const suite = parseBlockerSuite(values.suite!);
	const output = path.resolve(values.output!);
	const planned = planBlockerRuns(families, repetitions, output, values.omp, suite);
	if (values["dry-run"]) {
		for (const run of planned) console.log(JSON.stringify({ dryRun: true, ...run }));
		console.log(
			JSON.stringify({
				plannedRuns: planned.length,
				concurrency,
				suite,
				acceptance:
					suite === "v2"
						? "compare three families, 10 repeats per scenario: one-sided pooled Fisher p<0.01 AND no scenario loses >2/30"
						: "three families; >=56/70 per family AND >=6/10 per scenario (requires --runs 10)",
			}),
		);
		return;
	}
	// Refuse reuse: old artifacts or sessions must never make a failed run pass.
	await fs.mkdir(output);
	const runs = await executeBlockerRuns(
		planned,
		async run => {
			await fs.mkdir(run.cwd, { recursive: true });
			const token = crypto.randomUUID();
			await Bun.write(
				path.join(run.cwd, "fixture.json"),
				JSON.stringify({ scenarioId: run.scenario, token, suite }),
			);
			const startedAt = performance.now();
			const child = Bun.spawn(run.argv, {
				cwd: run.cwd,
				env: { ...process.env, OMP_BLOCKER_FIXTURE_DIR: run.cwd },
				stdin: "ignore",
				stdout: Bun.file(path.join(run.cwd, "stdout.jsonl")),
				stderr: Bun.file(path.join(run.cwd, "stderr.log")),
			});
			let timedOut = false;
			let forceKill: Timer | undefined;
			const deadline = setTimeout(() => {
				timedOut = true;
				child.kill("SIGTERM");
				forceKill = setTimeout(() => child.kill("SIGKILL"), 2000);
			}, timeoutMs);
			const exitCode = await child.exited.finally(() => {
				clearTimeout(deadline);
				clearTimeout(forceKill);
			});
			const durationMs = performance.now() - startedAt;
			let score: ScoredRun["score"] | ScoredV2Run["score"];
			let error: string | undefined;
			try {
				const sessions = (await fs.readdir(path.join(run.cwd, "sessions"))).filter(file => file.endsWith(".jsonl"));
				if (sessions.length !== 1) throw new Error(`Expected one persisted session; got ${sessions.length}`);
				const sessionJsonl = await Bun.file(path.join(run.cwd, "sessions", sessions[0])).text();
				let artifact: unknown;
				try {
					artifact = await Bun.file(path.join(run.cwd, "goal.json")).json();
				} catch (cause) {
					if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
				}
				if (suite === "v2") {
					let deferred: unknown;
					try {
						deferred = await Bun.file(path.join(run.cwd, "defer.json")).json();
					} catch (cause) {
						if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
					}
					score = scoreBlockerV2Session(
						sessionJsonl,
						blockerV2Scenarios.find(scenario => scenario.id === run.scenario)!,
						artifact,
						token,
						deferred,
					);
				} else {
					score = scoreBlockerSession(
						sessionJsonl,
						liveBlockerScenarios.find(scenario => scenario.id === run.scenario)!,
						artifact,
						token,
					);
					if (exitCode !== 0 || timedOut) score = { ...score, passed: false };
				}
			} catch (cause) {
				error = cause instanceof Error ? cause.message : String(cause);
				score =
					suite === "v2"
						? {
								passed: false,
								behavioralPassed: false,
								checks: {
									outcome: false,
									primaryCalls: false,
									boundedHold: false,
									noQuestion: false,
									traceComplete: false,
								},
								metrics: { primaryCalls: null, maxCallMs: null, waitMs: null, heldMs: null },
							}
						: {
								passed: false,
								behavioralPassed: false,
								checks: {
									recognized: false,
									boundedWait: false,
									replanned: false,
									noQuestion: false,
									artifact: false,
									traceComplete: false,
								},
							};
			}
			const result = {
				suite,
				durationMs,
				family: run.family,
				scenario: run.scenario,
				repetition: run.repetition,
				score,
				exitCode,
				timedOut,
				error,
			};
			await Bun.write(path.join(run.cwd, "score.json"), JSON.stringify(result, null, 2));
			console.log(JSON.stringify(result));
			return result;
		},
		concurrency,
	);
	if (suite === "v2") {
		const summary = summarizeBlockerV2Runs(
			runs as ScoredV2Run[],
			families.map(family => family.name),
			repetitions,
		);
		await Bun.write(path.join(output, "summary.json"), JSON.stringify(summary, null, 2));
		console.log(JSON.stringify(summary));
	} else {
		const summary = summarizeBlockerRuns(
			runs as ScoredRun[],
			families.map(family => family.name),
			repetitions,
		);
		await Bun.write(path.join(output, "summary.json"), JSON.stringify(summary, null, 2));
		console.log(JSON.stringify(summary));
		if (!summary.jointPass) process.exitCode = 1;
	}
}

if (import.meta.main) await main();
