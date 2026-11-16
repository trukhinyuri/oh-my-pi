import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { checkRecallYieldAndOwnership, checkConsolidationInterleavings } from "./helpers/memory-loop-regressions";
import { checkFileOperationOwnership } from "./helpers/memory-operation-ownership";
import { checkDeletedGraphSources } from "./helpers/memory-ghost-links";
import { Mnemopi } from "../src/core/memory";

it("yields without leaked phases and preserves recall counters, retention, cancellation and consolidation rollback", async () => {
	await checkRecallYieldAndOwnership();
	await checkConsolidationInterleavings();
});

it("serializes cooperating processes and releases an owner's queue/lease on cancellation or crash", async () => {
	const root = TempDir.createSync("@mnemopi-operation-ownership-");
	try {
		await checkFileOperationOwnership(root.path());
	} finally {
		await root.remove();
	}
});

it("does not relink deleted Beam sources through surviving gist/fact enrichment", async () => {
	const root = TempDir.createSync("@mnemopi-deleted-graph-");
	try {
		await checkDeletedGraphSources(root.path());
	} finally {
		await root.remove();
	}
});

it("preserves supplied provenance while retaining no-metadata duplicate behavior", async () => {
	const memory = new Mnemopi({ dbPath: ":memory:", embeddings: false, llm: false, reconcile: false });
	try {
		const first = await memory.remember("same content", { metadata: { session_id: "a", cursor: 1 } });
		expect(await memory.remember("same content", { metadata: { session_id: "a", cursor: 1 } })).toBe(first);
		expect(await memory.remember("same content")).toBe(first);
		expect(await memory.remember("same content", { metadata: { session_id: "b", cursor: 1 } })).not.toBe(first);
		expect(await memory.remember("same content", { metadata: { session_id: "a", cursor: 2 } })).not.toBe(first);
		const rows = memory.db.query("SELECT metadata_json FROM working_memory ORDER BY rowid").all() as {
			metadata_json: string;
		}[];
		expect(rows.map(row => JSON.parse(row.metadata_json))).toEqual([
			{ session_id: "a", cursor: 1 },
			{ session_id: "b", cursor: 1 },
			{ session_id: "a", cursor: 2 },
		]);
	} finally {
		memory.close();
	}
});

it("cancels active initialization and cache publication without cancelling a sibling", async () => {
	const root = TempDir.createSync("@mnemopi-active-cancel-");
	try {
		const child = Bun.spawn(
			[process.execPath, "--smol", new URL("./fixtures/embedding-owner-cancellation.ts", import.meta.url).pathname],
			{
				env: {
					...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MNEMOPI_"))),
					BUN_BE_BUN: "1",
					HOME: root.path(),
					XDG_CONFIG_HOME: root.path(),
					XDG_DATA_HOME: root.path(),
					XDG_CACHE_HOME: root.path(),
					PI_CODING_AGENT_DIR: root.path(),
					OMP_AGENT_DIR: root.path(),
					NODE_ENV: "development",
					BUN_ENV: "development",
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		// Failure-only process deadline: fake timers cannot terminate a hung child.
		const timer = setTimeout(() => child.kill(), 5000);
		try {
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			if (exit !== 0) throw new Error(stderr || stdout);
			expect(JSON.parse(stdout)).toEqual({
				pass: true,
				abandonedInferenceCalls: 0,
				survivingInferenceCalls: 1,
				uncachedProviderCalls: 2,
				uncancelledFakeApiRequests: 1,
			});
		} finally {
			clearTimeout(timer);
		}
	} finally {
		await root.remove();
	}
});

it("cancels every owner-scoped background embedding producer and preserves fresh-owner recovery", async () => {
	const root = TempDir.createSync("@mnemopi-background-owner-");
	try {
		const child = Bun.spawn(
			[process.execPath, "--smol", new URL("./fixtures/background-embedding-owner.ts", import.meta.url).pathname],
			{
				env: {
					...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MNEMOPI_"))),
					BUN_BE_BUN: "1",
					HOME: root.path(),
					XDG_CONFIG_HOME: root.path(),
					XDG_DATA_HOME: root.path(),
					XDG_CACHE_HOME: root.path(),
					PI_CODING_AGENT_DIR: root.path(),
					OMP_AGENT_DIR: root.path(),
					MNEMOPI_TEST_HOME: root.path(),
					NODE_ENV: "development",
					BUN_ENV: "development",
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		// Failure-only child deadline; successful paths use initialization/completion handshakes.
		const timer = setTimeout(() => child.kill(), 5000);
		try {
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			if (exit !== 0) throw new Error(stderr || stdout);
			const report = JSON.parse(stdout);
			expect(report.pass).toBe(true);
			expect(report.cases.map((item: { mode: string }) => item.mode)).toEqual([
				"remember",
				"extract-enrich",
				"duplicate-projection",
				"batch",
				"update",
				"sleep",
				"sleep-all",
				"reconcile-stale",
				"reconcile-missing",
			]);
			expect(report.borrowedExtractionCancelled).toBe(true);
			expect(report.survivingExtraction).toBe(true);
		} finally {
			clearTimeout(timer);
		}
	} finally {
		await root.remove();
	}
});
