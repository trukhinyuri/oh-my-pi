import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";
import { type ApiKey, withAuth } from "../auth-retry";
import * as AIError from "../error";

export interface TranscriptionOptions {
	apiKey: ApiKey;
	fetch?: FetchImpl;
	signal?: AbortSignal;
}

/** Non-2xx response from a transcription endpoint. */
export class TranscriptionApiError extends AIError.ProviderHttpError {
	override readonly name = "TranscriptionApiError";
}

/**
 * POST a multipart form to `<baseUrl>/audio/transcriptions` and return the
 * JSON body. `toError` turns a non-2xx response into the wire's typed error.
 */
export async function postTranscriptionRequest(
	model: Model<Api>,
	form: FormData,
	options: TranscriptionOptions,
	toError: (response: Response) => Promise<TranscriptionApiError>,
): Promise<unknown> {
	const fetchImpl = options.fetch ?? fetch;
	const response = await withAuth(
		options.apiKey,
		async key => {
			const attempt = await fetchImpl(`${model.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
				method: "POST",
				headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
				body: form,
				signal: options.signal,
			});
			if (!attempt.ok) throw await toError(attempt);
			return attempt;
		},
		{ signal: options.signal },
	);
	return response.json();
}
