import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, FetchImpl, Message, Model, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, requireSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { mistralModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

function mistralModel(id: string): Model<"openai-completions"> {
	const seed = seedModels<"openai-completions">("mistral").find(model => model.id === id);
	if (!seed) throw new Error(`Missing Mistral seed: ${id}`);
	return buildModel(seed);
}

const user = { role: "user" as const, content: "Read the file.", timestamp: 0 };
const context: Context = { messages: [user] };

function chunk(model: Model<"openai-completions">, delta: Record<string, unknown>, finish_reason?: string): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-mistral-fixture",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta, finish_reason }],
	})}\n\n`;
}

async function payload(
	model: Model<"openai-completions">,
	reasoning?: Effort,
	disableReasoning?: boolean,
	maxTokens: number | null = 64,
	request: Context = context,
) {
	let body: Record<string, unknown> | undefined;
	const fetchMock: FetchImpl = async (input, init) => {
		expect(input instanceof Request ? input.url : String(input)).toBe("https://api.mistral.ai/v1/chat/completions");
		body = JSON.parse(String(init?.body));
		return new Response(`${chunk(model, { content: "OK" }, "stop")}data: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const response = await streamOpenAICompletions(model, request, {
		apiKey: "fixture-key",
		fetch: fetchMock,
		reasoning,
		disableReasoning,
		maxTokens: maxTokens ?? undefined,
	}).result();
	expect(response.stopReason).not.toBe("error");
	if (!body) throw new Error("Mistral request not captured");
	return body;
}

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6N6kAAAAASUVORK5CYII=";
const imageContext: Context = {
	messages: [
		{
			role: "user",
			timestamp: 0,
			content: [
				{ type: "text", text: "Inspect this image." },
				{ type: "image", mimeType: "image/png", data: PIXEL_PNG },
			],
		},
	],
};

describe("Mistral model-specific wire efforts", () => {
	for (const id of ["mistral-large-4-0", "mistral-large-4", "mistral-large-latest"]) {
		it(`${id} exposes only low/medium/high and never serializes an invalid max`, async () => {
			const model = mistralModel(id);
			expect(model.thinking).toMatchObject({
				efforts: [Effort.Low, Effort.Medium, Effort.High],
				defaultLevel: Effort.High,
				requiresEffort: true,
			});
			for (const effort of [Effort.Low, Effort.Medium, Effort.High]) {
				expect((await payload(model, effort)).reasoning_effort).toBe(effort);
			}
			for (const effort of [Effort.Minimal, Effort.XHigh, Effort.Max]) {
				expect(() => requireSupportedEffort(model, effort)).toThrow("not supported");
				const clamped = clampThinkingLevelForModel(model, effort);
				// Raw SDK callers bypass selection validation; the wire still uses
				// the same legal client clamp, never a made-up vendor tier.
				expect((await payload(model, effort)).reasoning_effort).toBe(clamped);
			}
			// There is no Large 4 off state: a force-disable request is low,
			// which still reasons, rather than the invalid wire value `none`.
			expect((await payload(model, undefined, true)).reasoning_effort).toBe("low");
		});
	}

	for (const id of [
		"mistral-small-2603",
		"mistral-small-latest",
		"mistral-medium-3-5",
		"mistral-medium-3",
		"mistral-medium-latest",
	]) {
		it(`${id} sends high when enabled and explicit none when disabled`, async () => {
			const model = mistralModel(id);
			expect(model.thinking?.efforts).toEqual([Effort.High]);
			expect(model.thinking?.requiresEffort).not.toBe(true);
			expect((await payload(model, Effort.High)).reasoning_effort).toBe("high");
			expect((await payload(model, undefined, true)).reasoning_effort).toBe("none");
			for (const effort of [Effort.Minimal, Effort.Low, Effort.Medium, Effort.XHigh, Effort.Max]) {
				expect((await payload(model, effort)).reasoning_effort).toBe("high");
			}
		});
	}

	for (const id of ["zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-5", "zai-glm-latest"]) {
		it(`${id} preserves low/high/max, defaults to max, rounds unserved tiers up and cannot send none`, async () => {
			const model = mistralModel(id);
			expect(model.thinking).toMatchObject({
				efforts: [Effort.Low, Effort.High, Effort.Max],
				defaultLevel: Effort.Max,
				requiresEffort: true,
			});
			for (const effort of [Effort.Low, Effort.High, Effort.Max]) {
				const body = await payload(model, effort);
				expect(body.reasoning_effort).toBe(effort);
				expect(body).not.toHaveProperty("thinking");
			}
			expect((await payload(model, model.thinking?.defaultLevel)).reasoning_effort).toBe("max");
			// Never silently weaker than requested on the wire: medium runs high, xhigh runs max.
			// (Selection-time clamping follows the global round-down contract of
			// clampThinkingLevelForModel; the wire map owns unserved direct requests.)
			for (const [requested, served] of [
				[Effort.Minimal, Effort.Low],
				[Effort.Medium, Effort.High],
				[Effort.XHigh, Effort.Max],
			] as const) {
				expect((await payload(model, requested)).reasoning_effort).toBe(served);
			}
			expect((await payload(model, undefined, true)).reasoning_effort).toBe("low");
		});
	}

	it("DeepSeek V4.1 Flash can explicitly disable its directly probed reasoning", async () => {
		const model = mistralModel("deepseek-v4-1-flash-1017");
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.thinking?.requiresEffort).not.toBe(true);
		for (const effort of [Effort.Low, Effort.High, Effort.Max]) {
			expect((await payload(model, effort)).reasoning_effort).toBe(effort);
		}
		expect((await payload(model, undefined, true)).reasoning_effort).toBe("none");
	});

	it("still-listed GLM 5.2 and its alias use probed low/high/max plus an explicit none off state", async () => {
		const options = mistralModelManagerOptions({
			apiKey: "fixture-key",
			fetch: async () =>
				Response.json({
					data: ["glm-5-2", "zai-glm-5-2"].map(id => ({
						id,
						name: "glm-5-2",
						aliases: ["zai-glm-5-2"],
						max_context_length: 1048576,
						capabilities: { completion_chat: true, function_calling: true, reasoning: true, vision: false },
					})),
				}),
		});
		const specs = await options.fetchDynamicModels?.();
		if (!specs) throw new Error("GLM 5.2 rows not discovered");
		expect(specs).toHaveLength(2);
		for (const spec of specs) {
			if (spec.api !== "openai-completions") throw new Error(`Unexpected GLM API: ${spec.api}`);
			const model = buildModel({ ...spec, api: "openai-completions" }) as Model<"openai-completions">;
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
			for (const effort of [Effort.Low, Effort.High, Effort.Max]) {
				expect((await payload(model, effort)).reasoning_effort).toBe(effort);
			}
			expect((await payload(model, undefined, true)).reasoning_effort).toBe("none");
		}
	});

	it("never sends reasoning controls to native models that reject reasoning_effort", async () => {
		const ids = [
			"codestral-2508",
			"ministral-3b-2512",
			"ministral-8b-2512",
			"ministral-14b-2512",
			"mistral-large-2512",
			"voxtral-small-2507",
		];
		const options = mistralModelManagerOptions({
			apiKey: "fixture-key",
			fetch: async () =>
				Response.json({
					data: ids.map(id => ({
						id,
						capabilities: { completion_chat: true, function_calling: true, reasoning: false, vision: false },
					})),
				}),
		});
		const specs = await options.fetchDynamicModels?.();
		if (!specs) throw new Error("Non-reasoning rows not discovered");
		expect(specs).toHaveLength(ids.length);
		for (const spec of specs) {
			if (spec.api !== "openai-completions") throw new Error(`Unexpected chat API: ${spec.api}`);
			const model = buildModel({ ...spec, api: "openai-completions" }) as Model<"openai-completions">;
			expect(model.reasoning, model.id).toBe(false);
			expect(model.thinking, model.id).toBeUndefined();
			for (const disabled of [false, true]) {
				const body = await payload(model, Effort.High, disabled);
				expect(body, model.id).not.toHaveProperty("reasoning_effort");
				expect(body, model.id).not.toHaveProperty("thinking");
			}
		}
	});

	it("native Vibe aliases keep the canonical effort and off contract", async () => {
		const options = mistralModelManagerOptions({
			apiKey: "fixture-key",
			fetch: async () =>
				Response.json({
					data: [
						{
							id: "mistral-vibe-cli-fast",
							name: "mistral-small-2603",
							aliases: ["mistral-small-latest"],
							max_context_length: 262144,
							capabilities: { completion_chat: true, function_calling: true, reasoning: true, vision: true },
						},
					],
				}),
		});
		const [spec] = (await options.fetchDynamicModels?.()) ?? [];
		if (!spec || spec.api !== "openai-completions") throw new Error("Vibe chat alias not discovered");
		const model = buildModel({ ...spec, api: "openai-completions" }) as Model<"openai-completions">;
		expect((await payload(model, Effort.High)).model).toBe("mistral-vibe-cli-fast");
		expect((await payload(model, undefined, true)).reasoning_effort).toBe("none");
	});

	it("does not apply the direct Mistral ladder to other deployments", () => {
		const model = buildModel({
			...seedModels<"openai-completions">("mistral").find(seed => seed.id === "mistral-large-4-0")!,
			provider: "nvidia",
			baseUrl: "https://integrate.api.nvidia.com/v1",
		});
		expect(model.thinking?.efforts).toContain(Effort.Minimal);
		expect(model.thinking?.efforts).toContain(Effort.XHigh);
	});
});

describe("Mistral card output caps", () => {
	// Cards say "Max output 128k", read as 131072; the wire accepted 131072
	// (and 131073) on all three models, so 131072 is sent, not the generic
	// 64000 OpenAI-compatible fallback.
	for (const id of ["zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-5", "zai-glm-latest", "deepseek-v4-1-flash-1017"]) {
		it(`${id} sends up to the card's 131072 output tokens`, async () => {
			const model = mistralModel(id);
			expect(model.maxTokens).toBe(131072);
			expect(model.compat.clampOutputToModelMax).toBe(true);
			expect((await payload(model, undefined, false, 131072)).max_tokens).toBe(131072);
			expect((await payload(model, undefined, false, 200000)).max_tokens).toBe(131072);
		});
	}

	it("leaves output unbounded where no card publishes a cap", async () => {
		const model = mistralModel("mistral-large-4-0");
		expect(model.maxTokens).toBeNull();
		expect(await payload(model, Effort.High, false, null)).not.toHaveProperty("max_tokens");
	});
});

describe("Mistral image input follows native vision", () => {
	it("seeded DeepSeek V4.1 Flash sends images instead of the class-wide text placeholder", async () => {
		const model = mistralModel("deepseek-v4-1-flash-1017");
		expect(model.input).toEqual(["text", "image"]);
		expect(model.compat.stripImageInput).toBe(false);
		const body = (await payload(model, Effort.High, false, 64, imageContext)) as {
			messages: Array<{ content: unknown }>;
		};
		expect(body.messages[0]?.content).toEqual([
			{ type: "text", text: "Inspect this image." },
			expect.objectContaining({ type: "image_url" }),
		]);
	});

	it("a discovered row with vision=true sends images even when its lineage strips them by id", async () => {
		const options = mistralModelManagerOptions({
			apiKey: "fixture-key",
			fetch: async () =>
				Response.json({
					data: [
						{
							id: "deepseek-v4-1-flash-1017",
							name: "deepseek-v4-1-flash-1017",
							aliases: [],
							max_context_length: 1048576,
							capabilities: { completion_chat: true, function_calling: true, reasoning: true, vision: true },
						},
					],
				}),
		});
		const [spec] = (await options.fetchDynamicModels?.()) ?? [];
		if (!spec || spec.api !== "openai-completions") throw new Error("DeepSeek chat row not discovered");
		const model = buildModel({ ...spec, api: "openai-completions" }) as Model<"openai-completions">;
		expect(model.compat.stripImageInput).toBe(false);
		expect(model.maxTokens).toBe(131072);
		const body = (await payload(model, Effort.High, false, 64, imageContext)) as {
			messages: Array<{ content: unknown }>;
		};
		expect(body.messages[0]?.content).toEqual([
			{ type: "text", text: "Inspect this image." },
			expect.objectContaining({ type: "image_url" }),
		]);
	});

	it("text-only Mistral models replace image input with an explicit omission notice", async () => {
		const body = (await payload(mistralModel("codestral-2508"), undefined, false, 64, imageContext)) as {
			messages: Array<{ content: unknown }>;
		};
		expect(body.messages[0]?.content).toEqual([
			{ type: "text", text: "Inspect this image." },
			{ type: "text", text: "[image omitted: model does not support vision]" },
		]);
	});

	it("native vision=false overrides a vision-capable seed on the actual wire", async () => {
		const options = mistralModelManagerOptions({
			apiKey: "fixture-key",
			fetch: async () =>
				Response.json({
					data: [
						{
							id: "deepseek-v4-1-flash-1017",
							capabilities: { completion_chat: true, function_calling: true, reasoning: true, vision: false },
						},
					],
				}),
		});
		const [spec] = (await options.fetchDynamicModels?.()) ?? [];
		if (!spec || spec.api !== "openai-completions") throw new Error("Text-only DeepSeek row not discovered");
		const model = buildModel({ ...spec, api: "openai-completions" }) as Model<"openai-completions">;
		expect(model.input).toEqual(["text"]);
		const body = (await payload(model, Effort.High, false, 64, imageContext)) as {
			messages: Array<{ content: unknown }>;
		};
		expect(body.messages[0]?.content).toEqual([
			{ type: "text", text: "Inspect this image." },
			{ type: "text", text: "[image omitted: model does not support vision]" },
		]);
	});

	for (const id of ["deepseek-v4-1-flash-1017", "codestral-2508"]) {
		it(`${id} preserves or explicitly omits tool-result images according to vision`, async () => {
			const model = mistralModel(id);
			const assistant = await streamOpenAICompletions(model, context, {
				apiKey: "fixture-key",
				fetch: async () =>
					new Response(
						`${chunk(
							model,
							{
								tool_calls: [
									{
										index: 0,
										id: "abcdefghi",
										type: "function",
										function: { name: "read", arguments: "{}" },
									},
								],
							},
							"tool_calls",
						)}data: [DONE]\n\n`,
						{ headers: { "content-type": "text/event-stream" } },
					),
			}).result();
			expect(assistant.stopReason).toBe("toolUse");
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "abcdefghi",
				toolName: "read",
				isError: false,
				timestamp: 1,
				content: [{ type: "image", mimeType: "image/png", data: PIXEL_PNG }],
			};
			const body = (await payload(model, undefined, false, 64, { messages: [user, assistant, result] })) as {
				messages: Array<{ role: string; content: unknown }>;
			};
			const tool = body.messages.find(message => message.role === "tool");
			if (model.input.includes("image")) {
				expect(tool?.content).toBe("(see attached image)");
				expect(body.messages.at(-1)).toMatchObject({
					role: "user",
					content: [
						{ type: "text", text: "Attached image(s) from tool result:" },
						{ type: "image_url", image_url: { url: `data:image/png;base64,${PIXEL_PNG}` } },
					],
				});
			} else {
				expect(tool?.content).toBe("[image omitted: model does not support vision]");
				expect(body.messages.at(-1)?.role).toBe("tool");
			}
		});
	}
});

describe("Mistral typed thinking and tools remain on the existing codec", () => {
	for (const id of ["mistral-large-4-0", "zai-glm-5-3", "zai-glm-5-3-flash", "deepseek-v4-1-flash-1017"]) {
		it(`${id} preserves ordered thinking/text, tool ids, images and cache affinity across turns`, async () => {
			const model = mistralModel(id);
			const bodies: Array<Record<string, unknown> & { messages: Array<Record<string, unknown>> }> = [];
			const fetchMock: FetchImpl = async (input, init) => {
				expect(input instanceof Request ? input.url : String(input)).toBe(
					"https://api.mistral.ai/v1/chat/completions",
				);
				bodies.push(JSON.parse(String(init?.body)));
				const response =
					bodies.length === 1
						? [
								chunk(model, {
									content: [{ type: "thinking", thinking: [{ type: "text", text: "Inspect " }] }],
									reasoning_content: "Inspect ",
								}),
								chunk(model, {
									content: [
										{ type: "thinking", thinking: [{ type: "text", text: "the file." }] },
										{ type: "text", text: "Opening it." },
									],
								}),
								chunk(
									model,
									{
										tool_calls: [
											{
												index: 0,
												id: "abcdefghi",
												type: "function",
												function: { name: "read", arguments: "{}" },
											},
										],
									},
									"tool_calls",
								),
							]
						: [chunk(model, { content: "Done." }, "stop")];
				return new Response(`${response.join("")}data: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			};
			const options = {
				apiKey: "fixture-key",
				fetch: fetchMock,
				reasoning: Effort.High,
				sessionId: "mistral-roundtrip",
				maxTokens: 64,
			};
			const first = await streamOpenAICompletions(model, context, options).result();
			expect(first.stopReason).toBe("toolUse");
			expect(first.content).toEqual([
				expect.objectContaining({ type: "thinking", thinking: "Inspect the file." }),
				{ type: "text", text: "Opening it." },
				expect.objectContaining({ type: "toolCall", id: "abcdefghi", name: "read", arguments: {} }),
			]);
			// Imported/cross-provider histories can have foreign tool ids. Keep
			// the typed content but exercise the existing nine-alphanumeric codec.
			const importedId = "call_foreign/id-longer-than-nine";
			const importedTurn = {
				...first,
				content: first.content.map(block => (block.type === "toolCall" ? { ...block, id: importedId } : block)),
			};
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: importedId,
				toolName: "read",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
				timestamp: 1,
			};
			const second = await streamOpenAICompletions(
				model,
				{ messages: [user, importedTurn, result] },
				options,
			).result();
			expect(second.stopReason).toBe("stop");
			const replay = bodies[1]?.messages.find(message => message.role === "assistant");
			expect(replay?.content).toEqual([
				{ type: "thinking", thinking: [{ type: "text", text: "Inspect the file." }] },
				{ type: "text", text: "Opening it." },
			]);
			expect(replay?.tool_calls).toEqual([
				{
					id: expect.stringMatching(/^[a-zA-Z0-9]{9}$/),
					type: "function",
					function: { name: "read", arguments: "{}" },
				},
			]);
			const wireCalls = replay?.tool_calls as Array<{ id: string }> | undefined;
			const wireId = wireCalls?.[0]?.id;
			expect(wireId).not.toBe(importedId);
			expect(bodies[1]?.messages.find(message => message.role === "tool")).toMatchObject({
				tool_call_id: wireId,
				name: "read",
			});
			for (const forbidden of ["reasoning_content", "reasoning", "reasoning_text", "thinking_blocks"]) {
				expect(replay).not.toHaveProperty(forbidden);
			}
			for (const body of bodies) {
				expect(body.prompt_cache_key).toBe("mistral-roundtrip");
				expect(body.reasoning_effort).toBe("high");
			}
			if (model.input.includes("image")) {
				const imageResponse = await streamOpenAICompletions(model, imageContext, options).result();
				expect(imageResponse.stopReason).toBe("stop");
				expect(bodies[2]?.messages[0]?.content).toEqual([
					{ type: "text", text: "Inspect this image." },
					expect.objectContaining({ type: "image_url" }),
				]);
			}
		});
	}
});

describe("Mistral replay keeps distinct third-party tool ids distinct", () => {
	// Live wire shape (2026-11-15 direct smoke): DeepSeek and GLM on Mistral
	// issue `chatcmpl-tool-<16 hex>` ids and stream continuation deltas with an
	// index and an empty name. Every such id truncates to the same nine
	// alphanumerics, `chatcmplt`, so replay must assign distinct wire ids and
	// keep each result on its own call.
	const turns = [
		{
			thought: ["Read ", "a.txt and b.txt."],
			calls: [
				{ id: "chatcmpl-tool-985d2bb843a921fd", path: "a.txt" },
				{ id: "chatcmpl-tool-8a929fe0331a553b", path: "b.txt" },
			],
		},
		{
			thought: ["Read ", "c.txt and d.txt."],
			calls: [
				{ id: "chatcmpl-tool-1f0e2d3c4b5a6978", path: "c.txt" },
				{ id: "chatcmpl-tool-0a1b2c3d4e5f6071", path: "d.txt" },
			],
		},
	];

	function toolTurn(model: Model<"openai-completions">, { thought, calls }: (typeof turns)[number]): string[] {
		const deltas: Record<string, unknown>[] = [
			{ content: [{ type: "thinking", thinking: [{ type: "text", text: thought[0] }] }] },
			{
				content: [
					{ type: "thinking", thinking: [{ type: "text", text: thought[1] }] },
					{ type: "text", text: "Reading." },
				],
			},
			...calls.flatMap((call, index) => [
				{ tool_calls: [{ index, id: call.id, type: "function", function: { name: "read", arguments: "" } }] },
				{ tool_calls: [{ index, function: { name: "", arguments: JSON.stringify({ path: call.path }) } }] },
			]),
		];
		return deltas.map((delta, index) => chunk(model, delta, index === deltas.length - 1 ? "tool_calls" : undefined));
	}

	type WireMessage = Record<string, unknown> & { role: string };
	type WireToolCall = { id: string; function: { name: string; arguments: string } };

	for (const id of ["deepseek-v4-1-flash-1017", "zai-glm-5-3", "zai-glm-5-3-flash"]) {
		it(`${id} pairs every result with its own call across two turns of two calls`, async () => {
			const model = mistralModel(id);
			const responses = [
				toolTurn(model, turns[0]!),
				toolTurn(model, turns[1]!),
				[chunk(model, { content: "Done." }, "stop")],
			];
			const bodies: Array<{ messages: WireMessage[] }> = [];
			const fetchMock: FetchImpl = async (_input, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				const events = responses[bodies.length - 1];
				if (!events) throw new Error("unexpected extra Mistral request");
				return new Response(`${events.join("")}data: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			};
			const options = {
				apiKey: "fixture-key",
				fetch: fetchMock,
				reasoning: Effort.High,
				sessionId: "mistral-tool-ids",
				maxTokens: 64,
			};
			const messages: Message[] = [user];
			for (const [turn, { calls }] of turns.entries()) {
				const assistant = await streamOpenAICompletions(model, { messages }, options).result();
				expect(assistant.stopReason).toBe("toolUse");
				const toolCalls = assistant.content.filter((block): block is ToolCall => block.type === "toolCall");
				expect(toolCalls.map(call => [call.id, call.arguments])).toEqual(
					calls.map(call => [call.id, { path: call.path }]),
				);
				messages.push(assistant);
				// Results land in reverse call order: pairing must follow ids, not position.
				for (const call of [...calls].reverse()) {
					const result: ToolResultMessage = {
						role: "toolResult",
						toolCallId: call.id,
						toolName: "read",
						content: [{ type: "text", text: `contents of ${call.path}` }],
						isError: false,
						timestamp: turn * 10 + 5,
					};
					messages.push(result);
				}
			}
			const final = await streamOpenAICompletions(model, { messages }, options).result();
			expect(final.stopReason).toBe("stop");
			expect(bodies).toHaveLength(3);

			const [previousTurns, replayTurns] = [bodies[1]!, bodies[2]!].map(body =>
				body.messages.filter(message => message.role === "assistant" && Array.isArray(message.tool_calls)),
			);
			expect(replayTurns).toHaveLength(2);
			const wireCalls = replayTurns!.flatMap(message => message.tool_calls as WireToolCall[]);
			expect(wireCalls).toHaveLength(4);
			for (const call of wireCalls) expect(call.id).toMatch(/^[a-zA-Z0-9]{9}$/);
			expect(new Set(wireCalls.map(call => call.id)).size).toBe(4);
			const results = bodies[2]!.messages.filter(message => message.role === "tool");
			expect(results).toHaveLength(4);
			for (const call of wireCalls) {
				const { path } = JSON.parse(call.function.arguments) as { path: string };
				expect(results.filter(result => result.tool_call_id === call.id)).toEqual([
					expect.objectContaining({ content: `contents of ${path}`, name: "read" }),
				]);
			}
			// Reasoning replays as typed thinking parts, never a reasoning field.
			for (const [index, message] of replayTurns!.entries()) {
				expect(message.content).toEqual([
					{ type: "thinking", thinking: [{ type: "text", text: turns[index]!.thought.join("") }] },
					{ type: "text", text: "Reading." },
				]);
				for (const forbidden of ["reasoning_content", "reasoning", "reasoning_text", "thinking_blocks"]) {
					expect(message).not.toHaveProperty(forbidden);
				}
			}
			// The first turn's wire ids do not move when a later turn is appended.
			expect((replayTurns![0]?.tool_calls as WireToolCall[]).map(call => call.id)).toEqual(
				(previousTurns![0]?.tool_calls as WireToolCall[]).map(call => call.id),
			);
		});
	}

	it("leaves non-Mistral same-model call ids and result linkage unchanged", async () => {
		const model = buildModel({
			id: "fixture-chat",
			name: "Fixture Chat",
			api: "openai-completions",
			provider: "custom-openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 4096,
		});
		expect(model.compat.requiresMistralToolIds).toBe(false);
		const calls = turns[0]!.calls;
		const bodies: Array<{ messages: WireMessage[] }> = [];
		const fetchMock: FetchImpl = async (input, init) => {
			expect(input instanceof Request ? input.url : String(input)).toBe(
				"https://api.openai.com/v1/chat/completions",
			);
			bodies.push(JSON.parse(String(init?.body)));
			const event =
				bodies.length === 1
					? chunk(
							model,
							{
								tool_calls: calls.map((call, index) => ({
									index,
									id: call.id,
									type: "function",
									function: { name: "read", arguments: JSON.stringify({ path: call.path }) },
								})),
							},
							"tool_calls",
						)
					: chunk(model, { content: "Done." }, "stop");
			return new Response(`${event}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		};
		const options = { apiKey: "fixture-key", fetch: fetchMock, maxTokens: 64 };
		const assistant = await streamOpenAICompletions(model, context, options).result();
		expect(assistant.stopReason).toBe("toolUse");
		const results: ToolResultMessage[] = [...calls].reverse().map(call => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			timestamp: 1,
			content: [{ type: "text", text: `contents of ${call.path}` }],
		}));
		const final = await streamOpenAICompletions(model, { messages: [user, assistant, ...results] }, options).result();
		expect(final.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		const replay = bodies[1]!.messages.find(message => message.role === "assistant");
		expect((replay?.tool_calls as WireToolCall[]).map(call => call.id)).toEqual(calls.map(call => call.id));
		for (const call of calls) {
			expect(bodies[1]!.messages.find(message => message.tool_call_id === call.id)).toMatchObject({
				role: "tool",
				content: `contents of ${call.path}`,
			});
		}
	});

	for (const sourceApi of ["openai-completions", "openai-responses"] as const) {
		it(`pairs foreign ${sourceApi} ids before assigning collision-free Mistral wire ids`, async () => {
			const model = mistralModel("mistral-large-4-0");
			const ids =
				sourceApi === "openai-responses"
					? ["call_shared_a|fc_a", "call_shared_b|fc_b"]
					: ["shared|opaque_a", "shared|opaque_b"];
			const calls = ids.map((id, index) => ({
				index,
				id,
				type: "function",
				function: { name: "read", arguments: JSON.stringify({ path: `file-${index}` }) },
			}));
			const assistant = await streamOpenAICompletions(model, context, {
				apiKey: "fixture-key",
				maxTokens: 64,
				fetch: async () =>
					new Response(`${chunk(model, { tool_calls: calls }, "tool_calls")}data: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					}),
			}).result();
			expect(assistant.stopReason).toBe("toolUse");
			const imported = { ...assistant, api: sourceApi, provider: "foreign-provider", model: "foreign-model" };
			const results: ToolResultMessage[] = [...calls].reverse().map(call => ({
				role: "toolResult",
				toolCallId: sourceApi === "openai-responses" ? call.id.replace(/\|.*/, "|fc_result") : call.id,
				toolName: "read",
				isError: false,
				timestamp: 1,
				content: [{ type: "text", text: `contents of ${JSON.parse(call.function.arguments).path}` }],
			}));
			const body = (await payload(model, Effort.High, false, 64, { messages: [user, imported, ...results] })) as {
				messages: WireMessage[];
			};
			const wireCalls = body.messages.find(message => message.role === "assistant")?.tool_calls as WireToolCall[];
			expect(wireCalls).toHaveLength(2);
			expect(new Set(wireCalls.map(call => call.id)).size).toBe(2);
			for (const call of wireCalls) {
				expect(call.id).toMatch(/^[a-zA-Z0-9]{9}$/);
				const { path } = JSON.parse(call.function.arguments) as { path: string };
				expect(body.messages.find(message => message.tool_call_id === call.id)?.content).toBe(
					`contents of ${path}`,
				);
			}
		});
	}
});
