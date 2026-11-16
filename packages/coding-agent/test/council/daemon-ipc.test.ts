import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { mintPresenceProof, PresenceVerifier } from "@oh-my-pi/pi-coding-agent/council/daemon/auth";
import { CouncilIpcServer, type MethodHandlers } from "@oh-my-pi/pi-coding-agent/council/daemon/ipc-server";
import {
	COUNCIL_IPC_ERRORS,
	COUNCIL_IPC_PROTOCOL_VERSION,
	COUNCIL_IPC_TIERS,
	type CouncilEvent,
	controlsSetTier,
} from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { Controls } from "@oh-my-pi/pi-coding-agent/council/types";

/** Raw NDJSON client so tests see exactly what goes over the socket. */
class RawClient {
	#buf = "";
	#waiters = new Map<number, (msg: Record<string, unknown>) => void>();
	notifications: Array<Record<string, unknown>> = [];
	#socket!: { write(s: string): number; end(): void };
	#seq = 0;

	static async open(sock: string): Promise<RawClient> {
		const c = new RawClient();
		const { promise, resolve } = Promise.withResolvers<void>();
		await Bun.connect({
			unix: sock,
			socket: {
				open(s) {
					c.#socket = s;
					resolve();
				},
				data(_s, chunk) {
					c.#buf += chunk.toString();
					let nl = c.#buf.indexOf("\n");
					while (nl >= 0) {
						const msg = JSON.parse(c.#buf.slice(0, nl)) as Record<string, unknown>;
						c.#buf = c.#buf.slice(nl + 1);
						nl = c.#buf.indexOf("\n");
						if (msg.method) c.notifications.push(msg);
						else c.#waiters.get(msg.id as number)?.(msg);
					}
				},
			},
		});
		await promise;
		return c;
	}

	call(method: string, params: unknown, presence?: unknown): Promise<Record<string, unknown>> {
		const id = ++this.#seq;
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		this.#waiters.set(id, resolve);
		this.#socket.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, method, params, ...(presence ? { presence } : {}) })}\n`,
		);
		return promise;
	}

	close(): void {
		this.#socket.end();
	}
}

const errCode = (msg: Record<string, unknown>) => (msg.error as { code: number } | undefined)?.code;
const errReason = (msg: Record<string, unknown>) =>
	((msg.error as { data?: { reason?: string } } | undefined)?.data ?? {}).reason;

describe("council IPC server tiers (I11, A12)", () => {
	let dir: string;
	let sock: string;
	let server: CouncilIpcServer;
	let polkitAnswer: boolean;
	let polkitCalls: number;
	let controls: Controls;
	const token = crypto.randomBytes(32).toString("hex");
	const key = crypto.randomBytes(32);

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-ipc-"));
		sock = path.join(dir, "omp-council-main.sock");
		polkitAnswer = false;
		polkitCalls = 0;
		controls = { mute: true, deaf: false, blind: false, dnd: false, paused: false };
		const handlers: MethodHandlers = {
			"council.status": () => ({
				install: "main",
				live: true,
				version: "t",
				protocol: 1,
				uptimeMs: 0,
				controls,
				personas: [],
				servers: [],
				degraded: [],
				perception: { screen: false, mic: false },
			}),
			"council.controls.set": ({ controls: patch }) => {
				controls = { ...controls, ...patch };
				return controls;
			},
			"council.watch.confirm": ({ id, active }) => ({
				id,
				personaId: "p",
				description: "d",
				trigger: "t",
				action: "notify",
				createdBy: "yuri",
				status: active ? "active" : "revoked",
			}),
			"council.consent.revoke": () => ({ receiptPath: "/tmp/r" }),
		};
		server = new CouncilIpcServer({
			socketPath: sock,
			token,
			install: "main",
			version: "test",
			isLive: () => true,
			handlers,
			presence: new PresenceVerifier(),
			polkit: async () => {
				polkitCalls++;
				return polkitAnswer;
			},
			peerOf: () => ({ pid: process.pid, uid: process.getuid?.() ?? 0, gid: 0 }),
			resolveTier: (method, params) =>
				method === "council.controls.set"
					? controlsSetTier(controls, (params as { controls: Partial<Controls> }).controls)
					: COUNCIL_IPC_TIERS[method],
		});
		await server.listen();
	});

	afterEach(async () => {
		await server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const hello = (c: RawClient) =>
		c.call("council.hello", { client: "test", protocol: COUNCIL_IPC_PROTOCOL_VERSION, token });

	it("creates the socket owner-only", () => {
		expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
	});

	it("refuses every method before a hello with the right token", async () => {
		const c = await RawClient.open(sock);
		expect(errCode(await c.call("council.status", {}))).toBe(COUNCIL_IPC_ERRORS.unauthorized);
		expect(errCode(await c.call("council.hello", { client: "x", protocol: 1, token: "0".repeat(64) }))).toBe(
			COUNCIL_IPC_ERRORS.unauthorized,
		);
		expect(errCode(await c.call("council.hello", { client: "x", protocol: 999, token }))).toBe(
			COUNCIL_IPC_ERRORS.protocolMismatch,
		);
		expect((await hello(c)).result).toMatchObject({
			protocol: COUNCIL_IPC_PROTOCOL_VERSION,
			install: "main",
			live: true,
		});
		expect((await c.call("council.status", {})).result).toMatchObject({ install: "main" });
		c.close();
	});

	it("refuses a peer running as another uid even with the token", async () => {
		await server.close();
		server = new CouncilIpcServer({
			socketPath: sock,
			token,
			install: "main",
			version: "t",
			isLive: () => true,
			handlers: {},
			presence: new PresenceVerifier(),
			polkit: async () => true,
			peerOf: () => ({ pid: 1, uid: 4242, gid: 4242 }),
			expectedUid: 1000,
		});
		await server.listen();
		const c = await RawClient.open(sock);
		expect(errCode(await hello(c))).toBe(COUNCIL_IPC_ERRORS.unauthorized);
		c.close();
	});

	it("presence tier: token alone is insufficient; a fresh proof from the registering connection passes once", async () => {
		const gui = await RawClient.open(sock);
		await hello(gui);
		const params = { id: "rule-1", active: true };
		expect(errCode(await gui.call("council.watch.confirm", params))).toBe(COUNCIL_IPC_ERRORS.presenceRequired);
		expect((await gui.call("council.presence.register", { key: key.toString("base64") })).result).toEqual({
			ok: true,
		});
		const proof = mintPresenceProof(key, "council.watch.confirm", params);
		expect((await gui.call("council.watch.confirm", params, proof)).result).toMatchObject({ status: "active" });
		// Replay of the same proof is refused.
		const replay = await gui.call("council.watch.confirm", params, proof);
		expect(errCode(replay)).toBe(COUNCIL_IPC_ERRORS.presenceRequired);
		expect(errReason(replay)).toBe("replay");
		// A proof bound to other params does not verify.
		const forged = mintPresenceProof(key, "council.watch.confirm", { id: "other", active: true });
		expect(errReason(await gui.call("council.watch.confirm", params, forged))).toBe("bad_mac");
		// Stale proof.
		const stale = mintPresenceProof(key, "council.watch.confirm", params, Date.now() - 60_000);
		expect(errReason(await gui.call("council.watch.confirm", params, stale))).toBe("skew");
		// Another token holder cannot use the key or register a second one.
		const other = await RawClient.open(sock);
		await hello(other);
		expect(
			errCode(await other.call("council.presence.register", { key: crypto.randomBytes(32).toString("base64") })),
		).toBe(COUNCIL_IPC_ERRORS.tierDenied);
		const stolen = mintPresenceProof(key, "council.watch.confirm", params);
		expect(errReason(await other.call("council.watch.confirm", params, stolen))).toBe("not_registered");
		gui.close();
		other.close();
	});

	it("controls.set: tightening is act; relaxing escalates to relax_privacy (presence + polkit)", async () => {
		const c = await RawClient.open(sock);
		await hello(c);
		expect((await c.call("council.controls.set", { controls: { blind: true } })).result).toMatchObject({
			blind: true,
		});
		const relax = { controls: { mute: false } };
		expect(errCode(await c.call("council.controls.set", relax))).toBe(COUNCIL_IPC_ERRORS.presenceRequired);
		expect(controls.mute).toBe(true);
		await c.call("council.presence.register", { key: key.toString("base64") });
		const denied = await c.call("council.controls.set", relax, mintPresenceProof(key, "council.controls.set", relax));
		expect(errCode(denied)).toBe(COUNCIL_IPC_ERRORS.tierDenied);
		expect(errReason(denied)).toBe("polkit_denied");
		expect(controls.mute).toBe(true);
		polkitAnswer = true;
		expect(
			(await c.call("council.controls.set", relax, mintPresenceProof(key, "council.controls.set", relax))).result,
		).toMatchObject({ mute: false });
		expect(polkitCalls).toBe(2);
		c.close();
	});

	it("consent tier always needs polkit on top of presence", async () => {
		const c = await RawClient.open(sock);
		await hello(c);
		await c.call("council.presence.register", { key: key.toString("base64") });
		const params = { id: "consent-1" };
		expect(
			errReason(
				await c.call("council.consent.revoke", params, mintPresenceProof(key, "council.consent.revoke", params)),
			),
		).toBe("polkit_denied");
		polkitAnswer = true;
		expect(
			(await c.call("council.consent.revoke", params, mintPresenceProof(key, "council.consent.revoke", params)))
				.result,
		).toEqual({
			receiptPath: "/tmp/r",
		});
		c.close();
	});

	it("pushes subscribed events as council.event notifications only", async () => {
		const c = await RawClient.open(sock);
		await hello(c);
		const sub = (await c.call("council.events.subscribe", { topics: ["controls"] })).result as {
			subscriptionId: string;
		};
		const unsubscribed: CouncilEvent = { topic: "notifications", chatId: "c", text: "x", urgency: "low" };
		server.publish(unsubscribed);
		server.publish({ topic: "controls", controls });
		// One round trip on the same socket: frames are ordered, so both notifications have arrived.
		await c.call("council.status", {});
		expect(c.notifications).toHaveLength(1);
		expect(c.notifications[0]).toMatchObject({
			method: "council.event",
			params: { subscriptionId: sub.subscriptionId, event: { topic: "controls" } },
		});
		c.close();
	});

	it("a reader that falls behind still receives every event intact (Bun sockets drop short writes)", async () => {
		const reader = net.createConnection(sock);
		reader.setEncoding("utf8");
		const events: Array<{ params: { event: { message: { id: string; text: string } } } }> = [];
		let buf = "";
		const waiting = new Map<number, () => void>();
		reader.on("data", (chunk: string) => {
			buf += chunk;
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const msg = JSON.parse(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
				if (msg.method) events.push(msg);
				else waiting.get(msg.id)?.();
			}
		});
		const call = (id: number, method: string, params: unknown) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			waiting.set(id, resolve);
			reader.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			return promise;
		};
		const { promise: connected, resolve: onConnect } = Promise.withResolvers<void>();
		reader.once("connect", onConnect);
		await connected;
		await call(1, "council.hello", { client: "slow", protocol: COUNCIL_IPC_PROTOCOL_VERSION, token });
		await call(2, "council.events.subscribe", { topics: ["chat"] });
		reader.pause();
		// 12 frames of ~400 KB (Cyrillic, 2 bytes per letter): far beyond what the socket buffers at once.
		const text = "Десять рабочих дней. ".repeat(10_000);
		const count = 12;
		for (let i = 0; i < count; i++) {
			server.publish({
				topic: "chat",
				message: {
					id: `m${i}`,
					chatId: "c",
					author: { type: "persona", personaId: "vera" },
					at: new Date().toISOString(),
					text,
					status: "pending",
					reactions: {},
					aiGenerated: true,
				},
			});
		}
		reader.resume();
		await call(3, "council.status", {});
		expect(events.map(e => e.params.event.message.id)).toEqual(Array.from({ length: count }, (_, i) => `m${i}`));
		expect(events.every(e => e.params.event.message.text === text)).toBe(true);
		reader.destroy();
	});

	it("a socket handler failure closes the connection instead of leaving it half-alive", async () => {
		await server.close();
		server = new CouncilIpcServer({
			socketPath: sock,
			token,
			install: "main",
			version: "t",
			isLive: () => true,
			handlers: {},
			presence: new PresenceVerifier(),
			polkit: async () => true,
			peerOf: () => {
				throw new Error("peer credentials unavailable");
			},
		});
		await server.listen();
		const client = net.createConnection(sock);
		const { promise: closed, resolve } = Promise.withResolvers<void>();
		client.on("close", () => resolve());
		client.on("error", () => {});
		await closed;
	});

	it("handler failures are written to stderr (the systemd journal), one line each", async () => {
		await server.close();
		server = new CouncilIpcServer({
			socketPath: sock,
			token,
			install: "main",
			version: "t",
			isLive: () => true,
			handlers: {
				"council.status": () => {
					throw new Error("status probe crashed");
				},
			},
			presence: new PresenceVerifier(),
			polkit: async () => true,
			peerOf: () => ({ pid: process.pid, uid: process.getuid?.() ?? 0, gid: 0 }),
		});
		await server.listen();
		const written: string[] = [];
		const original = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			const c = await RawClient.open(sock);
			await hello(c);
			expect(errCode(await c.call("council.status", {}))).toBe(-32603);
			c.close();
		} finally {
			process.stderr.write = original;
		}
		const lines = written.filter(l => l.startsWith("council ipc: handler failed: council.status: "));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("status probe crashed");
		expect(lines[0].trimEnd()).not.toContain("\n");
	});
});
