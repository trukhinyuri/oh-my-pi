/** End index (inclusive) of the balanced `{…}` starting at `start`, skipping braces inside strings. */
function objectEnd(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") i++;
			else if (ch === '"') inString = false;
		} else if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}" && --depth === 0) return i;
	}
	return -1;
}

/**
 * Parse the single JSON object a council stage answers with (fences and surrounding prose tolerated):
 * the first top-level balanced `{…}` that parses as an object wins, so prose with braces is ignored.
 */
export function parseModelJson(text: string): Record<string, unknown> {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
	const body = fenced ? fenced[1] : text;
	let failure: unknown;
	// Top-level candidates only: an object nested in a malformed answer is never taken for the answer.
	for (let start = body.indexOf("{"), end = 0; start >= 0; start = body.indexOf("{", end + 1)) {
		end = objectEnd(body, start);
		if (end < 0) break;
		try {
			const parsed: unknown = JSON.parse(body.slice(start, end + 1));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		} catch (error) {
			failure ??= error;
		}
	}
	const reason = failure instanceof Error ? ` (${failure.message})` : "";
	throw new Error(`expected a JSON object${reason}, got: ${text.slice(0, 200)}`);
}

export function stringField(obj: Record<string, unknown>, key: string): string | undefined {
	const value = obj[key];
	return typeof value === "string" ? value : undefined;
}

export function stringArrayField(obj: Record<string, unknown>, key: string): string[] {
	const value = obj[key];
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export const OPTION_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
