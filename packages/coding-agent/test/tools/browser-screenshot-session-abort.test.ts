import { describe, expect, it } from "bun:test";
import { whileDrawing } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import type { CDPSession, Page } from "puppeteer-core";

describe("whileDrawing", () => {
	it("stops waiting for a DevTools session at the abort and detaches it once it attaches", async () => {
		const attach = Promise.withResolvers<CDPSession>();
		const detached = Promise.withResolvers<void>();
		const session = {
			send: async () => ({}),
			detach: async () => detached.resolve(),
		} as unknown as CDPSession;
		const page = { createCDPSession: () => attach.promise } as unknown as Page;
		const controller = new AbortController();
		let captured = false;
		const settled = whileDrawing(page, controller.signal, async () => {
			captured = true;
		}).then(
			() => "captured",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		controller.abort(new Error("screenshot deadline"));
		// Everything after the abort runs as microtasks; one macrotask turn drains them.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(Bun.peek.status(settled)).toBe("fulfilled");
		expect(await settled).toContain("screenshot deadline");
		expect(captured).toBe(false);
		attach.resolve(session);
		await detached.promise;
	});

	it("acks every screencast frame while the capture runs, then stops the screencast and detaches", async () => {
		const sent: Array<{ method: string; params?: unknown }> = [];
		const listeners = new Map<string, Set<(event: unknown) => void>>();
		let detached = 0;
		const session = {
			send: async (method: string, params?: unknown) => {
				sent.push({ method, params });
				return {};
			},
			on: (event: string, listener: (event: unknown) => void) => {
				(listeners.get(event) ?? listeners.set(event, new Set()).get(event))?.add(listener);
				return session;
			},
			off: (event: string, listener: (event: unknown) => void) => {
				listeners.get(event)?.delete(listener);
				return session;
			},
			detach: async () => {
				detached++;
			},
		} as unknown as CDPSession;
		const page = { createCDPSession: async () => session } as unknown as Page;
		const frame = (sessionId: number): void => {
			for (const listener of listeners.get("Page.screencastFrame") ?? []) {
				listener({ data: "", metadata: {}, sessionId });
			}
		};
		const result = await whileDrawing(page, undefined, async () => {
			// Chromium sends the next frame only once the previous one is acked.
			frame(1);
			frame(2);
			frame(3);
			return "shot";
		});
		expect(result).toBe("shot");
		expect(sent.map(entry => entry.method)).toEqual([
			"Page.startScreencast",
			"Page.screencastFrameAck",
			"Page.screencastFrameAck",
			"Page.screencastFrameAck",
			"Page.stopScreencast",
		]);
		expect(sent.filter(entry => entry.method === "Page.screencastFrameAck").map(entry => entry.params)).toEqual([
			{ sessionId: 1 },
			{ sessionId: 2 },
			{ sessionId: 3 },
		]);
		expect(detached).toBe(1);
		// A frame after the capture is not acked: the listener is gone.
		frame(4);
		expect(sent.filter(entry => entry.method === "Page.screencastFrameAck")).toHaveLength(3);
	});
});
