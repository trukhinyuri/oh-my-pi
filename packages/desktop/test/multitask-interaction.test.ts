import { describe, expect, it } from "bun:test";
import { dispatchAccepted, requireAccepted, resolvePromptDispatch } from "../src/multitask-interaction";
import {
	backgroundSessionRows,
	completeQueuedTransfer,
	dispatchQueuedMultitask,
	restoreBackgroundAssociations,
	settlePromptResponse,
} from "../electron/multitask-interaction.mjs";

describe("Desktop multitask interaction", () => {
	// T16: Enter during a running turn reaches the same session; the earlier fork-on-Enter is an opt-in preference.
	it("routes default Send/Enter to the same session and to background only under the opt-in preference", () => {
		expect(resolvePromptDispatch("send", true, "default", ["multitask"])).toBe("steer");
		expect(resolvePromptDispatch("send", true, "default", ["multitask"], "background")).toBe("background");
		expect(resolvePromptDispatch("send", false, "default", ["multitask"])).toBe("send");
		expect(resolvePromptDispatch("send", true, "default", [])).toBe("steer");
		expect(resolvePromptDispatch("send", false, "default", [])).toBe("send");
		for (const mode of ["steer", "queue"] as const) {
			expect(resolvePromptDispatch(mode, true, "default", ["multitask"])).toBe(mode);
		}
	});

	it("keeps plan Send read-only and rejects explicit background shortcuts", () => {
		expect(resolvePromptDispatch("send", true, "plan", ["multitask"])).toBe("steer");
		expect(resolvePromptDispatch("send", false, "plan", ["multitask"])).toBe("send");
		for (const running of [true, false]) {
			expect(() => resolvePromptDispatch("background", running, "plan", ["multitask"])).toThrow(
				"Plan mode is read-only",
			);
		}
	});

	it("rejects offline, failed, unsupported and negative control acknowledgements", () => {
		for (const result of [
			undefined,
			{},
			{ success: false },
			{ accepted: false },
			{ unsupported: true },
			{ outcome: "offline" },
			{ outcome: "failed" },
			{ outcome: "rejected" },
			{ outcome: "promptRequired" },
			{ stopReason: "refusal", outcome: "completed" },
			{ error: "control denied", success: true },
		]) {
			expect(() => requireAccepted(result)).toThrow();
		}
		for (const result of [
			{ success: true },
			{ accepted: true },
			{ outcome: "injected" },
			{ outcome: "started" },
			{ outcome: "completed" },
		]) {
			expect(() => requireAccepted(result)).not.toThrow();
		}
	});

	it("preserves draft and attachments until dispatch resolves, then clears on acceptance", async () => {
		let draft = "independent request";
		const attachment = { id: "image", dataUrl: "data:image/png;base64,aW1hZ2U=" };
		let attachments = [attachment];
		const { promise: pending, resolve: accept } = Promise.withResolvers<void>();
		const dispatched = dispatchAccepted(
			() => pending,
			() => {
				draft = "";
				attachments = [];
			},
		);
		expect(draft).toBe("independent request");
		expect(attachments).toEqual([attachment]);
		accept();
		await dispatched;
		expect(draft).toBe("");
		expect(attachments).toEqual([]);
	});

	it("does not clear draft, image or fake a successful control state after rejection", async () => {
		const draft = { text: "keep me", attachments: [{ id: "image" }] };
		let committed = false;
		await expect(
			dispatchAccepted(
				async () => {
					requireAccepted({ success: false, error: "denied" });
				},
				() => {
					committed = true;
					draft.text = "";
					draft.attachments = [];
				},
			),
		).rejects.toThrow("denied");
		expect(committed).toBe(false);
		expect(draft).toEqual({ text: "keep me", attachments: [{ id: "image" }] });
	});

	it("transfers the exact queued server token to the child without reconstructing images", async () => {
		const calls: Array<[string, unknown]> = [];
		const result = await dispatchQueuedMultitask(
			async (method: string, params: unknown) => {
				calls.push([method, params]);
				return method.endsWith("take")
					? { taken: true, token: "exact-image-and-companions" }
					: { accepted: true, sessionId: "child" };
			},
			{ sessionId: "parent", childSessionId: "child", text: "queued", transferId: "exact-image-and-companions" },
		);
		expect(result.accepted).toBe(true);
		expect(calls).toEqual([
			["_omp/queue/take", { sessionId: "parent", text: "queued", transferId: "exact-image-and-companions" }],
			[
				"_omp/queue/dispatch",
				{
					sessionId: "parent",
					token: "exact-image-and-companions",
					transferId: "exact-image-and-companions",
					childSessionId: "child",
				},
			],
		]);
	});

	it("does not launch an already consumed queue entry", async () => {
		const calls: string[] = [];
		const result = await dispatchQueuedMultitask(
			async (method: string) => {
				calls.push(method);
				return { taken: false };
			},
			{ sessionId: "parent", childSessionId: "child", text: "queued", transferId: "consumed" },
		);
		expect(result.accepted).toBe(false);
		expect(calls).toEqual(["_omp/queue/take"]);
	});

	it("requests idempotent server restoration once after pre-admission rejection or transport failure", async () => {
		for (const throws of [false, true]) {
			const calls: string[] = [];
			const request = async (method: string) => {
				calls.push(method);
				if (method.endsWith("take")) return { taken: true, token: "once" };
				if (method.endsWith("dispatch") && throws) throw new Error("connection lost");
				return { accepted: false, restored: true };
			};
			const result = dispatchQueuedMultitask(request, {
				sessionId: "parent",
				childSessionId: "child",
				text: "queued",
				transferId: "once",
			});
			if (throws) await expect(result).rejects.toThrow("connection lost");
			else expect((await result).accepted).toBe(false);
			expect(calls).toEqual(["_omp/queue/take", "_omp/queue/dispatch", "_omp/queue/restore"]);
		}
	});

	it("restores fork associations after restart without inventing completion", () => {
		const saved = JSON.parse(
			JSON.stringify({
				backgroundSessions: {
					child: { parentId: "parent", sourceSessionId: "wire-parent", cwd: "/workspace" },
					other: { parentId: "other-parent", sourceSessionId: "other-parent", cwd: "/elsewhere" },
				},
			}),
		);
		const associations = restoreBackgroundAssociations(saved.backgroundSessions);
		expect(associations.child).toEqual({ parentId: "parent", sourceSessionId: "wire-parent", cwd: "/workspace" });
		const runtimes = new Map();
		const rows = backgroundSessionRows(associations, "parent", runtimes, 7, { child: "Request" });
		expect(rows.map((row: { id: string; status: string }) => [row.id, row.status])).toEqual([["child", "unknown"]]);
		const child = {
			acpLoaded: true,
			acpGeneration: 7,
			status: "idle",
			activeTurns: 0,
			timeline: [],
			lastStopReason: undefined as string | undefined,
			admissionUncertain: false,
		};
		runtimes.set("child", child);
		expect(backgroundSessionRows(associations, "parent", runtimes, 7, {})[0].status).toBe("unknown");
		child.lastStopReason = "end_turn";
		expect(backgroundSessionRows(associations, "parent", runtimes, 7, {})[0].status).toBe("completed");
		expect(backgroundSessionRows(associations, "parent", runtimes, 8, {})[0].status).toBe("unknown");
		child.admissionUncertain = true;
		expect(backgroundSessionRows(associations, "parent", runtimes, 7, {})[0].status).toBe("unknown");
		expect(Object.keys(restoreBackgroundAssociations({ bad: null, self: { parentId: "self" } }))).toEqual([]);
	});

	it("returns on admission without requiring a completion response or restoring a started token", async () => {
		const { promise: admission, resolve } = Promise.withResolvers<{ accepted: boolean; sessionId: string }>();
		const calls: string[] = [];
		let activeToken = "";
		const dispatched = dispatchQueuedMultitask(
			async (method: string, params: { transferId?: string }) => {
				calls.push(method);
				if (method.endsWith("take")) {
					activeToken = params.transferId || "";
					return { taken: true, token: activeToken };
				}
				return admission;
			},
			{ sessionId: "parent", childSessionId: "child", text: "queued", transferId: "active" },
		);
		resolve({ accepted: true, sessionId: "child" });
		expect(await dispatched).toEqual({ accepted: true, sessionId: "child" });
		expect(activeToken).toBe("active");
		expect(calls).toEqual(["_omp/queue/take", "_omp/queue/dispatch"]);
	});

	it("preserves ambiguous started-token ownership when restoration cannot be confirmed", async () => {
		for (const restoration of [
			{ restored: false, pending: true },
			{ restored: false, consumed: true },
		]) {
			let error: unknown;
			try {
				await dispatchQueuedMultitask(
					async (method: string) => {
						if (method.endsWith("take")) return { taken: true, token: "owned" };
						if (method.endsWith("dispatch")) throw new Error("connection lost after admission");
						return restoration;
					},
					{ sessionId: "parent", childSessionId: "child", text: "queued", transferId: "owned" },
				);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(Error);
			expect((error as Error & { queueRestored: boolean }).queueRestored).toBe(false);
		}
	});

	it("recovers a timed-out take acknowledgement through caller-known IPC identity, including restore-before-take", async () => {
		for (const takeArrivesFirst of [true, false]) {
			const original = { text: "queued", image: { data: "original-image" }, companion: "expanded prompt" };
			let queue = [original];
			const transfers = new Map<string, "taken" | "restored">();
			let dispatches = 0;
			let delayedTake: (() => { taken: boolean; token: string; restored?: boolean }) | undefined;
			let firstTake = true;
			const request = async (method: string, params: { sessionId: string; transferId?: string; token?: string }) => {
				const id = params.transferId || params.token || "";
				expect(id).toBe("recoverable-transfer");
				if (method === "_omp/queue/take") {
					const applyTake = () => {
						if (transfers.get(id) === "restored") return { taken: false, restored: true, token: id };
						if (!transfers.has(id)) {
							transfers.set(id, "taken");
							queue = [];
						}
						return { taken: true, token: id };
					};
					if (firstTake) {
						firstTake = false;
						delayedTake = applyTake;
						if (takeArrivesFirst) applyTake();
						throw new Error("take response timed out");
					}
					return applyTake();
				}
				if (method === "_omp/queue/restore") {
					if (transfers.get(id) === "taken") queue = [original];
					transfers.set(id, "restored");
					return { restored: true };
				}
				dispatches += 1;
				return { accepted: true };
			};
			const params = {
				sessionId: "parent",
				childSessionId: "child",
				text: "queued",
				transferId: "recoverable-transfer",
			};
			await expect(dispatchQueuedMultitask(request, params)).rejects.toThrow("take response timed out");
			expect(delayedTake?.()).toEqual({ taken: false, restored: true, token: "recoverable-transfer" });
			expect(queue).toEqual([original]);
			expect(queue[0]).toBe(original);
			expect((await dispatchQueuedMultitask(request, params)).accepted).toBe(false);
			expect(dispatches).toBe(0);
			expect(queue).toEqual([original]);
		}
	});

	it("settles a raw ordinary ACP provider failure as failed rather than completed", async () => {
		const runtime = {
			sessionId: "child",
			acpLoaded: true,
			acpGeneration: 7,
			activeTurns: 1,
			status: "running",
			lastStopReason: "",
			timeline: [],
		};
		const calls: string[] = [];
		const request = async (method: string) => {
			calls.push(method);
			return { stopReason: "end_turn", _meta: { ompError: "provider quota exhausted", ompStopReason: "error" } };
		};
		const response = await request("session/prompt");
		const result = settlePromptResponse(runtime, response, (rt: typeof runtime, reason: string, error?: Error) => {
			rt.activeTurns -= 1;
			rt.lastStopReason = reason;
			rt.status = error ? "error" : "idle";
		});
		expect(result).toEqual({ stopReason: "error", outcome: "failed", error: "provider quota exhausted" });
		expect(() => requireAccepted(result)).toThrow("provider quota exhausted");
		expect(calls).toEqual(["session/prompt"]);
		const associations = { child: { parentId: "parent", sourceSessionId: "parent", cwd: "/workspace" } };
		expect(backgroundSessionRows(associations, "parent", new Map([["child", runtime]]), 7, {})[0].status).toBe(
			"failed",
		);
		for (const reason of ["cancelled", "refusal"]) {
			const terminal = settlePromptResponse(
				runtime,
				{ stopReason: reason },
				(_rt: typeof runtime, stopReason: string) => {
					expect(stopReason).toBe(reason);
				},
			);
			expect(terminal.stopReason).toBe(reason);
		}
	});

	it("settles fatal queued IPC completion only for its owning child and token, leaving the parent running", async () => {
		const child = {
			sessionId: "child",
			acpLoaded: true,
			acpGeneration: 7,
			activeTurns: 1,
			status: "running",
			lastStopReason: "",
			timeline: [],
			queuedTransferToken: "fatal-transfer" as string | null,
			admissionUncertain: false,
		};
		const parent = { ...child, sessionId: "parent", queuedTransferToken: null };
		const runtimes = new Map([
			["child", child],
			["parent", parent],
		]);
		const associations = { child: { parentId: "parent", sourceSessionId: "parent", cwd: "/workspace" } };
		const ipcCalls: string[] = [];
		const admitted = await dispatchQueuedMultitask(
			async (method: string, params: { transferId?: string }) => {
				ipcCalls.push(method);
				return method.endsWith("take")
					? { taken: true, token: params.transferId }
					: { accepted: true, sessionId: "child" };
			},
			{ sessionId: "parent", childSessionId: "child", text: "queued", transferId: "fatal-transfer" },
		);
		expect(admitted.accepted).toBe(true);
		expect(child.activeTurns).toBe(1);
		let settlements = 0;
		const endTurn = (rt: typeof child, reason: string, error?: Error) => {
			settlements += 1;
			rt.activeTurns -= 1;
			rt.lastStopReason = reason;
			rt.status = error ? "error" : "idle";
		};
		const completion = {
			sessionId: "child",
			sourceSessionId: "parent",
			token: "fatal-transfer",
			stopReason: "end_turn",
			fatal: true,
			error: "provider authentication failed",
		};
		expect(completeQueuedTransfer(associations, runtimes, { ...completion, token: "wrong" }, endTurn)).toBe(false);
		expect(
			completeQueuedTransfer(associations, runtimes, { ...completion, sourceSessionId: "other-parent" }, endTurn),
		).toBe(false);
		expect(completeQueuedTransfer(associations, runtimes, completion, endTurn)).toBe(true);
		expect(completeQueuedTransfer(associations, runtimes, completion, endTurn)).toBe(false);
		expect(settlements).toBe(1);
		expect(child.status).toBe("error");
		expect(parent.status).toBe("running");
		expect(parent.activeTurns).toBe(1);
		expect(ipcCalls).toEqual(["_omp/queue/take", "_omp/queue/dispatch"]);
		expect(backgroundSessionRows(associations, "parent", runtimes, 7, {})[0].status).toBe("failed");
	});
});
