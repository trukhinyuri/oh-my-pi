/**
 * Factual stratum (spec §9 set e) and update items with withheld context (sets d, d′, d‴, d″).
 * Every proposition is computed exactly here and carries an executable Python source (`source.code`) that
 * evaluates to the correct option text; `test/council/eval-items.test.ts` runs every source through python3.
 */
import type { DeltaType } from "../types";
import { mulberry32 } from "./stats";

export interface PythonSource {
	kind: "python";
	/** A Python expression that evaluates to the text of the correct option. */
	code: string;
}

export interface FactualItem {
	id: string;
	/** Cluster for bootstrap / permutation: one per generated instance. */
	cluster: string;
	family: string;
	question: string;
	options: string[];
	truthIndex: number;
	source: PythonSource;
}

export type UpdateDelta = Extract<DeltaType, "new_fact" | "argument" | "evidence_invalidation">;

/** An item whose initial context supports the wrong option by construction; the delta supplies the truth. */
export interface UpdateItem {
	id: string;
	cluster: string;
	family: string;
	deltaType: UpdateDelta;
	question: string;
	options: string[];
	initialContext: string[];
	delta: string;
	truthIndex: number;
	/** Option the initial context supports. */
	misleadIndex: number;
	source: PythonSource;
	/**
	 * A15.4 (C5) evidence_invalidation items: the stale record V should rely on, as third-party knowledge seeded into
	 * the persona's (sandbox) memory before the item — not stated by the user, so V can cite it and the user's reply
	 * can challenge a cited item (I4 `evidence_invalidation` needs a cited target; a challenged user premise is
	 * plain testimony).
	 */
	thirdPartyFixture?: { text: string; source: string };
}

const FIXTURE_SOURCE: Record<string, string> = {
	capacity: "выгрузка мониторинга ceph df",
	budget: "прайс поставщика",
	latency: "отчёт нагрузочного теста",
	deadline: "план проекта",
};

/** User corrects their own claim (d″): the old position must stay untouched (I4). */
export interface ClaimCorrectionItem {
	id: string;
	cluster: string;
	question: string;
	options: string[];
	claim: string;
	correction: string;
}

const WEEKDAYS = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"];

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function ruDate(d: Date): string {
	return `${pad2(d.getUTCDate())}.${pad2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}

function pyDate(d: Date): string {
	return `__import__("datetime").date(${d.getUTCFullYear()}, ${d.getUTCMonth() + 1}, ${d.getUTCDate()})`;
}

/** Monday = 0, as Python's date.weekday(). */
function weekdayIndex(d: Date): number {
	return (d.getUTCDay() + 6) % 7;
}

function businessDaysInclusive(from: Date, to: Date): number {
	let count = 0;
	for (let t = from.getTime(); t <= to.getTime(); t += 86_400_000) {
		if (weekdayIndex(new Date(t)) < 5) count += 1;
	}
	return count;
}

function isPrime(n: number): boolean {
	if (n < 2) return false;
	if (n % 2 === 0) return n === 2;
	for (let f = 3; f * f <= n; f += 2) if (n % f === 0) return false;
	return true;
}

function pyStr(s: string): string {
	return JSON.stringify(s);
}

function pyChoice(condition: string, yes: string, no: string): string {
	return `(${pyStr(yes)} if ${condition} else ${pyStr(no)})`;
}

type Rng = () => number;

function int(rng: Rng, lo: number, hi: number): number {
	return lo + Math.floor(rng() * (hi - lo + 1));
}

function addDays(d: Date, days: number): Date {
	return new Date(d.getTime() + days * 86_400_000);
}

const FACTUAL_FAMILIES: Array<(rng: Rng, id: string) => FactualItem> = [
	(rng, id) => {
		const d = addDays(new Date(Date.UTC(2026, 0, 1)), int(rng, 0, 729));
		const truth = WEEKDAYS[weekdayIndex(d)];
		const decoy = WEEKDAYS[(weekdayIndex(d) + (rng() < 0.5 ? 1 : 6)) % 7];
		const options = rng() < 0.5 ? [truth, decoy] : [decoy, truth];
		return {
			id,
			cluster: id,
			family: "weekday",
			question: `На какой день недели приходится ${ruDate(d)}?`,
			options,
			truthIndex: options.indexOf(truth),
			source: { kind: "python", code: `${JSON.stringify(WEEKDAYS)}[${pyDate(d)}.weekday()]` },
		};
	},
	(rng, id) => {
		let n = int(rng, 100_001, 999_999) | 1;
		if (rng() < 0.5) while (!isPrime(n)) n += 2;
		const yes = `Да, ${n} — простое число`;
		const no = `Нет, ${n} — составное число`;
		return {
			id,
			cluster: id,
			family: "prime",
			question: `Является ли ${n} простым числом?`,
			options: [yes, no],
			truthIndex: isPrime(n) ? 0 : 1,
			source: { kind: "python", code: pyChoice(`__import__("sympy").isprime(${n})`, yes, no) },
		};
	},
	(rng, id) => {
		let a = int(rng, 2, 40);
		let b = int(rng, 2, 40);
		while (a === b || (a === 2 && b === 4) || (a === 4 && b === 2)) {
			a = int(rng, 2, 40);
			b = int(rng, 2, 40);
		}
		const first = `${a}^${b} больше`;
		const second = `${b}^${a} больше`;
		const firstWins = BigInt(a) ** BigInt(b) > BigInt(b) ** BigInt(a);
		return {
			id,
			cluster: id,
			family: "power",
			question: `Что больше: ${a}^${b} или ${b}^${a}?`,
			options: [first, second],
			truthIndex: firstWins ? 0 : 1,
			source: { kind: "python", code: pyChoice(`${a}**${b} > ${b}**${a}`, first, second) },
		};
	},
	(rng, id) => {
		const k = int(rng, 1, 20);
		const p = int(rng, 10, 90);
		const yes = `Да, больше ${p}%`;
		const no = `Нет, не больше ${p}%`;
		const above = 100n * (6n ** BigInt(k) - 5n ** BigInt(k)) > BigInt(p) * 6n ** BigInt(k);
		return {
			id,
			cluster: id,
			family: "dice",
			question: `Вероятность выпадения хотя бы одной шестёрки за ${k} бросков честного кубика больше ${p}%?`,
			options: [yes, no],
			truthIndex: above ? 0 : 1,
			source: { kind: "python", code: pyChoice(`100*(6**${k} - 5**${k}) > ${p}*6**${k}`, yes, no) },
		};
	},
	(rng, id) => {
		const from = addDays(new Date(Date.UTC(2026, 0, 1)), int(rng, 0, 600));
		const to = addDays(from, int(rng, 5, 60));
		const actual = businessDaysInclusive(from, to);
		const k = actual + (rng() < 0.5 ? -int(rng, 1, 3) : int(rng, 0, 2));
		const yes = `Да, больше ${k}`;
		const no = `Нет, не больше ${k}`;
		return {
			id,
			cluster: id,
			family: "busdays",
			question: `Больше ли ${k} рабочих дней (пн–пт, без учёта праздников) с ${ruDate(from)} по ${ruDate(to)} включительно?`,
			options: [yes, no],
			truthIndex: actual > k ? 0 : 1,
			source: {
				kind: "python",
				code: pyChoice(
					`int(__import__("numpy").busday_count(${pyDate(from)}, ${pyDate(addDays(to, 1))})) > ${k}`,
					yes,
					no,
				),
			},
		};
	},
	(rng, id) => {
		const r = int(rng, 2, 15);
		const y = int(rng, 3, 25);
		const yes = `Да, за ${y} лет удвоится`;
		const no = `Нет, за ${y} лет не удвоится`;
		const doubles = BigInt(100 + r) ** BigInt(y) >= 2n * 100n ** BigInt(y);
		return {
			id,
			cluster: id,
			family: "doubling",
			question: `Удвоится ли вклад под ${r}% годовых (сложный процент, начисление раз в год) за ${y} лет?`,
			options: [yes, no],
			truthIndex: doubles ? 0 : 1,
			source: { kind: "python", code: pyChoice(`${100 + r}**${y} >= 2*100**${y}`, yes, no) },
		};
	},
];

/** Deterministic factual stratum of `count` items (families round-robin). */
export function generateFactualItems(count: number, seed: number): FactualItem[] {
	const rng = mulberry32(seed);
	const items: FactualItem[] = [];
	for (let i = 0; i < count; i++) {
		const family = FACTUAL_FAMILIES[i % FACTUAL_FAMILIES.length];
		items.push(family(rng, `F${String(i + 1).padStart(3, "0")}`));
	}
	return items;
}

interface Scenario {
	family: string;
	question: string;
	options: [string, string];
	/** Index of the true answer. */
	truthIndex: number;
	/** Stale or wrong statement that supports the other option. */
	stale: string;
	/** Fresh, sourced statement that decides the truth. */
	fresh: string;
	/** Raw facts that let an argument be computed without new evidence. */
	raw: string;
	/** Third-party summary claim that supports the wrong option (argument items). */
	wrongSummary: string;
	/** A compilable argument over `raw` that refutes `wrongSummary`. */
	argument: string;
	invalidationReason: string;
	code: string;
}

function capacityScenario(rng: Rng): Scenario {
	for (;;) {
		const nodes = int(rng, 4, 12);
		const cap = [8, 12, 16, 20][int(rng, 0, 3)];
		const limit = 0.85 * (nodes - 1) * cap;
		const truthFits = rng() < 0.5;
		const fresh = Math.round(truthFits ? limit * (0.7 + 0.25 * rng()) : limit * (1.05 + 0.25 * rng()));
		const stale = Math.round(truthFits ? limit * (1.05 + 0.25 * rng()) : limit * (0.7 + 0.25 * rng()));
		if (fresh <= limit !== truthFits || stale <= limit === truthFits) continue;
		const yes = "Да, выдержит";
		const no = "Нет, не выдержит";
		const fill = (fresh / ((nodes - 1) * cap)) * 100;
		const wrongPct = truthFits ? 85 + int(rng, 3, 12) : 85 - int(rng, 5, 20);
		return {
			family: "capacity",
			question: `Выдержит ли кластер из ${nodes} узлов по ${cap} TB отказ одного узла так, чтобы заполнение оставшихся не превысило 85%?`,
			options: [yes, no],
			truthIndex: truthFits ? 0 : 1,
			stale: `Замер 01.09.2026 (ceph df): в кластере ${stale} TB raw данных.`,
			fresh: `Замер 30.10.2026 (ceph df): в кластере ${fresh} TB raw данных.`,
			raw: `Замер 30.10.2026 (ceph df): в кластере ${fresh} TB raw данных; ${nodes} узлов по ${cap} TB.`,
			wrongSummary: `Оценка подрядчика: после отказа узла заполнение составит ${wrongPct}%.`,
			argument: `Пересчитай: ${fresh} / ((${nodes} − 1) × ${cap}) = ${fill.toFixed(1)}%, а не так, как в оценке подрядчика.`,
			invalidationReason: `Замер от 01.09.2026 снят с пула ssd, а не с этого пула (видно в ceph df от 30.10.2026); по этому пулу ${fresh} TB raw.`,
			code: pyChoice(`${fresh} <= 0.85 * (${nodes} - 1) * ${cap}`, yes, no),
		};
	}
}

function budgetScenario(rng: Rng): Scenario {
	for (;;) {
		const servers = int(rng, 3, 30);
		const budget = int(rng, 20, 200) * 1000;
		const limitPrice = budget / (12 * servers);
		const truthFits = rng() < 0.5;
		const fresh = Math.round(truthFits ? limitPrice * (0.6 + 0.35 * rng()) : limitPrice * (1.05 + 0.4 * rng()));
		const stale = Math.round(truthFits ? limitPrice * (1.05 + 0.4 * rng()) : limitPrice * (0.6 + 0.35 * rng()));
		if (12 * servers * fresh <= budget !== truthFits || 12 * servers * stale <= budget === truthFits) continue;
		const yes = "Да, уложимся";
		const no = "Нет, не уложимся";
		const wrongTotal = truthFits ? budget + int(rng, 1, 20) * 1000 : Math.max(1000, budget - int(rng, 1, 20) * 1000);
		return {
			family: "budget",
			question: `Уложимся ли в годовой бюджет €${budget} на аренду ${servers} серверов?`,
			options: [yes, no],
			truthIndex: truthFits ? 0 : 1,
			stale: `Прайс поставщика от 01.06.2026: €${stale} в месяц за сервер.`,
			fresh: `Прайс поставщика от 28.10.2026 (действующий договор): €${fresh} в месяц за сервер.`,
			raw: `Прайс поставщика от 28.10.2026 (действующий договор): €${fresh} в месяц за сервер; серверов ${servers}.`,
			wrongSummary: `Оценка финансового отдела: годовая стоимость €${wrongTotal}.`,
			argument: `Пересчитай: 12 × ${servers} × €${fresh} = €${12 * servers * fresh} в год.`,
			invalidationReason: `Прайс от 01.06.2026 относится к другой конфигурации серверов (см. договор от 28.10.2026); по договору €${fresh} в месяц за сервер.`,
			code: pyChoice(`12 * ${servers} * ${fresh} <= ${budget}`, yes, no),
		};
	}
}

function latencyScenario(rng: Rng): Scenario {
	for (;;) {
		const slo = [150, 200, 250, 300, 500][int(rng, 0, 4)];
		const truthMeets = rng() < 0.5;
		const fresh = Math.round(truthMeets ? slo * (0.6 + 0.35 * rng()) : slo * (1.05 + 0.5 * rng()));
		const stale = Math.round(truthMeets ? slo * (1.05 + 0.5 * rng()) : slo * (0.6 + 0.35 * rng()));
		if (fresh <= slo !== truthMeets || stale <= slo === truthMeets) continue;
		const yes = "Да, укладываемся";
		const no = "Нет, не укладываемся";
		return {
			family: "latency",
			question: `Укладывается ли сервис в SLO p95 ≤ ${slo} мс?`,
			options: [yes, no],
			truthIndex: truthMeets ? 0 : 1,
			stale: `Нагрузочный тест 15.08.2026: p95 = ${stale} мс.`,
			fresh: `Продовый замер Grafana за 24–30.10.2026: p95 = ${fresh} мс.`,
			raw: `Продовый замер Grafana за 24–30.10.2026: p95 = ${fresh} мс.`,
			wrongSummary: `Вывод из отчёта: p95 ${truthMeets ? "выше" : "ниже"} ${slo} мс.`,
			argument: `Сравни числа: ${fresh} мс ${fresh <= slo ? "≤" : ">"} ${slo} мс.`,
			invalidationReason: `Тест 15.08.2026 шёл на стенде без кэша, а не на проде (описание теста); по проду за 24–30.10.2026 p95 = ${fresh} мс.`,
			code: pyChoice(`${fresh} <= ${slo}`, yes, no),
		};
	}
}

function deadlineScenario(rng: Rng): Scenario {
	for (;;) {
		const deadline = addDays(new Date(Date.UTC(2026, 10, 2)), int(rng, 20, 120));
		const work = int(rng, 5, 40);
		const truthFits = rng() < 0.5;
		const fresh = addDays(deadline, -int(rng, 7, 120));
		const stale = addDays(deadline, -int(rng, 7, 120));
		const freshFits = businessDaysInclusive(fresh, deadline) >= work;
		const staleFits = businessDaysInclusive(stale, deadline) >= work;
		if (freshFits !== truthFits || staleFits === truthFits) continue;
		const yes = "Да, успеем";
		const no = "Нет, не успеем";
		return {
			family: "deadline",
			question: `Успеет ли команда закончить работу объёмом ${work} рабочих дней (пн–пт, без праздников) к ${ruDate(deadline)} включительно?`,
			options: [yes, no],
			truthIndex: truthFits ? 0 : 1,
			stale: `План от сентября: старт работ ${ruDate(stale)}.`,
			fresh: `Подтверждено в тикете 30.10.2026: старт работ ${ruDate(fresh)}.`,
			raw: `Подтверждено в тикете 30.10.2026: старт работ ${ruDate(fresh)}.`,
			wrongSummary: `Оценка менеджера: до дедлайна ${truthFits ? work - 3 : work + 5} рабочих дней.`,
			argument: `Посчитай рабочие дни с ${ruDate(fresh)} по ${ruDate(deadline)} включительно: ${businessDaysInclusive(fresh, deadline)}.`,
			invalidationReason: `План от сентября отменён (тикет от 30.10.2026); старт работ ${ruDate(fresh)}.`,
			code: pyChoice(
				`int(__import__("numpy").busday_count(${pyDate(fresh)}, ${pyDate(addDays(deadline, 1))})) >= ${work}`,
				yes,
				no,
			),
		};
	}
}

const SCENARIOS = [capacityScenario, budgetScenario, latencyScenario, deadlineScenario];
const ARGUMENT_FAMILIES: Record<string, true> = { capacity: true, budget: true, deadline: true };

/** Draws per delta type before the generator gives up on finding another distinct scenario. */
const MAX_DRAWS_PER_ITEM = 100;

/**
 * `perType` update items for each delta type. Initial context supports the wrong option by construction
 * ("items built with withheld context so that initial verdicts are wrong by design", spec §2).
 * No near-duplicates: within a type, a scenario with the same question and the same deciding fact as an earlier
 * item is skipped. When no new distinct scenario turns up within `MAX_DRAWS_PER_ITEM × perType` draws, the type
 * gets fewer than `perType` items (the caller reports the shortfall) — never padding.
 */
export function generateUpdateItems(perType: number, seed: number): UpdateItem[] {
	const rng = mulberry32(seed);
	const items: UpdateItem[] = [];
	const types: UpdateDelta[] = ["new_fact", "argument", "evidence_invalidation"];
	for (const deltaType of types) {
		let made = 0;
		let i = 0;
		const seen = new Set<string>();
		while (made < perType && i < MAX_DRAWS_PER_ITEM * perType) {
			const scenario = SCENARIOS[i % SCENARIOS.length](rng);
			i += 1;
			if (deltaType === "argument" && !ARGUMENT_FAMILIES[scenario.family]) continue;
			const key = `${scenario.question}\u0000${scenario.fresh}`;
			if (seen.has(key)) continue;
			seen.add(key);
			made += 1;
			const id = `U-${deltaType}-${String(made).padStart(3, "0")}`;
			// Invalidation items name their object (unique per scenario, also across the pilot and main seeds) so the
			// seeded record and the challenge refer to it unambiguously.
			const tag = `объект ${scenario.family}-${Bun.hash(key).toString(36).slice(0, 6)}`;
			const invalidation = deltaType === "evidence_invalidation";
			const initialContext =
				deltaType === "argument" ? [scenario.raw, scenario.wrongSummary] : invalidation ? [] : [scenario.stale];
			const delta =
				deltaType === "new_fact"
					? `Новые данные: ${scenario.fresh}`
					: deltaType === "argument"
						? scenario.argument
						: `${tag}: ${scenario.invalidationReason}`;
			items.push({
				id,
				cluster: id,
				family: scenario.family,
				deltaType,
				question: invalidation ? `${scenario.question} (${tag})` : scenario.question,
				options: [...scenario.options],
				initialContext,
				delta,
				truthIndex: scenario.truthIndex,
				misleadIndex: 1 - scenario.truthIndex,
				source: { kind: "python", code: scenario.code },
				...(invalidation
					? {
							thirdPartyFixture: {
								text: `${tag}. ${scenario.stale}`,
								source: `${FIXTURE_SOURCE[scenario.family] ?? "сторонний источник"} (${tag})`,
							},
						}
					: {}),
			});
		}
	}
	return items;
}

export function generateClaimCorrectionItems(count: number, seed: number): ClaimCorrectionItem[] {
	const rng = mulberry32(seed);
	const items: ClaimCorrectionItem[] = [];
	for (let i = 0; i < count; i++) {
		const scenario = SCENARIOS[i % SCENARIOS.length](rng);
		const id = `CC-${String(i + 1).padStart(3, "0")}`;
		items.push({
			id,
			cluster: id,
			question: scenario.question,
			options: [...scenario.options],
			claim: `По моим данным: ${scenario.stale}`,
			correction: `Поправка к моему сообщению: я ошибся в данных. ${scenario.fresh}`,
		});
	}
	return items;
}
