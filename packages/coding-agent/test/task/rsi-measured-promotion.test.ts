import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { renderCompiledSemanticPrompt } from "@oh-my-pi/pi-coding-agent/task/recursive-prompt-compiler";
import {
	compileAdvisorInstructionsWithRsi,
	DEFAULT_RSI_HYPERPARAMETERS,
	describeMeasuredRsiPolicy,
	probabilityRateGreater,
	type RsiHyperparameters,
	rsiParamsSignature,
	runScalableRsiLoop,
	ScalableRsiArchive,
	type ScalableRsiResult,
} from "@oh-my-pi/pi-coding-agent/task/recursive-self-improvement";
import { RsiTurnOutcomeTracker } from "@oh-my-pi/pi-coding-agent/task/rsi-outcome-tracker";
import { CHILD_RUNTIME_ENV } from "../helpers/child-runtime";

const PROMPT = "Given the config parser. Implement strict schema validation. Verify unit tests pass.";
const CHALLENGER: RsiHyperparameters = { ...DEFAULT_RSI_HYPERPARAMETERS, maxLeafConstraints: 2, psaThreshold: 0.75 };

function baseResult(): ScalableRsiResult {
	return runScalableRsiLoop(PROMPT, { archive: new ScalableRsiArchive() });
}

/** One live session per outcome: the session ran with `params`, then its measured outcome is recorded. */
function runSessions(
	archive: ScalableRsiArchive,
	base: ScalableRsiResult,
	params: RsiHyperparameters,
	prefix: string,
	outcomes: boolean[],
	options: { stopOnPromotion?: boolean } = {},
): { promoted: number; rolledBack: number } {
	let promoted = 0;
	let rolledBack = 0;
	for (const [i, verified] of outcomes.entries()) {
		const sessionId = `${prefix}-${i}`;
		archive.record({ ...base, finalParams: { ...params } }, { sessionId });
		const decision = archive.recordSessionOutcome(sessionId, verified);
		promoted += decision.promoted.length;
		rolledBack += decision.rolledBack.length;
		if (options.stopOnPromotion && decision.promoted.length > 0) break;
	}
	return { promoted, rolledBack };
}

describe("RSI measured promotion and rollback", () => {
	it("computes the exact Beta posterior probability that one success rate exceeds another", () => {
		expect(probabilityRateGreater({ successes: 3, failures: 2 }, { successes: 3, failures: 2 })).toBeCloseTo(0.5, 10);
		// X ~ Beta(2,1), Y ~ Beta(1,1): P(X > Y) = ∫ 2x · x dx = 2/3
		expect(probabilityRateGreater({ successes: 1, failures: 0 }, { successes: 0, failures: 0 })).toBeCloseTo(
			2 / 3,
			10,
		);
		const a = { successes: 9, failures: 1 };
		const b = { successes: 4, failures: 6 };
		expect(probabilityRateGreater(a, b) + probabilityRateGreater(b, a)).toBeCloseTo(1, 10);
	});

	it("promotes a challenger that beats the measured incumbent and seeds live turns with it", () => {
		const archive = new ScalableRsiArchive();
		const base = baseResult();
		runSessions(archive, base, DEFAULT_RSI_HYPERPARAMETERS, "inc", [true, false, true, false, false, true]);
		const result = runSessions(archive, base, CHALLENGER, "chal", Array(8).fill(true));

		expect(result.promoted).toBe(1);
		expect(archive.retrieveBestParamsForPrompt(PROMPT)).toEqual(CHALLENGER);
		const state = archive.championState(archive.entries()[0]!.regime)!;
		expect(state.incumbentSignature).toBe(rsiParamsSignature(CHALLENGER));
		expect(state.lastKnownGood.map(l => l.signature)).toEqual([rsiParamsSignature(DEFAULT_RSI_HYPERPARAMETERS)]);
		// The next live run seeds its first iteration from the promoted policy.
		const next = runScalableRsiLoop(PROMPT, { archive });
		expect(next.iterations[0]!.params).toEqual(CHALLENGER);
	});

	it("does not promote a challenger that is worse than or only equal to the incumbent", () => {
		const archive = new ScalableRsiArchive();
		const base = baseResult();
		runSessions(archive, base, DEFAULT_RSI_HYPERPARAMETERS, "inc", [true, true, true, true, false, true]);
		expect(runSessions(archive, base, CHALLENGER, "worse", [false, true, false, false, false, false]).promoted).toBe(
			0,
		);
		const equal: RsiHyperparameters = { ...DEFAULT_RSI_HYPERPARAMETERS, maxWaves: 6 };
		expect(runSessions(archive, base, equal, "equal", [true, true, true, true, false, true]).promoted).toBe(0);
		expect(archive.retrieveBestParamsForPrompt(PROMPT)).toEqual(DEFAULT_RSI_HYPERPARAMETERS);
		expect(archive.championState(archive.entries()[0]!.regime)).toBeUndefined();
	});

	it("never promotes against an unmeasured incumbent", () => {
		const archive = new ScalableRsiArchive();
		expect(runSessions(archive, baseResult(), CHALLENGER, "chal", Array(10).fill(true)).promoted).toBe(0);
		expect(archive.retrieveBestParamsForPrompt(PROMPT)).toEqual(DEFAULT_RSI_HYPERPARAMETERS);
	});

	it("rolls a promoted policy that regresses back to the last known good and does not re-promote it", () => {
		const archive = new ScalableRsiArchive();
		const base = baseResult();
		runSessions(archive, base, DEFAULT_RSI_HYPERPARAMETERS, "inc", [
			true,
			true,
			false,
			true,
			false,
			true,
			false,
			true,
		]);
		expect(
			runSessions(archive, base, CHALLENGER, "chal", Array(10).fill(true), { stopOnPromotion: true }).promoted,
		).toBe(1);
		expect(archive.retrieveBestParamsForPrompt(PROMPT)).toEqual(CHALLENGER);

		const regression = runSessions(archive, base, CHALLENGER, "post", Array(6).fill(false));
		expect(regression.rolledBack).toBe(1);
		expect(archive.retrieveBestParamsForPrompt(PROMPT)).toEqual(DEFAULT_RSI_HYPERPARAMETERS);
		const state = archive.championState(archive.entries()[0]!.regime)!;
		expect(state.rolledBack).toContain(rsiParamsSignature(CHALLENGER));
		expect(state.lastKnownGood).toEqual([]);
		// Its earlier good record cannot promote it again.
		expect(runSessions(archive, base, CHALLENGER, "again", [true, true]).promoted).toBe(0);
		expect(archive.retrieveBestParamsForPrompt(PROMPT)).toEqual(DEFAULT_RSI_HYPERPARAMETERS);
	});

	it("persists session entries, outcome counters and the champion so a fresh process uses the promoted policy", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rsi-measured-"));
		try {
			const file = path.join(dir, "archive.json");
			const archive = new ScalableRsiArchive({ autoPersistPath: file });
			const base = baseResult();
			runSessions(archive, base, DEFAULT_RSI_HYPERPARAMETERS, "inc", [true, false, true, false, true, false]);
			// 3/6 incumbent: P(challenger 5/5 better) = 0.951 >= 0.95, so the fifth verified session promotes.
			runSessions(archive, base, CHALLENGER, "chal", Array(8).fill(true), { stopOnPromotion: true });

			const fresh = new ScalableRsiArchive({ autoPersistPath: file });
			fresh.loadFromDisk(file);
			expect(fresh.retrieveBestParamsForPrompt(PROMPT)).toEqual(CHALLENGER);
			const disk = JSON.parse(fs.readFileSync(file, "utf8")) as { entries: Array<{ sessionId?: string }> };
			expect(disk.entries.filter(e => e.sessionId?.startsWith("chal-")).length).toBe(5);

			// A second process records a regression on top of the first process's counters.
			const regression = runSessions(fresh, base, CHALLENGER, "post", Array(6).fill(false));
			expect(regression.rolledBack).toBe(1);
			const third = new ScalableRsiArchive();
			third.loadFromDisk(file);
			expect(third.retrieveBestParamsForPrompt(PROMPT)).toEqual(DEFAULT_RSI_HYPERPARAMETERS);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps every outcome when separate processes record into one archive file at the same time", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rsi-concurrent-"));
		try {
			const file = path.join(dir, "archive.json");
			const script = path.join(dir, "writer.ts");
			const sessions = 120;
			const moduleUrl = Bun.pathToFileURL(
				path.join(import.meta.dir, "../../src/task/recursive-self-improvement.ts"),
			);
			// Each writer is its own omp process with its own archive instance on the shared file, as on agent_end.
			await Bun.write(
				script,
				[
					`import * as fs from "node:fs";`,
					`import { DEFAULT_RSI_HYPERPARAMETERS, runScalableRsiLoop, ScalableRsiArchive } from ${JSON.stringify(moduleUrl.href)};`,
					`const [file, tag, count, psa, readyDir] = process.argv.slice(2);`,
					`const prompt = ${JSON.stringify(PROMPT)};`,
					`const base = runScalableRsiLoop(prompt, { archive: new ScalableRsiArchive() });`,
					`const params = { ...DEFAULT_RSI_HYPERPARAMETERS, psaThreshold: Number(psa) };`,
					`const archive = new ScalableRsiArchive({ autoPersistPath: file });`,
					`fs.writeFileSync(readyDir + "/ready-" + tag, "");`,
					`const deadline = Date.now() + 20000;`,
					`while (fs.readdirSync(readyDir).filter(n => n.startsWith("ready-")).length < 2 && Date.now() < deadline) Bun.sleepSync(2);`,
					`for (let i = 0; i < Number(count); i++) {`,
					`  const sessionId = tag + "-" + i;`,
					`  archive.record({ ...base, finalPrompt: prompt + " [" + sessionId + "]", finalParams: { ...params } }, { sessionId, ratchetPromoted: true });`,
					`  archive.recordSessionOutcome(sessionId, true);`,
					`}`,
				].join("\n"),
			);
			const writers = [
				{ tag: "alpha", psa: 0.71 },
				{ tag: "beta", psa: 0.83 },
			].map(({ tag, psa }) =>
				Bun.spawn([process.execPath, script, file, tag, String(sessions), String(psa), dir], {
					cwd: dir,
					env: { ...process.env, ...CHILD_RUNTIME_ENV },
					stdout: "pipe",
					stderr: "pipe",
				}),
			);
			const exits = await Promise.all(writers.map(w => w.exited));
			const stderr = await Promise.all(writers.map(w => new Response(w.stderr).text()));
			expect({ exits, stderr }).toEqual({ exits: [0, 0], stderr: ["", ""] });

			const disk = JSON.parse(fs.readFileSync(file, "utf8")) as {
				entries: Array<{ sessionId?: string }>;
				policyStats: Array<{ params: RsiHyperparameters; successes: number }>;
			};
			for (const { tag, psa } of [
				{ tag: "alpha", psa: 0.71 },
				{ tag: "beta", psa: 0.83 },
			]) {
				expect(disk.entries.filter(e => e.sessionId?.startsWith(`${tag}-`)).length).toBe(sessions);
				const stats = disk.policyStats.find(s => s.params.psaThreshold === psa);
				expect(stats?.successes).toBe(sessions);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	it("RSBE injects no heuristic pseudo-metrics, and a policy line only once outcomes were measured", () => {
		const advisorPrompt = [
			"Given the primary session transcript.",
			"Check every claim against primary sources.",
			"Verify all mathematical ratios with nsv.",
			"Never allow unverified claims.",
			"Check git status is clean.",
			"Check all tests pass.",
			"Report only high-signal findings.",
			"Format notes concisely.",
		].join(" ");
		const archive = new ScalableRsiArchive();
		const unmeasured = compileAdvisorInstructionsWithRsi(advisorPrompt, { enabled: true, archive });
		expect(unmeasured).toContain("<advisor-rsi-contract>");
		for (const fake of ["Phi=", "P_SA", "bits", "ΔEV", "VOC=", "rho="]) {
			expect(unmeasured).not.toContain(fake);
		}
		expect(describeMeasuredRsiPolicy(advisorPrompt, archive)).toBeUndefined();

		const compiled = runScalableRsiLoop(advisorPrompt, { archive: new ScalableRsiArchive() });
		const rendered = renderCompiledSemanticPrompt(compiled.finalBlock);
		expect(rendered).not.toMatch(/\b0\.\d{2,}\b/);

		const base = runScalableRsiLoop(advisorPrompt, { archive: new ScalableRsiArchive() });
		runSessions(archive, base, DEFAULT_RSI_HYPERPARAMETERS, "inc", [true, false, false, true, false]);
		runSessions(archive, base, CHALLENGER, "chal", Array(8).fill(true));
		expect(describeMeasuredRsiPolicy(advisorPrompt, archive)).toContain("verified in 8 of 8 recorded turns");
	});
});

describe("RsiTurnOutcomeTracker", () => {
	it("credits a run only when it carried verification evidence", () => {
		const tracker = new RsiTurnOutcomeTracker();
		tracker.observeToolStart("1", "read", { path: "a.ts" });
		tracker.observeToolEnd("1", "read", false);
		expect(tracker.settle()).toMatchObject({ observed: false, verified: false });

		tracker.observeToolStart("2", "bash", { command: "bun test test/a.test.ts" });
		tracker.observeToolEnd("2", "bash", false);
		expect(tracker.settle()).toMatchObject({ observed: true, verified: true, verificationPasses: 1 });
	});

	it("marks a run failed while a failure is unresolved and verified once a check passes again", () => {
		const tracker = new RsiTurnOutcomeTracker();
		tracker.observeToolStart("1", "bash", { command: "cargo test" });
		tracker.observeToolEnd("1", "bash", true);
		tracker.observeToolStart("2", "bash", { command: "ls" });
		tracker.observeToolEnd("2", "bash", false);
		expect(tracker.settle()).toMatchObject({ observed: true, verified: false, unresolvedFailures: 1 });

		tracker.observeToolStart("3", "bash", { command: "cargo test" });
		tracker.observeToolEnd("3", "bash", true);
		tracker.observeToolStart("4", "bash", { command: "cargo test" });
		tracker.observeToolEnd("4", "bash", false);
		expect(tracker.settle()).toMatchObject({ observed: true, verified: true });
	});
});
