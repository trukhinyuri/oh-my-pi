// Per-user coordinator profile: recipients (aliases, reply length ceilings, priority weights) and the
// user's own labelled message corpus for the style score. It lives in the user's agent dir
// (`<agentDir>/coordinator-profile.json`), never in source; the built-in default is generic.
import * as fsSync from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { AntiSlopGateId, VerifyOutwardTextInput } from "./coordinator-engine";

export interface CoordinatorRecipientProfile {
	/** Canonical recipient key (e.g. `ceo`, `alex-kim`). */
	key: string;
	/** Lowercase substrings that identify this recipient in a free-form name, e-mail or handle. */
	aliases?: string[];
	/** Reply length ceiling in characters. */
	maxChars?: number;
	/** Queue weight for items addressed to this recipient (CEO-level 120, VP 95, team 35). */
	tierWeight?: number;
}

/** A leader whose replies get the leadership treatment (named in reaction labels, /concern subcommands). */
export interface CoordinatorLeaderProfile {
	/** Recipient key this leader is addressed by (a `recipients[].key`). */
	key: string;
	/** Short display name (e.g. `CEO`, or a first name). */
	label: string;
	/** Role shown before the label in descriptions (e.g. `CEO`). */
	role?: string;
	/** CEO/founder level: formal English acknowledgement and named in the SLA rationale. */
	executive?: boolean;
	/** `/concern` subcommand name; defaults to the recipient key. */
	command?: string;
}

/** Routes a "Готово к решению" brief line to a recipient when its title contains one of `patterns`. */
export interface CoordinatorBriefTitleRoute {
	recipient: string;
	/** Lowercase substrings matched against the lowercased title; routes are tried in order. */
	patterns: string[];
}

/** How the coordinator's own prompts name the user (Russian cases). */
export interface CoordinatorUserName {
	/** Именительный падеж, e.g. `пользователь`. */
	nominative: string;
	/** Родительный падеж, e.g. `пользователя`. */
	genitive: string;
	/** Творительный падеж, e.g. `пользователем`. */
	instrumental: string;
}

export interface CoordinatorCorpusEntry {
	id: string;
	description: string;
	input: VerifyOutwardTextInput;
	expectedFailedGate?: AntiSlopGateId;
}

export interface CoordinatorProfile {
	recipients: CoordinatorRecipientProfile[];
	/** Messages that drew a bad reaction (label 0) — used only for the in-sample corpus Brier. */
	slopCorpus: CoordinatorCorpusEntry[];
	/** Messages that landed well (label 1). */
	praisedCorpus: CoordinatorCorpusEntry[];
	/** Extra internal-jargon terms that must not leak into outward text (matched case-insensitively). */
	jargonTerms: string[];
	/**
	 * Browser relay account per coordinator domain (`work`, `finance`, …, `default`), by e-mail; the
	 * port comes from the relay's `profiles.tsv`.
	 */
	relayByDomain: Record<string, string>;
	/** Leaders in display order; a profile that sets it replaces the role-level default. */
	leadership: CoordinatorLeaderProfile[];
	/** Brief-title routing to recipients; without a match the item goes to `lead`. */
	briefTitleRoutes: CoordinatorBriefTitleRoute[];
	/** Extra phrases (blame on a named leader) that fail the lead-hierarchy gate, matched as whole words. */
	hierarchyViolationPhrases: string[];
	/** How prompts and status lines name the user. */
	userName: CoordinatorUserName;
	/** Item `decision_owner`/`owner` values that mean the user: equal to or starting with one of these. */
	ownerAliases: string[];
	/** Owner values containing one of these substrings also mean the user. */
	ownerSubstrings: string[];
	/**
	 * The user's employer and product names: ingest sources naming them count as company systems, so data about a
	 * third person from them needs that person's consent (council I8), like the generic SaaS sources.
	 */
	companySources: string[];
}

export const COORDINATOR_PROFILE_FILENAME = "coordinator-profile.json";

/** Generic default: role-level ceilings only, no people, no corpus. */
export const DEFAULT_COORDINATOR_PROFILE: CoordinatorProfile = {
	recipients: [
		{ key: "ceo", aliases: ["ceo"], maxChars: 165, tierWeight: 120 },
		{ key: "founder", aliases: ["founder"], maxChars: 150, tierWeight: 115 },
		{ key: "vp_eng", aliases: ["vp eng", "vp_eng", "vpe"], maxChars: 180, tierWeight: 95 },
		{ key: "closed", maxChars: 200 },
		{ key: "general", maxChars: 240 },
		{ key: "default", maxChars: 240 },
	],
	slopCorpus: [],
	praisedCorpus: [],
	jargonTerms: [],
	relayByDomain: {},
	leadership: [
		{ key: "ceo", label: "CEO", executive: true },
		{ key: "founder", label: "Founder", executive: true },
		{ key: "vp_eng", label: "VP Eng" },
	],
	briefTitleRoutes: [],
	hierarchyViolationPhrases: [],
	userName: { nominative: "пользователь", genitive: "пользователя", instrumental: "пользователем" },
	ownerAliases: ["self"],
	ownerSubstrings: [],
	companySources: [],
};

let configuredProfile: CoordinatorProfile | undefined;
const fileCache = new Map<string, { key: string; profile: CoordinatorProfile }>();

/** Overrides the profile for the process (embedders and tests); `undefined` restores file loading. */
export function configureCoordinatorProfile(profile: Partial<CoordinatorProfile> | undefined): void {
	configuredProfile = profile ? mergeProfile(profile) : undefined;
}

function asStringArray(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
}

function asCorpus(v: unknown): CoordinatorCorpusEntry[] {
	if (!Array.isArray(v)) return [];
	return v.filter(
		(e): e is CoordinatorCorpusEntry =>
			!!e &&
			typeof e === "object" &&
			typeof (e as CoordinatorCorpusEntry).id === "string" &&
			!!(e as CoordinatorCorpusEntry).input &&
			typeof (e as CoordinatorCorpusEntry).input.text === "string",
	);
}

function asLeadership(v: unknown): CoordinatorLeaderProfile[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const out: CoordinatorLeaderProfile[] = [];
	for (const e of v) {
		if (!e || typeof e !== "object") continue;
		const r = e as Partial<CoordinatorLeaderProfile>;
		if (typeof r.key !== "string" || !r.key.trim() || typeof r.label !== "string" || !r.label.trim()) continue;
		out.push({
			key: r.key.trim().toLowerCase(),
			label: r.label.trim(),
			...(typeof r.role === "string" && r.role.trim() ? { role: r.role.trim() } : {}),
			...(r.executive === true ? { executive: true } : {}),
			...(typeof r.command === "string" && r.command.trim() ? { command: r.command.trim().toLowerCase() } : {}),
		});
	}
	return out;
}

function asBriefTitleRoutes(v: unknown): CoordinatorBriefTitleRoute[] {
	if (!Array.isArray(v)) return [];
	const out: CoordinatorBriefTitleRoute[] = [];
	for (const e of v) {
		if (!e || typeof e !== "object") continue;
		const r = e as Partial<CoordinatorBriefTitleRoute>;
		const patterns = asStringArray(r.patterns).map(p => p.toLowerCase());
		if (typeof r.recipient !== "string" || !r.recipient.trim() || patterns.length === 0) continue;
		out.push({ recipient: r.recipient.trim().toLowerCase(), patterns });
	}
	return out;
}

function asUserName(v: unknown): CoordinatorUserName {
	const base = DEFAULT_COORDINATOR_PROFILE.userName;
	if (!v || typeof v !== "object") return base;
	const r = v as Partial<CoordinatorUserName>;
	const pick = (x: unknown, d: string) => (typeof x === "string" && x.trim() ? x.trim() : d);
	return {
		nominative: pick(r.nominative, base.nominative),
		genitive: pick(r.genitive, base.genitive),
		instrumental: pick(r.instrumental, base.instrumental),
	};
}

function mergeProfile(raw: Partial<CoordinatorProfile>): CoordinatorProfile {
	const byKey = new Map<string, CoordinatorRecipientProfile>();
	for (const r of DEFAULT_COORDINATOR_PROFILE.recipients) byKey.set(r.key, r);
	for (const r of Array.isArray(raw.recipients) ? raw.recipients : []) {
		if (!r || typeof r.key !== "string" || !r.key.trim()) continue;
		const key = r.key.trim().toLowerCase();
		const base = byKey.get(key);
		byKey.set(key, {
			key,
			aliases: asStringArray(r.aliases).map(a => a.toLowerCase()),
			maxChars: typeof r.maxChars === "number" && r.maxChars > 0 ? Math.floor(r.maxChars) : base?.maxChars,
			tierWeight: typeof r.tierWeight === "number" ? r.tierWeight : base?.tierWeight,
		});
	}
	return {
		recipients: [...byKey.values()],
		slopCorpus: asCorpus(raw.slopCorpus),
		praisedCorpus: asCorpus(raw.praisedCorpus),
		jargonTerms: asStringArray(raw.jargonTerms).map(t => t.toLowerCase()),
		relayByDomain: Object.fromEntries(
			Object.entries(raw.relayByDomain && typeof raw.relayByDomain === "object" ? raw.relayByDomain : {}).filter(
				(e): e is [string, string] => typeof e[1] === "string" && e[1].trim().length > 0,
			),
		),
		leadership: asLeadership(raw.leadership) ?? DEFAULT_COORDINATOR_PROFILE.leadership,
		briefTitleRoutes: asBriefTitleRoutes(raw.briefTitleRoutes),
		hierarchyViolationPhrases: asStringArray(raw.hierarchyViolationPhrases).map(t => t.toLowerCase()),
		userName: asUserName(raw.userName),
		ownerAliases: Array.isArray(raw.ownerAliases)
			? asStringArray(raw.ownerAliases).map(t => t.toLowerCase())
			: DEFAULT_COORDINATOR_PROFILE.ownerAliases,
		ownerSubstrings: asStringArray(raw.ownerSubstrings).map(t => t.toLowerCase()),
		companySources: asStringArray(raw.companySources)
			.map(t => t.trim().toLowerCase())
			.filter(Boolean),
	};
}

/** Reply ceiling configured for a recipient key, if any. */
export function profileRecipientMaxChars(profile: CoordinatorProfile, key: string): number | undefined {
	return profile.recipients.find(r => r.key === key)?.maxChars;
}

/** Executive (CEO/founder level) leaders of the profile, in display order. */
export function executiveLeaders(profile: CoordinatorProfile = loadCoordinatorProfile()): CoordinatorLeaderProfile[] {
	return profile.leadership.filter(l => l.executive);
}

/** Whether a normalized recipient key is an executive leader. */
export function isExecutiveRecipient(key: string, profile: CoordinatorProfile = loadCoordinatorProfile()): boolean {
	return profile.leadership.some(l => l.executive && l.key === key);
}

/** `/concern` subcommand name of a leader (explicit `command`, else the recipient key). */
export function leaderCommand(leader: CoordinatorLeaderProfile): string {
	return leader.command ?? leader.key;
}

/** Leader addressed by a `/concern` subcommand token, if any. */
export function leaderByCommand(
	token: string,
	profile: CoordinatorProfile = loadCoordinatorProfile(),
): CoordinatorLeaderProfile | undefined {
	const t = token.trim().toLowerCase();
	return t ? profile.leadership.find(l => leaderCommand(l) === t) : undefined;
}

/** Recipient a brief title routes to (first matching route), else `lead`. */
export function routeBriefTitle(title: string, profile: CoordinatorProfile = loadCoordinatorProfile()): string {
	const lower = title.toLowerCase();
	for (const route of profile.briefTitleRoutes) {
		if (route.patterns.some(p => lower.includes(p))) return route.recipient;
	}
	return "lead";
}

/** The active profile: configured override, else `<agentDir>/coordinator-profile.json`, else the generic default. */
export function loadCoordinatorProfile(agentDir?: string): CoordinatorProfile {
	if (configuredProfile) return configuredProfile;
	const base = agentDir?.trim() ? path.resolve(agentDir.trim()) : getAgentDir();
	const filePath = path.join(base, COORDINATOR_PROFILE_FILENAME);
	let key = "missing";
	try {
		const st = fsSync.statSync(filePath);
		key = `${st.mtimeMs}:${st.size}`;
	} catch {
		return DEFAULT_COORDINATOR_PROFILE;
	}
	const cached = fileCache.get(filePath);
	if (cached && cached.key === key) return cached.profile;
	let profile = DEFAULT_COORDINATOR_PROFILE;
	try {
		const parsed = JSON.parse(fsSync.readFileSync(filePath, "utf8")) as Partial<CoordinatorProfile>;
		if (parsed && typeof parsed === "object") profile = mergeProfile(parsed);
	} catch {
		// Malformed profile: keep the generic default rather than failing the coordinator.
	}
	fileCache.set(filePath, { key, profile });
	return profile;
}

export interface RelayProfileRow {
	email: string;
	profileDir: string;
	port: number;
}

/** Parses the browser relay's `profiles.tsv` (`email<TAB>chrome_profile_dir<TAB>relay_port`, `#` comments). */
export function parseRelayProfilesTsv(tsvText: string): RelayProfileRow[] {
	const profiles: RelayProfileRow[] = [];
	for (const rawLine of tsvText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const email = parts[0]!.trim();
		const profileDir = parts[1]!.trim();
		const port = Number.parseInt(parts[2]!.trim(), 10);
		if (!email || !profileDir || !Number.isFinite(port)) continue;
		profiles.push({ email, profileDir, port });
	}
	return profiles;
}

const relayTsvCache = new Map<string, { key: string; rows: RelayProfileRow[] }>();

/** `profiles.tsv` rows from the relay dir next to the agent dir (`~/.omp/browser-relay`); empty when absent. */
export function loadRelayProfiles(agentDir?: string): RelayProfileRow[] {
	const base = agentDir?.trim() ? path.resolve(agentDir.trim()) : getAgentDir();
	const filePath = path.join(path.dirname(base), "browser-relay", "profiles.tsv");
	let key: string;
	try {
		const st = fsSync.statSync(filePath);
		key = `${st.mtimeMs}:${st.size}`;
	} catch {
		return [];
	}
	const cached = relayTsvCache.get(filePath);
	if (cached && cached.key === key) return cached.rows;
	let rows: RelayProfileRow[] = [];
	try {
		rows = parseRelayProfilesTsv(fsSync.readFileSync(filePath, "utf8"));
	} catch {
		rows = [];
	}
	relayTsvCache.set(filePath, { key, rows });
	return rows;
}

/**
 * Relay account for a coordinator domain: the profile's `relayByDomain[domain]` (else `default`) looked
 * up in `profiles.tsv`; without a mapping, the first relay profile; without relay profiles, none (port 0).
 */
export function resolveCoordinatorRelay(domain: string, agentDir?: string): { relayPort: number; relayEmail: string } {
	const rows = loadRelayProfiles(agentDir);
	const mapping = loadCoordinatorProfile(agentDir).relayByDomain;
	const email = (mapping[domain] ?? mapping.default ?? "").trim().toLowerCase();
	const row = email ? rows.find(r => r.email.toLowerCase() === email) : rows[0];
	if (row) return { relayPort: row.port, relayEmail: row.email };
	return { relayPort: 0, relayEmail: email };
}
