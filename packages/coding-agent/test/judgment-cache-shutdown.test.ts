import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import type { Api, JudgmentResult, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge, JudgmentCache } from "@oh-my-pi/pi-coding-agent/judgment";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const model = {
	id: "jev-preview",
	name: "JEV Preview",
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "https://judge.example.test/",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model<Api>;
const request = {
	state: { change: "cache shutdown" },
	questions: { safe: { type: "noul" as const, instructions: "Is the change safe?" } },
};

afterEach(() => vi.restoreAllMocks());

describe("judgment cache shutdown", () => {
	it("persists an admitted native judgment before close resolves", async () => {
		using dir = TempDir.createSync("@omp-judgment-shutdown-");
		const dbPath = dir.join("cache.db");
		const cache = JudgmentCache.open(dbPath);
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("typesafe", "test-key");
		const registry = new ModelRegistry(auth, "/nonexistent/judgment-shutdown-models.yml");
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		const started = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<Response>();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				started.resolve();
				return reply.promise;
			}),
		);
		const judge = new ChainJudge({
			registry,
			cache,
			purpose: "test",
			settings: Settings.isolated({ modelRoles: { judge: "typesafe/jev-preview" } }),
		});
		let running: Promise<JudgmentResult<typeof request.questions>> | undefined;
		try {
			running = judge.judge(request);
			await started.promise;
			let closed = false;
			const closing = Promise.resolve(cache.close()).then(() => {
				closed = true;
			});
			await Promise.resolve();
			const closedBeforeReply = closed;
			reply.resolve(
				Response.json({
					model: "jev-1.13.0",
					answers: { safe: { type: "noul", noul: 0.75 } },
					usage: { input_tokens: 10, output_tokens: 0 },
				}),
			);
			expect((await running).answers.safe).toEqual({ type: "noul", noul: 0.75 });
			await closing;
			expect(closedBeforeReply).toBe(false);
			using db = new Database(dbPath, { readonly: true });
			expect(db.query("SELECT answer FROM oracle").all()).toEqual([
				{ answer: JSON.stringify({ type: "noul", noul: 0.75 }) },
			]);
			expect(db.query("SELECT COUNT(*) AS n FROM usage").get()).toEqual({ n: 1 });
		} finally {
			reply.reject(new Error("test cleanup"));
			await running?.catch(() => {});
			await cache.close();
			auth.close();
		}
	});

	it("does not admit new cache users after closing begins and releases a lease once", async () => {
		using dir = TempDir.createSync("@omp-judgment-cache-lease-");
		const cache = JudgmentCache.open(dir.join("cache.db"));
		const release = cache.acquire();
		expect(release).toBeDefined();
		const closing = cache.close();
		expect(cache.acquire()).toBeUndefined();
		release!();
		release!();
		await closing;
		expect(cache.close()).toBe(closing);
		expect(cache.acquire()).toBeUndefined();
	});
});
