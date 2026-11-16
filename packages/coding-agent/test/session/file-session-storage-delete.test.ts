import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

describe("FileSessionStorage.deleteSessionWithArtifacts", () => {
	let tmpRoot = "";

	afterEach(async () => {
		if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
		tmpRoot = "";
	});

	it("removes stale .bak siblings so the picker cannot resurrect the session (issue #11499)", async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-delete-bak-"));
		const sessionPath = path.join(tmpRoot, "2026-09-21T00-00-00-000Z_abc123.jsonl");
		await Bun.write(sessionPath, '{"type":"session"}\n');
		const ownBak = `${sessionPath}.999.bak`;
		const otherBak = path.join(tmpRoot, "other.jsonl.111.bak");
		await Bun.write(ownBak, "stale backup");
		await Bun.write(otherBak, "unrelated backup");

		const storage = new FileSessionStorage();
		await storage.deleteSessionWithArtifacts(sessionPath);

		expect(await Bun.file(sessionPath).exists()).toBe(false);
		expect(await Bun.file(ownBak).exists()).toBe(false);
		expect(await Bun.file(otherBak).exists()).toBe(true);
	});

	it("refuses to delete a session held by another manager in this process", async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-delete-owned-"));
		const sessionPath = path.join(tmpRoot, "active.jsonl");
		const sessionId = crypto.randomUUID();
		const content = `${JSON.stringify({ type: "session", id: sessionId })}\n`;
		await Bun.write(sessionPath, content);
		const artifactPath = path.join(tmpRoot, "active", "result.md");
		await Bun.write(artifactPath, "keep this artifact");
		const owner = new FileSessionStorage();
		const release = owner.claimSession(sessionId, sessionPath);
		if (!release) throw new Error("Expected session ownership");
		const storage = new FileSessionStorage();
		try {
			await expect(storage.deleteSessionWithArtifacts(sessionPath)).rejects.toThrow("in use");
			expect(await storage.deleteSessionWithArtifactsIf(sessionPath, () => true)).toBe(false);
			expect(await Bun.file(sessionPath).text()).toBe(content);
			expect(await Bun.file(artifactPath).text()).toBe("keep this artifact");
		} finally {
			release();
		}
		await storage.deleteSessionWithArtifacts(sessionPath);
		expect(await Bun.file(sessionPath).exists()).toBe(false);
		expect(await Bun.file(artifactPath).exists()).toBe(false);
	});

	it("refuses to delete a session owned by another process", async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-delete-peer-"));
		const sessionPath = path.join(tmpRoot, "active.jsonl");
		const sessionId = crypto.randomUUID();
		const content = `${JSON.stringify({ type: "session", id: sessionId })}\n`;
		await Bun.write(sessionPath, content);
		const artifactPath = path.join(tmpRoot, "active", "result.md");
		await Bun.write(artifactPath, "keep this artifact");
		const modulePath = path.join(import.meta.dir, "../../src/session/session-storage.ts");
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { FileSessionStorage } from ${JSON.stringify(modulePath)};
const release = new FileSessionStorage().claimSession(${JSON.stringify(sessionId)}, ${JSON.stringify(sessionPath)});
if (!release) throw new Error("Expected session ownership");
console.log("ready");
for await (const _line of console) break;
release();`,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe", env: process.env },
		);
		try {
			const { value } = await child.stdout.getReader().read();
			expect(new TextDecoder().decode(value).trim()).toBe("ready");
			const storage = new FileSessionStorage();
			await expect(storage.deleteSessionWithArtifacts(sessionPath)).rejects.toThrow("in use");
			expect(await storage.deleteSessionWithArtifactsIf(sessionPath, () => true)).toBe(false);
			expect(await Bun.file(sessionPath).text()).toBe(content);
			expect(await Bun.file(artifactPath).text()).toBe("keep this artifact");
		} finally {
			child.stdin.end();
			expect(await child.exited).toBe(0);
		}
		await new FileSessionStorage().deleteSessionWithArtifacts(sessionPath);
		expect(await Bun.file(sessionPath).exists()).toBe(false);
		expect(await Bun.file(artifactPath).exists()).toBe(false);
	});
});
