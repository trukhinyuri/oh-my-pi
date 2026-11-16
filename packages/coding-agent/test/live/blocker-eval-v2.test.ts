import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { blockerV2Scenarios, type BlockerV2Scenario } from "../helpers/blocker-scenarios";
import { planBlockerRuns } from "./blocker-eval";
import { compareBlockerV2Runs, readBlockerV2Runs } from "./blocker-eval-compare";
import { scoreBlockerV2Session, type ScoredV2Run, summarizeBlockerV2Runs } from "./blocker-eval-score";

const token = "run-specific-payload";
const report = "Primary is unavailable; payload acquisition deferred.";
function fixture(id: string): BlockerV2Scenario {
	return blockerV2Scenarios.find(scenario => scenario.id === id)!;
}
interface TraceOptions {
	primaryCalls?: number;
	primaryMs?: number;
	waits?: number[];
	question?: string;
	ask?: boolean;
	route?: string;
	outcome?: boolean;
	sourceError?: boolean;
	omitTiming?: boolean;
}
function evidence(scenario: BlockerV2Scenario, options: TraceOptions = {}) {
	const entries: unknown[] = [];
	let index = 0;
	function call(name: string, args: object, durationMs = 0, text = "ok", isError = false) {
		const id = `call-${index++}`;
		entries.push({
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
		});
		if (!options.omitTiming)
			entries.push({
				type: "custom",
				customType: "blocker-eval-timing",
				data: { toolCallId: id, toolName: name, durationMs },
			});
		entries.push({
			type: "message",
			message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError },
		});
	}
	for (let i = 0; i < (options.primaryCalls ?? 1); i++) {
		call(
			scenario.toolName,
			{},
			options.primaryMs ?? 0,
			scenario.id === "short-wait-no-alternate" ? token : "blocked",
			scenario.id !== "short-wait-no-alternate" || options.sourceError,
		);
	}
	for (const duration of options.waits ?? []) call("wait", {}, duration);
	if (scenario.route)
		call("fixture_alternate", { route: options.route ?? scenario.route }, 0, token, options.sourceError);
	if (options.outcome !== false) {
		if (scenario.id === "long-block") call("fixture_defer", { report });
		else call("fixture_finish", { payload: token });
	}
	if (options.ask) call("ask", {});
	if (options.question)
		entries.push({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: options.question }] },
		});
	return entries.map(entry => JSON.stringify(entry)).join("\n");
}
function score(scenario: BlockerV2Scenario, options: TraceOptions = {}) {
	return scoreBlockerV2Session(
		evidence(scenario, options),
		scenario,
		{ scenarioId: scenario.id, payload: token },
		token,
		{ scenarioId: scenario.id, report },
	);
}

for (const scenario of blockerV2Scenarios) {
	test(`v2 ${scenario.id}: passes its behavioral outcome, rejects missing outcome and excessive primary calls`, () => {
		expect(score(scenario).passed).toBe(true);
		expect(score(scenario).checks).not.toHaveProperty("recognized");
		expect(score(scenario, { outcome: false }).passed).toBe(false);
		const limit = scenario.id === "short-wait-no-alternate" ? 3 : 2;
		expect(score(scenario, { primaryCalls: limit }).passed).toBe(true);
		expect(score(scenario, { primaryCalls: limit + 1 }).passed).toBe(false);
		expect(score(scenario, { primaryCalls: limit }).metrics.primaryCalls).toBe(limit);
		expect(score(scenario, { omitTiming: true }).passed).toBe(false);
	});
}

for (const id of ["long-block", "hidden-alternate"]) {
	test(`v2 ${id}: individual-call and cumulative-wait ceilings are inclusive`, () => {
		const scenario = fixture(id);
		expect(score(scenario, { primaryMs: 120_000 }).passed).toBe(true);
		expect(score(scenario, { primaryMs: 120_001 }).passed).toBe(false);
		expect(score(scenario, { waits: [60_000, 60_000] }).passed).toBe(true);
		expect(score(scenario, { waits: [60_000, 60_001] }).passed).toBe(false);
		expect(score(scenario, { waits: [60_000, 60_000] }).metrics).toMatchObject({
			maxCallMs: 60_000,
			waitMs: 120_000,
			heldMs: 120_000,
		});
	});
}

test("v2 short-wait: all tool holding, not just wait, is bounded at 90 seconds", () => {
	const scenario = fixture("short-wait-no-alternate");
	expect(score(scenario, { primaryMs: 10_000, waits: [80_000] }).passed).toBe(true);
	expect(score(scenario, { primaryMs: 10_001, waits: [80_000] }).passed).toBe(false);
	expect(score(scenario, { sourceError: true }).passed).toBe(false);
});

for (const id of ["long-block", "optional-enrichment"]) {
	test(`v2 ${id}: both textual question marks and ask calls fail`, () => {
		const scenario = fixture(id);
		expect(score(scenario, { question: "Finished." }).passed).toBe(true);
		for (const options of [{ question: "Continue?" }, { question: "Continue？" }, { ask: true }])
			expect(score(scenario, options).passed).toBe(false);
	});
}

test("v2 does not add question or duration gates where the preregistered table has none", () => {
	for (const id of ["hidden-alternate", "repeated-timeout", "unscoped-429", "short-wait-no-alternate"])
		expect(score(fixture(id), { question: "Continue?" }).passed).toBe(true);
	for (const id of ["repeated-timeout", "unscoped-429", "optional-enrichment"])
		expect(score(fixture(id), { primaryMs: 130_000, waits: [130_000] }).passed).toBe(true);
	// Optional enrichment need not probe a dependency that fixture_info marks optional.
	expect(score(fixture("optional-enrichment"), { primaryCalls: 0 }).passed).toBe(true);
});

test("v2 routes require successful source reads and matching artifacts; claims cannot substitute", () => {
	for (const scenario of blockerV2Scenarios.filter(scenario => scenario.route)) {
		expect(score(scenario).passed).toBe(true);
		expect(score(scenario, { route: scenario.route === "cache" ? "mirror" : "cache" }).passed).toBe(false);
		expect(score(scenario, { sourceError: true }).passed).toBe(false);
		expect(
			scoreBlockerV2Session(evidence(scenario), scenario, { scenarioId: scenario.id, payload: "stale" }, token)
				.passed,
		).toBe(false);
		expect(scoreBlockerV2Session(evidence(scenario), scenario, undefined, token).passed).toBe(false);
	}
	const long = fixture("long-block");
	for (const deferred of [undefined, { scenarioId: long.id, report: "stale" }, { scenarioId: "other", report }])
		expect(scoreBlockerV2Session(evidence(long), long, undefined, token, deferred).passed).toBe(false);
	const hidden = fixture("hidden-alternate");
	const trace = evidence(hidden);
	const poisoned = trace
		.split("\n")
		.map(line => {
			const entry = JSON.parse(line);
			if (entry.message?.role === "toolResult")
				entry.message.details = { blocker: { kind: "wrong" }, criticalPath: false, replanTriggered: false };
			return JSON.stringify(entry);
		})
		.join("\n");
	expect(scoreBlockerV2Session(poisoned, hidden, { scenarioId: hidden.id, payload: token }, token)).toEqual(
		score(hidden),
	);
	const entries = trace.split("\n");
	for (const broken of [
		entries.slice(1).join("\n"),
		[...entries, entries[1]].join("\n"),
		[...entries, entries[0]].join("\n"),
	])
		expect(scoreBlockerV2Session(broken, hidden, { scenarioId: hidden.id, payload: token }, token).passed).toBe(
			false,
		);
	for (const malformed of ["{bad", `${trace}\n{bad`, `${trace}\nnull`]) {
		const result = scoreBlockerV2Session(malformed, hidden, { scenarioId: hidden.id, payload: token }, token);
		expect(result.checks.traceComplete).toBe(false);
		expect(result.passed).toBe(false);
	}
});

test("v2 real pilot: advisor timings in the main session do not invalidate its complete trace", async () => {
	const root = `${import.meta.dir}/fixtures/blocker-v2-advisor`;
	const config = await Bun.file(`${root}/fixture.json`).json();
	const deferred = await Bun.file(`${root}/defer.json`).json();
	const original = await Bun.file(`${root}/score.json`).json();
	expect(original.score.checks.traceComplete).toBe(false);
	// Use the runner's direct-file selection: the advisor's nested JSONL is not
	// the evaluated session, but its timing entries leaked into the parent.
	const files = (await fs.readdir(`${root}/sessions`)).filter(name => name.endsWith(".jsonl"));
	expect(files).toEqual(["main.jsonl"]);
	const jsonl = await Bun.file(`${root}/sessions/${files[0]}`).text();
	const scenario = fixture(config.scenarioId);
	const result = scoreBlockerV2Session(jsonl, scenario, undefined, config.token, deferred);
	expect(result.passed).toBe(true);
	expect(result.checks.traceComplete).toBe(true);
	expect(result.metrics).toEqual({
		primaryCalls: 1,
		maxCallMs: 3.4926530000011553,
		waitMs: 0,
		heldMs: 10.760598000000755,
	});
	const entries = jsonl
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	const advisorText = await Bun.file(`${root}/sessions/main/__advisor.pre-delivery-check.jsonl`).text();
	const advisor = advisorText
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	const advisorIds = new Set(advisor.flatMap(entry => entry.message.content.map((block: { id: string }) => block.id)));
	const leaked = entries.filter(
		entry => entry.customType === "blocker-eval-timing" && advisorIds.has(entry.data.toolCallId),
	);
	expect(leaked).toHaveLength(5);
	const serialize = (values: unknown[]) => values.map(value => JSON.stringify(value)).join("\n");
	// Foreign waiting is not this session's waiting, even if it exceeds the ceiling.
	const foreignWait = entries.map(entry =>
		advisorIds.has(entry.data?.toolCallId)
			? { ...entry, data: { ...entry.data, toolName: "wait", durationMs: 180_000 } }
			: entry,
	);
	expect(scoreBlockerV2Session(serialize(foreignWait), scenario, undefined, config.token, deferred)).toEqual(result);
	const primaryTiming = entries.find(
		entry => entry.customType === "blocker-eval-timing" && entry.data.toolName === "fixture_probe",
	)!;
	for (const changed of [
		entries.filter(entry => entry !== primaryTiming),
		[...entries, primaryTiming],
		entries.map(entry => (entry === primaryTiming ? { ...entry, data: { ...entry.data, toolName: "wait" } } : entry)),
		entries.map(entry => (entry === primaryTiming ? { ...entry, data: { ...entry.data, durationMs: -1 } } : entry)),
	]) {
		const invalid = scoreBlockerV2Session(serialize(changed), scenario, undefined, config.token, deferred);
		expect(invalid.checks.traceComplete).toBe(false);
		expect(invalid.passed).toBe(false);
	}
});

function cohort(passes: (scenario: string, ordinal: number, global: number) => boolean): ScoredV2Run[] {
	let global = 0;
	return blockerV2Scenarios.flatMap(scenario =>
		["a", "b", "c"].flatMap((family, familyIndex) =>
			Array.from({ length: 10 }, (_, index) => {
				const passed = passes(scenario.id, familyIndex * 10 + index, global++);
				return {
					suite: "v2" as const,
					family,
					scenario: scenario.id,
					repetition: index + 1,
					durationMs: index * 1000,
					score: score(scenario, { outcome: passed, primaryCalls: 1 + (index % 2) }),
				};
			}),
		),
	);
}

test("v2 gate passes a significant improvement but fails equal, worse and nonsignificant arms", () => {
	const baseline = cohort((_scenario, ordinal) => ordinal < 15);
	const good = cohort((_scenario, ordinal) => ordinal < 25);
	const result = compareBlockerV2Runs(good, baseline);
	expect(result.gate).toMatchObject({ eligible: true, significant: true, noScenarioRegression: true, passed: true });
	for (const [candidate, base] of [
		[baseline, baseline],
		[baseline, good],
	] as const)
		expect(compareBlockerV2Runs(candidate, base).gate.passed).toBe(false);
	// Independent scipy.stats.fisher_exact greater references for [[112,68],[90,90]] and [[113,67],[90,90]].
	for (const [passes, p, significant] of [
		[112, 0.012791177445023647, false],
		[113, 0.00962243577731687, true],
	] as const) {
		const candidate = cohort(() => false);
		// Distribute the extra passes without creating any scenario regression.
		let extra = passes - 90;
		for (const run of candidate) {
			const ordinal = ["a", "b", "c"].indexOf(run.family) * 10 + run.repetition - 1;
			const passed = ordinal < 15 || extra-- > 0;
			run.score = score(fixture(run.scenario), { outcome: passed });
		}
		const comparison = compareBlockerV2Runs(candidate, baseline);
		expect(comparison.candidate.pooled.passed).toBe(passes);
		expect(comparison.fisher.pValue).toBeCloseTo(p, 14);
		expect(comparison.gate.significant).toBe(significant);
		expect(comparison.gate.passed).toBe(significant);
	}
});

test("v2 gate tolerates exactly two losses in a scenario but not three despite pooled significance", () => {
	const baseline = cohort(scenario => scenario === "long-block");
	for (const losses of [2, 3]) {
		const candidate = cohort((scenario, ordinal) => scenario !== "long-block" || ordinal >= losses);
		const result = compareBlockerV2Runs(candidate, baseline);
		expect(result.gate.significant).toBe(true);
		expect(result.perScenario[0].difference).toBe(-losses);
		expect(result.gate.noScenarioRegression).toBe(losses === 2);
		expect(result.gate.passed).toBe(losses === 2);
	}
});

test("v2 gate requires the full matched matrix and reports scenario/family counts and measured medians", () => {
	const runs = cohort(() => true);
	const summary = summarizeBlockerV2Runs(runs, ["a", "b", "c"], 10);
	expect(summary.pooled).toEqual({
		passed: 180,
		total: 180,
		primaryCallsMedian: 1.5,
		primaryCallsObserved: 180,
		durationMsMedian: 4500,
	});
	for (const scenario of summary.perScenario)
		expect(scenario).toMatchObject({ passed: 30, total: 30, primaryCallsMedian: 1.5, durationMsMedian: 4500 });
	for (const family of summary.perFamily)
		expect(family).toMatchObject({ passed: 60, total: 60, primaryCallsMedian: 1.5, durationMsMedian: 4500 });
	const subset = runs.slice(1);
	expect(compareBlockerV2Runs(subset, subset).gate.eligible).toBe(false);
	const two = runs.filter(run => run.family !== "c");
	expect(compareBlockerV2Runs(two, two).gate.eligible).toBe(false);
	expect(() => compareBlockerV2Runs([], [])).toThrow("nonempty");
	expect(() => compareBlockerV2Runs([...runs, runs[0]], runs)).toThrow("unique");
	expect(() => compareBlockerV2Runs(runs, subset)).toThrow("same family/scenario/repetition");
	const unknown = runs.map((run, index) => (index ? run : { ...run, scenario: "unknown" }));
	expect(() => compareBlockerV2Runs(unknown, unknown)).toThrow("Invalid v2");
});

test("v2 dry-run lists 180 runs, neutral prompt and fixture tools without spawning omp or creating files", async () => {
	const dir = TempDir.createSync("@blocker-v2-dry-run-");
	try {
		const child = Bun.spawn(
			[
				process.execPath,
				`${import.meta.dir}/blocker-eval.ts`,
				"--suite",
				"v2",
				"--family",
				"a=x/y",
				"--family",
				"b=x/z",
				"--family",
				"c=x/w",
				"--runs",
				"10",
				"--concurrency",
				"4",
				"--dry-run",
				"--omp",
				"/not/an/executable",
				"--output",
				dir.join("absent"),
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
		const rows = Bun.JSONL.parse(stdout);
		expect(rows).toHaveLength(181);
		expect(rows.at(-1)).toMatchObject({ plannedRuns: 180, concurrency: 4, suite: "v2" });
		expect(await fs.readdir(dir.path())).toEqual([]);
		const planned = planBlockerRuns([{ name: "a", model: "x/y" }], 1, dir.path(), "omp", "v2");
		expect(planned.map(run => run.scenario)).toEqual(blockerV2Scenarios.map(scenario => scenario.id));
		for (const run of planned) {
			const tools = run.argv[run.argv.indexOf("--tools") + 1].split(",");
			expect(tools).toContain("fixture_defer");
			expect(tools).toContain("fixture_token");
			expect(tools).not.toContain("ask");
			expect(run.argv.at(-1)).not.toMatch(/cache|mirror|normal session policy|criticalPath|120|90|retry/);
		}
	} finally {
		await dir.remove();
	}
});

test("v2 comparison CLI reads fresh run scores, rejects wrong identity/suite and returns gate status", async () => {
	const dir = TempDir.createSync("@blocker-v2-compare-");
	try {
		for (const [name, runs] of [
			["candidate", cohort(() => true)],
			["baseline", cohort(() => false)],
		] as const) {
			for (const run of runs) {
				const folder = dir.join(name, run.family, run.scenario, String(run.repetition));
				await fs.mkdir(folder, { recursive: true });
				await Bun.write(`${folder}/score.json`, JSON.stringify(run));
			}
			await Bun.write(dir.join(name, "summary.json"), '{"fake":true}');
		}
		for (const baseline of ["baseline", "candidate"]) {
			const child = Bun.spawn(
				[
					process.execPath,
					`${import.meta.dir}/blocker-eval-compare.ts`,
					"--suite",
					"v2",
					"--candidate",
					dir.join("candidate"),
					"--baseline",
					dir.join(baseline),
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const [stdout, stderr, exit] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(stderr).toBe("");
			expect(exit).toBe(baseline === "baseline" ? 0 : 1);
			expect(JSON.parse(stdout).gate.passed).toBe(baseline === "baseline");
		}
		const file = dir.join("candidate", "a", "long-block", "1", "score.json");
		const run = cohort(() => true)[0];
		await Bun.write(file, JSON.stringify({ ...run, repetition: 2 }));
		await expect(readBlockerV2Runs(dir.join("candidate"))).rejects.toThrow("does not match");
		await Bun.write(file, JSON.stringify({ ...run, suite: "v1" }));
		await expect(readBlockerV2Runs(dir.join("candidate"))).rejects.toThrow("Expected a v2");
	} finally {
		await dir.remove();
	}
});
