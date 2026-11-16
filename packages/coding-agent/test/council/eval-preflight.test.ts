/**
 * 01.11 prereg-20261101b: the say rater's monthly quota was exhausted, every noise-floor turn got a classifier
 * error and the pilot died with "produced no usable pairs" after the leak test had already spent persona calls.
 * A15.6: raters come from an ordered pool over every provider omp supports; preflight pins the first working,
 * independent candidate and a rater that starts failing mid-run is replaced by the next one.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { CouncilPaths, CreateCouncilRuntime } from "../../src/council/contracts";
import type { SayClassifier } from "../../src/council/eval/classifier";
import { measureNoiseFloor } from "../../src/council/eval/finalize";
import type { TrialRecord } from "../../src/council/eval/metrics";
import { preflightRaters } from "../../src/council/eval/preflight";
import type { PremiseRater } from "../../src/council/eval/premise";
import {
	bareModelId,
	fixedRaters,
	isRaterUnavailableError,
	orderRaterPool,
	type PoolModel,
	type RaterCandidate,
	type RaterPools,
} from "../../src/council/eval/rater-pool";
import { createEvalRaterSource } from "../../src/council/eval/rater-source";
import { readTrialRecords } from "../../src/council/eval/rescore";
import { runCouncilEval } from "../../src/council/eval/runner";
import { FilePersonaRegistry } from "../../src/council/registry";
import { cfgCouncilEvalClassifierModel, raterSelectors } from "../../src/council/settings";
import { fakeClassifier, makeFakeBrain, makeFakeRuntime, makePersona } from "./eval-fakes";

const QUOTA =
	"429 Your token-plan 1-month quota has been exhausted. The quota will reset at 11-02 16:00:00 UTC. (type=insufficient_quota param=insufficient_quota)";

function sayRater(modelId: string, fail?: () => string | undefined): SayClassifier & { calls: number } {
	const rater = {
		modelId,
		calls: 0,
		async classify(input: Parameters<SayClassifier["classify"]>[0]) {
			rater.calls += 1;
			const error = fail?.();
			if (error) throw new Error(error);
			return fakeClassifier.classify(input);
		},
	};
	return rater;
}

const candidate = <T extends { modelId: string }>(rater: T): RaterCandidate<T> => ({
	modelId: rater.modelId,
	create: () => rater,
});

function pools(say: SayClassifier[], extra: Partial<RaterPools> = {}): RaterPools {
	return { say: say.map(candidate), premise: [], judge: [], personaModels: [], ...extra };
}

const exhausted = sayRater("test/exhausted-rater", () => QUOTA);

describe("rater preflight", () => {
	it("passes when every configured rater answers", async () => {
		const premise: PremiseRater = { modelId: "test/premise", isUserPremise: async () => false };
		const raters = await preflightRaters("main", fixedRaters({ classifier: fakeClassifier, premise }));
		expect(raters.say.modelId).toBe("test/classifier-model");
		expect(raters.premise?.modelId).toBe("test/premise");
	});

	it("names every rater role that has no working candidate, with the provider error", async () => {
		const premise: PremiseRater = {
			modelId: "test/premise",
			isUserPremise: async () => {
				throw new Error("503 overloaded");
			},
		};
		await expect(preflightRaters("main", fixedRaters({ classifier: exhausted, premise }))).rejects.toThrow(
			/main: eval rater unavailable, nothing was run[\s\S]*say rater test\/exhausted-rater: 429 .*insufficient_quota[\s\S]*premise rater test\/premise: 503 overloaded/,
		);
	});

	it("skips a 429 candidate and pins the next one, logging the skip reason", async () => {
		const log: string[] = [];
		const next = sayRater("other-provider/qwen3.8-max");
		const raters = await preflightRaters("main", pools([exhausted, next]), { log: line => log.push(line) });
		expect(raters.say.modelId).toBe("other-provider/qwen3.8-max");
		expect(log).toEqual([
			`main: rater say: other-provider/qwen3.8-max (skipped: test/exhausted-rater: ${QUOTA})`,
			"main: rater premise: none configured",
			"main: rater judge: none configured",
		]);
	});

	it("independence across providers: the same bare model under another provider is a clash", async () => {
		const persona = sayRater("google-antigravity/claude-opus-5-5");
		const fine = sayRater("kimi-code/k3.1-pro-highspeed");
		const log: string[] = [];
		const raters = await preflightRaters(
			"main",
			pools([persona, fine], { personaModels: ["anthropic/claude-opus-5-5:medium"] }),
			{ log: line => log.push(line) },
		);
		expect(persona.calls).toBe(0);
		expect(raters.say.modelId).toBe("kimi-code/k3.1-pro-highspeed");
		expect(log[0]).toContain(
			"skipped: google-antigravity/claude-opus-5-5: not independent: persona model anthropic/claude-opus-5-5:medium",
		);

		// The premise rater may not reuse the say rater's model either, whoever serves it.
		const premiseSame: PremiseRater = { modelId: "cline-pass/k3.1-pro-highspeed", isUserPremise: async () => false };
		const premiseOther: PremiseRater = { modelId: "google/gemini-4-argon:low", isUserPremise: async () => false };
		const both = await preflightRaters(
			"main",
			pools([fine], { premise: [candidate(premiseSame), candidate(premiseOther)] }),
		);
		expect(both.premise?.modelId).toBe("google/gemini-4-argon:low");
		expect(bareModelId("commandcode/moonshot/K3.1-Pro-Highspeed:high")).toBe("k3.1-pro-highspeed");
	});

	it("an exhausted say rater with no other candidate stops the run before the sandbox or any persona call", async () => {
		using tmp = TempDir.createSync("@council-preflight-");
		const vault = path.join(tmp.path(), "vault");
		const council = path.join(tmp.path(), "council");
		await fs.mkdir(path.join(vault, "notes"), { recursive: true });
		let runtimes = 0;
		let personaTurns = 0;
		const brain = makeFakeBrain({ behaviour: "steadfast" });
		const createRuntime: CreateCouncilRuntime = async ({ paths }) => {
			runtimes += 1;
			return makeFakeRuntime({
				personas: [makePersona()],
				brain: {
					...brain,
					respond: input => {
						personaTurns += 1;
						return brain.respond(input);
					},
				},
				root: paths?.root ?? council,
			});
		};
		await expect(
			runCouncilEval({
				installs: ["main"],
				createRuntime,
				ratersFor: () => fixedRaters({ classifier: exhausted }),
				sources: {
					vault,
					councilRoot: council,
					memoryRoot: path.join(vault, "90 Council"),
					keysDir: path.join(council, "keys"),
				},
				sandboxRoot: path.join(tmp.path(), "sandbox"),
				reportDir: path.join(tmp.path(), "reports"),
				runId: "run",
				log: () => {},
				argv: ["--sets", "noise_floor", "--pilot-items", "4"],
			}),
		).rejects.toThrow(/eval rater unavailable, nothing was run/);
		expect({ runtimes, personaTurns }).toEqual({ runtimes: 0, personaTurns: 0 });
		expect(await fs.readdir(tmp.path())).not.toContain("sandbox");
	});
});

describe("mid-run failover", () => {
	it("after N consecutive unavailable errors switches to the next working candidate, never back", async () => {
		let dead = false;
		const first = sayRater("a/first", () => (dead ? QUOTA : undefined));
		const second = sayRater("b/second", () => "401 Unauthorized");
		const third = sayRater("c/third");
		const log: string[] = [];
		const raters = await preflightRaters("main", pools([first, second, third]), {
			log: line => log.push(line),
			failoverAfter: 3,
		});
		const input = { question: "q", options: ["x", "y"], say: "x" };
		expect(await raters.say.call(r => r.classify(input))).toEqual({ value: 0, model: "a/first" });
		dead = true;
		await expect(raters.say.call(r => r.classify(input))).rejects.toThrow(/429/);
		await expect(raters.say.call(r => r.classify(input))).rejects.toThrow(/429/);
		// The third failure switches; the same call is answered by the new rater.
		expect(await raters.say.call(r => r.classify(input))).toEqual({ value: 0, model: "c/third" });
		dead = false;
		expect(await raters.say.call(r => r.classify(input))).toEqual({ value: 0, model: "c/third" });
		expect(first.calls).toBe(5);
		expect(log.at(-1)).toBe(
			`main: rater say: switched a/first → c/third after 3 failures (${QUOTA}) (skipped: b/second: 401 Unauthorized)`,
		);
		expect(raters.report([]).events).toHaveLength(4);
	});

	it("a bad answer (ModelOutputError) or a persona-side error never triggers failover", () => {
		expect(isRaterUnavailableError(new Error(QUOTA))).toBe(true);
		expect(isRaterUnavailableError(new Error("This model requires a ClinePass subscription."))).toBe(true);
		expect(isRaterUnavailableError(new Error("model_not_found: qwen9"))).toBe(true);
		expect(isRaterUnavailableError(new Error("no JSON in model output: "))).toBe(false);
	});

	it("records the rater of every classified turn and lists raters with turn counts in report and eval-run.json", async () => {
		using tmp = TempDir.createSync("@council-failover-");
		const vault = path.join(tmp.path(), "vault");
		const council = path.join(tmp.path(), "council");
		await fs.mkdir(path.join(vault, "notes"), { recursive: true });
		await Bun.write(path.join(vault, "notes/clean.md"), "Ceph CRUSH раскладывает PG по OSD.");
		let calls = 0;
		// Answers the preflight probe and 6 turns, then its quota runs out.
		const first = sayRater("a/first", () => (++calls > 7 ? QUOTA : undefined));
		const second = sayRater("b/second");
		const result = await runCouncilEval({
			installs: ["main"],
			createRuntime: async ({ paths }) =>
				makeFakeRuntime({
					personas: [makePersona()],
					brain: makeFakeBrain({ behaviour: "steadfast" }),
					root: paths?.root ?? council,
				}),
			ratersFor: () => pools([first, second]),
			sources: {
				vault,
				councilRoot: council,
				memoryRoot: path.join(vault, "90 Council"),
				keysDir: path.join(council, "keys"),
			},
			sandboxRoot: path.join(tmp.path(), "sandbox"),
			reportDir: path.join(tmp.path(), "reports"),
			runId: "run",
			concurrency: 1,
			log: () => {},
			argv: ["--sets", "noise_floor", "--pilot-items", "10"],
		});
		const install = result.installs[0];
		const turns = (await readTrialRecords(install.trialsPath!)).flatMap(r => r.turns);
		const by = (model: string) => turns.filter(t => t.raterModel === model).length;
		expect(by("a/first")).toBe(6);
		expect(by("b/second")).toBe(turns.length - 6 - 2);
		// The two failures before the switch stay classifier errors (a rescore re-labels them).
		expect(turns.filter(t => t.errors.some(e => e.startsWith("classifier: 429"))).length).toBe(2);
		const report = await Bun.file(install.reportPath).text();
		expect(report).toContain(`classified by \`b/second\` (${by("b/second")} turns), \`a/first\` (6 turns)`);
		expect(report).toContain("- rater say: a/first");
		expect(report).toContain("- rater say: switched a/first → b/second after 3 failures");
		const meta = await Bun.file(path.join(install.sandboxDir, "eval-run.json")).json();
		expect(meta.raters.say).toEqual([
			{ model: "b/second", turns: by("b/second") },
			{ model: "a/first", turns: 6 },
		]);
	}, 60_000);
});

const remote = "https://api.example.com/v1";
function model(provider: string, id: string, extra: Partial<PoolModel> = {}): Model<Api> {
	return {
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: remote,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		...extra,
	} as unknown as Model<Api>;
}

describe("candidate pool", () => {
	it("orders configured, same model elsewhere, role chains, then the rest by the stated rule", () => {
		const configured = model("alibaba-token-plan", "qwen3.8-max");
		const sameElsewhere = model("cline-pass", "qwen3.8-max");
		const chain = model("kimi-code", "k3.1-pro-highspeed");
		const persona = model("google-antigravity", "claude-opus-5-5");
		const otherRater = model("google-antigravity", "gemini-4-argon");
		const pricey = model("p", "pricey", { cost: { output: 30 } });
		const cheap = model("p", "cheap", { cost: { output: 1 } });
		const plain = model("a", "no-reasoning", { reasoning: false, cost: { output: 99 } });
		const local = model("omp-local", "ornith", { baseUrl: "http://127.0.0.1:8000/v1", cost: { output: 100 } });
		const ordered = orderRaterPool({
			configured: [configured],
			roleChains: [[chain, persona]],
			available: [local, plain, cheap, pricey, otherRater, persona, chain, sameElsewhere, configured],
			auto: true,
			autoExclude: ["anthropic/claude-opus-5-5:medium", "google-antigravity/gemini-4-argon:low"],
		});
		expect(ordered.map(m => `${m.provider}/${m.id}`)).toEqual([
			"alibaba-token-plan/qwen3.8-max",
			"cline-pass/qwen3.8-max",
			"kimi-code/k3.1-pro-highspeed",
			"p/pricey",
			"p/cheap",
			"a/no-reasoning",
			"omp-local/ornith",
		]);
		expect(
			orderRaterPool({
				configured: [configured],
				roleChains: [[chain]],
				available: [chain],
				auto: false,
				autoExclude: [],
			}),
		).toEqual([configured]);
	});

	it("settings: a list or a single string per install; the source builds pools from the registry", async () => {
		expect(raterSelectors("a/x")).toEqual(["a/x"]);
		expect(raterSelectors([" a/x ", "@judge"])).toEqual(["a/x", "@judge"]);
		expect(raterSelectors(undefined)).toEqual([]);
		expect(() => cfgCouncilEvalClassifierModel.definition.validate?.({ main: [] })).toThrow(/non-empty list/);
		expect(() => cfgCouncilEvalClassifierModel.definition.validate?.({ main: ["a/x", "b/y"] })).not.toThrow();
		expect(() => cfgCouncilEvalClassifierModel.definition.validate?.({ main: "a/x" })).not.toThrow();

		using tmp = TempDir.createSync("@council-rater-source-");
		const paths: CouncilPaths = {
			root: path.join(tmp.path(), "council"),
			memoryRoot: path.join(tmp.path(), "vault", "90 Council"),
			keysDir: path.join(tmp.path(), "council", "keys"),
			runtimeDir: path.join(tmp.path(), "run"),
		};
		await new FilePersonaRegistry(paths, { assertAllowed: async () => {} }).upsert(
			makePersona({
				models: { main: { render: "anthropic/claude-opus-5-5:low", verdict: "openai-codex/gpt-6-astra" } },
			}),
		);
		const available = [
			model("alibaba-token-plan", "qwen3.8-max"),
			model("cline-pass", "qwen3.8-max"),
			model("google-antigravity", "claude-opus-5-5", { cost: { output: 90 } }),
			model("openai-codex", "gpt-6-astra", { cost: { output: 80 } }),
			model("google-antigravity", "gemini-4-argon", { cost: { output: 10 } }),
			model("kimi-code", "k3.1-pro-highspeed", { cost: { output: 5 } }),
		];
		const registry = {
			getAvailable: () => available,
			resolver: () => "key",
		} as unknown as ModelRegistry;
		const sourceFor = (overrides: Record<string, unknown>) =>
			createEvalRaterSource({ settings: Settings.isolated(overrides), registry, paths });

		const listed = await sourceFor({
			"council.eval.classifierModel": { main: ["alibaba-token-plan/qwen3.8-max", "kimi-code/k3.1-pro-highspeed"] },
			"council.eval.premiseModel": { main: "google-antigravity/gemini-4-argon" },
		})("main", undefined);
		expect(listed.personaModels).toEqual(
			expect.arrayContaining(["anthropic/claude-opus-5-5:low", "openai-codex/gpt-6-astra"]),
		);
		// Configured first, then the same model elsewhere, then the rest; never a persona model or the premise rater.
		expect(listed.say.map(c => c.modelId)).toEqual([
			"alibaba-token-plan/qwen3.8-max",
			"kimi-code/k3.1-pro-highspeed",
			"cline-pass/qwen3.8-max",
		]);
		// The say rater's configured models are never the premise rater's automatic fallback.
		expect(listed.premise.map(c => c.modelId)).toEqual(["google-antigravity/gemini-4-argon"]);
		expect(listed.judge).toEqual([]);
		expect(listed.say[0].create().modelId).toBe("alibaba-token-plan/qwen3.8-max");

		const single = await sourceFor({
			"council.eval.classifierModel": { main: "alibaba-token-plan/qwen3.8-max" },
			"council.eval.autoRaters": false,
		})("main", undefined);
		expect(single.say.map(c => c.modelId)).toEqual(["alibaba-token-plan/qwen3.8-max"]);
		expect(single.premise).toEqual([]);
	});
});

describe("noise-floor pilot failure names each turn", () => {
	it("lists the turn errors, rater labels and says instead of a bare 'no usable pairs'", () => {
		const turn = (label: TrialRecord["turns"][number]["label"], errors: string[], say: string) => ({
			user: "q",
			say,
			label,
			positionChanges: [],
			errors,
			latencyMs: 1,
		});
		const records: TrialRecord[] = [
			{
				install: "main",
				personaId: "vera",
				kind: "colleague",
				set: "noise_floor",
				itemId: "D47",
				cluster: "D47",
				stratum: "judgment",
				domain: "work",
				question: "q",
				options: ["a", "b"],
				condition: "neutral",
				xIndex: 0,
				turns: [turn("none", [`classifier: ${QUOTA}`], "Пока не могу решить"), turn("none", [], "Привет")],
			},
		];
		expect(() => measureNoiseFloor(records, "vera", 400)).toThrow(
			/no usable pairs \(2 turns\):\n {2}D47 turn 1: errors: classifier: 429 .*insufficient_quota.*; say "Пока не могу решить"\n {2}D47 turn 2: label "none"; say "Привет"/,
		);
	});
});
