/**
 * Context-isolated verifier sanitization and cross-family model decorrelation.
 *
 * Strip primary chain-of-thought (`<thinking>`, `_thinking:_`) and self-assigned
 * verdict banners from context/assignments handed to verification subagents, and
 * reorder multi-model candidate lists so families distinct from the active parent
 * model lead and rotate across multi-verifier panels.
 */

export const VERIFICATION_SUBAGENT_NAMES: ReadonlySet<string> = new Set([
	"verifier",
	"verifier-deep",
	"checker",
	"judge",
	"reviewer",
	"security-reviewer",
	"red-critic",
	"adversary",
	"agi-critic",
	"blue-team",
	"purple-team",
]);

const THINKING_BLOCK_RE = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;
const THINKING_MARKDOWN_RE = /(?:^|\n)[ \t]*_thinking:_[ \t]*[^\n]*/gi;
const SELF_VERDICT_BANNER_RE =
	/(?:^|\n)\s*(?:\*\*|__)?(?:verdict|вердикт|gate\s+status|оценка|overall_correctness)(?:\s*:\s*(?:\*\*|__)?|(?:\*\*|__)?\s*(?::|—|-))\s*(?:pass|confirmed|confirm|high|ok|всё\s+верно|patch\s+is\s+correct)[^\n]*/gi;

let verifierPanelCounter = 0;

export function isVerificationSubagent(agentName: string | undefined): boolean {
	const normalized = agentName?.trim().toLowerCase();
	return normalized ? VERIFICATION_SUBAGENT_NAMES.has(normalized) : false;
}

export function sanitizeVerifierText(text: string): string {
	if (!text) return text;
	const stripped = text
		.replace(THINKING_BLOCK_RE, "")
		.replace(THINKING_MARKDOWN_RE, "")
		.replace(SELF_VERDICT_BANNER_RE, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return stripped;
}

export function inferModelFamily(pattern: string): string {
	const trimmed = pattern.trim().toLowerCase();
	if (!trimmed) return "unknown";
	const withoutThinking = trimmed.replace(/:[a-z0-9_.-]+$/i, "");
	const slashIndex = withoutThinking.indexOf("/");
	const provider = slashIndex >= 0 ? withoutThinking.slice(0, slashIndex) : "";
	const modelId = slashIndex >= 0 ? withoutThinking.slice(slashIndex + 1) : withoutThinking;
	const combined = `${provider}/${modelId}`;

	if (combined.includes("claude")) return "claude";
	if (combined.includes("gemini")) return "gemini";
	if (
		/\b(?:gpt-[a-z0-9_.-]*|openai-codex|o1(?:-[a-z0-9_.-]+)?|o3(?:-[a-z0-9_.-]+)?|o4(?:-[a-z0-9_.-]+)?)\b/.test(
			combined,
		)
	) {
		return "gpt";
	}
	if (combined.includes("grok") || combined.includes("xai")) return "grok";
	if (combined.includes("kimi") || combined.includes("k3.1") || combined.includes("k2")) return "kimi";
	if (combined.includes("deepseek")) return "deepseek";
	if (combined.includes("qwen")) return "qwen";
	if (combined.includes("glm")) return "glm";
	if (combined.includes("minimax")) return "minimax";
	if (combined.includes("mistral") || combined.includes("codestral")) return "mistral";
	return provider || modelId;
}

export function decorrelateVerifierModelPatterns(
	patterns: readonly string[],
	parentActiveModelPattern?: string,
	panelIndex?: number,
): string[] {
	if (patterns.length <= 1) return [...patterns];
	const parentFamily = parentActiveModelPattern?.trim() ? inferModelFamily(parentActiveModelPattern) : undefined;
	const crossFamily: string[] = [];
	const sameFamily: string[] = [];

	for (const pattern of patterns) {
		const family = inferModelFamily(pattern);
		if (parentFamily !== undefined && family === parentFamily) {
			sameFamily.push(pattern);
		} else {
			crossFamily.push(pattern);
		}
	}

	if (crossFamily.length === 0) return [...patterns];

	const familyOrder: string[] = [];
	const byFamily = new Map<string, string[]>();
	for (const pattern of crossFamily) {
		const family = inferModelFamily(pattern);
		let bucket = byFamily.get(family);
		if (!bucket) {
			bucket = [];
			byFamily.set(family, bucket);
			familyOrder.push(family);
		}
		bucket.push(pattern);
	}

	if (panelIndex !== undefined && panelIndex >= 0 && familyOrder.length > 1) {
		const offset = panelIndex % familyOrder.length;
		const rotatedFamilies = [...familyOrder.slice(offset), ...familyOrder.slice(0, offset)];
		const rotatedCrossFamily = rotatedFamilies.flatMap(family => byFamily.get(family) ?? []);
		return [...rotatedCrossFamily, ...sameFamily];
	}

	return [...crossFamily, ...sameFamily];
}

export function nextVerifierPanelIndex(): number {
	return verifierPanelCounter++ % 1024;
}

export function resetVerifierPanelIndexForTest(): void {
	verifierPanelCounter = 0;
}
