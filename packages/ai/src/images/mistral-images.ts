import type { FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";
import { isRecord, USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { emptyUsage, imageBaseUrl, modelHeaders, usageFromWire } from "./shared";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

/** Mistral renders one image per tool call; the coding agent's own image timeout is 3 minutes. */
const MISTRAL_IMAGE_TIMEOUT_MS = 3 * 60_000;

/** The tool Mistral's `image_generation` connector exposes on Chat Completions. */
const GENERATE_IMAGE_TOOL = "generate_image";

export class MistralImageApiError extends AIError.ProviderHttpError {
	override readonly name = "MistralImageApiError";
}

/**
 * The provider-authored message from an error body, never the body itself: a
 * Mistral error payload is small, but the same helper reads image responses
 * whose bodies carry multi-megabyte signed blob URLs that must not reach logs.
 */
function providerErrorMessage(text: string): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const error = parsed.error;
	if (isRecord(error) && typeof error.message === "string" && error.message.length > 0) return error.message;
	if (typeof parsed.detail === "string" && parsed.detail.length > 0) return parsed.detail;
	if (typeof parsed.message === "string" && parsed.message.length > 0) return parsed.message;
	return undefined;
}

/** `choices[0].messages` of a `chat.multi_completion` response. */
function choiceMessages(value: unknown, label: string): unknown[] {
	if (!isRecord(value) || !Array.isArray(value.choices) || value.choices.length === 0) {
		throw new AIError.ValidationError(`${label} returned no choices`);
	}
	const choice = value.choices[0];
	if (!isRecord(choice) || !Array.isArray(choice.messages)) {
		throw new AIError.ValidationError(`${label} returned no choice messages`);
	}
	return choice.messages;
}

/** Ids of the `generate_image` calls in the assistant turn; `""` when the wire omits the id. */
function generateImageCallIds(messages: readonly unknown[]): Set<string> {
	const ids = new Set<string>();
	for (const message of messages) {
		if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
		for (const call of message.tool_calls) {
			if (!isRecord(call) || !isRecord(call.function)) continue;
			if (call.function.name !== GENERATE_IMAGE_TOOL) continue;
			ids.add(typeof call.id === "string" ? call.id : "");
		}
	}
	return ids;
}

/** The image URL a tool turn reports, from its JSON `content`. */
function toolImageUrl(content: unknown): string | undefined {
	if (typeof content !== "string") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || typeof parsed.url !== "string" || parsed.url.length === 0) return undefined;
	return parsed.url;
}

/**
 * Resolve the generated image URL from a `chat.multi_completion` body.
 *
 * The image is not inline: the assistant turn calls `generate_image` and the
 * following `tool` turn answers with `{"url": "…"}`, which is fetched
 * separately. A body that names no `generate_image` call, or whose tool turn
 * carries no URL, is a provider contract violation, not an empty result.
 */
function imageUrlFromResponse(value: unknown, label: string): string {
	const messages = choiceMessages(value, label);
	const callIds = generateImageCallIds(messages);
	if (callIds.size === 0) {
		throw new AIError.ValidationError(`${label} response carried no ${GENERATE_IMAGE_TOOL} tool call`);
	}
	for (const message of messages) {
		if (!isRecord(message) || message.role !== "tool") continue;
		const callId = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
		if (!callIds.has(callId)) continue;
		const url = toolImageUrl(message.content);
		if (url !== undefined) return url;
	}
	throw new AIError.ValidationError(`${label} ${GENERATE_IMAGE_TOOL} result carried no image url`);
}

async function downloadImage(url: string, fetchImpl: FetchImpl, signal?: AbortSignal): Promise<GeneratedImage> {
	const response = await fetchImpl(url, { signal });
	if (!response.ok) {
		// The blob URL is signed and the body is the image itself: report the
		// status only.
		throw new MistralImageApiError(`Mistral image download failed (${response.status})`, response.status, {
			headers: response.headers,
		});
	}
	const declared = response.headers.get("content-type")?.split(";")[0]?.trim();
	const bytes = new Uint8Array(await response.arrayBuffer());
	// The signed blob URL answers `application/octet-stream` (verified 2026-11-15), so the
	// declared type is only a hint: sniff the magic bytes and prefer them.
	const sniffed = sniffImageType(bytes);
	const mimeType = sniffed ?? (declared?.startsWith("image/") ? declared : undefined);
	if (!mimeType) {
		throw new AIError.ProviderResponseError(`Image URL returned unsupported content type: ${declared ?? "missing"}`, {
			kind: "envelope",
		});
	}
	return { data: bytes.toBase64(), mimeType };
}

/** Magic-byte image type: the blob URL's declared type is unreliable. */
function sniffImageType(bytes: Uint8Array): string | undefined {
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
		return "image/png";
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	)
		return "image/webp";
	if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
		return "image/gif";
	return undefined;
}

/**
 * Generate images through Mistral's `image_generation` agent tool on Chat
 * Completions (https://docs.mistral.ai/studio/agents/agent-tools/image_generation.md,
 * 2026-11-15).
 *
 * Unlike `web_search`, `image_generation` is served by Chat Completions, so the
 * request is an ordinary chat turn carrying one tool: the response object is
 * `chat.multi_completion` and its `choices[0].messages` holds the assistant
 * tool call plus the tool turn with the image URL. The tool takes a prompt
 * only, so reference images, an aspect ratio and an explicit size are rejected
 * rather than silently dropped.
 */
export async function generateMistralImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	if ((request.inputImages ?? []).length > 0) {
		throw new AIError.ValidationError("mistral-image-generation does not support reference images");
	}
	// `aspectRatio` and `imageSize` are honoured by other image APIs; Mistral's agent tool takes a
	// prompt only, so they are ignored rather than rejected (2026-11-15: rejecting them made every
	// tool call fail, because the caller may pass the schema defaults through).
	const fetchImpl = options.fetch ?? fetch;
	const label = `${model.provider}/${model.id}`;
	const timeout = AbortSignal.timeout(MISTRAL_IMAGE_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const url = `${imageBaseUrl(model)}/chat/completions`;
	const body = {
		model: model.requestModelId ?? model.id,
		messages: [{ role: "user", content: request.prompt }],
		tools: [{ type: "image_generation" }],
	};
	const images: GeneratedImage[] = [];
	let usage = emptyUsage();
	// The tool renders one image per call and has no `n`: a count above one is
	// that many turns, the same way the OpenAI clients send `n`.
	const count = Math.max(1, request.count ?? 1);
	for (let index = 0; index < count; index++) {
		const response = await withAuth(
			options.apiKey,
			async key => {
				const result = await fetchImpl(url, {
					method: "POST",
					headers: {
						...(await modelHeaders(model, signal)),
						Authorization: `Bearer ${key}`,
						"Content-Type": "application/json",
						"User-Agent": USER_AGENT,
					},
					body: JSON.stringify(body),
					signal,
				});
				const text = await result.text();
				if (!result.ok) {
					const detail = providerErrorMessage(text);
					throw new MistralImageApiError(
						`${label} image request failed (${result.status})${detail === undefined ? "" : `: ${detail}`}`,
						result.status,
						{ headers: result.headers },
					);
				}
				try {
					return JSON.parse(text) as unknown;
				} catch (cause) {
					throw new AIError.ProviderResponseError("Mistral image API returned malformed JSON", {
						provider: model.provider,
						kind: "envelope",
						cause,
					});
				}
			},
			{ signal },
		);
		images.push(await downloadImage(imageUrlFromResponse(response, label), fetchImpl, signal));
		usage = usageFromWire(isRecord(response) ? response.usage : undefined);
	}
	return { images, usage };
}
