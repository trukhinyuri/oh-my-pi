/**
 * Measures how long one recall holds the event loop on a real bank snapshot.
 * Usage: bun bench/recall-loop-block.ts <bank.db> [runs]
 * Prints per-run max loop gap (setInterval 1 ms probe) and wall time, then medians.
 */
import { setEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";

const dbPath = process.argv[2];
const runs = Number(process.argv[3] ?? 7);
if (!dbPath) throw new Error("usage: recall-loop-block.ts <bank.db> [runs]");
const model = process.env.MNEMOPI_EMBEDDING_MODEL ?? "intfloat/multilingual-e5-large";
const dim = Number(process.env.BENCH_DIM ?? 1024);
function vec(seed: number): number[] {
	let s = seed >>> 0;
	const out = new Array<number>(dim);
	for (let i = 0; i < dim; i++) {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		out[i] = s / 4294967296 - 0.5;
	}
	return out;
}
setEmbeddingProviderForTests({
	available: () => true,
	async *embed(texts: readonly string[]) {
		yield texts.map((_, i) => vec(i + texts.length * 31));
	},
});
const bank = process.env.BENCH_BANK ?? "trukhinyuri-39rxh7xrwhv1n";
const memory = new Mnemopi({
	dbPath,
	sessionId: bank,
	channelId: bank,
	embeddings: { model, provider: undefined },
	llm: false,
	reconcile: false,
	polyphonicRecall: true,
	enhancedRecall: true,
});
const queries = [
	"ceph backup capacity plan",
	"who owns the deploy pipeline",
	"matt weekly report risks",
	"omp memory recall stall",
	"jira ticket for vault access",
	"kubevirt migration phoenixnap",
	"slack thread reply draft",
	"gpu benchmark gb10",
	"coordinator inbox timeout",
	"budget approval process",
];
const gaps: number[] = [];
const walls: number[] = [];
for (let r = 0; r < runs; r++) {
	let last = performance.now();
	let maxGap = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		maxGap = Math.max(maxGap, now - last);
		last = now;
	}, 1);
	await Bun.sleep(5);
	last = performance.now();
	maxGap = 0;
	const t0 = performance.now();
	const results = await memory.recallEnhanced(queries[r % queries.length]!, 10, {
		includeFacts: true,
		channelId: bank,
		contentPreviewChars: 500,
		queryEmbedding: vec(1000 + r),
	});
	const wall = performance.now() - t0;
	const now = performance.now();
	maxGap = Math.max(maxGap, now - last);
	clearInterval(timer);
	gaps.push(maxGap);
	walls.push(wall);
	console.log(`run ${r}: maxLoopGapMs=${maxGap.toFixed(1)} wallMs=${wall.toFixed(1)} results=${results.length}`);
}
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const spread = (xs: number[]) => `${Math.min(...xs).toFixed(1)}..${Math.max(...xs).toFixed(1)}`;
console.log(
	JSON.stringify({
		medianMaxGapMs: +med(gaps).toFixed(1),
		gapRange: spread(gaps),
		medianWallMs: +med(walls).toFixed(1),
		wallRange: spread(walls),
	}),
);
memory.close();
