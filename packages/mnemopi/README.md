# @oh-my-pi/pi-mnemopi

Local SQLite memory engine for omp agents.

This package is the Bun/TypeScript port of the Mnemosyne memory engine. It provides:

- `Mnemopi`, a small facade for remember/recall/stats/sleep workflows.
- `BeamMemory`, the lower-level working/episodic memory engine.
- MCP tool definitions and a dispatcher for host integrations.
- Optional local ONNX embeddings through `fastembed` and optional OpenAI-compatible embedding/LLM endpoints.

The package does not bundle or download a local GGUF LLM. LLM paths are host-backend or OpenAI-compatible remote only; when no LLM is configured, deterministic heuristic paths are used.

## Basic use

```ts
import { Mnemopi } from "@oh-my-pi/pi-mnemopi";

const memory = new Mnemopi({ dbPath: "./mnemopi.db", bank: "project" });
const id = await memory.remember("The deployment target is stable-cluster.", {
	source: "notes",
	importance: 0.8,
	veracity: "true",
});

const results = await memory.recall("deployment target", 5);
console.log(id, results[0]?.content);

memory.close();
```

Lexical recall matches whole tokens, declared synonyms, underscore-separated identifier parts, and other forms of a word of at least four characters: the word plus `s`, `es`, `d`, `ed`, `ing`, `er`, `ers`, `ment` or `ments`, a final `e` replaced by `ing`/`ion`/`ions`, or a final `y` replaced by `ies`/`ied`. `backup` matches `backups`, `facts` matches `fact` and `caching` matches `cache`, but `1Password` does not match `pass` or `word`, and `redis` does not match `redistribution`.

Await the `Mnemopi` facade's writes (`remember`, `update`, `forget`, `invalidate`, scratchpad writes/clear and their aliases), recall, and consolidation (`sleep`, `sleepAllSessions`, `consolidate`) before using their results. Per-database FIFO serialization prevents an interleaved retain from TTL-trimming rows during consolidation preparation. Cooperating processes acquire an abortable OS-backed advisory lease; this is exclusion, not a global chronological invocation order. Raw `BeamMemory`/SQLite users do not participate in that lease. Current text is checked before reusing prepared lexical features, and graph writes remain transactional.

Content deduplication reuses an existing row when metadata is omitted or its serialized metadata matches. Different supplied metadata is a distinct retained record, so repeated transcript text cannot discard a newer cursor or overwrite another session's provenance. In Beam-backed graphs, gist/fact enrichment does not keep a deleted source identity alive; standalone gist-only graphs still work without Beam tables.

`close()` rejects this owner's queued/preparing operations without cancelling a sibling's work. It defers physical connection close until its already-started operations settle. A successful write acknowledgement means the awaited write committed; closing a queued write does not acknowledge it. Normal lifecycle code drains owned extraction work before close. Bounded teardown calls `cancelPendingOperations()` before releasing its embedding lease, then closes handles after its own work settles; it never waits for another owner's queue.

Recall cancellation travels through scoped/remote aliases to scoring and query embeddings. A cancelled continuation does not start inference after shared model initialization or publish a query cache entry. Shared initialization and already-started provider work are not forcibly stopped on behalf of one owner; sibling owners remain independent.

The same owner signal is attached to Beam's background retention, batch, update, consolidation and startup-reconciliation embeddings. Cancellation is checked after shared initialization and before inference/cache publication or vector persistence; late fact extraction cannot publish into an owner's borrowed connection. Existing committed memory/enrichment remains intact. `flushExtractions()` after cancellation drains those tasks, but does not promise that cancelled vectors were persisted; a fresh owner's normal reconciliation rebuilds missing vectors. Standalone `BeamMemory` accepts an optional `ownerSignal`; omitting it preserves its existing standalone lifetime.

No SQLite transaction is held across lexical preparation awaits. Use the synchronous lower-level `BeamMemory` primitives inside caller-owned SQLite transactions; do not put async facade calls in a synchronous transaction callback.

Preparation temporarily retains the corpus texts and token sets until the operation's synchronous commit finishes. Large individual SQLite queries, explicit caller-owned transactions and very large consolidation batches can still block the event loop; yielding is not a hard per-operation latency guarantee.

## Configuration

`Mnemopi` accepts LLM and embedding options directly. `MNEMOPI_*` environment variables remain fallbacks/defaults when the matching constructor option is omitted.

```ts
import { Mnemopi } from "@oh-my-pi/pi-mnemopi";
import type { Model } from "@oh-my-pi/pi-ai";

const ftsOnly = new Mnemopi({ noEmbeddings: true });

const remoteEmbeddings = new Mnemopi({
	embeddingModel: "text-embedding-3-small",
	embeddingApiUrl: "https://api.openai.com/v1",
	embeddingApiKey: process.env.OPENAI_API_KEY,
});

const remoteLlm = new Mnemopi({
	llm: {
		baseUrl: "https://api.openai.com/v1",
		apiKey: process.env.OPENAI_API_KEY,
		model: "gpt-4.1-mini",
	},
	// Equivalent aliases: llmBaseUrl, llmApiKey, llmModel.
});

declare const smolModel: Model;
const piAiLlm = new Mnemopi({ llm: smolModel });
const dynamicLlm = new Mnemopi({
	llm: async (prompt, opts) => {
		const token = await getFreshOauthToken();
		return await completeWithPiAi(prompt, {
			token,
			maxTokens: opts?.maxTokens,
			temperature: opts?.temperature,
		});
	},
});
```

### Banks and host scoping

`Mnemopi` itself exposes banks directly through constructor options such as `bank`; it does not hard-code coding-agent project scoping.

The omp coding-agent wrapper adds `mnemopi.scoping` on top of those constructor options:

- `global`: one shared bank
- `per-project`: isolated project memory
- `per-project-tagged`: project-local writes plus global recall visibility

In `per-project-tagged`, the wrapper is responsible for combining project-local retention with global recall visibility. The package still just exposes banks plus constructor-level LLM and embedding options.

Common environment fallbacks:

- `MNEMOPI_DATA_DIR` / `MNEMOPI_DB_PATH`: default storage location.
- `MNEMOPI_DB_PAGE_SIZE`: optional SQLite page size for new file-backed databases; use a valid power of two from 512 to 65536 or `os` to request the detected system page size. Unset preserves SQLite's default.
- `MNEMOPI_NO_EMBEDDINGS=1`: force FTS-only recall.
- `MNEMOPI_EMBEDDING_MODEL`: defaults to `BAAI/bge-small-en-v1.5`.
- `MNEMOPI_EMBEDDING_API_URL` and `MNEMOPI_EMBEDDING_API_KEY`: OpenAI-compatible embedding endpoint.
- `MNEMOPI_EMBEDDING_BATCH_SIZE`: texts per embedding API request, default `64`. Larger inputs are split into several requests. Set it lower for a provider with a smaller per-request limit, for example `10` for DashScope.
- `MNEMOPI_LLM_ENABLED=1`, `MNEMOPI_LLM_BASE_URL`, `MNEMOPI_LLM_API_KEY`, `MNEMOPI_LLM_MODEL`: OpenAI-compatible LLM endpoint.

Local embeddings use the `fastembed` npm package. Its default `BGESmallENV15` model is 384-dimensional and uses the package's CLS pooling plus vector normalization path. Local GGUF LLMs are not available in this package.

## Commands

```sh
mnemopi remember "Use stable-cluster for production deploys"
mnemopi recall "production deploy target"
mnemopi stats
mnemopi sleep
```

## Tests

```sh
bun --cwd packages/mnemopi test
bun --cwd packages/mnemopi run check
```
