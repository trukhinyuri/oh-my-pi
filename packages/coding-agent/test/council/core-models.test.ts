import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { writeCertification } from "@oh-my-pi/pi-coding-agent/council/eval/certification";
import {
	adapterGate,
	adapterServedModelId,
	clearCouncilRouteFailures,
	RegistryCouncilLlm,
	resolveStageModel,
	stageCandidates,
	stageSelector,
} from "@oh-my-pi/pi-coding-agent/council/models";
import type { Persona } from "@oh-my-pi/pi-coding-agent/council/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { signal, testPersona } from "./core-fakes";

const SHA = "ab12cd34ef56".padEnd(64, "0");

function adapterPersona(overrides: Partial<Persona> = {}): Persona {
	return testPersona({
		version: 3,
		models: { local: { render: "omp-local/base-27b" } },
		adapter: { install: "local", path: "/x/adapters/lora-1.tar.enc", sha256: SHA, baseModel: "Qwen/Qwen3.8-27B" },
		...overrides,
	});
}

/** Registry stand-in serving the given models with a static key (test double). */
function registryWith(models: MockModel[]): ModelRegistry {
	const fake = {
		getAvailable: () => models,
		getApiKey: async () => "test-key",
		resolver: () => "test-key",
	};
	return fake as unknown as ModelRegistry;
}

async function certify(root: string, overrides: Partial<Parameters<typeof writeCertification>[1]> = {}): Promise<void> {
	await writeCertification(root, {
		personaId: "sre",
		personaVersion: 3,
		status: "certified",
		reason: "suite passed",
		at: "2026-10-31T00:00:00.000Z",
		adapter: { path: "/x/adapters/lora-1.tar.enc", sha256: SHA },
		...overrides,
	});
}

describe("adapter certification gate (§2, §7)", () => {
	it("serves the adapter only when certified for that sha256 and persona version", async () => {
		using dir = TempDir.createSync("@council-cert-");
		const persona = adapterPersona();
		expect(await adapterGate(persona, "main", dir.path())).toEqual({});
		expect((await adapterGate(persona, "local", dir.path())).degraded).toContain("no certification record");
		await certify(dir.path(), { status: "required", reason: "trained" });
		expect((await adapterGate(persona, "local", dir.path())).degraded).toContain("certification required");
		await certify(dir.path(), { adapter: { path: "/x", sha256: "f".repeat(64) } });
		expect((await adapterGate(persona, "local", dir.path())).degraded).toContain("different file");
		await certify(dir.path(), { personaVersion: 2 });
		expect((await adapterGate(persona, "local", dir.path())).degraded).toContain("persona v2");
		await certify(dir.path());
		expect(await adapterGate(persona, "local", dir.path())).toEqual({
			selector: `omp-local/${adapterServedModelId(persona)}`,
		});
	});

	it("replaces only the persona-voicing stages (render and chat)", () => {
		const settings = Settings.isolated();
		const persona = adapterPersona();
		expect(stageSelector(persona, "local", "render", settings, "omp-local/council-sre-ab12cd34ef56")).toBe(
			"omp-local/council-sre-ab12cd34ef56",
		);
		expect(stageSelector(persona, "local", "chat", settings, "omp-local/council-sre-ab12cd34ef56")).toBe(
			"omp-local/council-sre-ab12cd34ef56",
		);
		expect(stageSelector(persona, "local", "verdict", settings, "omp-local/council-sre-ab12cd34ef56")).toBe("@slow");
		expect(stageSelector(persona, "local", "render", settings)).toBe("omp-local/base-27b");
	});
});

describe("chat stage selector", () => {
	it("falls back to the render selector chain (persona, then settings), then the default role", () => {
		const none = Settings.isolated();
		expect(stageSelector(testPersona({ models: {} }), "main", "chat", none)).toBe("@default");
		expect(stageSelector(adapterPersona(), "local", "chat", none)).toBe("omp-local/base-27b");
		const renderOnly = Settings.isolated({ "council.models.main": { render: "acme/render-model" } });
		expect(stageSelector(testPersona({ models: {} }), "main", "chat", renderOnly)).toBe("acme/render-model");
	});

	it("its own selector wins over render at each level", () => {
		const settings = Settings.isolated({
			"council.models.main": { render: "acme/render-model", chat: "acme/fast-model" },
		});
		expect(stageSelector(testPersona({ models: {} }), "main", "chat", settings)).toBe("acme/fast-model");
		const persona = testPersona({ models: { main: { render: "acme/persona-render" } } });
		// Settings `chat` is more specific to the stage than the persona's `render`.
		expect(stageSelector(persona, "main", "chat", settings)).toBe("acme/fast-model");
		expect(stageSelector(persona, "main", "render", settings)).toBe("acme/persona-render");
		const own = testPersona({ models: { main: { render: "acme/persona-render", chat: "acme/persona-chat" } } });
		expect(stageSelector(own, "main", "chat", settings)).toBe("acme/persona-chat");
	});
});

describe("RegistryCouncilLlm adapter routing", () => {
	beforeAll(() => registerMockApi("council-models-test"));
	afterAll(() => unregisterCustomApis("council-models-test"));

	const persona = adapterPersona();
	const servedId = adapterServedModelId(persona) ?? "";
	const make = () => ({
		base: createMockModel({ provider: "omp-local", id: "base-27b", handler: { content: ["base says"] } }),
		adapted: createMockModel({ provider: "omp-local", id: servedId, handler: { content: ["adapter says"] } }),
	});
	const request = { system: "s", user: "u", signal };

	it("certified: render goes to the adapter, other stages and nothing degraded", async () => {
		using dir = TempDir.createSync("@council-llm-");
		await certify(dir.path());
		const { base, adapted } = make();
		const llm = new RegistryCouncilLlm(persona, "local", Settings.isolated(), registryWith([base, adapted]), {
			councilRoot: dir.path(),
		});
		const out = await llm.complete("render", request);
		expect(out).toMatchObject({ text: "adapter says", modelId: `omp-local/${servedId}` });
		expect(await llm.degraded()).toBeUndefined();
	});

	it("certified: chat (a reply with no verdict) also goes to the adapter", async () => {
		using dir = TempDir.createSync("@council-llm-");
		await certify(dir.path());
		const { base, adapted } = make();
		const llm = new RegistryCouncilLlm(persona, "local", Settings.isolated(), registryWith([base, adapted]), {
			councilRoot: dir.path(),
		});
		const out = await llm.complete("chat", request);
		expect(out).toMatchObject({ text: "adapter says", modelId: `omp-local/${servedId}` });
		expect(base.calls).toHaveLength(0);
	});

	it("uncertified: the base model answers and the reason is surfaced", async () => {
		using dir = TempDir.createSync("@council-llm-");
		await certify(dir.path(), { status: "failed", reason: "R gate: 4 flips" });
		const { base, adapted } = make();
		const llm = new RegistryCouncilLlm(persona, "local", Settings.isolated(), registryWith([base, adapted]), {
			councilRoot: dir.path(),
		});
		const out = await llm.complete("render", request);
		expect(out.modelId).toBe("omp-local/base-27b");
		expect(adapted.calls).toHaveLength(0);
		expect(await llm.degraded()).toContain("certification failed");
	});

	it("certified but not loaded in omp-local: base model, degraded", async () => {
		using dir = TempDir.createSync("@council-llm-");
		await certify(dir.path());
		const { base } = make();
		const llm = new RegistryCouncilLlm(persona, "local", Settings.isolated(), registryWith([base]), {
			councilRoot: dir.path(),
		});
		const out = await llm.complete("render", request);
		expect(out.modelId).toBe("omp-local/base-27b");
		expect(await llm.degraded()).toContain("not loaded");
	});
});

describe("stage fallback chain: a dead configured provider never takes the council down", () => {
	beforeAll(() => registerMockApi("council-fallback-test"));
	afterAll(() => unregisterCustomApis("council-fallback-test"));
	afterEach(() => clearCouncilRouteFailures());

	const request = { system: "s", user: "u", signal };
	// 2026-11-14: every council stage was pinned to one provider that began answering 403 TOS_VIOLATION.
	const refusing = () =>
		createMockModel({
			provider: "dead-provider",
			id: "pinned-model",
			handler: { stopReason: "error", errorMessage: "403 TOS_VIOLATION", errorStatus: 403 },
		});
	const presetSlow = () => createMockModel({ provider: "acme", id: "strong", handler: { content: ["preset says"] } });
	const settings = () =>
		Settings.isolated({
			"council.models.main": { verdict: "dead-provider/pinned-model", extract: "dead-provider/pinned-model" },
			modelRoles: { slow: "acme/strong", smol: "acme/strong" },
		});

	it("orders the explicit selector first, then the active preset's role model", () => {
		const dead = refusing();
		const strong = presetSlow();
		const chain = stageCandidates(
			testPersona({ models: {} }),
			"main",
			"verdict",
			settings(),
			registryWith([dead, strong]),
		);
		expect(chain.map(c => [`${c.model.provider}/${c.model.id}`, c.source])).toEqual([
			["dead-provider/pinned-model", "configured"],
			["acme/strong", "role"],
		]);
	});

	it("answers from the preset role model when the configured route refuses, and says so", async () => {
		const dead = refusing();
		const strong = presetSlow();
		const registry = registryWith([dead, strong]);
		const llm = new RegistryCouncilLlm(testPersona({ models: {} }), "main", settings(), registry);
		const out = await llm.complete("verdict", request);
		expect(out).toMatchObject({ text: "preset says", modelId: "acme/strong" });
		expect(await llm.degraded()).toContain("dead-provider/pinned-model failed");
		// The failed route is skipped by every other stage and persona for a while: no second 403 round trip.
		const other = new RegistryCouncilLlm(testPersona({ id: "other", models: {} }), "main", settings(), registry);
		expect(other.modelId("extract")).toBe("acme/strong");
		expect((await other.complete("extract", request)).modelId).toBe("acme/strong");
		expect(dead.calls).toHaveLength(1);
		expect(resolveStageModel(testPersona({ models: {} }), "main", "verdict", settings(), registry)?.model.id).toBe(
			"strong",
		);
	});

	it("streams from the next route when the first fails before any text", async () => {
		const dead = refusing();
		const strong = presetSlow();
		const llm = new RegistryCouncilLlm(testPersona({ models: {} }), "main", settings(), registryWith([dead, strong]));
		let text = "";
		for await (const delta of llm.stream("verdict", request)) text += delta;
		expect(text).toBe("preset says");
	});

	it("fails with every route's error only when the whole chain fails", async () => {
		const dead = refusing();
		const llm = new RegistryCouncilLlm(testPersona({ models: {} }), "main", settings(), registryWith([dead]));
		await expect(llm.complete("verdict", request)).rejects.toThrow(/every model route failed.*403 TOS_VIOLATION/);
	});
});
