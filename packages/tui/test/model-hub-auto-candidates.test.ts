/**
 * The hub browses the whole catalog while unassigned roles auto-select only
 * from the session's policy-admitted models (`autoCandidates`).
 */
import { beforeAll, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext } from "../src/native/node";
import {
	ModelHubComponent,
	type ModelHubCallbacks,
	type ModelHubRegistry,
	type ModelHubSource,
} from "../src/overlays/model-hub";
import { initTheme } from "../src/theme";
import type { TUI } from "../src/index";

const tuiStub = { requestRender: () => {}, terminal: { rows: 30 } } as unknown as TUI;

const pickerCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};

const model = (provider: string, id: string) =>
	buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	});

const outside = model("openrouter", "outside-policy");
const admitted = model("anthropic", "in-policy");

const source: ModelHubSource = {
	revision: 0,
	disabledProviders: [],
	fallbackChains: {},
	modelRoleStorage: "global",
	cycleOrder: [],
	getProjectModelRole: () => undefined,
	getGlobalModelRole: () => undefined,
	getModelRoleSource: () => "default",
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: ["default"],
	mruOrder: [],
	modelPerf: new Map(),
	getModelRole: () => undefined,
	getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	// Auto-selection takes the first eligible candidate.
	resolveRoleValue: (_value, pool) => ({ model: pool[0], explicitThinkingLevel: false }),
};

const registry: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => [outside, admitted],
	getAll: () => [outside, admitted],
	authStorage: { keys: { source: () => undefined } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: () => undefined,
	refresh: async () => {},
	refreshProvider: async () => {},
};

const callbacks: ModelHubCallbacks = {
	onAssign: () => true,
	onUnassign: () => {},
	onCancel: () => {},
	onSavePreset: () => {},
};

function pickerProps(hub: ModelHubComponent): TspPickerProps {
	const root = hub.describe(pickerCx);
	if (root.k !== "picker" || !root.p) throw new Error(`expected a picker root, got ${root.k}`);
	return root.p;
}

beforeAll(async () => {
	await initTheme(false);
});

function autoDefault(hub: ModelHubComponent): unknown {
	hub.handleNativeEvent({ type: "select", key: "scopes", item: "roles" });
	return pickerProps(hub).items?.find(item => item.id === "role:default")?.facts?.model;
}

test("unassigned roles auto-select from policy candidates while All models lists the whole catalog", () => {
	const hub = new ModelHubComponent(tuiStub, source, registry, [], callbacks, {
		autoCandidates: () => [admitted],
	});
	const browse = pickerProps(hub);
	expect(browse.scopes?.find(scope => scope.id === "all")?.count).toBe(2);
	expect(browse.items?.map(item => item.id).sort()).toEqual(["anthropic/in-policy", "openrouter/outside-policy"]);
	expect(autoDefault(hub)).toBe("auto → anthropic/in-policy");
});

test("without policy candidates auto-selection keeps using the browsed available list", () => {
	const hub = new ModelHubComponent(tuiStub, source, registry, [], callbacks);
	expect(autoDefault(hub)).toBe("auto → openrouter/outside-policy");
});
