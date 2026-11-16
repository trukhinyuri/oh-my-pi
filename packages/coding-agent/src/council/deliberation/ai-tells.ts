/**
 * AI-tell lint (spec §12 "Persona speech": 0 per 100 turns). One fixed RU/EN list, `ai-tells.txt`:
 * render checks every reply against it (a hit fails I5's checks and triggers the re-render), and
 * the eval counts the hits that still reach Yuri.
 */
import aiTellsText from "./ai-tells.txt" with { type: "text" };

export interface AiTell {
	lang: "ru" | "en";
	pattern: string;
	re: RegExp;
}

export function parseAiTells(text: string): AiTell[] {
	const tells: AiTell[] = [];
	for (const [lineNo, raw] of text.split("\n").entries()) {
		const line = raw.trimEnd();
		if (line === "" || line.startsWith("#")) continue;
		const tab = line.indexOf("\t");
		const lang = line.slice(0, tab);
		const pattern = line.slice(tab + 1);
		if (tab < 0 || (lang !== "ru" && lang !== "en") || pattern === "") {
			throw new Error(`ai-tells.txt:${lineNo + 1}: expected "<ru|en>\\t<pattern>"`);
		}
		const source = pattern.startsWith("re:")
			? pattern.slice(3)
			: `(?<![\\p{L}\\p{N}])${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "['’]")}(?![\\p{L}\\p{N}])`;
		tells.push({ lang, pattern, re: new RegExp(source, "giu") });
	}
	return tells;
}

export const AI_TELLS: readonly AiTell[] = parseAiTells(aiTellsText);

export interface AiTellHit {
	pattern: string;
	match: string;
	index: number;
}

export function lintAiTells(text: string, tells: readonly AiTell[] = AI_TELLS): AiTellHit[] {
	const hits: AiTellHit[] = [];
	for (const tell of tells) {
		for (const m of text.matchAll(tell.re)) hits.push({ pattern: tell.pattern, match: m[0], index: m.index ?? 0 });
	}
	return hits.sort((a, b) => a.index - b.index);
}
