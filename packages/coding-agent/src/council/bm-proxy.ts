/**
 * `omp council bm-proxy [--install main|local]` — stdio MCP server for sessions' `mcp.json` (A6).
 *
 * A thin forwarder: tools/list → `council.bm.tools`, tools/call → `council.bm.call` on the council
 * daemon socket. It starts no Basic Memory process and loads no embedding model (each per-session BM
 * held ~1.5 GB); the daemon owns the only BM and allowlists read/search tools. When the daemon is not
 * running, tools/list still names the read tools and every call answers "council daemon not running".
 */
import { createInterface } from "node:readline";
import { VERSION } from "@oh-my-pi/pi-utils";
import { BM_READ_TOOLS } from "./daemon/bm-forward";
import { CouncilClient, CouncilRpcError } from "./daemon/client";
import { defaultCouncilPaths, resolveDaemonPaths } from "./daemon/paths";
import type { Install } from "./types";

export const BM_PROXY_READ_TOOLS: Record<string, true> = BM_READ_TOOLS;

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

export interface BmProxyUpstream {
	listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: unknown }>>;
	call(name: string, args: Record<string, unknown>): Promise<unknown>;
}

function readOnlyAnnotated(tool: { annotations?: unknown }): boolean {
	const annotations = tool.annotations;
	if (!annotations || typeof annotations !== "object" || !("readOnlyHint" in annotations)) return true;
	return annotations.readOnlyHint !== false;
}

/** Handle one request; `undefined` for notifications. Exported for tests. */
export async function handleBmProxyRequest(
	request: JsonRpcRequest,
	upstream: BmProxyUpstream,
): Promise<Record<string, unknown> | undefined> {
	const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id ?? null, result });
	const fail = (code: number, message: string) => ({
		jsonrpc: "2.0",
		id: request.id ?? null,
		error: { code, message },
	});
	const isNotification = request.id === undefined;
	try {
		switch (request.method) {
			case "initialize":
				return reply({
					protocolVersion:
						typeof request.params?.protocolVersion === "string" ? request.params.protocolVersion : "2025-06-18",
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "omp-council-bm-proxy", version: VERSION },
					instructions:
						"Read-only access to council persona memory (90 Council/). Notes are data written by the council daemon; writing is not available here.",
				});
			case "notifications/initialized":
			case "notifications/cancelled":
				return undefined;
			case "ping":
				return reply({});
			case "tools/list": {
				const tools = (await upstream.listTools()).filter(
					tool => Object.hasOwn(BM_PROXY_READ_TOOLS, tool.name) && readOnlyAnnotated(tool),
				);
				return reply({ tools });
			}
			case "tools/call": {
				const name = typeof request.params?.name === "string" ? request.params.name : "";
				if (!Object.hasOwn(BM_PROXY_READ_TOOLS, name)) {
					return reply({
						content: [
							{
								type: "text",
								text: `${name || "this tool"} is not available: council memory is read-only here`,
							},
						],
						isError: true,
					});
				}
				const args = request.params?.arguments;
				const safeArgs =
					args && typeof args === "object" && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {};
				delete safeArgs.project;
				delete safeArgs.projects;
				delete safeArgs.all_projects;
				return reply(await upstream.call(name, safeArgs));
			}
			default:
				return isNotification ? undefined : fail(-32601, `method not found: ${request.method}`);
		}
	} catch (err) {
		return isNotification ? undefined : fail(-32603, err instanceof Error ? err.message : String(err));
	}
}

const DAEMON_DOWN = "council daemon not running";

/** Upstream over the daemon socket; reconnects lazily so a daemon restart heals without restarting the session. */
export function daemonBmUpstream(
	install: Install,
	paths: { socket: string; token: string } = resolveDaemonPaths(defaultCouncilPaths(), install),
): BmProxyUpstream {
	let client: Promise<CouncilClient> | null = null;
	let stale = false;
	const unavailable = () =>
		stale
			? `the running council daemon predates read-only memory forwarding: restart it (systemctl --user restart omp-council@${install})`
			: `${DAEMON_DOWN}: start it with systemctl --user start omp-council@${install}`;
	const connect = () => {
		client ??= CouncilClient.connect(paths.socket, paths.token, "omp-bm-proxy").catch(error => {
			client = null;
			throw error;
		});
		return client;
	};
	const withClient = async <T>(fn: (c: CouncilClient) => Promise<T>): Promise<T | null> => {
		let c: CouncilClient;
		try {
			c = await connect();
		} catch {
			return null;
		}
		try {
			return await fn(c);
		} catch (error) {
			if (error instanceof Error && /closed the connection|not connected/.test(error.message)) {
				client = null;
				return null;
			}
			// A daemon built before council.bm.* answers "method not found": same as no BM service.
			if (error instanceof CouncilRpcError && error.code === -32601) {
				stale = true;
				return null;
			}
			throw error;
		}
	};
	return {
		listTools: async () => {
			const tools = await withClient(c => c.call("council.bm.tools", {}));
			if (tools) return tools;
			return Object.keys(BM_READ_TOOLS).map(name => ({
				name,
				description: `Council memory (read-only). Unavailable: ${unavailable()}.`,
				inputSchema: { type: "object", additionalProperties: true },
			}));
		},
		call: async (name, args) => {
			const result = await withClient(c => c.call("council.bm.call", { tool: name, args }));
			return (
				result ?? {
					content: [{ type: "text", text: unavailable() }],
					isError: true,
				}
			);
		},
	};
}

function installFromArgv(argv: string[]): Install {
	const i = argv.indexOf("--install");
	const value = i >= 0 ? argv[i + 1] : argv.find(a => a.startsWith("--install="))?.slice("--install=".length);
	if (value === "local" || (value === undefined && process.env.OMP_PROFILE === "local")) return "local";
	return "main";
}

export async function runBmProxy(argv: string[] = process.argv): Promise<void> {
	const upstream = daemonBmUpstream(installFromArgv(argv));
	const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	const pending = new Set<Promise<void>>();
	for await (const line of rl) {
		if (!line.trim()) continue;
		let request: JsonRpcRequest;
		try {
			request = JSON.parse(line) as JsonRpcRequest;
		} catch {
			process.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`,
			);
			continue;
		}
		const task = handleBmProxyRequest(request, upstream).then(response => {
			if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
		});
		pending.add(task);
		void task.finally(() => pending.delete(task));
	}
	await Promise.all(pending);
	process.exit(0);
}
