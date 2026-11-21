import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	clearCoordinatorCardCache,
	extractCardScreenSection,
	formatStaleCardFreshnessLine,
	loadCoordinatorCardRecord,
	loadCoordinatorQueueAndCards,
} from "../src/coordinator-mode/card-store";

const DAY_MS = 24 * 60 * 60_000;

function askJson(): string {
	return JSON.stringify({
		question: "▶ ТЫ: Ответить в найденном, исправленном треде OKR.\nВыбор готовит черновик; отправка отдельно.",
		options: [
			{
				label: "A — рекомендуемый вариант",
				description: "Выбрать исправленный тред и подготовить строку ниже. Ответ только о текущем отображении.",
			},
			{
				label: "B — отложить действие",
				description: "Не отвечать на старый комментарий. Текст наружу отсутствует; обсуждение останется открытым.",
			},
		],
		recommended: 0,
	});
}

// A Card v13 screen: no `## Экран` heading and none of the 20 blocks the old validator demanded.
const CARD_V13_SCREEN = [
	"**Решаем:** ответить в найденном треде OKR.",
	"**Уровень:** QUICK — только выбор черновика; исполнение отдельно.",
	"",
	"**A — точный текст:**",
	"> 61% now, with a single % sign.",
	"",
	"- **A:** Выбрать исправленный тред и подготовить строку ниже.",
	"- **B:** Не отвечать на старый комментарий; обсуждение останется открытым.",
].join("\n");

// The same shape with a table whose action cell offers sending: the old screen validator rejected it.
const CARD_WITH_SEND_ROW = [
	"**Решаем:** чем закончить переписку с Алексом.",
	"",
	"| Вариант | Действие | Последствие |",
	"| --- | --- | --- |",
	"| A | Нажму Send в поле ответа | Черновик уходит сразу, откат — удалить сообщение |",
	"| B | Отложить | Ничего не уходит, тред остаётся открытым |",
].join("\n");

describe("extractCardScreenSection", () => {
	it("keeps inner ## headings and stops at the closing marker", () => {
		const markdown = [
			"---",
			"item: okr-1",
			"status: ready",
			"---",
			"",
			"## Экран",
			"**Решаем:** ответить в треде.",
			"",
			"## Основание",
			"внутренний текст основания",
			"<!-- /Экран -->",
			"после маркера",
		].join("\n");
		const screen = extractCardScreenSection(markdown);
		expect(screen).toContain("**Решаем:** ответить в треде.");
		expect(screen).toContain("## Основание");
		expect(screen).toContain("внутренний текст основания");
		expect(screen).not.toContain("после маркера");
		expect(screen).not.toContain("item: okr-1");
	});

	it("falls back to the body without frontmatter when the card has no screen heading", () => {
		const markdown = ["---", "item: okr-2", "---", "", "**Решаем:** текст.", "<!-- /Screen -->", "после"].join("\n");
		const screen = extractCardScreenSection(markdown);
		expect(screen).toBe("**Решаем:** текст.");
	});

	it("accepts the English `## Screen` heading", () => {
		const markdown = [
			"## Screen",
			"**Decide:** reply in the thread.",
			"- **A:** stage the line",
			"## Evidence",
			"raw",
		].join("\n");
		const screen = extractCardScreenSection(markdown);
		expect(screen).toContain("**Decide:** reply in the thread.");
		expect(screen).toContain("- **A:** stage the line");
		expect(screen).not.toContain("## Screen");
		expect(screen).not.toContain("## Evidence");
		expect(screen).not.toContain("raw");
	});

	it("cuts at the next level-2 heading when there is no closing marker", () => {
		const markdown = ["## Экран", "**Решаем:** текст.", "## Источники", "- https://example.com"].join("\n");
		const screen = extractCardScreenSection(markdown);
		expect(screen).toBe("**Решаем:** текст.");
	});
});

describe("coordinator card store", () => {
	let tmpRoot: string;
	let agentDir: string;
	let stateDir: string;
	let cardsDir: string;

	beforeEach(async () => {
		clearCoordinatorCardCache();
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "coord-card-store-"));
		agentDir = path.join(tmpRoot, "agent");
		stateDir = path.join(agentDir, "state", "dot-coordinator");
		cardsDir = path.join(stateDir, "cards");
		await fs.mkdir(cardsDir, { recursive: true });
	});

	afterEach(async () => {
		clearCoordinatorCardCache();
		await fs.rm(tmpRoot, { recursive: true, force: true });
	});

	async function writeCard(id: string, screen: string, ask: string | null = askJson()): Promise<void> {
		await fs.writeFile(path.join(cardsDir, `${id}.md`), screen, "utf8");
		if (ask !== null) await fs.writeFile(path.join(cardsDir, `${id}.ask.json`), ask, "utf8");
	}

	async function writeState(items: Record<string, unknown>[]): Promise<void> {
		await fs.writeFile(
			path.join(stateDir, "state.json"),
			JSON.stringify({ revision: 7, updated_at: new Date().toISOString(), open_items: items }),
			"utf8",
		);
	}

	function queueItem(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
		return { id, title: `Пункт ${id}`, status: "open", ...extra };
	}

	it("accepts a Card v13 screen with a single-selector ask.json", async () => {
		const itemId = "okr-v13";
		await writeCard(itemId, CARD_V13_SCREEN);
		const card = loadCoordinatorCardRecord(itemId, stateDir);
		expect(card.askErrors).toEqual([]);
		expect(card.presentable).toBe(true);
		expect(card.notPresentableReason).toBeUndefined();
		expect(card.askQuestions).toHaveLength(1);
		expect(card.askQuestions[0]?.id).toBe(`coord-${itemId}`);
		expect(card.screenMarkdown).toContain("**Решаем:** ответить в найденном треде OKR.");
	});

	it("does not reject a screen whose options table offers sending", async () => {
		const itemId = "send-row";
		await writeCard(itemId, CARD_WITH_SEND_ROW);
		const card = loadCoordinatorCardRecord(itemId, stateDir);
		expect(card.askErrors).toEqual([]);
		expect(card.presentable).toBe(true);
		expect(card.askQuestions[0]?.id).toBe(`coord-${itemId}`);
	});

	it("keeps rejecting a card without an ask.json", async () => {
		const itemId = "no-ask";
		await writeCard(itemId, "**Решаем:** текст без таблицы вариантов.", null);
		const card = loadCoordinatorCardRecord(itemId, stateDir);
		expect(card.presentable).toBe(false);
		expect(card.askQuestions).toHaveLength(0);
	});

	it("counts a card as fresh when a verifiedAtOverride is newer than last_verified_at", async () => {
		const nowMs = Date.now();
		const itemId = "override-fresh";
		const fiveDaysAgoIso = new Date(nowMs - 5 * DAY_MS).toISOString();
		await writeCard(itemId, CARD_V13_SCREEN);
		await writeState([queueItem(itemId, { last_verified_at: fiveDaysAgoIso })]);

		const withoutOverride = loadCoordinatorQueueAndCards({ agentDir, stateDir, nowMs });
		expect(withoutOverride.presentableItems.map(it => it.id)).toEqual([itemId]);
		expect(withoutOverride.freshPresentableItems).toHaveLength(0);
		expect(withoutOverride.presentableItems[0]?.card.isStale).toBe(true);

		clearCoordinatorCardCache();
		const overrideIso = new Date(nowMs - 1_000).toISOString();
		const withOverride = loadCoordinatorQueueAndCards({
			agentDir,
			stateDir,
			nowMs,
			verifiedAtOverrides: new Map([[itemId, overrideIso]]),
		});
		expect(withOverride.freshPresentableItems.map(it => it.id)).toEqual([itemId]);
		expect(withOverride.rankedItems[0]?.card.verifiedAtMs).toBe(Date.parse(overrideIso));
	});

	it("keeps the later timestamp when the override is older than last_verified_at", async () => {
		const nowMs = Date.now();
		const itemId = "override-older";
		const freshIso = new Date(nowMs - 1_000).toISOString();
		const fiveDaysAgoIso = new Date(nowMs - 5 * DAY_MS).toISOString();
		await writeCard(itemId, CARD_V13_SCREEN);
		await writeState([queueItem(itemId, { last_verified_at: freshIso })]);

		const loaded = loadCoordinatorQueueAndCards({
			agentDir,
			stateDir,
			nowMs,
			verifiedAtOverrides: new Map([[itemId, fiveDaysAgoIso]]),
		});
		expect(loaded.freshPresentableItems.map(it => it.id)).toEqual([itemId]);
		expect(loaded.rankedItems[0]?.card.verifiedAtMs).toBe(Date.parse(freshIso));
	});

	it("ignores an unparsable override", async () => {
		const nowMs = Date.now();
		const itemId = "override-garbage";
		const fiveDaysAgoIso = new Date(nowMs - 5 * DAY_MS).toISOString();
		await writeCard(itemId, CARD_V13_SCREEN);
		await writeState([queueItem(itemId, { last_verified_at: fiveDaysAgoIso })]);

		const loaded = loadCoordinatorQueueAndCards({
			agentDir,
			stateDir,
			nowMs,
			verifiedAtOverrides: new Map([[itemId, "not-a-timestamp"]]),
		});
		expect(loaded.presentableItems.map(it => it.id)).toEqual([itemId]);
		expect(loaded.freshPresentableItems).toHaveLength(0);
		expect(loaded.rankedItems[0]?.card.verifiedAtMs).toBe(Date.parse(fiveDaysAgoIso));
	});

	it("dates stale data from another day instead of showing a bare clock time", () => {
		// Local-time constructors keep the expectation independent of the machine's time zone.
		const nowMs = new Date(2026, 10, 21, 15, 17).getTime();

		const sameDay = formatStaleCardFreshnessLine(new Date(2026, 10, 21, 13, 22).getTime(), nowMs);
		expect(sameDay).toContain("данные от 13:22, 115 мин назад");

		// Eight days old: "15:36, 11501 мин" read as this afternoon.
		const olderDay = formatStaleCardFreshnessLine(new Date(2026, 10, 13, 15, 36).getTime(), nowMs);
		expect(olderDay).toContain("данные от 13.11.2026 15:36, 7 дн назад");
	});
});
