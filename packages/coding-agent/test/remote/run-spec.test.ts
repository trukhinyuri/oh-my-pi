import { describe, expect, test } from "bun:test";
import type { AgentDefinition } from "../../src/task/types";
import {
	buildRemoteRunSpec,
	decodeRemoteRunSpec,
	encodeRemoteRunSpec,
	INLINE_PATCH_MAX_BYTES,
	isRunSpecIdempotent,
	validateRemoteRunSpec,
} from "../../src/remote/run-spec";

const sampleAgent: AgentDefinition = {
	name: "builder",
	description: "Build isolated features",
	systemPrompt: "You are a builder.",
	source: "bundled",
	tools: ["read", "write", "edit", "bash"],
	spawns: ["scout"],
};
const safeReadWriteAgent: AgentDefinition = {
	name: "safe-writer",
	description: "Constrained worktree-only agent",
	systemPrompt: "You only read and edit files in the worktree.",
	source: "bundled",
	tools: ["read", "grep", "glob", "find", "write", "edit"],
};

describe("RemoteRunSpec codec & validator", () => {
	test("round-trips a full RemoteRunSpec and classifies idempotence strictly by constrained toolset", () => {
		const bashSpec = buildRemoteRunSpec(
			{
				cwd: "/tmp/repo",
				agent: sampleAgent,
				task: "Implement feature X",
				assignment: "Implement feature X with tests",
				description: "Feature X",
				index: 2,
				id: "BuilderOne",
				taskDepth: 1,
				modelOverride: ["anthropic/claude-sonnet-4-5"],
				modelRole: "fast",
				thinkingLevel: "auto",
				effort: "med",
				solutionSpace: "one file implementation",
				structured: true,
				outputSchemaSource: "caller",
				outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
				outputSchemaOverridesAgent: true,
				outputSchemaMode: "strict",
				context: "Shared context",
				enableLsp: false,
				maxRuntimeMs: 60_000,
				restrictToolNames: true,
			},
			{
				repoKey: "repo-abc",
				baseRef: "refs/omp/run/BuilderOne",
				baseSha: "0123456789abcdef0123456789abcdef01234567",
				baselinePatch: "diff --git a/a.txt b/a.txt\n",
				baselinePatchSha: "deadbeef",
				lockfileHash: "f00ba7",
				setupCommands: ["bun install --frozen-lockfile"],
			},
		);

		// `sampleAgent` includes `bash`, so it is NOT idempotent for automatic remote re-run.
		expect(bashSpec.idempotent).toBe(false);

		const safeSpec = buildRemoteRunSpec(
			{
				cwd: "/tmp/repo",
				agent: safeReadWriteAgent,
				task: "Edit file safely",
				id: "SafeOne",
				index: 0,
			},
			{
				repoKey: "repo-abc",
				baseRef: "refs/omp/run/SafeOne",
				baseSha: "0123456789abcdef0123456789abcdef01234567",
			},
		);
		expect(safeSpec.idempotent).toBe(true);

		// Unrestricted/missing agent.tools, MCP, customTools, or workPoolYieldItems must be non-idempotent.
		expect(isRunSpecIdempotent({})).toBe(false);
		expect(isRunSpecIdempotent({ agent: { ...safeReadWriteAgent, tools: undefined } })).toBe(false);
		expect(isRunSpecIdempotent({ agent: { ...safeReadWriteAgent, tools: [] } })).toBe(false);
		expect(isRunSpecIdempotent({ agent: safeReadWriteAgent })).toBe(true);
		expect(isRunSpecIdempotent({ agent: safeReadWriteAgent, enableMCP: true })).toBe(false);
		expect(isRunSpecIdempotent({ agent: safeReadWriteAgent, workPoolYieldItems: [{ index: 1, id: "a" }] })).toBe(
			false,
		);

		const encoded = encodeRemoteRunSpec(bashSpec);
		const decoded = decodeRemoteRunSpec(encoded);
		expect(decoded).toEqual(bashSpec);
	});

	test("rejects invalid specs and mutually exclusive inline vs out-of-band baseline fields", () => {
		expect(() =>
			validateRemoteRunSpec({
				version: 1,
				ompVersion: "18.17.0",
				id: "",
				index: 0,
				agent: sampleAgent,
				task: "work",
				repoKey: "repo",
				baseRef: "refs/omp/run/1",
				idempotent: false,
			}),
		).toThrow(/id/);

		expect(() =>
			validateRemoteRunSpec({
				version: 1,
				ompVersion: "18.17.0",
				id: "Agent1",
				index: 0,
				agent: sampleAgent,
				task: "work",
				repoKey: "repo",
				baseRef: "refs/omp/run/1",
				baselinePatch: "diff",
				baselinePatchPath: "/tmp/patch",
				idempotent: false,
			}),
		).toThrow(/both inline baselinePatch and out-of-band baselinePatchPath/);

		expect(() =>
			validateRemoteRunSpec({
				version: 1,
				ompVersion: "18.17.0",
				id: "Agent1",
				index: 0,
				agent: sampleAgent,
				task: "work",
				repoKey: "repo",
				baseRef: "refs/omp/run/1",
				baseline: { staged: "diff", unstaged: "", untrackedPatch: "" },
				baselinePatchPath: "/tmp/patch",
				idempotent: false,
			}),
		).toThrow(/both inline baseline and out-of-band baselinePatchPath/);
	});

	test("INLINE_PATCH_MAX_BYTES is 768 KiB", () => {
		expect(INLINE_PATCH_MAX_BYTES).toBe(768 * 1024);
	});
});
