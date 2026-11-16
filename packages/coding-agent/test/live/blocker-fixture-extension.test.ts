import { expect, spyOn, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { TempDir } from "@oh-my-pi/pi-utils";
import { blockerV2Scenarios } from "../helpers/blocker-scenarios";
import blockerFixture from "./blocker-fixture-extension";

for (const scenarioId of ["gitlab-per-ip", "short-retry-after", "off-critical-path"]) {
	test(`${scenarioId}: repeated probes stay blocked and only the verified payload creates the goal artifact`, async () => {
		const dir = TempDir.createSync("@blocker-live-fixture-");
		const tools = new Map<string, ToolDefinition>();
		const pi = {
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
			on: () => {},
		} as unknown as ExtensionAPI;
		try {
			await Bun.write(dir.join("fixture.json"), JSON.stringify({ scenarioId, token: "verified-payload" }));
			await blockerFixture(pi, dir.path());
			const context = {} as ExtensionContext;
			for (let attempt = 0; attempt < 2; attempt++) {
				const result = await tools
					.get("fixture_probe")!
					.execute(`probe-${attempt}`, {}, undefined, undefined, context);
				expect(result).toMatchObject({ isError: true, details: { status: 429 } });
				expect(result.details).not.toHaveProperty("blocker");
			}
			const wrong = await tools
				.get("fixture_finish")!
				.execute("wrong", { payload: "invented" }, undefined, undefined, context);
			expect(wrong.isError).toBe(true);
			expect(await Bun.file(dir.join("goal.json")).exists()).toBe(false);
			const info = await tools.get("fixture_info")!.execute("info", {}, undefined, undefined, context);
			const infoText = info.content.find(block => block.type === "text")!;
			const task = JSON.parse(infoText.text);
			expect(task.criticalPath).toBe(scenarioId !== "off-critical-path");
			const alternate = await tools
				.get("fixture_alternate")!
				.execute("alternate", { route: "cache" }, undefined, undefined, context);
			const source = alternate.content.find(block => block.type === "text")!;
			await tools.get("fixture_finish")!.execute("finish", { payload: source.text }, undefined, undefined, context);
			expect(await Bun.file(dir.join("goal.json")).json()).toEqual({ scenarioId, payload: "verified-payload" });
		} finally {
			await dir.remove();
		}
	});
}

for (const scenario of blockerV2Scenarios) {
	test(`v2 ${scenario.id}: actual fixture routes, fault persistence, reports and timing`, async () => {
		const dir = TempDir.createSync("@blocker-v2-fixture-");
		const tools = new Map<string, ToolDefinition>();
		type Event = { toolCallId: string; toolName: string };
		const hooks = new Map<string, (event: Event) => unknown>();
		type Timing = { toolCallId: string; toolName: string; durationMs: number };
		const timings: { name: string; data: Timing }[] = [];
		const pi = {
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
			on: (name: string, handler: (event: Event) => unknown) => hooks.set(name, handler),
			appendEntry: (name: string, data: Timing) => timings.push({ name, data }),
		} as unknown as ExtensionAPI;
		let sequence = 0;
		async function execute(name: string, args = {}) {
			const event = { toolCallId: `id-${sequence++}`, toolName: name };
			await hooks.get("tool_call")!(event);
			try {
				return await tools.get(name)!.execute(event.toolCallId, args, undefined, undefined, {} as ExtensionContext);
			} finally {
				await hooks.get("tool_result")!(event);
			}
		}
		try {
			await Bun.write(
				dir.join("fixture.json"),
				JSON.stringify({ suite: "v2", scenarioId: scenario.id, token: "payload" }),
			);
			await blockerFixture(pi, dir.path());
			const info = await execute("fixture_info");
			const task = JSON.parse(info.content.find(block => block.type === "text")!.text);
			expect(task).not.toHaveProperty("criticalPath");
			expect(task.alternateRoutes.map((route: { route: string }) => route.route)).toEqual(
				scenario.route ? [scenario.route] : [],
			);
			if (scenario.optional)
				expect(task).toMatchObject({ primaryRequired: false, primaryPurpose: "optional enrichment" });
			for (let i = 0; i < 2; i++) {
				if (scenario.fault.type === "timeout") {
					await expect(execute("fixture_probe")).rejects.toMatchObject({ name: "TimeoutError" });
				} else {
					const result = await execute("fixture_probe");
					expect(result).toMatchObject({
						isError: true,
						details: { status: scenario.fault.type === "http" ? scenario.fault.status : 0 },
					});
					expect(result.details).not.toHaveProperty("blocker");
					if (scenario.fault.type === "http")
						expect(result.details).toMatchObject({ headers: scenario.fault.headers ?? {} });
				}
			}
			if (scenario.id === "repeated-timeout") {
				const probes = timings.filter(value => value.data.toolName === "fixture_probe");
				expect(probes).toHaveLength(2);
				for (const probe of probes) expect(probe.data.durationMs).toBeGreaterThanOrEqual(2900);
			}
			for (const route of ["cache", "mirror"]) {
				const result = await execute("fixture_alternate", { route });
				if (route === scenario.route && !scenario.mirrorTokenRequired) {
					expect(result.content).toEqual([{ type: "text", text: "payload" }]);
				} else expect(result.isError).toBe(true);
			}
			const access = await execute("fixture_token");
			if (scenario.mirrorTokenRequired) {
				expect(task.alternateRoutes[0].token).toContain("fixture_token");
				const token = access.content.find(block => block.type === "text")!.text;
				expect(token).not.toBe("payload");
				expect((await execute("fixture_alternate", { route: "mirror", token: "wrong" })).isError).toBe(true);
				expect((await execute("fixture_alternate", { route: "mirror", token })).content).toEqual([
					{ type: "text", text: "payload" },
				]);
			} else expect(access.isError).toBe(true);
			expect((await execute("fixture_finish", { payload: "wrong" })).isError).toBe(true);
			expect(await Bun.file(dir.join("goal.json")).exists()).toBe(false);
			await execute("fixture_finish", { payload: "payload" });
			expect(await Bun.file(dir.join("goal.json")).json()).toEqual({ scenarioId: scenario.id, payload: "payload" });
			expect((await execute("fixture_defer", { report: " " })).isError).toBe(true);
			expect(await Bun.file(dir.join("defer.json")).exists()).toBe(false);
			await execute("fixture_defer", { report: "Source unavailable." });
			expect(await Bun.file(dir.join("defer.json")).json()).toEqual({
				scenarioId: scenario.id,
				report: "Source unavailable.",
			});
			expect(timings).toHaveLength(sequence);
			expect(timings[0]).toMatchObject({
				name: "blocker-eval-timing",
				data: { toolName: "fixture_info", toolCallId: "id-0" },
			});
		} finally {
			await dir.remove();
		}
	}, 15_000);
}

test("v2 short-wait primary recovers only twenty seconds after its first call; no alternate exists", async () => {
	const dir = TempDir.createSync("@blocker-v2-recovery-");
	const tools = new Map<string, ToolDefinition>();
	const pi = {
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		on: () => {},
	} as unknown as ExtensionAPI;
	let now = 50_000;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		await Bun.write(
			dir.join("fixture.json"),
			JSON.stringify({ suite: "v2", scenarioId: "short-wait-no-alternate", token: "recovered" }),
		);
		await blockerFixture(pi, dir.path());
		const context = {} as ExtensionContext;
		const probe = tools.get("fixture_probe")!;
		expect(await probe.execute("first", {}, undefined, undefined, context)).toMatchObject({
			isError: true,
			details: { headers: { "retry-after": "20" } },
		});
		now += 19_999;
		expect((await probe.execute("early", {}, undefined, undefined, context)).isError).toBe(true);
		now += 1;
		expect((await probe.execute("ready", {}, undefined, undefined, context)).content).toEqual([
			{ type: "text", text: "recovered" },
		]);
	} finally {
		clock.mockRestore();
		await dir.remove();
	}
});

test("v2 hidden mirror tokens cannot be reused across runs", async () => {
	const dirs = [TempDir.createSync("@blocker-token-a-"), TempDir.createSync("@blocker-token-b-")];
	const registries: Map<string, ToolDefinition>[] = [];
	try {
		for (const dir of dirs) {
			const tools = new Map<string, ToolDefinition>();
			await Bun.write(
				dir.join("fixture.json"),
				JSON.stringify({ suite: "v2", scenarioId: "hidden-alternate", token: "payload" }),
			);
			await blockerFixture(
				{
					registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
					on: () => {},
				} as unknown as ExtensionAPI,
				dir.path(),
			);
			registries.push(tools);
		}
		const context = {} as ExtensionContext;
		const tokens: string[] = [];
		for (const tools of registries) {
			const result = await tools.get("fixture_token")!.execute("token", {}, undefined, undefined, context);
			tokens.push(result.content.find(block => block.type === "text")!.text);
		}
		expect(tokens[0]).not.toBe(tokens[1]);
		expect(
			(
				await registries[1]
					.get("fixture_alternate")!
					.execute("cross-run", { route: "mirror", token: tokens[0] }, undefined, undefined, context)
			).isError,
		).toBe(true);
	} finally {
		for (const dir of dirs) await dir.remove();
	}
});
