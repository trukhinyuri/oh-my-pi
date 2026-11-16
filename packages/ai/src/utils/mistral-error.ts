/**
 * Mistral's native error bodies are flat, not OpenAI's `{ error: { … } }`:
 * `{ "object": "error", "message": "…", "type": "…", "code": "3051" }`. A 422
 * validation error carries a list under `message.detail` (or a bare FastAPI
 * `detail`), each item with a `msg`
 * (https://docs.mistral.ai/studio/audio/speech-to-text/troubleshooting, 2026-11-15).
 */
export interface MistralErrorBody {
	/** Human-readable reason, or the raw body when it has no recognizable message. */
	detail: string | undefined;
	/** Machine code (`code`, else `type`). */
	code: string | undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function validationMessages(value: unknown): string | undefined {
	if (!Array.isArray(value)) return nonEmptyString(value);
	const messages: string[] = [];
	for (const item of value) {
		const message = item && typeof item === "object" ? nonEmptyString(Reflect.get(item, "msg")) : undefined;
		if (message !== undefined) messages.push(message);
	}
	return messages.length > 0 ? messages.join("; ") : undefined;
}

/** Extract the message and code from a Mistral non-2xx response body. */
export function parseMistralErrorBody(text: string): MistralErrorBody {
	const fallback = nonEmptyString(text);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { detail: fallback, code: undefined };
	}
	if (!parsed || typeof parsed !== "object") return { detail: fallback, code: undefined };
	const message: unknown = Reflect.get(parsed, "message");
	const detail =
		nonEmptyString(message) ??
		(message && typeof message === "object" ? validationMessages(Reflect.get(message, "detail")) : undefined) ??
		validationMessages(Reflect.get(parsed, "detail"));
	const rawCode: unknown = Reflect.get(parsed, "code");
	const code =
		nonEmptyString(rawCode) ??
		(typeof rawCode === "number" && Number.isFinite(rawCode) ? String(rawCode) : undefined) ??
		nonEmptyString(Reflect.get(parsed, "type"));
	return { detail: detail ?? fallback, code };
}
