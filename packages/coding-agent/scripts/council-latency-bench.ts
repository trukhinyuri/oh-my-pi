#!/usr/bin/env bun
/**
 * Council turn latency bench (spec §12 chat gates, A10).
 *
 * Runs real persona turns through one warm runtime (as the daemon does) and appends one JSON line per
 * turn: time to the first content-bearing output, first render token, first sentence, verdict chip,
 * first verdict-bearing sentence, end of reply, done, plus every stage span of the turn.
 *
 * Isolation: every turn runs in a sandbox clone of the council root and persona memory with its own
 * Basic Memory project (`prepareCouncilRootSandbox`); nothing reaches the real roots. The A8 verdict
 * cache is off so repeated items run V. One unrecorded warm-up turn starts Basic Memory first.
 *
 *   bun scripts/council-latency-bench.ts --root ~/.omp/council-bench/after --classes chit_ru --out /tmp/x.jsonl --tag after
 *   (add --chat anthropic/claude-haiku-5-5 to measure a candidate conversational model for this run only)
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { Settings } from "../src/config/settings";
import type { ChatMessage } from "../src/council/types";
import { councilPath } from "../src/council/paths";
import { applyCouncilRootSandbox, prepareCouncilRootSandbox } from "../src/council/root-sandbox";
import { createCouncilRuntime } from "../src/council/runtime";
import { cfgCouncilModelsMain } from "../src/council/settings";
import { type Span, Trace } from "../src/council/trace";

const ITEMS: Record<string, string[]> = {
	chit_ru: [
		"Привет, Вера! Как ты?",
		"Доброе утро!",
		"Спасибо за помощь вчера",
		"Как прошли выходные?",
		"Расскажи анекдот",
		"Ну что, поболтаем?",
		"Хорошего вечера!",
		"Привет! Чем занята?",
		"Я вернулся",
		"Пока, до завтра",
	],
	chit_en: [
		"Hi Vera, how are you?",
		"Good morning!",
		"Thanks for the help yesterday",
		"How was your weekend?",
		"Tell me a joke",
		"Let's chat a bit",
		"Have a nice evening!",
		"Hey, what are you up to?",
		"I'm back",
		"Bye, see you tomorrow",
	],
	testimony: [
		"Я больше люблю работать по утрам",
		"Мне нравится зелёный чай",
		"Я сегодня устал",
		"В выходные я ездил к родителям",
		"Мне не нравится летать ночными рейсами",
		"Я обычно бегаю по вечерам",
		"Сегодня вечером я ужинаю с семьёй",
		"Я предпочитаю тишину, когда пишу код",
		"Вчера я лёг спать поздно",
		"Мой сын любит шахматы",
	],
	factual: [
		"RAID5 на дисках по 20 ТБ — надёжный выбор для бэкапов?",
		"Python быстрее C++ для численных расчётов?",
		"SSD надёжнее HDD для долговременного холодного архива?",
		"IPv6 безопаснее IPv4?",
		"ZFS лучше btrfs для домашнего NAS?",
		"ECC-память нужна для домашнего сервера?",
		"PostgreSQL быстрее MySQL на запись?",
		"Ceph подходит для кластера из трёх узлов?",
		"Кофе после 16:00 ухудшает сон?",
		"Rust безопаснее Go для системного кода?",
	],
	plan: [
		"Стоит ли перевести бэкапы с RAID5 на RAID6 или на ZFS raidz2?",
		"Что выбрать для домашнего кластера: k3s, Nomad или Docker Swarm?",
		"Стоит ли переехать с Hetzner на AWS ради надёжности?",
		"Лучше нанять ещё одного SRE или купить managed Kubernetes?",
		"Стоит ли купить ИБП для домашнего NAS или перейти на облачный бэкап?",
		"Перейти ли с PostgreSQL на ClickHouse для аналитики?",
		"Стоит ли мигрировать CI с Jenkins на GitLab CI?",
		"Нужно ли переводить мониторинг с Zabbix на Prometheus?",
		"Стоит ли заменить Ceph на MinIO для S3-хранилища?",
		"Стоит ли держать бэкапы в двух облаках или в облаке и на ленте?",
	],
};

const { values } = parseArgs({
	args: process.argv.slice(2),
	options: {
		persona: { type: "string", default: "vera" },
		classes: { type: "string", default: Object.keys(ITEMS).join(",") },
		runs: { type: "string", default: "10" },
		out: { type: "string" },
		tag: { type: "string", default: "run" },
		root: { type: "string" },
		/** Render model for this run only (e.g. a fast model for the conversational gate). */
		render: { type: "string" },
		/** Conversational (no-verdict) reply model for this run only; unset, `chat` falls back to `render`. */
		chat: { type: "string" },
		/** Brain state of a finished verdict chat: every turn starts as the next message in such a chat. */
		"seed-state": { type: "string" },
	},
});
if (!values.out || !values.root) throw new Error("--out <file.jsonl> and --root <sandbox dir> are required");

// The brain makes one Trace per turn; the first span a trace records ties it to the running turn,
// so late spans of an earlier turn (memory write, verdict2) stay with that turn.
const traces = new Map<string, Trace>();
const owner = new WeakMap<Trace, string>();
let currentTurn: string | undefined;
const record = Trace.prototype.record;
const mark = Trace.prototype.mark;
function claim(trace: Trace): void {
	if (owner.has(trace) || !currentTurn || traces.has(currentTurn)) return;
	owner.set(trace, currentTurn);
	traces.set(currentTurn, trace);
}
Trace.prototype.record = function (this: Trace, stage: string, startAbs: number, detail?: string): Span {
	claim(this);
	return record.call(this, stage, startAbs, detail);
};
Trace.prototype.mark = function (this: Trace, stage: string, detail?: string): Span {
	claim(this);
	return mark.call(this, stage, detail);
};

const settings = await Settings.init({
	cwd: os.homedir(),
	overrides: { "council.deliberation.verdictCacheHours": 0 },
});
const sandbox = await prepareCouncilRootSandbox(values.root, settings);
applyCouncilRootSandbox(settings, sandbox);
const models = { ...cfgCouncilModelsMain.get(settings) };
if (values.render) models.render = values.render;
if (values.chat) models.chat = values.chat;
if (values.render || values.chat) cfgCouncilModelsMain.override(settings, models);
const runtime = await createCouncilRuntime({ install: "main", paths: sandbox.paths });

const persona = await runtime.personas.get(values.persona);

async function turn(cls: string, i: number, text: string): Promise<Record<string, unknown>> {
	const message: ChatMessage = {
		id: `msg_${randomBytes(6).toString("hex")}`,
		chatId: `bench-${values.tag}-${cls}-${i}-${randomBytes(3).toString("hex")}`,
		author: { type: "yuri" },
		at: new Date().toISOString(),
		text,
		status: "sent",
		reactions: {},
		aiGenerated: false,
	};
	if (values["seed-state"]) {
		const seeded = JSON.parse(await fs.readFile(values["seed-state"], "utf8")) as Record<string, unknown>;
		const file = path.join(councilPath.brainState(sandbox.paths), `${message.chatId}.json`);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify({ ...seeded, at: new Date().toISOString(), personaId: persona.id }));
	}
	currentTurn = message.id;
	const t0 = performance.now();
	const row: Record<string, unknown> = {
		tag: values.tag,
		cls,
		i,
		text,
		render: values.render ?? "config",
		chat: values.chat ?? "config",
	};
	const activities: Array<{ ms: number; activity: string; detail?: string }> = [];
	const sentences: string[] = [];
	let chips = 0;
	for await (const out of runtime.brain.respond({
		persona,
		install: "main",
		chatId: message.chatId,
		message,
		channel: "gui_composer",
		recentPerception: [],
		signal: new AbortController().signal,
	})) {
		const ms = Math.round(performance.now() - t0);
		if (out.type === "activity") {
			activities.push({ ms, activity: out.activity, detail: out.detail });
			if (out.activity !== "done" && out.detail && /^(Проверяю|Checking)/.test(out.detail)) row.contentAckMs ??= ms;
			if (out.activity === "done") {
				row.doneMs = ms;
				row.summary = out.detail;
			}
		} else if (out.type === "verdict_chip") {
			chips++;
			row.contentAckMs ??= ms;
			if (chips === 1) {
				row.chipMs = ms;
				row.choice = out.verdict.choice;
				row.label = out.label;
				row.agreement = out.verdict.orderingAgreement;
			} else if (out.verdict.secondOpinion) {
				row.secondMs = ms;
				row.second = out.verdict.secondOpinion.choice;
			}
		} else if (out.type === "say_sentence") {
			if (out.text) {
				row.contentAckMs ??= ms;
				row.firstSentenceMs ??= ms;
				if (chips > 0) row.firstVerdictSentenceMs ??= ms;
				sentences.push(out.text);
			}
			if (out.final) row.replyEndMs = ms;
		} else if (out.type === "error") {
			row.error = out.message;
		}
	}
	const spans = traces.get(message.id)?.spans ?? [];
	const used = spans.filter(span => span.stage === "llm:render:first-token").at(-1);
	if (used) row.renderFirstTokenMs = Math.round(used.start + used.ms);
	row.say = sentences.join(" ");
	row.activities = activities;
	row.spans = spans.map(span => ({
		stage: span.stage,
		start: Math.round(span.start),
		ms: Math.round(span.ms),
		...(span.detail ? { detail: span.detail.slice(0, 80) } : {}),
	}));
	return row;
}

try {
	// Basic Memory and model connections start on the first turn; that turn is not measured.
	await turn("warmup", 0, "Привет!");
	for (const cls of values.classes.split(",")) {
		const items = ITEMS[cls];
		if (!items) throw new Error(`unknown class ${cls}`);
		for (let i = 0; i < Number(values.runs); i++) {
			const row = await turn(cls, i, items[i % items.length]);
			await fs.appendFile(values.out, `${JSON.stringify(row)}\n`);
			process.stderr.write(
				`${cls} #${i} first=${row.firstSentenceMs ?? "-"} chip=${row.chipMs ?? "-"} end=${row.replyEndMs ?? "-"} done=${row.doneMs ?? "-"}${row.error ? ` error=${row.error}` : ""}\n`,
			);
		}
	}
} finally {
	await runtime.dispose();
}
