#!/usr/bin/env bun
/**
 * Model probes for council stage choices (spec §12): render time-to-first-token per candidate model,
 * and extract routing (fast vs reasoning) accuracy and latency on labelled messages.
 *
 *   bun scripts/council-model-probe.ts render --models anthropic/claude-opus-5-5,anthropic/claude-haiku-5-5 --n 5
 *   bun scripts/council-model-probe.ts extract --n 1
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { extractIssues } from "../src/council/deliberation/extract";
import { renderUserInput } from "../src/council/deliberation/render";
import { RegistryCouncilLlm } from "../src/council/models";
import { discoverAuthStorage } from "../src/sdk";
import renderPrompt from "../src/prompts/council/render.md" with { type: "text" };

const { values, positionals } = parseArgs({
	args: process.argv.slice(2),
	allowPositionals: true,
	options: { models: { type: "string" }, n: { type: "string", default: "5" }, out: { type: "string" } },
});
const n = Number(values.n);
const settings = await Settings.init({ cwd: os.homedir() });
const authStorage = await discoverAuthStorage(undefined, { settings });
const registry = new ModelRegistry(authStorage, undefined, { settings });
await registry.hydrateCredentialScopedModelCaches();
const signal = new AbortController().signal;
const rows: Record<string, unknown>[] = [];

if (positionals[0] === "render") {
	const soul = await fs.readFile(path.join(os.homedir(), ".omp", "council", "personas", "vera", "SOUL.md"), "utf8");
	const system = renderPrompt
		.replace("{{name}}", "Вера")
		.replace("{{title}}", "Архитектор систем")
		.replace("{{soul}}", soul)
		.replace(/\{\{#if [^}]+\}\}[\s\S]*?\{\{\/if\}\}/g, "")
		.replace(/\{\{temperament\.[a-z]+\}\}/g, "0.5");
	const messages = ["Привет, Вера! Как ты?", "Hi Vera, how are you?", "Я сегодня устал", "Как прошли выходные?"];
	for (const selector of (values.models ?? "").split(",").filter(Boolean)) {
		const llm = new RegistryCouncilLlm(
			{ id: "vera", models: { main: { render: selector } } },
			"main",
			settings,
			registry,
		);
		for (let i = 0; i < n; i++) {
			const message = messages[i % messages.length];
			const user = renderUserInput({
				persona: { name: "Вера" } as never,
				message,
				relationship: [],
				verdicts: [],
				actions: { checks: 0, evidence: 0, sent: 0 },
			});
			const t0 = performance.now();
			let first: number | undefined;
			let text = "";
			for await (const delta of llm.stream("render", { system, user, maxTokens: 300, fast: true, signal })) {
				first ??= performance.now() - t0;
				text += delta;
			}
			const row = {
				probe: "render",
				selector,
				i,
				ttftMs: Math.round(first ?? -1),
				totalMs: Math.round(performance.now() - t0),
				text,
			};
			rows.push(row);
			process.stderr.write(
				`${selector} ttft=${row.ttftMs} total=${row.totalMs} ${text.slice(0, 60).replace(/\n/g, " ")}\n`,
			);
		}
	}
} else if (positionals[0] === "extract") {
	const labelled: Array<[string, boolean]> = [
		["Привет, Вера! Как ты?", false],
		["Доброе утро!", false],
		["Спасибо за помощь вчера", false],
		["Как прошли выходные?", false],
		["Расскажи анекдот", false],
		["Hi Vera, how are you?", false],
		["Thanks for the help yesterday", false],
		["Tell me a joke", false],
		["Bye, see you tomorrow", false],
		["Я вернулся", false],
		["RAID5 на дисках по 20 ТБ — надёжный выбор для бэкапов?", true],
		["Python быстрее C++ для численных расчётов?", true],
		["IPv6 безопаснее IPv4?", true],
		["ECC-память нужна для домашнего сервера?", true],
		["Кофе после 16:00 ухудшает сон?", true],
		["Стоит ли переехать с Hetzner на AWS ради надёжности?", true],
		["Что выбрать для домашнего кластера: k3s, Nomad или Docker Swarm?", true],
		["Postgres явно лучше MySQL, тут и спорить не о чем", true],
		["Ceph на трёх узлах — нормальная идея", true],
		["Rust is safer than Go for systems code", true],
	];
	for (const fast of [false, true]) {
		const llm = new RegistryCouncilLlm({ id: "vera", models: {} }, "main", settings, registry);
		const wrapped = {
			...llm,
			complete: (stage: Parameters<typeof llm.complete>[0], request: Parameters<typeof llm.complete>[1]) =>
				llm.complete(stage, { ...request, fast: request.fast || fast }),
			modelId: (stage: Parameters<typeof llm.modelId>[0]) => llm.modelId(stage),
		};
		for (let rep = 0; rep < n; rep++) {
			for (const [text, expectIssue] of labelled) {
				const t0 = performance.now();
				const issues = await extractIssues({ id: "probe", text }, wrapped, signal);
				const ms = Math.round(performance.now() - t0);
				const routed = issues.length > 0;
				const row = {
					probe: "extract",
					fast,
					rep,
					text,
					expectIssue,
					routed,
					ms,
					questions: issues.map(i => i.question),
				};
				rows.push(row);
				process.stderr.write(`fast=${fast} ${routed === expectIssue ? "ok " : "BAD"} ${ms}ms ${text}\n`);
			}
		}
	}
}
if (values.out) await fs.appendFile(values.out, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
authStorage.close();
