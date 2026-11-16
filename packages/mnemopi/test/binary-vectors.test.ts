import { describe, expect, it } from "bun:test";

import {
	__setBinaryVectorNativeBindingsForTests,
	BinaryVectorStore,
	canUseNativeBinaryDistances,
	canUseNativeHamming,
	cosineSimilarity,
	FastBinarySearch,
	getVecType,
	hammingDistance,
	informationTheoreticScore,
	maximallyInformativeBinarization,
	quantizeInt8,
} from "@oh-my-pi/pi-mnemopi/core/binary-vectors";

describe("binary vector helpers", () => {
	it("packs positive signs into Moorcheh MIB bit vectors", () => {
		const binary = maximallyInformativeBinarization([1, -1, 0, 2, -2, 0.1, -0.1, 3, -1, 1]);

		expect(Array.from(binary)).toEqual([0b10010101, 0b01000000]);
	});

	it("quantizes unit float vectors to signed int8", () => {
		const quantized = quantizeInt8([-2, -1, -0.5, 0, 0.5, 1, 2, Number.NaN]);

		expect(Array.from(quantized)).toEqual([-127, -127, -64, 0, 64, 127, 127, 0]);
	});

	it("computes Hamming distance and information-theoretic score", () => {
		const left = new Uint8Array([0b10100000, 0b11110000]);
		const right = new Uint8Array([0b00110000, 0b11000000]);

		expect(hammingDistance(left, right)).toBe(4);
		expect(informationTheoreticScore(4, 16)).toBe(0.75);
	});

	it("computes cosine similarity with zero-vector fallback", () => {
		expect(cosineSimilarity([1, 0], [1, 0])).toBe(1);
		expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
		expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
		expect(cosineSimilarity([1, 1], [1, 1])).toBeCloseTo(1, 12);
		expect(cosineSimilarity([1], [1, 1])).toBeCloseTo(Math.SQRT1_2, 12);
		expect(cosineSimilarity([Number.NaN, 1], [1, 0])).toBe(0);
	});

	it("normalizes MNEMOPI_VEC_TYPE with Python-compatible fallback", () => {
		expect(getVecType({ MNEMOPI_VEC_TYPE: "bit" })).toBe("bit");
		expect(getVecType({ MNEMOPI_VEC_TYPE: "int8" })).toBe("int8");
		expect(getVecType({ MNEMOPI_VEC_TYPE: "float32" })).toBe("float32");
		expect(getVecType({ MNEMOPI_VEC_TYPE: "bogus" })).toBe("float32");
		expect(getVecType({})).toBe("int8");
	});
});

describe("BinaryVectorStore", () => {
	it("stores, searches, deletes, and reports compact binary vectors", () => {
		const store = new BinaryVectorStore({ dbPath: ":memory:" });
		try {
			store.storeVector("same", [1, -1, 1, -1]);
			store.storeVector("opposite", [-1, 1, -1, 1]);
			store.storeVector("near", [1, -1, -1, -1]);

			const results = store.search([1, -1, 1, -1], 3);

			expect(results[0]).toMatchObject({ memory_id: "same", distance: 0, score: 1 });
			expect(results[1]?.memory_id).toBe("near");
			expect(results[1]?.distance).toBe(1);
			expect(results[2]?.memory_id).toBe("opposite");
			expect(results[2]?.distance).toBe(4);
			expect(results[2]?.score).toBeCloseTo(0, 12);

			const stats = store.getStats();
			expect(stats.total_vectors).toBe(3);
			expect(stats.avg_bytes_per_vector).toBe(1);
			expect(stats.max_bytes).toBe(1);
			expect(stats.min_bytes).toBe(1);

			store.deleteVector("near");
			expect(store.search([1, -1, 1, -1], 10).map(row => row.memory_id)).toEqual(["same", "opposite"]);
		} finally {
			store.close();
		}
	});

	it("returns exact Hamming distances for banks larger than one native call", () => {
		// The native scan runs sequentially below its parallel gate (by bytes, crates/pi-natives
		// vectors.rs) and in row chunks above it; every row must keep its own distance.
		let state = 12345;
		const byte = () => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state >>> 24;
		};
		const vectors = new Map<string, Uint8Array>();
		for (let i = 0; i < 1200; i++) vectors.set(`m${i}`, Uint8Array.from({ length: 128 }, byte));
		const query = Uint8Array.from({ length: 128 }, byte);
		const results = new FastBinarySearch(vectors).search(query, 1200);
		expect(results).toHaveLength(1200);
		for (const result of results) {
			expect(result.distance).toBe(hammingDistance(query, vectors.get(result.memory_id)!));
		}
	});

	it("searches preloaded binary vectors with FastBinarySearch", () => {
		const query = maximallyInformativeBinarization([1, -1, 1, -1]);
		const search = new FastBinarySearch({
			same: maximallyInformativeBinarization([1, -1, 1, -1]),
			far: maximallyInformativeBinarization([-1, 1, -1, 1]),
		});

		expect(search.search(query, 2).map(row => row.memory_id)).toEqual(["same", "far"]);
	});

	it("catches a throwing Missing native export stub once, caches false, and falls back to pure-TS", () => {
		let hammingCalls = 0;
		let batchCalls = 0;
		__setBinaryVectorNativeBindingsForTests({
			hammingDistanceBits: () => {
				hammingCalls += 1;
				throw new Error("Missing native export: hammingDistanceBits");
			},
			binaryVectorDistances: () => {
				batchCalls += 1;
				throw new Error("Missing native export: binaryVectorDistances");
			},
		});
		try {
			expect(canUseNativeHamming()).toBe(false);
			expect(canUseNativeHamming()).toBe(false);
			expect(hammingCalls).toBe(1);

			expect(canUseNativeBinaryDistances()).toBe(false);
			expect(canUseNativeBinaryDistances()).toBe(false);
			expect(batchCalls).toBe(1);

			const left = new Uint8Array([0b10100000, 0b11110000]);
			const right = new Uint8Array([0b00110000, 0b11000000]);
			expect(hammingDistance(left, right)).toBe(4);
			expect(hammingCalls).toBe(1);

			const store = new BinaryVectorStore({ dbPath: ":memory:" });
			try {
				store.storeVector("same", [1, -1, 1, -1]);
				store.storeVector("opposite", [-1, 1, -1, 1]);
				const hits = store.search([1, -1, 1, -1], 2);
				expect(hits.map(row => ({ id: row.memory_id, distance: row.distance }))).toEqual([
					{ id: "same", distance: 0 },
					{ id: "opposite", distance: 4 },
				]);
			} finally {
				store.close();
			}

			const query = maximallyInformativeBinarization([1, -1, 1, -1]);
			const fast = new FastBinarySearch({
				same: maximallyInformativeBinarization([1, -1, 1, -1]),
				far: maximallyInformativeBinarization([-1, 1, -1, 1]),
			});
			expect(fast.search(query, 2).map(row => ({ id: row.memory_id, distance: row.distance }))).toEqual([
				{ id: "same", distance: 0 },
				{ id: "far", distance: 4 },
			]);
			expect(hammingCalls).toBe(1);
			expect(batchCalls).toBe(1);
		} finally {
			__setBinaryVectorNativeBindingsForTests(null);
		}
	});

	it("dispatches hammingDistance, BinaryVectorStore.search, and FastBinarySearch.search through working native bindings", () => {
		let hammingCalls = 0;
		let hammingDimCalls = 0;
		let batchCalls = 0;
		let lastMatrixLen = 0;
		let lastStride = 0;
		let lastCount = 0;
		__setBinaryVectorNativeBindingsForTests({
			hammingDistanceBits: (a, b, dimBits) => {
				hammingCalls += 1;
				if (dimBits !== undefined && dimBits !== null) hammingDimCalls += 1;
				let dist = 0;
				const limit = dimBits !== undefined && dimBits !== null ? dimBits >> 3 : Math.min(a.length, b.length);
				for (let i = 0; i < limit; i++) {
					let x = (a[i] ?? 0) ^ (b[i] ?? 0);
					while (x) {
						x &= x - 1;
						dist++;
					}
				}
				if (dimBits !== undefined && dimBits !== null && (dimBits & 7) !== 0) {
					const rem = dimBits & 7;
					const mask = ((0xff << (8 - rem)) & 0xff) >>> 0;
					let x = ((a[limit] ?? 0) ^ (b[limit] ?? 0)) & mask;
					while (x) {
						x &= x - 1;
						dist++;
					}
				}
				return dist;
			},
			binaryVectorDistances: (query, matrix, stride, count) => {
				batchCalls += 1;
				lastMatrixLen = matrix.length;
				lastStride = stride;
				lastCount = count;
				const out = new Uint32Array(count);
				for (let r = 0; r < count; r++) {
					let dist = 0;
					for (let i = 0; i < stride; i++) {
						let x = (query[i] ?? 0) ^ (matrix[r * stride + i] ?? 0);
						while (x) {
							x &= x - 1;
							dist++;
						}
					}
					out[r] = dist;
				}
				return out;
			},
		});
		try {
			expect(canUseNativeHamming()).toBe(true);
			expect(canUseNativeBinaryDistances()).toBe(true);

			const callsBefore = hammingCalls;
			expect(hammingDistance(new Uint8Array([0b10100000]), new Uint8Array([0b00110000]))).toBe(2);
			expect(hammingCalls).toBe(callsBefore + 1);

			const store = new BinaryVectorStore({ dbPath: ":memory:" });
			try {
				store.storeVector("a", [1, -1, 1, -1]);
				store.storeVector("b", [-1, 1, -1, 1]);
				const hits = store.search([1, -1, 1, -1], 2);
				expect(hits.map(row => ({ id: row.memory_id, distance: row.distance }))).toEqual([
					{ id: "a", distance: 0 },
					{ id: "b", distance: 4 },
				]);
				expect(hammingDimCalls).toBeGreaterThanOrEqual(2);
			} finally {
				store.close();
			}

			const batchBefore = batchCalls;
			const hammingBeforeFast = hammingCalls;
			const q = new Uint8Array([0xff, 0x00]);
			const fast = new FastBinarySearch({
				exact: new Uint8Array([0xff, 0x00]),
				one: new Uint8Array([0xfe, 0x00]),
				inv: new Uint8Array([0x00, 0xff]),
			});
			expect(fast.search(q, 3).map(row => ({ id: row.memory_id, distance: row.distance }))).toEqual([
				{ id: "exact", distance: 0 },
				{ id: "one", distance: 1 },
				{ id: "inv", distance: 16 },
			]);
			expect(batchCalls).toBe(batchBefore + 1);
			expect(hammingCalls).toBe(hammingBeforeFast);
			expect({ lastMatrixLen, lastStride, lastCount }).toEqual({ lastMatrixLen: 6, lastStride: 2, lastCount: 3 });
		} finally {
			__setBinaryVectorNativeBindingsForTests(null);
		}
	});
});
