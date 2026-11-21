// Coordinator Ready-Card & Queue Store (`packages/coding-agent/src/coordinator-mode/card-store.ts`)
// Loads `state.json` and `<stateDir>/cards/<id>.{md,ask.json}` with mtime-keyed caching,
// applies `coord_ctl.py` / `references/queue-contract.md` active & owner semantics,
// validates the `## Экран` / `## Screen` decision screen + `.ask.json` (without `preview`),
// and detects >60 min staleness.

import * as fsSync from "node:fs";
import * as path from "node:path";
import type { ExtensionAskDialogOption, ExtensionAskDialogQuestion } from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import {
	type CoordinatorDomain,
	type CoordinatorQueueItemInput,
	normalizeCoordinatorDomain,
	type RankedCoordinatorItem,
	rankCoordinatorQueueGcMu,
} from "./coordinator-engine";
import { type CoordinatorProfile, loadCoordinatorProfile } from "./profile";

export const CARD_FRESHNESS_LIMIT_MS = 60 * 60_000;

const CLOSED_STATUSES: Readonly<Record<string, true>> = {
	done: true,
	closed: true,
	sent_verified: true,
	archived: true,
	cancelled: true,
	completed: true,
};

export interface CoordinatorCardFrontmatter {
	item?: string;
	area?: string;
	goals?: string[];
	focus_group?: string;
	status?: string;
	prepared_at?: string;
	sources_read_at?: string;
	draft?: string;
	target?: string;
	supersedes?: string;
	[key: string]: unknown;
}

export interface CoordinatorCardRecord {
	itemId: string;
	cardPath: string;
	askPath: string;
	exists: boolean;
	askExists: boolean;
	askSynthesized: boolean;
	legacyFormat: boolean;
	notPresentableReason?: string;
	cardMtimeMs: number;
	askMtimeMs: number;
	frontmatter: CoordinatorCardFrontmatter;
	screenMarkdown: string;
	renderedScreen: string;
	askQuestions: ExtensionAskDialogQuestion[];
	askErrors: string[];
	presentable: boolean;
	isStale: boolean;
	fresh: boolean;
	verifiedAtMs: number | undefined;
	ageMinutes: number | undefined;
	freshnessLine: string | undefined;
}

export interface RankedCoordinatorItemWithCard extends RankedCoordinatorItem {
	card: CoordinatorCardRecord;
}

export interface CoordinatorQueueStateLoadResult {
	ok: boolean;
	status: "ok" | "error_state_missing" | "error_state_unreadable";
	errorMessage?: string;
	revision: number;
	updatedAt: string;
	stateDir: string;
	statePath: string;
	domainFilter: CoordinatorDomain;
	totalOpenCount: number;
	awaitingYuriCount: number;
	rankedItems: RankedCoordinatorItemWithCard[];
	presentableItems: RankedCoordinatorItemWithCard[];
	freshPresentableItems: RankedCoordinatorItemWithCard[];
	stalePresentableItems: RankedCoordinatorItemWithCard[];
	elapsedMs: number;
}

interface CachedCardEntry {
	cardPath: string;
	askPath: string;
	cardMtimeMs: number;
	askMtimeMs: number;
	markdown: string;
	frontmatter: CoordinatorCardFrontmatter;
	screenMarkdown: string;
	rawAskJson: unknown;
	askParseError?: string;
}

interface CachedStateFileEntry {
	statePath: string;
	mtimeMs: number;
	parsed: Record<string, unknown>;
}

const cardDiskCache = new Map<string, CachedCardEntry>();
let cachedStateFile: CachedStateFileEntry | null = null;

export function clearCoordinatorCardCache(): void {
	cardDiskCache.clear();
	cachedStateFile = null;
}

export function parseIsoTimestampMs(raw: unknown): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.toLowerCase() === "now") return undefined;
	const ms = Date.parse(trimmed);
	return Number.isFinite(ms) ? ms : undefined;
}

export function parseCardFrontmatter(markdown: string): CoordinatorCardFrontmatter {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
	if (!match?.[1]) return {};
	const fm: CoordinatorCardFrontmatter = {};
	for (const line of match[1].split(/\r?\n/)) {
		const colonIdx = line.indexOf(":");
		if (colonIdx <= 0) continue;
		const key = line.slice(0, colonIdx).trim();
		const rawVal = line.slice(colonIdx + 1).trim();
		if (!key) continue;
		if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
			const inner = rawVal.slice(1, -1).trim();
			fm[key] = inner
				? inner
						.split(",")
						.map(s => s.trim().replace(/^['"]|['"]$/g, ""))
						.filter(Boolean)
				: [];
		} else {
			fm[key] = rawVal.replace(/^['"]|['"]$/g, "");
		}
	}
	return fm;
}

/**
 * Extracts the visible decision screen from a Coordinator card markdown file.
 * Mirrors `extractScreenSection` in `hooks/pre/ask-guard.ts`: `## Экран` / `## Screen` opens the
 * screen, an explicit `<!-- /Экран -->` marker or the next level-2 heading closes it. Cards written
 * without the heading show their whole body (frontmatter stripped), cut at the marker.
 */
export function extractCardScreenSection(markdown: string): string {
	// JS `\b` never finds a boundary after Cyrillic «н», so the heading is matched explicitly.
	const heading = /^##[ \t]+(?:Экран|Screen)(?=[ \t\r\n]|$)[^\n]*(?:\n|$)/m.exec(markdown);
	const rest = heading
		? markdown.slice(heading.index + heading[0].length)
		: markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
	// v10.1 cards keep `## …` section headings inside the screen and close it with an explicit marker.
	const marker = rest.search(/<!-- \/(?:Экран|Screen) -->/);
	if (marker >= 0) return rest.slice(0, marker).trim();
	if (!heading) return rest.trim();
	const nextH2 = /^##[ \t]+(?!#)/m.exec(rest);
	return (nextH2 ? rest.slice(0, nextH2.index) : rest).trim();
}

// Screen content is judged by the hook itself (one policy source); these only keep ask.json labels
// from offering a send where the card stages a draft.
const SEND_ACTION_RE =
	/(?:^|[^\p{L}])(?:отправ\p{L}*|опубликов\p{L}*|опублику\p{L}*|запост\p{L}*|send|post|publish|submit)(?![\p{L}])/iu;
const SEND_DEFERRED_RE =
	/(?:без\s+отправ|не\s+отправ|отправ\p{L}*\s*(?:[—–-]\s*)?(?:только\s+)?(?:после|по\s+твоему|когда\s+подтверд)|without\s+send|(?:don'?t|do\s+not|not)\s+send|send\s+(?:only\s+)?after)/iu;

export function validateCoordinatorAskJson(
	raw: unknown,
	itemId: string,
): {
	valid: boolean;
	questions: ExtensionAskDialogQuestion[];
	errors: string[];
} {
	const errors: string[] = [];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { valid: false, questions: [], errors: ["ask.json is not a JSON object"] };
	}
	const rawObject = raw as Record<string, unknown>;
	// Cards store one selector object (`<id>.ask.json`); the hook CLI reads a payload without
	// `questions` as a single question, so the native reader accepts the same shape.
	const questionsRaw = "questions" in rawObject ? rawObject.questions : [rawObject];
	if (!Array.isArray(questionsRaw) || questionsRaw.length === 0) {
		return { valid: false, questions: [], errors: ["ask.json has no questions array"] };
	}

	const questions: ExtensionAskDialogQuestion[] = [];
	for (const [idx, entry] of questionsRaw.entries()) {
		if (!entry || typeof entry !== "object") {
			errors.push(`questions[${idx}] is not an object`);
			continue;
		}
		const q = entry as Record<string, unknown>;
		const id = typeof q.id === "string" && q.id.trim() ? q.id.trim() : `coord-${itemId}`;
		const question = typeof q.question === "string" ? q.question.trim() : "";
		const header = typeof q.header === "string" && q.header.trim() ? q.header.trim() : undefined;
		const recommended = typeof q.recommended === "number" && Number.isInteger(q.recommended) ? q.recommended : 0;
		const multi = typeof q.multi === "boolean" ? q.multi : undefined;

		if (!question) {
			errors.push(`questions[${idx}].question is empty`);
		}
		const lines = question.split("\n").filter(line => line.trim());
		if (lines.length < 2 || lines.length > 4 || !/▶\s*\**\s*ТЫ/.test(question)) {
			errors.push(`questions[${idx}] needs 2–4 lines and a ▶ ТЫ path`);
		}
		if (/^\s*\**Решение:\**/m.test(question)) {
			errors.push("prebuilt decision card must not be a send confirmation");
		}
		const columns = process.stdout.columns || 120;
		if (lines.some(line => Bun.stringWidth(line) > columns - 10)) {
			errors.push(`questions[${idx}] exceeds terminal width`);
		}

		const optsRaw = q.options;
		if (!Array.isArray(optsRaw) || optsRaw.length < 2) {
			errors.push(`questions[${idx}].options must contain at least 2 options`);
			continue;
		}

		const options: ExtensionAskDialogOption[] = [];
		for (const [optIdx, optEntry] of optsRaw.entries()) {
			if (!optEntry || typeof optEntry !== "object") {
				errors.push(`questions[${idx}].options[${optIdx}] is not an object`);
				continue;
			}
			const opt = optEntry as Record<string, unknown>;
			const label = typeof opt.label === "string" ? opt.label.trim() : "";
			const description = typeof opt.description === "string" ? opt.description.trim() : undefined;
			const preview = typeof opt.preview === "string" ? opt.preview.trim() : undefined;

			if (!label) {
				errors.push(`questions[${idx}].options[${optIdx}].label is empty`);
			}
			if (label.length > 60 || (SEND_ACTION_RE.test(label) && !SEND_DEFERRED_RE.test(label))) {
				errors.push(`questions[${idx}].options[${optIdx}] must be compact and draft-first`);
			}
			const descriptionRows = (description ?? "").split("\n").reduce((rows, line) => {
				const width = Bun.stringWidth(line);
				return rows + (width <= columns - 7 ? 1 : Math.ceil(width / Math.max(1, columns - 15)));
			}, 0);
			if ((description?.length ?? 0) < 20 || descriptionRows > 2) {
				errors.push(`questions[${idx}].options[${optIdx}] needs a visible forecast and risk`);
			}
			if (preview && preview.length > 0) {
				errors.push(
					`questions[${idx}].options[${optIdx}].preview must not be populated on decision cards (skill://coordinator §3)`,
				);
			}
			options.push({
				label,
				...(description ? { description } : {}),
			});
		}
		if (recommended < 0 || recommended >= options.length) {
			errors.push(`questions[${idx}].recommended is out of range`);
		}

		questions.push({
			id,
			question,
			...(header ? { header } : {}),
			options,
			...(multi !== undefined ? { multi } : {}),
			recommended,
		});
	}

	return {
		valid: errors.length === 0 && questions.length > 0,
		questions,
		errors,
	};
}

function stripMarkdownFormatting(text: string): string {
	return text
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/[*`_~]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function clampText(text: string, maxChars: number): string {
	const clean = stripMarkdownFormatting(text);
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Deterministically synthesizes an `ask` decision dialog from the options table
 * (`| A | ... |`) of a card's extracted screen when `<id>.ask.json` is absent on
 * disk. Zero LLM calls.
 */
export function synthesizeCoordinatorAskFromV9Screen(
	itemId: string,
	screenMarkdown: string,
	options?: {
		title?: string;
		recipient?: string;
	},
): { questions: ExtensionAskDialogQuestion[] } | null {
	const trimmedScreen = screenMarkdown.trim();
	if (!trimmedScreen) return null;

	const parsedOptions: ExtensionAskDialogOption[] = [];
	let recommended = 0;
	const recMatch = /\*\*Рекомендую\s+([ABC])\b/i.exec(trimmedScreen);
	const recommendedLetter = recMatch?.[1]?.toUpperCase();

	for (const rawLine of trimmedScreen.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("|") || !line.endsWith("|")) continue;
		const cells = line
			.slice(1, -1)
			.split("|")
			.map(c => c.trim());
		if (cells.length < 3) continue;

		const firstCellRaw = cells[0] ?? "";
		const firstCellClean = stripMarkdownFormatting(firstCellRaw).replace(/⏎/g, "").trim();
		const letterMatch = /^([ABC])(?:\b|$)/i.exec(firstCellClean);
		if (!letterMatch?.[1]) continue;

		const letter = letterMatch[1].toUpperCase();
		const optionIndex = parsedOptions.length;
		if (firstCellRaw.includes("⏎") || (recommendedLetter && letter === recommendedLetter)) {
			recommended = optionIndex;
		}

		const variantText = clampText(cells[1] ?? letter, 52);
		let forecastText = "";
		let riskText = "";
		if (cells.length >= 5) {
			forecastText = clampText(cells[3] ?? "", 46);
			riskText = clampText(cells[4] ?? "", 36);
		} else if (cells.length === 4) {
			forecastText = clampText(cells[2] ?? "", 46);
			riskText = clampText(cells[3] ?? "", 36);
		} else {
			forecastText = clampText(cells[2] ?? "", 56);
			riskText = "нет";
		}

		const label = clampText(`${letter}: ${variantText}`, 58);
		let description = `Прогноз: ${forecastText || "по разбору"} · Риск: ${riskText || "нет"}`;
		if (description.length < 20) {
			description = `${description} (проверено по источнику)`;
		}
		description = clampText(description, 95);
		parsedOptions.push({ label, description });
	}

	if (parsedOptions.length < 2) return null;

	const h3Match = /^###\s+(.+)$/m.exec(trimmedScreen);
	const headerRaw = options?.recipient || h3Match?.[1] || options?.title || itemId;
	const header = clampText(headerRaw, 36);

	const waitMatch = /\*\*Ждёт:\*\*\s*(.+)$/m.exec(trimmedScreen);
	const line1 = clampText(waitMatch?.[1] || h3Match?.[1] || options?.title || itemId, 92);

	const recLineMatch = /\*\*Рекомендую[^*]*\*\*\s*(.+)$/m.exec(trimmedScreen);
	const sitLineMatch = /\*\*(?:Ситуация|Что просят)[^*]*\*\*\s*(.+)$/m.exec(trimmedScreen);
	const line2 = clampText(
		recLineMatch?.[1] || sitLineMatch?.[1] || "Полный разбор решения и источники приведены в чате выше",
		92,
	);

	const mermaidMatch = /```mermaid([\s\S]*?)```/.exec(trimmedScreen);
	const mermaidNodes: string[] = [];
	if (mermaidMatch?.[1]) {
		const nodeRe = /\["([^"]+)"\]/g;
		let m: RegExpExecArray | null = nodeRe.exec(mermaidMatch[1]);
		while (m !== null) {
			if (m[1]) mermaidNodes.push(clampText(m[1], 18));
			m = nodeRe.exec(mermaidMatch[1]);
		}
	}
	let line3 =
		mermaidNodes.length >= 2 &&
		mermaidNodes.some(n => n.includes("▶") && n.includes("ТЫ")) &&
		mermaidNodes.some(n => n.includes("🏁"))
			? mermaidNodes.join(" → ")
			: "✅ факты → ▶ ТЫ: решение → ○ исполнение → 🏁 готово";
	if (line3.length > 95) {
		line3 = "✅ факты → ▶ ТЫ: решение → ○ исполнение → 🏁 готово";
	}

	return {
		questions: [
			{
				id: `coord-${itemId}`,
				header,
				question: `${line1}\n${line2}\n${line3}`,
				options: parsedOptions,
				recommended,
			},
		],
	};
}
/**
 * Formats the explicit freshness line required for stale cards (>60 min). A bare clock time reads
 * as "today", so data from another day carries its date, and an age of a day or more is in days.
 */
export function formatStaleCardFreshnessLine(refMs: number, nowMs: number): string {
	const dt = new Date(refMs);
	const pad = (value: number) => String(value).padStart(2, "0");
	const clock = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
	const sameDay = dt.toDateString() === new Date(nowMs).toDateString();
	const when = sameDay ? clock : `${pad(dt.getDate())}.${pad(dt.getMonth() + 1)}.${dt.getFullYear()} ${clock}`;
	const ageMinutes = Math.max(61, Math.round(Math.max(0, nowMs - refMs) / 60_000));
	const age = ageMinutes < 24 * 60 ? `${ageMinutes} мин` : `${Math.floor(ageMinutes / (24 * 60))} дн`;
	return `⚠️ Предварительно: данные от ${when}, ${age} назад — обновляю в фоне. До дельта-чтения внешние действия запрещены.`;
}

/**
 * `coord_ctl.py` `is_item_active` semantics:
 * Active unless status is in `CLOSED_STATUSES` (`done`, `closed`, `sent_verified`, `archived`, `cancelled`, `completed`).
 */
export function isCoordinatorItemActive(item: Record<string, unknown>): boolean {
	const status = String(item.status ?? item.state ?? "open")
		.trim()
		.toLowerCase();
	return !CLOSED_STATUSES[status];
}

/**
 * `coord_ctl.py` `normalize_owner_match` semantics: checks `decision_owner` first, then `owner`; an omitted
 * owner is the user's. Which owner values name the user comes from the coordinator profile
 * (`ownerAliases` prefix match, `ownerSubstrings` anywhere).
 */
export function isCoordinatorItemOwnedByYuri(
	item: Record<string, unknown>,
	profile: CoordinatorProfile = loadCoordinatorProfile(),
): boolean {
	const rawOwner = item.decision_owner ?? item.owner;
	if (rawOwner === undefined || rawOwner === null) return true;
	const ownerStr = String(rawOwner).trim().toLowerCase();
	if (!ownerStr) return true;
	const { ownerAliases, ownerSubstrings } = profile;
	return ownerAliases.some(a => ownerStr.startsWith(a)) || ownerSubstrings.some(s => ownerStr.includes(s));
}

/**
 * Determines whether a queue item is awaiting Yuri's decision:
 * - Active in `state.json` (not `done`/`sent_verified`/`closed`)
 * - Not in `closedIds` (`done.jsonl` / `closures.jsonl`)
 * - Not superseded by a newer card (`supersedes` frontmatter)
 * - Owned by Yuri (`decision_owner` or `owner`)
 * - Card frontmatter status is not `nothing-to-do` / `done` / `closed`
 */
export function isCoordinatorItemAwaitingYuri(
	item: Record<string, unknown>,
	closedIds?: ReadonlySet<string>,
	supersededIds?: ReadonlySet<string>,
	cardRecord?: CoordinatorCardRecord,
	profile?: CoordinatorProfile,
): boolean {
	const id = typeof item.id === "string" ? item.id.trim() : "";
	if (!id) return false;
	if (!isCoordinatorItemActive(item)) return false;
	if (closedIds?.has(id)) return false;
	if (supersededIds?.has(id)) return false;
	if (!isCoordinatorItemOwnedByYuri(item, profile)) return false;
	const fmStatus = String(cardRecord?.frontmatter?.status ?? "")
		.trim()
		.toLowerCase();
	if (fmStatus === "nothing-to-do" || fmStatus === "done" || fmStatus === "closed") {
		return false;
	}
	return true;
}

export function resolveCoordinatorItemDomain(
	item: Record<string, unknown>,
	cardFrontmatter?: CoordinatorCardFrontmatter,
): Exclude<CoordinatorDomain, "all"> {
	const areaRaw = String(item.goal_area ?? cardFrontmatter?.area ?? "").trim();
	if (areaRaw) {
		const fromArea = normalizeCoordinatorDomain(areaRaw);
		if (fromArea !== "all") return fromArea;
	}
	const goalIds = Array.isArray(item.goal_ids)
		? item.goal_ids
		: Array.isArray(cardFrontmatter?.goals)
			? cardFrontmatter.goals
			: [];
	for (const gid of goalIds) {
		const s = String(gid).trim().toUpperCase();
		if (s.startsWith("W")) return "work";
		if (s.startsWith("C") || s.startsWith("K")) return "career";
		if (s.startsWith("F")) return "finance";
		if (s.startsWith("P")) return "personal";
		if (s.startsWith("S")) return "family";
	}
	const goalIdRaw = String(item.goal_id ?? item.goalId ?? "").trim();
	if (goalIdRaw) {
		const fromGoalId = normalizeCoordinatorDomain(goalIdRaw);
		if (fromGoalId !== "all") return fromGoalId;
	}
	const domainRaw = String(item.domain ?? "")
		.trim()
		.toLowerCase();
	if (domainRaw === "work") return "work";
	if (domainRaw && domainRaw !== "home") {
		const fromDomain = normalizeCoordinatorDomain(domainRaw);
		if (fromDomain !== "all") return fromDomain;
	}
	const bucketRaw = String(item.bucket ?? "")
		.trim()
		.toLowerCase();
	if (bucketRaw.startsWith("home") || domainRaw === "home") {
		return "personal";
	}
	return "work";
}

function statFileMtimeMs(filePath: string): number {
	try {
		const st = fsSync.statSync(filePath);
		return st.isFile() ? st.mtimeMs : -1;
	} catch {
		return -1;
	}
}

function resolveCardPaths(
	itemId: string,
	stateDir: string,
	explicitCardPath?: string,
): { cardPath: string; askPath: string } {
	const cardsDir = path.join(stateDir, "cards");
	const defaultCardPath = path.join(cardsDir, `${itemId}.md`);
	const defaultAskPath = path.join(cardsDir, `${itemId}.ask.json`);

	if (!explicitCardPath || !explicitCardPath.trim()) {
		return { cardPath: defaultCardPath, askPath: defaultAskPath };
	}

	const candidate = path.resolve(explicitCardPath.trim());
	// If stateDir is a temp copy in tests, prefer the file inside `stateDir/cards/<id>.md` if it exists,
	// so tests against a temp copy read the temp copy's cards rather than hardcoded absolute paths in state.json.
	if (!candidate.startsWith(path.resolve(stateDir)) && statFileMtimeMs(defaultCardPath) > 0) {
		return { cardPath: defaultCardPath, askPath: defaultAskPath };
	}
	if (statFileMtimeMs(candidate) > 0) {
		const dir = path.dirname(candidate);
		const stem = path.basename(candidate, path.extname(candidate));
		const siblingAsk = path.join(dir, `${stem}.ask.json`);
		return {
			cardPath: candidate,
			askPath: statFileMtimeMs(siblingAsk) > 0 ? siblingAsk : defaultAskPath,
		};
	}
	return { cardPath: defaultCardPath, askPath: defaultAskPath };
}

export function loadCoordinatorCardRecord(
	itemId: string,
	stateDir: string,
	options?: {
		cardPath?: string;
		lastVerifiedAt?: string;
		nowMs?: number;
	},
): CoordinatorCardRecord {
	const nowMs = options?.nowMs ?? Date.now();
	const { cardPath, askPath } = resolveCardPaths(itemId, stateDir, options?.cardPath);
	const cardMtimeMs = statFileMtimeMs(cardPath);
	const askMtimeMs = statFileMtimeMs(askPath);
	const cacheKey = `${cardPath}::${askPath}`;
	const cached = cardDiskCache.get(cacheKey);

	let entry: CachedCardEntry;
	if (cached && cached.cardMtimeMs === cardMtimeMs && cached.askMtimeMs === askMtimeMs && cardMtimeMs > 0) {
		entry = cached;
	} else {
		let markdown = "";
		let frontmatter: CoordinatorCardFrontmatter = {};
		let screenMarkdown = "";
		if (cardMtimeMs > 0) {
			try {
				markdown = fsSync.readFileSync(cardPath, "utf8");
				frontmatter = parseCardFrontmatter(markdown);
				screenMarkdown = extractCardScreenSection(markdown);
			} catch {
				markdown = "";
			}
		}

		let rawAskJson: unknown = undefined;
		let askParseError: string | undefined;
		if (askMtimeMs > 0) {
			try {
				rawAskJson = JSON.parse(fsSync.readFileSync(askPath, "utf8"));
			} catch (err) {
				askParseError = err instanceof Error ? err.message : String(err);
			}
		}

		entry = {
			cardPath,
			askPath,
			cardMtimeMs,
			askMtimeMs,
			markdown,
			frontmatter,
			screenMarkdown,
			rawAskJson,
			askParseError,
		};
		if (cardMtimeMs > 0 || askMtimeMs > 0) {
			cardDiskCache.set(cacheKey, entry);
		}
	}

	let askValidation =
		askMtimeMs > 0
			? entry.askParseError
				? { valid: false, questions: [], errors: [entry.askParseError] }
				: validateCoordinatorAskJson(entry.rawAskJson, itemId)
			: { valid: false, questions: [], errors: ["ask.json missing"] };

	let askSynthesized = false;
	if (askMtimeMs <= 0 && cardMtimeMs > 0 && entry.screenMarkdown.length > 0) {
		const synthesized = synthesizeCoordinatorAskFromV9Screen(itemId, entry.screenMarkdown);
		if (synthesized) {
			const synthValidation = validateCoordinatorAskJson(synthesized, itemId);
			if (synthValidation.valid) {
				askValidation = synthValidation;
				askSynthesized = true;
			}
		}
	}

	const fmStatus = String(entry.frontmatter.status ?? "ready")
		.trim()
		.toLowerCase();
	const statusReady = fmStatus !== "blocked" && fmStatus !== "nothing-to-do" && fmStatus !== "done";
	const legacyFormat = cardMtimeMs > 0 && entry.screenMarkdown.length === 0;
	// Screen policy lives in the hook (`hooks/pre/ask-guard.ts`); here only structure is checked.
	const presentable = cardMtimeMs > 0 && entry.screenMarkdown.length > 0 && askValidation.valid && statusReady;
	const notPresentableReason = presentable
		? undefined
		: legacyFormat
			? "в карточке нет экрана"
			: cardMtimeMs <= 0
				? "нет карточки"
				: !statusReady
					? `статус карточки: ${fmStatus}`
					: askValidation.errors.join("; ") || "нет таблицы вариантов A/B/C";

	const itemVerifiedMs = parseIsoTimestampMs(options?.lastVerifiedAt);
	const fmSourcesReadMs = parseIsoTimestampMs(entry.frontmatter.sources_read_at);
	const fmPreparedMs = parseIsoTimestampMs(entry.frontmatter.prepared_at);

	// Effective verification timestamp: if the card has a newer sources_read_at / prepared_at
	// (e.g. from a background prep job that never writes state.json), take the fresher timestamp;
	// otherwise use item.last_verified_at.
	let verifiedAtMs: number | undefined;
	if (itemVerifiedMs !== undefined && fmSourcesReadMs !== undefined) {
		verifiedAtMs = Math.max(itemVerifiedMs, fmSourcesReadMs);
	} else {
		verifiedAtMs = itemVerifiedMs ?? fmSourcesReadMs ?? fmPreparedMs;
	}

	const verifiedAgeExceeded =
		verifiedAtMs === undefined ? true : nowMs - verifiedAtMs > CARD_FRESHNESS_LIMIT_MS || nowMs - verifiedAtMs < 0;
	const mtimeAgeExceeded = cardMtimeMs <= 0 ? true : nowMs - cardMtimeMs > CARD_FRESHNESS_LIMIT_MS;
	const isStale = verifiedAgeExceeded || mtimeAgeExceeded;
	const fresh = presentable && !isStale && !askSynthesized;

	const refMs =
		verifiedAtMs !== undefined && cardMtimeMs > 0
			? Math.min(verifiedAtMs, cardMtimeMs)
			: (verifiedAtMs ?? (cardMtimeMs > 0 ? cardMtimeMs : undefined));
	const ageMinutes = refMs !== undefined ? Math.max(0, Math.round((nowMs - refMs) / 60_000)) : undefined;
	const freshnessLine =
		presentable && isStale ? formatStaleCardFreshnessLine(refMs ?? nowMs - 61 * 60_000, nowMs) : undefined;
	const renderedScreen =
		presentable && freshnessLine ? `${freshnessLine}\n\n${entry.screenMarkdown}` : entry.screenMarkdown;

	return {
		itemId,
		cardPath,
		askPath,
		exists: cardMtimeMs > 0,
		askExists: askMtimeMs > 0,
		askSynthesized,
		legacyFormat,
		...(notPresentableReason ? { notPresentableReason } : {}),
		cardMtimeMs,
		askMtimeMs,
		frontmatter: entry.frontmatter,
		screenMarkdown: entry.screenMarkdown,
		renderedScreen,
		askQuestions: askValidation.questions,
		askErrors: askValidation.errors,
		presentable,
		isStale,
		fresh,
		verifiedAtMs,
		ageMinutes,
		freshnessLine,
	};
}

export function resolveCoordinatorStateDir(options?: { agentDir?: string; stateDir?: string }): string {
	if (options?.stateDir?.trim()) {
		return path.resolve(options.stateDir.trim());
	}
	const envDir = process.env.COORD_STATE_DIR?.trim();
	if (envDir) {
		return path.resolve(envDir);
	}
	const baseAgentDir = options?.agentDir?.trim() ? path.resolve(options.agentDir.trim()) : getAgentDir();
	return path.join(baseAgentDir, "state", "dot-coordinator");
}

function loadClosedItemIds(stateDir: string, agentDir?: string): Set<string> {
	const closed = new Set<string>();
	const donePath = path.join(stateDir, "done.jsonl");
	const baseAgentDir = agentDir?.trim() ? path.resolve(agentDir.trim()) : path.resolve(stateDir, "..", "..");
	const closuresPath = path.join(baseAgentDir, "state", "metrics", "closures.jsonl");

	for (const filePath of [donePath, closuresPath]) {
		try {
			if (statFileMtimeMs(filePath) <= 0) continue;
			const lines = fsSync.readFileSync(filePath, "utf8").split(/\r?\n/);
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const row = JSON.parse(line) as { item_id?: string; item?: string; status?: string };
					const id = (row.item_id ?? row.item ?? "").trim();
					if (id) closed.add(id);
				} catch {
					// Ignore malformed line
				}
			}
		} catch {
			// Ignore unreadable file
		}
	}
	return closed;
}

export function loadCoordinatorQueueAndCards(options?: {
	agentDir?: string;
	stateDir?: string;
	domain?: CoordinatorDomain | string;
	nowMs?: number;
	/** Item id → ISO time of a fresh live read; the later of it and `last_verified_at` wins. */
	verifiedAtOverrides?: ReadonlyMap<string, string>;
}): CoordinatorQueueStateLoadResult {
	const t0 = performance.now();
	const nowMs = options?.nowMs ?? Date.now();
	const domainFilter = normalizeCoordinatorDomain(options?.domain);
	const stateDir = resolveCoordinatorStateDir(options);
	const statePath = path.join(stateDir, "state.json");
	const stateMtimeMs = statFileMtimeMs(statePath);

	if (stateMtimeMs <= 0) {
		return {
			ok: false,
			status: "error_state_missing",
			errorMessage: `Coordinator state.json not found at ${statePath}`,
			revision: 0,
			updatedAt: new Date(nowMs).toISOString(),
			stateDir,
			statePath,
			domainFilter,
			totalOpenCount: 0,
			awaitingYuriCount: 0,
			rankedItems: [],
			presentableItems: [],
			freshPresentableItems: [],
			stalePresentableItems: [],
			elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000,
		};
	}

	let parsedState: Record<string, unknown>;
	if (cachedStateFile && cachedStateFile.statePath === statePath && cachedStateFile.mtimeMs === stateMtimeMs) {
		parsedState = cachedStateFile.parsed;
	} else {
		try {
			const rawJson = fsSync.readFileSync(statePath, "utf8");
			const parsed = JSON.parse(rawJson);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("state.json root must be a JSON object");
			}
			parsedState = parsed as Record<string, unknown>;
			cachedStateFile = { statePath, mtimeMs: stateMtimeMs, parsed: parsedState };
		} catch (err) {
			return {
				ok: false,
				status: "error_state_unreadable",
				errorMessage: `Failed to parse ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
				revision: 0,
				updatedAt: new Date(nowMs).toISOString(),
				stateDir,
				statePath,
				domainFilter,
				totalOpenCount: 0,
				awaitingYuriCount: 0,
				rankedItems: [],
				presentableItems: [],
				freshPresentableItems: [],
				stalePresentableItems: [],
				elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000,
			};
		}
	}

	const rawItems = Array.isArray(parsedState.open_items)
		? (parsedState.open_items as Record<string, unknown>[])
		: Array.isArray(parsedState.items)
			? (parsedState.items as Record<string, unknown>[])
			: [];

	const closedIds = loadClosedItemIds(stateDir, options?.agentDir);
	const profile = loadCoordinatorProfile(options?.agentDir);
	const cardsById = new Map<string, CoordinatorCardRecord>();
	const supersededIds = new Set<string>();
	const verifiedAtOverrides = options?.verifiedAtOverrides;
	// A background prep job cannot write `state.json`, so its read time arrives as an override; the
	// later of the two is the truth. Unparsable values never win.
	const lastVerifiedAtFor = (id: string, rawValue: unknown): string | undefined => {
		const rawIso = typeof rawValue === "string" && rawValue.trim() ? rawValue.trim() : undefined;
		const overrideIso = verifiedAtOverrides?.get(id)?.trim() || undefined;
		const overrideMs = parseIsoTimestampMs(overrideIso);
		if (overrideMs === undefined) return rawIso;
		const rawMs = parseIsoTimestampMs(rawIso);
		return rawMs === undefined || overrideMs >= rawMs ? overrideIso : rawIso;
	};

	for (const rawItem of rawItems) {
		if (!rawItem || typeof rawItem.id !== "string") continue;
		const id = rawItem.id.trim();
		if (!id || !isCoordinatorItemActive(rawItem) || !isCoordinatorItemOwnedByYuri(rawItem, profile)) continue;
		const card = loadCoordinatorCardRecord(id, stateDir, {
			cardPath: typeof rawItem.card_path === "string" ? rawItem.card_path : undefined,
			lastVerifiedAt: lastVerifiedAtFor(id, rawItem.last_verified_at),
			nowMs,
		});
		cardsById.set(id, card);
		if (typeof card.frontmatter.supersedes === "string" && card.frontmatter.supersedes.trim()) {
			const supId = card.frontmatter.supersedes.trim().split(/\s+/)[0];
			if (supId) supersededIds.add(supId);
		}
	}

	const awaitingItems: CoordinatorQueueItemInput[] = [];
	for (const rawItem of rawItems) {
		if (!rawItem || typeof rawItem.id !== "string") continue;
		const id = rawItem.id.trim();
		const card = cardsById.get(id);
		if (!isCoordinatorItemAwaitingYuri(rawItem, closedIds, supersededIds, card, profile)) continue;
		const itemDomain = resolveCoordinatorItemDomain(rawItem, card?.frontmatter);
		if (domainFilter !== "all" && itemDomain !== domainFilter) continue;

		const inputItem: CoordinatorQueueItemInput = {
			...(rawItem as unknown as CoordinatorQueueItemInput),
			id,
			title: typeof rawItem.title === "string" ? rawItem.title : id,
			domain: itemDomain,
			last_verified_at:
				card?.verifiedAtMs !== undefined
					? new Date(card.verifiedAtMs).toISOString()
					: (rawItem.last_verified_at as string | undefined),
		};
		awaitingItems.push(inputItem);
	}

	const rankedBase = rankCoordinatorQueueGcMu(awaitingItems, nowMs);
	const rankedItems: RankedCoordinatorItemWithCard[] = rankedBase.map(item => {
		const card =
			cardsById.get(item.id) ??
			loadCoordinatorCardRecord(item.id, stateDir, {
				lastVerifiedAt: item.last_verified_at,
				nowMs,
			});
		return {
			...item,
			staleE23: card.isStale,
			needsArchiveDeltaRefresh: card.isStale,
			card,
		};
	});

	const presentableItems = rankedItems.filter(it => it.card.presentable);
	const freshPresentableItems = presentableItems.filter(it => it.card.fresh);
	const stalePresentableItems = presentableItems.filter(it => it.card.isStale);

	return {
		ok: true,
		status: "ok",
		revision: typeof parsedState.revision === "number" ? parsedState.revision : 0,
		updatedAt: typeof parsedState.updated_at === "string" ? parsedState.updated_at : new Date(nowMs).toISOString(),
		stateDir,
		statePath,
		domainFilter,
		totalOpenCount: rawItems.length,
		awaitingYuriCount: rankedItems.length,
		rankedItems,
		presentableItems,
		freshPresentableItems,
		stalePresentableItems,
		elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000,
	};
}
