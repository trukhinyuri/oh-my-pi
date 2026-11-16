/**
 * Desktop IPC client against the protocol-conformant test daemon: token hello, presence registration,
 * event subscription, tier enforcement (I11), auto-reconnect, and env-only connection targets.
 * Waits are event-driven (client "state"/"event" emissions); timers below are only failure deadlines.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CouncilIpcClient, councilSocketPath } from "../../electron/council-ipc-client.mjs";
import { PresenceAuthority } from "../../electron/council-presence.mjs";
import { TestDaemon } from "./fixture/test-daemon";

let dir: string;
let daemon: TestDaemon;
let client: CouncilIpcClient | null = null;

function waitForEmit<T>(
	c: CouncilIpcClient,
	name: "state" | "event",
	match: (value: T) => boolean,
	deadlineMs = 8000,
): Promise<T> {
	if (name === "state" && match(c.state as T)) return Promise.resolve(c.state as T);
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const deadline = setTimeout(() => {
		c.off(name, on);
		reject(new Error(`no matching "${name}" within ${deadlineMs} ms (state ${c.state.status})`));
	}, deadlineMs);
	const on = (value: T) => {
		if (!match(value)) return;
		clearTimeout(deadline);
		c.off(name, on);
		resolve(value);
	};
	c.on(name, on);
	return promise;
}

const status = (c: CouncilIpcClient, s: string) => waitForEmit<{ status: string }>(c, "state", v => v.status === s);

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-ipc-"));
	daemon = new TestDaemon({ runtimeDir: path.join(dir, "run"), root: path.join(dir, "council") });
	await daemon.start();
});

afterEach(async () => {
	client?.stop();
	client = null;
	await daemon.stop();
	fs.rmSync(dir, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
	return { XDG_RUNTIME_DIR: path.join(dir, "run"), OMP_COUNCIL_ROOT: path.join(dir, "council") };
}

function connect(presenceKey?: string): CouncilIpcClient {
	client = new CouncilIpcClient({ env: env(), presenceKey });
	client.start();
	return client;
}

describe("council IPC client", () => {
	test("hello with the token, registers presence, subscribes, then serves read calls", async () => {
		const c = connect(new PresenceAuthority().keyBase64);
		await status(c, "online");
		const personas = await c.request("council.persona.list", {});
		expect(personas.map((p: { id: string }) => p.id)).toEqual(["vera", "max", "ira"]);
		expect(daemon.calls.slice(0, 3).map(x => x.method)).toEqual([
			"council.hello",
			"council.presence.register",
			"council.events.subscribe",
		]);
	});

	test("a wrong token leaves the client unauthorized (no data)", async () => {
		fs.writeFileSync(path.join(dir, "council", "ipc.token"), "not-the-token");
		const c = connect();
		await status(c, "unauthorized");
		expect(c.state.detail).toBe("token_rejected");
		await expect(c.request("council.persona.list", {})).rejects.toMatchObject({ code: "offline" });
	});

	test("presence-tier methods are refused without a proof and accepted with one", async () => {
		const presence = new PresenceAuthority();
		const c = connect(presence.keyBase64);
		await status(c, "online");
		await expect(c.request("council.call.start", { chatId: "chat-vera" })).rejects.toMatchObject({ code: -32004 });
		const params = { chatId: "chat-vera" };
		const res = await c.request("council.call.start", params, {
			presence: presence.prove("council.call.start", params),
		});
		expect(res.callId).toBeString();
	});

	test("relaxing a control is relax_privacy: refused with the token alone", async () => {
		const c = connect(new PresenceAuthority().keyBase64);
		await status(c, "online");
		await c.request("council.controls.set", { controls: { mute: true } });
		await expect(c.request("council.controls.set", { controls: { mute: false } })).rejects.toMatchObject({
			code: -32004,
		});
	});

	test("forwards daemon events", async () => {
		const c = connect();
		await status(c, "online");
		const event = waitForEmit<{ topic: string; controls?: { blind: boolean } }>(
			c,
			"event",
			e => e.topic === "controls",
		);
		await c.request("council.controls.set", { controls: { blind: true } });
		expect((await event).controls?.blind).toBe(true);
	});

	test("auto-reconnects after the daemon restarts", async () => {
		const c = connect();
		await status(c, "online");
		const offline = status(c, "offline");
		await daemon.stop();
		await offline;
		const online = status(c, "online");
		await daemon.start();
		await online;
		expect(await c.request("council.status", {})).toMatchObject({ protocol: 1 });
	});

	test("connection target comes only from install enum + environment", () => {
		expect(councilSocketPath("main", { XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(
			"/run/user/1000/omp-council-main.sock",
		);
		expect(councilSocketPath("local", { XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(
			"/run/user/1000/omp-council-local.sock",
		);
		for (const bad of ["../../tmp/x", "ws://evil.example", "main?host=evil", ""]) {
			expect(() => councilSocketPath(bad, {})).toThrow();
		}
	});
});
