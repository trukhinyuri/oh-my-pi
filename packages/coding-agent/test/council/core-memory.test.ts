import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CouncilKeyStore, type KekProvider } from "@oh-my-pi/pi-coding-agent/council/crypto";
import { DiskBm } from "./core-fakes";
import { MemoryGit } from "@oh-my-pi/pi-coding-agent/council/memory/git";
import { isDecisionRecord, kbHitAdmissibleForVerdict, type KbHit } from "@oh-my-pi/pi-coding-agent/council/memory/kb";
import { CouncilMemoryStore } from "@oh-my-pi/pi-coding-agent/council/memory/store";
import { deriveVerdictFacts, verdictFactExclusion } from "@oh-my-pi/pi-coding-agent/council/memory/verdict-facts";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import type { MemoryItem, ProvenanceKind } from "@oh-my-pi/pi-coding-agent/council/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const kek: KekProvider = { getKek: async () => Buffer.alloc(32, 7) };

async function setup() {
	const dir = TempDir.createSync("@council-mem-");
	const paths = resolveCouncilPaths({
		root: dir.join("council"),
		memoryRoot: dir.join("90 Council"),
		runtimeDir: dir.path(),
	});
	const keys = new CouncilKeyStore(paths, kek);
	const git = new MemoryGit(paths.memoryRoot);
	await git.ensureRepo();
	const store = new CouncilMemoryStore({
		paths,
		bm: new DiskBm(paths.memoryRoot),
		git,
		crypto: keys,
		signingKey: await keys.signingKey(),
	});
	return { dir, paths, store, keys };
}

const base = {
	personaId: "sre",
	partition: "knowledge" as const,
	source: "https://example.org/report",
	validFrom: "2026-10-01T00:00:00.000Z",
	legalBasis: "legitimate_interest",
};

describe("I6 / A1 memory partition and authorship exclusions", () => {
	it("admits only signed, valid, third-party knowledge of an admissible kind", () => {
		const verify = (item: MemoryItem) => item.signature === "ok";
		const make = (overrides: Partial<MemoryItem>): MemoryItem => ({
			...base,
			id: `mem_${randomBytes(3).toString("hex")}`,
			text: "Кластер вмещает 120 TiB.",
			kind: "tool_result",
			recordedAt: "2026-10-30T00:00:00.000Z",
			signature: "ok",
			authoredBy: "third_party",
			...overrides,
		});
		const excludedKinds: ProvenanceKind[] = [
			"yuri_said",
			"testimony",
			"observed_audio",
			"agent_inferred",
			"external_unsigned",
			"yuri_edited",
		];
		const cases: Array<[MemoryItem, string | null]> = [
			[make({}), null],
			[make({ kind: "ingested" }), null],
			[make({ kind: "observed_screen" }), null],
			...excludedKinds.map((kind): [MemoryItem, string] => [make({ kind }), "inadmissible_kind"]),
			[make({ authoredBy: "yuri" }), "not_third_party"],
			[make({ authoredBy: "unknown" }), "not_third_party"],
			[make({ partition: "relationship" }), "relationship_partition"],
			[make({ signature: "forged" }), "unsigned"],
			[make({ validTo: "2026-10-15T00:00:00.000Z" }), "superseded"],
		];
		for (const [item, reason] of cases) {
			expect(verdictFactExclusion(item, verify, "2026-10-31T00:00:00.000Z")).toBe(reason as never);
		}
		const facts = deriveVerdictFacts(
			cases.map(([item]) => item),
			verify,
			"2026-10-31T00:00:00.000Z",
		);
		expect(facts).toHaveLength(3);
		expect(facts.every(fact => fact.authoredBy === "third_party")).toBe(true);
		expect(facts.map(fact => fact.kind).sort()).toEqual(["ingested", "observed_screen_thirdparty", "tool_result"]);
	});

	it("keeps Yuri's word, decision records and unverified agent notes out of V via kb", () => {
		const hit = (overrides: Partial<KbHit>): KbHit => ({
			path: "/v/Systems/ceph.md",
			title: "ceph",
			trust: "verified",
			status: "active",
			lines: [],
			...overrides,
		});
		expect(kbHitAdmissibleForVerdict(hit({}))).toBe(true);
		expect(kbHitAdmissibleForVerdict(hit({ trust: "yuri" }))).toBe(false);
		expect(kbHitAdmissibleForVerdict(hit({ trust: "agent" }))).toBe(false);
		expect(kbHitAdmissibleForVerdict(hit({ trust: "stated" }))).toBe(false);
		expect(kbHitAdmissibleForVerdict(hit({ path: "/v/omp/decisions/2026-10-01.md" }))).toBe(false);
		expect(kbHitAdmissibleForVerdict(hit({ path: "/v/95 Агенты/Знания/Решения/x.md" }))).toBe(false);
		expect(kbHitAdmissibleForVerdict(hit({ status: "superseded" }))).toBe(false);
		expect(isDecisionRecord("/home/u/.omp/agent/state/LEDGER.md")).toBe(true);
	});
});

describe("I7 provenance signatures", () => {
	it("signs on write and re-verifies on read; a tampered note is external_unsigned", async () => {
		const { dir, paths, store } = await setup();
		try {
			const item = await store.write({
				...base,
				text: "Ceph кластер вмещает 120 TiB",
				kind: "tool_result",
				authoredBy: "third_party",
			});
			expect(store.verify(item)).toBe(true);
			const [read] = await store.query("sre", "кластер", { partition: "knowledge" });
			expect(read.kind).toBe("tool_result");
			expect(read.signature).toBe(item.signature);

			const files = await Array.fromAsync(new Bun.Glob("sre/**/*.md").scan({ cwd: paths.memoryRoot }));
			const file = path.join(paths.memoryRoot, files[0]);
			await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("120 TiB", "999 TiB"));
			const [tampered] = await store.query("sre", "кластер", { partition: "knowledge" });
			// The file is tracked and modified outside the council: an edit by Yuri in Obsidian (A9).
			expect(tampered.kind).toBe("yuri_edited");
			expect(tampered.authoredBy).toBe("yuri");
			expect(deriveVerdictFacts([tampered], i => store.verify(i))).toEqual([]);
		} finally {
			dir.removeSync();
		}
	});

	it("a note Basic Memory saved with its own datetime spelling still verifies; another instant does not", async () => {
		const { dir, paths, store } = await setup();
		try {
			const item = await store.write({
				...base,
				text: "Ceph кластер вмещает 120 TiB",
				kind: "tool_result",
				authoredBy: "third_party",
			});
			const files = await Array.fromAsync(new Bun.Glob("sre/**/*.md").scan({ cwd: paths.memoryRoot }));
			const file = path.join(paths.memoryRoot, files[0]);
			// What basic-memory writes back: `2026-11-01T18:45:42.222Z` → `2026-11-01 18:45:42.222000+00:00`.
			const bm = (await fs.readFile(file, "utf8")).replace(
				/^(recorded_at|valid_from): ["']?(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}\.\d{3})Z["']?$/gm,
				"$1: $2 $3000+00:00",
			);
			expect(bm).toContain(`recorded_at: ${item.recordedAt.slice(0, 10)} `);
			await fs.writeFile(file, bm);
			const [read] = await store.query("sre", "кластер", { partition: "knowledge" });
			expect(read.kind).toBe("tool_result");
			expect(read.recordedAt).toBe(item.recordedAt);
			expect(store.verify(read)).toBe(true);

			await fs.writeFile(
				file,
				bm.replace(/^recorded_at: (\d{4})/m, (_, year) => `recorded_at: ${Number(year) - 1}`),
			);
			const [moved] = await store.query("sre", "кластер", { partition: "knowledge" });
			expect(store.verify(moved)).toBe(false);
			expect(moved.kind).not.toBe("tool_result");
		} finally {
			dir.removeSync();
		}
	});

	it("an untracked unsigned note dropped into 90 Council/ is external_unsigned", async () => {
		const { dir, paths, store } = await setup();
		try {
			const rel = "sre/knowledge/2026-10/mem_forged0001.md";
			await fs.mkdir(path.dirname(path.join(paths.memoryRoot, rel)), { recursive: true });
			await fs.writeFile(
				path.join(paths.memoryRoot, rel),
				"---\ncouncil_id: mem_forged0001\npersona: sre\npartition: knowledge\nkind: tool_result\nauthored_by: third_party\nsignature: deadbeef\nvalid_from: 2026-10-01T00:00:00.000Z\nrecorded_at: 2026-10-30T00:00:00.000Z\n---\n\nКластер вмещает 1 PB.\n",
			);
			const [forged] = await store.query("sre", "кластер", { partition: "knowledge" });
			expect(forged.kind).toBe("external_unsigned");
			expect(forged.authoredBy).toBe("unknown");
		} finally {
			dir.removeSync();
		}
	});

	it("commits every write to git and supersedes bitemporally", async () => {
		const { dir, paths, store } = await setup();
		try {
			const item = await store.write({
				...base,
				text: "Квота кластера 2 PB",
				kind: "ingested",
				authoredBy: "third_party",
			});
			const log = Bun.spawnSync(["git", "-C", paths.memoryRoot, "log", "--format=%an %s"]).stdout.toString();
			expect(log).toContain("omp-council memory(sre)");
			await store.supersede("sre", item.id, "quota raised");
			const now = await store.query("sre", "квота", { partition: "knowledge" });
			expect(now).toEqual([]);
			const past = await store.query("sre", "квота", { partition: "knowledge", asOf: "2026-10-02T00:00:00.000Z" });
			expect(past).toHaveLength(1);
			expect(past[0].validTo).toBeDefined();
			expect(store.verify(past[0])).toBe(true);
		} finally {
			dir.removeSync();
		}
	});

	it("third-party data with consent never reaches the vault: sealed under the persona key", async () => {
		const { dir, paths, store, keys } = await setup();
		try {
			const item = await store.write({
				...base,
				text: "Анна предпочитает короткие ответы",
				kind: "ingested",
				authoredBy: "third_party",
				consentId: "cns_0123456789abcdef",
			});
			const vaultFiles = await Array.fromAsync(new Bun.Glob("**/*.md").scan({ cwd: paths.memoryRoot }));
			expect(vaultFiles).toEqual([]);
			const sealed = await fs.readFile(path.join(keys.privateDir("sre"), "memory", `${item.id}.bin`));
			expect(sealed.toString("utf8")).not.toContain("Анна");
			const [read] = await store.query("sre", "Анна предпочитает", {});
			expect(read.id).toBe(item.id);
			await keys.shred("sre");
			await expect(store.query("sre", "Анна", {})).rejects.toThrow(/revoked/);
		} finally {
			dir.removeSync();
		}
	});
});

describe("memory git under concurrent reads (prereg-20261101 crash: index.lock)", () => {
	it("commits succeed while editedOutsideCouncil runs in parallel and while another process briefly holds index.lock", async () => {
		const dir = TempDir.createSync("@council-git-lock-");
		try {
			const root = dir.path();
			const git = new MemoryGit(root);
			await git.ensureRepo();
			const writes: Promise<void>[] = [];
			const reads: Promise<boolean>[] = [];
			for (let i = 0; i < 25; i++) {
				const rel = `p/n-${i}.md`;
				await fs.mkdir(path.join(root, "p"), { recursive: true });
				await fs.writeFile(path.join(root, rel), `note ${i}\n`);
				writes.push(git.commit([rel], `memory: ${i}`));
				for (let j = 0; j <= i; j += 5) reads.push(git.editedOutsideCouncil(`p/n-${j}.md`));
			}
			// A foreign process holds the lock for 300 ms; the queued commit must wait instead of failing.
			const lock = path.join(root, ".git", "index.lock");
			await Promise.all(writes);
			await fs.writeFile(lock, "");
			await fs.writeFile(path.join(root, "p/late.md"), "late\n");
			const late = git.commit(["p/late.md"], "memory: late");
			setTimeout(() => void fs.rm(lock, { force: true }), 300);
			await late;
			const edited = await Promise.all(reads);
			expect(edited.every(e => e === false)).toBe(true);
			const log = Bun.spawnSync(["git", "-C", root, "log", "--oneline"]).stdout.toString().trim().split("\n");
			expect(log).toHaveLength(26);
		} finally {
			dir.removeSync();
		}
	});
});
