import { describe, expect, it } from "bun:test";
import { resetEmbeddingProviderForTests, setEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { matchesWordForm, wordFormNeighbors } from "@oh-my-pi/pi-mnemopi/util/regex";
import { TempDir } from "@oh-my-pi/pi-utils";
import golden from "./fixtures/recall-golden.json";
import { type GoldenCase, runRecallGoldenScenario } from "./helpers/recall-golden-scenario";

/**
 * Contract: recall ranks exactly as the pinned golden rankings while doing less work. A live
 * session froze for 8 s (`ui.loop-blocked phase=mnemopi.recall`) because coverage
 * diversification re-tokenized every pool row on every pick and keyword relevance tested
 * every content token with `matchesWordForm` for each unmatched query word; both now
 * compute the same values from each row's tokens counted once and from a set lookup of
 * the forms `matchesWordForm` accepts. Later off-loop work (paged candidate reads, sliced
 * scoring, the paged vector voice) must leave every ranking byte-identical too.
 *
 * The fixture pins omp-ng's scoring, not upstream's (base commit 2be9227497); see
 * helpers/recall-golden-scenario.ts for the comparison that kept it.
 */

/** Deterministic PRNG (mulberry32) so a failure reproduces. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("wordFormNeighbors", () => {
	it("lists exactly the tokens matchesWordForm accepts", () => {
		const random = rng(7);
		const alphabet = "eysdingortmai";
		const words = new Set<string>(["cache", "caching", "story", "stories", "deploy", "deployment", "facts", "fact"]);
		while (words.size < 600) {
			const length = 1 + Math.floor(random() * 9);
			let word = "";
			for (let i = 0; i < length; i += 1) word += alphabet[Math.floor(random() * alphabet.length)];
			words.add(word);
			// Inflected and stem-replaced forms, so the pairs include many real matches.
			const ending = ["s", "es", "ed", "ing", "ment", "ion", "ies"][Math.floor(random() * 7)] ?? "s";
			words.add(word + ending);
			words.add(word.slice(0, -1) + ending);
		}
		const all = [...words];
		const mismatches: string[] = [];
		let matches = 0;
		for (const word of all) {
			const neighbors = new Set(wordFormNeighbors(word));
			for (const other of all) {
				const expected = matchesWordForm(word, other);
				if (expected) matches += 1;
				if (neighbors.has(other) !== expected) mismatches.push(`${word}/${other}: expected ${expected}`);
			}
		}
		expect(mismatches).toEqual([]);
		expect(matches).toBeGreaterThan(100);
	});

	it("lists only tokens matchesWordForm accepts, never of the same length, for every string up to length 6 over the ending letters", () => {
		// All 1,948,717 strings of up to six of the letters the endings use: each listed form is
		// a word form, so a lookup never finds a token the content scan would have rejected.
		const letters = "edsingyrmto";
		let frontier = [""];
		let checked = 0;
		for (let length = 0; length <= 6; length += 1) {
			for (const word of frontier) {
				for (const neighbor of wordFormNeighbors(word)) {
					if (neighbor.length === word.length || !matchesWordForm(word, neighbor)) {
						throw new Error(`${word}/${neighbor} listed but not a word form`);
					}
					checked += 1;
				}
			}
			const next: string[] = [];
			for (const prefix of frontier) for (const letter of letters) next.push(prefix + letter);
			frontier = next;
		}
		expect(checked).toBeGreaterThan(1_000_000);
	}, 120_000);

	it("resolves partial word-form matches via neighbor set lookup faster than scanning a large token vocabulary", () => {
		const vocab: string[] = [];
		for (let i = 0; i < 12_000; i += 1) {
			vocab.push(`unrelatedtoken${i}s`, `unrelatedtoken${i}ing`, `unrelatedtoken${i}ed`);
		}
		vocab.push("deployments", "caching", "stories", "configured");
		const tokenSet = new Set(vocab);
		const queries = [
			"deploy",
			"cache",
			"story",
			"configure",
			"missingalpha",
			"missingbeta",
			"missinggamma",
			"missingdelta",
		];

		const tLookupStart = performance.now();
		let lookupHits = 0;
		for (let iter = 0; iter < 50; iter += 1) {
			for (const q of queries) {
				if (wordFormNeighbors(q).some(neighbor => tokenSet.has(neighbor))) {
					lookupHits += 1;
				}
			}
		}
		const lookupMs = performance.now() - tLookupStart;

		const tScanStart = performance.now();
		let scanHits = 0;
		for (let iter = 0; iter < 50; iter += 1) {
			for (const q of queries) {
				if (vocab.some(tok => tok.length !== q.length && matchesWordForm(q, tok))) {
					scanHits += 1;
				}
			}
		}
		const scanMs = performance.now() - tScanStart;

		expect(lookupHits).toBe(scanHits);
		expect(lookupHits).toBe(50 * 4);
		expect(lookupMs * 5).toBeLessThan(scanMs);
	});
});

describe("recall rankings", () => {
	it("rank exactly as the pinned golden rankings, recall counts included", async () => {
		const root = TempDir.createSync("@mnemopi-recall-golden-");
		try {
			const cases = await runRecallGoldenScenario(
				{ Mnemopi, setEmbeddingProviderForTests, resetEmbeddingProviderForTests },
				root.path(),
			);
			expect(cases).toEqual(golden as GoldenCase[]);
		} finally {
			await root.remove();
		}
	}, 120_000);
});
