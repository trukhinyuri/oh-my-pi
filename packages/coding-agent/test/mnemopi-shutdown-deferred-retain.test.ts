import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir, withFileLock } from "@oh-my-pi/pi-utils";
import type { MnemopiBackendConfig } from "../src/mnemopi/config";
import { loadMnemopi, loadMnemopiCore, MnemopiSessionState } from "../src/mnemopi/state";
import type { AgentSession } from "../src/session/agent-session";

interface Turn {
	user: string;
	assistant: string;
}

let root: TempDir;
const states: MnemopiSessionState[] = [];

beforeAll(async () => {
	await loadMnemopi();
	await loadMnemopiCore();
});

beforeEach(() => {
	root = TempDir.createSync("@mnemopi-shutdown-deferred-");
});

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose({ consolidate: false });
	await root.remove();
});

/** `impatient` gives up on the bank's operation lease after ~20 ms instead of the default 5 s. */
function config(retainEveryNTurns: number, impatient: boolean): MnemopiBackendConfig {
	return {
		dbPath: path.join(root.path(), "mnemopi.db"),
		bank: "shutdown-fixture",
		autoRecall: false,
		autoRetain: true,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: false,
		retainEveryNTurns,
		recallLimit: 2,
		recallContextTurns: 1,
		recallMaxQueryChars: 800,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: {
			noEmbeddings: true,
			llm: false,
			...(impatient ? { operationLease: { retries: 3, retryDelayMs: 10 } } : {}),
		} as MnemopiBackendConfig["providerOptions"],
		llmMode: "none",
	};
}

/** A session whose transcript is `turns`; the array may grow while the session is open. */
function open(sessionId: string, turns: Turn[], retainEveryNTurns = 4, impatient = false): MnemopiSessionState {
	const session = {
		sessionManager: {
			getEntries: () =>
				turns.flatMap(turn => [
					{ type: "message", timestamp: Date.now(), message: { role: "user", content: turn.user } },
					{
						type: "message",
						timestamp: Date.now(),
						message: { role: "assistant", content: [{ type: "text", text: turn.assistant }] },
					},
				]),
			getBranch: () => [],
			getCwd: () => root.path(),
		},
		subscribe: () => () => {},
	} as unknown as AgentSession;
	const state = new MnemopiSessionState({ sessionId, config: config(retainEveryNTurns, impatient), session });
	states.push(state);
	return state;
}

function bankFile(state: MnemopiSessionState): string {
	const databases = state.memory.db.query("PRAGMA database_list").all() as { name: string; file: string }[];
	return databases.find(database => database.name === "main")!.file;
}

/** The bank's operation lease as another omp process would hold it while it writes or consolidates. */
async function holdBankLease(file: string): Promise<() => Promise<void>> {
	const held = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const lease = withFileLock(`${file}.mnemopi-operations`, async () => {
		held.resolve();
		await gate.promise;
	});
	await held.promise;
	return async () => {
		gate.resolve();
		await lease;
	};
}

function storedTranscripts(file: string): { session: string; throughTurn: number; content: string }[] {
	using db = new Database(file, { readonly: true });
	return db
		.query(`
			SELECT
				json_extract(metadata_json, '$.session_id') AS session,
				json_extract(metadata_json, '$.retained_through_user_turn') AS throughTurn,
				content
			FROM working_memory
			WHERE source = 'coding-agent-transcript'
			ORDER BY throughTurn
		`)
		.all() as { session: string; throughTurn: number; content: string }[];
}

function occurrences(rows: readonly { content: string }[], text: string): number {
	return rows.reduce((total, row) => total + row.content.split(text).length - 1, 0);
}

describe("mnemopi dispose under a shutdown budget", () => {
	it("hands an unwritten transcript to the next session of the bank, which stores it once", async () => {
		const leaving = open("print-run", [{ user: "which port does the relay use", assistant: "the relay uses 9443" }]);
		const file = bankFile(leaving);
		const release = await holdBankLease(file);

		const started = performance.now();
		await leaving.dispose({ timeoutMs: 20 });
		expect(performance.now() - started).toBeLessThan(1000);
		await release();
		expect(storedTranscripts(file)).toEqual([]);

		const next = open("next-run", []);
		await next.memory.flushExtractions();
		const stored = storedTranscripts(file);
		expect(stored.map(row => [row.session, row.throughTurn])).toEqual([["print-run", 1]]);
		expect(occurrences(stored, "which port does the relay use")).toBe(1);
		expect(occurrences(stored, "the relay uses 9443")).toBe(1);
		await next.dispose();

		const later = open("later-run", []);
		await later.memory.flushExtractions();
		expect(storedTranscripts(file)).toHaveLength(1);
		expect(fs.existsSync(`${file}.retain-journal`)).toBe(false);
	});

	it("hands over a retain still queued from agent_end and the turns after it, each turn once", async () => {
		const turns: Turn[] = [{ user: "rename the flag to dryRun", assistant: "renamed the flag" }];
		const leaving = open("long-run", turns, 1);
		const file = bankFile(leaving);
		const release = await holdBankLease(file);

		const agentEnd = leaving.maybeRetainOnAgentEnd([]);
		// Let the agent_end retain read the one-turn transcript and queue its write behind the lease.
		await Bun.sleep(0);
		turns.push({ user: "now update the changelog", assistant: "changelog updated" });
		await leaving.dispose({ timeoutMs: 20 });
		await agentEnd;
		await release();
		expect(storedTranscripts(file)).toEqual([]);

		const next = open("next-run", []);
		await next.memory.flushExtractions();
		const stored = storedTranscripts(file);
		expect(stored.map(row => [row.session, row.throughTurn])).toEqual([
			["long-run", 1],
			["long-run", 2],
		]);
		expect(occurrences(stored, "rename the flag to dryRun")).toBe(1);
		expect(occurrences(stored, "now update the changelog")).toBe(1);
	});

	it("without a budget waits for the bank and writes the transcript itself", async () => {
		const leaving = open("interactive", [{ user: "what is the retry limit", assistant: "the retry limit is 5" }]);
		const file = bankFile(leaving);
		const release = await holdBankLease(file);

		let disposed = false;
		const disposing = leaving.dispose().then(() => {
			disposed = true;
		});
		await Bun.sleep(60);
		expect(disposed).toBe(false);
		await release();
		await disposing;

		expect(storedTranscripts(file).map(row => [row.session, row.throughTurn])).toEqual([["interactive", 1]]);
		expect(fs.existsSync(`${file}.retain-journal`)).toBe(false);
	});
});

describe("mnemopi dispose while another process keeps the bank's operation lease", () => {
	it("keeps the final transcript for the next session of the bank, which stores it once", async () => {
		const leaving = open(
			"quit-run",
			[{ user: "where is the audit log", assistant: "the audit log is in /var/log/app" }],
			4,
			true,
		);
		const file = bankFile(leaving);
		const release = await holdBankLease(file);

		// No shutdown budget: the wait for the lease runs out on its own.
		await leaving.dispose();
		expect(storedTranscripts(file)).toEqual([]);
		await release();

		const next = open("next-run", []);
		await next.memory.flushExtractions();
		const stored = storedTranscripts(file);
		expect(stored.map(row => [row.session, row.throughTurn])).toEqual([["quit-run", 1]]);
		expect(occurrences(stored, "where is the audit log")).toBe(1);
		await next.dispose();

		const later = open("later-run", []);
		await later.memory.flushExtractions();
		expect(storedTranscripts(file)).toHaveLength(1);
		expect(fs.existsSync(`${file}.retain-journal`)).toBe(false);
	});
});
