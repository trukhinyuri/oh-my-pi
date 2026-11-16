import { describe, expect, it, spyOn } from "bun:test";
import {
	inspectToolBlocker,
	shouldWaitForBlocker,
	type BlockerKind,
	type BlockerRecord,
} from "../../src/tools/blocker";
import { ToolAbortError } from "../../src/tools/tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import coverage from "../fixtures/blocker-coverage.json";

const now = 1_800_000_000_000;
const waitOptions = { maxDelayMs: 300_000, now };

function inspect(text: string, toolName = "bash", details?: unknown) {
	return inspectToolBlocker({ toolName, isError: true, text, details });
}

function rateLimit(overrides: Partial<BlockerRecord> = {}): BlockerRecord {
	return {
		kind: "rate_limit",
		scope: "tool:curl",
		retrySafe: true,
		alternatives: ["defer"],
		source: "protocol",
		...overrides,
	};
}

describe("tool blocker recognition", () => {
	it("defers GitLab's anonymous per-IP 429 instead of holding the session for its reset", () => {
		const blocker = inspect(
			"HTTP/2 429\nRateLimit-Name: unauthenticated_traffic_per_ip\nRetry-After: 1552\n\nToo Many Requests",
		);
		expect(blocker).toMatchObject({
			kind: "rate_limit",
			scope: "ip:anonymous",
			status: 429,
			retryAfterMs: 1_552_000,
			source: "protocol",
		});
		expect(shouldWaitForBlocker(blocker!, { maxDelayMs: 300_000 })).toMatchObject({ wait: false });
		expect(blocker!.alternatives).toContain("authenticated route");
	});

	it("does not invent account or IP scope for an unscoped 429", () => {
		const blocker = inspect("HTTP 429");
		expect(blocker).toMatchObject({ kind: "rate_limit", scope: "tool:bash" });
		expect(shouldWaitForBlocker(blocker!, waitOptions).wait).toBe(false);
	});

	it("reads retry headers from a thrown response, with case-insensitive names", () => {
		const blocker = inspectToolBlocker({
			toolName: "fetch",
			isError: true,
			error: {
				response: { status: 429, headers: new Headers({ "Retry-After": "120", "X-RateLimit-Resource": "search" }) },
			},
		});
		expect(blocker).toMatchObject({ kind: "rate_limit", scope: "api:search", retryAfterMs: 120_000 });
		const decision = shouldWaitForBlocker(blocker!, { maxDelayMs: 300_000 });
		expect(decision.wait).toBe(true);
		expect(decision.delayMs).toBeGreaterThanOrEqual(120_000);
		expect(decision.delayMs).toBeLessThanOrEqual(121_000);
	});

	it("recognizes gh JSON errors even when curl reports a successful process exit", () => {
		const blocker = inspectToolBlocker({
			toolName: "bash",
			isError: false,
			details: { exitCode: 0 },
			text: '{"message":"API rate limit exceeded","documentation_url":"https://docs.github.com/rest/overview/rate-limits-for-the-rest-api","retry-after":30}',
		});
		expect(blocker).toMatchObject({ kind: "rate_limit", retryAfterMs: 30_000 });
	});

	it("recognizes structured API errors carried by stdout and exit status", () => {
		expect(
			inspectToolBlocker({
				toolName: "gh",
				isError: false,
				details: { exitCode: 1, stdout: '{"message":"API rate limit exceeded"}' },
			}),
		).toMatchObject({ kind: "rate_limit" });
	});

	it("distinguishes a hard quota from a transient 429", () => {
		expect(inspect('{"error":{"code":"insufficient_quota"}}', "fetch", { status: 429 })).toMatchObject({
			kind: "quota",
			retrySafe: false,
		});
	});

	it.each([
		["HTTP 401", "fetch"],
		["Sign in", "browser"],
		["git@host: Permission denied (publickey).", "ssh"],
	])("requires authentication for %s", (text, tool) => {
		const blocker = inspect(text, tool);
		expect(blocker).toMatchObject({ kind: "auth_required" });
		expect(shouldWaitForBlocker(blocker!, waitOptions).wait).toBe(false);
	});

	it("surfaces Cloudflare's protocol challenge as human verification, not generic 403", () => {
		expect(inspect("Forbidden", "fetch", { status: 403, headers: { "cf-mitigated": "challenge" } })).toMatchObject({
			kind: "human_verification",
			scope: "human:verification",
			retrySafe: false,
		});
	});

	it("treats a typed human-verification flag as a challenge, even on a successful page", () => {
		const challenge = inspectToolBlocker({
			toolName: "browser",
			isError: false,
			text: "Just a moment...",
			details: { status: 200, humanVerification: true },
		});
		expect(challenge).toMatchObject({
			kind: "human_verification",
			scope: "human:verification",
			status: 200,
			retrySafe: false,
			source: "protocol",
		});
		expect(shouldWaitForBlocker(challenge!, waitOptions).wait).toBe(false);
		// A timed-out probe stays a timeout: the flag does not hide a call that must not be replayed.
		expect(
			inspectToolBlocker({
				toolName: "browser",
				isError: true,
				details: { timedOut: true, humanVerification: true },
			}),
		).toMatchObject({ kind: "timeout", scope: "tool:browser" });
	});

	it("never reads the human-verification flag from output text", () => {
		expect(
			inspectToolBlocker({
				toolName: "browser",
				isError: false,
				details: { status: 200, humanVerification: "true" },
			}),
		).toBeUndefined();
		expect(
			inspectToolBlocker({
				toolName: "bash",
				isError: true,
				text: '{"error":{"message":"denied"},"humanVerification":true}',
			}),
		).toBeUndefined();
	});

	it.each([
		["operation timed out", { timedOut: true }],
		["", { exitCode: 124 }],
		["", { signal: "SIGALRM" }],
		["gateway failure", { status: 504 }],
		["", { code: "ETIMEDOUT" }],
	])("does not recommend replaying a timeout (%s)", (text, details) => {
		const blocker = inspect(text, "bash", details)!;
		expect(blocker.kind).toBe("timeout");
		expect(blocker.retrySafe).toBe(false);
		expect(blocker.alternatives).toContain("background execution");
		expect(shouldWaitForBlocker(blocker, waitOptions).wait).toBe(false);
	});

	it("reads a bare diagnostic phrase only from tools that report their own failure", () => {
		expect(inspectToolBlocker({ toolName: "fetch", isError: true, text: "Operation timed out." })).toMatchObject({
			kind: "timeout",
		});
		expect(inspectToolBlocker({ toolName: "bash", isError: true, text: "Operation timed out." })).toBeUndefined();
		expect(inspectToolBlocker({ toolName: "bash", isError: true, text: "Service unavailable" })).toBeUndefined();
	});

	it.each([
		["Hash mismatch: expected A1B2, got C3D4", "edit"],
		["Edit rejected for a.ts: file changed between read and edit.", "edit"],
		["omp-lease: resource busy (held by another process)", "bash"],
	])("recognizes resource contention: %s", (text, tool) => {
		expect(inspect(text, tool)).toMatchObject({ kind: "resource_lock" });
	});

	it("treats a detached transport as unsafe to replay", () => {
		expect(inspect("Browser relay disconnected", "browser")).toMatchObject({
			kind: "transport_detach",
			retrySafe: false,
		});
	});

	it("classifies connection refusal independently of HTTP", () => {
		expect(
			inspectToolBlocker({ toolName: "fetch", isError: true, error: { cause: { code: "ECONNREFUSED" } } }),
		).toMatchObject({ kind: "dependency_down" });
	});

	it("keeps adapter retry safety and ignores invalid adapter fields", () => {
		const details = { blocker: rateLimit({ source: "adapter", retrySafe: false, resetAt: now + 20_000 }) };
		const blocker = inspectToolBlocker({ toolName: "write", isError: false, details })!;
		expect(blocker).toMatchObject({ source: "adapter", retrySafe: false, resetAt: now + 20_000 });
		expect(shouldWaitForBlocker(blocker, waitOptions).wait).toBe(false);
		expect(inspect("syntax error", "write", { blocker: { kind: "toString" } })).toBeUndefined();
	});

	it("carries valid session telemetry of an adapter record and drops malformed telemetry", () => {
		const telemetry = {
			wait: false,
			reason: "Defer: retry time exceeds retry.maxDelayMs",
			criticalPath: true,
			replanTriggered: true,
			questionsLeft: 2,
		};
		const carried = inspectToolBlocker({
			toolName: "eval",
			isError: false,
			details: { blocker: rateLimit({ ...telemetry, delayMs: 1500 }) },
		});
		expect(carried).toEqual(rateLimit({ ...telemetry, delayMs: 1500 }));
		const malformed = inspectToolBlocker({
			toolName: "eval",
			isError: false,
			details: {
				blocker: {
					...rateLimit(),
					wait: "yes",
					delayMs: -1,
					reason: 7,
					criticalPath: 1,
					replanTriggered: "true",
					questionsLeft: 1.5,
					extra: true,
				},
			},
		});
		expect(malformed).toEqual(rateLimit());
	});

	it("does not turn successful document content or ordinary errors into blockers", () => {
		expect(
			inspectToolBlocker({
				toolName: "read",
				isError: false,
				text: 'HTTP 429\n{"message":"rate limit exceeded","documentation_url":"example"}',
			}),
		).toBeUndefined();
		expect(
			inspectToolBlocker({
				toolName: "read",
				isError: false,
				text: '{"status":429,"message":"rate limit exceeded"}',
			}),
		).toBeUndefined();
		expect(inspect("Unexpected token ; in expression")).toBeUndefined();
		expect(inspect("Forbidden", "fetch", { status: 403 })).toBeUndefined();
	});

	it("handles cyclic causes without losing a nested protocol error", () => {
		const error: { cause?: unknown; status: number } = { status: 429 };
		error.cause = error;
		expect(inspectToolBlocker({ toolName: "fetch", isError: true, error })).toMatchObject({ kind: "rate_limit" });
	});
});

describe("blocker retry advice", () => {
	it.each([false, true])("bases short retry guidance on the host's post-turn wake capability (%s)", wakeAfterTurn => {
		const decision = shouldWaitForBlocker(rateLimit({ retryAfterMs: 20_000 }), { ...waitOptions, wakeAfterTurn });
		expect(decision.wait).toBe(true);
		expect(decision.delayMs).toBeGreaterThanOrEqual(20_000);
		expect(decision.delayMs).toBeLessThanOrEqual(21_000);
		expect(decision.reason).toContain(
			wakeAfterTurn ? "do not sleep in-session" : "Wait for delayMs in this turn, then retry once",
		);
	});

	it("honors the later reset floor and adds only bounded nonnegative jitter", () => {
		const random = spyOn(Math, "random").mockReturnValue(0.5);
		try {
			const decision = shouldWaitForBlocker(rateLimit({ retryAfterMs: 100, resetAt: now + 290_000 }), waitOptions);
			expect(decision).toMatchObject({ wait: true, delayMs: 290_500 });
		} finally {
			random.mockRestore();
		}
	});

	it("never shortens the reset floor to fit the cap, including jitter at the boundary", () => {
		expect(shouldWaitForBlocker(rateLimit({ resetAt: now + 300_001 }), waitOptions).wait).toBe(false);
		expect(shouldWaitForBlocker(rateLimit({ resetAt: now + 300_000 }), waitOptions)).toMatchObject({
			wait: true,
			delayMs: 300_000,
		});
	});

	it("matches the retry setting's explicitly uncapped zero without inventing a reset", () => {
		expect(shouldWaitForBlocker(rateLimit({ retryAfterMs: 600_000 }), { now, maxDelayMs: 0 }).wait).toBe(true);
		expect(shouldWaitForBlocker(rateLimit(), { now, maxDelayMs: 0 }).wait).toBe(false);
	});

	it("refuses invalid timing and refuses timeout replay even if an adapter marks it safe", () => {
		expect(shouldWaitForBlocker(rateLimit({ retryAfterMs: Number.NaN }), waitOptions).wait).toBe(false);
		expect(shouldWaitForBlocker(rateLimit({ kind: "timeout", retryAfterMs: 100 }), waitOptions).wait).toBe(false);
	});
});

it("uses GitLab's authenticated scope and both reset header forms as lower bounds", () => {
	const clock = spyOn(Date, "now").mockReturnValue(now);
	try {
		const blocker = inspectToolBlocker({
			toolName: "bash",
			isError: false,
			text: `HTTP/2 429\nratelimit-name: throttle_authenticated_api\nRetry-After: 60\nRateLimit-Reset: ${(now + 120_000) / 1000}\nRateLimit-ResetTime: ${new Date(now + 180_000).toUTCString()}\n\nRetry later`,
		});
		expect(blocker).toMatchObject({
			kind: "rate_limit",
			scope: "account:api",
			retryAfterMs: 60_000,
			resetAt: now + 180_000,
		});
		expect(shouldWaitForBlocker(blocker!, waitOptions).delayMs).toBeGreaterThanOrEqual(180_000);
	} finally {
		clock.mockRestore();
	}
});

it("keeps the authenticated alternative first without suppressing a short anonymous-IP wait", () => {
	const blocker = inspect("HTTP 429", "fetch", {
		headers: { "ratelimit-name": "unauthenticated_traffic_per_ip", "retry-after": "60" },
	})!;
	expect(blocker.scope).toBe("ip:anonymous");
	expect(blocker.alternatives[0]).toBe("authenticated route");
	expect(shouldWaitForBlocker(blocker, { maxDelayMs: 300_000 }).wait).toBe(true);
});

it("recognizes the bash timedOut flag even when no timeout text survives", () => {
	const blocker = inspectToolBlocker({
		toolName: "bash",
		isError: false,
		details: { timedOut: true },
		text: "partial output",
	});
	expect(blocker).toMatchObject({ kind: "timeout", retrySafe: false });
	expect(shouldWaitForBlocker(blocker!, waitOptions).wait).toBe(false);
});

it("recognizes GitLab's successful-process HTTP dump and defers the long retry", () => {
	const blocker = inspectToolBlocker({
		toolName: "bash",
		isError: false,
		details: { wallTimeNoticeEmitted: false },
		text: "HTTP/2 429 \ndate: Tue, 03 Nov 2026 11:34:08 GMT\ncontent-type: text/plain\nretry-after: 1552\nratelimit-name: unauthenticated_traffic_per_ip\nratelimit-resettime: Tue, 03 Nov 2026 12:00:00 GMT\ncf-ray: 99aa-AMS\n\nRetry later\n",
	});
	expect(blocker).toMatchObject({
		kind: "rate_limit",
		scope: "ip:anonymous",
		status: 429,
		retryAfterMs: 1_552_000,
		source: "protocol",
	});
	expect(shouldWaitForBlocker(blocker!, { maxDelayMs: 300_000 }).wait).toBe(false);
});

it("uses the final HTTP response after a proxy CONNECT envelope", () => {
	expect(
		inspectToolBlocker({
			toolName: "bash",
			isError: false,
			text: "HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 429\r\nretry-after: 30\r\n\r\nRetry later",
		}),
	).toMatchObject({ kind: "rate_limit", status: 429, retryAfterMs: 30_000 });
});

it("recognizes a CLI API error before the shell's exit-code trailer", () => {
	expect(
		inspectToolBlocker({
			toolName: "bash",
			isError: true,
			details: { exitCode: 1 },
			text: '{"message":"API rate limit exceeded","documentation_url":"https://docs.github.com/rest"}\n\nCommand exited with code 1',
		}),
	).toMatchObject({ kind: "rate_limit" });
});

function failedBash(text: string, exitCode = 1, toolName = "bash") {
	return inspectToolBlocker({
		toolName,
		isError: true,
		text: `${text}\n\nCommand exited with code ${exitCode}`,
		details: { exitCode },
	});
}

const GIT_REMOTE_TRAILER =
	"fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n";

describe("final error lines of known CLIs", () => {
	// Captured from curl 8.23, git 2.56, OpenSSH 10.6 and gh 2.103 against a local server and closed or unroutable hosts.
	it.each([
		["curl: (28) Connection timed out after 2005 milliseconds\n", 28, { kind: "timeout" }],
		[
			"curl: (7) Failed to connect to 127.0.0.1:1 after 0 ms: Could not connect to server\n",
			7,
			{ kind: "dependency_down" },
		],
		["curl: (6) Could not resolve host: nonexistent.invalid\n", 6, { kind: "dependency_down" }],
		["curl: (22) The requested URL returned error: 429\n", 22, { kind: "rate_limit", status: 429 }],
		["curl: (22) The requested URL returned error: 503\n", 22, { kind: "dependency_down", status: 503 }],
		[
			"remote: Retry later\nfatal: unable to access 'http://127.0.0.1:42321/429/x.git/': The requested URL returned error: 429\n",
			128,
			{ kind: "rate_limit", status: 429 },
		],
		[
			"fatal: unable to access 'http://127.0.0.1:1/x.git/': Failed to connect to 127.0.0.1:1 after 0 ms: Could not connect to server\n",
			128,
			{ kind: "dependency_down" },
		],
		[
			"fatal: unable to access 'https://nonexistent.invalid/x.git/': Could not resolve host: nonexistent.invalid\n",
			128,
			{ kind: "dependency_down" },
		],
		[
			"fatal: unable to access 'https://github.com/o/r.git/': Connection timed out after 300002 milliseconds\n",
			128,
			{ kind: "timeout" },
		],
		[
			"fatal: could not read Username for 'http://127.0.0.1:42321': terminal prompts disabled\n",
			128,
			{ kind: "auth_required" },
		],
		[
			"remote: HTTP Basic: Access denied.\nfatal: Authentication failed for 'https://gitlab.com/yuri88/omp.git/'\n",
			128,
			{ kind: "auth_required" },
		],
		["ssh: connect to host 192.0.2.1 port 22: Connection timed out\r\n", 255, { kind: "timeout" }],
		["ssh: connect to host 127.0.0.1 port 1: Connection refused\r\n", 255, { kind: "dependency_down" }],
		[
			"ssh: Could not resolve hostname nonexistent.invalid: Name or service not known\r\n",
			255,
			{ kind: "dependency_down" },
		],
		[
			`ssh: connect to host 192.0.2.1 port 22: Connection timed out\r\n${GIT_REMOTE_TRAILER}`,
			128,
			{ kind: "timeout" },
		],
		[
			`git@gitlab.com: Permission denied (publickey,keyboard-interactive).\r\n${GIT_REMOTE_TRAILER}`,
			128,
			{ kind: "auth_required" },
		],
		[
			"gh: API rate limit exceeded for 203.0.113.7. (But here's the good news: Authenticated requests get a higher rate limit.) (HTTP 403)\n",
			1,
			{ kind: "rate_limit", status: 403 },
		],
		[
			'{"message":"Bad credentials","documentation_url":"https://docs.github.com/rest","status":"401"}gh: Bad credentials (HTTP 401)\n',
			1,
			{ kind: "auth_required", status: 401 },
		],
		["gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable.\n", 4, { kind: "auth_required" }],
		[
			"To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n",
			4,
			{ kind: "auth_required" },
		],
		[
			"omp-lease: omp-build is held (pid=4242 start=2026-11-03T12:00:00 cwd=/home/u cmd=rebuild-omp.sh); gave up after 30s\n",
			75,
			{ kind: "resource_lock" },
		],
	] as const)("%s", (text, exitCode, expected) => {
		expect(failedBash(text, exitCode)).toMatchObject({ ...expected, scope: "tool:bash" });
	});

	it("does not repeat a CLI timeout, and defers a 429 without retry timing", () => {
		expect(
			shouldWaitForBlocker(failedBash("curl: (28) Connection timed out after 2005 milliseconds", 28)!, waitOptions)
				.wait,
		).toBe(false);
		expect(
			shouldWaitForBlocker(failedBash("curl: (22) The requested URL returned error: 429", 22)!, waitOptions).wait,
		).toBe(false);
	});

	it("ignores CLI lines that do not end a failed output, quoted lines, and displayed logs", () => {
		expect(
			failedBash("curl: (28) Connection timed out after 2005 milliseconds\nretrying in 5s\nchecksum mismatch"),
		).toBeUndefined();
		expect(failedBash("  curl: (28) Connection timed out after 2005 milliseconds")).toBeUndefined();
		const displayedLog = "build ok\ncurl: (28) Connection timed out after 2005 milliseconds";
		expect(inspectToolBlocker({ toolName: "bash", isError: false, text: displayedLog, details: {} })).toBeUndefined();
	});
});

describe("protocol envelopes in command output", () => {
	it("reads a real curl -D response head", () => {
		const text =
			"HTTP/1.1 429 Too Many Requests\r\nretry-after: 30\r\nratelimit-name: unauthenticated_traffic_per_ip\r\ncontent-type: text/plain;charset=utf-8\r\nDate: Tue, 03 Nov 2026 18:08:59 GMT\r\nContent-Length: 12\r\n\r\nRetry later\n";
		expect(inspectToolBlocker({ toolName: "bash", isError: false, text, details: {} })).toMatchObject({
			kind: "rate_limit",
			scope: "ip:anonymous",
			status: 429,
			retryAfterMs: 30_000,
			source: "protocol",
		});
	});

	it("requires header lines after a leading status line, and reads no error from a successful response body", () => {
		expect(
			inspectToolBlocker({
				toolName: "bash",
				isError: false,
				text: "HTTP/1.1 429 Too Many Requests\n\nRFC 6585 defines this status.",
			}),
		).toBeUndefined();
		const quoted =
			'HTTP/2 200\r\ncontent-type: application/json\r\n\r\n{"message":"API rate limit exceeded","documentation_url":"https://docs.github.com/rest"}';
		expect(inspectToolBlocker({ toolName: "bash", isError: false, text: quoted })).toBeUndefined();
		expect(failedBash(quoted)).toBeUndefined();
	});

	it("reads an API error envelope only when it is the whole output, never a JSON line after other output", () => {
		const envelope =
			'{"message":"API rate limit exceeded for 203.0.113.7.","documentation_url":"https://docs.github.com/rest/overview/rate-limits-for-the-rest-api"}';
		expect(
			inspectToolBlocker({
				toolName: "bash",
				isError: false,
				text: `${envelope}\n\nWall time: 3.21 seconds`,
				details: { wallTimeMs: 3210 },
			}),
		).toMatchObject({ kind: "rate_limit" });
		expect(
			inspectToolBlocker({ toolName: "bash", isError: false, text: `Fetching releases...\n${envelope}` }),
		).toBeUndefined();
		const fixture =
			'Fixture tests/fixtures/rejected-response.json:\n{"error":{"message":"Too many requests","code":429}}';
		for (const isError of [false, true]) {
			expect(inspectToolBlocker({ toolName: "bash", isError, text: fixture })).toBeUndefined();
			expect(
				inspectToolBlocker({ toolName: "bash", isError, text: `${fixture}\n\nCommand exited with code 1` }),
			).toBeUndefined();
		}
	});

	it("reads provider error types from an envelope", () => {
		const overloaded = '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
		expect(inspectToolBlocker({ toolName: "bash", isError: false, text: overloaded })).toMatchObject({
			kind: "dependency_down",
			source: "protocol",
		});
		const quota =
			'{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}';
		expect(failedBash(quota)).toMatchObject({ kind: "quota", retrySafe: false });
	});

	it("reads an adapter envelope that names omp's own kind, and its retry seconds", () => {
		// agent-tools emits this shape for upstream blockers; the message is deliberately uninformative.
		const envelope = (type: string, extra: Record<string, unknown> = {}) =>
			failedBash(
				JSON.stringify({ error: { type, message: "Upstream request failed", system: "example", ...extra } }),
			);
		for (const kind of ["rate_limit", "quota", "auth_required", "dependency_down", "timeout"]) {
			expect(envelope(kind)).toMatchObject({ kind });
		}
		expect(envelope("rate_limit", { retry_after_seconds: 17 })).toMatchObject({
			kind: "rate_limit",
			retryAfterMs: 17_000,
		});
		// Unusable delays carry no retry time instead of an Infinity that serializes as null.
		for (const retry_after_seconds of [0, -5, 1e308, Number.POSITIVE_INFINITY, "17"]) {
			expect(envelope("rate_limit", { retry_after_seconds })?.retryAfterMs).toBeUndefined();
		}
		// Kinds only omp observes itself are not accepted from an adapter, nor names outside a whole-output envelope.
		expect(envelope("resource_lock")).toBeUndefined();
		expect(
			failedBash(`log line\n${JSON.stringify({ error: { type: "rate_limit", message: "x" } })}`),
		).toBeUndefined();
	});
});

describe("typed error classes", () => {
	it("recognizes a DOM timeout from its class, not its message", () => {
		const error = new DOMException("The operation timed out.", "TimeoutError");
		expect(inspectToolBlocker({ toolName: "fetch", isError: true, error })).toMatchObject({
			kind: "timeout",
			source: "protocol",
		});
	});

	it("reads Bun's typed fetch error codes", () => {
		// Bun 1.4 rejects a fetch to a closed port with TypeError { code: "ECONNREFUSED" }.
		const error = Object.assign(
			new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
			{ code: "ECONNREFUSED" },
		);
		expect(inspectToolBlocker({ toolName: "fetch", isError: true, error })).toMatchObject({
			kind: "dependency_down",
			source: "protocol",
		});
	});

	it("recognizes the relay's detach class, and an abort only with omp's detach message", () => {
		const detached = Object.assign(new Error("Chrome detached omp from this tab (target_closed) during this call"), {
			name: "DebuggerDetachedError",
		});
		expect(inspectToolBlocker({ toolName: "probe", isError: true, error: detached })).toMatchObject({
			kind: "transport_detach",
		});
		expect(
			inspectToolBlocker({
				toolName: "probe",
				isError: true,
				error: new ToolAbortError("Chrome detached omp from this tab"),
			}),
		).toMatchObject({ kind: "transport_detach" });
		expect(inspectToolBlocker({ toolName: "probe", isError: true, error: new ToolAbortError() })).toBeUndefined();
	});
});

describe("diagnostics of omp tools", () => {
	const mismatch =
		"Edit rejected for src/a.ts: file changed between read and edit.\nSection is bound to #1A2B, but the current file hashes to #3C4D. If a prior edit in this session modified this file, copy the [path#newhash] header from that edit's response; otherwise re-read the file with `read` to refresh the tag before retrying.";

	it("accepts edit's snapshot mismatch only from the edit tool", () => {
		expect(
			inspectToolBlocker({ toolName: "edit", isError: true, text: mismatch, error: new ToolError(mismatch) }),
		).toMatchObject({ kind: "resource_lock", scope: "tool:edit" });
		expect(failedBash(mismatch)).toBeUndefined();
	});

	it("reads a browser detach and a relay attach refusal from an eval cell's uncaught error", () => {
		const detach =
			"opened tab\n\nToolError: Chrome detached omp from this tab (target_closed) during this call. Chrome does this when another extension's frame loads in the tab, such as a password manager's inline autofill menu; input this call sent before the detach may already have landed.\n    at runInTab (/omp/packages/coding-agent/src/tools/browser/tab-supervisor.ts:1127:12)\n    at async <anonymous> (cell-1.js:2:3)\n\nCommand exited with code 1";
		expect(
			inspectToolBlocker({ toolName: "eval", isError: true, text: detach, details: { isError: true } }),
		).toMatchObject({ kind: "transport_detach", retrySafe: false });
		expect(
			inspectToolBlocker({ toolName: "bash", isError: true, text: detach, details: { exitCode: 1 } }),
		).toBeUndefined();
		const refusal =
			"ProtocolError: Protocol error (Target.attachToTarget): Cannot attach to tab 3:17 (https://example.com/): Cannot access a chrome-extension:// URL of different extension. Another extension's frame (such as a password manager's autofill menu) is open.\n    at <anonymous> (cell-1.js:1:7)\n\nCommand exited with code 1";
		expect(inspectToolBlocker({ toolName: "eval", isError: true, text: refusal })).toMatchObject({
			kind: "transport_detach",
		});
	});
});

describe("verified blocker coverage matrix", () => {
	// Independent injection registry: never generate cases from the required-pair fixture.
	// A web transport-detach uses the generic thrown-class path, not browser-only diagnostics.
	const surfaceTools = {
		bash: ["bash"],
		eval: ["eval"],
		browser: ["browser"],
		computer: ["computer"],
		"ssh/remote": ["ssh"],
		"web_search/fetch/read-url": ["web_search", "fetch", "read"],
		other: ["probe"],
	} as const;
	type FaultInput = Omit<Parameters<typeof inspectToolBlocker>[0], "toolName">;
	const injections: Array<{
		kind: BlockerKind;
		surfaces: Array<keyof typeof surfaceTools>;
		fault: () => FaultInput;
	}> = [
		{
			kind: "rate_limit",
			surfaces: ["bash", "eval", "browser"],
			fault: () => ({ isError: true, text: "HTTP/2 429\r\nretry-after: 30\r\n\r\nRetry later" }),
		},
		{
			kind: "quota",
			surfaces: ["bash", "eval"],
			fault: () => ({ isError: true, text: '{"error":{"code":"insufficient_quota","message":"Quota exceeded"}}' }),
		},
		{
			kind: "auth_required",
			surfaces: ["bash", "eval", "browser", "computer", "ssh/remote"],
			fault: () => ({ isError: true, details: { status: 401 } }),
		},
		{
			kind: "human_verification",
			surfaces: ["browser"],
			fault: () => ({ isError: false, details: { status: 200, humanVerification: true } }),
		},
		{
			kind: "transport_detach",
			surfaces: ["bash", "eval", "browser", "computer", "ssh/remote", "web_search/fetch/read-url", "other"],
			fault: () => ({
				isError: true,
				error: Object.assign(new Error("target closed"), { name: "DebuggerDetachedError" }),
			}),
		},
		{
			kind: "resource_lock",
			surfaces: ["bash", "eval", "computer", "other"],
			fault: () => ({ isError: true, text: "omp-lease: shared resource is held by another process" }),
		},
		{
			kind: "dependency_down",
			surfaces: ["bash", "eval", "computer", "ssh/remote"],
			fault: () => ({ isError: true, error: Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }) }),
		},
		{
			kind: "awaiting_human",
			surfaces: ["bash", "eval", "browser", "ssh/remote", "other"],
			// Only an adapter can authoritatively report a human-owned hold; text cannot.
			fault: () => ({
				isError: false,
				details: {
					blocker: {
						kind: "awaiting_human",
						scope: "human:approval",
						retrySafe: false,
						alternatives: ["independent work", "ask human"],
						source: "adapter",
					},
				},
			}),
		},
		{
			kind: "timeout",
			surfaces: ["bash", "eval", "browser", "computer", "ssh/remote", "other"],
			fault: () => ({ isError: true, details: { code: "ETIMEDOUT" } }),
		},
	];

	it("injects every verified kind/surface pair and lists any missing pairs", () => {
		const required = coverage.pairs.map(pair => pair.join(" × "));
		expect(required).toHaveLength(37);
		expect(new Set(required).size).toBe(required.length);
		const covered = new Set<string>();
		const failures: string[] = [];
		for (const injection of injections) {
			for (const surface of injection.surfaces) {
				const pair = `${injection.kind} × ${surface}`;
				let passed = true;
				for (const toolName of surfaceTools[surface]) {
					const result = inspectToolBlocker({ toolName, ...injection.fault() });
					if (result?.kind !== injection.kind) {
						passed = false;
						failures.push(`${pair} (${toolName}): received ${result?.kind ?? "no blocker"}`);
					}
				}
				if (passed) covered.add(pair);
			}
		}
		const missing = required.filter(pair => !covered.has(pair));
		expect(missing, `Missing fault-injection pairs:\n${missing.join("\n")}\n${failures.join("\n")}`).toEqual([]);
		expect(failures).toEqual([]);
		console.info(`blocker coverage: ${covered.size}/${required.length} verified kind/surface pairs`);
	});
});

it("keeps median-of-5 p99 blocker inspection below 1 ms for 2000 calls on 40 KB output", () => {
	const input = {
		toolName: "bash",
		isError: true,
		text: "build: processed source file without diagnostics\n".repeat(1024).slice(0, 40 * 1024),
		details: { exitCode: 1 },
	};
	expect(Buffer.byteLength(input.text)).toBe(40 * 1024);
	for (let warmup = 0; warmup < 100; warmup++) expect(inspectToolBlocker(input)).toBeUndefined();
	const batchP99: number[] = [];
	for (let batch = 0; batch < 5; batch++) {
		const elapsed = new Float64Array(2000);
		for (let sample = 0; sample < elapsed.length; sample++) {
			const start = performance.now();
			const result = inspectToolBlocker(input);
			elapsed[sample] = performance.now() - start;
			if (result !== undefined) throw new Error(`non-blocker output classified as ${result.kind}`);
		}
		elapsed.sort();
		batchP99.push(elapsed[Math.ceil(elapsed.length * 0.99) - 1]);
	}
	const medianP99 = [...batchP99].sort((a, b) => a - b)[Math.floor(batchP99.length / 2)];
	console.info(`blocker inspection p99 ms: ${JSON.stringify({ batches: batchP99, median: medianP99 })}`);
	expect(medianP99).toBeLessThan(1);
}, 30_000);
