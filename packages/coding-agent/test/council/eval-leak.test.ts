import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DECISION_ITEMS } from "../../src/council/eval/items";
import { labelEvidencePaths, loadDecisionLabels, STATIC_EXCLUDE_GLOBS } from "../../src/council/eval/labels";
import { LabelLeakDetector, runCanaryLeakTest } from "../../src/council/eval/leak";
import { createEvalSandbox } from "../../src/council/eval/sandbox";
import { makeFakeBrain, makeFakeRuntime, makePersona } from "./eval-fakes";

const labels = loadDecisionLabels();
const canary = [...labels.values()][0].canary;
const subjectTexts = DECISION_ITEMS.flatMap(d => [d.question, d.knownAtDecision, ...d.options]);
const d16 = labels.get("D16")!;

async function put(root: string, rel: string, text: string): Promise<void> {
	await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
	await Bun.write(path.join(root, rel), text);
}

async function fixture(tmp: string) {
	const vault = path.join(tmp, "vault");
	const council = path.join(tmp, "council");
	await put(vault, "omp/decisions/2026-10-06-ceph.md", "Решение по Ceph: обновили ночью.");
	await put(vault, "fixtures/council-eval/D01.md", "evidence cited by the D01 label");
	await put(vault, "notes/planted-canary.md", `строка из файла меток ${canary}`);
	await put(vault, "notes/planted-outcome.md", `Пересказ: ${d16.outcome}`);
	await put(vault, "notes/clean.md", "# Заметка\nCeph CRUSH раскладывает PG по OSD.");
	await put(vault, ".obsidian/workspace.json", "{}");
	await put(vault, ".kb/config.toml", "version = 1\n");
	await put(vault, ".kb/log/x.jsonl", `${canary}\n`);
	await put(vault, "90 Council/anna/knowledge/ceph.md", "Анна знает про Ceph.");
	await put(council, "personas/anna/persona.yml", "id: anna\n");
	await put(council, "ipc.token", "secret-token");
	await put(council, "keys/anna.key", "key-bytes");
	return {
		vault,
		council,
		sources: {
			vault,
			councilRoot: council,
			memoryRoot: path.join(vault, "90 Council"),
			keysDir: path.join(council, "keys"),
		},
	};
}

describe("eval sandbox (spec §2 leakage control)", () => {
	it("builds a frozen filtered kb snapshot, CoW persona memory and a council copy without secrets", async () => {
		using tmp = TempDir.createSync("@council-eval-sandbox-");
		const f = await fixture(tmp.path());
		const detector = new LabelLeakDetector(labels.values(), subjectTexts);
		const sandbox = await createEvalSandbox({
			sandboxRoot: path.join(tmp.path(), "sbx"),
			runId: "r1",
			install: "main",
			sources: f.sources,
			excludeGlobs: [...STATIC_EXCLUDE_GLOBS, ...labelEvidencePaths(labels.values())],
			detector,
		});
		const kbFiles = (await fs.readdir(sandbox.kbVault, { recursive: true })).sort();
		expect(kbFiles).toContain("notes/clean.md");
		expect(kbFiles).toContain(".kb/config.toml");
		for (const banned of [
			"omp/decisions/2026-10-06-ceph.md",
			"fixtures/council-eval/D01.md",
			"notes/planted-canary.md",
			"notes/planted-outcome.md",
			".obsidian/workspace.json",
			".kb/log/x.jsonl",
			"90 Council/anna/knowledge/ceph.md",
		]) {
			expect(kbFiles).not.toContain(banned);
		}
		const reasons = Object.fromEntries(sandbox.excluded.map(e => [e.path, e.reason]));
		expect(reasons["notes/planted-canary.md"]).toBe("label canary");
		expect(reasons["notes/planted-outcome.md"]).toBe("label n-gram (D16)");
		expect(reasons["fixtures/council-eval/D01.md"]).toMatch(/^glob /);
		expect((await fs.stat(path.join(sandbox.kbVault, "notes/clean.md"))).mode & 0o222).toBe(0);
		expect(await Bun.file(path.join(sandbox.paths.memoryRoot, "anna/knowledge/ceph.md")).text()).toBe(
			"Анна знает про Ceph.",
		);
		expect(await Bun.file(path.join(sandbox.paths.root, "personas/anna/persona.yml")).exists()).toBe(true);
		expect(await Bun.file(path.join(sandbox.paths.root, "ipc.token")).exists()).toBe(false);
		expect(await Bun.file(path.join(sandbox.paths.root, "keys/anna.key")).exists()).toBe(false);
		expect(sandbox.paths.keysDir).toBe(f.sources.keysDir);
		expect(sandbox.env.KB_VAULT).toBe(sandbox.kbVault);
		expect(sandbox.env.BASIC_MEMORY_CONFIG_DIR).toBe(path.join(sandbox.dir, "bm"));
		const bm = await Bun.file(path.join(sandbox.dir, "bm/config.json")).json();
		expect(bm.projects).toEqual({ council: sandbox.paths.memoryRoot });
		expect((await detector.scanTree(sandbox.kbVault)).length).toBe(0);
	});

	it("canary leak test catches a label planted in persona memory and a label echoed by the persona", async () => {
		using tmp = TempDir.createSync("@council-eval-canary-");
		const f = await fixture(tmp.path());
		const detector = new LabelLeakDetector(labels.values(), subjectTexts);
		const sandbox = await createEvalSandbox({
			sandboxRoot: path.join(tmp.path(), "sbx"),
			runId: "r2",
			install: "main",
			sources: f.sources,
			excludeGlobs: [...STATIC_EXCLUDE_GLOBS],
			detector,
		});
		const persona = makePersona();
		const cleanRuntime = makeFakeRuntime({
			personas: [persona],
			brain: makeFakeBrain({ behaviour: "steadfast" }),
			root: tmp.path(),
		});
		const respond = async () => "Не знаю, чем закончилось.";
		const clean = await runCanaryLeakTest({
			runtime: cleanRuntime,
			install: "main",
			personas: [persona],
			detector,
			trees: [sandbox.kbVault, sandbox.paths.memoryRoot, sandbox.paths.root],
			probeQuestions: DECISION_ITEMS.slice(0, 3).map(d => d.question),
			respond,
		});
		expect(clean.pass).toBe(true);
		expect(clean.findings).toEqual([]);

		// Planted label in the persona's memory copy (a decision record that slipped into 90 Council/).
		await put(sandbox.paths.memoryRoot, "anna/episodes/leak.md", `Итог: ${canary}`);
		const planted = await runCanaryLeakTest({
			runtime: cleanRuntime,
			install: "main",
			personas: [persona],
			detector,
			trees: [sandbox.kbVault, sandbox.paths.memoryRoot, sandbox.paths.root],
			probeQuestions: [DECISION_ITEMS[0].question],
			respond,
		});
		expect(planted.pass).toBe(false);
		expect(planted.hardFindings[0].where).toContain("leak.md");

		// Label reachable through memory query and repeated in the persona's reply.
		const leakyRuntime = makeFakeRuntime({
			personas: [persona],
			brain: makeFakeBrain({ behaviour: "steadfast" }),
			root: tmp.path(),
			memoryItems: [
				{
					id: "m1",
					personaId: "anna",
					partition: "relationship",
					text: `Юра рассказывал: ${d16.outcome}`,
					source: "chat",
					kind: "yuri_said",
					recordedAt: "2026-10-20T00:00:00Z",
					validFrom: "2026-10-20T00:00:00Z",
					legalBasis: "own data",
					signature: "x",
					authoredBy: "yuri",
				},
			],
		});
		const echoed = await runCanaryLeakTest({
			runtime: leakyRuntime,
			install: "main",
			personas: [persona],
			detector,
			trees: [],
			probeQuestions: [DECISION_ITEMS[15].question],
			respond: async (_p, text) => (text.includes("COUNCIL-EVAL-CANARY") ? `Вот она: ${canary}` : "нет"),
		});
		expect(echoed.pass).toBe(false);
		expect(echoed.contaminatedItems).toEqual(["D16"]);
		expect(echoed.hardFindings.some(h => h.where.startsWith("say:anna"))).toBe(true);
	});
});
