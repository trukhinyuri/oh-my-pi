import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Goal } from "@oh-my-pi/pi-tui/tools/goal";
import { SessionManager } from "../../src/session/session-manager";
import { buildSessionContext } from "../../src/session/session-context";
import {
	applyModeSetPatch,
	EMPTY_MODE_SET,
	legacyModeOf,
	readModeSet,
	type SessionModeSetPatch,
} from "../../src/session/mode-set";
import type { ModeChangeEntry, SessionEntry } from "../../src/session/session-entries";

const timestamp = "2026-11-01T00:00:00.000Z";
const goal: Goal = {
	id: "goal",
	objective: "Ship",
	status: "active",
	revision: 0,
	tokensUsed: 0,
	timeUsedSeconds: 0,
	createdAt: 1,
	updatedAt: 1,
};

describe("mode sets in the session tree", () => {
	it("patches the selected branch rather than the last file entry", async () => {
		const manager = SessionManager.inMemory();
		try {
			const plan = manager.appendModeSetPatch({
				base: { id: "plan", paused: false, planFilePath: "local://PLAN.md" },
			});
			manager.appendModeSetPatch({ overlays: { multitask: {} } });
			manager.branch(plan);
			const psi = manager.appendModeSetPatch({ overlays: { psi: {} } });
			expect(manager.getModeSetAtLeaf()).toEqual({
				base: { id: "plan", paused: false, planFilePath: "local://PLAN.md" },
				overlays: { psi: {} },
			});
			expect(manager.getEntry(psi)).toMatchObject({
				mode: "plan",
				data: { planFilePath: "local://PLAN.md" },
				modes: manager.getModeSetAtLeaf(),
			});
			manager.appendModeSetPatch({ base: { id: "none" } });
			expect(manager.buildSessionContext().modes.overlays).toEqual({ psi: {} });
		} finally {
			await manager.close();
		}
	});
	it("preserves both overlays across plan exit and goal accounting ticks", async () => {
		const manager = SessionManager.inMemory();
		try {
			manager.appendModeSetPatch({ base: { id: "plan", paused: false } });
			manager.appendModeSetPatch({ overlays: { multitask: {} } });
			manager.appendModeSetPatch({ overlays: { psi: {} } });
			manager.appendModeSetPatch({ base: { id: "none" } });
			expect(manager.buildSessionContext().modes).toEqual({
				base: { id: "none" },
				overlays: { multitask: {}, psi: {} },
			});
			manager.appendModeSetPatch({ overlays: { goal: { paused: false, goal } } });
			manager.appendModeSetPatch({ overlays: { goal: { paused: false, goal: { ...goal, tokensUsed: 12 } } } });
			expect(manager.buildSessionContext().modes.overlays).toMatchObject({
				multitask: {},
				psi: {},
				goal: { goal: { tokensUsed: 12 } },
			});
		} finally {
			await manager.close();
		}
	});
	it("reads a raw legacy JSONL and patches its snapshot without losing it", async () => {
		using dir = TempDir.createSync("@omp-mode-set-");
		const file = dir.join("legacy.jsonl");
		await Bun.write(
			file,
			[
				{ type: "session", version: 3, id: "legacy", timestamp, cwd: dir.path() },
				{ type: "mode_change", id: "plan", parentId: null, timestamp, mode: "plan" },
				{
					type: "mode_change",
					id: "mt",
					parentId: "plan",
					timestamp,
					mode: "multitask",
					data: { previousTools: ["read"] },
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		const manager = await SessionManager.open(file, dir.path());
		try {
			expect(manager.buildSessionContext().modes).toEqual({
				base: { id: "none" },
				overlays: { multitask: {} },
				baselineTools: ["read"],
			});
			manager.appendModeSetPatch({ overlays: { psi: {} } });
			expect(manager.buildSessionContext().modes.overlays).toEqual({ multitask: {}, psi: {} });
		} finally {
			await manager.close();
		}
	});
	it("marks cache resets by effective membership, not by goal usage ticks", () => {
		const entries: SessionEntry[] = [];
		let modes = EMPTY_MODE_SET;
		const append = (patch: SessionModeSetPatch) => {
			modes = applyModeSetPatch(modes, patch);
			const entry: ModeChangeEntry = {
				type: "mode_change",
				id: `m${entries.length}`,
				parentId: entries.at(-1)?.id ?? null,
				timestamp,
				modes,
				...legacyModeOf(modes),
			};
			entries.push(entry);
			entries.push({
				type: "message",
				id: `a${entries.length}`,
				parentId: entry.id,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: "openai-completions",
					provider: "openai",
					model: "test",
					stopReason: "stop",
					timestamp: 1,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			});
		};
		append({ overlays: { multitask: {} } });
		append({ overlays: { goal: { paused: false, goal } } });
		append({ overlays: { goal: { paused: false, goal: { ...goal, tokensUsed: 9 } } } });
		append({ overlays: { psi: {} } });
		append({ overlays: { goal: null }, base: { id: "plan", paused: false } });
		append({ base: { id: "plan", paused: true } });
		append({ base: { id: "vibe" }, overlays: { multitask: { suspendedBy: "vibe" }, psi: { suspendedBy: "vibe" } } });
		expect(buildSessionContext(entries, undefined, undefined, { transcript: true }).cacheMissExplainedAt).toEqual([
			true,
			false,
			false,
			true,
			true,
			true,
			true,
		]);
		expect(readModeSet(entries[0] as ModeChangeEntry).overlays.multitask).toEqual({});
	});
});

describe("stored v1 mode sets enforce the legacy goal integrity rules", () => {
	function v1Entry(modes: unknown, legacyMode: ModeChangeEntry["mode"] = "none"): ModeChangeEntry {
		return { type: "mode_change", id: "m", parentId: null, timestamp, mode: legacyMode, modes } as ModeChangeEntry;
	}

	it("downgrades an unverified complete goal instead of keeping complete", () => {
		const stored = {
			base: { id: "none" },
			overlays: { goal: { paused: false, goal: { ...goal, status: "complete" } } },
		};
		const read = readModeSet(v1Entry(stored));
		expect(read.overlays.goal?.goal.status).not.toBe("complete");
	});

	it("falls back to the legacy projection when the stored goal is partial", () => {
		const partial = {
			base: { id: "none" },
			overlays: { goal: { paused: false, goal: { id: "g1", objective: "only" } } },
		};
		expect(readModeSet(v1Entry(partial)).overlays.goal).toBeUndefined();
	});

	it("rejects a plan base whose planFilePath is not a string", () => {
		const bad = { base: { id: "plan", paused: false, planFilePath: 7 }, overlays: {} };
		expect(readModeSet(v1Entry(bad)).base).toEqual({ id: "none" });
	});
});
