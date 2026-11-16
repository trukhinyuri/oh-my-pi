import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { ApiKeyResolution, ApiKeyResolveContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, resolveApiKeyOnce, seedApiKeyResolver, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { type AuthCredentialStore, AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { OAuthError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { classify } from "@oh-my-pi/pi-ai/error/flags";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	SimpleStreamOptions,
	Usage,
} from "@oh-my-pi/pi-ai/types";
import { adaptiveConcurrency } from "@oh-my-pi/pi-ai/utils/adaptive-concurrency";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
const SOURCE_ID = "stream-auth-retry-test";
const API = "stream-auth-retry-test" as Api;

function usage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(content: string[] = []): AssistantMessage {
	return {
		role: "assistant",
		content: content.map(text => ({ type: "text" as const, text })),
		api: API,
		provider: "test-provider",
		model: "test-model",
		timestamp: 1,
		stopReason: "stop",
		usage: usage(),
	};
}

function assistantError(errorMessage: string, errorStatus?: number, errorId?: number): AssistantMessage {
	return { ...assistant(), stopReason: "error", errorMessage, errorStatus, errorId };
}

function authError(): Error & { status: number } {
	return Object.assign(new Error("401 authentication_error"), { status: 401 });
}

function usageLimitError(): Error & { status: number } {
	return Object.assign(new Error("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."), {
		status: 429,
	});
}

const GOOGLE_CAPACITY_EXHAUSTED_MESSAGE = `Cloud Code Assist API error (429): ${JSON.stringify({
	error: {
		code: 429,
		message: "You have exhausted your capacity on this model. Resets in 0s.",
		status: "RESOURCE_EXHAUSTED",
		details: [
			{
				"@type": "type.googleapis.com/google.rpc.ErrorInfo",
				reason: "RATE_LIMIT_EXCEEDED",
				domain: "cloudcode-pa.googleapis.com",
				metadata: {
					model: "gemini-3.7-flash-medium",
					quotaResetDelay: "835.150299ms",
				},
			},
			{
				"@type": "type.googleapis.com/google.rpc.RetryInfo",
				retryDelay: "0.835150299s",
			},
		],
	},
})}`;

function model(): Model<Api> {
	return {
		id: "test-model",
		name: "Test Model",
		api: API,
		provider: "test-provider",
		contextWindow: 1000,
		maxTokens: 100,
	} as Model<Api>;
}

const context: Context = {
	systemPrompt: [],
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
};

/** Records the static key each inner attempt actually received. */
function pushKey(keys: unknown[], options?: SimpleStreamOptions): void {
	keys.push(options?.apiKey);
}

function ok(stream: AssistantMessageEventStream): void {
	const message = assistant(["ok"]);
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: "stop", message });
}

describe("streamSimple resolver auth retry", () => {
	afterEach(() => {
		unregisterCustomApis(SOURCE_ID);
	});

	it("surfaces an exact Anthropic model 404 after text without replaying partial output", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const requestedModel = { ...model(), provider: "anthropic", id: "claude-mythos-5-2" };
		const failure = {
			...assistantError(
				`404 ${JSON.stringify({
					type: "error",
					error: { type: "not_found_error", message: `model: ${requestedModel.id}` },
				})}`,
				404,
			),
			provider: requestedModel.provider,
			model: requestedModel.id,
			content: [{ type: "text" as const, text: "partial" }],
		};
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: "partial",
						partial: { ...failure, stopReason: "stop" },
					});
					stream.push({ type: "error", reason: "error", error: failure });
				});
				return stream;
			},
			SOURCE_ID,
		);
		const stream = streamSimple(requestedModel, context, {
			apiKey: ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "denied-key" : "sibling-key";
			},
		});
		const deltas: string[] = [];
		for await (const event of stream) {
			if (event.type === "text_delta") deltas.push(event.delta);
		}
		expect(await stream.result()).toEqual(failure);
		expect(deltas).toEqual(["partial"]);
		expect(keys).toEqual(["denied-key"]);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false]);
	});

	it("retries with a refreshed key when a 401 is thrown before the first event", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => (keys.length === 1 ? stream.fail(authError()) : ok(stream)));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "old-key" : ctx.lastChance ? "switch-key" : "refresh-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		// Initial resolve, then step (b) refresh-same — the switch step is never reached.
		expect(keys).toEqual(["old-key", "refresh-key"]);
		expect(keys.every(key => typeof key === "string")).toBe(true);
		expect(contexts.map(ctx => ({ lastChance: ctx.lastChance, hasError: ctx.error !== undefined }))).toEqual([
			{ lastChance: false, hasError: false },
			{ lastChance: false, hasError: true },
		]);
		expect(contexts[1]).toBeDefined();
		expect((contexts[1]!.error as { status?: number }).status).toBe(401);
	});

	it("stamps the serving sibling after a 401 rotates away from the signed-in credential", async () => {
		const attempted: Array<{ key: string | undefined; credentialId: number | undefined }> = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				attempted.push({
					key: typeof options?.apiKey === "string" ? options.apiKey : undefined,
					credentialId: options?.credentialId,
				});
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => (options?.apiKey === "first" ? stream.fail(authError()) : ok(stream)));
				return stream;
			},
			SOURCE_ID,
		);
		const resolver = (ctx: ApiKeyResolveContext) =>
			ctx.lastChance ? { apiKey: "sibling", credentialId: 2 } : { apiKey: "first", credentialId: 1 };
		let preflight: ApiKeyResolution;
		await resolveApiKeyOnce(resolver, undefined, resolved => {
			preflight = resolved;
		});
		const stream = streamSimple(model(), context, { apiKey: seedApiKeyResolver(preflight, resolver) });
		let doneCredentialId: number | undefined;
		for await (const event of stream) {
			if (event.type === "done") doneCredentialId = event.message.credentialId;
		}
		expect(attempted).toEqual([
			{ key: "first", credentialId: 1 },
			{ key: "sibling", credentialId: 2 },
		]);
		expect(doneCredentialId).toBe(2);
		expect((await stream.result()).credentialId).toBe(2);
	});

	it("replays exactly once after a provider requests token refresh, then succeeds", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		let providerCalls = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				providerCalls += 1;
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() =>
					providerCalls === 1
						? stream.fail(
								new OAuthError("OAuth token expired before request", {
									kind: "token-refresh",
									provider: "google-antigravity",
								}),
							)
						: ok(stream),
				);
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "expired-key" : "fresh-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(providerCalls).toBe(2);
		expect(keys).toEqual(["expired-key", "fresh-key"]);
		expect(contexts).toHaveLength(2);
		expect(contexts[1]?.error).toBeInstanceOf(OAuthError);
	});

	it("propagates a second token-refresh request without rotating to a third key", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const firstError = new OAuthError("First token expired before request", {
			kind: "token-refresh",
			provider: "google-antigravity",
		});
		const secondError = new OAuthError("Refreshed token also expired before request", {
			kind: "token-refresh",
			provider: "google-antigravity",
		});
		let providerCalls = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				providerCalls += 1;
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(providerCalls === 1 ? firstError : secondError));
				return stream;
			},
			SOURCE_ID,
		);

		const offeredKeys = ["expired-key", "fresh-key", "third-key"];
		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				const key = offeredKeys[contexts.length];
				contexts.push(ctx);
				return key;
			},
		});
		await expect(
			(async () => {
				for await (const _event of stream) {
					// drain
				}
			})(),
		).rejects.toBe(secondError);

		expect(providerCalls).toBe(2);
		expect(keys).toEqual(["expired-key", "fresh-key"]);
		expect(contexts).toHaveLength(2);
	});

	it("propagates typed OAuth configuration errors without resolving a retry key", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const configurationError = new OAuthError("OAuth provider is misconfigured", {
			kind: "configuration",
			provider: "google-antigravity",
		});
		let providerCalls = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				providerCalls += 1;
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(configurationError));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "initial-key" : "unexpected-retry-key";
			},
		});
		await expect(
			(async () => {
				for await (const _event of stream) {
					// drain
				}
			})(),
		).rejects.toBe(configurationError);

		expect(providerCalls).toBe(1);
		expect(keys).toEqual(["initial-key"]);
		expect(contexts).toHaveLength(1);
	});

	it("surfaces a 403 concurrency cap for transient backoff without rotating credentials", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const concurrencyCap = Object.assign(new Error("concurrent requests limit reached"), { status: 403 });
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(concurrencyCap));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "old-key" : ctx.lastChance ? "sibling-key" : "refresh-key";
			},
		});
		await expect(
			(async () => {
				for await (const _event of stream) {
					// drain
				}
			})(),
		).rejects.toBe(concurrencyCap);

		expect(keys).toEqual(["old-key"]);
		expect(contexts.map(ctx => ({ lastChance: ctx.lastChance, hasError: ctx.error !== undefined }))).toEqual([
			{ lastChance: false, hasError: false },
		]);
	});

	it("buffers the start event and retries on a 401 error event before content", async () => {
		const keys: unknown[] = [];
		const eventTypes: string[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError(
								'Error: 401\n{"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
							),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : "new-key"),
		});
		for await (const event of stream) {
			eventTypes.push(event.type);
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "new-key"]);
		// The failed attempt's buffered start must not leak — the user sees a
		// single start from the successful attempt, then its healed content.
		expect(eventTypes).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
	});

	it("retries on a 401 carried only via errorStatus", async () => {
		const keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError(
								'{"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
								401,
							),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : "new-key"),
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "new-key"]);
	});

	it("retries when Codex reports an invalidated OAuth token without an HTTP status", async () => {
		const keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError("Encountered invalidated oauth token for user, failing request"),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "invalidated-key" : "healthy-key"),
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["invalidated-key", "healthy-key"]);
	});

	it("does not retry after replay-unsafe content has been emitted", async () => {
		let retryResolves = 0;
		const failure = authError();
		registerCustomApi(
			API,
			() => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({ type: "text_start", contentIndex: 0, partial: assistant([""]) });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: "partial",
						partial: assistant(["partial"]),
					});
					stream.fail(failure);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				if (ctx.error !== undefined) retryResolves += 1;
				return ctx.error === undefined ? "old-key" : "new-key";
			},
		});

		let caught: unknown;
		try {
			for await (const _event of stream) {
				// drain
			}
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(failure);
		// The resolver is never asked for a retry key once a replay-unsafe event shipped.
		expect(retryResolves).toBe(0);
	});

	it("escalates refresh-same then switch in order (2-retry ordering)", async () => {
		const keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => (options?.apiKey === "switch-key" ? ok(stream) : stream.fail(authError())));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : ctx.lastChance ? "switch-key" : "refresh-key"),
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "refresh-key", "switch-key"]);
	});

	it("skips the refresh-same step when the resolver returns an unchanged key", async () => {
		const keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => (options?.apiKey === "switch-key" ? ok(stream) : stream.fail(authError())));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			// refresh-same yields the same failing key → that attempt is skipped.
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : ctx.lastChance ? "switch-key" : "old-key"),
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "switch-key"]);
	});

	it("surfaces the Z.AI reset rather than a stale sibling's 401 after rotation runs out", async () => {
		const quota = Object.assign(
			new Error("429 [1308][Usage limit reached for 5 hour. Your limit will reset at 13:23 UTC]"),
			{ status: 429 },
		);
		const stale = Object.assign(new Error('401 {"error":{"message":"Authentication Failed","type":"1000"}}'), {
			status: 401,
		});
		const keys: string[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				keys.push(String(options?.apiKey));
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(options?.apiKey === "valid" ? quota : stale));
				return stream;
			},
			SOURCE_ID,
		);
		const stream = streamSimple(model(), context, {
			apiKey: ctx =>
				ctx.error === undefined ? "valid" : ctx.lastChance ? (keys.length === 1 ? "stale" : undefined) : "stale",
		});
		let caught: unknown;
		try {
			for await (const _event of stream) {
				// drain
			}
		} catch (error) {
			caught = error;
		}
		expect(keys).toEqual(["valid", "stale"]);
		expect(caught).toBe(quota);
	});

	it("retries a thrown usage-limit error and passes the cause to the resolver", async () => {
		const keys: unknown[] = [];
		const errors: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => (keys.length === 1 ? stream.fail(usageLimitError()) : ok(stream)));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				if (ctx.error !== undefined) errors.push(ctx.error);
				return ctx.error === undefined ? "old-key" : "new-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "new-key"]);
		expect(errors).toHaveLength(1);
		// The cause carries the original 429 so the resolver can branch usage-limit vs 401.
		expect((errors[0] as { status?: number }).status).toBe(429);
		expect((errors[0] as Error).message).toMatch(/usage limit/i);
	});

	it("emits the Z.AI 429 error event after a sibling emits a 401 error event", async () => {
		const keys: string[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				keys.push(String(options?.apiKey));
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error:
							options?.apiKey === "valid"
								? assistantError(
										"429 [1308][Usage limit reached for 5 hour. Your limit will reset at 13:23 UTC]",
										429,
									)
								: assistantError("401 Authentication Failed (type=1000)", 401),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);
		const stream = streamSimple(model(), context, {
			apiKey: ctx =>
				ctx.error === undefined ? "valid" : ctx.lastChance ? (keys.length === 1 ? "stale" : undefined) : "stale",
		});
		const errors: AssistantMessage[] = [];
		for await (const event of stream) {
			if (event.type === "error") errors.push(event.error);
		}
		expect(keys).toEqual(["valid", "stale"]);
		expect(errors.map(error => [error.errorStatus, error.errorMessage])).toEqual([
			[429, "429 [1308][Usage limit reached for 5 hour. Your limit will reset at 13:23 UTC]"],
		]);
	});

	it("retries a usage-limit error event before content", async () => {
		const keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : "new-key"),
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "new-key"]);
	});

	it("rotates on a machine-code-only usage error event before content", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const errorId = classify(new ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" }));
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError("Generic provider failure", 429, errorId),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "old-key" : "new-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "new-key"]);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false, true]);
	});

	it("rotates through every distinct sibling while usage failures remain replay-safe", async () => {
		const keys: unknown[] = [];
		const eventTypes: string[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const pool = ["credential-A", "credential-B", "credential-C", "credential-D"];
		let nextSibling = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (options?.apiKey === "credential-D") {
						ok(stream);
						return;
					}
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError("You have hit your ChatGPT usage limit (pro plan). Try again later.", 429),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? pool[0] : pool[++nextSibling];
			},
		});
		for await (const event of stream) {
			eventTypes.push(event.type);
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(pool);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false, true, true, true]);
		expect(eventTypes).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
	});

	it.each<{
		label: string;
		errorMessage: string;
		errorStatus: number;
		stopDetails?: AssistantMessage["stopDetails"];
		provider?: string;
		modelId?: string;
	}>([
		{
			label: "pure cyber_policy",
			errorMessage:
				"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
			errorStatus: 403,
		},
		{
			label: "pure content_filter",
			errorMessage: "Provider returned error finish_reason: content_filter",
			errorStatus: 403,
		},
		{
			label: "stopDetails content_filter without content_filter in errorMessage",
			errorMessage: "429 Too many requests",
			errorStatus: 429,
			stopDetails: { type: "content_filter", category: "SAFETY" },
		},
		{
			label: "mixed 429 quota + cyber_policy",
			errorMessage: "429 You have hit your ChatGPT usage limit (usage_limit_reached, code=cyber_policy)",
			errorStatus: 429,
		},
		{
			label: "mixed Codex model entitlement + cyber_policy",
			errorMessage:
				"The 'gpt-daybreak-blue-latest' model is not supported when using Codex with a ChatGPT account. (code=cyber_policy)",
			errorStatus: 403,
			provider: "openai-codex",
			modelId: "gpt-daybreak-blue-latest",
		},
		{
			label: "mixed Codex model entitlement + stopDetails content_filter",
			errorMessage:
				"The 'gpt-daybreak-blue-latest' model is not supported when using Codex with a ChatGPT account. (code=invalid_request_error)",
			errorStatus: 403,
			stopDetails: { type: "content_filter" },
			provider: "openai-codex",
			modelId: "gpt-daybreak-blue-latest",
		},
	])(
		"does not rotate credentials or probe siblings on safety or content-filter refusals ($label)",
		async ({ errorMessage, errorStatus, stopDetails, provider = "test-provider", modelId = "test-model" }) => {
			const keys: unknown[] = [];
			const eventTypes: string[] = [];
			const contexts: ApiKeyResolveContext[] = [];
			const pool = ["credential-A", "credential-B", "credential-C", "credential-D"];
			let hasSiblingCalls = 0;
			let nextSibling = 0;
			const testModel: Model<Api> = { ...model(), provider, id: modelId };
			registerCustomApi(
				API,
				(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
					pushKey(keys, options);
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						if (options?.apiKey !== "credential-A") {
							ok(stream);
							return;
						}
						const errMsg = {
							...assistantError(errorMessage, errorStatus),
							provider,
							model: modelId,
							...(stopDetails ? { stopDetails } : {}),
						};
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: errMsg,
						});
					});
					return stream;
				},
				SOURCE_ID,
			);

			const stream = streamSimple(testModel, context, {
				hasSiblingCredential: () => {
					hasSiblingCalls += 1;
					return true;
				},
				apiKey: async ctx => {
					contexts.push(ctx);
					return ctx.error === undefined ? pool[0] : pool[++nextSibling];
				},
			});
			for await (const event of stream) {
				eventTypes.push(event.type);
			}

			const result = await stream.result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe(errorMessage);
			expect(keys).toEqual(["credential-A"]);
			expect(contexts.map(ctx => ctx.lastChance)).toEqual([false]);
			expect(hasSiblingCalls).toBe(0);
			expect(eventTypes).toEqual(["start", "error"]);
		},
	);

	it("rotates through every distinct sibling on Codex ChatGPT model entitlement denials", async () => {
		const keys: unknown[] = [];
		const eventTypes: string[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const pool = ["credential-A", "credential-B", "credential-C", "credential-D"];
		const codexModel: Model<Api> = { ...model(), provider: "openai-codex", id: "gpt-daybreak-blue-latest" };
		const errorMessage =
			"The 'gpt-daybreak-blue-latest' model is not supported when using Codex with a ChatGPT account. (code=invalid_request_error)";
		let nextSibling = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (options?.apiKey === "credential-D") {
						ok(stream);
						return;
					}
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError(errorMessage, 400),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(codexModel, context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? pool[0] : pool[++nextSibling];
			},
		});
		for await (const event of stream) {
			eventTypes.push(event.type);
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(pool);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false, true, true, true]);
		expect(eventTypes).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
	});

	it("stops replay-safe usage rotation when the resolver cycles to an attempted credential", async () => {
		const keys: unknown[] = [];
		const resolved = ["credential-A", "credential-B", "credential-A"];
		let resolveIndex = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError("You have hit your ChatGPT usage limit (pro plan). Try again later.", 429),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async () => resolved[resolveIndex++],
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).stopReason).toBe("error");
		expect(keys).toEqual(["credential-A", "credential-B"]);
	});

	it("rotates before emitting content for quota and billing-cap payloads", async () => {
		const payloads: Array<{ message: string; status?: number }> = [
			{ message: "429", status: 429 },
			{ message: '{"error":{"code":"insufficient_quota","message":"quota exhausted"}}' },
			{ message: '{"error":{"code":"usage_limit_exceeded","message":"usage limit exceeded"}}' },
			{ message: '{"error":{"code":"usage_limit_reached","message":"usage limit reached"}}' },
			{ message: "Upstream request failed: Insufficient account funds", status: 402 },
		];
		let activePayload = payloads[0]!;
		let keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (options?.apiKey === "credential-B") {
						ok(stream);
						return;
					}
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError(activePayload.message, activePayload.status),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		for (const payload of payloads) {
			activePayload = payload;
			keys = [];
			const eventTypes: string[] = [];
			const retryContexts: ApiKeyResolveContext[] = [];
			const stream = streamSimple(model(), context, {
				apiKey: async ctx => {
					if (ctx.error !== undefined) retryContexts.push(ctx);
					return ctx.error === undefined ? "credential-A" : ctx.lastChance ? "credential-B" : "credential-A";
				},
			});
			for await (const event of stream) {
				eventTypes.push(event.type);
			}

			expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
			expect(keys).toEqual(["credential-A", "credential-B"]);
			expect(eventTypes).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
			expect(retryContexts.map(ctx => ctx.lastChance)).toEqual([true]);
		}
	});

	it("does not rotate or refresh on informative transient 429 bodies", async () => {
		const transient429Bodies = [
			"Cloud Code Assist API error (429): Too many requests",
			"Please retry in 5s",
			"Service overloaded 529",
		];
		let active = transient429Bodies[0]!;
		const keys: unknown[] = [];
		const retryResolves: ApiKeyResolveContext[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError(active, 429),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		for (const body of transient429Bodies) {
			active = body;
			keys.length = 0;
			retryResolves.length = 0;
			// Each body is its own scenario: the previous body's "retry in 5s" would
			// otherwise hold credential-A's adaptive gate for real seconds.
			adaptiveConcurrency.reset();
			const eventTypes: string[] = [];
			const stream = streamSimple(model(), context, {
				apiKey: async ctx => {
					if (ctx.error !== undefined) retryResolves.push(ctx);
					return ctx.error === undefined ? "credential-A" : "credential-B";
				},
			});

			for await (const event of stream) {
				eventTypes.push(event.type);
			}
			const result = await stream.result();

			// The provider's own retry/backoff layer owns these — the auth
			// retry loop must NOT capture, refresh, or burn a sibling.
			expect(retryResolves).toEqual([]);
			expect(keys).toEqual(["credential-A"]);
			expect(eventTypes).toEqual(["start", "error"]);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain(body);
		}
	});

	it("rotates on short Google account capacity exhaustion before content", async () => {
		const keys: unknown[] = [];
		const retryContexts: ApiKeyResolveContext[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (options?.apiKey === "next-key") {
						ok(stream);
						return;
					}
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError(GOOGLE_CAPACITY_EXHAUSTED_MESSAGE, 429),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				if (ctx.error !== undefined) retryContexts.push(ctx);
				return ctx.error === undefined ? "old-key" : ctx.lastChance ? "next-key" : "old-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "next-key"]);
		expect(retryContexts.map(ctx => ({ lastChance: ctx.lastChance, hasError: ctx.error !== undefined }))).toEqual([
			{ lastChance: true, hasError: true },
		]);
		const retryError = retryContexts[0]?.error;
		if (!(retryError instanceof Error)) throw new Error("Expected credential retry error");
		expect(retryError.message).toContain("exhausted your capacity");
	});

	it("returns the adaptive gate slot of a stream that fails after its first bytes", async () => {
		adaptiveConcurrency.reset();
		const failure = {
			...assistantError("500 upstream reset", 500),
			content: [{ type: "text" as const, text: "par" }],
		};
		registerCustomApi(
			API,
			() => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: "par",
						partial: { ...failure, stopReason: "stop" },
					});
					stream.push({ type: "error", reason: "error", error: failure });
				});
				return stream;
			},
			SOURCE_ID,
		);
		for (const options of [
			{ apiKey: "gate-key" },
			{ apiKey: "gate-key", maxInFlightRequests: { "test-provider": 2 } },
		]) {
			const stream = streamSimple(model(), context, options as SimpleStreamOptions);
			const types: string[] = [];
			for await (const event of stream) types.push(event.type);
			expect(types).toContain("text_delta");
			expect((await stream.result()).stopReason).toBe("error");
			await Bun.sleep(1);
			expect(adaptiveConcurrency.snapshot("test-provider")).toMatchObject({ inFlight: 0, queued: 0 });
		}
	});

	it("surfaces the original error when the resolver declines every retry", async () => {
		const keys: unknown[] = [];
		const original = usageLimitError();
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(original));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			// Decline all retries: no sibling credential to rotate to.
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : undefined),
		});

		let caught: unknown;
		try {
			for await (const _event of stream) {
				// drain
			}
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(original);
		expect(keys).toEqual(["old-key"]);
	});

	it("fails the stream when the initial resolve yields no key", async () => {
		let attempts = 0;
		registerCustomApi(
			API,
			() => {
				attempts += 1;
				return new AssistantMessageEventStream();
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, { apiKey: async () => undefined });

		let caught: unknown;
		try {
			for await (const _event of stream) {
				// drain
			}
		} catch (error) {
			caught = error;
		}

		expect((caught as Error).message).toMatch(/No API key for provider/);
		expect(attempts).toBe(0);
	});
});

describe("streamSimple rotate on first 429 with AuthStorage sibling credentials", () => {
	const storages: AuthStorage[] = [];

	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
		vi.restoreAllMocks();
		setUnpausedProviders([]);
	});

	function makeAuthStorage(rows: StoredAuthCredential[]): AuthStorage {
		const currentRows = [...rows];
		const cache = new Map<string, { value: string; expiresAtSec: number }>();
		const store: AuthCredentialStore = {
			close() {},
			listAuthCredentials: provider =>
				currentRows.filter(row => provider === undefined || row.provider === provider),
			updateAuthCredential() {},
			async deleteAuthCredential() {
				return false;
			},
			tryDisableAuthCredentialIfMatches: () => false,
			replaceAuthCredentials: async () => currentRows,
			upsertAuthCredential: async () => currentRows,
			async deleteAuthCredentials() {},
			getCache(key) {
				const entry = cache.get(key);
				return entry && entry.expiresAtSec * 1000 > Date.now() ? entry.value : null;
			},
			setCache(key, value, expiresAtSec) {
				cache.set(key, { value, expiresAtSec });
			},
			cleanExpiredCache() {},
		};
		const storage = new AuthStorage(store, {
			configValueResolver: async value => value,
		});
		storages.push(storage);
		return storage;
	}

	function anthropicSseSuccess(text = "ok"): Response {
		const body = [
			'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
			'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
			`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
			'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
			'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
			'event: message_stop\ndata: {"type":"message_stop"}\n\n',
		].join("");
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}

	function codexToken(accountId: string): string {
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
			"utf8",
		).toBase64();
		return `aaa.${payload}.bbb`;
	}

	function codexSseSuccess(text = "ok"): Response {
		const body = `${[
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}

	function geminiCliSseSuccess(text = "ok"): Response {
		return new Response(
			`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] } })}\n\n`,
			{
				status: 200,
				headers: { "content-type": "text/event-stream" },
			},
		);
	}

	it("rotates Anthropic on the first 429 when a sibling exists, and preserves retry counts without a sibling, on 529, or when the sibling is blocked for this model", async () => {
		const anthropicModel: Model<"anthropic-messages"> = buildModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		});
		const rateLimit429 = () =>
			new Response('{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}', {
				status: 429,
				headers: { "retry-after-ms": "2000" },
			});
		const overloaded529 = () =>
			new Response('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', {
				status: 529,
				headers: { "retry-after-ms": "2000" },
			});

		// 1. 429 with a usable sibling -> 1 attempt on cred A, then immediate rotation to cred B with no sleep >= 1s
		const storageWithSibling = makeAuthStorage([
			{
				id: 1,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-api03-cred-a" },
				disabledCause: null,
			},
			{
				id: 2,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-api03-cred-b" },
				disabledCause: null,
			},
		]);
		await storageWithSibling.credentials.reload();
		const seenSiblingKeys: string[] = [];
		const siblingWaits: number[] = [];
		const siblingFetch: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				const key = headers.get("x-api-key") ?? headers.get("authorization") ?? "";
				seenSiblingKeys.push(key);
				if (seenSiblingKeys.length === 1) return rateLimit429();
				return anthropicSseSuccess("from-sibling");
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const siblingResult = await streamSimple(anthropicModel, context, {
			sessionId: "sess-anth-sibling",
			apiKey: storageWithSibling.keys.resolver("anthropic", {
				sessionId: "sess-anth-sibling",
				modelId: anthropicModel.id,
				baseUrl: anthropicModel.baseUrl,
			}),
			fetch: siblingFetch,
			providerRetryWait: async delayMs => {
				siblingWaits.push(delayMs);
			},
		}).result();
		expect(siblingResult.errorMessage).toBeUndefined();
		expect(siblingResult.stopReason).toBe("stop");
		expect([...seenSiblingKeys].sort()).toEqual(["sk-ant-api03-cred-a", "sk-ant-api03-cred-b"]);
		expect(siblingWaits.every(ms => ms < 1_000)).toBe(true);
		expect(siblingWaits).toHaveLength(0);

		// 2. 429 without a sibling -> old retry count (1 initial + 10 retries = 11 attempts)
		const storageNoSibling = makeAuthStorage([
			{
				id: 1,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-api03-only" },
				disabledCause: null,
			},
		]);
		await storageNoSibling.credentials.reload();
		let noSiblingAttempts = 0;
		const noSiblingWaits: number[] = [];
		const noSiblingFetch: FetchImpl = Object.assign(
			async () => {
				noSiblingAttempts += 1;
				return rateLimit429();
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const noSiblingResult = await streamSimple(anthropicModel, context, {
			sessionId: "sess-anth-single",
			apiKey: storageNoSibling.keys.resolver("anthropic", {
				sessionId: "sess-anth-single",
				modelId: anthropicModel.id,
				baseUrl: anthropicModel.baseUrl,
			}),
			fetch: noSiblingFetch,
			providerRetryWait: async delayMs => {
				noSiblingWaits.push(delayMs);
			},
		}).result();
		expect(noSiblingResult.stopReason).toBe("error");
		expect(noSiblingAttempts).toBe(11);
		expect(noSiblingWaits).toHaveLength(10);

		// 3. 529 with a sibling -> unchanged retry count (11 attempts on same account)
		const storage529 = makeAuthStorage([
			{
				id: 1,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-api03-cred-a" },
				disabledCause: null,
			},
			{
				id: 2,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-api03-cred-b" },
				disabledCause: null,
			},
		]);
		await storage529.credentials.reload();
		const seen529Keys: string[] = [];
		const waits529: number[] = [];
		const fetch529: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				seen529Keys.push(headers.get("x-api-key") ?? "");
				return overloaded529();
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const result529 = await streamSimple(anthropicModel, context, {
			sessionId: "sess-anth-529",
			apiKey: storage529.keys.resolver("anthropic", {
				sessionId: "sess-anth-529",
				modelId: anthropicModel.id,
				baseUrl: anthropicModel.baseUrl,
			}),
			fetch: fetch529,
			providerRetryWait: async delayMs => {
				waits529.push(delayMs);
			},
		}).result();
		expect(result529.stopReason).toBe("error");
		expect(seen529Keys).toHaveLength(11);
		expect(seen529Keys.every(key => key === seen529Keys[0])).toBe(true);
		expect(waits529).toHaveLength(10);

		// 4. A sibling blocked for this model -> treated as no sibling (11 attempts, no rotation)
		const fableModel: Model<"anthropic-messages"> = buildModel({
			id: "claude-fable-5",
			name: "Claude Fable 5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		});
		const storageBlockedSibling = makeAuthStorage([
			{
				id: 1,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-api03-cred-a" },
				disabledCause: null,
			},
			{
				id: 2,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-api03-cred-b" },
				disabledCause: null,
			},
		]);
		await storageBlockedSibling.credentials.reload();
		await storageBlockedSibling.limits.markReached("anthropic", "other-session", {
			credentialId: 2,
			modelId: fableModel.id,
			retryAfterMs: 60_000,
		});
		const seenBlockedKeys: string[] = [];
		const blockedWaits: number[] = [];
		const blockedFetch: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				seenBlockedKeys.push(headers.get("x-api-key") ?? "");
				return rateLimit429();
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const blockedResult = await streamSimple(fableModel, context, {
			sessionId: "sess-anth-blocked-sibling",
			apiKey: storageBlockedSibling.keys.resolver("anthropic", {
				sessionId: "sess-anth-blocked-sibling",
				modelId: fableModel.id,
				baseUrl: fableModel.baseUrl,
			}),
			fetch: blockedFetch,
			providerRetryWait: async delayMs => {
				blockedWaits.push(delayMs);
			},
		}).result();
		expect(blockedResult.stopReason).toBe("error");
		expect(seenBlockedKeys).toHaveLength(11);
		expect(seenBlockedKeys.every(key => key === "sk-ant-api03-cred-a")).toBe(true);
		expect(blockedWaits).toHaveLength(10);
	});

	it("rotates OpenAI Codex and Google Gemini CLI / Antigravity on the first 429 with a sibling, preserving no-sibling, 529, and model-blocked sibling retry counts", async () => {
		const schedulerWaits: number[] = [];
		vi.spyOn(scheduler, "wait").mockImplementation((async (delayMs: number) => {
			schedulerWaits.push(delayMs);
		}) as typeof scheduler.wait);

		const codexModel: Model<"openai-codex-responses"> = buildModel({
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.example/backend-api",
			reasoning: false,
			preferWebsockets: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		});
		const tokenA = codexToken("acc_a");
		const tokenB = codexToken("acc_b");
		const codexStorage = makeAuthStorage([
			{
				id: 1,
				provider: "openai-codex",
				credential: {
					type: "oauth",
					access: tokenA,
					refresh: "ref-a",
					expires: Date.now() + 3_600_000,
					accountId: "acc_a",
				},
				disabledCause: null,
			},
			{
				id: 2,
				provider: "openai-codex",
				credential: {
					type: "oauth",
					access: tokenB,
					refresh: "ref-b",
					expires: Date.now() + 3_600_000,
					accountId: "acc_b",
				},
				disabledCause: null,
			},
		]);
		await codexStorage.credentials.reload();
		const seenCodexAccounts: string[] = [];
		const codexSiblingFetch: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				seenCodexAccounts.push(headers.get("chatgpt-account-id") ?? "");
				if (seenCodexAccounts.length === 1) {
					return new Response('{"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}', {
						status: 429,
						headers: { "retry-after": "2" },
					});
				}
				return codexSseSuccess("codex-ok");
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		schedulerWaits.length = 0;
		const codexSiblingResult = await streamSimple(codexModel, context, {
			sessionId: "sess-codex-sibling",
			preferWebsockets: false,
			apiKey: codexStorage.keys.resolver("openai-codex", {
				sessionId: "sess-codex-sibling",
				modelId: codexModel.id,
				baseUrl: codexModel.baseUrl,
			}),
			fetch: codexSiblingFetch,
		}).result();
		expect(codexSiblingResult.stopReason).toBe("stop");
		expect(seenCodexAccounts).toEqual(["acc_a", "acc_b"]);
		expect(schedulerWaits.every(ms => ms < 1_000)).toBe(true);
		expect(schedulerWaits).toHaveLength(0);

		// Codex 429 with sibling blocked for this model -> treated as no sibling (6 attempts = 1 + 5 retries)
		await codexStorage.limits.markReached("openai-codex", "other-session", {
			credentialId: 2,
			modelId: codexModel.id,
			retryAfterMs: 60_000,
		});
		let codexBlockedAttempts = 0;
		const codexBlockedFetch: FetchImpl = Object.assign(
			async () => {
				codexBlockedAttempts += 1;
				return new Response('{"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}', {
					status: 429,
					headers: { "retry-after": "2" },
				});
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const codexBlockedResult = await streamSimple(codexModel, context, {
			sessionId: "sess-codex-blocked",
			preferWebsockets: false,
			apiKey: codexStorage.keys.resolver("openai-codex", {
				sessionId: "sess-codex-blocked",
				modelId: codexModel.id,
				baseUrl: codexModel.baseUrl,
			}),
			fetch: codexBlockedFetch,
		}).result();
		expect(codexBlockedResult.stopReason).toBe("error");
		expect(codexBlockedAttempts).toBe(6);

		// Google Gemini CLI 429 with a sibling -> 1 attempt on cred A, then immediate rotation to cred B
		const geminiCliModel: Model<"google-gemini-cli"> = buildModel({
			id: "gemini-2.5-flash",
			name: "Gemini 2.5 Flash",
			api: "google-gemini-cli",
			provider: "google-gemini-cli",
			baseUrl: "https://cloudcode-pa.googleapis.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		});
		const geminiRotateStorage = makeAuthStorage([
			{
				id: 1,
				provider: "google-gemini-cli",
				credential: {
					type: "oauth",
					access: "gcli-rot-a",
					refresh: "gcli-ref-a",
					expires: Date.now() + 3_600_000,
					projectId: "proj-a",
				},
				disabledCause: null,
			},
			{
				id: 2,
				provider: "google-gemini-cli",
				credential: {
					type: "oauth",
					access: "gcli-rot-b",
					refresh: "gcli-ref-b",
					expires: Date.now() + 3_600_000,
					projectId: "proj-b",
				},
				disabledCause: null,
			},
		]);
		await geminiRotateStorage.credentials.reload();
		const seenGcliTokens: string[] = [];
		const gcliSiblingFetch: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				seenGcliTokens.push(headers.get("authorization") ?? "");
				if (seenGcliTokens.length === 1) {
					return new Response("Too many requests", {
						status: 429,
						headers: { "retry-after": "2" },
					});
				}
				return geminiCliSseSuccess("gcli-ok");
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		schedulerWaits.length = 0;
		const gcliSiblingResult = await streamSimple(geminiCliModel, context, {
			sessionId: "sess-gcli-sibling",
			apiKey: geminiRotateStorage.keys.resolver("google-gemini-cli", {
				sessionId: "sess-gcli-sibling",
				modelId: geminiCliModel.id,
				baseUrl: geminiCliModel.baseUrl,
			}),
			fetch: gcliSiblingFetch,
		}).result();
		expect(gcliSiblingResult.stopReason).toBe("stop");
		expect([...seenGcliTokens].sort()).toEqual(["Bearer gcli-rot-a", "Bearer gcli-rot-b"]);
		expect(schedulerWaits).toHaveLength(0);

		// Negative assertion: Google Antigravity remains exempt from automatic sibling rotation on 429 (C-TOS-1)
		// Upstream pauses google-antigravity by default (#18341). The exemption matters only once an
		// operator turns it back on through `auth.unpausedProviders`, so assert it on that path.
		setUnpausedProviders(["google-antigravity"]);
		const antigravityModel: Model<"google-gemini-cli"> = buildModel({
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
			api: "google-gemini-cli",
			provider: "google-antigravity",
			baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		});
		const antigravityStorage = makeAuthStorage([
			{
				id: 1,
				provider: "google-antigravity",
				credential: {
					type: "oauth",
					access: "ag-token-a",
					refresh: "ag-ref-a",
					expires: Date.now() + 3_600_000,
					projectId: "proj-a",
					email: "a@example.com",
				},
				disabledCause: null,
			},
			{
				id: 2,
				provider: "google-antigravity",
				credential: {
					type: "oauth",
					access: "ag-token-b",
					refresh: "ag-ref-b",
					expires: Date.now() + 3_600_000,
					projectId: "proj-b",
					email: "b@example.com",
				},
				disabledCause: null,
			},
		]);
		await antigravityStorage.credentials.reload();
		expect(
			await antigravityStorage.limits.hasSibling("google-antigravity", "sess-ag-exempt", {
				modelId: antigravityModel.id,
				baseUrl: antigravityModel.baseUrl,
			}),
		).toBe(false);
		const seenAgTokens: string[] = [];
		const agFetch: FetchImpl = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				if (!String(input).includes("streamGenerateContent")) {
					return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
				}
				const headers = new Headers(init?.headers);
				seenAgTokens.push(headers.get("authorization") ?? "");
				return new Response("Too many requests", {
					status: 429,
					headers: { "retry-after": "2" },
				});
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const agResult = await streamSimple(antigravityModel, context, {
			sessionId: "sess-ag-exempt",
			apiKey: antigravityStorage.keys.resolver("google-antigravity", {
				sessionId: "sess-ag-exempt",
				modelId: antigravityModel.id,
				baseUrl: antigravityModel.baseUrl,
			}),
			fetch: agFetch,
		}).result();
		expect(agResult.stopReason).toBe("error");
		expect(new Set(seenAgTokens).size).toBe(1);
		const geminiSingleStorage = makeAuthStorage([
			{
				id: 1,
				provider: "google-gemini-cli",
				credential: {
					type: "oauth",
					access: "gcli-token-only",
					refresh: "gcli-ref",
					expires: Date.now() + 3_600_000,
					projectId: "proj-only",
				},
				disabledCause: null,
			},
		]);
		await geminiSingleStorage.credentials.reload();
		let geminiNoSiblingAttempts = 0;
		const geminiNoSiblingFetch: FetchImpl = Object.assign(
			async () => {
				geminiNoSiblingAttempts += 1;
				return new Response("Too many requests", {
					status: 429,
					headers: { "retry-after": "2" },
				});
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const geminiNoSiblingResult = await streamSimple(geminiCliModel, context, {
			sessionId: "sess-gcli-single",
			apiKey: geminiSingleStorage.keys.resolver("google-gemini-cli", {
				sessionId: "sess-gcli-single",
				modelId: geminiCliModel.id,
				baseUrl: geminiCliModel.baseUrl,
			}),
			fetch: geminiNoSiblingFetch,
		}).result();
		expect(geminiNoSiblingResult.stopReason).toBe("error");
		expect(geminiNoSiblingAttempts).toBe(4);
		const geminiSiblingStorage = makeAuthStorage([
			{
				id: 1,
				provider: "google-gemini-cli",
				credential: {
					type: "oauth",
					access: "gcli-token-a",
					refresh: "gcli-ref-a",
					expires: Date.now() + 3_600_000,
					projectId: "proj-a",
				},
				disabledCause: null,
			},
			{
				id: 2,
				provider: "google-gemini-cli",
				credential: {
					type: "oauth",
					access: "gcli-token-b",
					refresh: "gcli-ref-b",
					expires: Date.now() + 3_600_000,
					projectId: "proj-b",
				},
				disabledCause: null,
			},
		]);
		await geminiSiblingStorage.credentials.reload();
		let gemini529Attempts = 0;
		const gemini529Fetch: FetchImpl = Object.assign(
			async () => {
				gemini529Attempts += 1;
				return new Response("Service overloaded", {
					status: 529,
					headers: { "retry-after": "2" },
				});
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const gemini529Result = await streamSimple(geminiCliModel, context, {
			sessionId: "sess-gcli-529",
			apiKey: geminiSiblingStorage.keys.resolver("google-gemini-cli", {
				sessionId: "sess-gcli-529",
				modelId: geminiCliModel.id,
				baseUrl: geminiCliModel.baseUrl,
			}),
			fetch: gemini529Fetch,
		}).result();
		expect(gemini529Result.stopReason).toBe("error");
		expect(gemini529Attempts).toBe(4);

		// 429 carrying safety refusal (cyber_policy / content_filter) across Anthropic, Codex, and Gemini CLI ->
		// 1 attempt, zero sibling probes, zero rotations, zero markReached calls
		const anthropicSafetyModel: Model<"anthropic-messages"> = buildModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		});
		const anthropicSafetyStorage = makeAuthStorage([
			{
				id: 1,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-safety-a" },
				disabledCause: null,
			},
			{
				id: 2,
				provider: "anthropic",
				credential: { type: "api_key", key: "sk-ant-safety-b" },
				disabledCause: null,
			},
		]);
		await anthropicSafetyStorage.credentials.reload();
		const anthHasSiblingSpy = vi.spyOn(anthropicSafetyStorage.limits, "hasSibling");
		const anthRotateSpy = vi.spyOn(anthropicSafetyStorage.limits, "rotate");
		const anthMarkSpy = vi.spyOn(anthropicSafetyStorage.limits, "markReached");
		let anthSafetyAttempts = 0;
		const anthSafetyFetch: FetchImpl = Object.assign(
			async () => {
				anthSafetyAttempts += 1;
				return new Response(
					'{"type":"error","error":{"type":"rate_limit_error","message":"Blocked by content_filter (code=cyber_policy)"}}',
					{ status: 429, headers: { "retry-after-ms": "1000" } },
				);
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const anthSafetyResult = await streamSimple(anthropicSafetyModel, context, {
			sessionId: "sess-anth-429-safety",
			apiKey: anthropicSafetyStorage.keys.resolver("anthropic", {
				sessionId: "sess-anth-429-safety",
				modelId: anthropicSafetyModel.id,
				baseUrl: anthropicSafetyModel.baseUrl,
			}),
			fetch: anthSafetyFetch,
		}).result();
		expect(anthSafetyResult.stopReason).toBe("error");
		expect(anthSafetyAttempts).toBe(1);
		expect(anthHasSiblingSpy).not.toHaveBeenCalled();
		expect(anthRotateSpy).not.toHaveBeenCalled();
		expect(anthMarkSpy).not.toHaveBeenCalled();

		const codexSafetyStorage = makeAuthStorage([
			{
				id: 1,
				provider: "openai-codex",
				credential: {
					type: "oauth",
					access: tokenA,
					refresh: "ref-a",
					expires: Date.now() + 3_600_000,
					accountId: "acc_a",
				},
				disabledCause: null,
			},
			{
				id: 2,
				provider: "openai-codex",
				credential: {
					type: "oauth",
					access: tokenB,
					refresh: "ref-b",
					expires: Date.now() + 3_600_000,
					accountId: "acc_b",
				},
				disabledCause: null,
			},
		]);
		await codexSafetyStorage.credentials.reload();
		const codexHasSiblingSpy = vi.spyOn(codexSafetyStorage.limits, "hasSibling");
		const codexRotateSpy = vi.spyOn(codexSafetyStorage.limits, "rotate");
		const codexMarkSpy = vi.spyOn(codexSafetyStorage.limits, "markReached");
		let codexSafetyAttempts = 0;
		const codexSafetyFetch: FetchImpl = Object.assign(
			async () => {
				codexSafetyAttempts += 1;
				return new Response(
					'{"error":{"code":"cyber_policy","message":"Too many requests: flagged by cyber_policy"}}',
					{ status: 429, headers: { "retry-after": "2" } },
				);
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const codexSafetyResult = await streamSimple(codexModel, context, {
			sessionId: "sess-codex-429-safety",
			preferWebsockets: false,
			apiKey: codexSafetyStorage.keys.resolver("openai-codex", {
				sessionId: "sess-codex-429-safety",
				modelId: codexModel.id,
				baseUrl: codexModel.baseUrl,
			}),
			fetch: codexSafetyFetch,
		}).result();
		expect(codexSafetyResult.stopReason).toBe("error");
		expect(codexSafetyAttempts).toBe(1);
		expect(codexHasSiblingSpy).not.toHaveBeenCalled();
		expect(codexRotateSpy).not.toHaveBeenCalled();
		expect(codexMarkSpy).not.toHaveBeenCalled();

		const gcliHasSiblingSpy = vi.spyOn(geminiSiblingStorage.limits, "hasSibling");
		const gcliRotateSpy = vi.spyOn(geminiSiblingStorage.limits, "rotate");
		const gcliMarkSpy = vi.spyOn(geminiSiblingStorage.limits, "markReached");
		let gcliSafetyAttempts = 0;
		const gcliSafetyFetch: FetchImpl = Object.assign(
			async () => {
				gcliSafetyAttempts += 1;
				return new Response("Too many requests: blocked by content filters (code=cyber_policy)", {
					status: 429,
					headers: { "retry-after": "2" },
				});
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		const gcliSafetyResult = await streamSimple(geminiCliModel, context, {
			sessionId: "sess-gcli-429-safety",
			apiKey: geminiSiblingStorage.keys.resolver("google-gemini-cli", {
				sessionId: "sess-gcli-429-safety",
				modelId: geminiCliModel.id,
				baseUrl: geminiCliModel.baseUrl,
			}),
			fetch: gcliSafetyFetch,
		}).result();
		expect(gcliSafetyResult.stopReason).toBe("error");
		expect(gcliSafetyAttempts).toBe(1);
		expect(gcliHasSiblingSpy).not.toHaveBeenCalled();
		expect(gcliRotateSpy).not.toHaveBeenCalled();
		expect(gcliMarkSpy).not.toHaveBeenCalled();
	});
});
