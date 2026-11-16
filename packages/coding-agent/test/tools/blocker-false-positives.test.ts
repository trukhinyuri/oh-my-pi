import { expect, it } from "bun:test";
import { inspectToolBlocker } from "../../src/tools/blocker";

type Sample = [label: string, text: string, exitCode?: number];

// First independent verifier corpus: ordinary tool output must not become recovery instructions.
const verifierCorpus: Sample[] = [
	["tsc cannot find name timeout", "src/pool.ts(12,5): error TS2304: Cannot find name 'timeout'.", 2],
	[
		"tsc missing module rateLimit",
		"src/server.ts(3,24): error TS2307: Cannot find module './rate-limit' or its corresponding type declarations.",
		2,
	],
	[
		"eslint unused rateLimit",
		"/repo/src/api.ts\n  12:7  error  'rateLimiter' is assigned a value but never used  @typescript-eslint/no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)",
	],
	[
		"rustc E0599",
		"error[E0599]: no method named `connect` found for struct `Session` in the current scope\n --> src/main.rs:14:13",
		101,
	],
	[
		"bun test assertion 200 vs 429",
		"test/api.test.ts:\n✗ GET /items > returns 200\nerror: expect(received).toBe(expected)\nExpected: 200\nReceived: 429\n\n 0 pass\n 1 fail",
	],
	[
		"vitest sign-in test fail",
		" FAIL  src/auth/sign-in.test.ts > sign-in form > rejects a wrong password\nAssertionError: expected 'ok' to equal 'denied'\n Test Files  1 failed (1)",
	],
	[
		"jest describe timeout",
		"● Pool › acquire timeout › rejects after the deadline\n\n    expect(received).rejects.toThrow()\n    Received promise resolved instead of rejected",
	],
	[
		"go test got status 503",
		"--- FAIL: TestHealthHandler (0.00s)\n    handler_test.go:42: got status 503, want 200\nFAIL\nFAIL\texample.com/svc\t0.012s",
	],
	[
		"go test got status 401",
		"--- FAIL: TestAuthMiddleware (0.00s)\n    middleware_test.go:31: got status 401, want 200\nFAIL",
	],
	[
		"cargo test session detached",
		"test session::tests::reconnects_after_detach ... FAILED\nthread 'session::tests::reconnects_after_detach' panicked at src/session.rs:88:9:\nassertion failed: !session.detached",
		101,
	],
	["pytest fail", "FAILED tests/test_client.py::test_parses_body - KeyError: 'items'\n1 failed, 12 passed in 0.43s"],
	["grep no match", ""],
	["rg no match", ""],
	[
		"git merge conflict",
		"Auto-merging src/session.ts\nCONFLICT (content): Merge conflict in src/session.ts\nAutomatic merge failed; fix conflicts and then commit the result.",
	],
	[
		"git rebase conflict on timeout commit",
		"Auto-merging src/net.ts\nCONFLICT (content): Merge conflict in src/net.ts\nerror: could not apply 1a2b3c4... fix(net): raise connect timeout to 30s\nhint: Resolve all conflicts manually",
	],
	[
		"git push rejected",
		"To github.com:me/repo.git\n ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to 'github.com:me/repo.git'",
	],
	[
		"nix hash mismatch",
		"error: hash mismatch in fixed-output derivation '/nix/store/abc-src.drv':\n         specified: sha256-AAAA\n            got:    sha256-BBBB",
	],
	["npm ERESOLVE", "npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree"],
	["make error", "make: *** [Makefile:12: build] Error 2", 2],
	[
		"python traceback",
		"Traceback (most recent call last):\n  File \"run.py\", line 3, in <module>\n    main()\nValueError: invalid literal for int() with base 10: 'x'",
	],
	["jq error", 'jq: error (at <stdin>:1): Cannot index string with "message"', 5],
	["curl 404", "curl: (22) The requested URL returned error: 404", 22],
	["docker build", 'ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1'],
	[
		"python test transport",
		"FAILED tests/test_ws.py::test_send - AssertionError: transport was disconnected before flush\n",
	],
	[
		"tsc lock file",
		"src/lock.ts(5,3): error TS2322: Type 'string' is not assignable to type 'LockState'. resource busy flag",
		2,
	],
	[
		"bun test titles 401 status",
		"✓ returns 401 status when token missing [1.2ms]\n✓ rate limits anonymous callers [0.8ms]\n\n 2 pass\n 0 fail",
	],
	["git log http 429", "a1b2c3d fix(api): return HTTP 429 when rate limit exceeded\n9f8e7d6 feat: add retry"],
	[
		"grep source status 503",
		"src/health.ts:14:    return new Response('down', { status: 503 }); // service unavailable",
	],
	["cat test with captcha", "src/cf.ts:20: if (status: 403) handleCaptcha()"],
];

// Second verifier's counterexamples: a known phrase at the start of failing output is not a diagnostic.
const counterexamples: Sample[] = [
	["git subject rate limit", "Rate limit exceeded error is now translated\n\nDocument the 401 recovery workflow."],
	[
		"documentation heading rate limit",
		"Rate limit exceeded\n===================\nThis is the heading of the error-reference chapter, not a live response.\nHTTP 401 means authentication is required.",
	],
	[
		"python help TimeoutError",
		"TimeoutError\n    Raised when a system function timed out at the system level.\n    See also OSError.",
	],
	["extracted error identifiers", "ETIMEDOUT\nECONNRESET\nEPIPE"],
	[
		"test title service unavailable",
		"Service unavailable page > renders custom explanation\n  ✓ shows fallback contact address\n  1 passing",
	],
	[
		"git subject authentication failed",
		"Authentication failed banner accessibility fixes\n\nEnsure screen readers announce 401.",
	],
];

// Output that quotes blocker vocabulary, CLI prefixes, omp diagnostics or API error shapes without being one.
const lookalikes: Sample[] = [
	[
		"git log with blocker vocabulary",
		"4f2a9c1 fix(api): retry after 429 Too Many Requests\n77e1b0d docs: explain ETIMEDOUT and ECONNREFUSED\n0c3d5e2 test: sign in flow times out after 30s",
	],
	[
		"markdown status table",
		"| Status | Meaning |\n|---|---|\n| 401 | Sign in required |\n| 429 | Too many requests |\n| 503 | Service unavailable |",
	],
	[
		"changelog quoting CLI errors",
		"### Fixed\n- Retry when `curl: (28) Operation timed out` interrupts a download\n- Report `fatal: Authentication failed` instead of hanging",
	],
	["kubectl not found", 'Error from server (NotFound): deployments.apps "rate-limiter" not found'],
	["git outside a repository", "fatal: not a git repository (or any of the parent directories): .git", 128],
	[
		"git TLS failure",
		"fatal: unable to access 'https://git.example.com/team/repo.git/': SSL certificate problem: unable to get local issuer certificate",
		128,
	],
	[
		"git missing repository",
		"fatal: unable to access 'https://example.com/missing.git/': The requested URL returned error: 404",
		128,
	],
	[
		"gh 404 with JSON body",
		'{"message":"Not Found","documentation_url":"https://docs.github.com/rest/repos/repos#get-a-repository","status":"404"}gh: Not Found (HTTP 404)',
	],
	[
		"omp-lease usage error",
		"omp-lease: missing '-- <cmd...>'\nomp-lease <resource> [--wait 30s] -- <cmd...> | omp-lease status [--json]",
		2,
	],
	[
		"omp-lease status table",
		"omp-build      HELD   pid=4242 start=2026-11-03T12:00:00 cmd=rebuild-omp.sh\nomp-config     free",
	],
	[
		"structured log line",
		'{"level":"warn","msg":"rate limit exceeded for tenant 42; backing off","ts":"2026-11-03T12:00:00Z"}',
	],
	["JSON array of error fixtures", '[{"error":{"code":"rate_limited","message":"Too many requests"}}]'],
	[
		"nested error fixture",
		'{"fixtures":{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}}',
	],
	[
		"HTTP status line in prose",
		"HTTP/1.1 429 Too Many Requests\n\nA client that exceeds its quota receives this status; see RFC 6585 section 4.",
	],
	[
		"successful response quoting an API error",
		'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"message":"API rate limit exceeded","documentation_url":"https://docs.github.com/rest/overview/rate-limits-for-the-rest-api"}',
	],
	[
		"pytest read timeout",
		"E   requests.exceptions.ReadTimeout: HTTPSConnectionPool(host='api.example.com', port=443): Read timed out. (read timeout=5)\n\ntests/test_client.py:31: ReadTimeout\n=========================== short test summary info ============================\nFAILED tests/test_client.py::test_slow_endpoint - requests.exceptions.ReadTimeout",
	],
	[
		"junit socket timeout",
		"RetryClientTest > retriesAfterReadTimeout() FAILED\n    java.net.SocketTimeoutException at RetryClientTest.java:42\n\n3 tests completed, 1 failed",
	],
	[
		"go test deadline",
		"--- FAIL: TestFetchTimeout (0.01s)\n    client_test.go:57: expected context deadline exceeded, got <nil>\nFAIL\nFAIL\texample.com/client\t0.015s",
	],
	[
		"curl manual exit codes",
		"EXIT CODES\n       6      Couldn't resolve host. The given remote host could not be resolved.\n       7      Failed to connect to host.\n       28     Operation timeout. The specified time-out period was reached according to the conditions.",
	],
	[
		"ssh config error",
		"/home/dev/.ssh/config: line 12: Bad configuration option: connecttimout\n/home/dev/.ssh/config: terminating, 1 bad configuration options",
		255,
	],
	["grep missing file", "grep: docs/rate-limit.md: No such file or directory", 2],
	["single line mentioning a timeout", "operation timed out waiting for the fixture server (expected in this test)"],
	["sign-in button label", "Sign in with SSO"],
	["HTTP status in a sentence", "HTTP 401 Unauthorized responses are now logged at debug level"],
	[
		"eslint error identifiers",
		"src/net/errors.ts\n  3:10  error  'ETIMEDOUT' is defined but never used     no-unused-vars\n  4:10  error  'ECONNREFUSED' is defined but never used  no-unused-vars\n\n✖ 2 problems (2 errors, 0 warnings)",
	],
	["extracted provider codes", "rate_limit_exceeded\ninsufficient_quota\nauthentication_error"],
	[
		"omp diagnostics in git log",
		"a1b2c3d fix(browser): Chrome detached omp from this tab (target_closed) during this call\n9e8f7a6 fix(edit): Edit rejected for a.ts: file changed between read and edit.",
	],
	[
		"omp-lease quoted in docs",
		"Wrap shared writes with omp-lease; a busy lease prints\n  omp-lease: omp-build is held (pid=1); gave up after 30s",
	],
];

const corpus = [...verifierCorpus, ...counterexamples, ...lookalikes];

// Each sample runs as a successful and a failing bash result, with and without the shell's exit footer,
// and as a failing eval cell, whose output ends with the same footer.
const cases = corpus.flatMap(([label, text, code = 1]) => {
	const footer = `${text}\n\nCommand exited with code ${code}`;
	return [
		[`${label} (success)`, { toolName: "bash", isError: false, text, details: {} }],
		[`${label} (failure)`, { toolName: "bash", isError: true, text, details: { exitCode: code } }],
		[
			`${label} (failure with footer)`,
			{
				toolName: "bash",
				isError: true,
				text: footer,
				details: { exitCode: code, wallTimeNoticeEmitted: false, timeoutSeconds: 300 },
			},
		],
		[`${label} (eval failure)`, { toolName: "eval", isError: true, text: footer, details: { isError: true } }],
	] as const;
});

it("keeps every verifier sample and the added lookalikes", () => {
	expect([verifierCorpus.length, counterexamples.length, lookalikes.length]).toEqual([29, 6, 28]);
	expect(cases).toHaveLength(corpus.length * 4);
});

it.each(cases)("does not classify ordinary command output: %s", (_label, input) => {
	expect(inspectToolBlocker(input)).toBeUndefined();
});

it.each([
	'{"name":"fixture","status":401,"message":"Unauthorized fixture"}',
	'{\n  "openapi": "3.0.0",\n  "responses": {"429": {"description": "Too Many Requests"}}, "status": 429\n}',
	'log prefix {"message":"API rate limit exceeded","documentation_url":"https://docs.github.com/rest"}',
])("does not infer a failed API call from successful document output: %s", text => {
	expect(inspectToolBlocker({ toolName: "bash", isError: false, text, details: {} })).toBeUndefined();
});
