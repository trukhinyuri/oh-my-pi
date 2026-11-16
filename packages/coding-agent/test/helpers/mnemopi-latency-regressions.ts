import assert from "node:assert/strict";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { MnemopiSessionState, type MnemopiSessionStateApi } from "../../src/mnemopi/state";
import { type RpcApi, type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";
import { memoryThreadService } from "../../src/thread/services/memory";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import type { WorkerPeer } from "../../src/thread/services";

type Entry = { type: string; message: { role: string; content: string } };
type StateFactory = (sessionId: string, entries: Entry[]) => MnemopiSessionState;

export async function checkIdenticalTranscriptReopen(createState: StateFactory): Promise<void> {
	const entries: Entry[] = [{ type: "message", message: { role: "user", content: "repeat exactly" } }];
	let state = createState("cursor-a", entries);
	try {
		await state.forceRetainCurrentSession();
		entries.push({ type: "message", message: { role: "user", content: "repeat exactly" } });
		await state.forceRetainCurrentSession();
		assert.equal(state.lastRetainedTurn, 2);
	} finally {
		await state.dispose({ consolidate: false });
	}
	for (const [sessionId, bothSessions] of [
		["cursor-a", false],
		["cursor-b", true],
		["cursor-a", true],
	] as const) {
		const visible = sessionId === "cursor-a" ? entries : entries.slice(0, 1);
		state = createState(sessionId, visible);
		let writes = 0;
		const remember = state.memory.remember.bind(state.memory);
		state.memory.remember = (...args) => {
			writes++;
			return remember(...args);
		};
		try {
			await state.forceRetainCurrentSession();
			assert.equal(state.lastRetainedTurn, sessionId === "cursor-a" ? 2 : 1);
			assert.equal(writes, sessionId === "cursor-a" ? 0 : 1);
			const cursors = state.memory.db
				.query(
					"SELECT json_extract(metadata_json,'$.session_id') AS session, max(json_extract(metadata_json,'$.retained_through_user_turn')) AS cursor FROM working_memory WHERE source='coding-agent-transcript' GROUP BY session ORDER BY session",
				)
				.all();
			assert.deepEqual(
				cursors,
				bothSessions
					? [
							{ session: "cursor-a", cursor: 2 },
							{ session: "cursor-b", cursor: 1 },
						]
					: [{ session: "cursor-a", cursor: 2 }],
			);
		} finally {
			await state.dispose({ consolidate: false });
		}
	}
}

async function within<T>(promise: Promise<T>): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	// Failure-only bound for real IPC; successful completion awaits the handshake, never a delay.
	const timer = setTimeout(() => timeout.reject(new Error("memory regression handshake timed out")), 2000);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

function endpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame) => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

type ParentApi = { parent: RpcMethod<[], MnemopiSessionStateApi> };

export async function checkScopedRecallCancellation(state: MnemopiSessionState): Promise<void> {
	for (let i = 0; i < 8; i++) await state.memory.remember(`Alice Rust deployment review ${i}`, { extract: false });
	const checkNoMutation = () => {
		const counts = state.memory.db.query("SELECT coalesce(sum(recall_count),0) AS n FROM working_memory").get();
		assert.deepEqual(counts, { n: 0 });
		assert.equal(state.memory.beam.caches.queryCache?.stats().size ?? 0, 0);
	};
	const pre = new AbortController();
	pre.abort(new Error("preabort"));
	assert.equal(await state.recallForContext("Alice Rust", pre.signal), undefined);
	checkNoMutation();

	const channel = new MessageChannel();
	const owner = new RpcLink<ParentApi, RpcApi>(endpoint(channel.port1), { name: "memory-owner" });
	const importer = new RpcLink<RpcApi, ParentApi>(endpoint(channel.port2), { name: "memory-importer" });
	// This service only consumes peer.link; no worker/session runtime is needed.
	memoryThreadService.installMain?.({ link: owner } as unknown as WorkerPeer);
	memoryThreadService.installWorker?.(importer as unknown as WorkerThreadLink);
	owner.handle("parent", () => state);
	const remote = await importer.call("parent");
	const alias = new MnemopiSessionState({
		sessionId: "alias",
		config: state.config,
		session: state.session,
		aliasOf: remote,
	});
	try {
		assert.equal(await alias.recallForContext("Alice Rust", pre.signal), undefined);
		checkNoMutation();
		for (const target of [state, alias]) {
			const controller = new AbortController();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const delivered = Promise.withResolvers<void>();
			const originalSleep = Bun.sleep;
			const descriptor = Object.getOwnPropertyDescriptor(performance, "now");
			const collect = state.collectScopedRecallResults.bind(state);
			state.collectScopedRecallResults = (query, signal) => {
				assert.ok(signal instanceof AbortSignal, "scope/RPC must preserve the actual signal");
				signal.addEventListener("abort", () => delivered.resolve(), { once: true });
				return collect(query, signal);
			};
			let clock = 0;
			Object.defineProperty(performance, "now", { configurable: true, value: () => (clock += 9) });
			Bun.sleep = (async () => {
				entered.resolve();
				await release.promise;
			}) as typeof Bun.sleep;
			let pending: Promise<string | undefined> | undefined;
			try {
				pending = target.recallForContext("Alice Rust", controller.signal);
				void pending.catch(() => {});
				await within(entered.promise);
				assert.ok(state.memory.beam.caches.queryCache, "exercise enabled enhanced caching, not a disabled path");
				controller.abort(new Error("midyield"));
				await within(delivered.promise);
				release.resolve();
				assert.equal(await pending, undefined);
				checkNoMutation();
			} finally {
				controller.abort(new Error("test cleanup"));
				release.resolve();
				await pending?.catch(() => {});
				state.collectScopedRecallResults = collect;
				Bun.sleep = originalSleep;
				if (descriptor) Object.defineProperty(performance, "now", descriptor);
				else Reflect.deleteProperty(performance, "now");
			}
		}
		assert.ok((await remote.collectScopedRecallResults("Alice Rust")).length > 0);
		assert.ok((state.memory.beam.caches.queryCache?.stats().size ?? 0) > 0);
	} finally {
		await alias.dispose({ consolidate: false });
		owner.close();
		importer.close();
		channel.port1.close();
		channel.port2.close();
	}
}
