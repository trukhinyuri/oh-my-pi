/**
 * A Cloud Code Assist `429 RESOURCE_EXHAUSTED / QUOTA_EXHAUSTED` with a
 * multi-hour reset must not be retried on the account that returned it.
 *
 * Production (google-antigravity/claude-opus-5-5, 2026-11-01): the pool had
 * one account still under quota, but the model's discovered `accountAccess`
 * did not list it. The usage-limit mark counted it as a free sibling and
 * reported a credential switch, selection handed the exhausted account out
 * again, and every turn spent its whole retry budget on that account before
 * the fallback chain was consulted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const HOUR_MS = 60 * 60 * 1000;
const PROVIDER = "google-antigravity";
const CLAUDE = "claude-sonnet-4-6";
const GEMINI = "gemini-3.8-flash";
const FALLBACK = "anthropic/claude-sonnet-4-5";

/** The response body omp logged for the production failure, verbatim apart from the model. */
const QUOTA_EXHAUSTED_429 = `Cloud Code Assist API error (429): ${JSON.stringify(
	{
		error: {
			code: 429,
			message:
				"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5h18m31s.",
			status: "RESOURCE_EXHAUSTED",
			details: [
				{
					"@type": "type.googleapis.com/google.rpc.ErrorInfo",
					reason: "QUOTA_EXHAUSTED",
					domain: "cloudcode-pa.googleapis.com",
					metadata: {
						uiMessage: "true",
						model: CLAUDE,
						quotaResetDelay: "5h18m31.700413788s",
						quotaResetTimeStamp: new Date(Date.now() + 5.3 * HOUR_MS).toISOString(),
					},
				},
				{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "19111.700413788s" },
			],
		},
	},
	null,
	2,
)}\n`;

function quotaExhaustedStream(model: Model<Api>, credentialId: number | undefined): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const error: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: QUOTA_EXHAUSTED_429,
			errorStatus: 429,
			credentialId,
			timestamp: Date.now(),
		};
		stream.push({ type: "error", reason: "error", error });
	});
	return stream;
}

type AntigravityRequest = { model: string; email: string | undefined };

describe("AgentSession QUOTA_EXHAUSTED failover", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	/** Accounts whose OAuth key resolution currently fails (e.g. a refresh that stopped working). */
	let unservable: Set<string>;

	beforeEach(async () => {
		// Upstream pauses google-antigravity (#18341); these fixtures model the user who
		// turned it back on (`cfgOperatorUnpausedProviders`), the path its pool still serves.
		oauthUtils.setUnpausedProviders([PROVIDER]);
		tempDir = TempDir.createSync("@pi-quota-exhausted-failover-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"), {
			usageProviderResolver: () => undefined,
		});
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		unservable = new Set();
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[PROVIDER] as OAuthCredentials;
			if (unservable.has(credential.email ?? "")) return null;
			return { apiKey: `key-${credential.email}`, newCredentials: credential };
		});
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		authStorage.close();
		tempDir.removeSync();
		oauthUtils.setUnpausedProviders([]);
	});

	async function addAccounts(emails: string[]): Promise<Map<string, number>> {
		await authStorage.credentials.set(
			PROVIDER,
			emails.map(email => ({
				type: "oauth" as const,
				access: `access-${email}`,
				refresh: `refresh-${email}`,
				expires: Date.now() + HOUR_MS,
				email,
				projectId: "project",
			})),
		);
		return new Map(
			authStorage.credentials
				.list(PROVIDER)
				.flatMap(row => (row.credential.type === "oauth" ? [[row.credential.email ?? "", row.id] as const] : [])),
		);
	}

	/**
	 * Run one prompt. Antigravity requests resolve their account exactly as a
	 * real request does (so the error carries the serving row and the session
	 * gets its sticky); `fails` decides which of them answer with the 429.
	 */
	async function runTurn(options: {
		listedAccounts?: string[];
		fallbackChain: string[];
		maxRetries: number;
		fails: (request: AntigravityRequest, index: number) => boolean;
	}): Promise<{ requests: string[]; antigravity: AntigravityRequest[] }> {
		const bundled = getBundledModel(PROVIDER, CLAUDE);
		if (!bundled) throw new Error("Expected bundled model to exist");
		const primary: Model<Api> = options.listedAccounts
			? { ...bundled, accountAccess: Object.fromEntries(options.listedAccounts.map(email => [email, {}])) }
			: bundled;
		const requests: string[] = [];
		const antigravity: AntigravityRequest[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options_) => {
				requests.push(`${model.provider}/${model.id}`);
				if (model.provider !== PROVIDER) {
					mock.push({ content: [`ok:${model.provider}/${model.id}`] });
					return mock.stream(model, context, options_);
				}
				const accountAccess = model.id === primary.id ? primary.accountAccess : model.accountAccess;
				const stream = new AssistantMessageEventStream();
				void authStorage.keys
					.getWithCredential(PROVIDER, session?.sessionId, {
						modelId: model.id,
						accountIds: accountAccess && Object.keys(accountAccess),
					})
					.then(resolved => {
						const request = { model: model.id, email: resolved?.apiKey.replace(/^key-/, "") };
						antigravity.push(request);
						const inner = options.fails(request, antigravity.length - 1)
							? quotaExhaustedStream(model, resolved?.credentialId)
							: (mock.push({ content: [`ok:${model.id}:${request.email}`] }),
								mock.stream(model, context, options_));
						void (async () => {
							for await (const event of inner) stream.push(event);
							stream.end();
						})();
					});
				return stream;
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.maxRetries": options.maxRetries,
			"retry.baseDelayMs": 0,
			"retry.maxDelayMs": 30_000,
			"retry.modelFallback": true,
			"retry.fallbackOn": "usage-limit",
			"retry.waitForUsageReset": false,
			"retry.fallbackChains": { default: options.fallbackChain },
		});
		settings.setModelRole("default", `${primary.provider}/${primary.id}`);
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });

		await session.prompt("Continue the task");
		await session.waitForIdle();

		const last = session.messages.at(-1);
		expect(last?.role === "assistant" && last.stopReason).toBe("stop");
		return { requests, antigravity };
	}

	it("serves the free unlisted account once, then falls back when it is exhausted too", async () => {
		// Selection tries every unblocked account before reusing a blocked
		// discovered one, so the unlisted free account is a real switch; its
		// own 429 then leaves no free sibling and the chain runs at once.
		const exhausted = "exhausted@example.com";
		const listedBlocked = "listed-blocked@example.com";
		const unlisted = "unlisted@example.com";
		const ids = await addAccounts([exhausted, listedBlocked, unlisted]);
		// The other account the model lists is out of quota for days.
		await authStorage.limits.markReached(PROVIDER, undefined, {
			credentialId: ids.get(listedBlocked),
			modelId: CLAUDE,
			retryAfterMs: 100 * HOUR_MS,
			providerTimed: true,
		});

		const { requests, antigravity } = await runTurn({
			listedAccounts: [exhausted, listedBlocked],
			fallbackChain: [FALLBACK],
			maxRetries: 2,
			fails: () => true,
		});

		expect(requests).toEqual([`${PROVIDER}/${CLAUDE}`, `${PROVIDER}/${CLAUDE}`, FALLBACK]);
		expect(antigravity).toEqual([
			{ model: CLAUDE, email: exhausted },
			{ model: CLAUDE, email: unlisted },
		]);
		expect(session?.model?.provider).toBe("anthropic");
	});

	it("falls back at once when the only free sibling cannot resolve and selection returns the exhausted account", async () => {
		// The mark reports a free sibling, but its OAuth key does not resolve, so
		// selection's last-resort pass hands the exhausted account out again. The
		// claimed switch is checked against that resolve and rejected: the chain
		// runs instead of spending the retry budget on the same quota.
		const exhausted = "exhausted@example.com";
		const spare = "spare@example.com";
		await addAccounts([exhausted, spare]);
		unservable.add(spare);

		const { requests, antigravity } = await runTurn({
			listedAccounts: [exhausted],
			fallbackChain: [FALLBACK],
			maxRetries: 2,
			fails: () => true,
		});

		expect(requests).toEqual([`${PROVIDER}/${CLAUDE}`, FALLBACK]);
		expect(antigravity).toEqual([{ model: CLAUDE, email: exhausted }]);
		expect(session?.model?.provider).toBe("anthropic");
	});

	it("rotates to an unlisted account when selection falls back to it", async () => {
		// The listed account stops resolving after its 429, so selection's
		// last-resort pass serves the unlisted one: that is a real switch.
		const listed = "listed@example.com";
		const other = "other@example.com";
		await addAccounts([listed, other]);

		const { requests, antigravity } = await runTurn({
			listedAccounts: [listed],
			fallbackChain: [FALLBACK],
			maxRetries: 2,
			fails: request => {
				if (request.email !== listed) return false;
				unservable.add(listed);
				return true;
			},
		});

		expect(requests).toEqual([`${PROVIDER}/${CLAUDE}`, `${PROVIDER}/${CLAUDE}`]);
		expect(antigravity).toEqual([
			{ model: CLAUDE, email: listed },
			{ model: CLAUDE, email: other },
		]);
		expect(session?.model?.provider).toBe(PROVIDER);
	});

	it("stops trusting a claimed account switch once the same account fails again", async () => {
		const only = "only@example.com";
		await addAccounts([only, "spare@example.com"]);
		// A mark that claims a free sibling without naming one cannot be checked.
		vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });

		const { requests, antigravity } = await runTurn({
			listedAccounts: [only],
			fallbackChain: [FALLBACK],
			maxRetries: 2,
			fails: () => true,
		});

		// One retry for the claimed switch; the repeat on the same account falls back.
		expect(requests).toEqual([`${PROVIDER}/${CLAUDE}`, `${PROVIDER}/${CLAUDE}`, FALLBACK]);
		expect(antigravity.map(request => request.email)).toEqual([only, only]);
	});

	it("does not treat the same account failing on another model as a repeat", async () => {
		const only = "only@example.com";
		await addAccounts([only]);
		vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: true });

		const { requests, antigravity } = await runTurn({
			fallbackChain: [`${PROVIDER}/${GEMINI}`],
			maxRetries: 5,
			// Claude stays capped; Gemini's first request hits its own quota once.
			fails: (request, index) => request.model === CLAUDE || index === 2,
		});

		expect(requests).toEqual([
			`${PROVIDER}/${CLAUDE}`,
			`${PROVIDER}/${CLAUDE}`,
			`${PROVIDER}/${GEMINI}`,
			`${PROVIDER}/${GEMINI}`,
		]);
		expect(new Set(antigravity.map(request => request.email))).toEqual(new Set([only]));
		expect(session?.model?.id).toBe(GEMINI);
	});
});
