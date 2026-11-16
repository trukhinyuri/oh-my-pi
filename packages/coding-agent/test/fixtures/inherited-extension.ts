import type { ExtensionAPI } from "../../src/extensibility/extensions/types";

let bindings = 0;

/** File-backed fixture: all execution state must be local to the worker binding. */
export default function inheritedExtension(api: ExtensionAPI): void {
	const binding = ++bindings;
	let hooks = 0;
	let tools = 0;
	api.registerFlag("module-flag", { type: "string", default: "module" });
	api.on("tool_call", event => {
		if (event.toolName === "affinity_probe") hooks++;
	});
	api.registerTool({
		name: "affinity_probe",
		label: "Module affinity probe",
		description: "Report the thread and number of hook/tool executions.",
		parameters: api.typebox.Type.Object({}),
		approval: "read",
		async execute() {
			tools++;
			return {
				content: [
					{
						type: "text",
						text: `${Bun.isMainThread ? "main" : "worker"}:${binding}:${hooks}:${tools}:${api.getFlag("module-flag")}`,
					},
				],
				details: undefined,
			};
		},
	});
}
