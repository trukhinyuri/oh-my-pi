/**
 * Cost of one short local embedding with fastembed's fixed 512-token padding
 * versus padding each batch to its longest text
 * ({@link withBatchLongestPadding}), plus a parity check of the vectors.
 *
 * Run from the repo root (downloads the model into omp's shared fastembed cache
 * on first use): `bun packages/mnemopi/bench/embed-batch-padding.bench.ts`
 * `MNEMOPI_EMBEDDING_MODEL` selects another bundled model.
 */
import * as os from "node:os";
import { getFastembedCacheDir } from "@oh-my-pi/pi-utils";
import type * as Fastembed from "fastembed";
import { currentEmbeddingModel, fastembedModelName } from "../src/core/embeddings";
import { fastembedModelDir } from "../src/core/fastembed-model-cache";
import { type BatchLongestEmbedding, loadFastembed, withBatchLongestPadding } from "../src/core/fastembed-runtime";

const QUERIES = [
	"what did we decide about the embedding worker thread budget?",
	"where does the shared embedding server keep its socket?",
	"which memories were retained for this project yesterday?",
	"how is the recall block budgeted against the prompt?",
	"who owns the release claim for the current cut?",
];
const ITERATIONS = 20;
/**
 * Padding must not turn a vector; the attention mask keeps it out of pooling.
 * The quantized small models (`*-onnx-Q`) round differently over a shorter
 * sequence, which moves the cosine by about 1e-6 (0.999998949 measured for
 * bge-small-en-v1.5); the float32 e5-large model stays above 0.999999.
 */
const PARITY_COSINE_FLOOR = 0.99999;
/** A short query padded to 512 tokens costs at least this many times a batch-longest pass. */
const MIN_SPEEDUP = 2;

interface Measurement {
	label: string;
	wallMsPerQuery: number;
	cpuSecondsPerQuery: number;
	vectors: number[][];
}

async function embedOnce(model: BatchLongestEmbedding, text: string): Promise<number[]> {
	for await (const batch of model.embed([text])) {
		const vector = batch[0];
		if (vector !== undefined) return [...vector];
	}
	throw new Error(`embedding produced no vector for ${JSON.stringify(text)}`);
}

async function measure(label: string, model: BatchLongestEmbedding): Promise<Measurement> {
	for (const text of QUERIES) await embedOnce(model, text);
	const vectors: number[][] = [];
	const cpuBefore = process.cpuUsage();
	const wallBefore = Bun.nanoseconds();
	for (let i = 0; i < ITERATIONS; i += 1) {
		const text = QUERIES[i % QUERIES.length] ?? QUERIES[0];
		const vector = await embedOnce(model, text as string);
		if (i < QUERIES.length) vectors.push(vector);
	}
	const wallSeconds = (Bun.nanoseconds() - wallBefore) / 1e9;
	const cpu = process.cpuUsage(cpuBefore);
	return {
		label,
		wallMsPerQuery: (wallSeconds / ITERATIONS) * 1000,
		cpuSecondsPerQuery: (cpu.user + cpu.system) / 1e6 / ITERATIONS,
		vectors,
	};
}

// omp's own fastembed runtime (the copy the embed worker loads), so the bench
// measures the code path recall uses.
const fastembed = await loadFastembed();
const modelName = fastembedModelName(currentEmbeddingModel());
if (modelName === null) throw new Error(`no bundled fastembed model for ${currentEmbeddingModel()}`);
const cacheDir = getFastembedCacheDir();
const initOptions = {
	model: modelName as Fastembed.EmbeddingModel,
	cacheDir,
	showDownloadProgress: false,
};

const fixed = await measure("fixed 512-token padding", await fastembed.FlagEmbedding.init(initOptions));
const padded = await withBatchLongestPadding(
	await fastembed.FlagEmbedding.init(initOptions),
	fastembedModelDir(modelName, cacheDir),
);
const longest = await measure("batch-longest padding", padded);

let minCosine = 1;
for (const [index, vector] of fixed.vectors.entries()) {
	const other = longest.vectors[index] ?? [];
	let dot = 0;
	let leftNorm = 0;
	let rightNorm = 0;
	for (const [component, value] of vector.entries()) {
		const otherValue = other[component] ?? 0;
		dot += value * otherValue;
		leftNorm += value * value;
		rightNorm += otherValue * otherValue;
	}
	minCosine = Math.min(minCosine, dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm)));
}

const speedup = fixed.wallMsPerQuery / longest.wallMsPerQuery;
console.log(`model ${modelName} · ${os.availableParallelism()} available cores · ${ITERATIONS} queries each`);
console.table(
	[fixed, longest].map(row => ({
		padding: row.label,
		"wall ms/query": row.wallMsPerQuery.toFixed(1),
		"CPU s/query": row.cpuSecondsPerQuery.toFixed(3),
	})),
);
console.log(`wall per query: ${speedup.toFixed(1)}x faster · lowest cosine ${minCosine.toFixed(9)}`);
if (minCosine < PARITY_COSINE_FLOOR) {
	throw new Error(`batch-longest vectors turned: cosine ${minCosine.toFixed(9)}, below ${PARITY_COSINE_FLOOR}`);
}
if (speedup < MIN_SPEEDUP) {
	throw new Error(`batch-longest padding only ${speedup.toFixed(2)}x faster, below ${MIN_SPEEDUP}x`);
}
