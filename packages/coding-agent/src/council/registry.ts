/**
 * Persona registry: `~/.omp/council/personas/<id>/{persona.yml,SOUL.md,history/v<N>.json}`.
 *
 * `persona.yml` holds everything but the soul; `SOUL.md` holds the narrative (human-editable).
 * The version bumps whenever soul, lens, temperament or models change; every version is kept in
 * `history/` so a persona can be rolled back (rollback writes a new version with the old content).
 * Upserts pass the consent gate (I8) before anything is written.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { YAML } from "bun";
import type { CouncilPaths, PersonaRegistry } from "./contracts";
import { assertPersonaId, councilPath } from "./paths";
import type { ModelStage, Persona } from "./types";

const VERSIONED_FIELDS = ["soul", "lens", "temperament", "models"] as const;
const PERSONA_KINDS: Record<string, true> = { colleague: true, friend: true };
const SUBJECT_CLASSES: Record<string, true> = {
	self: true,
	consenting: true,
	public_figure: true,
	deceased: true,
	family: true,
	fictional: true,
};
const PROACTIVITY: Record<string, true> = { silent: true, ask_first: true, normal: true, chatty: true };
const STAGES: Record<ModelStage, true> = {
	extract: true,
	leak: true,
	verdict: true,
	verdict2: true,
	render: true,
	chat: true,
	salience: true,
	perception: true,
	edd: true,
};

export class PersonaNotFoundError extends Error {
	constructor(id: string) {
		super(`persona "${id}" not found`);
		this.name = "PersonaNotFoundError";
	}
}

function unit(value: number, field: string): void {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new Error(`persona.${field} must be a number in [0, 1]`);
	}
}

/** Structural validation; throws a message that names the field. */
export function validatePersona(persona: Persona): void {
	assertPersonaId(persona.id);
	if (!persona.name?.trim()) throw new Error("persona.name is required");
	if (!Object.hasOwn(PERSONA_KINDS, persona.kind)) throw new Error(`persona.kind must be colleague or friend`);
	if (typeof persona.title !== "string") throw new Error("persona.title must be a string");
	if (typeof persona.soul !== "string") throw new Error("persona.soul must be a string");
	for (const [key, value] of Object.entries(persona.temperament ?? {})) unit(value, `temperament.${key}`);
	if (!Array.isArray(persona.lens?.domains) || !Array.isArray(persona.lens?.checklist)) {
		throw new Error("persona.lens needs domains[] and checklist[]");
	}
	if (!persona.subject || !Object.hasOwn(SUBJECT_CLASSES, persona.subject.class)) {
		throw new Error("persona.subject.class is invalid");
	}
	if (persona.subject.context !== "private" && persona.subject.context !== "work") {
		throw new Error("persona.subject.context must be private or work");
	}
	if (!persona.proactivity || !Object.hasOwn(PROACTIVITY, persona.proactivity.level)) {
		throw new Error("persona.proactivity.level is invalid");
	}
	if (!(persona.proactivity.maxUnsolicitedPerHour >= 0)) {
		throw new Error("persona.proactivity.maxUnsolicitedPerHour must be ≥ 0");
	}
	for (const [install, stages] of Object.entries(persona.models ?? {})) {
		if (install !== "main" && install !== "local") throw new Error(`persona.models: unknown install "${install}"`);
		for (const [stage, selector] of Object.entries(stages ?? {})) {
			if (!Object.hasOwn(STAGES, stage)) throw new Error(`persona.models.${install}: unknown stage "${stage}"`);
			if (typeof selector !== "string" || !selector.trim()) {
				throw new Error(`persona.models.${install}.${stage} must be a model selector`);
			}
		}
	}
	if (!Array.isArray(persona.toolCaps)) throw new Error("persona.toolCaps must be an array");
	if (!(persona.budgets?.maxRunsPerDay > 0) || !(persona.budgets?.maxTokensPerDay > 0)) {
		throw new Error("persona.budgets need positive maxRunsPerDay and maxTokensPerDay");
	}
	if (!Number.isInteger(persona.version) || persona.version < 1) throw new Error("persona.version must be ≥ 1");
}

function versionedEqual(a: Persona, b: Persona): boolean {
	return VERSIONED_FIELDS.every(field => JSON.stringify(a[field]) === JSON.stringify(b[field]));
}

async function writeAtomic(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	await fs.writeFile(tmp, content, { mode: 0o600 });
	await fs.rename(tmp, file);
}

export interface FilePersonaRegistryOptions {
	/** Consent gate run before every write (I8). */
	assertAllowed: (persona: Persona) => Promise<void>;
	now?: () => Date;
}

export class FilePersonaRegistry implements PersonaRegistry {
	readonly #paths: CouncilPaths;
	readonly #opts: FilePersonaRegistryOptions;

	constructor(paths: CouncilPaths, opts: FilePersonaRegistryOptions) {
		this.#paths = paths;
		this.#opts = opts;
	}

	#now(): string {
		return (this.#opts.now?.() ?? new Date()).toISOString();
	}

	async list(): Promise<Persona[]> {
		let names: string[];
		try {
			names = await fs.readdir(councilPath.personasDir(this.#paths));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
		const personas: Persona[] = [];
		for (const name of names.sort()) {
			try {
				assertPersonaId(name);
			} catch {
				continue;
			}
			const persona = await this.#read(name);
			if (persona) personas.push(persona);
		}
		return personas.sort(
			(a, b) =>
				Number(b.primary) - Number(a.primary) ||
				Number(b.pinned ?? false) - Number(a.pinned ?? false) ||
				a.name.localeCompare(b.name),
		);
	}

	async #read(id: string): Promise<Persona | undefined> {
		const dir = councilPath.personaDir(this.#paths, id);
		let yml: string;
		try {
			yml = await fs.readFile(path.join(dir, "persona.yml"), "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw err;
		}
		let soul = "";
		try {
			soul = await fs.readFile(path.join(dir, "SOUL.md"), "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const data = YAML.parse(yml) as Omit<Persona, "soul">;
		return { ...data, id, soul: soul.replace(/\n$/, "") };
	}

	async get(id: string): Promise<Persona> {
		assertPersonaId(id);
		const persona = await this.#read(id);
		if (!persona) throw new PersonaNotFoundError(id);
		return persona;
	}

	async #write(persona: Persona): Promise<void> {
		const dir = councilPath.personaDir(this.#paths, persona.id);
		const { soul, ...rest } = persona;
		await writeAtomic(path.join(dir, "SOUL.md"), `${soul}\n`);
		await writeAtomic(path.join(dir, "persona.yml"), `${YAML.stringify(rest, null, 2)}\n`);
		await writeAtomic(
			path.join(dir, "history", `v${persona.version}.json`),
			`${JSON.stringify({ version: persona.version, at: persona.updatedAt, persona }, null, "\t")}\n`,
		);
	}

	async upsert(persona: Persona): Promise<Persona> {
		const existing = await this.#read(persona.id);
		const now = this.#now();
		let next: Persona;
		if (!existing) {
			next = {
				...persona,
				version: Math.max(1, persona.version || 1),
				createdAt: persona.createdAt || now,
				updatedAt: now,
			};
		} else {
			const bump = !versionedEqual(existing, persona);
			next = {
				...persona,
				createdAt: existing.createdAt,
				version: bump ? (await this.#maxVersion(persona.id)) + 1 : existing.version,
				updatedAt: now,
			};
		}
		validatePersona(next);
		await this.#opts.assertAllowed(next);
		if (next.primary) {
			for (const other of await this.list()) {
				if (other.id !== next.id && other.primary) await this.#write({ ...other, primary: false, updatedAt: now });
			}
		}
		await this.#write(next);
		return next;
	}

	async #maxVersion(id: string): Promise<number> {
		const history = await this.history(id);
		return history.reduce((max, entry) => Math.max(max, entry.version), 0);
	}

	async history(id: string): Promise<Array<{ version: number; at: string; persona: Persona }>> {
		const dir = path.join(councilPath.personaDir(this.#paths, id), "history");
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
		const entries: Array<{ version: number; at: string; persona: Persona }> = [];
		for (const name of names) {
			if (!/^v\d+\.json$/.test(name)) continue;
			entries.push(JSON.parse(await fs.readFile(path.join(dir, name), "utf8")));
		}
		return entries.sort((a, b) => a.version - b.version);
	}

	async rollback(id: string, version: number): Promise<Persona> {
		const target = (await this.history(id)).find(entry => entry.version === version);
		if (!target) throw new Error(`persona ${id} has no version ${version}`);
		const current = await this.get(id);
		const restored: Persona = {
			...current,
			soul: target.persona.soul,
			lens: target.persona.lens,
			temperament: target.persona.temperament,
			models: target.persona.models,
		};
		if (versionedEqual(current, restored)) return current;
		return this.upsert(restored);
	}

	async remove(id: string): Promise<void> {
		await fs.rm(councilPath.personaDir(this.#paths, id), { recursive: true, force: true });
	}
}
