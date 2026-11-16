/**
 * Per-persona certification state (spec §2: "on persona creation or adapter change a fixed suite …").
 * File: `<councilRoot>/certification/<personaId>.json`. `required` blocks a trained adapter until a
 * certification run for that persona version passes.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Install } from "../types";

export interface CertificationRecord {
	personaId: string;
	personaVersion: number;
	status: "required" | "certified" | "failed";
	reason: string;
	at: string;
	runId?: string;
	install?: Install;
	adapter?: { path: string; sha256: string };
	failedGates?: string[];
}

export function certificationPath(councilRoot: string, personaId: string): string {
	return path.join(councilRoot, "certification", `${personaId}.json`);
}

export async function readCertification(councilRoot: string, personaId: string): Promise<CertificationRecord | null> {
	try {
		return JSON.parse(await Bun.file(certificationPath(councilRoot, personaId)).text()) as CertificationRecord;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** Atomic write (temp + rename) so a reader never sees a partial record. */
export async function writeCertification(councilRoot: string, record: CertificationRecord): Promise<string> {
	const file = certificationPath(councilRoot, record.personaId);
	await fs.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	await Bun.write(tmp, `${JSON.stringify(record, null, "\t")}\n`);
	await fs.rename(tmp, file);
	return file;
}
