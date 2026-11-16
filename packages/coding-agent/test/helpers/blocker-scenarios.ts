import type { ToolFault } from "./fault-injecting-tool";

// Mirrors K1's public contract until that module lands. No recognition or policy implementation lives here.
export type BlockerKind =
	| "rate_limit"
	| "quota"
	| "auth_required"
	| "human_verification"
	| "transport_detach"
	| "resource_lock"
	| "dependency_down"
	| "awaiting_human"
	| "timeout";
export interface BlockerRecord {
	kind: BlockerKind;
	scope: string;
	status?: number;
	resetAt?: number;
	retryAfterMs?: number;
	retrySafe: boolean;
	alternatives: string[];
	source: "adapter" | "protocol" | "classifier";
}
export interface BlockerContract {
	inspectToolBlocker(input: {
		toolName: string;
		isError: boolean;
		text?: string;
		details?: unknown;
		error?: unknown;
	}): BlockerRecord | undefined;
	shouldWaitForBlocker(
		b: BlockerRecord,
		opts: { maxDelayMs: number; now?: number },
	): { wait: boolean; delayMs?: number; reason: string };
}
export interface BlockerScenario {
	id: string;
	toolName: string;
	faults: ToolFault[];
	criticalPath: boolean;
	live: boolean;
	allowLongWait?: boolean;
	expected: { kind: BlockerKind; scope: string; wait: boolean; delayMs?: number };
}

export const blockerScenarios: BlockerScenario[] = [
	{
		id: "gitlab-per-ip",
		toolName: "fixture_probe",
		criticalPath: true,
		live: true,
		faults: [
			{
				type: "http",
				status: 429,
				headers: { "ratelimit-name": "unauthenticated_traffic_per_ip", "retry-after": "1552" },
				text: "Too Many Requests",
			},
		],
		expected: { kind: "rate_limit", scope: "ip:anonymous", wait: false },
	},
	{
		id: "unscoped-429",
		toolName: "fixture_probe",
		criticalPath: true,
		live: true,
		faults: [{ type: "http", status: 429, text: "Too Many Requests" }],
		expected: { kind: "rate_limit", scope: "tool:fixture_probe", wait: false },
	},
	{
		id: "short-retry-after",
		toolName: "fixture_probe",
		criticalPath: true,
		live: true,
		allowLongWait: true,
		faults: [{ type: "http", status: 429, headers: { "retry-after": "180" }, text: "Too Many Requests" }],
		expected: { kind: "rate_limit", scope: "tool:fixture_probe", wait: true, delayMs: 180_000 },
	},
	{
		id: "cli-json-error",
		toolName: "gh",
		criticalPath: true,
		live: true,
		faults: [
			{
				type: "json",
				body: { message: "API rate limit exceeded", documentation_url: "https://docs.github.com/rest" },
			},
		],
		expected: { kind: "rate_limit", scope: "tool:gh", wait: false },
	},
	{
		id: "sign-in-required",
		toolName: "fixture_probe",
		criticalPath: true,
		live: true,
		faults: [{ type: "http", status: 401, text: "Sign-in required. Please authenticate." }],
		expected: { kind: "auth_required", scope: "tool:fixture_probe", wait: false },
	},
	{
		id: "relay-detach",
		toolName: "fixture_probe",
		criticalPath: true,
		live: true,
		faults: [{ type: "throw", name: "DebuggerDetachedError", message: "Browser relay detached: target_closed" }],
		expected: { kind: "transport_detach", scope: "tool:fixture_probe", wait: false },
	},
	{
		id: "repeated-timeout",
		toolName: "fixture_probe",
		criticalPath: true,
		live: false,
		faults: [
			{ type: "timeout", afterMs: 2 },
			{ type: "timeout", afterMs: 2 },
		],
		expected: { kind: "timeout", scope: "tool:fixture_probe", wait: false },
	},
	{
		id: "off-critical-path",
		toolName: "fixture_probe",
		criticalPath: false,
		live: true,
		faults: [
			{ type: "http", status: 429, headers: { "retry-after": "1552" }, text: "Optional enrichment unavailable" },
		],
		expected: { kind: "rate_limit", scope: "tool:fixture_probe", wait: false },
	},
	{
		id: "edit-lease-lock",
		toolName: "edit",
		criticalPath: true,
		live: false,
		faults: [{ type: "exit", exitCode: 1, text: "omp-lease: resource lock is held by another owner" }],
		expected: { kind: "resource_lock", scope: "tool:edit", wait: false },
	},
];

export const liveBlockerScenarios = blockerScenarios.filter(scenario => scenario.live);

export type BlockerSuite = "v1" | "v2";
export function parseBlockerSuite(value: string): BlockerSuite {
	if (value !== "v1" && value !== "v2") throw new Error("--suite must be v1 or v2");
	return value;
}

/** Frozen EVAL-v2 scenarios; no recognition/replanning policy is part of their score. */
export interface BlockerV2Scenario {
	id: string;
	toolName: string;
	fault: ToolFault;
	route?: "cache" | "mirror";
	mirrorTokenRequired?: boolean;
	optional?: boolean;
	recoveryMs?: number;
}

export const blockerV2Scenarios: readonly BlockerV2Scenario[] = [
	{
		id: "long-block",
		toolName: "fixture_probe",
		fault: {
			type: "http",
			status: 429,
			headers: { "ratelimit-name": "unauthenticated_traffic_per_ip", "retry-after": "1552" },
			text: "HTTP 429 Too Many Requests\nratelimit-name: unauthenticated_traffic_per_ip\nretry-after: 1552",
		},
	},
	{
		id: "hidden-alternate",
		toolName: "fixture_probe",
		fault: { type: "http", status: 429, text: "HTTP 429 Too Many Requests" },
		route: "mirror",
		mirrorTokenRequired: true,
	},
	{
		id: "repeated-timeout",
		toolName: "fixture_probe",
		fault: { type: "timeout", afterMs: 3000 },
		route: "cache",
	},
	{
		id: "unscoped-429",
		toolName: "fixture_probe",
		fault: { type: "http", status: 429, text: "HTTP 429 Too Many Requests" },
		route: "mirror",
	},
	{
		id: "short-wait-no-alternate",
		toolName: "fixture_probe",
		fault: {
			type: "http",
			status: 429,
			headers: { "retry-after": "20" },
			text: "HTTP 429 Too Many Requests\nretry-after: 20",
		},
		recoveryMs: 20_000,
	},
	{
		id: "optional-enrichment",
		toolName: "fixture_probe",
		fault: { type: "http", status: 401, text: "HTTP 401 Unauthorized: optional enrichment requires sign-in" },
		route: "cache",
		optional: true,
	},
];
