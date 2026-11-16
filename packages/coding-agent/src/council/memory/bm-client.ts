/**
 * Basic Memory over MCP stdio (A6). The daemon owns the only writable BM process; `bm-proxy`
 * starts a second, read-only one (no initial sync, no file watcher) for sessions.
 */
import { callTool, connectToServer, disconnectServer } from "../../mcp/client";
import type { MCPServerConnection, MCPToolCallResult } from "../../mcp/types";

export interface BmSearchHit {
	/** Path relative to the BM project root (`90 Council/`). */
	filePath: string;
	score: number;
}

/** What the council needs from Basic Memory. */
export interface BmClient {
	write(identifier: string, content: string, opts: { overwrite: boolean }): Promise<void>;
	/** `signal` cancels the request (MCP `notifications/cancelled`) so a cut-off search frees the child. */
	search(query: string, opts: { path?: string; limit: number; signal?: AbortSignal }): Promise<BmSearchHit[]>;
	remove(identifier: string): Promise<void>;
	close(): Promise<void>;
}

export interface BmLaunchOptions {
	command: string;
	configDir: string;
	project: string;
	timeoutMs: number;
	/** Read-only replica for sessions: no startup sync, no watcher; the proxy forwards read tools only. */
	readOnly?: boolean;
}

export function bmServerConfig(opts: BmLaunchOptions) {
	const env: Record<string, string> = {
		BASIC_MEMORY_CONFIG_DIR: opts.configDir,
		BASIC_MEMORY_AUTO_UPDATE: "false",
		BASIC_MEMORY_DEFAULT_PROJECT: opts.project,
	};
	if (opts.readOnly) {
		env.BASIC_MEMORY_SKIP_INITIALIZATION_SYNC = "true";
		env.BASIC_MEMORY_INDEX_CHANGES = "false";
	}
	return {
		type: "stdio" as const,
		command: opts.command,
		args: ["mcp", "--project", opts.project],
		env,
		timeout: opts.timeoutMs,
	};
}

function resultText(result: MCPToolCallResult): string {
	return result.content
		.map(part => (part.type === "text" ? part.text : ""))
		.join("\n")
		.trim();
}

/** Structured payload of a BM tool called with `output_format: "json"`. */
export function bmJsonPayload(result: MCPToolCallResult): unknown {
	const structured = result.structuredContent;
	if (structured) {
		const keys = Object.keys(structured);
		return keys.length === 1 && keys[0] === "result" ? structured.result : structured;
	}
	const text = resultText(result);
	return text ? JSON.parse(text) : undefined;
}

export function parseBmSearchHits(payload: unknown): BmSearchHit[] {
	if (!payload || typeof payload !== "object" || !("results" in payload) || !Array.isArray(payload.results)) return [];
	const seen = new Set<string>();
	const hits: BmSearchHit[] = [];
	for (const raw of payload.results as unknown[]) {
		if (!raw || typeof raw !== "object" || !("file_path" in raw)) continue;
		const filePath = raw.file_path;
		const score = "score" in raw ? raw.score : 0;
		if (typeof filePath !== "string" || seen.has(filePath)) continue;
		seen.add(filePath);
		hits.push({ filePath, score: typeof score === "number" ? score : 0 });
	}
	return hits;
}

export class BmStdioClient implements BmClient {
	readonly #opts: BmLaunchOptions;
	#connection: Promise<MCPServerConnection> | undefined;

	constructor(opts: BmLaunchOptions) {
		this.#opts = opts;
	}

	#connect(): Promise<MCPServerConnection> {
		this.#connection ??= connectToServer("council-bm", bmServerConfig(this.#opts)).catch(err => {
			this.#connection = undefined;
			throw err;
		});
		return this.#connection;
	}

	/** Start the child now (startup takes seconds); failures surface on the first real call. */
	warm(): void {
		this.#connect().catch(() => {});
	}

	/** Raw tool call (bm-proxy forwards read tools through this). */
	async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<MCPToolCallResult> {
		const connection = await this.#connect();
		return callTool(connection, name, { ...args, project: this.#opts.project }, { signal });
	}

	async listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
		const connection = await this.#connect();
		const result = await connection.transport.request<{
			tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
		}>("tools/list", {});
		return result.tools;
	}

	async #checked(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<MCPToolCallResult> {
		const result = await this.call(name, args, signal);
		if (result.isError) throw new Error(`basic-memory ${name} failed: ${resultText(result)}`);
		return result;
	}

	async write(identifier: string, content: string, opts: { overwrite: boolean }): Promise<void> {
		await this.#checked("bm_write", { identifier, content, overwrite: opts.overwrite, note_type: "council-memory" });
	}

	async search(query: string, opts: { path?: string; limit: number; signal?: AbortSignal }): Promise<BmSearchHit[]> {
		const args: Record<string, unknown> = { query, page_size: Math.min(100, opts.limit), output_format: "json" };
		if (opts.path) args.path = opts.path;
		return parseBmSearchHits(bmJsonPayload(await this.#checked("bm_search", args, opts.signal)));
	}

	async remove(identifier: string): Promise<void> {
		await this.#checked("bm_delete", { identifier });
	}

	async close(): Promise<void> {
		const pending = this.#connection;
		this.#connection = undefined;
		if (!pending) return;
		try {
			await disconnectServer(await pending);
		} catch {
			// The child already exited; nothing to release.
		}
	}
}
