import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	buildHttp400DumpPayload,
	type CapturedHttpErrorResponse,
	finalizeErrorMessage,
	pruneHttpRequestDumps,
	type RawHttpRequestDump,
	rewriteClinePassError,
	sanitizeToolErrorDetails,
	shouldDumpRejectedRequest,
} from "@oh-my-pi/pi-ai/utils/http-inspector";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const MUSE_DENIAL_BODY =
	"This API key is billed to a Muse Code subscription. Muse Code subscriptions cover requests from the Muse Code client only. Use it in Muse Code, or use a pay-as-you-go API key for other clients.";
const MUSE_DENIAL_SUFFIX = " (type=permission_error param=client_attestation_denied)";
const MUSE_DENIAL_PAYLOAD = {
	error: {
		message: MUSE_DENIAL_BODY,
		type: "permission_error",
		param: "client_attestation_denied",
	},
};
const MUSE_DENIAL_RESPONSE: CapturedHttpErrorResponse = {
	status: 403,
	bodyText: JSON.stringify(MUSE_DENIAL_PAYLOAD),
	bodyJson: MUSE_DENIAL_PAYLOAD,
};

const dump: RawHttpRequestDump = {
	provider: "anthropic",
	api: "anthropic-messages",
	model: "claude-opus-4-8",
	method: "POST",
	url: "https://api.anthropic.com/v1/messages",
	headers: { "x-api-key": "secret-key", "content-type": "application/json" },
	body: { messages: [{ role: "user", content: "hi" }] },
};

describe("HTTP request dumps", () => {
	it("keeps the request top-level and records the rejection status and message", () => {
		const message = "400 image exceeds 5 MB limit";
		const payload = buildHttp400DumpPayload(dump, new HttpError(400, message), message);
		expect(payload).toMatchObject({
			provider: dump.provider,
			url: dump.url,
			body: dump.body,
			errorResponse: { status: 400, message },
		});
	});

	it("records the same message-derived status that enables dumping", () => {
		const message = "400 Bad Request: image exceeds 5 MB limit";
		const error = new Error(message);
		expect(shouldDumpRejectedRequest(error)).toBe(true);
		expect(buildHttp400DumpPayload(dump, error, message).errorResponse).toEqual({ status: 400, message });
	});

	it.each(["x-api-key", "x-goog-api-key", "x-amz-security-token"])(
		"redacts %s and URL queries but retains content type",
		header => {
			const endpoint = "https://gateway.example.com/bedrock/model/anthropic.claude-opus-4-8/converse-stream";
			const payload = buildHttp400DumpPayload(
				{
					...dump,
					url: `${endpoint}?code=secret-token`,
					headers: { [header]: "secret", "content-type": "application/json" },
				},
				new HttpError(400, "rejected"),
				"rejected",
			);
			expect(payload.url).toBe(`${endpoint}[redacted-query]`);
			expect(payload.headers?.[header]).toBe("[redacted]");
			expect(payload.headers?.["content-type"]).toBe("application/json");
		},
	);

	it.each([
		[400, true],
		[413, true],
		[401, false],
		[403, false],
		[404, false],
		[429, false],
		[500, false],
		[502, false],
		[503, false],
		[504, false],
	] as const)("sets dump eligibility for HTTP %d to %j", (status, eligible) => {
		expect(shouldDumpRejectedRequest(new HttpError(status, "failed"))).toBe(eligible);
	});

	it("skips errors without an HTTP status", () => {
		expect(shouldDumpRejectedRequest(new Error("network reset"))).toBe(false);
	});
});

describe("rewriteClinePassError", () => {
	it.each<[string, ...string[]]>([
		["the user is not subscribed to required model plan", "requires a ClinePass subscription", "free"],
		["No access to ClinePass subscription models yet. Subscribe to ClinePass", "requires a ClinePass subscription"],
		[
			"organization accounts cannot use individual model inference subscriptions",
			"organization accounts",
			"personal Cline API key",
		],
		["model not found", "removed this model from the roster", "/model"],
		[
			"Error 403: deepseek/deepseek-v4-flash is only available via Cline product surfaces. If you are using an old version of Cline, please update to the latest version",
			"official product surfaces",
			"/model",
		],
	])("adds actionable guidance for %j", (message, ...parts) => {
		const rewritten = rewriteClinePassError(message, "cline-pass");
		for (const part of parts) expect(rewritten).toContain(part);
	});

	it.each([
		["model not found", "openrouter"],
		["500 internal server error", "cline-pass"],
	] as const)("leaves %j untouched on %s", (message, provider) => {
		expect(rewriteClinePassError(message, provider)).toBe(message);
	});
});

describe("finalizeErrorMessage", () => {
	it.each([
		["without error metadata", MUSE_DENIAL_BODY],
		["with metadata already present", `${MUSE_DENIAL_BODY}${MUSE_DENIAL_SUFFIX}`],
		["with the provider text truncated", MUSE_DENIAL_BODY.slice(0, 60)],
	])("prints the complete body and suffix once when thrown %s", async (_name, body) => {
		const message = await finalizeErrorMessage(new Error(`403 ${body}`), undefined, MUSE_DENIAL_RESPONSE);
		expect(message).toBe(`403 ${MUSE_DENIAL_BODY}${MUSE_DENIAL_SUFFIX}`);
	});

	it("prints a truncated body once when a retry header is present, with the hint last", async () => {
		const core = "slow down ".repeat(500);
		const payload = { error: { message: core, type: "rate_limit" } };
		const captured: CapturedHttpErrorResponse = {
			status: 429,
			bodyText: JSON.stringify(payload),
			bodyJson: payload,
			headers: new Headers({ "retry-after-ms": "1000" }),
		};
		const message = await finalizeErrorMessage(new Error(`429 ${core.slice(0, 4096)}`), undefined, captured);

		expect(message).toBe(`429 ${core} (type=rate_limit) retry-after-ms=1000`);
	});

	it("keeps the retry hint when a bodyless status line is replaced by the captured payload", async () => {
		const headers = new Headers({ "retry-after-ms": "250" });
		const captured: CapturedHttpErrorResponse = { ...MUSE_DENIAL_RESPONSE, headers };
		const message = await finalizeErrorMessage(new Error("403 status code (no body)"), undefined, captured);

		expect(message).toBe(`403 status code: ${MUSE_DENIAL_BODY}${MUSE_DENIAL_SUFFIX} retry-after-ms=250`);
	});

	it("restores a truncated body that starts like the status code without touching the status code", async () => {
		const core = "403 forbidden by upstream policy";
		const payload = { error: { message: core, type: "permission_error" } };
		const captured: CapturedHttpErrorResponse = { status: 403, bodyText: JSON.stringify(payload), bodyJson: payload };
		const message = await finalizeErrorMessage(new Error("403 403"), undefined, captured);

		expect(message).toBe(`403 ${core} (type=permission_error)`);
	});

	it("joins a provider body the thrown message does not carry", async () => {
		const payload = { message: "upstream exploded" };
		const captured: CapturedHttpErrorResponse = { status: 500, bodyText: JSON.stringify(payload), bodyJson: payload };
		const message = await finalizeErrorMessage(new Error("500 boom"), undefined, captured);

		expect(message).toBe("500 boom\nupstream exploded");
	});
});

describe("pruneHttpRequestDumps", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const now = Date.UTC(2026, 9, 1);

	async function writeDump(dir: string, name: string, bytes: number, ageMs: number): Promise<void> {
		const filePath = path.join(dir, name);
		await Bun.write(filePath, "x".repeat(bytes));
		const mtime = new Date(now - ageMs);
		await fs.utimes(filePath, mtime, mtime);
	}

	it("deletes dumps past the age limit and the oldest dumps beyond the size cap", async () => {
		await using temp = await TempDir.create("@omp-http-dumps-");
		const dir = temp.path();
		await writeDump(dir, "newest.json", 400, 1_000);
		await writeDump(dir, "recent.json", 400, DAY_MS);
		await writeDump(dir, "older.json", 400, 2 * DAY_MS);
		await writeDump(dir, "expired.json", 10, 30 * DAY_MS);
		await writeDump(dir, "notes.txt", 5_000, 30 * DAY_MS);

		await pruneHttpRequestDumps(dir, { now, maxAgeMs: 7 * DAY_MS, maxTotalBytes: 1_000 });

		expect((await fs.readdir(dir)).sort()).toEqual(["newest.json", "notes.txt", "recent.json"]);
	});

	it("never deletes the dump it was asked to keep, even past the caps", async () => {
		await using temp = await TempDir.create("@omp-http-dumps-keep-");
		const dir = temp.path();
		await writeDump(dir, "just-written.json", 2_000, 0);
		await writeDump(dir, "previous.json", 10, DAY_MS);

		await pruneHttpRequestDumps(dir, { now, maxAgeMs: 7 * DAY_MS, maxTotalBytes: 1_000, keep: "just-written.json" });

		expect(await fs.readdir(dir)).toEqual(["just-written.json"]);
	});
});

describe("sanitizeToolErrorDetails", () => {
	it("clones classes and shared children without invoking accessors or toJSON", () => {
		class Metadata {
			status = 429;
			get danger() {
				throw new Error("getter ran");
			}
			toJSON() {
				throw new Error("toJSON ran");
			}
		}
		const shared = { count: 1 };
		const source = {
			metadata: new Metadata(),
			date: new Date(0),
			first: shared,
			second: shared,
			omit: () => "not data",
			symbol: Symbol("not data"),
			bigint: 42n,
			infinite: Number.POSITIVE_INFINITY,
			items: [undefined, () => "not data", Symbol("not data"), 7],
			toJSON() {
				throw new Error("own toJSON ran");
			},
		};
		const result = sanitizeToolErrorDetails(source);
		expect(JSON.parse(JSON.stringify(result))).toEqual({
			metadata: { status: 429 },
			date: "[object Date]",
			first: { count: 1 },
			second: { count: 1 },
			bigint: "42",
			infinite: null,
			items: [7],
		});
		expect(result.first).not.toBe(shared);
	});

	it("redacts Headers instances with the HTTP dump policy and retains retry headers", () => {
		const result = sanitizeToolErrorDetails({
			headers: new Headers({
				Authorization: "test-auth",
				"X-Goog-Api-Key": "test-provider",
				"retry-after": "60",
				"ratelimit-name": "unauthenticated_traffic_per_ip",
			}),
		});
		expect(result.headers).toEqual({
			authorization: "[redacted]",
			"x-goog-api-key": "[redacted]",
			"retry-after": "60",
			"ratelimit-name": "unauthenticated_traffic_per_ip",
		});
	});

	it("bounds depth, field count and aggregate string length", () => {
		let deep: Record<string, unknown> = { end: "unreachable" };
		for (let index = 0; index < 100; index++) deep = { child: deep };
		expect(JSON.stringify(sanitizeToolErrorDetails(deep))).not.toContain("unreachable");
		expect(JSON.stringify(sanitizeToolErrorDetails(deep))).toContain("[truncated]");
		const wide = sanitizeToolErrorDetails({ values: Array.from({ length: 10_000 }, (_, i) => i) });
		expect((wide.values as unknown[]).length).toBeLessThanOrEqual(513);
		const large = sanitizeToolErrorDetails({ body: "x".repeat(100_000) });
		expect(JSON.stringify(large).length).toBeLessThan(33_000);
		expect(large.truncated).toBe(true);
		// A key that exhausts the remaining budget must not make the next string budget negative.
		const boundary = sanitizeToolErrorDetails({ first: "x".repeat(32_760), longField: "y".repeat(100_000) });
		expect(JSON.stringify(boundary).length).toBeLessThan(33_000);
	});

	it("does not retain transport objects under any request, req or socket spelling", () => {
		const result = sanitizeToolErrorDetails({
			request: { body: "private body", url: "https://example.test/?code=private" },
			Req: { rawHeaders: ["Authorization", "private auth"] },
			nested: { SOCKET: { data: "private data" }, status: 429 },
		});
		expect(result).toEqual({ nested: { status: 429 } });
	});

	it("keeps prototype keys as data and contains opaque objects", () => {
		const proxy = Proxy.revocable({}, {});
		proxy.revoke();
		const source = JSON.parse('{"__proto__":{"polluted":true},"constructor":"data"}');
		source.proxy = proxy.proxy;
		const result = sanitizeToolErrorDetails(source);
		expect(JSON.parse(JSON.stringify(result))).toEqual({
			["__proto__"]: { polluted: true },
			constructor: "data",
			proxy: "[unavailable]",
		});
		expect(Object.hasOwn(result, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(result)).toBeNull();
	});
});
