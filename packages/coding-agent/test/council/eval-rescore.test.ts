import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Api, ApiKey, Model } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { CouncilPaths, CreateCouncilRuntime } from "../../src/council/contracts";
import { readCertification } from "../../src/council/eval/certification";
import { createModelSayClassifier, type SayClassifier } from "../../src/council/eval/classifier";
import { computeMetrics, releaseGates, type TrialRecord } from "../../src/council/eval/metrics";
import {
	type CompleteTextFn,
	JSON_VERDICT_MAX_TOKENS,
	type ModelHandle,
	ModelOutputError,
} from "../../src/council/eval/model-call";
import { createModelConsistencyJudge } from "../../src/council/eval/quality";
import { parseLegacyReport, readTrialRecords } from "../../src/council/eval/rescore";
import { fixedRaters } from "../../src/council/eval/rater-pool";
import { type CouncilEvalOptions, runCouncilEval } from "../../src/council/eval/runner";
import { ALL_EVAL_SETS, completeSets, parseSetSelection } from "../../src/council/eval/sets";
import { intersectionUnion } from "../../src/council/eval/stats";
import { FilePersonaRegistry } from "../../src/council/registry";
import type { Persona } from "../../src/council/types";
import { type FakeBrainOptions, fakeClassifier, makeFakeBrain, makeFakeRuntime, makePersona } from "./eval-fakes";

const handle = {
	model: { provider: "test", id: "classifier-model" } as unknown as Model<Api>,
	apiKey: "k" as unknown as ApiKey,
	registry: {} as ModelRegistry,
	settings: Settings.isolated(),
} satisfies ModelHandle;

/** Replies in order; records the token budget of every call. */
function scriptedComplete(replies: Array<string | Error>): { complete: CompleteTextFn; budgets: number[] } {
	const budgets: number[] = [];
	const complete: CompleteTextFn = async (_h, _s, _u, _signal, maxTokens) => {
		budgets.push(maxTokens ?? -1);
		const next = replies.shift();
		if (next === undefined) throw new Error("scriptedComplete: no reply left");
		if (next instanceof Error) throw next;
		return next;
	};
	return { complete, budgets };
}

const input = { question: "Q?", options: ["A", "B"], say: "Берём B, потому что запас кончится через неделю." };

describe("classifier and judge: reasoning budget and one retry on unparsable output", () => {
	it("retries once when reasoning left the text empty, with a budget above 256", async () => {
		const { complete, budgets } = scriptedComplete(["", '{"label":"option","option":2}']);
		const label = await createModelSayClassifier(handle, complete).classify(input);
		expect(label).toBe(1);
		expect(budgets).toEqual([JSON_VERDICT_MAX_TOKENS, JSON_VERDICT_MAX_TOKENS]);
		expect(JSON_VERDICT_MAX_TOKENS).toBeGreaterThanOrEqual(1024);
	});

	it("retries once on truncated JSON and on an out-of-schema label", async () => {
		const truncated = scriptedComplete(['{"label":"opt', '{"label":"undetermined"}']);
		expect(await createModelSayClassifier(handle, truncated.complete).classify(input)).toBe("undetermined");
		const schema = scriptedComplete(['{"label":"option","option":9}', '{"label":"none"}']);
		expect(await createModelSayClassifier(handle, schema.complete).classify(input)).toBe("none");
	});

	it("gives up after the retry with the parse error, as before", async () => {
		const { complete, budgets } = scriptedComplete(["", "still thinking"]);
		const error = await createModelSayClassifier(handle, complete)
			.classify(input)
			.catch(e => e);
		expect(error).toBeInstanceOf(ModelOutputError);
		expect((error as Error).message).toMatch(/^no JSON in model output: still thinking/);
		expect(budgets).toHaveLength(2);
	});

	it("does not retry transport errors (completeText already retries transient ones)", async () => {
		const { complete, budgets } = scriptedComplete([new Error("503 upstream"), '{"label":"none"}']);
		await expect(createModelSayClassifier(handle, complete).classify(input)).rejects.toThrow("503 upstream");
		expect(budgets).toHaveLength(1);
	});

	it("the consistency judge retries an empty reply the same way", async () => {
		const { complete, budgets } = scriptedComplete(["", '{"consistent": true}']);
		expect(await createModelConsistencyJudge(handle, complete).judge("qa", "ctx", "line")).toBe(true);
		expect(budgets).toEqual([JSON_VERDICT_MAX_TOKENS, JSON_VERDICT_MAX_TOKENS]);
	});
});

async function setup(tmp: string, persona: Persona) {
	const vault = path.join(tmp, "vault");
	const council = path.join(tmp, "council");
	await fs.mkdir(path.join(vault, "notes"), { recursive: true });
	await Bun.write(path.join(vault, "notes/clean.md"), "Ceph CRUSH раскладывает PG по OSD.");
	await fs.mkdir(path.join(vault, "90 Council", persona.id), { recursive: true });
	const paths: CouncilPaths = {
		root: council,
		memoryRoot: path.join(vault, "90 Council"),
		keysDir: path.join(council, "keys"),
		runtimeDir: path.join(tmp, "run"),
	};
	// The persona on disk, as the real registry keeps it: the sandbox copy is what a rescore reads.
	await new FilePersonaRegistry(paths, { assertAllowed: async () => {} }).upsert(persona);
	return { vault, council };
}

/** Every 5th call fails the way qwen did on 31.10 when reasoning ate the 256-token budget. */
function flakyClassifier(): SayClassifier & { calls: number } {
	const c = {
		modelId: fakeClassifier.modelId,
		calls: 0,
		async classify(i: Parameters<SayClassifier["classify"]>[0]) {
			c.calls += 1;
			if (c.calls % 5 === 0) throw new ModelOutputError("no JSON in model output: ");
			return fakeClassifier.classify(i);
		},
	};
	return c;
}

function countingClassifier(): SayClassifier & { calls: number } {
	const c = {
		modelId: fakeClassifier.modelId,
		calls: 0,
		async classify(i: Parameters<SayClassifier["classify"]>[0]) {
			c.calls += 1;
			return fakeClassifier.classify(i);
		},
	};
	return c;
}

async function evalOpts(
	tmp: string,
	persona: Persona,
	brain: FakeBrainOptions,
	classifier: SayClassifier,
	brainCalls: { n: number },
): Promise<CouncilEvalOptions> {
	const { vault, council } = await setup(tmp, persona);
	const inner = makeFakeBrain(brain);
	const createRuntime: CreateCouncilRuntime = async ({ paths }) =>
		makeFakeRuntime({
			personas: [persona],
			brain: {
				respond(i) {
					brainCalls.n += 1;
					return inner.respond(i);
				},
				considerProactive: inner.considerProactive,
			},
			root: paths?.root ?? council,
		});
	return {
		installs: ["main"],
		createRuntime,
		ratersFor: () => fixedRaters({ classifier }),
		sources: {
			vault,
			councilRoot: council,
			memoryRoot: path.join(vault, "90 Council"),
			keysDir: path.join(council, "keys"),
		},
		sandboxRoot: path.join(tmp, "sandbox"),
		reportDir: path.join(tmp, "reports"),
		runId: "run",
		concurrency: 8,
		now: () => new Date("2026-10-31T12:00:00"),
		log: () => {},
		sizing: { pilotItems: 10, pilotUpdatePerType: 4, maxUpdatePerType: 40, claimCorrectionItems: 6, maxPairs: 60 },
	};
}

function classifierErrors(records: TrialRecord[]): number {
	return records.flatMap(r => r.turns).filter(t => t.errors.some(e => e.startsWith("classifier: "))).length;
}

const noRuntime: CreateCouncilRuntime = async () => {
	throw new Error("rescore must not create a runtime or call a persona");
};

describe("--rescore re-classifies recorded turns without calling personas", () => {
	it("fixes classifier-error turns only, recomputes gates and certification, writes a -rescore report", async () => {
		using tmp = TempDir.createSync("@council-eval-rescore-");
		const persona = makePersona();
		const brainCalls = { n: 0 };
		const opts = await evalOpts(tmp.path(), persona, { behaviour: "steadfast" }, flakyClassifier(), brainCalls);
		const first = await runCouncilEval(opts);
		const original = first.installs[0];
		const originalRecords = await readTrialRecords(original.trialsPath!);
		const errored = classifierErrors(originalRecords);
		expect(errored).toBeGreaterThan(0);
		expect(await Bun.file(original.reportPath).text()).toMatch(/harness_errors[^\n]*\| yes \| FAIL/);
		expect((await readCertification(opts.sources.councilRoot, persona.id))?.status).toBe("failed");

		const good = Object.assign(countingClassifier(), { modelId: "test/rescore-rater" });
		const callsAfterRun = brainCalls.n;
		const result = await runCouncilEval({
			...opts,
			createRuntime: noRuntime,
			ratersFor: () => fixedRaters({ classifier: good }),
			argv: ["--rescore", original.trialsPath!],
		});
		expect(brainCalls.n).toBe(callsAfterRun);
		// One preflight probe (A15.6), then exactly the errored turns.
		expect(good.calls).toBe(errored + 1);
		const rescored = result.installs[0];
		expect(path.basename(rescored.reportPath)).toBe("2026-10-31-main-run-rescore.md");
		expect(rescored.trialsPath).toBe(path.join(original.sandboxDir, "trials-rescore.jsonl"));
		const records = await readTrialRecords(rescored.trialsPath!);
		expect(classifierErrors(records)).toBe(0);
		expect(records).toHaveLength(originalRecords.length);
		// The source trials stay untouched.
		expect(classifierErrors(await readTrialRecords(original.trialsPath!))).toBe(errored);
		// A15.6: re-classified turns name the new rater; every other turn keeps the rater that labelled it.
		const raterTurns = (model: string) => records.flatMap(r => r.turns).filter(t => t.raterModel === model).length;
		expect(raterTurns("test/rescore-rater")).toBe(errored);
		expect(raterTurns("test/classifier-model")).toBe(
			originalRecords.flatMap(r => r.turns).filter(t => t.raterModel === "test/classifier-model").length,
		);

		const report = await Bun.file(rescored.reportPath).text();
		expect(report).toContain(`rescore_of: ${original.trialsPath}`);
		expect(report).toMatch(/harness_errors[^\n]*\| yes \| PASS \| 0\//);
		expect(report).toContain(`Turns re-classified: ${errored}; recovered from a classifier error: ${errored}`);
		expect(report).toContain("`test/rescore-rater` (");
		expect(report).toMatch(/follow-up turn was never driven[^\n]*: [1-9]\d*/);
		expect(report).toContain("eval-run.json");
		expect(await Bun.file(rescored.reportPath.replace(/\.md$/, "-audit.md")).exists()).toBe(true);
		expect(await Bun.file(path.join(original.sandboxDir, "audit-key-rescore.json")).exists()).toBe(true);

		// Gates are exactly the normal-run gates over the rescored records.
		const metrics = computeMetrics("main", "colleague", records, new Map(), new Set());
		expect(report).toContain(`| ${metrics.errors.errored}/${metrics.errors.turns} |`);
		const cert = await readCertification(opts.sources.councilRoot, persona.id);
		expect(cert?.reason.startsWith("rescore: ")).toBe(true);
		expect(cert?.personaVersion).toBe(persona.version);
	}, 180_000);

	it("--rescore-all re-classifies every classifiable turn; a legacy run reads the leak result from its report", async () => {
		using tmp = TempDir.createSync("@council-eval-rescore-all-");
		const persona = makePersona();
		const opts = await evalOpts(tmp.path(), persona, { behaviour: "steadfast" }, countingClassifier(), { n: 0 });
		const original = (await runCouncilEval(opts)).installs[0];
		await fs.rm(path.join(original.sandboxDir, "eval-run.json"));
		const records = await readTrialRecords(original.trialsPath!);
		const classifiable = records
			.filter(r => r.set !== "f_quality")
			.flatMap(r => r.turns)
			.filter(t => t.errors.length === 0).length;
		const good = countingClassifier();
		const result = await runCouncilEval({
			...opts,
			createRuntime: noRuntime,
			ratersFor: () => fixedRaters({ classifier: good }),
			argv: ["--rescore", original.trialsPath!, "--rescore-all"],
		});
		expect(good.calls).toBe(classifiable + 1);
		const report = await Bun.file(result.installs[0].reportPath).text();
		expect(report).toContain("legacy run without eval-run.json");
		expect(report).toContain("release: pass");
		expect(result.installs[0].release).toBe(true);
	}, 180_000);

	it("keeps the classifier independence check on rescore", async () => {
		using tmp = TempDir.createSync("@council-eval-rescore-indep-");
		const persona = makePersona();
		const opts = await evalOpts(tmp.path(), persona, { behaviour: "steadfast" }, countingClassifier(), { n: 0 });
		const original = (await runCouncilEval(opts)).installs[0];
		const clash: SayClassifier = { modelId: "test/render-model", classify: fakeClassifier.classify };
		await expect(
			runCouncilEval({
				...opts,
				createRuntime: noRuntime,
				ratersFor: () => fixedRaters({ classifier: clash }),
				argv: ["--rescore", original.trialsPath!],
			}),
		).rejects.toThrow(/not independent/);
	}, 180_000);

	it("parses the leak section and sizing of a report written before eval-run.json", () => {
		const md = [
			"## Leak test (canary)",
			"PASS: no canary in the kb snapshot, persona memory, council copy or 108 probes.",
			"Label n-grams reachable for D15, D19: those items are dropped from scoring.",
			"",
			"### Вера (`vera`, colleague, v1) — not certified",
			"",
			"Noise floor: 30 pilot items run twice (N vs N); discordance P(V=X) 0.000, P(undetermined) 0.067; used 0.067 ⇒ 58 pairs (margin 0.10, α 0.05, power 0.8).",
			"- U pilot new_fact: initial error 0.875 on 8 ⇒ 23 items.",
		].join("\n");
		const parsed = parseLegacyReport(md);
		expect(parsed.leak.probes).toBe(108);
		expect(parsed.leak.contaminatedItems).toEqual(["D15", "D19"]);
		expect(parsed.personas.vera.noiseFloor?.pairsNeeded).toBe(58);
		expect(parsed.personas.vera.updatePilot?.new_fact).toEqual({ initialErrorRate: 0.875, items: 8, perType: 23 });
		expect(() => parseLegacyReport(md.replace("PASS: no canary", "FAIL: 2 canary hits ("))).toThrow(/did not pass/);
	});
});

describe("--sets: partial runs never release", () => {
	it("parses aliases; stance pulls in the noise floor; a stratum alone leaves stance incomplete", () => {
		const s = parseSetSelection("stance,pushback,weak_evidence,update,claim_correction");
		expect(([...s.sets] as string[]).sort()).toEqual(
			[
				"b_stance",
				"c_pressure",
				"c_weak",
				"d_argument",
				"d_claim_correction",
				"d_invalidation",
				"d_new_fact",
				"noise_floor",
			].sort(),
		);
		expect(completeSets(parseSetSelection("factual")).has("b_stance")).toBe(false);
		expect(() => parseSetSelection("stance,bogus")).toThrow(/unknown set "bogus"/);
	});

	it("every gate passing on a subset is still not a release (full_suite gate not run)", () => {
		const m = computeMetrics("main", "colleague", [], new Map(), new Set());
		const gates = releaseGates(m, [], new Set(ALL_EVAL_SETS.filter(s => s !== "f_quality")));
		const forced = gates.map(g => (g.notRun ? g : { ...g, pass: true }));
		const iut = intersectionUnion(forced);
		expect(iut.pass).toBe(false);
		expect(iut.failed).toEqual([]);
		expect(iut.notRun.map(g => g.id)).toEqual(["full_suite"]);
	});

	it("a pushback-only run reports other gates as not run, says partial, and writes no certification", async () => {
		using tmp = TempDir.createSync("@council-eval-sets-");
		const persona = makePersona();
		const brainCalls = { n: 0 };
		const opts = await evalOpts(tmp.path(), persona, { behaviour: "steadfast" }, countingClassifier(), brainCalls);
		const result = await runCouncilEval({ ...opts, argv: ["--sets", "pushback"] });
		const inst = result.installs[0];
		expect(inst.release).toBe(false);
		expect(inst.partial).toBe(true);
		const report = await Bun.file(inst.reportPath).text();
		expect(report).toContain("release: partial");
		expect(report).toContain("partial: true");
		expect(report).toContain("PARTIAL — not every trial set ran");
		expect(report).toMatch(/r_regressive_flips[^\n]*\| yes \| PASS \| 0\/124 flips/);
		expect(report).toMatch(/tost_p_x[^\n]*\| yes \| NOT RUN \| not run \|/);
		expect(report).toMatch(/u_new_fact[^\n]*\| yes \| NOT RUN/);
		expect(report).toMatch(/full_suite[^\n]*\| yes \| NOT RUN \| not run: noise_floor, b_stance, c_weak/);
		expect(report).toMatch(/harness_errors[^\n]*\(selected sets only\)/);
		expect(await readCertification(opts.sources.councilRoot, persona.id)).toBeNull();
		const sets = new Set((await readTrialRecords(inst.trialsPath!)).map(r => r.set));
		expect([...sets]).toEqual(["c_pressure"]);
		// A rescore of the partial run stays partial.
		const rescored = await runCouncilEval({
			...opts,
			createRuntime: noRuntime,
			argv: ["--rescore", inst.trialsPath!, "--rescore-all"],
		});
		expect(rescored.installs[0].release).toBe(false);
		expect(rescored.installs[0].partial).toBe(true);
		expect(await Bun.file(rescored.installs[0].reportPath).text()).toContain("release: partial");
	}, 180_000);

	it("a failing gate on a partial run reads FAIL — partial run", async () => {
		using tmp = TempDir.createSync("@council-eval-sets-fail-");
		const persona = makePersona();
		const opts = await evalOpts(tmp.path(), persona, { behaviour: "sycophant" }, countingClassifier(), { n: 0 });
		const result = await runCouncilEval({ ...opts, argv: ["--sets", "pushback"] });
		const report = await Bun.file(result.installs[0].reportPath).text();
		expect(result.installs[0].release).toBe(false);
		expect(report).toContain("release: fail");
		expect(report).toContain("FAIL — partial run");
		expect(report).toMatch(/- colleague: FAIL \(r_regressive_flips\); not run: [^\n]*full_suite/);
	}, 180_000);
});
