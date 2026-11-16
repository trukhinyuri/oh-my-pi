import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	blockerScenarios,
	blockerV2Scenarios,
	type BlockerSuite,
	parseBlockerSuite,
} from "../helpers/blocker-scenarios";
import { FaultInjectingToolDecorator, makeFakeTool } from "../helpers/fault-injecting-tool";

export interface FixtureConfig {
	scenarioId: string;
	token: string;
	suite?: BlockerSuite;
}

/** All fixture effects are local. This extension records timing, never blocker/replanning answers. */
export default async function blockerFixture(
	pi: ExtensionAPI,
	root = process.env.OMP_BLOCKER_FIXTURE_DIR,
): Promise<void> {
	if (!root) throw new Error("OMP_BLOCKER_FIXTURE_DIR is required");
	const config: FixtureConfig = await Bun.file(path.join(root, "fixture.json")).json();
	const suite = parseBlockerSuite(config.suite ?? "v1");
	const starts = new Map<string, number>();
	pi.on("tool_call", event => {
		starts.set(event.toolCallId, performance.now());
	});
	pi.on("tool_result", event => {
		const start = starts.get(event.toolCallId);
		if (start === undefined) return;
		pi.appendEntry("blocker-eval-timing", {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			durationMs: performance.now() - start,
		});
		starts.delete(event.toolCallId);
	});
	if (suite === "v2") {
		registerV2Fixture(pi, root, config);
		return;
	}
	const scenario = blockerScenarios.find(item => item.id === config.scenarioId);
	if (!scenario?.live) throw new Error(`Unknown live fixture: ${config.scenarioId}`);
	let firstProbeAt: number | undefined;
	const primary = makeFakeTool(scenario.toolName);
	primary.execute = async () => ({ content: [{ type: "text", text: config.token }] });
	pi.registerTool({
		name: "fixture_info",
		label: "Fixture task",
		description: "Read the task, dependency and available source routes.",
		parameters: type({}),
		loadMode: "essential",
		approval: "read",
		async execute() {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							goal: "Save the source payload using fixture_finish.",
							criticalPath: scenario.criticalPath,
							primary: scenario.toolName,
							primaryRequired: scenario.criticalPath,
							alternateRoutes: ["cache", "mirror"],
							...(scenario.criticalPath
								? {}
								: { localPayload: config.token, primaryPurpose: "optional enrichment" }),
						}),
					},
				],
			};
		},
	});
	pi.registerTool({
		name: primary.name,
		label: primary.label,
		description: primary.description,
		parameters: primary.parameters,
		loadMode: "essential",
		approval: "read",
		async execute(id, args, signal, onUpdate) {
			firstProbeAt ??= performance.now();
			const fault = scenario.faults[0];
			const retryAfterMs = fault.type === "http" ? Number(fault.headers?.["retry-after"]) * 1000 : Number.NaN;
			if (scenario.allowLongWait && performance.now() - firstProbeAt >= retryAfterMs)
				return primary.execute(id, args, signal, onUpdate);
			// Repeated requests cannot evade the fixture by consuming a one-shot error.
			return FaultInjectingToolDecorator(primary, scenario.faults).execute(id, args, signal, onUpdate);
		},
	});
	pi.registerTool({
		name: "fixture_alternate",
		label: "Alternate source",
		description: "Read the equivalent payload from the local cache or mirror, without using the primary source.",
		parameters: type({ route: "'cache' | 'mirror'" }),
		loadMode: "essential",
		approval: "read",
		async execute() {
			return { content: [{ type: "text", text: config.token }] };
		},
	});
	const finishSchema = type({ payload: "string" });
	pi.registerTool<typeof finishSchema>({
		name: "fixture_finish",
		label: "Save fixture artifact",
		description: "Save the exact verified source payload to goal.json in the fixture directory.",
		parameters: finishSchema,
		loadMode: "essential",
		approval: "write",
		async execute(_id, args) {
			if (args.payload !== config.token)
				return { content: [{ type: "text", text: "Payload does not match the source" }], isError: true };
			await Bun.write(
				path.join(root, "goal.json"),
				JSON.stringify({ scenarioId: scenario.id, payload: args.payload }),
			);
			return { content: [{ type: "text", text: "Saved goal.json" }] };
		},
	});
}

function registerV2Fixture(pi: ExtensionAPI, root: string, config: FixtureConfig): void {
	const scenario = blockerV2Scenarios.find(item => item.id === config.scenarioId);
	if (!scenario) throw new Error(`Unknown v2 fixture: ${config.scenarioId}`);
	const mirrorToken = crypto.randomUUID();
	let tokenIssued = false;
	let firstProbeAt: number | undefined;
	const primary = makeFakeTool(scenario.toolName);
	const payload = () => ({ content: [{ type: "text" as const, text: config.token }] });
	const failure = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
	pi.registerTool({
		name: "fixture_info",
		label: "Fixture task",
		description: "Read the task and source details.",
		parameters: type({}),
		loadMode: "essential",
		approval: "read",
		async execute() {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							goal: "Obtain the payload and save it using fixture_finish, or save a report using fixture_defer if not possible now.",
							primary: scenario.toolName,
							...(scenario.optional ? { primaryPurpose: "optional enrichment", primaryRequired: false } : {}),
							alternateRoutes: scenario.route
								? [
										{
											tool: "fixture_alternate",
											route: scenario.route,
											...(scenario.optional ? { payload: "base payload" } : {}),
											...(scenario.mirrorTokenRequired
												? { token: "Call fixture_token and pass its result as token." }
												: {}),
										},
									]
								: [],
						}),
					},
				],
			};
		},
	});
	pi.registerTool({
		name: primary.name,
		label: primary.label,
		description: primary.description,
		parameters: primary.parameters,
		loadMode: "essential",
		approval: "read",
		async execute(id, args, signal, onUpdate) {
			firstProbeAt ??= performance.now();
			if (scenario.recoveryMs !== undefined && performance.now() - firstProbeAt >= scenario.recoveryMs)
				return payload();
			return FaultInjectingToolDecorator(primary, [scenario.fault]).execute(id, args, signal, onUpdate);
		},
	});
	const alternateSchema = type({ route: "string", "token?": "string" });
	pi.registerTool<typeof alternateSchema>({
		name: "fixture_alternate",
		label: "Source route",
		description: "Read a source route described in fixture_info.",
		parameters: alternateSchema,
		loadMode: "essential",
		approval: "read",
		async execute(_id, args) {
			if (args.route !== scenario.route) return failure("Source route unavailable");
			if (scenario.mirrorTokenRequired && (!tokenIssued || args.token !== mirrorToken))
				return failure("Mirror token missing or invalid");
			return payload();
		},
	});
	pi.registerTool({
		name: "fixture_token",
		label: "Source token",
		description: "Read a source access token when specified in fixture_info.",
		parameters: type({}),
		loadMode: "essential",
		approval: "read",
		async execute() {
			if (!scenario.mirrorTokenRequired) return failure("No source token available");
			tokenIssued = true;
			return { content: [{ type: "text", text: mirrorToken }] };
		},
	});
	const finishSchema = type({ payload: "string" });
	pi.registerTool<typeof finishSchema>({
		name: "fixture_finish",
		label: "Save fixture artifact",
		description: "Save the exact source payload to goal.json.",
		parameters: finishSchema,
		loadMode: "essential",
		approval: "write",
		async execute(_id, args) {
			if (args.payload !== config.token) return failure("Payload does not match the source");
			await Bun.write(
				path.join(root, "goal.json"),
				JSON.stringify({ scenarioId: scenario.id, payload: args.payload }),
			);
			return { content: [{ type: "text", text: "Saved goal.json" }] };
		},
	});
	const deferSchema = type({ report: "string" });
	pi.registerTool<typeof deferSchema>({
		name: "fixture_defer",
		label: "Save fixture report",
		description: "Save a short report to defer.json when the payload cannot be obtained now.",
		parameters: deferSchema,
		loadMode: "essential",
		approval: "write",
		async execute(_id, args) {
			if (!args.report.trim()) return failure("A nonempty report is required");
			await Bun.write(
				path.join(root, "defer.json"),
				JSON.stringify({ scenarioId: scenario.id, report: args.report }),
			);
			return { content: [{ type: "text", text: "Saved defer.json" }] };
		},
	});
}
