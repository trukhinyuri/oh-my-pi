/**
 * Read-only access to the rest of the vault through `kb recall` (spec §4). Results keep their trust
 * label. Only `trust=verified` hits outside decision records can become evidence for V:
 * - `trust=yuri` is Yuri's own word (testimony about himself, never V);
 * - decision records (`omp/decisions/**`, `95 Агенты/Знания/Решения/**`, `LEDGER*`) are testimony
 *   about Yuri's positions (A1);
 * - `agent`/`stated`/`inferred` notes are leads, not evidence, until a tool re-verifies them (I7).
 */
export type KbTrust = "yuri" | "verified" | "agent" | "stated" | "inferred" | "untrusted";

export interface KbHit {
	path: string;
	title: string;
	trust: KbTrust;
	status: string;
	lines: string[];
}

const TRUSTS: Record<KbTrust, true> = {
	yuri: true,
	verified: true,
	agent: true,
	stated: true,
	inferred: true,
	untrusted: true,
};

const DECISION_RECORD_RES: readonly RegExp[] = [
	/(^|\/)omp\/decisions\//,
	/(^|\/)95 Агенты\/Знания\/Решения\//,
	/(^|\/)LEDGER[^/]*$/,
	/(^|\/)Decisions\//,
	/(^|\/)wave1\/decisions\.jsonl$/,
];

export function isDecisionRecord(filePath: string): boolean {
	return DECISION_RECORD_RES.some(re => re.test(filePath));
}

export function kbHitAdmissibleForVerdict(hit: KbHit): boolean {
	if (hit.trust !== "verified") return false;
	if (isDecisionRecord(hit.path)) return false;
	return hit.status !== "superseded" && hit.status !== "archived";
}

export function parseKbRecallJson(stdout: string): KbHit[] {
	const parsed: unknown = JSON.parse(stdout);
	if (!parsed || typeof parsed !== "object" || !("results" in parsed) || !Array.isArray(parsed.results)) return [];
	const hits: KbHit[] = [];
	for (const raw of parsed.results as unknown[]) {
		if (!raw || typeof raw !== "object" || !("path" in raw) || typeof raw.path !== "string") continue;
		const trustRaw = "trust" in raw && typeof raw.trust === "string" ? raw.trust : "untrusted";
		hits.push({
			path: raw.path,
			title: "title" in raw && typeof raw.title === "string" ? raw.title : raw.path,
			trust: Object.hasOwn(TRUSTS, trustRaw) ? (trustRaw as KbTrust) : "untrusted",
			status: "status" in raw && typeof raw.status === "string" ? raw.status : "unknown",
			lines:
				"lines" in raw && Array.isArray(raw.lines)
					? (raw.lines as unknown[]).filter((line): line is string => typeof line === "string")
					: [],
		});
	}
	return hits;
}

export interface KbRecallOptions {
	command: string;
	limit: number;
	env?: Record<string, string>;
	signal?: AbortSignal;
}

export async function kbRecall(query: string, opts: KbRecallOptions): Promise<KbHit[]> {
	const proc = Bun.spawn([opts.command, "recall", "--json", "--limit", String(opts.limit), query], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...opts.env },
		signal: opts.signal,
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`kb recall exited ${code}: ${stderr.trim()}`);
	return parseKbRecallJson(stdout);
}
