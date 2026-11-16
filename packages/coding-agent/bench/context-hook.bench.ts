/**
 * Benchmark: per-request cost of an extension `context` hook on a long session.
 *
 * Any extension with a `context` handler routes every provider request through
 * `ExtensionRunner.emitContext`. The runner must protect history from handlers
 * that mutate in place, and its result feeds identity-keyed caches downstream
 * (append-only digest memo, conversion and token-estimate caches). This bench
 * measures both halves on a synthetic transcript: the `emitContext` call itself,
 * and the `AppendOnlyContextManager.syncMessages` that follows it on the next
 * request, plus how many history messages keep their identity.
 *
 * Run: bun packages/coding-agent/bench/context-hook.bench.ts [messages=600] [kbPerToolResult=2]
 *      BENCH_SESSION=<copy of a session .jsonl> bun packages/coding-agent/bench/context-hook.bench.ts
 *      (the session file is opened read-mostly; pass a copy, never a live session)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AppendOnlyContextManager } from "@oh-my-pi/pi-agent-core/append-only-context";
import { ModelRegistry } from "../src/config/model-registry";
import { loadExtensions } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const messageCount = Number(process.argv[2] ?? 600);
const toolResultKb = Number(process.argv[3] ?? 2);
const rounds = 20;

using tempDir = TempDir.createSync("@context-hook-bench-");
const extensionPath = path.join(tempDir.path(), "noop-context.ts");
// The common production shape (e.g. a prelude rewriter): inspect every message, change nothing.
fs.writeFileSync(
	extensionPath,
	`export default function (pi) {
		pi.on("context", async event => {
			for (const message of event.messages) if (message.role === "custom" && message.customType === "never") return { messages: [] };
		});
	}\n`,
);
const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
const modelRegistry = new ModelRegistry(authStorage);
const loaded = await loadExtensions([extensionPath], tempDir.path());
const runner = new ExtensionRunner(
	loaded.extensions,
	loaded.runtime,
	tempDir.path(),
	SessionManager.inMemory(),
	modelRegistry,
);

const filler = "lorem ipsum dolor sit amet, consectetur adipiscing elit ".repeat(Math.ceil((toolResultKb * 1024) / 56));
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const messages: AgentMessage[] = [];
for (let i = 0; messages.length < messageCount; i++) {
	messages.push({ role: "user", content: `request ${i}: ${filler.slice(0, 200)}`, timestamp: i } as AgentMessage);
	messages.push({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `plan ${i} ${filler.slice(0, 400)}`, thinkingSignature: "sig".repeat(100) },
			{ type: "text", text: `answer ${i} ${filler.slice(0, 600)}` },
			{ type: "toolCall", id: `call_${i}`, name: "read", arguments: { path: `/repo/file-${i}.ts` } },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus",
		usage,
		stopReason: "toolUse",
		timestamp: i,
	} as AgentMessage);
	messages.push({
		role: "toolResult",
		toolCallId: `call_${i}`,
		toolName: "read",
		content: [{ type: "text", text: filler }],
		isError: false,
		timestamp: i,
	} as AgentMessage);
}
messages.length = messageCount;
if (process.env.BENCH_SESSION) {
	const session = await SessionManager.open(process.env.BENCH_SESSION, tempDir.path(), undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	messages.splice(0, messages.length, ...session.buildSessionContext().messages);
}
const bytes = JSON.stringify(messages).length;

const ctxManager = new AppendOnlyContextManager();
// Prime the runner and the digest log the way the first request of a resumed session does.
ctxManager.syncMessages(await runner.emitContext(messages));
let emitMs = 0;
let syncMs = 0;
let preserved = 0;
for (let r = 0; r < rounds; r++) {
	const t0 = Bun.nanoseconds();
	const next = await runner.emitContext(messages);
	const t1 = Bun.nanoseconds();
	ctxManager.syncMessages(next);
	const t2 = Bun.nanoseconds();
	emitMs += (t1 - t0) / 1e6;
	syncMs += (t2 - t1) / 1e6;
	preserved = next.filter((message, index) => message === messages[index]).length;
}
console.log(
	JSON.stringify({
		messages: messages.length,
		contextBytes: bytes,
		emitContextMsPerRequest: +(emitMs / rounds).toFixed(2),
		syncMessagesMsPerRequest: +(syncMs / rounds).toFixed(2),
		historyIdentityPreserved: `${preserved}/${messages.length}`,
	}),
);
authStorage.close();
