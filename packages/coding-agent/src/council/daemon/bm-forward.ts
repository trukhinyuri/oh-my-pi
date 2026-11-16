/**
 * Read-only Basic Memory for omp sessions (A6), served by the daemon: sessions'
 * `omp council bm-proxy` forwards tools/list and tools/call over IPC
 * (`council.bm.tools` / `council.bm.call`) to the daemon-owned BM, so no session
 * starts its own BM process (each loaded a 1.5 GB embedding model).
 */
import type { CouncilBmReadAccess } from "../contracts";

/** The only BM tools a session may see or call: reads and searches. */
export const BM_READ_TOOLS: Record<string, true> = {
	bm_search: true,
	bm_read: true,
	bm_context: true,
	bm_list: true,
	bm_find: true,
	bm_man: true,
};

export type BmReadAccess = CouncilBmReadAccess;

function readOnlyAnnotated(tool: { annotations?: unknown }): boolean {
	const annotations = tool.annotations;
	if (!annotations || typeof annotations !== "object" || !("readOnlyHint" in annotations)) return true;
	return annotations.readOnlyHint !== false;
}

export async function bmTools(
	bm: BmReadAccess,
): Promise<Array<{ name: string; description?: string; inputSchema: unknown }>> {
	return (await bm.listTools())
		.filter(t => Object.hasOwn(BM_READ_TOOLS, t.name) && readOnlyAnnotated(t))
		.map(t => ({
			name: t.name,
			...(t.description ? { description: t.description } : {}),
			inputSchema: t.inputSchema ?? { type: "object" },
		}));
}

/** Forward one allowlisted call; project selection is stripped (the client pins the council project). */
export async function bmCall(
	bm: BmReadAccess,
	tool: string,
	args: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> {
	if (!Object.hasOwn(BM_READ_TOOLS, tool)) {
		return {
			content: [{ type: "text", text: `${tool || "this tool"} is not available: council memory is read-only here` }],
			isError: true,
		};
	}
	const safe: Record<string, unknown> = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
	delete safe.project;
	delete safe.projects;
	delete safe.all_projects;
	const result = await bm.call(tool, safe);
	return {
		content: result.content.map(c => ({ type: c.type, ...(typeof c.text === "string" ? { text: c.text } : {}) })),
		...(result.isError ? { isError: true } : {}),
	};
}
