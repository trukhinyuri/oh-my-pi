import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ACP_ARTIFACT_READ_METHOD, readOwnedSessionArtifact } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-artifacts";
import {
	handleOmpGuiExtMethod,
	isOmpGuiExtMethod,
	type AcpGuiExtContext,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-gui-extensions";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const METHOD = ACP_ARTIFACT_READ_METHOD;

describe("ACP _omp/artifacts/read", () => {
	const temps: TempDir[] = [];
	const managers: SessionManager[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.close();
		for (const temp of temps.splice(0)) temp.removeSync();
	});

	function temp(): TempDir {
		const created = TempDir.createSync("@omp-acp-artifact-read-");
		temps.push(created);
		return created;
	}

	function persist(dir: string): SessionManager {
		const manager = SessionManager.create(dir, dir);
		managers.push(manager);
		return manager;
	}

	function loaded(
		manager: SessionManager,
		protocolId = `proto-${manager.getSessionId()}`,
	): {
		context: AcpGuiExtContext;
		protocolId: string;
		lookups: string[];
	} {
		const lookups: string[] = [];
		const session = { sessionManager: manager } as AgentSession;
		return {
			protocolId,
			lookups,
			context: {
				getSession(sessionId?: string) {
					lookups.push(sessionId === undefined ? "<omitted>" : sessionId);
					if (sessionId === undefined) throw new Error("guessed current session");
					return sessionId === protocolId ? session : undefined;
				},
				getAllSessions() {
					throw new Error("global session lookup");
				},
			},
		};
	}

	async function capture(manager: SessionManager, text: string): Promise<string> {
		const id = await manager.saveArtifact(text, "bash");
		if (!id) throw new Error("Expected a persisted artifact id");
		return id;
	}

	function decode(data: string): Buffer {
		return Buffer.from(data, "base64");
	}

	it("registers the public method and pages a reopened capture without a path", async () => {
		expect(isOmpGuiExtMethod(METHOD)).toBe(true);
		const dir = temp();
		const created = persist(dir.path());
		const text = "\uFEFFkept\r\n\u001b[31mпосле close\n";
		const id = await capture(created, text);
		const sessionFile = created.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await created.ensureOnDisk();
		await created.flush();
		await created.close();
		managers.pop();

		const reopened = await SessionManager.open(sessionFile, dir.path());
		managers.push(reopened);
		const { context, protocolId } = loaded(reopened);
		const page = await handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context);

		expect(page).toMatchObject({
			sessionId: protocolId,
			artifactId: id,
			encoding: "base64",
			offset: 0,
			eof: true,
		});
		expect(decode(String(page.data))).toEqual(Buffer.from(text, "utf8"));
		expect(page.nextOffset).toBe(page.totalBytes);
		expect(page.version).toMatch(/^v1:\d+:\d+:\d+:\d+:\d+$/);
		// The allocator's durable namespace record survives the reopen.
		expect(page.ownerSessionId).toBe(reopened.getSessionId());
		expect(JSON.stringify(page)).not.toContain(dir.path());
		expect(page).not.toHaveProperty("path");
	});

	it("reconstructs BOM, CRLF, ANSI and split multibyte bytes from one-byte pages", async () => {
		const manager = persist(temp().path());
		const text = "\uFEFFline\r\n\u001b[31mприветé\n";
		const id = await capture(manager, text);
		const { context, protocolId } = loaded(manager);
		const expected = Buffer.from(text, "utf8");
		const pages: Buffer[] = [];
		let offset = 0;
		let version = "";
		do {
			const page = await handleOmpGuiExtMethod(
				METHOD,
				{ sessionId: protocolId, artifactId: id, offset, maxBytes: 1, ifVersion: version || undefined },
				context,
			);
			const bytes = decode(String(page.data));
			expect(bytes).toHaveLength(1);
			pages.push(bytes);
			offset = Number(page.nextOffset);
			version = String(page.version);
			if (page.eof === true) break;
		} while (pages.length <= expected.length);
		expect(Buffer.concat(pages)).toEqual(expected);
		const decoded = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
		let textOut = "";
		for (const byte of pages) textOut += decoded.decode(byte, { stream: true });
		textOut += decoded.decode();
		expect(textOut).toBe(text);
	});

	it("defaults to 32768 bytes and rejects an unsafe page size", async () => {
		const manager = persist(temp().path());
		const text = "x".repeat(40_000);
		const id = await capture(manager, text);
		const { context, protocolId } = loaded(manager);
		const page = await handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context);
		expect(decode(String(page.data))).toHaveLength(32_768);
		expect(page.eof).toBe(false);
		expect(page.nextOffset).toBe(32_768);
		expect(page.totalBytes).toBe(40_000);
		await expect(
			handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id, maxBytes: 1_048_577 }, context),
		).rejects.toThrow("maxBytes must be an integer from 1 to 1048576.");
		await expect(
			handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id, offset: 1.5 }, context),
		).rejects.toThrow("offset must be a non-negative safe integer.");
	});

	it("refuses an unloaded session, a guessed child, a path and another session's id", async () => {
		const dir = temp();
		const owner = persist(dir.path());
		const secret = "owner-only-bytes";
		const id = await capture(owner, secret);
		const { context, protocolId, lookups } = loaded(owner);
		const other = persist(temp().path());
		const otherLoaded = loaded(other);

		await expect(handleOmpGuiExtMethod(METHOD, { artifactId: id }, context)).rejects.toThrow(
			"sessionId is required.",
		);
		expect(lookups).toEqual([]);
		await expect(handleOmpGuiExtMethod(METHOD, { sessionId: "missing", artifactId: id }, context)).rejects.toThrow(
			"Session is not loaded.",
		);
		await expect(
			handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id, path: "/etc/passwd" }, context),
		).rejects.toThrow("artifactId must be a numeric managed id.");
		await expect(
			handleOmpGuiExtMethod(METHOD, { sessionId: otherLoaded.protocolId, artifactId: id }, otherLoaded.context),
		).rejects.toThrow("Artifact not found for this session.");
		await expect(
			handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: "../1" }, context),
		).rejects.toThrow("artifactId must be a numeric managed id.");
		await expect(
			handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: "artifact://1" }, context),
		).rejects.toThrow("artifactId must be a numeric managed id.");
		await expect(handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: "01" }, context)).rejects.toThrow(
			"artifactId must be a numeric managed id.",
		);
	});

	it("refuses a mismatched lookup, a symlink, a directory or a missing file", async () => {
		const dir = temp();
		const manager = persist(dir.path());
		const id = await capture(manager, "real");
		const artifactsDir = manager.getArtifactsDir();
		const artifactPath = await manager.getArtifactPath(id);
		if (!artifactsDir || !artifactPath) throw new Error("Expected a canonical artifact path");
		const collided = path.join(artifactsDir, "10.bash.log");
		await fs.writeFile(collided, "prefix-secret");
		const { context, protocolId } = loaded(manager);

		await expect(readOwnedSessionArtifact(manager, { sessionId: protocolId, artifactId: "1" })).rejects.toThrow(
			"Artifact not found for this session.",
		);
		let mismatch = "";
		try {
			await readOwnedSessionArtifact(
				{
					getSessionId: () => manager.getSessionId(),
					getSessionFile: () => manager.getSessionFile(),
					getArtifactsDir: () => manager.getArtifactsDir(),
					getArtifactPath: async () => collided,
					getArtifactOwnerSessionId: artifactId => manager.getArtifactOwnerSessionId(artifactId),
				},
				{ sessionId: protocolId, artifactId: "1" },
			);
		} catch (error) {
			mismatch = error instanceof Error ? error.message : String(error);
		}
		expect(mismatch).toBe("Artifact ownership cannot be established for this session.");
		expect(mismatch).not.toContain("prefix-secret");
		const secret = path.join(dir.path(), "secret.txt");
		await fs.writeFile(secret, "TOP-SECRET-BYTES");
		await fs.rm(artifactPath);
		await fs.symlink(secret, artifactPath);
		await expect(handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context)).rejects.toThrow(
			"Artifact is not a regular file owned by this session.",
		);
		await fs.rm(artifactPath);
		await fs.mkdir(artifactPath);
		await expect(handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context)).rejects.toThrow(
			"Artifact is not a regular file owned by this session.",
		);
		await fs.rm(artifactPath, { recursive: true });
		await expect(handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context)).rejects.toThrow(
			/Artifact (not found|file is missing)/,
		);
	});

	it("denies a FIFO without blocking and hides private paths on filesystem errors", async () => {
		const dir = temp();
		const manager = persist(dir.path());
		const id = await capture(manager, "regular");
		const artifactPath = await manager.getArtifactPath(id);
		if (!artifactPath) throw new Error("Expected a canonical artifact path");
		const { context, protocolId } = loaded(manager);
		await fs.rm(artifactPath);
		expect(await Bun.spawn(["mkfifo", artifactPath]).exited).toBe(0);
		await expect(handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context)).rejects.toThrow(
			"Artifact is not a regular file owned by this session.",
		);

		await fs.rm(artifactPath);
		await fs.writeFile(artifactPath, "regular-again");
		await expect(
			readOwnedSessionArtifact(
				manager,
				{ sessionId: protocolId, artifactId: id },
				{
					beforeOpen: async () => {
						await fs.rm(artifactPath);
						expect(await Bun.spawn(["mkfifo", artifactPath]).exited).toBe(0);
					},
				},
			),
		).rejects.toThrow("Artifact is not a regular file owned by this session.");

		const privatePath = "/secret/private/artifact-path";
		let leaked = "";
		try {
			await readOwnedSessionArtifact(
				{
					getSessionId: () => manager.getSessionId(),
					getSessionFile: () => manager.getSessionFile(),
					getArtifactsDir: () => manager.getArtifactsDir(),
					getArtifactPath: async () => {
						const error = new Error(`EACCES: permission denied, open '${privatePath}'`) as NodeJS.ErrnoException;
						error.code = "EACCES";
						error.path = privatePath;
						throw error;
					},
					getArtifactOwnerSessionId: artifactId => manager.getArtifactOwnerSessionId(artifactId),
				},
				{ sessionId: protocolId, artifactId: id },
			);
		} catch (error) {
			leaked =
				error instanceof Error ? `${error.message} ${"path" in error ? String(error.path) : ""}` : String(error);
		}
		expect(leaked).toContain("Artifact file could not be read.");
		expect(leaked).not.toContain(privatePath);
		expect(leaked).not.toContain("complete");
	});

	it("fails a stale ifVersion and a change or session switch during the read", async () => {
		const manager = persist(temp().path());
		const id = await capture(manager, "before");
		const { context, protocolId } = loaded(manager);
		const first = await handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context);
		const artifactPath = await manager.getArtifactPath(id);
		if (!artifactPath) throw new Error("Expected artifact path");
		await fs.writeFile(artifactPath, "after-rewrite");
		await expect(
			handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id, ifVersion: first.version }, context),
		).rejects.toThrow("Artifact version conflict.");

		const fresh = await handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: id }, context);
		await expect(
			readOwnedSessionArtifact(
				manager,
				{ sessionId: protocolId, artifactId: id, ifVersion: String(fresh.version) },
				{
					beforeBytes: async () => {
						await fs.writeFile(artifactPath, "mutated-mid-read");
					},
				},
			),
		).rejects.toThrow("Artifact changed during read.");

		let swapped = false;
		await expect(
			readOwnedSessionArtifact(
				{
					getSessionId: () => (swapped ? "other-session" : manager.getSessionId()),
					getSessionFile: () => manager.getSessionFile(),
					getArtifactsDir: () => manager.getArtifactsDir(),
					getArtifactPath: artifactId => manager.getArtifactPath(artifactId),
					getArtifactOwnerSessionId: artifactId => manager.getArtifactOwnerSessionId(artifactId),
				},
				{ sessionId: protocolId, artifactId: id },
				{
					beforeBytes: async () => {
						swapped = true;
					},
				},
			),
		).rejects.toThrow("Source session changed during artifact read.");
	});

	it("pins a historical card to its durable owner when a protocol handle is reused", async () => {
		const first = persist(temp().path());
		const second = persist(temp().path());
		const id = await capture(first, "first capture");
		expect(await capture(second, "different capture")).toBe(id);
		const protocolId = "stable-protocol-handle";
		const before = loaded(first, protocolId);
		const page = await handleOmpGuiExtMethod(
			METHOD,
			{
				sessionId: protocolId,
				artifactId: id,
				ifOwnerSessionId: first.getSessionId(),
			},
			before.context,
		);
		expect(page.ownerSessionId).toBe(first.getSessionId());
		const after = loaded(second, protocolId);
		await expect(
			handleOmpGuiExtMethod(
				METHOD,
				{
					sessionId: protocolId,
					artifactId: id,
					ifOwnerSessionId: first.getSessionId(),
				},
				after.context,
			),
		).rejects.toThrow("Artifact owner session conflict.");
		const current = await handleOmpGuiExtMethod(
			METHOD,
			{
				sessionId: protocolId,
				artifactId: id,
				ifOwnerSessionId: second.getSessionId(),
			},
			after.context,
		);
		expect(decode(String(current.data)).toString("utf8")).toBe("different capture");
	});

	it("rejects a directory swapped for a symlink between validation and open", async () => {
		const manager = persist(temp().path());
		const id = await capture(manager, "owned capture");
		const dir = manager.getArtifactsDir();
		if (!dir) throw new Error("Expected artifact directory");
		const foreign = temp().path();
		await fs.writeFile(path.join(foreign, `${id}.bash.log`), "outside capture");
		await expect(
			readOwnedSessionArtifact(
				manager,
				{
					sessionId: "owned-protocol-handle",
					artifactId: id,
				},
				{
					beforeOpen: async () => {
						await fs.rename(dir, `${dir}.saved`);
						await fs.symlink(foreign, dir, "dir");
					},
				},
			),
		).rejects.toThrow("Artifact ownership changed during read.");
	});

	it("does not guess an in-memory capture as a stored artifact", async () => {
		const manager = SessionManager.inMemory(temp().path());
		managers.push(manager);
		const secret = "memory-only-secret";
		await manager.saveArtifact(secret, "bash");
		const { context, protocolId } = loaded(manager);
		await expect(handleOmpGuiExtMethod(METHOD, { sessionId: protocolId, artifactId: "0" }, context)).rejects.toThrow(
			/Session is not loaded|ownership cannot be established|not found/,
		);
	});
});
