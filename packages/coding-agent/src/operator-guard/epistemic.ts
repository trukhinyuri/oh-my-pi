/**
 * Node 7 anti-hallucination kernel state:
 * 1. `TurnEpistemicLedger`: tracks numbers observed in user input and tool outputs
 *    plus computation/solver tool runs (`eval`, `qalc`, `python`, `duckdb`, `z3`,
 *    `lean-check`, `fx`, `agent-time`), and detects ungrounded quantitative claims
 *    in final assistant prose.
 * 2. `verifyFileQuotes`: deterministically verifies `path:line` / `path:start-end`
 *    quoted excerpts against actual file bytes on disk.
 * 3. `extractEvidenceTables`: detects Markdown evidence/comparison tables for
 *    independent critic verification.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";

const COMPUTATION_BASH_RE =
	/\b(?:python3?|qalc|duckdb|mlr|fx|agent-time|lean-check|nsv|z3|cvc5|bc|awk|jq|bun|node)\b/iu;

const EXPLICIT_UNVERIFIED_RE =
	/(?:\[\s*(?:не\s+проверено|unverified|inference|предположение)\s*\]|(?:^|[^\p{L}\p{N}_])(?:не\s+проверено|unverified)(?=$|[^\p{L}\p{N}_]))/iu;

const FENCED_CODE_RE = /```[\s\S]*?```/gu;
const INLINE_CODE_RE = /`[^`\n]+`/gu;
const URL_RE = /https?:\/\/[^\s)>\]"']+/giu;
const FILE_LOCATOR_RE = /(?:~\/|\.{1,2}\/|\/)?[\w./-]+:\d+(?:-\d+)?(?::\d+)?/gu;
const ISO_DATE_TIME_RE =
	/\b(?:\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?|\d{1,2}\.\d{2}\.\d{4}|\d{1,2}:\d{2}(?::\d{2})?)\b/gu;
const VERSION_OR_HASH_RE = /\b(?:v\d+\.\d+(?:\.\d+)*|[0-9a-f]{7,40})\b/giu;

// Quantitative claims in prose: percentages, currency, statistical p/r/d values, or decimals with >=1 fractional digit.
const QUANTITATIVE_CLAIM_RE =
	/(?:[$€£₽]\s*\d[\d\s,.]*(?:[kKmMbB]|тыс|млн)?|\b\d+(?:[.,]\d+)?\s*(?:%|п\.\s*п\.|(?:pp|USD|EUR|RUB)\b)|\b(?:p|r|d|ICC|kappa|alpha|beta)\s*[=<>≈≤≥]\s*-?\d+(?:[.,]\d+)+|\b\d{2,}(?:[.,]\d+)\b)/gu;

/** Computed values carried from earlier turns of a session; the pool is unbounded within a turn. */
const MAX_CARRIED_COMPUTED_NUMBERS = 20_000;

function parseNumericTokens(text: string): number[] {
	const values: number[] = [];
	const cleaned = text.replace(/(\d)[\s\u00A0](?=\d{3}\b)/gu, "$1");
	for (const match of cleaned.matchAll(/-?\d+(?:[.,]\d+)?/gu)) {
		const raw = match[0];
		// Handle thousands commas vs decimal commas: `12,400` -> 12400, `47,3` -> 47.3
		let normalized = raw;
		if (/^-?\d{1,3}(?:,\d{3})+$/u.test(raw)) {
			normalized = raw.replace(/,/gu, "");
		} else {
			normalized = raw.replace(/,/gu, ".");
		}
		const n = Number(normalized);
		if (Number.isFinite(n)) values.push(n);
	}
	return values;
}

function stripNonProse(text: string): string {
	return text
		.replace(FENCED_CODE_RE, " ")
		.replace(INLINE_CODE_RE, " ")
		.replace(URL_RE, " ")
		.replace(FILE_LOCATOR_RE, " ")
		.replace(ISO_DATE_TIME_RE, " ")
		.replace(VERSION_OR_HASH_RE, " ");
}

function stripToolFormattingNoise(toolName: string, outputText: string): string {
	if (toolName !== "read" && toolName !== "grep" && toolName !== "find") return outputText;
	return outputText
		.split(/\r?\n/u)
		.map(line => {
			const trimmed = line.trim();
			if (!trimmed) return "";
			if (toolName === "find") {
				if (/^listed \d+ · judged \d+ · read \d+ files\b/u.test(trimmed)) return "";
				if (/^partial: \d+ of \d+ judge requests failed\b/u.test(trimmed)) return "";
				if (/^\S+.*\s{2,}\d+\.\d{2}\s{2,}\d+ lines judged(?:, partial)?$/u.test(trimmed)) return "";
				return line.replace(/^\s{2}\S+:\d+(?:-\d+)?\s{2,}\d+\.\d{2}\s{2,}/u, "");
			}
			if (/^\[[^\]]+#[0-9A-Fa-f]{4}\]$/u.test(trimmed)) return "";
			if (/^#{1,3}\s+\S+#[0-9A-Fa-f]{4}$/u.test(trimmed)) return "";
			if (/^\[Showing (?:lines|files|matches)\b/u.test(trimmed)) return "";
			return line.replace(/^\s*\*?\s*\d+\s*[:→|]/u, "");
		})
		.join("\n");
}

function matchesDirectTolerance(candidate: number, pool: readonly number[]): boolean {
	const tol = Math.max(0.06, Math.abs(candidate) * 0.015);
	for (const obs of pool) {
		if (Math.abs(candidate - obs) <= tol) return true;
	}
	return false;
}

function isGroundedClaim(
	rawVal: number,
	scaledVal: number,
	isPercent: boolean,
	observed: readonly number[],
	computed: readonly number[],
): boolean {
	// Small integers 0..10 (list counts, option numbers, wave numbers) are structural prose, not uncomputed statistics.
	if (Number.isInteger(rawVal) && Math.abs(rawVal) <= 10 && scaledVal === rawVal) return true;
	if (matchesDirectTolerance(rawVal, computed) || matchesDirectTolerance(scaledVal, computed)) return true;
	if (matchesDirectTolerance(rawVal, observed) || matchesDirectTolerance(scaledVal, observed)) return true;

	if (isPercent) {
		// Ratio -> percentage equivalence: Python `0.1731` grounds `17.3%` (never integer `1730`!).
		for (const obs of computed) {
			if (Math.abs(rawVal - obs * 100) <= 0.15) return true;
		}
		for (const obs of observed) {
			if (!Number.isInteger(obs) && Math.abs(obs) <= 2 && Math.abs(rawVal - obs * 100) <= 0.15) return true;
		}
	}
	return false;
}

export interface UngroundedNumericClaim {
	readonly token: string;
	readonly value: number;
	readonly excerpt: string;
}

export class TurnEpistemicLedger {
	readonly #observedNumbers: number[] = [];
	readonly #computedNumbers: number[] = [];
	#hasComputationTool = false;

	reset(): void {
		this.#observedNumbers.length = 0;
		this.#computedNumbers.length = 0;
		this.#hasComputationTool = false;
	}

	/**
	 * Starts the next operator turn of the same session. Numbers already observed or computed
	 * stay grounded, so a follow-up or steer that restates a figure verified earlier is not
	 * flagged again; only the oldest carried-over computed values are dropped.
	 */
	resetTurnClaims(): void {
		this.#hasComputationTool = false;
		const excess = this.#computedNumbers.length - MAX_CARRIED_COMPUTED_NUMBERS;
		if (excess > 0) this.#computedNumbers.splice(0, excess);
	}

	get hasComputationTool(): boolean {
		return this.#hasComputationTool;
	}

	seedText(text: string, isComputed = false): void {
		const target = isComputed ? this.#computedNumbers : this.#observedNumbers;
		for (const n of parseNumericTokens(text)) {
			if (!isComputed && target.length >= 20_000) target.shift();
			target.push(n);
		}
	}

	recordToolCall(toolName: string, args: unknown, outputText: string, isError: boolean): void {
		if (!isError) {
			let isComp = false;
			if (toolName === "eval") {
				isComp = true;
			} else if (toolName === "bash") {
				const cmd = isRecord(args) && typeof args.command === "string" ? args.command : "";
				if (COMPUTATION_BASH_RE.test(cmd)) isComp = true;
			}
			if (isComp) this.#hasComputationTool = true;
			this.seedText(stripToolFormattingNoise(toolName, outputText), isComp);
		}
	}

	findUngroundedClaims(assistantText: string): UngroundedNumericClaim[] {
		const ungrounded: UngroundedNumericClaim[] = [];
		const seenTokens = new Set<string>();
		const paragraphs = assistantText.split(/\n{2,}/u);

		for (const paragraph of paragraphs) {
			if (paragraph.trimStart().startsWith("```")) continue;
			const lines = paragraph.split("\n");
			for (const line of lines) {
				if (EXPLICIT_UNVERIFIED_RE.test(line)) continue;
				const proseLine = stripNonProse(line);
				for (const match of proseLine.matchAll(QUANTITATIVE_CLAIM_RE)) {
					const token = match[0].trim();
					if (seenTokens.has(token)) continue;
					const hasK = /[kK]|тыс/u.test(token) && !/kappa/iu.test(token);
					const isPercent = /%|п\.\s*п\.|\bpp\b/iu.test(token);
					const nums = parseNumericTokens(token);
					if (nums.length === 0) continue;
					const rawVal = nums[nums.length - 1]!;
					const val = hasK && Math.abs(rawVal) < 1000 ? rawVal * 1000 : rawVal;
					if (!isGroundedClaim(rawVal, val, isPercent, this.#observedNumbers, this.#computedNumbers)) {
						seenTokens.add(token);
						ungrounded.push({
							token,
							value: val,
							excerpt: line.trim().slice(0, 160),
						});
					}
				}
			}
		}
		return ungrounded;
	}
}

export interface FileQuoteMismatch {
	readonly locator: string;
	readonly quoted: string;
	readonly actualExcerpt: string;
}

function normalizeQuoteWhitespace(value: string): string {
	return value
		.replace(/\s+/gu, " ")
		.replace(/[«»„“”]/gu, '"')
		.trim();
}

function resolveCandidateFilePath(rawFile: string, cwd: string): string {
	if (rawFile.startsWith("~/")) return path.join(os.homedir(), rawFile.slice(2));
	if (path.isAbsolute(rawFile)) return rawFile;
	return path.resolve(cwd, rawFile);
}

const LOCATOR_WITH_LINES_RE = /((?:~\/|\.{1,2}\/|\/)?[\w./-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?/gu;
const QUOTE_PAIR_RE = /«([^»\n]{12,240})»|"([^"\n]{12,240})"/gu;

/**
 * Deterministically check every line in `assistantText` that pairs a local
 * `file.ext:line` (`:start-end`) locator with a verbatim quote (`«…»` or `"…"`).
 */
export async function verifyFileQuotes(assistantText: string, cwd: string): Promise<FileQuoteMismatch[]> {
	const mismatches: FileQuoteMismatch[] = [];
	const lines = assistantText.replace(FENCED_CODE_RE, "").split("\n");

	for (const line of lines) {
		const quotes = [...line.matchAll(QUOTE_PAIR_RE)]
			.map(m => (m[1] ?? m[2] ?? "").trim())
			.filter(q => q.length >= 12);
		if (quotes.length === 0) continue;

		const locators = [...line.matchAll(LOCATOR_WITH_LINES_RE)];
		if (locators.length === 0) continue;

		for (const loc of locators) {
			const rawFile = loc[1]!;
			const startLine = Number.parseInt(loc[2]!, 10);
			const endLine = loc[3] ? Number.parseInt(loc[3], 10) : startLine;
			if (!Number.isFinite(startLine) || startLine < 1) continue;

			const absPath = resolveCandidateFilePath(rawFile, cwd);
			let content: string;
			try {
				const stat = await fs.stat(absPath);
				if (!stat.isFile() || stat.size > 4 * 1024 * 1024) continue;
				content = await fs.readFile(absPath, "utf8");
			} catch {
				// Non-local citation or absent path: skip without false positive.
				continue;
			}

			const fileLines = content.split(/\r?\n/u);
			const fromIdx = Math.max(0, startLine - 6);
			const toIdx = Math.min(fileLines.length, Math.max(startLine, endLine) + 5);
			const windowText = normalizeQuoteWhitespace(fileLines.slice(fromIdx, toIdx).join(" "));

			for (const quoted of quotes) {
				const normQuoted = normalizeQuoteWhitespace(quoted);
				if (normQuoted.length < 12) continue;
				if (!windowText.includes(normQuoted)) {
					const exactSlice = fileLines
						.slice(Math.max(0, startLine - 1), Math.min(fileLines.length, Math.max(startLine, endLine)))
						.join(" / ")
						.slice(0, 180);
					mismatches.push({
						locator: loc[0],
						quoted,
						actualExcerpt: exactSlice || "(line out of range)",
					});
				}
			}
		}
	}

	return mismatches;
}

const EVIDENCE_HEADER_RE =
	/(?:^|[^\p{L}\p{N}_])(?:источник\p{L}*|source\w*|локатор\p{L}*|locator\w*|доказательств\p{L}*|evidence|файл\p{L}*|file\w*|проверк\p{L}*|verdict\w*|статус\p{L}*|citation\w*)(?=$|[^\p{L}\p{N}_])/iu;

/** Extract Markdown evidence/comparison tables (>= 3 data rows with source/evidence headers). */
export function extractEvidenceTables(assistantText: string): string[] {
	const tables: string[] = [];
	const stripped = assistantText.replace(FENCED_CODE_RE, "");
	const lines = stripped.split("\n");
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!.trim();
		if (
			line.startsWith("|") &&
			line.endsWith("|") &&
			i + 1 < lines.length &&
			/^\|[\s:|-]+\|$/u.test(lines[i + 1]!.trim())
		) {
			const block: string[] = [lines[i]!, lines[i + 1]!];
			i += 2;
			while (i < lines.length && lines[i]!.trim().startsWith("|")) {
				block.push(lines[i]!);
				i++;
			}
			const dataRows = block.length - 2;
			if (dataRows >= 3 && EVIDENCE_HEADER_RE.test(block[0]!)) {
				tables.push(block.join("\n"));
			}
			continue;
		}
		i++;
	}
	return tables;
}
