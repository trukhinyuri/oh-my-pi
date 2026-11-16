import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { readOwnedSessionArtifact } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-artifacts";
import { mapAgentSessionEventToAcpSessionUpdates } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	ArtifactManager,
	issuedToolCapture,
	readArtifactOwnershipRecord,
} from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { toolResult } from "@oh-my-pi/pi-coding-agent/tools/tool-result";
import type { OutputMeta } from "@oh-my-pi/pi-tui/tools/output-meta";
import { TempDir } from "@oh-my-pi/pi-utils";

type CaptureDetails = { meta?: OutputMeta; [key: string]: unknown };
type CaptureResult = AgentToolResult<CaptureDetails>;

const TEXT = `\uFEFFhead\r\n\u001b[31m${"x".repeat(4096)}\u001b[0m после\n`;

function captureTool(run: () => Promise<CaptureResult>) {
	return wrapToolWithMetaNotice({
		name: "capture",
		label: "capture",
		description: "capture",
		parameters: Type.Object({}),
		execute: async (_toolCallId: string, _params: unknown): Promise<CaptureResult> => run(),
	});
}

/** The real bounded-capture path: the allocator issues the id, the builder reports it in meta. */
async function bounded(manager: SessionManager, text = TEXT): Promise<CaptureResult> {
	const builder = toolResult<CaptureDetails>({});
	await builder.boundedText(text, {
		maxBytes: 4,
		toolName: "bash",
		allocateArtifact: toolType => manager.allocateArtifactPath(toolType),
	});
	return builder.done();
}

function reportedId(result: CaptureResult): string {
	const id = result.details?.meta?.truncation?.artifactId;
	if (!id) throw new Error("Expected a stored capture id");
	return id;
}

/** Tool output that only claims a stored capture id. */
function naming(artifactId: string): CaptureResult {
	return {
		content: [{ type: "text", text: "preview" }],
		details: {
			meta: {
				truncation: {
					direction: "head",
					truncatedBy: "bytes",
					totalLines: 1,
					totalBytes: 1,
					outputLines: 1,
					outputBytes: 1,
					artifactId,
				},
			},
		},
	};
}

/** `_meta` of the terminal live (or replay) `tool_call_update`; the notification itself carries none. */
function endMeta(toolCallId: string, result: unknown, live = true): unknown {
	const [notification] = mapAgentSessionEventToAcpSessionUpdates(
		{ type: "tool_execution_end", toolCallId, toolName: "capture", isError: false, result } as AgentSessionEvent,
		"protocol-handle",
		live ? { liveArtifactRefs: true } : {},
	);
	if (!notification) throw new Error("Expected a tool_call_update");
	expect(Object.keys(notification)).toEqual(["sessionId", "update"]);
	const update: unknown = notification.update;
	return typeof update === "object" && update !== null && "_meta" in update ? update._meta : undefined;
}

function ref(artifactId: string, ownerSessionId: string) {
	return { omp: { artifactRef: { artifactId, ownerSessionId } } };
}

async function readAll(manager: SessionManager, artifactId: string, ifOwnerSessionId?: string) {
	const pages: Buffer[] = [];
	let offset = 0;
	let version: string | undefined;
	let owner: string | null | undefined;
	for (;;) {
		const page = await readOwnedSessionArtifact(manager, {
			sessionId: "protocol-handle",
			artifactId,
			offset,
			maxBytes: 1000,
			ifVersion: version,
			ifOwnerSessionId,
		});
		pages.push(Buffer.from(page.data, "base64"));
		owner = page.ownerSessionId;
		offset = page.nextOffset;
		version = page.version;
		if (page.eof) break;
	}
	return { bytes: Buffer.concat(pages), owner };
}

describe("ACP per-capture provenance", () => {
	const temps: TempDir[] = [];
	const managers: SessionManager[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.close();
		for (const temp of temps.splice(0)) temp.removeSync();
	});

	function temp(): string {
		const created = TempDir.createSync("@omp-acp-capture-provenance-");
		temps.push(created);
		return created.path();
	}

	function persist(dir = temp()): SessionManager {
		const manager = SessionManager.create(dir, dir);
		managers.push(manager);
		return manager;
	}

	async function reopen(manager: SessionManager): Promise<SessionManager> {
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		await manager.ensureOnDisk();
		await manager.flush();
		await manager.close();
		managers.splice(managers.indexOf(manager), 1);
		const reopened = await SessionManager.open(file, path.dirname(file));
		managers.push(reopened);
		return reopened;
	}

	it("names an ordinary live capture by its allocator owner and reads its exact bytes", async () => {
		const manager = persist();
		const result = await captureTool(() => bounded(manager)).execute("call_0", {});
		const id = reportedId(result);
		const owner = manager.getSessionId();

		expect(endMeta("call_0", result)).toEqual(ref(id, owner));
		// Replay and another call id never carry the allocator record.
		expect(endMeta("call_0", result, false)).toBeUndefined();
		expect(endMeta("call_0", JSON.parse(JSON.stringify(result)))).toBeUndefined();
		expect(endMeta("call_1", result)).toBeUndefined();

		const read = await readAll(manager, id, owner);
		expect(read.bytes).toEqual(Buffer.from(TEXT, "utf8"));
		expect(read.owner).toBe(owner);
	});

	it("keeps the allocating owner across a conversation switch behind the same handle", async () => {
		const manager = persist();
		const first = await captureTool(() => bounded(manager, "first conversation")).execute("call_0", {});
		const ownerA = manager.getSessionId();
		await manager.newSession();
		const ownerB = manager.getSessionId();
		expect(ownerB).not.toBe(ownerA);

		// Mapped after the switch: the owner is still the namespace that issued it.
		expect(endMeta("call_0", first)).toEqual(ref(reportedId(first), ownerA));
		await expect(readAll(manager, reportedId(first), ownerA)).rejects.toThrow(
			"Artifact ownership cannot be established for this session.",
		);

		const second = await captureTool(() => bounded(manager, "second conversation")).execute("call_0", {});
		expect(reportedId(second)).toBe(reportedId(first));
		expect(endMeta("call_0", second)).toEqual(ref(reportedId(second), ownerB));
		await expect(readAll(manager, reportedId(second), ownerA)).rejects.toThrow("Artifact owner session conflict.");
		const current = await readAll(manager, reportedId(second), ownerB);
		expect(current.bytes.toString("utf8")).toBe("second conversation");
	});

	it("never lets a repeated or concurrent call id borrow another invocation's capture", async () => {
		const manager = persist();
		const owner = manager.getSessionId();
		const first = await captureTool(() => bounded(manager)).execute("call_0", {});
		const id = reportedId(first);
		expect(endMeta("call_0", first)).toEqual(ref(id, owner));

		// A later invocation with the same id names N without allocating it.
		const later = await captureTool(async () => naming(id)).execute("call_0", {});
		expect(endMeta("call_0", later)).toBeUndefined();

		// Returning the first invocation's own details again poisons them for both.
		const reused = await captureTool(async () => first).execute("call_0", {});
		expect(endMeta("call_0", reused)).toBeUndefined();
		expect(endMeta("call_0", first)).toBeUndefined();

		// Three overlapping invocations, all `call_0`; B names A's capture.
		const allocatedA = Promise.withResolvers<string>();
		const allocatedB = Promise.withResolvers<void>();
		const a = captureTool(async () => {
			const result = await bounded(manager, "concurrent A");
			allocatedA.resolve(reportedId(result));
			await allocatedB.promise;
			return result;
		}).execute("call_0", {});
		const borrower = captureTool(async () => {
			await bounded(manager, "concurrent B");
			allocatedB.resolve();
			return naming(await allocatedA.promise);
		}).execute("call_0", {});
		const own = captureTool(async () => {
			const result = await bounded(manager, "concurrent C");
			await allocatedB.promise;
			return result;
		}).execute("call_0", {});
		const [resultA, resultB, resultC] = await Promise.all([a, borrower, own]);
		expect(endMeta("call_0", resultA)).toEqual(ref(reportedId(resultA), owner));
		expect(endMeta("call_0", resultB)).toBeUndefined();
		expect(endMeta("call_0", resultC)).toEqual(ref(reportedId(resultC), owner));
	});

	it("treats one id issued by two allocators of one owner as ambiguous", async () => {
		// An adopted old manager and a relocated successor share the owner and
		// both issue the next numeric id into different directories.
		const previous = new ArtifactManager(path.join(temp(), "old"), undefined, undefined, "owner-S");
		const successor = new ArtifactManager(path.join(temp(), "new"), undefined, undefined, "owner-S");
		const ambiguous = await captureTool(async () => {
			const first = await previous.save("old bytes", "bash");
			expect(await successor.save("new bytes", "bash")).toBe(first);
			return naming(first);
		}).execute("call_0", {});
		expect(endMeta("call_0", ambiguous)).toBeUndefined();

		const single = await captureTool(async () => naming(await successor.save("only", "bash"))).execute("call_1", {});
		expect(endMeta("call_1", single)).toEqual(ref("1", "owner-S"));
	});

	it("stops recording into a finished invocation and every enclosing one", async () => {
		const manager = persist();
		const owner = manager.getSessionId();
		const release = Promise.withResolvers<void>();
		let late: Promise<string | undefined> | undefined;
		let innerId = "";
		const inner = captureTool(async () => {
			// Background work keeps the inner invocation's async context after it returns.
			late = (async () => {
				await release.promise;
				return manager.saveArtifact("allocated after the inner call settled", "bash");
			})();
			const result = await bounded(manager, "inner capture");
			innerId = reportedId(result);
			return result;
		});
		const outerNamingLate = await captureTool(async () => {
			await inner.execute("call_inner", {});
			release.resolve();
			const id = await late;
			if (!id) throw new Error("Expected an artifact id");
			return naming(id);
		}).execute("call_outer", {});
		expect(endMeta("call_outer", outerNamingLate)).toBeUndefined();

		// A capture the nested call issued while it ran still belongs to the enclosing call.
		const outerNamingInner = await captureTool(async () => {
			await inner.execute("call_inner", {});
			return naming(innerId);
		}).execute("call_outer", {});
		expect(endMeta("call_outer", outerNamingInner)).toEqual(ref(innerId, owner));
		await late;
	});

	it("reads the ownership record through one non-following, non-blocking regular-file handle", async () => {
		const dir = path.join(temp(), "namespace");
		await fs.mkdir(dir);
		const elsewhere = path.join(temp(), "record.json");
		await fs.writeFile(elsewhere, JSON.stringify({ version: 1, ownerSessionId: "owner-S", ownedFrom: 0 }));
		const record = path.join(dir, ".artifact-owner.json");
		await fs.symlink(elsewhere, record);
		expect(await readArtifactOwnershipRecord(dir)).toBeUndefined();
		expect(await new ArtifactManager(dir, undefined, undefined, "owner-S").ownerOf("0")).toBeUndefined();

		await fs.rm(record);
		expect(await Bun.spawn(["mkfifo", record]).exited).toBe(0);
		expect(await readArtifactOwnershipRecord(dir)).toBeUndefined();

		await fs.rm(record);
		await fs.writeFile(
			record,
			JSON.stringify({ version: 1, ownerSessionId: "owner-S", ownedFrom: 0, pad: "x".repeat(5000) }),
		);
		expect(await readArtifactOwnershipRecord(dir)).toBeUndefined();

		await fs.writeFile(record, JSON.stringify({ version: 1, ownerSessionId: "owner-S", ownedFrom: 3 }));
		expect(await readArtifactOwnershipRecord(dir)).toEqual({ ownerSessionId: "owner-S", ownedFrom: 3 });
		// A matching boundary is never issued below.
		expect(await new ArtifactManager(dir, undefined, undefined, "owner-S").save("past the boundary", "bash")).toBe(
			"3",
		);
	});

	it("refuses a symlinked namespace directory before consulting its record", async () => {
		const manager = persist();
		const id = reportedId(await captureTool(() => bounded(manager)).execute("call_0", {}));
		const reopened = await reopen(manager);
		const dir = reopened.getArtifactsDir();
		if (!dir) throw new Error("Expected an artifacts directory");
		await fs.rename(dir, `${dir}.real`);
		await fs.symlink(`${dir}.real`, dir, "dir");
		for (const pin of [undefined, reopened.getSessionId()]) {
			await expect(readAll(reopened, id, pin)).rejects.toThrow(
				"Artifact ownership cannot be established for this session.",
			);
		}
	});

	it("ignores forged owners, copied records, failed writes and ids issued outside the call", async () => {
		const manager = persist();
		const owner = manager.getSessionId();
		const outside = await manager.saveArtifact("issued before the call", "bash");
		if (!outside) throw new Error("Expected an artifact id");
		expect(endMeta("call_0", await captureTool(async () => naming(outside)).execute("call_0", {}))).toBeUndefined();

		const forged = await captureTool(async () => {
			const result = await bounded(manager);
			const claim = { artifactId: reportedId(result), ownerSessionId: "forged-owner" };
			return {
				...result,
				details: {
					...result.details,
					ownerSessionId: "forged-owner",
					artifactRef: claim,
					_meta: { omp: { artifactRef: claim } },
				},
			};
		}).execute("call_0", {});
		expect(endMeta("call_0", forged)).toEqual(ref(reportedId(forged), owner));

		const genuine = await captureTool(() => bounded(manager)).execute("call_1", {});
		const copied = Object.defineProperties({}, Object.getOwnPropertyDescriptors(genuine.details ?? {}));
		expect(issuedToolCapture(copied, "call_1", reportedId(genuine))).toBeUndefined();
		const replayed = await captureTool(async () => ({ ...genuine, details: copied })).execute("call_1", {});
		expect(endMeta("call_1", replayed)).toBeUndefined();

		const failed = await captureTool(async () => {
			const result = await bounded(manager);
			const meta = result.details?.meta;
			if (meta) meta.artifactError = "write";
			return result;
		}).execute("call_2", {});
		expect(endMeta("call_2", failed)).toBeUndefined();

		const ownerless = new ArtifactManager(path.join(temp(), "ownerless"));
		const anonymous = await captureTool(async () => naming(await ownerless.save("no owner", "bash"))).execute(
			"call_3",
			{},
		);
		expect(endMeta("call_3", anonymous)).toBeUndefined();
		expect(await ownerless.ownerOf("0")).toBeUndefined();
	});

	it("attributes an adopted namespace to the parent, never the child's journal id", async () => {
		const parent = persist();
		const child = persist();
		const shared = parent.getArtifactManager();
		if (!shared) throw new Error("Expected a parent artifact manager");
		child.adoptArtifactManager(shared);

		const result = await captureTool(() => bounded(child, "subagent capture")).execute("call_0", {});
		const id = reportedId(result);
		expect(endMeta("call_0", result)).toEqual(ref(id, parent.getSessionId()));
		expect(await child.getArtifactOwnerSessionId(id)).toBe(parent.getSessionId());
		await expect(readAll(child, id, child.getSessionId())).rejects.toThrow("Artifact owner session conflict.");
		const read = await readAll(child, id, parent.getSessionId());
		expect(read.bytes.toString("utf8")).toBe("subagent capture");
		expect(read.owner).toBe(parent.getSessionId());
	});

	it("persists the namespace owner across reopen and leaves legacy captures unattributed", async () => {
		const manager = persist();
		const owner = manager.getSessionId();
		const id = reportedId(await captureTool(() => bounded(manager)).execute("call_0", {}));
		const reopened = await reopen(manager);

		expect(await reopened.getArtifactOwnerSessionId(id)).toBe(owner);
		expect((await readAll(reopened, id, owner)).bytes).toEqual(Buffer.from(TEXT, "utf8"));

		const dir = reopened.getArtifactsDir();
		if (!dir) throw new Error("Expected an artifacts directory");
		await fs.writeFile(path.join(dir, ".artifact-owner.json"), "{not json");
		const legacy = await reopen(reopened);
		expect(await legacy.getArtifactOwnerSessionId(id)).toBeNull();
		const unpinned = await readAll(legacy, id);
		expect(unpinned.owner).toBeNull();
		expect(unpinned.bytes).toEqual(Buffer.from(TEXT, "utf8"));
		await expect(readAll(legacy, id, owner)).rejects.toThrow(
			"Artifact ownership cannot be established for this session.",
		);

		// The next allocation re-claims from its own boundary; the legacy id stays unknown.
		const next = await legacy.saveArtifact("after re-claim", "bash");
		if (!next) throw new Error("Expected an artifact id");
		const durable = await reopen(legacy);
		expect(await durable.getArtifactOwnerSessionId(next)).toBe(owner);
		expect(await durable.getArtifactOwnerSessionId(id)).toBeNull();
	});

	it("does not assign a fork's copied or seance source captures to the child", async () => {
		const sourceDir = temp();
		const source = persist(sourceDir);
		const inherited = await source.saveArtifact("source capture", "bash");
		if (!inherited) throw new Error("Expected an artifact id");
		await source.ensureOnDisk();
		await source.flush();
		const sourceFile = source.getSessionFile();
		if (!sourceFile) throw new Error("Expected a source session file");

		const forked = await SessionManager.forkFrom(sourceFile, sourceDir, sourceDir);
		managers.push(forked);
		expect(await forked.getArtifactPath(inherited)).not.toBeNull();
		expect(await forked.getArtifactOwnerSessionId(inherited)).toBeNull();
		const copy = await readAll(forked, inherited);
		expect(copy.owner).toBeNull();
		expect(copy.bytes.toString("utf8")).toBe("source capture");
		for (const pin of [forked.getSessionId(), source.getSessionId()]) {
			await expect(readAll(forked, inherited, pin)).rejects.toThrow(
				"Artifact ownership cannot be established for this session.",
			);
		}
		const own = reportedId(await captureTool(() => bounded(forked, "child capture")).execute("call_0", {}));
		expect(own).not.toBe(inherited);
		const reopened = await reopen(forked);
		expect(await reopened.getArtifactOwnerSessionId(own)).toBe(reopened.getSessionId());
		expect(await reopened.getArtifactOwnerSessionId(inherited)).toBeNull();

		const seance = await SessionManager.forkFrom(sourceFile, sourceDir, sourceDir, undefined, { seance: true });
		managers.push(seance);
		expect(await seance.getArtifactOwnerSessionId(inherited)).toBeNull();
		const seanceOwn = await seance.saveArtifact("seance capture", "bash");
		if (!seanceOwn) throw new Error("Expected an artifact id");
		expect(Number(seanceOwn)).toBeGreaterThan(Number(inherited));
		expect(await seance.getArtifactOwnerSessionId(seanceOwn)).toBe(seance.getSessionId());
		expect(await seance.getArtifactOwnerSessionId(inherited)).toBeNull();
	});
});
