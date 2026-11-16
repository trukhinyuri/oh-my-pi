import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { handleBmProxyRequest } from "@oh-my-pi/pi-coding-agent/council/bm-proxy";
import { CouncilConsentError, FileConsentStore } from "@oh-my-pi/pi-coding-agent/council/consent";
import { CouncilKeyStore, type KekProvider } from "@oh-my-pi/pi-coding-agent/council/crypto";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import { FilePersonaRegistry } from "@oh-my-pi/pi-coding-agent/council/registry";
import { scanSecrets } from "@oh-my-pi/pi-coding-agent/council/secrets";
import { PERSONA_TEMPLATES, personaFromTemplate } from "@oh-my-pi/pi-coding-agent/council/templates";
import { TempDir } from "@oh-my-pi/pi-utils";
import { testPersona } from "./core-fakes";

const kek: KekProvider = { getKek: async () => Buffer.alloc(32, 3) };
const SHA = "a".repeat(64);

function setup() {
	const dir = TempDir.createSync("@council-consent-");
	const paths = resolveCouncilPaths({
		root: dir.join("council"),
		memoryRoot: dir.join("mem"),
		runtimeDir: dir.path(),
	});
	const keys = new CouncilKeyStore(paths, kek);
	const consent = new FileConsentStore(paths, keys);
	const registry = new FilePersonaRegistry(paths, { assertAllowed: persona => consent.assertAllowed(persona) });
	return { dir, paths, keys, consent, registry };
}

describe("I8 consent and erasure", () => {
	it("refuses identifiable people without consent", async () => {
		const { dir, consent } = setup();
		try {
			const refused = [
				testPersona({ subject: { class: "consenting", realName: "Анна", context: "private" } }),
				testPersona({ subject: { class: "family", realName: "Мама", context: "private" } }),
				testPersona({ subject: { class: "public_figure", realName: "Known CEO", context: "work" } }),
				testPersona({ subject: { class: "deceased", realName: "Grandpa", context: "work" } }),
				testPersona({ subject: { class: "fictional", realName: "Real Colleague", context: "work" } }),
				testPersona({
					subject: {
						class: "consenting",
						realName: "Анна",
						consentId: "cns_0000000000000000",
						context: "private",
					},
				}),
			];
			for (const persona of refused)
				await expect(consent.assertAllowed(persona)).rejects.toBeInstanceOf(CouncilConsentError);
			for (const persona of [
				testPersona(),
				testPersona({ subject: { class: "self", context: "work" } }),
				testPersona({ subject: { class: "public_figure", realName: "Writer", context: "private" } }),
			]) {
				await consent.assertAllowed(persona);
			}
		} finally {
			dir.removeSync();
		}
	});

	it("refuses company-data ingest about a third person without consent", async () => {
		const { dir, consent } = setup();
		try {
			const persona = testPersona({ subject: { class: "public_figure", realName: "Someone", context: "private" } });
			await expect(consent.assertIngestAllowed(persona, "slack://C123", "text")).rejects.toBeInstanceOf(
				CouncilConsentError,
			);
			await consent.assertIngestAllowed(persona, "https://example.org/talk", "text");
		} finally {
			dir.removeSync();
		}
	});

	it("rejects malformed consent records (HR use, bad sha)", async () => {
		const { dir, consent } = setup();
		try {
			const good = {
				personaId: "anna",
				subjectName: "Анна",
				scope: "chat persona",
				modalities: ["text" as const],
				art9Explicit: false,
				hrUse: false as const,
				signedTextSha256: SHA,
			};
			await expect(consent.record({ ...good, hrUse: true as unknown as false })).rejects.toThrow(/hrUse/);
			await expect(consent.record({ ...good, signedTextSha256: "nope" })).rejects.toThrow(/sha256/);
			const record = await consent.record(good);
			expect(record.id).toMatch(/^cns_[0-9a-f]{16}$/);
		} finally {
			dir.removeSync();
		}
	});

	it("revoke crypto-shreds the persona key, removes private data and writes a receipt", async () => {
		const { dir, consent, keys, registry } = setup();
		try {
			const record = await consent.record({
				personaId: "anna",
				subjectName: "Анна",
				scope: "chat persona",
				modalities: ["text"],
				art9Explicit: false,
				hrUse: false,
				signedTextSha256: SHA,
			});
			const persona = testPersona({
				id: "anna",
				subject: { class: "consenting", realName: "Анна", consentId: record.id, context: "private" },
			});
			await registry.upsert(persona);
			const sealed = await keys.encrypt("anna", new TextEncoder().encode("corpus line"));
			await fs.mkdir(keys.privateDir("anna"), { recursive: true });
			await fs.writeFile(path.join(keys.privateDir("anna"), "corpus.enc"), sealed);

			const { receiptPath } = await consent.revoke(record.id);
			const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
			expect(receipt.type).toBe("omp-council.deletion-receipt");
			expect(receipt.cryptoShred.deletedWrappedKeySha256).toMatch(/^[0-9a-f]{64}$/);
			expect(receipt.removedPrivateFiles).toEqual(["corpus.enc"]);
			await expect(keys.decrypt("anna", sealed)).rejects.toThrow(/revoked/);
			await expect(consent.assertAllowed(persona)).rejects.toThrow(/revoked/);
			await expect(registry.upsert({ ...persona, title: "x" })).rejects.toBeInstanceOf(CouncilConsentError);
		} finally {
			dir.removeSync();
		}
	});
});

describe("persona registry", () => {
	it("versions soul/lens changes, keeps history and rolls back as a new version", async () => {
		const { dir, registry } = setup();
		try {
			const created = await registry.upsert(personaFromTemplate("sre", { id: "marina" }));
			expect(created.version).toBe(1);
			const renamed = await registry.upsert({ ...created, name: "Марина К." });
			expect(renamed.version).toBe(1);
			const resouled = await registry.upsert({ ...renamed, soul: "Новая душа." });
			expect(resouled.version).toBe(2);
			const back = await registry.rollback("marina", 1);
			expect(back.version).toBe(3);
			expect(back.soul).toBe(created.soul);
			expect(back.name).toBe("Марина К.");
			expect((await registry.history("marina")).map(entry => entry.version)).toEqual([1, 2, 3]);
		} finally {
			dir.removeSync();
		}
	});

	it("ships fictional colleague and friend templates that pass validation and consent", async () => {
		const { dir, registry } = setup();
		try {
			expect(PERSONA_TEMPLATES.filter(t => t.persona.kind === "colleague").length).toBeGreaterThanOrEqual(5);
			expect(PERSONA_TEMPLATES.filter(t => t.persona.kind === "friend").length).toBeGreaterThanOrEqual(2);
			for (const template of PERSONA_TEMPLATES) {
				expect(template.persona.subject.class).toBe("fictional");
				await registry.upsert(personaFromTemplate(template.id, { id: `t-${template.id}` }));
			}
			expect(await registry.list()).toHaveLength(PERSONA_TEMPLATES.length);
		} finally {
			dir.removeSync();
		}
	});
});

describe("I14 secret scanner", () => {
	it("drops seeded secrets and keeps plain text", () => {
		// Built at runtime so repository secret scanners never see a literal credential in this file.
		const join = (...parts: string[]) => parts.join("");
		const seeded = [
			join("AK", "IA", "IOSFODNN7", "EXAMPLE"),
			join("gh", "p_", "A1b2C3d4".repeat(5)),
			join("pass", "word = ", "hunter2", "hunter2"),
			join("https://admin:", "s3cr3t", "Pass", "@db.internal/x"),
			join("xo", "xb-", "1234567890", "-abcdefghij"),
			join(
				"-----BEGIN ",
				"RSA PRIVATE",
				" KEY-----\n",
				"MIIB".repeat(10),
				"\n-----END ",
				"RSA PRIVATE",
				" KEY-----",
			),
			join("token: ", "Zx9QpL2mN7", "vR4tY8wK3jH6"),
		];
		for (const secret of seeded) {
			const result = scanSecrets(`see ${secret} here`);
			expect(result.hit).toBe(true);
			expect(result.text).toContain("[REDACTED:");
		}
		const clean = scanSecrets("Ceph cluster at 82% capacity, commit 3f9a1c2e7b4d5f6a8b9c0d1e2f3a4b5c6d7e8f90");
		expect(clean.hit).toBe(false);
	});
});

describe("A6 bm-proxy is read-only", () => {
	it("lists and forwards read tools only and strips project scoping", async () => {
		const forwarded: Array<[string, Record<string, unknown>]> = [];
		const upstream = {
			listTools: async () => [
				{ name: "bm_search" },
				{ name: "bm_read" },
				{ name: "bm_write", annotations: { readOnlyHint: false } },
				{ name: "bm_delete" },
				{ name: "bm_edit" },
			],
			call: async (name: string, args: Record<string, unknown>) => {
				forwarded.push([name, args]);
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const list = await handleBmProxyRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, upstream);
		expect(list).toMatchObject({ result: { tools: [{ name: "bm_search" }, { name: "bm_read" }] } });
		expect((list as { result: { tools: unknown[] } }).result.tools).toHaveLength(2);
		const write = await handleBmProxyRequest(
			{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bm_write", arguments: { content: "x" } } },
			upstream,
		);
		expect(write).toMatchObject({ result: { isError: true } });
		await handleBmProxyRequest(
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "bm_search", arguments: { query: "q", project: "other" } },
			},
			upstream,
		);
		expect(forwarded).toEqual([["bm_search", { query: "q" }]]);
	});
});
