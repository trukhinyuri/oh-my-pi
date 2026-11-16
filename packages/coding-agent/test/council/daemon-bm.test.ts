import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { daemonBmUpstream, handleBmProxyRequest } from "@oh-my-pi/pi-coding-agent/council/bm-proxy";
import type { CouncilBmReadAccess } from "@oh-my-pi/pi-coding-agent/council/contracts";
import { PresenceVerifier } from "@oh-my-pi/pi-coding-agent/council/daemon/auth";
import { bmCall, bmTools } from "@oh-my-pi/pi-coding-agent/council/daemon/bm-forward";
import { CouncilIpcServer, type MethodHandlers } from "@oh-my-pi/pi-coding-agent/council/daemon/ipc-server";
import { COUNCIL_IPC_TIERS } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";

type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };
const callTool = async (upstream: ReturnType<typeof daemonBmUpstream>, tool: string, args: Record<string, unknown>) =>
	(await upstream.call(tool, args)) as ToolResult;

/** A6: sessions read council memory through the daemon's BM; the proxy starts no BM of its own. */
describe("bm-proxy -> daemon -> BM forwarding (A6)", () => {
	let dir: string;
	let sock: string;
	let tokenFile: string;
	let server: CouncilIpcServer | null;
	let calls: Array<{ name: string; args: Record<string, unknown> }>;
	const bm: CouncilBmReadAccess = {
		listTools: async () => [
			{ name: "bm_search", description: "search", inputSchema: { type: "object" } },
			{ name: "bm_write", description: "write", inputSchema: { type: "object" } },
			{ name: "bm_delete", inputSchema: { type: "object" } },
			{ name: "bm_context", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
		],
		call: async (name, args) => {
			calls.push({ name, args });
			return { content: [{ type: "text", text: `hit:${String(args.query ?? "")}` }] };
		},
	};

	const start = async (handlers: MethodHandlers) => {
		server = new CouncilIpcServer({
			socketPath: sock,
			token: fs.readFileSync(tokenFile, "utf8").trim(),
			install: "main",
			version: "test",
			isLive: () => true,
			handlers,
			presence: new PresenceVerifier(),
			polkit: async () => false,
			peerOf: () => ({ pid: process.pid, uid: process.getuid?.() ?? 0, gid: 0 }),
			resolveTier: method => COUNCIL_IPC_TIERS[method as keyof typeof COUNCIL_IPC_TIERS],
		});
		await server.listen();
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-bm-"));
		sock = path.join(dir, "omp-council-main.sock");
		tokenFile = path.join(dir, "ipc.token");
		fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
		calls = [];
		server = null;
	});
	afterEach(async () => {
		await server?.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("lists only read tools and forwards calls without project override", async () => {
		await start({
			"council.bm.tools": () => bmTools(bm),
			"council.bm.call": ({ tool, args }) => bmCall(bm, tool, args),
		});
		const upstream = daemonBmUpstream("main", { socket: sock, token: tokenFile });
		const list = (await handleBmProxyRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, upstream)) as {
			result: { tools: Array<{ name: string }> };
		};
		expect(list.result.tools.map(t => t.name)).toEqual(["bm_search"]);
		const hit = (await handleBmProxyRequest(
			{
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "bm_search", arguments: { query: "rollback", project: "private" } },
			},
			upstream,
		)) as { result: { content: Array<{ text?: string }> } };
		expect(hit.result.content[0]?.text).toBe("hit:rollback");
		expect(calls).toEqual([{ name: "bm_search", args: { query: "rollback" } }]);
	});

	it("write tools never reach BM, even when called directly over IPC", async () => {
		await start({
			"council.bm.tools": () => bmTools(bm),
			"council.bm.call": ({ tool, args }) => bmCall(bm, tool, args),
		});
		const upstream = daemonBmUpstream("main", { socket: sock, token: tokenFile });
		for (const tool of ["bm_write", "bm_delete", "bm_edit", "bm_move", ""]) {
			const r = await callTool(upstream, tool, { content: "x" });
			expect(r.isError).toBe(true);
		}
		expect(calls).toHaveLength(0);
	});

	it("without a daemon the proxy answers with an error result, never a crash", async () => {
		const upstream = daemonBmUpstream("main", { socket: sock, token: tokenFile });
		const r = await callTool(upstream, "bm_search", { query: "x" });
		expect(r.isError).toBe(true);
		expect(r.content[0]?.text).toContain("council daemon not running");
		expect((await upstream.listTools()).map(t => t.name)).toContain("bm_search");
	});

	it("a daemon built before council.bm.* is reported as needing a restart", async () => {
		await start({});
		const upstream = daemonBmUpstream("main", { socket: sock, token: tokenFile });
		const r = await callTool(upstream, "bm_search", { query: "x" });
		expect(r.isError).toBe(true);
		expect(r.content[0]?.text).toContain("restart");
	});

	it("reconnects after a daemon restart", async () => {
		const handlers: MethodHandlers = {
			"council.bm.tools": () => bmTools(bm),
			"council.bm.call": ({ tool, args }) => bmCall(bm, tool, args),
		};
		await start(handlers);
		const upstream = daemonBmUpstream("main", { socket: sock, token: tokenFile });
		expect((await callTool(upstream, "bm_search", { query: "a" })).isError).toBeUndefined();
		await server?.close();
		expect((await callTool(upstream, "bm_search", { query: "b" })).isError).toBe(true);
		await start(handlers);
		expect((await callTool(upstream, "bm_search", { query: "c" })).isError).toBeUndefined();
		expect(calls.map(c => c.args.query)).toEqual(["a", "c"]);
	});
});
