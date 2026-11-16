import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CouncilKeyStore, type KekProvider } from "@oh-my-pi/pi-coding-agent/council/crypto";
import { openCouncilArchive } from "@oh-my-pi/pi-coding-agent/council/memory/archive";
import { importChatExport } from "@oh-my-pi/pi-coding-agent/council/memory/chat-import";
import { MemoryGit } from "@oh-my-pi/pi-coding-agent/council/memory/git";
import { CouncilMemoryStore } from "@oh-my-pi/pi-coding-agent/council/memory/store";
import { deriveVerdictFacts } from "@oh-my-pi/pi-coding-agent/council/memory/verdict-facts";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import type { CouncilPaths } from "@oh-my-pi/pi-coding-agent/council/contracts";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DiskBm } from "./core-fakes";

const PASS = "correct horse battery staple";

interface Machine {
	paths: CouncilPaths;
	keys: CouncilKeyStore;
	store: CouncilMemoryStore;
}

async function machine(dir: TempDir, name: string, kekByte: number): Promise<Machine> {
	const paths = resolveCouncilPaths({
		root: dir.join(name, "council"),
		memoryRoot: dir.join(name, "90 Council"),
		runtimeDir: dir.path(),
	});
	const keys = new CouncilKeyStore(paths, { getKek: async () => Buffer.alloc(32, kekByte) } satisfies KekProvider);
	const git = new MemoryGit(paths.memoryRoot);
	await git.ensureRepo();
	const store = new CouncilMemoryStore({
		paths,
		bm: new DiskBm(paths.memoryRoot),
		git,
		crypto: keys,
		signingKey: await keys.signingKey(),
	});
	return { paths, keys, store };
}

async function seed(m: Machine) {
	const { paths, keys, store } = m;
	await fs.mkdir(path.join(paths.root, "personas", "sre"), { recursive: true });
	await fs.writeFile(path.join(paths.root, "personas", "sre", "persona.yml"), "name: Марина\n");
	await fs.writeFile(path.join(paths.root, "positions.jsonl"), '{"personaId":"sre"}\n');
	await fs.writeFile(path.join(paths.root, "ipc.token"), "SECRET-TOKEN");
	await fs.writeFile(path.join(paths.root, "live.lock"), "1");
	await fs.mkdir(keys.privateDir("sre"), { recursive: true });
	await fs.writeFile(
		path.join(keys.privateDir("sre"), "corpus.enc"),
		await keys.encrypt("sre", new TextEncoder().encode("x")),
	);
	await fs.mkdir(keys.privateDir("gone"), { recursive: true });
	await fs.writeFile(
		path.join(keys.privateDir("gone"), "corpus.enc"),
		await keys.encrypt("gone", new TextEncoder().encode("y")),
	);
	await keys.shred("gone");
	await store.write({
		personaId: "sre",
		partition: "knowledge",
		text: "Кластер вмещает 120 TiB",
		source: "https://example.org",
		kind: "tool_result",
		validFrom: "2026-10-01T00:00:00.000Z",
		legalBasis: "legitimate_interest",
		authoredBy: "third_party",
	});
}

describe("encrypted council archive", () => {
	it("excludes keys, token, locks and shredded personas; round-trips on the same machine", async () => {
		using dir = TempDir.createSync("@council-archive-");
		const a = await machine(dir, "a", 1);
		await seed(a);
		const target = dir.join("backup.ocar");
		const out = await a.store.exportArchive(target, PASS);
		expect(out.bytes).toBe((await fs.stat(target)).size);
		expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect((await fs.readFile(target)).includes(Buffer.from("120 TiB"))).toBe(false);

		const payload = await openCouncilArchive(target, PASS);
		const names = payload.entries.map(e => `${e.root}/${e.path}`);
		expect(names).toContain("council/personas/sre/persona.yml");
		expect(names).toContain("council/positions.jsonl");
		expect(names).toContain("council/private/sre/corpus.enc");
		expect(names.some(n => n.includes("private/gone"))).toBe(false);
		expect(
			names.some(n => n.includes("ipc.token") || n.includes("keys/") || n.endsWith(".lock") || n.includes("/.git/")),
		).toBe(false);
		expect(names.some(n => n.startsWith("memory/sre/knowledge/"))).toBe(true);

		await fs.writeFile(path.join(a.paths.root, "positions.jsonl"), "changed\n");
		const result = await a.store.importArchive(target, PASS);
		expect(result.personas).toBe(1);
		expect(result.items).toBe(1);
		expect(result.warnings).toEqual([]);
		expect(await fs.readFile(path.join(a.paths.root, "positions.jsonl"), "utf8")).toBe('{"personaId":"sre"}\n');
		expect(await fs.readFile(path.join(result.backupDir ?? "", "council", "positions.jsonl"), "utf8")).toBe(
			"changed\n",
		);
	});

	it("rejects a wrong passphrase, a modified file and a weak passphrase before writing anything", async () => {
		using dir = TempDir.createSync("@council-archive-");
		const a = await machine(dir, "a", 1);
		await seed(a);
		const target = dir.join("backup.ocar");
		await a.store.exportArchive(target, PASS);
		await expect(a.store.exportArchive(dir.join("weak.ocar"), "short")).rejects.toThrow(/at least 12/);

		const b = await machine(dir, "b", 2);
		await expect(b.store.importArchive(target, "wrong horse battery staple")).rejects.toThrow(/did not authenticate/);
		const sealed = await fs.readFile(target);
		for (const offset of [10, sealed.length >> 1, sealed.length - 3]) {
			const tampered = Buffer.from(sealed);
			tampered[offset] ^= 0x01;
			const file = dir.join(`tampered-${offset}.ocar`);
			await fs.writeFile(file, tampered);
			await expect(b.store.importArchive(file, PASS)).rejects.toThrow(/did not authenticate|invalid KDF/);
		}
		// Only this machine's own signing key exists; nothing from the rejected archives was written.
		const written = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: b.paths.root }));
		expect(written.filter(file => !file.startsWith("keys/"))).toEqual([]);
	});

	it("restores on another machine without re-signing: foreign notes cannot feed V and keyless data stays sealed", async () => {
		using dir = TempDir.createSync("@council-archive-");
		const a = await machine(dir, "a", 1);
		await seed(a);
		const target = dir.join("backup.ocar");
		await a.store.exportArchive(target, PASS);

		const b = await machine(dir, "b", 2);
		const result = await b.store.importArchive(target, PASS);
		expect(result.personas).toBe(1);
		expect(result.warnings.some(w => w.includes("another machine"))).toBe(true);
		expect(result.warnings.some(w => w.includes("1 knowledge item"))).toBe(true);
		expect(result.warnings.some(w => w.includes("sre") && w.includes("without keys"))).toBe(true);
		const items = await b.store.query("sre", "кластер", { partition: "knowledge" });
		expect(items).toHaveLength(1);
		expect(items[0].kind).not.toBe("tool_result");
		expect(deriveVerdictFacts(items, item => b.store.verify(item))).toEqual([]);
	});
});

describe("ChatGPT / Claude history import", () => {
	it("stores only Yuri's turns as relationship yuri_said memory", async () => {
		using dir = TempDir.createSync("@council-chatimport-");
		const a = await machine(dir, "a", 1);
		const chatgpt = dir.join("chatgpt.json");
		await Bun.write(
			chatgpt,
			JSON.stringify([
				{
					id: "c1",
					title: "Ceph capacity",
					create_time: 1_761_800_000,
					mapping: {
						n1: {
							message: {
								author: { role: "user" },
								content: { content_type: "text", parts: ["Сколько места в Ceph?"] },
								create_time: 1_761_800_001,
							},
						},
						n2: {
							message: {
								author: { role: "assistant" },
								content: { content_type: "text", parts: ["ASSISTANT_CLAIM 999 TB"] },
								create_time: 1_761_800_002,
							},
						},
						n3: { message: null },
					},
				},
			]),
		);
		const claude = dir.join("claude.json");
		await Bun.write(
			claude,
			JSON.stringify([
				{
					uuid: "u1",
					name: "Отпуск",
					created_at: "2026-09-01T10:00:00Z",
					chat_messages: [
						{
							sender: "human",
							text: "Планирую отпуск в ноябре",
							content: [{ type: "text", text: "Планирую отпуск в ноябре" }],
							created_at: "2026-09-01T10:00:01Z",
						},
						{ sender: "assistant", text: "ASSISTANT_CLAIM", content: [], created_at: "2026-09-01T10:00:02Z" },
					],
				},
			]),
		);
		expect(await importChatExport(a.store, ["sre"], chatgpt, "chatgpt")).toEqual({ imported: 1, conversations: 1 });
		expect(await importChatExport(a.store, ["sre"], claude, "claude")).toEqual({ imported: 1, conversations: 1 });
		expect(await a.store.query("sre", "Ceph", { partition: "knowledge" })).toEqual([]);
		const relationship = [
			...(await a.store.query("sre", "Ceph", { partition: "relationship" })),
			...(await a.store.query("sre", "отпуск", { partition: "relationship" })),
		];
		expect(relationship).toHaveLength(2);
		for (const item of relationship) {
			expect(item.kind).toBe("yuri_said");
			expect(item.authoredBy).toBe("yuri");
			expect(item.text).not.toContain("ASSISTANT_CLAIM");
		}
		expect(deriveVerdictFacts(relationship, item => a.store.verify(item))).toEqual([]);
	});
});
