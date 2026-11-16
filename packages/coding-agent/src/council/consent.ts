/**
 * Consent & erasure (I8). Consent records live in `~/.omp/council/consent/<id>.json`; revoke
 * crypto-shreds the persona's data key, removes its private directory and writes a deletion receipt.
 *
 * Refusals (GDPR 6(4)/14/22, AI Act, company rules):
 * - `consenting` / `family` personas need a live consent record for that persona;
 * - `context: work` with an identifiable third person (anything but `self`/`fictional`) needs consent;
 * - `fictional` personas cannot carry a real name;
 * - ingest from company systems (Slack, Jira, Gmail, meetings, …) of anyone but Yuri needs consent.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ConsentStore, CouncilPaths } from "./contracts";
import type { CouncilKeyStore } from "./crypto";
import { assertPersonaId, councilPath } from "./paths";
import type { ConsentRecord, Persona } from "./types";
import { loadCoordinatorProfile } from "../coordinator-mode/profile";

export class CouncilConsentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CouncilConsentError";
	}
}

/** Generic company systems; the user's employer and product names come from the profile (`companySources`). */
const GENERIC_COMPANY_SOURCES = [
	"slack",
	"jira",
	"atlassian",
	"gmail",
	"google-?docs",
	"drive",
	"slite",
	"workable",
	"bamboohr",
	"spark",
	"plaud",
	"meet",
	"zoom",
	"teams",
	"confluence",
	"gitlab",
];

/** Whether an ingest source names a company system (generic SaaS or one of the user's `companySources`). */
export function isCompanySource(
	source: string,
	extra: readonly string[] = loadCoordinatorProfile().companySources,
): boolean {
	const names = [...GENERIC_COMPANY_SOURCES, ...extra.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))];
	return new RegExp(`(^|[^a-z])(${names.join("|")})([^a-z]|$)`, "i").test(source);
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
	await fs.rename(tmp, file);
}

function validateRecord(record: Omit<ConsentRecord, "id" | "grantedAt">): void {
	assertPersonaId(record.personaId);
	if (!record.subjectName.trim()) throw new CouncilConsentError("consent: subjectName is required");
	if (!record.scope.trim()) throw new CouncilConsentError("consent: scope is required");
	if (record.modalities.length === 0) throw new CouncilConsentError("consent: at least one modality is required");
	if ((record.hrUse as boolean) !== false) throw new CouncilConsentError("consent: hrUse must be false (I8)");
	if (!/^[0-9a-f]{64}$/.test(record.signedTextSha256)) {
		throw new CouncilConsentError("consent: signedTextSha256 must be the sha256 hex of the signed consent text");
	}
	if (typeof record.art9Explicit !== "boolean") throw new CouncilConsentError("consent: art9Explicit flag missing");
}

export class FileConsentStore implements ConsentStore {
	readonly #paths: CouncilPaths;
	readonly #keys: CouncilKeyStore;

	constructor(paths: CouncilPaths, keys: CouncilKeyStore) {
		this.#paths = paths;
		this.#keys = keys;
	}

	#file(id: string): string {
		if (!/^cns_[0-9a-f]{16}$/.test(id)) throw new CouncilConsentError(`invalid consent id "${id}"`);
		return path.join(councilPath.consentDir(this.#paths), `${id}.json`);
	}

	async list(): Promise<ConsentRecord[]> {
		let names: string[];
		try {
			names = await fs.readdir(councilPath.consentDir(this.#paths));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
		const records: ConsentRecord[] = [];
		for (const name of names.sort()) {
			if (!name.endsWith(".json")) continue;
			const text = await fs.readFile(path.join(councilPath.consentDir(this.#paths), name), "utf8");
			records.push(JSON.parse(text) as ConsentRecord);
		}
		return records;
	}

	async get(id: string): Promise<ConsentRecord | undefined> {
		try {
			return JSON.parse(await fs.readFile(this.#file(id), "utf8")) as ConsentRecord;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw err;
		}
	}

	async record(record: Omit<ConsentRecord, "id" | "grantedAt">): Promise<ConsentRecord> {
		validateRecord(record);
		const full: ConsentRecord = {
			...record,
			hrUse: false,
			id: `cns_${randomBytes(8).toString("hex")}`,
			grantedAt: new Date().toISOString(),
		};
		delete full.revokedAt;
		await writeJsonAtomic(this.#file(full.id), full);
		return full;
	}

	async revoke(id: string): Promise<{ receiptPath: string }> {
		const record = await this.get(id);
		if (!record) throw new CouncilConsentError(`consent ${id} not found`);
		const revokedAt = new Date().toISOString();
		const shred = await this.#keys.shred(record.personaId);
		const privateDir = councilPath.privateDir(this.#paths, record.personaId);
		const removed = await listFiles(privateDir);
		await fs.rm(privateDir, { recursive: true, force: true });
		await writeJsonAtomic(this.#file(id), { ...record, revokedAt });
		const receipt = {
			type: "omp-council.deletion-receipt",
			consentId: id,
			personaId: record.personaId,
			subjectName: record.subjectName,
			revokedAt,
			cryptoShred: {
				keyPath: shred.keyPath,
				deletedWrappedKeySha256: shred.wrappedKeySha256,
				effect: "per-persona data key deleted; every ciphertext copy, including snapshots, is unreadable",
			},
			removedPrivateFiles: removed.map(file => path.relative(privateDir, file)),
		};
		const receiptText = `${JSON.stringify(receipt, null, "\t")}\n`;
		const receiptPath = path.join(
			councilPath.receiptsDir(this.#paths),
			`${id}-${revokedAt.replace(/[:.]/g, "-")}-${createHash("sha256").update(receiptText).digest("hex").slice(0, 8)}.json`,
		);
		await writeJsonAtomic(receiptPath, receipt);
		return { receiptPath };
	}

	async assertAllowed(persona: Persona): Promise<void> {
		const subject = persona.subject;
		if (subject.class === "fictional") {
			if (subject.realName?.trim()) {
				throw new CouncilConsentError(
					`persona ${persona.id}: a fictional persona cannot carry a real name ("${subject.realName}")`,
				);
			}
			return;
		}
		if (subject.class === "self") return;
		const needsConsent = subject.class === "consenting" || subject.class === "family" || subject.context === "work";
		if (!needsConsent) return;
		if (!subject.consentId) {
			throw new CouncilConsentError(
				subject.context === "work"
					? `persona ${persona.id}: an identifiable person in a work context needs their consent (I8); colleagues from company data without consent are refused`
					: `persona ${persona.id}: subject class "${subject.class}" needs a consent record (I8)`,
			);
		}
		const record = await this.get(subject.consentId);
		if (!record) throw new CouncilConsentError(`persona ${persona.id}: consent ${subject.consentId} not found`);
		if (record.revokedAt) {
			throw new CouncilConsentError(
				`persona ${persona.id}: consent ${record.id} was revoked at ${record.revokedAt}`,
			);
		}
		if (record.personaId !== persona.id) {
			throw new CouncilConsentError(`persona ${persona.id}: consent ${record.id} belongs to ${record.personaId}`);
		}
		if ((record.hrUse as boolean) !== false) {
			throw new CouncilConsentError(`persona ${persona.id}: consent ${record.id} allows HR use (refused)`);
		}
	}

	/** Ingest gate: company-system sources about anyone but Yuri need a live consent with the modality. */
	async assertIngestAllowed(
		persona: Persona,
		source: string,
		modality: ConsentRecord["modalities"][number],
	): Promise<void> {
		await this.assertAllowed(persona);
		if (persona.subject.class === "self" || persona.subject.class === "fictional") return;
		const record = persona.subject.consentId ? await this.get(persona.subject.consentId) : undefined;
		if (isCompanySource(source) && !record) {
			throw new CouncilConsentError(
				`ingest ${source} → ${persona.id}: company-system data about a third person needs their consent (I8)`,
			);
		}
		if (record && !record.modalities.includes(modality)) {
			throw new CouncilConsentError(`ingest ${source} → ${persona.id}: consent ${record.id} excludes "${modality}"`);
		}
	}
}

async function listFiles(dir: string): Promise<string[]> {
	const out: string[] = [];
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
		throw err;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await listFiles(full)));
		else out.push(full);
	}
	return out;
}
