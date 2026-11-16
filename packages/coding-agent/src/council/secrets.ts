/**
 * Deterministic secret scanner (I14). Runs on every perception and ingest text before any model call
 * or persistence; a hit means the caller drops the frame text. Rules: omp's anchored vendor credential
 * shapes, keyword assignments (`password = …`), URL userinfo, and a Shannon-entropy gate for opaque
 * tokens. Unlike the coding-agent obfuscator, generic rules are on: perception text is never code
 * the persona must reproduce verbatim.
 */
import type { SecretScanner, SecretScanResult } from "./contracts";
import { CREDENTIAL_PATTERNS } from "../secrets/patterns";

interface Rule {
	name: string;
	re: RegExp;
	/** Capture group holding the secret value; the whole match otherwise. */
	group?: number;
}

const KEYWORD_RE =
	/(?:^|[^A-Za-z0-9_])((?:pass(?:word|wd|phrase)?|пароль|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth)\s*[:=]\s*["']?)([^\s"']{6,})/gi;

const RULES: readonly Rule[] = [
	...CREDENTIAL_PATTERNS.map(pattern => ({
		name: pattern.name,
		re: new RegExp(pattern.source, `g${pattern.flags ?? ""}`),
	})),
	{ name: "KeywordAssignment", re: KEYWORD_RE, group: 2 },
	{ name: "UrlCredentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@/gi, group: 1 },
	{ name: "TotpSeed", re: /\botpauth:\/\/[^\s]+/gi },
];

const TOKEN_RE = /[A-Za-z0-9+/=_\-.]{24,}/g;

function shannonEntropy(value: string): number {
	const counts = new Map<string, number>();
	for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
	let entropy = 0;
	for (const count of counts.values()) {
		const p = count / value.length;
		entropy -= p * Math.log2(p);
	}
	return entropy;
}

/** Opaque high-entropy token: mixed classes, no word-like structure. */
function isHighEntropyToken(token: string): boolean {
	const hasDigit = /\d/.test(token);
	const hasUpper = /[A-Z]/.test(token);
	const hasLower = /[a-z]/.test(token);
	if (/^[0-9a-f]+$/i.test(token)) {
		// Hex: git SHAs (40) and sha256 digests (64) are identifiers, not secrets, in screen text.
		return false;
	}
	if (!hasDigit || !(hasUpper && hasLower)) return false;
	if (/^[A-Za-z]+(?:[-_.][A-Za-z]+)+$/.test(token)) return false;
	return shannonEntropy(token) >= 4.2;
}

interface Finding {
	rule: string;
	start: number;
	end: number;
}

function mergeFindings(findings: Finding[]): Finding[] {
	const sorted = [...findings].sort((a, b) => a.start - b.start || b.end - a.end);
	const merged: Finding[] = [];
	for (const finding of sorted) {
		const last = merged[merged.length - 1];
		if (last && finding.start < last.end) {
			last.end = Math.max(last.end, finding.end);
			continue;
		}
		merged.push({ ...finding });
	}
	return merged;
}

export function scanSecrets(text: string): SecretScanResult {
	const findings: Finding[] = [];
	for (const rule of RULES) {
		rule.re.lastIndex = 0;
		for (const match of text.matchAll(rule.re)) {
			if (match.index === undefined) continue;
			if (rule.group !== undefined) {
				const value = match[rule.group];
				if (!value) continue;
				const offset = match[0].lastIndexOf(value);
				findings.push({ rule: rule.name, start: match.index + offset, end: match.index + offset + value.length });
			} else {
				findings.push({ rule: rule.name, start: match.index, end: match.index + match[0].length });
			}
		}
	}
	for (const match of text.matchAll(TOKEN_RE)) {
		if (match.index === undefined) continue;
		if (isHighEntropyToken(match[0])) {
			findings.push({ rule: "HighEntropy", start: match.index, end: match.index + match[0].length });
		}
	}
	const merged = mergeFindings(findings);
	if (merged.length === 0) return { hit: false, text, findings: [] };
	let redacted = "";
	let cursor = 0;
	for (const finding of merged) {
		redacted += `${text.slice(cursor, finding.start)}[REDACTED:${finding.rule}]`;
		cursor = finding.end;
	}
	redacted += text.slice(cursor);
	return { hit: true, text: redacted, findings: merged };
}

export function createSecretScanner(): SecretScanner {
	return { scan: scanSecrets };
}
