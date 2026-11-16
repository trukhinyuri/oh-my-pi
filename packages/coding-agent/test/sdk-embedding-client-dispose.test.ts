import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as embedding from "../src/mnemopi/embed-client";
import type {
	MnemopiEmbedCall,
	MnemopiEmbedServerResponse,
	MnemopiEmbedWorkerOutbound,
} from "../src/mnemopi/embed-protocol";
import * as sessionDirectory from "../src/thread/session-directory";

const modelSpec: ModelSpec<Api> = {
	id: "embedding-client-dispose",
	name: "Embedding client dispose",
	api: "test-embedding-client-dispose",
	provider: "managed-primary",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 1024,
};
const model = buildModel(modelSpec);

class FakeEmbeddingWorker implements embedding.MnemopiEmbedWorkerHandle {
	#receiver?: (message: MnemopiEmbedWorkerOutbound | MnemopiEmbedServerResponse) => void;
	readonly errors = new Set<(error: Error) => void>();
	request?: MnemopiEmbedCall;
	terminations = 0;
	terminationStarted = Promise.withResolvers<void>();
	terminationGate?: Promise<void>;
	send(request: MnemopiEmbedCall): void {
		this.request = request;
	}
	onMessage(handler: (message: MnemopiEmbedWorkerOutbound | MnemopiEmbedServerResponse) => void): () => void {
		this.#receiver = handler;
		return () => {
			this.#receiver = undefined;
		};
	}
	onError(handler: (error: Error) => void): () => void {
		this.errors.add(handler);
		return () => {
			this.errors.delete(handler);
		};
	}
	ref(): void {}
	unref(): void {}
	async terminate(): Promise<void> {
		this.terminations++;
		this.terminationStarted.resolve();
		await this.terminationGate;
	}
	reply(value: number): void {
		if (!this.request) throw new Error("embedding request missing");
		this.#receiver?.({ type: "vectors", id: this.request.id, vectors: [[value]] });
	}
}

describe("embedding client shared session lifetime", () => {
	let temp: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	let client: embedding.MnemopiEmbedClient;
	const sessions: AgentSession[] = [];
	const workers: FakeEmbeddingWorker[] = [];
	beforeEach(async () => {
		temp = TempDir.createSync("@pi-embedding-client-dispose-");
		auth = await AuthStorage.create(temp.join("auth.db"));
		auth.keys.setRuntime(model.provider, "test-key");
		registry = new ModelRegistry(auth, temp.join("models.yml"));
		client = new embedding.MnemopiEmbedClient(() => {
			const worker = new FakeEmbeddingWorker();
			workers.push(worker);
			return worker;
		});
		vi.spyOn(embedding, "acquireMnemopiEmbedClient").mockImplementation(() => client.acquireLease());
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		await client.terminate();
		workers.length = 0;
		vi.restoreAllMocks();
		auth.close();
		temp.removeSync();
	});
	const start = async (
		extra: Pick<
			CreateAgentSessionOptions,
			"parentTaskPrefix" | "taskDepth" | "agentId" | "bindProcessState" | "settings"
		> = {},
	) => {
		const { session } = await createAgentSession({
			cwd: temp.path(),
			agentDir: temp.path(),
			sessionManager: SessionManager.inMemory(temp.path()),
			authStorage: auth,
			modelRegistry: registry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			...extra,
		});
		sessions.push(session);
		return session;
	};
	const embed = () => client.embed("fixture", temp.path(), ["fixture"], 1).catch(error => String(error));

	it("preserves two default roots, children, helpers and direct sessions until the last holder", async () => {
		const first = await start();
		const second = await start();
		const child = await start({
			parentTaskPrefix: "0-Embed",
			taskDepth: 1,
			agentId: "0-Embed",
			settings: createSubagentSettings(first.settings),
		});
		const helper = await start({ bindProcessState: false });
		const direct = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: SessionManager.inMemory(temp.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: registry,
			agentId: "Direct",
		});
		sessions.push(direct);
		const pending = embed();
		await child.dispose();
		await helper.dispose();
		await first.dispose();
		expect(workers[0].terminations).toBe(0);
		workers[0].reply(1);
		expect(await pending).toEqual([[1]]);
		const directPending = embed();
		await second.dispose();
		expect(workers[0].terminations).toBe(0);
		workers[0].reply(2);
		expect(await directPending).toEqual([[2]]);
		const last = embed();
		const disposing = direct.dispose();
		expect(direct.dispose()).toBe(disposing);
		await disposing;
		expect(await last).toContain("worker terminated");
		expect(workers[0].terminations).toBe(1);
	});

	it("releases a failed SDK startup without cancelling a surviving root or leaking a hold", async () => {
		const survivor = await start();
		const pending = embed();
		vi.spyOn(AgentSession.prototype, "registerSessionChangeCallback").mockImplementationOnce(() => {
			throw new Error("fixture startup failure");
		});
		await expect(start()).rejects.toThrow("fixture startup failure");
		expect(workers[0].terminations).toBe(0);
		workers[0].reply(1);
		expect(await pending).toEqual([[1]]);
		await survivor.dispose();
		expect(workers[0].terminations).toBe(1);
	});

	it("does not acquire a hold when direct construction fails", async () => {
		const survivor = await start();
		const agent = new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } });
		vi.spyOn(agent, "subscribe").mockImplementationOnce(() => {
			throw new Error("fixture constructor failure");
		});
		expect(
			() =>
				new AgentSession({
					agent,
					sessionManager: SessionManager.inMemory(temp.path()),
					settings: Settings.isolated(),
					modelRegistry: registry,
				}),
		).toThrow("fixture constructor failure");
		const pending = embed();
		await survivor.dispose();
		expect(await pending).toContain("worker terminated");
		expect(workers[0].terminations).toBe(1);
	});

	it("keeps a new lease's transport intact while the previous final release is pending", async () => {
		const releaseOld = client.acquireLease();
		const oldPending = embed();
		const gate = Promise.withResolvers<void>();
		workers[0].terminationGate = gate.promise;
		const disposing = releaseOld();
		await workers[0].terminationStarted.promise;
		const releaseNew = client.acquireLease();
		const newPending = embed();
		gate.resolve();
		await disposing;
		expect(await oldPending).toContain("worker terminated");
		expect(workers[1].terminations).toBe(0);
		workers[1].reply(3);
		expect(await newPending).toEqual([[3]]);
		expect(releaseOld()).toBe(disposing);
		await releaseNew();
		expect(workers[1].terminations).toBe(1);
	});

	it("detaches all old transports and ignores an already-queued old generation error", async () => {
		const releaseOld = client.acquireLease();
		const oldA = client.embed("model-A", temp.path(), ["old A"], 1).catch(error => String(error));
		const oldB = client.embed("model-B", temp.path(), ["old B"], 1).catch(error => String(error));
		const queuedOldError = [...workers[1].errors][0];
		if (!queuedOldError) throw new Error("missing old error callback");
		const gate = Promise.withResolvers<void>();
		workers[0].terminationGate = gate.promise;
		const disposing = releaseOld();
		await workers[0].terminationStarted.promise;
		expect(workers[1].errors.size).toBe(0);
		const releaseNew = client.acquireLease();
		const fresh = client.embed("model-B", temp.path(), ["fresh B"], 1).catch(error => String(error));
		try {
			queuedOldError(new Error("old model-B transport failure"));
			expect(workers[2].terminations).toBe(0);
			workers[2].reply(4);
			expect(await fresh).toEqual([[4]]);
		} finally {
			gate.resolve();
			await disposing;
			await releaseNew();
		}
		expect(await oldA).toContain("worker terminated");
		expect(await oldB).toContain("worker terminated");
	});

	it("owns its lease before a synchronous registration observer disposes it", async () => {
		const survivor = await start();
		const pending = embed();
		let observerDispose: Promise<void> | undefined;
		const stop = sessionDirectory.onLocalSessionRegistered(session => {
			observerDispose = session.dispose();
		});
		let observed: AgentSession;
		try {
			observed = await start({ bindProcessState: false });
		} finally {
			stop();
		}
		await observerDispose;
		expect(observed.isDisposed).toBe(true);
		expect(workers[0].terminations).toBe(0);
		workers[0].reply(5);
		expect(await pending).toEqual([[5]]);
		await survivor.dispose();
		expect(workers[0].terminations).toBe(1);
	});

	it("rolls back a lease if publication itself throws", async () => {
		const survivor = await start();
		const pending = embed();
		vi.spyOn(sessionDirectory, "registerLocalSession").mockImplementationOnce(() => {
			throw new Error("fixture publication failure");
		});
		await expect(start()).rejects.toThrow("fixture publication failure");
		expect(workers[0].terminations).toBe(0);
		workers[0].reply(6);
		expect(await pending).toEqual([[6]]);
		await survivor.dispose();
		expect(workers[0].terminations).toBe(1);
	});
});
