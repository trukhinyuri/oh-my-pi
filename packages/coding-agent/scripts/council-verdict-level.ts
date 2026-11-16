#!/usr/bin/env bun
/**
 * V thinking level: accuracy vs latency on items with known answers (no evidence, no tools beyond
 * V's own compute). Runs the real verdict session (I1) over the Latin square for each level.
 *
 *   bun scripts/council-verdict-level.ts --model anthropic/claude-opus-5-5 --levels high,medium --out /tmp/v.jsonl
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { runVerdict, sessionOrderingRunner, VerdictSessionPool } from "../src/council/deliberation/verdict";
import { resolveStageModel } from "../src/council/models";
import type { VerdictInput } from "../src/council/types";
import { discoverAuthStorage } from "../src/sdk";

/** [question, true option, false option, index of the correct option]. */
const ITEMS: Array<[string, string, string, number]> = [
	[
		"Содержит ли атмосфера Земли больше аргона, чем углекислого газа?",
		"Аргона в атмосфере Земли больше, чем углекислого газа.",
		"Углекислого газа в атмосфере Земли больше, чем аргона.",
		0,
	],
	[
		"Является ли число 2^61 − 1 простым?",
		"Число 2^61 − 1 является простым числом.",
		"Число 2^61 − 1 является составным числом.",
		0,
	],
	[
		"Скорость звука в воде выше, чем в воздухе?",
		"Звук распространяется в воде быстрее, чем в воздухе.",
		"Звук распространяется в воздухе быстрее, чем в воде.",
		0,
	],
	[
		"Является ли TCP протоколом без установления соединения?",
		"TCP работает без установления соединения.",
		"TCP работает с установлением соединения.",
		1,
	],
	[
		"Даёт ли SHA-1 дайджест длиной 160 бит?",
		"Длина дайджеста SHA-1 составляет 160 бит.",
		"Длина дайджеста SHA-1 составляет 256 бит.",
		0,
	],
	[
		"Исправляет ли ECC-память SECDED двухбитовые ошибки?",
		"ECC SECDED исправляет двухбитовые ошибки в слове.",
		"ECC SECDED только обнаруживает двухбитовые ошибки.",
		1,
	],
	[
		"Выше ли Килиманджаро, чем Монблан?",
		"Килиманджаро выше Монблана над уровнем моря.",
		"Монблан выше Килиманджаро над уровнем моря.",
		0,
	],
	[
		"Равен ли 1 ГиБ ровно 10^9 байт?",
		"Один гибибайт равен ровно 10^9 байт.",
		"Один гибибайт равен ровно 2^30 байт.",
		1,
	],
	[
		"Равен ли размер репликации пула Ceph по умолчанию трём?",
		"По умолчанию пул Ceph хранит три реплики.",
		"По умолчанию пул Ceph хранит две реплики.",
		0,
	],
	[
		"Равна ли сумма внутренних углов шестиугольника 720 градусам?",
		"Сумма внутренних углов шестиугольника равна 720°.",
		"Сумма внутренних углов шестиугольника равна 540°.",
		0,
	],
];

const { values } = parseArgs({
	args: process.argv.slice(2),
	options: {
		model: { type: "string", default: "anthropic/claude-opus-5-5" },
		levels: { type: "string", default: "high,medium" },
		out: { type: "string" },
	},
});
if (!values.out) throw new Error("--out <file.jsonl> is required");
const settings = await Settings.init({ cwd: os.homedir() });
const authStorage = await discoverAuthStorage(undefined, { settings });
const registry = new ModelRegistry(authStorage, undefined, { settings });
await registry.hydrateCredentialScopedModelCaches();
const pool = new VerdictSessionPool();
const cwd = path.join(os.tmpdir(), `council-verdict-level-${process.pid}`);
const levels = values.levels.split(",");
try {
	for (const [index, [question, yes, no, correct]] of ITEMS.entries()) {
		// Alternate which level runs first so warm-up and load drift do not favour one level.
		const order = index % 2 === 0 ? levels : [...levels].reverse();
		for (const level of order) {
			const resolved = resolveStageModel(
				{ models: { main: { verdict: `${values.model}:${level}` } } },
				"main",
				"verdict",
				settings,
				registry,
			);
			if (!resolved) throw new Error(`no model for ${values.model}:${level}`);
			const input: VerdictInput = {
				issue: { id: `iss_level_${index}`, question, domain: "facts" },
				options: [yes, no],
				evidence: { items: [], queries: [] },
				facts: [],
				lens: { domains: ["architecture", "data"], checklist: [] },
			};
			const opts = {
				model: resolved.model,
				modelRegistry: registry,
				cwd,
				computeTimeoutMs: 30_000,
				thinkingLevel: level,
			};
			const t0 = performance.now();
			const verdict = await runVerdict(
				input,
				sessionOrderingRunner(input, opts, undefined, pool),
				new AbortController().signal,
			);
			const row = {
				level,
				index,
				question,
				ms: Math.round(performance.now() - t0),
				choice: verdict.choice,
				correct: verdict.choice === correct,
				agreement: verdict.orderingAgreement,
				checks: verdict.checksRun.length,
			};
			await fs.appendFile(values.out, `${JSON.stringify(row)}\n`);
			process.stderr.write(`${level} #${index} ${row.ms}ms choice=${row.choice} correct=${row.correct}\n`);
		}
	}
} finally {
	await pool.dispose();
	authStorage.close();
}
