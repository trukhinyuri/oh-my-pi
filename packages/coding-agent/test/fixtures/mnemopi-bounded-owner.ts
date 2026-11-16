import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { resetEmbeddingProviderForTests, setLocalModelInitializerForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { MnemopiEmbedClient, type MnemopiEmbedWorkerHandle } from "../../src/mnemopi/embed-client";
import type { MnemopiBackendConfig } from "../../src/mnemopi/config";
import { MnemopiSessionState, loadMnemopi, loadMnemopiCore } from "../../src/mnemopi/state";
import type { AgentSession } from "../../src/session/agent-session";

const home = process.env.MNEMOPI_TEST_HOME;
if (!home) throw new Error("isolated MNEMOPI_TEST_HOME required");
const rejectNetwork = () => {
	throw new Error("bounded owner fixture must not access the network");
};
globalThis.fetch = Object.assign(rejectNetwork, { preconnect: rejectNetwork });
await loadMnemopi();
await loadMnemopiCore();
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
process.on("unhandledRejection", onUnhandled);
const results = [];
try {
	for (const hasSibling of [false, true]) {
		const calls: string[][] = [];
		const client = new MnemopiEmbedClient(() => {
			let receiver: Parameters<MnemopiEmbedWorkerHandle["onMessage"]>[0] | undefined;
			return {
				send(request) {
					if (request.type === "embed") calls.push([...request.texts]);
					queueMicrotask(() =>
						receiver?.(
							request.type === "init"
								? { type: "ready", id: request.id }
								: { type: "vectors", id: request.id, vectors: request.texts.map(() => [1, 0, 0, 0]) },
						),
					);
				},
				onMessage(handler) {
					receiver = handler;
					return () => {
						receiver = undefined;
					};
				},
				onError() {
					return () => {};
				},
				ref() {},
				unref() {},
				async terminate() {},
			};
		});
		const releaseOwner = client.acquireLease();
		const releaseSibling = hasSibling ? client.acquireLease() : undefined;
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		setLocalModelInitializerForTests(async () => {
			entered.resolve();
			await gate.promise;
			return {
				async *embed(texts: string[]) {
					yield await client.embed("fast-bge-base-en-v1.5", home, texts, 1);
				},
			};
		});
		const config: MnemopiBackendConfig = {
			dbPath: join(home, `bounded-${hasSibling}.db`),
			bank: `fixture-${hasSibling}`,
			autoRecall: false,
			autoRetain: false,
			polyphonicRecall: false,
			enhancedRecall: false,
			proactiveLinking: false,
			retainEveryNTurns: 1,
			recallLimit: 2,
			recallContextTurns: 1,
			recallMaxQueryChars: 800,
			injectionTokenLimit: 1024,
			debug: false,
			providerOptions: { noEmbeddings: false, embeddingModel: "BAAI/bge-base-en-v1.5", llm: false },
			llmMode: "none",
		};
		const session = {
			sessionManager: { getEntries: () => [], getBranch: () => [], getCwd: () => home },
			subscribe: () => () => {},
		} as unknown as AgentSession;
		const create = (sessionId: string) => new MnemopiSessionState({ sessionId, config, session });
		const owner = create("abandoned");
		// Construct both owners before retaining so the sibling does not also reconcile the first row.
		const sibling = hasSibling ? create("surviving") : undefined;
		try {
			const databases = owner.memory.db.query("PRAGMA database_list").all() as { name: string; file: string }[];
			const actualPath = databases.find(row => row.name === "main")!.file;
			await owner.rememberScoped("abandoned source", { extract: false });
			await entered.promise;
			if (sibling) await sibling.rememberScoped("surviving source", { extract: false });
			const started = performance.now();
			// The initializer remains held throughout disposal: completion itself proves boundedness.
			await owner.dispose({ timeoutMs: 15 });
			const disposeMs = performance.now() - started;
			await releaseOwner();
			gate.resolve();
			await Promise.all([owner.memory.flushExtractions(), sibling?.memory.flushExtractions()]);
			const checkpoint = Promise.withResolvers<void>();
			setImmediate(checkpoint.resolve);
			await checkpoint.promise;
			assert.deepEqual(calls, hasSibling ? [["surviving source"]] : []);
			using db = new Database(actualPath);
			const durable = db.query("SELECT content FROM working_memory ORDER BY content").all();
			assert.deepEqual(
				durable,
				hasSibling
					? [{ content: "abandoned source" }, { content: "surviving source" }]
					: [{ content: "abandoned source" }],
			);
			if (sibling) await sibling.dispose({ consolidate: false });
			await releaseSibling?.();
			const callsBeforeRecovery = calls.length;
			// A new lease/owner can recover the deliberately cancelled vector; no global shutdown policy changes.
			const releaseFresh = client.acquireLease();
			const fresh = create("fresh");
			try {
				await fresh.memory.flushExtractions();
				assert.equal(calls.length, callsBeforeRecovery + 1);
				assert.deepEqual(calls.at(-1), ["abandoned source"]);
				assert.deepEqual(db.query("SELECT count(*) AS n FROM memory_embeddings").get(), { n: hasSibling ? 2 : 1 });
			} finally {
				await fresh.dispose({ consolidate: false });
				await releaseFresh();
			}
			results.push({
				hasSibling,
				disposeMs,
				abandonedCallsBeforeRecovery: 0,
				survivingCalls: callsBeforeRecovery,
				newLeaseRecovery: true,
			});
		} finally {
			gate.resolve();
			await owner.dispose({ consolidate: false });
			await sibling?.dispose({ consolidate: false });
			await releaseOwner();
			await releaseSibling?.();
			await client.terminate();
			resetEmbeddingProviderForTests();
		}
	}
	const checkpoint = Promise.withResolvers<void>();
	setImmediate(checkpoint.resolve);
	await checkpoint.promise;
	assert.deepEqual(unhandled, []);
	console.log(JSON.stringify({ pass: true, cases: results, unhandledRejections: 0 }));
} finally {
	process.off("unhandledRejection", onUnhandled);
}
