import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { sanitizeText, TempDir } from "@oh-my-pi/pi-utils";
import { setKeybindings, type TUI } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { collectBlocks, CopySelectorComponent } from "@oh-my-pi/pi-tui/overlays/copy-selector";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { Settings, resetSettingsForTest } from "../../../src/config/settings";
import { createCopyArtifactAccess } from "../../../src/modes/controllers/selector-controller";
import { isTranscriptEntry } from "../../../src/session/session-context";
import { SessionManager } from "../../../src/session/session-manager";

const preview = "bounded preview only";

describe("copy selector persisted artifact access", () => {
	let temp: TempDir;
	const managers: SessionManager[] = [];
	beforeAll(async () => {
		await initTheme();
	});
	beforeEach(async () => {
		temp = TempDir.createSync("@omp-copy-artifact-");
		await Settings.init({ inMemory: true, cwd: temp.path() });
		setKeybindings(KeybindingsManager.inMemory());
	});
	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.close();
		temp.removeSync();
		setKeybindings(KeybindingsManager.inMemory());
		resetSettingsForTest();
	});

	async function reopenWithResult(content: string, missing = false) {
		const manager = SessionManager.create(temp.path(), temp.path());
		managers.push(manager);
		manager.appendMessage({ role: "user", content: "search", timestamp: 1 });
		const id = missing ? "999999" : await manager.saveArtifact(content, "grep");
		if (!id) throw new Error("Expected an artifact id");
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "search-1",
			toolName: "grep",
			timestamp: 2,
			content: [{ type: "text", text: preview }],
			isError: false,
			details: {
				matchCount: 1,
				fileCount: 1,
				meta: {
					sourceCoverage: { complete: false, limits: [{ kind: "file", continuation: "grep skip=50" }] },
					truncation: {
						direction: "head",
						truncatedBy: "bytes",
						totalLines: 20,
						outputLines: 1,
						totalBytes: Buffer.byteLength(content),
						outputBytes: preview.length,
						artifactId: id,
					},
				},
			},
		});
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await manager.close();
		const reopened = await SessionManager.open(sessionFile);
		managers.push(reopened);
		return { manager: reopened, id, entries: reopened.getBranch().filter(isTranscriptEntry) };
	}

	it("explicit copy loads exact stored UTF-8 after reload while default copy remains a labelled page preview", async () => {
		const full = "\ufeff  目录🙂\r\n\u001b[31mANSI\u001b[0m\n" + "captured content\n".repeat(100);
		const { manager, id, entries } = await reopenWithResult(full);
		expect(manager.getArtifactContent(id)).toBeNull();
		const opened: string[] = [];
		const access = createCopyArtifactAccess(manager, file => {
			opened.push(file);
		});
		const picks: Array<{ content: string; label: string }> = [];
		const copied = Promise.withResolvers<void>();
		const selector = new CopySelectorComponent(entries, {
			ui: { requestRender: () => {}, requestComponentRender: () => {} } as unknown as TUI,
			cwd: temp.path(),
			requestRender: () => {},
			...access,
			onPick: (content, label) => {
				picks.push({ content, label });
				copied.resolve();
			},
			onCancel: () => {},
		});
		try {
			const blocks = collectBlocks(entries);
			expect(blocks.map(block => block.label)).toEqual(["grep captured page", "grep full captured page"]);
			expect(blocks[0]!.content).toBe(preview);
			selector.handleNativeEvent({ type: "action", act: "pick", key: "b1", mods: [] });
			await copied.promise;
			expect(picks).toHaveLength(1);
			expect(Buffer.from(picks[0]!.content)).toEqual(Buffer.from(full));
			expect(picks[0]!.content).not.toBe(preview);
			await access.onOpenArtifact(id);
			expect(opened).toEqual([(await manager.getArtifactPath(id)) as string]);
		} finally {
			selector.dispose();
		}
	});

	it("a missing artifact reports a visible error and never copies the preview as full output", async () => {
		const { manager, id, entries } = await reopenWithResult("not saved", true);
		const failure = Promise.withResolvers<string>();
		const picks: string[] = [];
		const selector = new CopySelectorComponent(entries, {
			ui: { requestRender: () => {}, requestComponentRender: () => {} } as unknown as TUI,
			cwd: temp.path(),
			requestRender: () => {},
			...createCopyArtifactAccess(manager),
			onPick: content => {
				picks.push(content);
			},
			onArtifactError: error => {
				failure.resolve(error);
			},
			onCancel: () => {},
		});
		try {
			selector.handleNativeEvent({ type: "action", act: "pick", key: "b1", mods: [] });
			expect(await failure.promise).toContain(`Artifact ${id} not found in this session`);
			expect(picks).toEqual([]);
			expect(sanitizeText(selector.render(100).join("\n"))).toContain("Artifact action failed");
		} finally {
			selector.dispose();
		}
	});

	it("rejects path-like ids before resolving any file", async () => {
		const { manager } = await reopenWithResult("saved");
		const access = createCopyArtifactAccess(manager);
		await expect(access.readArtifact("../../private")).rejects.toThrow("Invalid artifact id");
		await expect(access.onOpenArtifact("/tmp/private")).rejects.toThrow("Invalid artifact id");
	});
});
