import { describe, expect, it, spyOn } from "bun:test";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { RelayBridge, type RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import {
	relayExtensionFiles,
	unpackedExtensionId,
	writeRelayExtension,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import {
	EXTENSION_RELOAD_PROTOCOL_VERSION,
	stampRelayExtensionScript,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";

const flush = async () => {
	for (let i = 0; i < 30; i++) await Promise.resolve();
};
class Socket implements RelaySocket {
	messages: Array<Record<string, unknown>> = [];
	closed = false;
	send(text: string) {
		this.messages.push(JSON.parse(text));
	}
	close() {
		this.closed = true;
	}
}
function hello(bridge: RelayBridge, socket: Socket, hash?: string, extensionId = "abcdefghijklmnopabcdefghijklmnop") {
	bridge.extConnected(socket, extensionId);
	bridge.extMessage(
		socket,
		JSON.stringify({
			t: "hello",
			instanceId: "fixture",
			browserSession: "run",
			userAgent: "test",
			browserVersion: "Chrome/test",
			discardedTabsProtocol: 1,
			ompVersion: VERSION,
			ompScriptSha256: hash,
			reloadProtocol: EXTENSION_RELOAD_PROTOCOL_VERSION,
			tabs: [],
			attachedTabIds: [],
		}),
	);
}

describe("relay idle update admission", () => {
	it("counts accepted upgrades before onopen and fences only after existing clients leave", async () => {
		const bridge = new RelayBridge();
		expect(bridge.idleForUpdate).toBe(true);
		expect(bridge.reserveCdpAdmission()).toBe(true);
		expect(bridge.idleForUpdate).toBe(false);
		const client = bridge.cdpConnected(new Socket());
		bridge.releaseCdpAdmission();
		expect(bridge.idleForUpdate).toBe(false);
		bridge.cdpClosed(client);
		await flush();
		expect(bridge.idleForUpdate).toBe(true);
	});

	it("defers same-version reload for both clients and pending admissions, then verifies the loaded digest", async () => {
		let updates = 0;
		const wanted = "a".repeat(64);
		const bridge = new RelayBridge({
			extensionScriptSha256: wanted,
			updateExtension: async () => {
				updates++;
				return true;
			},
		});
		const client = bridge.cdpConnected(new Socket());
		const old = new Socket();
		hello(bridge, old, "b".repeat(64));
		await flush();
		expect(updates).toBe(0);
		expect(old.closed).toBe(false);
		expect(bridge.reserveCdpAdmission()).toBe(true);
		bridge.cdpClosed(client);
		await flush();
		expect(updates).toBe(0);
		bridge.releaseCdpAdmission();
		await flush();
		expect(updates).toBe(1);
		expect(old.closed).toBe(true);
		expect(old.messages.some(message => message.t === "reload")).toBe(true);
		expect(bridge.versionInfo("ws://fixture/cdp").ompExtensionScriptSha256).toBe("");
		const current = new Socket();
		hello(bridge, current, wanted);
		await flush();
		expect(updates).toBe(1);
		expect(current.closed).toBe(false);
		expect(bridge.versionInfo("ws://fixture/cdp").ompExtensionScriptSha256).toBe(wanted);
	});

	it("does not accept a new CDP admission during an extension rewrite", async () => {
		const writing = Promise.withResolvers<boolean>();
		const bridge = new RelayBridge({ extensionScriptSha256: "a".repeat(64), updateExtension: () => writing.promise });
		hello(bridge, new Socket(), "b".repeat(64));
		expect(bridge.reserveCdpAdmission()).toBe(false);
		expect(bridge.idleForUpdate).toBe(false);
		writing.resolve(true);
		await flush();
	});

	it.each([false, true])(
		"same-version updater reloads only the already-published matching payload (%p)",
		async matching => {
			const home = await TempDir.create("@omp-maintenance-payload-");
			const dir = home.join("extension");
			await writeRelayExtension(dir, VERSION);
			const payload = matching
				? relayExtensionFiles(VERSION)["background.js"]!
				: stampRelayExtensionScript("// a different local rebuild\n", VERSION);
			await Bun.write(`${dir}/background.js`, payload);
			const settled = Promise.withResolvers<void>();
			const server = startRelayServer({
				port: await findFreeCdpPort(),
				group: false,
				extensionDir: dir,
				log: message => {
					if (message === "extension reloading into update" || message === "extension update stopped")
						settled.resolve();
				},
			});
			try {
				const id = await unpackedExtensionId(dir);
				if (!id) throw new Error("missing fixture extension id");
				const socket = new Socket();
				hello(server.bridge, socket, "b".repeat(64), id);
				await settled.promise;
				expect(await Bun.file(`${dir}/background.js`).text()).toBe(payload);
				expect(socket.messages.some(message => message.t === "reload")).toBe(matching);
				expect(socket.closed).toBe(matching);
			} finally {
				server.stop();
				await home.remove();
			}
		},
	);

	it("queues a generation-guarded native request without disconnecting clients and fences later upgrades at idle", async () => {
		const port = await findFreeCdpPort();
		const server = startRelayServer({ port, group: false, allowUpdateExit: true });
		const root = `http://127.0.0.1:${port}`;
		const clients: WebSocket[] = [];
		const open = async () => {
			const socket = new WebSocket(`ws://127.0.0.1:${port}/cdp`);
			clients.push(socket);
			const opened = Promise.withResolvers<void>();
			socket.addEventListener("open", () => opened.resolve(), { once: true });
			socket.addEventListener("error", () => opened.reject(new Error("open failed")), { once: true });
			await opened.promise;
			return socket;
		};
		try {
			const status: unknown = await (await fetch(`${root}/json/version`)).json();
			if (!isRecord(status)) throw new Error("invalid relay status");
			expect(status.ompRelayMaintenance).toBe(1);
			const generation = status.ompRelayGeneration;
			if (typeof generation !== "string") throw new Error("missing generation");
			const headers = { "x-omp-relay-maintenance": "1", "if-match": generation };
			expect(
				(
					await fetch(`${root}/maintenance/update`, {
						method: "POST",
						headers: { ...headers, origin: "https://example.com" },
					})
				).status,
			).toBe(403);
			expect(
				(
					await fetch(`${root}/maintenance/update`, {
						method: "POST",
						headers: { ...headers, "if-match": "stale" },
					})
				).status,
			).toBe(409);
			expect(server.takeIdleUpdate()).toBe(false);
			const first = await open();
			expect((await fetch(`${root}/maintenance/update`, { method: "POST", headers })).status).toBe(202);
			expect(server.takeIdleUpdate()).toBe(false);
			const second = await open(); // Queuing does not disrupt or freeze an active profile's work.
			expect(first.readyState).toBe(WebSocket.OPEN);
			expect(second.readyState).toBe(WebSocket.OPEN);
			const ended = Promise.withResolvers<void>();
			const cdpClosed = server.bridge.cdpClosed.bind(server.bridge);
			const observed = spyOn(server.bridge, "cdpClosed").mockImplementation(id => {
				cdpClosed(id);
				if (server.bridge.cdpClientCount === 0) ended.resolve();
			});
			try {
				for (const socket of clients) socket.close();
				await ended.promise;
			} finally {
				observed.mockRestore();
			}
			expect(server.bridge.cdpClientCount).toBe(0);
			expect(server.takeIdleUpdate()).toBe(true);
			expect(server.takeIdleUpdate()).toBe(false);
			expect((await fetch(`${root}/cdp`)).status).toBe(503);
		} finally {
			for (const socket of clients) socket.close();
			server.stop();
		}
	});
});
