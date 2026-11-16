import { describe, expect, it } from "bun:test";
import {
	planParentDeletion,
	settleBackgroundRequestItem,
	startBackgroundRequest,
} from "../electron/multitask-interaction.mjs";
import { ompCapabilities, promptRequestForKey, routePrompt } from "../electron/prompt-routing.mjs";
import { resolvePromptDispatch, runningTurnHint } from "../src/multitask-interaction";

type Key = { key: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean };
const ENTER: Key = { key: "Enter" };
const ALT_ENTER: Key = { key: "Enter", altKey: true };
const CTRL_ALT_ENTER: Key = { key: "Enter", altKey: true, ctrlKey: true };
const CMD_ALT_ENTER: Key = { key: "Enter", altKey: true, metaKey: true };
const CTRL_SHIFT_ENTER: Key = { key: "Enter", shiftKey: true, ctrlKey: true };
const CMD_SHIFT_ENTER: Key = { key: "Enter", shiftKey: true, metaKey: true };
const SHIFT_ENTER: Key = { key: "Enter", shiftKey: true };

/** What a key press does in the composer: the routed mode, "newline", or "rejected". */
function press(key: Key, running: boolean, overlays: string[], base = "default", enterWhileBusy?: string): string {
	const requested = promptRequestForKey(key, running);
	if (!requested) return "newline";
	const route = routePrompt({ requested, running, base, overlays, enterWhileBusy });
	return route.error ? "rejected" : route.mode;
}

describe("Desktop prompt routing (A12)", () => {
	it("sends plain Enter to the same session whether or not Multitask is on", () => {
		for (const overlays of [[], ["multitask"], ["multitask", "psi"]]) {
			expect(press(ENTER, true, overlays)).toBe("steer");
			expect(press(ENTER, false, overlays)).toBe("send");
			expect(press(ALT_ENTER, true, overlays)).toBe("steer");
			expect(press(ALT_ENTER, false, overlays)).toBe("steer");
		}
	});

	it("starts a background request only through the explicit chord", () => {
		for (const overlays of [[], ["multitask"]]) {
			for (const running of [true, false]) {
				expect(press(CTRL_ALT_ENTER, running, overlays)).toBe("background");
				expect(press(CMD_ALT_ENTER, running, overlays)).toBe("background");
			}
		}
	});

	it("queues only while a turn runs and otherwise leaves Shift+Enter a newline", () => {
		for (const overlays of [[], ["multitask"]]) {
			expect(press(CTRL_SHIFT_ENTER, true, overlays)).toBe("queue");
			expect(press(CMD_SHIFT_ENTER, true, overlays)).toBe("queue");
			expect(press(CTRL_SHIFT_ENTER, false, overlays)).toBe("newline");
			expect(press(SHIFT_ENTER, true, overlays)).toBe("newline");
			expect(press(SHIFT_ENTER, false, overlays)).toBe("newline");
		}
	});

	it("routes the Start Multitasking button to background regardless of the overlay", () => {
		for (const overlays of [[], ["multitask"]]) {
			for (const running of [true, false]) {
				expect(routePrompt({ requested: "background", running, base: "default", overlays })).toEqual({
					mode: "background",
				});
			}
		}
	});

	it("keeps Plan read-only: Enter steers and every explicit background request is refused", () => {
		expect(press(ENTER, true, ["multitask"], "plan")).toBe("steer");
		expect(press(ENTER, true, ["multitask"], "plan", "background")).toBe("steer");
		expect(press(ENTER, false, ["multitask"], "plan")).toBe("send");
		for (const running of [true, false]) {
			expect(press(CTRL_ALT_ENTER, running, ["multitask"], "plan")).toBe("rejected");
			const route = routePrompt({ requested: "background", running, base: "plan", overlays: ["multitask"] });
			expect(route.error).toContain("Build in Parallel");
			expect(() => resolvePromptDispatch("background", running, "plan", ["multitask"])).toThrow(
				"Plan mode is read-only",
			);
		}
	});

	it("restores Enter-starts-a-background-request only under the preference and only with Multitask on", () => {
		expect(press(ENTER, true, ["multitask"], "default", "background")).toBe("background");
		expect(press(ENTER, true, [], "default", "background")).toBe("steer");
		expect(press(ENTER, false, ["multitask"], "default", "background")).toBe("send");
		expect(press(ALT_ENTER, true, ["multitask"], "default", "background")).toBe("steer");
		// An unknown stored value is not a reason to fork.
		expect(press(ENTER, true, ["multitask"], "default", "fork")).toBe("steer");
		expect(resolvePromptDispatch("send", true, "default", ["multitask"], "background")).toBe("background");
		expect(resolvePromptDispatch("send", true, "default", ["multitask"])).toBe("steer");
	});
});

describe("Running-turn hint", () => {
	it("names the keys the composer really handles", () => {
		const hint = runningTurnHint({ base: "default", overlays: ["multitask"] });
		expect(hint).toContain("Enter sends to this session");
		expect(hint).toContain("Ctrl/Cmd+Alt+Enter background request");
		expect(hint).toContain("Ctrl/Cmd+Shift+Enter queue");
		expect(hint).toContain("Esc stop");
		expect(hint).not.toContain("Alt+Enter to steer");
	});

	it("follows the routing table when Enter is configured to start a background request", () => {
		const legacy = runningTurnHint({ base: "default", overlays: ["multitask"], enterWhileBusy: "background" });
		expect(legacy).toContain("Enter starts a background request");
		expect(legacy).toContain("Alt+Enter sends to this session");
		// The preference changes nothing while Multitask is off.
		expect(runningTurnHint({ base: "default", overlays: [], enterWhileBusy: "background" })).toContain(
			"Enter sends to this session",
		);
	});

	it("does not advertise a background chord that would be refused", () => {
		expect(runningTurnHint({ base: "plan", overlays: ["multitask"] })).not.toContain("background");
		expect(runningTurnHint({ base: "default", overlays: [], backgroundAvailable: false })).not.toContain(
			"background",
		);
	});
});

describe("Capability negotiation", () => {
	it("treats only explicit booleans under initialize._meta.omp as support", () => {
		expect(ompCapabilities({ _meta: { omp: { independentFork: true, preparedQueueTransfer: true } } })).toEqual({
			independentFork: true,
			preparedQueueTransfer: true,
		});
		for (const initialize of [
			undefined,
			null,
			{},
			{ _meta: {} },
			{ _meta: { omp: null } },
			{ agentInfo: { name: "omp" }, agentCapabilities: { sessionCapabilities: { fork: {} } } },
			{ _meta: { omp: { independentFork: "true", preparedQueueTransfer: 1 } } },
		]) {
			expect(ompCapabilities(initialize)).toEqual({ independentFork: false, preparedQueueTransfer: false });
		}
	});
});

type Item = {
	kind: string;
	id: string;
	title: string;
	status: string;
	childSessionId?: string;
	error?: string;
	enabledOverlay?: string;
};

function harness(overrides: Record<string, unknown> = {}) {
	const calls: string[] = [];
	const snapshots: Item[] = [];
	let overlay = false;
	const io = {
		base: "default",
		offline: false,
		capabilities: () => ({ independentFork: true, preparedQueueTransfer: true }),
		connect: async () => {
			calls.push("connect");
		},
		overlayActive: () => overlay,
		enableOverlay: async () => {
			calls.push("enableOverlay");
			overlay = true;
		},
		forkChild: async () => {
			calls.push("fork");
			return "child";
		},
		promptChild: async () => {
			calls.push("prompt");
			return { outcome: "started" };
		},
		transferQueued: async () => {
			calls.push("transfer");
			return { accepted: true };
		},
		discardChild: async (id: string) => {
			calls.push(`discard:${id}`);
		},
		feedback: (item: Item) => {
			snapshots.push({ ...item });
		},
		genId: () => "request-1",
		now: () => 1000,
		...overrides,
	};
	return { io, calls, snapshots };
}

describe("Background request dispatch", () => {
	it("shows the request in the parent thread before the fork and links it to the child once admitted", async () => {
		const { promise: forked, resolve: finishFork } = Promise.withResolvers<string>();
		const { io, snapshots } = harness({ overlayActive: () => true, forkChild: () => forked });
		const pending = startBackgroundRequest(io, { text: "Audit the release notes\nand list every gap" });
		await Bun.sleep(0);
		expect(snapshots.at(-1)).toMatchObject({
			kind: "background_request",
			title: "Audit the release notes",
			status: "starting",
		});
		expect(snapshots.at(-1)?.childSessionId).toBeUndefined();
		finishFork("child");
		const result = await pending;
		expect(result).toMatchObject({ outcome: "started", sessionId: "child", requestItemId: "request-1" });
		expect(snapshots.at(-1)).toMatchObject({ status: "running", childSessionId: "child" });
		expect(snapshots.map(snapshot => snapshot.status)).not.toContain("completed");
	});

	it("reports the child's real ending and never rewrites a settled request", () => {
		const item: Item = { kind: "background_request", id: "r", title: "t", status: "running" };
		expect(settleBackgroundRequestItem(item, { stopReason: "cancelled" })).toBe(true);
		expect(item.status).toBe("cancelled");
		expect(settleBackgroundRequestItem(item, { stopReason: "end_turn" })).toBe(false);
		expect(item.status).toBe("cancelled");
		const failed: Item = { kind: "background_request", id: "r", title: "t", status: "running" };
		settleBackgroundRequestItem(failed, { stopReason: "end_turn", error: "provider quota exhausted" });
		expect(failed).toMatchObject({ status: "failed", error: "provider quota exhausted" });
		for (const stopReason of ["error", "refusal"]) {
			const refused: Item = { kind: "background_request", id: "r", title: "t", status: "running" };
			settleBackgroundRequestItem(refused, { stopReason });
			expect(refused.status).toBe("failed");
		}
		const done: Item = { kind: "background_request", id: "r", title: "t", status: "starting" };
		settleBackgroundRequestItem(done, { stopReason: "end_turn" });
		expect(done.status).toBe("completed");
	});

	it("says so in the parent thread when it had to turn Multitask on, and stays quiet when it was on", async () => {
		const off = harness();
		const result = await startBackgroundRequest(off.io, { text: "work" });
		expect(off.calls).toEqual(["connect", "enableOverlay", "fork", "prompt"]);
		expect(result.enabledOverlay).toBe("multitask");
		expect(off.snapshots.at(-1)?.enabledOverlay).toBe("multitask");
		const on = harness({ overlayActive: () => true });
		const quiet = await startBackgroundRequest(on.io, { text: "work" });
		expect(on.calls).toEqual(["connect", "fork", "prompt"]);
		expect(quiet.enabledOverlay).toBeUndefined();
		expect(on.snapshots.at(-1)?.enabledOverlay).toBeUndefined();
	});

	it("removes the forked child when a queue transfer is refused and reports the request as failed", async () => {
		const { io, calls, snapshots } = harness({
			overlayActive: () => true,
			transferQueued: async () => ({ accepted: false, error: "This request is no longer queued." }),
		});
		const result = await startBackgroundRequest(io, { text: "queued", queuedText: "queued" });
		expect(result).toEqual({ outcome: "rejected", error: "This request is no longer queued." });
		expect(calls).toEqual(["connect", "fork", "discard:child"]);
		expect(snapshots.at(-1)).toMatchObject({ status: "failed", error: "This request is no longer queued." });
		expect(snapshots.at(-1)?.childSessionId).toBeUndefined();
	});

	it("removes the child when the transfer failed and the queue was restored, but keeps one that may have started", async () => {
		const restored = harness({
			overlayActive: () => true,
			transferQueued: async () => {
				throw Object.assign(new Error("connection lost"), { queueRestored: true });
			},
		});
		await expect(startBackgroundRequest(restored.io, { text: "q", queuedText: "q" })).rejects.toThrow(
			"connection lost",
		);
		expect(restored.calls).toContain("discard:child");
		expect(restored.snapshots.at(-1)).toMatchObject({ status: "failed" });

		const ambiguous = harness({
			overlayActive: () => true,
			transferQueued: async () => {
				throw Object.assign(new Error("connection lost after admission"), { queueRestored: false });
			},
		});
		await expect(startBackgroundRequest(ambiguous.io, { text: "q", queuedText: "q" })).rejects.toThrow(
			"connection lost after admission",
		);
		expect(ambiguous.calls).not.toContain("discard:child");
		expect(ambiguous.snapshots.at(-1)).toMatchObject({ status: "unknown", childSessionId: "child" });
	});

	it("removes a child whose first prompt was never admitted", async () => {
		const { io, calls, snapshots } = harness({
			overlayActive: () => true,
			promptChild: async () => ({ outcome: "failed", stopReason: "refusal", error: "omp acp is unavailable." }),
		});
		const result = await startBackgroundRequest(io, { text: "work" });
		expect(result).toMatchObject({ outcome: "failed", error: "omp acp is unavailable." });
		expect(calls).toEqual(["connect", "fork", "discard:child"]);
		expect(snapshots.at(-1)).toMatchObject({ status: "failed", error: "omp acp is unavailable." });
	});

	it("refuses before forking when the agent did not negotiate the extension it needs", async () => {
		const noFork = harness({ capabilities: () => ({ independentFork: false, preparedQueueTransfer: true }) });
		const refused = await startBackgroundRequest(noFork.io, { text: "work" });
		expect(refused.outcome).toBe("rejected");
		expect(refused.error).toContain("background requests");
		expect(noFork.calls).not.toContain("fork");
		expect(noFork.calls).not.toContain("enableOverlay");

		const noTransfer = harness({ capabilities: () => ({ independentFork: true, preparedQueueTransfer: false }) });
		const kept = await startBackgroundRequest(noTransfer.io, { text: "queued", queuedText: "queued" });
		expect(kept.outcome).toBe("rejected");
		expect(kept.error).toContain("stays queued");
		expect(noTransfer.calls).not.toContain("fork");
		// The same agent can still take a typed background request.
		const typed = await startBackgroundRequest(noTransfer.io, { text: "work" });
		expect(typed.outcome).toBe("started");
	});

	it("refuses Plan and offline sources without creating anything", async () => {
		const plan = harness({ base: "plan" });
		expect((await startBackgroundRequest(plan.io, { text: "work" })).error).toContain("Plan mode is read-only");
		const offline = harness({ offline: true, offlineError: "omp acp is unavailable." });
		expect(await startBackgroundRequest(offline.io, { text: "work" })).toEqual({
			outcome: "offline",
			error: "omp acp is unavailable.",
		});
		expect([...plan.calls, ...offline.calls]).toEqual([]);
		expect([...plan.snapshots, ...offline.snapshots]).toEqual([]);
	});
});

describe("Deleting a parent with background requests", () => {
	const associations = {
		running: { parentId: "parent", sourceSessionId: "parent", cwd: "/w" },
		done: { parentId: "parent", sourceSessionId: "parent", cwd: "/w" },
		foreign: { parentId: "other", sourceSessionId: "other", cwd: "/w" },
	};
	const child = (status: string, activeTurns: number, lastStopReason?: string) => ({
		acpLoaded: true,
		acpGeneration: 3,
		status,
		activeTurns,
		lastStopReason,
		timeline: [],
	});
	const runtimes = new Map([
		["running", child("running", 1)],
		["done", child("idle", 0, "end_turn")],
		["foreign", child("running", 1)],
	]);
	const titles = { running: "Audit the release notes" };

	it("asks first, naming the requests that are still running", () => {
		const plan = planParentDeletion(associations, "parent", runtimes, 3, titles);
		expect(plan.needsConfirmation).toBe(true);
		expect(plan.running).toEqual([{ sessionId: "running", title: "Audit the release notes" }]);
		expect(plan.cancel).toEqual([]);
	});

	it("cancels or keeps the running requests only on an explicit decision", () => {
		const cancel = planParentDeletion(associations, "parent", runtimes, 3, titles, "cancel");
		expect(cancel).toMatchObject({ needsConfirmation: false, cancel: ["running"], detach: ["running", "done"] });
		const keep = planParentDeletion(associations, "parent", runtimes, 3, titles, "keep");
		expect(keep).toMatchObject({ needsConfirmation: false, cancel: [], detach: ["running", "done"] });
	});

	it("deletes without a question when nothing is running", () => {
		const idle = new Map([["done", child("idle", 0, "end_turn")]]);
		const plan = planParentDeletion(associations, "parent", idle, 3, titles);
		expect(plan).toMatchObject({ needsConfirmation: false, running: [], cancel: [] });
	});
});
