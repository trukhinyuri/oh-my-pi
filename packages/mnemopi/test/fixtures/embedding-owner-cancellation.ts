import assert from "node:assert/strict";
import { Mnemopi } from "../../src/core/memory";
import { resetEmbeddingProviderForTests, setLocalModelInitializerForTests } from "../../src/core/embeddings";

// Invoked in a child whose HOME/cache directories are the test's disposable directory.
const nativeFetch = globalThis.fetch;
const rejectNetwork = () => {
	throw new Error("embedding cancellation fixture must not access the network");
};
globalThis.fetch = Object.assign(rejectNetwork, { preconnect: rejectNetwork });
const initialized = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const inferred: string[] = [];
setLocalModelInitializerForTests(async () => {
	initialized.resolve();
	await release.promise;
	return {
		async *embed(texts: string[]) {
			inferred.push(...texts);
			yield texts.map(() => [1, 0, 0, 0]);
		},
	};
});
const open = () =>
	new Mnemopi({
		dbPath: ":memory:",
		sessionId: "owner",
		llm: false,
		reconcile: false,
		embeddings: { disabled: false, model: "BAAI/bge-base-en-v1.5", apiUrl: "" },
	});
const abandoned = open();
const survivor = open();
try {
	const first = abandoned.recall("abandoned query");
	const rejected = assert.rejects(first, /closed|disposing/);
	await initialized.promise;
	const second = survivor.recall("surviving query");
	await Promise.resolve();
	abandoned.cancelPendingOperations();
	abandoned.close();
	release.resolve();
	await rejected;
	await second;
	assert.deepEqual(inferred, ["surviving query"]);
} finally {
	release.resolve();
	abandoned.close();
	survivor.close();
	resetEmbeddingProviderForTests();
}

let calls = 0;
const entered = Promise.withResolvers<void>();
const complete = Promise.withResolvers<void>();
const provider = {
	available: () => true,
	async *embed(texts: readonly string[]) {
		calls++;
		if (calls === 1) {
			entered.resolve();
			await complete.promise;
		}
		yield texts.map(() => [1, 0, 0, 0]);
	},
};
const memory = new Mnemopi({
	dbPath: ":memory:",
	sessionId: "cache",
	llm: false,
	reconcile: false,
	embeddings: { disabled: false, model: "signal-cache-fixture", provider },
});
try {
	const controller = new AbortController();
	const pending = memory.recall("same cache query", 5, { signal: controller.signal });
	const rejected = assert.rejects(pending, /cancelled query/);
	await entered.promise;
	controller.abort(new Error("cancelled query"));
	complete.resolve();
	await rejected;
	await memory.recall("same cache query");
	assert.equal(calls, 2, "an aborted vector must not populate the query cache");
} finally {
	complete.resolve();
	memory.close();
	resetEmbeddingProviderForTests();
}
let apiRequests = 0;
const keyStarted = Promise.withResolvers<void>();
const keyReady = Promise.withResolvers<void>();
globalThis.fetch = Object.assign(
	async () => {
		apiRequests++;
		return Response.json({ data: [{ embedding: [1, 0, 0, 0] }] });
	},
	{ preconnect: rejectNetwork },
);
const apiMemory = new Mnemopi({
	dbPath: ":memory:",
	sessionId: "api",
	llm: false,
	reconcile: false,
	embeddings: {
		disabled: false,
		model: "text-embedding-3-small",
		apiUrl: "https://embedding-fixture.invalid",
		apiKey: async () => {
			keyStarted.resolve();
			await keyReady.promise;
			return "synthetic-fixture-token";
		},
	},
});
try {
	const controller = new AbortController();
	const pending = apiMemory.recall("auth continuation query", 5, { signal: controller.signal });
	const rejected = assert.rejects(pending, /cancelled auth/);
	await keyStarted.promise;
	controller.abort(new Error("cancelled auth"));
	keyReady.resolve();
	await rejected;
	assert.equal(apiRequests, 0, "cancelled authentication must not start an embedding request");
	await apiMemory.recall("auth continuation query");
	assert.equal(apiRequests, 1);
} finally {
	keyReady.resolve();
	apiMemory.close();
	resetEmbeddingProviderForTests();
	globalThis.fetch = nativeFetch;
}
console.log(
	JSON.stringify({
		pass: true,
		abandonedInferenceCalls: 0,
		survivingInferenceCalls: inferred.length,
		uncachedProviderCalls: calls,
		uncancelledFakeApiRequests: apiRequests,
	}),
);
