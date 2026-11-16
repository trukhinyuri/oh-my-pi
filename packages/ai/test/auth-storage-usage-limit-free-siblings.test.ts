/**
 * `markReached` names every sibling behind `switched: true`, so a caller can
 * check that the account the next selection hands out is one of them rather
 * than the account that just ran out of quota.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { removeWithRetries } from "../../utils/src/temp";

const HOUR_MS = 60 * 60 * 1000;
const PROVIDER = "google-antigravity";
const MODEL_ID = "claude-opus-5-5";

// Upstream pauses google-antigravity by default (#18341); the fork's operators turn it
// back on through `auth.unpausedProviders`, which is the path these accounts take.

describe("usage-limit mark names its free siblings", () => {
	let tempDir = "";
	let store: AuthCredentialStore | null = null;
	let auth: AuthStorage | null = null;
	let ids = new Map<string, number>();

	beforeEach(async () => {
		oauthUtils.setUnpausedProviders([PROVIDER]);
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-usage-limit-free-siblings-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		auth = new AuthStorage(store, { usageProviderResolver: () => undefined });
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[PROVIDER] as OAuthCredentials;
			return { apiKey: `key-${credential.email}`, newCredentials: credential };
		});
		await auth.credentials.set(
			PROVIDER,
			["failed@example.com", "blocked@example.com", "free-a@example.com", "free-b@example.com"].map(email => ({
				type: "oauth" as const,
				access: `access-${email}`,
				refresh: `refresh-${email}`,
				expires: Date.now() + HOUR_MS,
				email,
				projectId: "project",
			})),
		);
		ids = new Map(
			store
				.listAuthCredentials(PROVIDER)
				.flatMap(row => (row.credential.type === "oauth" ? [[row.credential.email ?? "", row.id] as const] : [])),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		oauthUtils.setUnpausedProviders([]);
		auth?.close();
		auth = null;
		store = null;
		if (tempDir) await removeWithRetries(tempDir);
		tempDir = "";
	});

	test("lists only unblocked siblings, never the failed account", async () => {
		if (!auth) throw new Error("test setup failed");
		await auth.limits.markReached(PROVIDER, undefined, {
			credentialId: ids.get("blocked@example.com"),
			modelId: MODEL_ID,
			retryAfterMs: 100 * HOUR_MS,
			providerTimed: true,
		});

		const mark = await auth.limits.markReached(PROVIDER, "session", {
			credentialId: ids.get("failed@example.com"),
			modelId: MODEL_ID,
			retryAfterMs: 5 * HOUR_MS,
			providerTimed: true,
		});

		expect(mark.switched).toBe(true);
		expect(new Set<number | undefined>(mark.availableCredentialIds)).toEqual(
			new Set([ids.get("free-a@example.com"), ids.get("free-b@example.com")]),
		);
		expect(mark.retryAtMs).toBeUndefined();
	});

	test("names no sibling when every other account is blocked", async () => {
		if (!auth) throw new Error("test setup failed");
		for (const email of ["blocked@example.com", "free-a@example.com", "free-b@example.com"]) {
			await auth.limits.markReached(PROVIDER, undefined, {
				credentialId: ids.get(email),
				modelId: MODEL_ID,
				retryAfterMs: 100 * HOUR_MS,
				providerTimed: true,
			});
		}

		const mark = await auth.limits.markReached(PROVIDER, "session", {
			credentialId: ids.get("failed@example.com"),
			modelId: MODEL_ID,
			retryAfterMs: 5 * HOUR_MS,
			providerTimed: true,
		});

		expect(mark.switched).toBe(false);
		expect(mark.availableCredentialIds).toBeUndefined();
		expect(mark.retryAtMs).toBeGreaterThan(Date.now() + 99 * HOUR_MS);
	});
});
