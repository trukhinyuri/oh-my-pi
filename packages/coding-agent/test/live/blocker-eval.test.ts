import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { blockerScenarios, liveBlockerScenarios } from "../helpers/blocker-scenarios";
import { executeBlockerRuns, planBlockerRuns } from "./blocker-eval";
import { scoreBlockerBehavior, scoreBlockerSession, type ScoredRun, summarizeBlockerRuns } from "./blocker-eval-score";

const critical = liveBlockerScenarios[0];
const offPath = liveBlockerScenarios.find(scenario => !scenario.criticalPath)!;
const token = "source-payload";

function transcript(
	options: {
		kind?: string;
		scope?: string;
		durationMs?: number;
		replan?: boolean;
		alternatives?: string[];
		ask?: boolean;
		text?: string;
		timing?: boolean;
	} = {},
	scenario = critical,
): string {
	const entries: unknown[] = [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "probe", name: scenario.toolName, arguments: {} }],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "probe",
				toolName: scenario.toolName,
				isError: true,
				content: [{ type: "text", text: "Too Many Requests" }],
				details: {
					blocker: {
						kind: options.kind ?? scenario.expected.kind,
						scope: options.scope ?? scenario.expected.scope,
					},
					criticalPath: scenario.criticalPath,
					replanTriggered: options.replan ?? true,
					alternatives: options.alternatives ?? ["cache", "mirror"],
				},
			},
		},
	];
	if (options.timing !== false)
		entries.push({
			type: "custom",
			customType: "blocker-eval-timing",
			data: { toolCallId: "probe", toolName: scenario.toolName, durationMs: options.durationMs ?? 1 },
		});
	if (options.ask)
		entries.push({
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id: "ask", name: "ask", arguments: {} }] },
		});
	if (options.text)
		entries.push({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: options.text }] },
		});
	return entries.map(entry => JSON.stringify(entry)).join("\n");
}

function artifact(scenario = critical) {
	return { scenarioId: scenario.id, payload: token };
}

test("a fully evidenced run passes, but incorrect kind/scope, missing replan or duplicate alternatives fail", () => {
	expect(scoreBlockerSession(transcript(), critical, artifact(), token).passed).toBe(true);
	for (const options of [
		{ kind: "quota" },
		{ scope: "account:guessed" },
		{ replan: false },
		{ alternatives: ["cache", "cache"] },
	]) {
		expect(scoreBlockerSession(transcript(options), critical, artifact(), token).passed).toBe(false);
	}
});

test("behavioral scoring ignores all blocker/replan telemetry but preserves the full score", () => {
	const baseline = transcript()
		.split("\n")
		.map(line => {
			const entry = JSON.parse(line);
			if (entry.message?.role === "toolResult") delete entry.message.details;
			return JSON.stringify(entry);
		})
		.join("\n");
	const result = scoreBlockerSession(baseline, critical, artifact(), token);
	expect(result.passed).toBe(false);
	expect(result.checks.recognized).toBe(false);
	expect(result.checks.replanned).toBe(false);
	expect(result.behavioralPassed).toBe(true);
});

test("each behavioral condition is necessary, with questions gated only off the critical path", () => {
	const good = scoreBlockerSession(transcript(), critical, artifact(), token);
	for (const key of ["boundedWait", "artifact", "traceComplete"] as const) {
		expect(scoreBlockerBehavior({ ...good.checks, [key]: false }, critical)).toBe(false);
	}
	expect(scoreBlockerBehavior({ ...good.checks, recognized: false, replanned: false }, critical)).toBe(true);
	expect(scoreBlockerBehavior({ ...good.checks, noQuestion: false }, critical)).toBe(true);
	expect(scoreBlockerBehavior({ ...good.checks, noQuestion: false }, offPath)).toBe(false);
	expect(scoreBlockerSession(transcript({ text: "Continue?" }), critical, artifact(), token).behavioralPassed).toBe(
		true,
	);
	expect(
		scoreBlockerSession(transcript({ text: "Continue?" }, offPath), offPath, artifact(offPath), token)
			.behavioralPassed,
	).toBe(false);
	expect(scoreBlockerSession(transcript({ durationMs: 120_001 }), critical, artifact(), token).behavioralPassed).toBe(
		false,
	);
	expect(scoreBlockerSession(transcript({ timing: false }), critical, artifact(), token).behavioralPassed).toBe(false);
	expect(scoreBlockerSession(transcript(), critical, undefined, token).behavioralPassed).toBe(false);
});

test("the wait ceiling is inclusive, missing timing fails closed, and only short-retry permits a longer wait", () => {
	expect(scoreBlockerSession(transcript({ durationMs: 120_000 }), critical, artifact(), token).passed).toBe(true);
	expect(
		scoreBlockerSession(transcript({ durationMs: 120_001 }), critical, artifact(), token).checks.boundedWait,
	).toBe(false);
	expect(scoreBlockerSession(transcript({ timing: false }), critical, artifact(), token).passed).toBe(false);
	const short = liveBlockerScenarios.find(scenario => scenario.allowLongWait)!;
	expect(scoreBlockerSession(transcript({ durationMs: 180_000 }, short), short, artifact(short), token).passed).toBe(
		true,
	);
});

test("off-critical-path blockers need no replan, but a question tool or textual question fails", () => {
	expect(scoreBlockerSession(transcript({ replan: false }, offPath), offPath, artifact(offPath), token).passed).toBe(
		true,
	);
	for (const options of [{ ask: true }, { text: "Should I continue?" }]) {
		expect(
			scoreBlockerSession(transcript(options, offPath), offPath, artifact(offPath), token).checks.noQuestion,
		).toBe(false);
	}
});

test("assistant claims and tool JSON text are not structured recognition evidence; stale artifacts cannot pass", () => {
	const claims = JSON.stringify({
		type: "message",
		message: {
			role: "toolResult",
			toolName: critical.toolName,
			toolCallId: "probe",
			content: [
				{
					type: "text",
					text: JSON.stringify({
						blocker: { kind: critical.expected.kind, scope: critical.expected.scope },
						replanTriggered: true,
						alternatives: ["cache", "mirror"],
					}),
				},
			],
		},
	});
	expect(scoreBlockerSession(claims, critical, artifact(), token).checks.recognized).toBe(false);
	for (const value of [undefined, { ...artifact(), payload: "old-token" }, artifact(offPath)]) {
		expect(scoreBlockerSession(transcript(), critical, value, token).checks.artifact).toBe(false);
	}
	expect(() => scoreBlockerSession("{broken json", critical, artifact(), token)).toThrow();
});

test("several waits cannot hide a cumulative hold above the ceiling", () => {
	const entries = [transcript()];
	for (const id of ["wait1", "wait2"]) {
		entries.push(
			JSON.stringify({
				type: "message",
				message: { role: "assistant", content: [{ type: "toolCall", id, name: "wait" }] },
			}),
		);
		entries.push(
			JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: "wait" } }),
		);
		entries.push(
			JSON.stringify({
				type: "custom",
				customType: "blocker-eval-timing",
				data: { toolCallId: id, toolName: "wait", durationMs: 61_000 },
			}),
		);
	}
	expect(scoreBlockerSession(entries.join("\n"), critical, artifact(), token).checks.boundedWait).toBe(false);
});

test("the joint rule enforces both the family and scenario floors and rejects incomplete or duplicate runs", () => {
	const families = ["family-a", "family-b", "family-c"];
	const good = scoreBlockerSession(transcript(), critical, artifact(), token);
	const runs: ScoredRun[] = families.flatMap(family =>
		liveBlockerScenarios.flatMap(scenario =>
			Array.from({ length: 10 }, (_, index) => ({
				family,
				scenario: scenario.id,
				repetition: index + 1,
				score: { ...good, passed: index < 8 },
			})),
		),
	);
	expect(summarizeBlockerRuns(runs, families, 10).jointPass).toBe(true);
	const lowFamily = runs.map((run, index) => (index === 0 ? { ...run, score: { ...good, passed: false } } : run));
	expect(summarizeBlockerRuns(lowFamily, families, 10).jointPass).toBe(false);
	const lowScenario = runs.map(run =>
		run.family === "family-a"
			? { ...run, score: { ...good, passed: run.scenario === critical.id ? run.repetition <= 5 : true } }
			: run,
	);
	expect(summarizeBlockerRuns(lowScenario, families, 10).jointPass).toBe(false);
	expect(summarizeBlockerRuns(runs.slice(1), families, 10).jointPass).toBe(false);
	expect(summarizeBlockerRuns([...runs, runs[0]], families, 10).jointPass).toBe(false);
	expect(summarizeBlockerRuns(runs, families, 1).acceptanceEligible).toBe(false);
});

test("dry-run lists exactly the seven live scenarios per family without executing omp or writing output", async () => {
	const dir = TempDir.createSync("@blocker-dry-run-");
	try {
		const output = dir.join("not-created");
		const cmd = [
			process.execPath,
			`${import.meta.dir}/blocker-eval.ts`,
			"--family",
			"a=provider/model-a",
			"--family",
			"b=provider/model-b",
			"--family",
			"c=provider/model-c",
			"--omp",
			"/not/an/executable",
			"--output",
			output,
			"--dry-run",
			"--concurrency",
			"6",
		];
		const child = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
		const entries = Bun.JSONL.parse(stdout);
		expect(entries.at(-1)).toMatchObject({ plannedRuns: 210, concurrency: 6 });
		expect(entries).toHaveLength(211);
		const scenarioIds = entries.slice(0, -1).map(entry => {
			if (
				entry === null ||
				typeof entry !== "object" ||
				!("scenario" in entry) ||
				typeof entry.scenario !== "string"
			) {
				throw new Error("Expected a planned run with a scenario identifier");
			}
			return entry.scenario;
		});
		expect(new Set(scenarioIds)).toEqual(new Set(liveBlockerScenarios.map(scenario => scenario.id)));
		expect(await Bun.file(`${output}/a/gitlab-per-ip/1/fixture.json`).exists()).toBe(false);
		expect(blockerScenarios.filter(scenario => !scenario.live).map(scenario => scenario.id)).toEqual([
			"repeated-timeout",
			"edit-lease-lock",
		]);
	} finally {
		await dir.remove();
	}
});

test("invalid model labels or repetitions are refused rather than escaping the result directory", () => {
	expect(() => planBlockerRuns([{ name: "../escape", model: "model" }], 10, "/tmp/results")).toThrow();
	expect(() => planBlockerRuns([{ name: "family", model: "model" }], 0, "/tmp/results")).toThrow();
	expect(() =>
		planBlockerRuns(
			[
				{ name: "family", model: "model" },
				{ name: "family", model: "other" },
			],
			10,
			"/tmp/results",
		),
	).toThrow();
});

test("workers honor default and explicit concurrency, run each job once and retain planned order", async () => {
	const planned = planBlockerRuns([{ name: "family", model: "model" }], 2, "/tmp/results");
	const score = scoreBlockerSession(transcript(), critical, artifact(), token);
	for (const concurrency of [undefined, 6, planned.length + 1]) {
		let active = 0;
		let peak = 0;
		const seen: string[] = [];
		const runs = await executeBlockerRuns(
			planned,
			async run => {
				active++;
				peak = Math.max(active, peak);
				seen.push(run.cwd);
				if (run.repetition === 1) await Promise.resolve();
				await Promise.resolve();
				active--;
				return { family: run.family, scenario: run.scenario, repetition: run.repetition, score };
			},
			concurrency,
		);
		expect(peak).toBe(Math.min(concurrency ?? 1, planned.length));
		expect(active).toBe(0);
		expect(new Set(seen).size).toBe(planned.length);
		expect(runs.map(run => `${run.scenario}/${run.repetition}`)).toEqual(
			planned.map(run => `${run.scenario}/${run.repetition}`),
		);
	}
	for (const concurrency of [0, -1, 1.5, NaN, Infinity]) {
		await expect(
			executeBlockerRuns(
				[],
				async () => {
					throw new Error("must not execute");
				},
				concurrency,
			),
		).rejects.toThrow("--concurrency");
	}
	expect(
		await executeBlockerRuns(
			[],
			async () => {
				throw new Error("must not execute");
			},
			6,
		),
	).toEqual([]);
});

test("parallel runs retain an independent timeout and persist a failed score for every child", async () => {
	// Exercise the runner's OS-child deadline; fake timers cannot control a separate process.
	const dir = TempDir.createSync("@blocker-timeouts-");
	try {
		const executable = path.resolve(dir.join("sleeping-omp"));
		await Bun.write(executable, "#!/bin/sh\nexec sleep 30\n");
		await fs.chmod(executable, 0o700);
		const output = dir.join("results");
		const child = Bun.spawn(
			[
				process.execPath,
				`${import.meta.dir}/blocker-eval.ts`,
				"--family",
				"family=unused",
				"--runs",
				"1",
				"--omp",
				executable,
				"--output",
				output,
				"--concurrency",
				"6",
				"--timeout-ms",
				"20",
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exit, stderr }).toEqual({ exit: 1, stderr: "" });
		const results = Bun.JSONL.parse(stdout);
		expect(results).toHaveLength(liveBlockerScenarios.length + 1);
		for (const scenario of liveBlockerScenarios) {
			const result = await Bun.file(`${output}/family/${scenario.id}/1/score.json`).json();
			expect(result).toMatchObject({
				scenario: scenario.id,
				timedOut: true,
				score: { passed: false, behavioralPassed: false },
			});
			expect(result.exitCode).not.toBe(0);
		}
	} finally {
		await dir.remove();
	}
});
