//! Batch numeric vector kernels for mnemopi recall paths.
//!
//! Every export processes an entire candidate batch per N-API crossing so the
//! crossing cost is amortized over the whole recall operation. Semantics
//! mirror the TypeScript reference implementations in
//! `packages/mnemopi/src/core` exactly — same accumulation order, same
//! non-finite handling, same tie-breaking — so float scores are
//! bit-identical to the TS versions and integer results are exactly equal.

use std::collections::HashMap;

use napi::{
	Error, JsString, Result, Status,
	bindgen_prelude::{Array, Float32Array, Float64Array, Uint8Array, Uint32Array},
};
use napi_derive::napi;
use rayon::prelude::*;

use crate::js;

fn invalid<T>(message: &str) -> Result<T> {
	Err(Error::new(Status::InvalidArg, message))
}

#[inline]
const fn finite_or_zero(value: f64) -> f64 {
	if value.is_finite() { value } else { 0.0 }
}

/// Cosine similarity with the exact semantics of mnemopi's TS
/// `cosineSimilarity`: iterate `max(len_a, len_b)` elements, treat missing
/// and non-finite entries as `0`, return `0` when either norm is zero.
///
/// Splitting the shared prefix from the tails preserves bit-exactness: tail
/// terms of the shorter side only ever add `±0.0` to `dot` and `+0.0` to its
/// own norm, in the same index order as the TS loop.
#[cfg(test)]
#[inline]
#[allow(
	clippy::suboptimal_flops,
	reason = "mul_add rounds differently; bit-exact with the TS loops is the contract"
)]
fn cosine_one(a: &[f64], b: &[f64]) -> f64 {
	if a.is_empty() && b.is_empty() {
		return 0.0;
	}
	let shared = a.len().min(b.len());
	let mut dot = 0.0f64;
	let mut norm_a = 0.0f64;
	let mut norm_b = 0.0f64;
	for i in 0..shared {
		let av = finite_or_zero(a[i]);
		let bv = finite_or_zero(b[i]);
		dot += av * bv;
		norm_a += av * av;
		norm_b += bv * bv;
	}
	for &raw in &a[shared..] {
		let av = finite_or_zero(raw);
		norm_a += av * av;
	}
	for &raw in &b[shared..] {
		let bv = finite_or_zero(raw);
		norm_b += bv * bv;
	}
	if norm_a == 0.0 || norm_b == 0.0 {
		return 0.0;
	}
	dot / (norm_a.sqrt() * norm_b.sqrt())
}

#[allow(
	clippy::suboptimal_flops,
	reason = "mul_add rounds differently; bit-exact with the TS loops is the contract"
)]
fn cosine_similarity_pairs_core(
	data: &[f64],
	count: usize,
	dim: usize,
	threshold: f64,
) -> Vec<u32> {
	if count < 2 {
		return Vec::new();
	}
	// Pre-sanitize non-finite values to 0.0 and precompute per-row L2 norms in
	// O(N * D) time using the exact left-to-right accumulation order of
	// `cosine_one`.
	let sanitized: Vec<f64> = data.iter().map(|&v| finite_or_zero(v)).collect();
	let mut norms: Vec<f64> = Vec::with_capacity(count);
	for i in 0..count {
		let row = &sanitized[i * dim..(i + 1) * dim];
		let mut norm_sq = 0.0f64;
		for &v in row {
			norm_sq += v * v;
		}
		norms.push(norm_sq.sqrt());
	}

	let zero_meets_threshold = 0.0f64 >= threshold;
	let row_pairs = |i: usize| -> Vec<u32> {
		let norm_i = norms[i];
		if norm_i == 0.0 {
			if !zero_meets_threshold {
				return Vec::new();
			}
			let mut out = Vec::with_capacity((count - i - 1) * 2);
			for j in (i + 1)..count {
				out.push(i as u32);
				out.push(j as u32);
			}
			return out;
		}
		let left = &sanitized[i * dim..(i + 1) * dim];
		let mut out = Vec::new();
		for (j, &norm_j) in norms.iter().enumerate().skip(i + 1) {
			let sim = if norm_j == 0.0 {
				0.0
			} else {
				let right = &sanitized[j * dim..(j + 1) * dim];
				let mut dot = 0.0f64;
				for (&lv, &rv) in left.iter().zip(right.iter()) {
					dot += lv * rv;
				}
				dot / (norm_i * norm_j)
			};
			if sim >= threshold {
				out.push(i as u32);
				out.push(j as u32);
			}
		}
		out
	};

	if count >= 64 {
		let per_row: Vec<Vec<u32>> = (0..count).into_par_iter().map(row_pairs).collect();
		let total_len: usize = per_row.iter().map(Vec::len).sum();
		let mut pairs = Vec::with_capacity(total_len);
		for mut row_out in per_row {
			pairs.append(&mut row_out);
		}
		pairs
	} else {
		let mut pairs = Vec::new();
		for i in 0..count {
			pairs.extend(row_pairs(i));
		}
		pairs
	}
}

/// All pairs `(i, j)` with `i < j` whose cosine similarity meets `threshold`.
///
/// `vectors` is `count` vectors flattened row-major at `dim` `f64` elements
/// per row (zero-padded, which matches the TS `?? 0` missing-element
/// semantics), so the similarity is bit-identical to the TS pairwise loop in
/// `clusterBySimilarity`. Returns pairs flattened as `[i0, j0, i1, j1, ...]`
/// in the same `(i, j)` visit order as the TS nested loop.
#[napi]
pub fn cosine_similarity_pairs(
	vectors: Float64Array,
	count: u32,
	dim: u32,
	threshold: f64,
) -> Result<Uint32Array> {
	let count = count as usize;
	let dim = dim as usize;
	let data: &[f64] = &vectors;
	if data.len() != count * dim {
		return invalid("vectors length must equal count * dim");
	}
	Ok(Uint32Array::new(cosine_similarity_pairs_core(data, count, dim, threshold)))
}

/// Top-k rows of a normalized vector matrix ranked by dot product with a
/// normalized query.
#[napi(object)]
pub struct VectorTopK {
	/// Row indices of the selected hits, best score first.
	pub indices: Uint32Array,
	/// Scores aligned with `indices`.
	pub scores:  Float64Array,
}

/// Strict total-order comparator matching JS `(a, b) => b.score - a.score`
/// under a stable sort: descending by score, ascending by row index on ties
/// (including `±0.0`).
#[inline]
fn cmp_score_row(a: &(f64, u32), b: &(f64, u32)) -> core::cmp::Ordering {
	let diff = b.0 - a.0;
	if diff > 0.0 {
		core::cmp::Ordering::Greater
	} else if diff < 0.0 {
		core::cmp::Ordering::Less
	} else {
		a.1.cmp(&b.1)
	}
}

#[allow(
	clippy::suboptimal_flops,
	reason = "mul_add rounds differently; bit-exact with the TS loops is the contract"
)]
fn vector_index_top_k_core(
	data: &[f32],
	dims: usize,
	q: &[f64],
	limit: usize,
) -> (Vec<u32>, Vec<f64>) {
	let count = data.len() / dims;
	let mut norm_sq = 0.0f64;
	for &value in q {
		norm_sq += value * value;
	}
	let norm = norm_sq.sqrt();
	// Hoisting the per-column division out of the row loop is bitwise
	// identical to the TS per-row `query[col] / queryNorm`.
	let query_dims = q.len().min(dims);
	let normalized: Vec<f64> = q[..query_dims].iter().map(|&v| v / norm).collect();

	let score_row = |row: usize| -> (f64, u32) {
		let base = row * dims;
		let mut score = 0.0f64;
		for (col, &qv) in normalized.iter().enumerate() {
			score += f64::from(data[base + col]) * qv;
		}
		(score, row as u32)
	};

	let mut order: Vec<(f64, u32)> = if count >= 256 {
		(0..count).into_par_iter().map(score_row).collect()
	} else {
		(0..count).map(score_row).collect()
	};

	let take = limit.min(order.len());
	if take == 0 {
		order.clear();
	} else if take * 2 < order.len() {
		order.select_nth_unstable_by(take - 1, cmp_score_row);
		order.truncate(take);
		order.sort_unstable_by(cmp_score_row);
	} else {
		order.sort_unstable_by(cmp_score_row);
		order.truncate(take);
	}

	let (scores, indices): (Vec<f64>, Vec<u32>) = order.into_iter().unzip();
	(indices, scores)
}

/// Score every row of a normalized `f32` matrix against `query` and return
/// the top `limit` rows.
///
/// Mirrors the TS `searchExactVectorIndex` loop bit-exactly: the query is
/// normalized by the L2 norm of its *full* length, each row score sums
/// `matrix[row][col] * (query[col] / norm)` over
/// `min(query.len, dimensions)` columns in column order. Ranking matches the
/// TS stable sort: score descending, lower row index first on exact ties
/// (`-0.0` and `+0.0` compare equal). Callers are expected to enforce the TS
/// guards first (finite query with a positive norm, non-empty matrix).
#[napi]
pub fn vector_index_top_k(
	matrix: Float32Array,
	dimensions: u32,
	query: Float64Array,
	limit: u32,
) -> Result<VectorTopK> {
	let dims = dimensions as usize;
	let data: &[f32] = &matrix;
	if dims == 0 || !data.len().is_multiple_of(dims) {
		return invalid("matrix length must be a positive multiple of dimensions");
	}
	let (indices, scores) = vector_index_top_k_core(data, dims, &query, limit as usize);
	Ok(VectorTopK { indices: Uint32Array::new(indices), scores: Float64Array::new(scores) })
}

/// ECMA-262 `\s` (`WhiteSpace` ∪ `LineTerminator`), which differs from Rust's
/// `char::is_whitespace` (JS additionally includes U+FEFF).
#[inline]
const fn is_js_whitespace(c: char) -> bool {
	matches!(
		c,
		'\u{0009}'
			| '\u{000a}'
			| '\u{000b}'
			| '\u{000c}'
			| '\u{000d}'
			| '\u{0020}'
			| '\u{00a0}'
			| '\u{1680}'
			| '\u{2000}'
			..='\u{200a}'
				| '\u{2028}'
				| '\u{2029}'
				| '\u{202f}'
				| '\u{205f}'
				| '\u{3000}'
				| '\u{feff}'
	)
}

/// Lowercased word set per the TS `jaccardSimilarity` tokenizer:
/// `text.toLowerCase().split(/\s+/).filter(Boolean)` into a `Set`.
/// Returned sorted and deduplicated for merge-based intersection counting.
fn word_set(text: &str) -> Vec<Box<str>> {
	let lower = text.to_lowercase();
	let mut words: Vec<&str> = lower
		.split(is_js_whitespace)
		.filter(|w| !w.is_empty())
		.collect();
	words.sort_unstable();
	words.dedup();
	// Only distinct words need owned storage after `lower` is dropped.
	words.into_iter().map(Box::from).collect()
}

/// Jaccard similarity of two sorted, deduplicated word sets. Matches the TS
/// `jaccardSimilarity`: `0` when either set is empty, otherwise
/// `|A ∩ B| / (|A| + |B| - |A ∩ B|)` with exact integer counts.
#[cfg(test)]
fn jaccard_sorted(a: &[Box<str>], b: &[Box<str>]) -> f64 {
	if a.is_empty() || b.is_empty() {
		return 0.0;
	}
	let mut intersection = 0usize;
	let (mut i, mut j) = (0usize, 0usize);
	while i < a.len() && j < b.len() {
		match a[i].cmp(&b[j]) {
			core::cmp::Ordering::Less => i += 1,
			core::cmp::Ordering::Greater => j += 1,
			core::cmp::Ordering::Equal => {
				intersection += 1;
				i += 1;
				j += 1;
			},
		}
	}
	intersection as f64 / (a.len() + b.len() - intersection) as f64
}

/// Jaccard similarity over sorted, deduplicated interned `u32` word IDs.
#[inline]
fn jaccard_sorted_u32(a: &[u32], b: &[u32]) -> f64 {
	if a.is_empty() || b.is_empty() {
		return 0.0;
	}
	let mut intersection = 0usize;
	let (mut i, mut j) = (0usize, 0usize);
	while i < a.len() && j < b.len() {
		match a[i].cmp(&b[j]) {
			core::cmp::Ordering::Less => i += 1,
			core::cmp::Ordering::Greater => j += 1,
			core::cmp::Ordering::Equal => {
				intersection += 1;
				i += 1;
				j += 1;
			},
		}
	}
	intersection as f64 / (a.len() + b.len() - intersection) as f64
}
/// MMR selection over pre-sorted candidates using Jaccard word similarity.
///
/// `contents[i]` and `scores[i]` describe candidate `i`, already sorted by
/// relevance exactly as the TS `mmrRerank` sorts them (the JS stable sort
/// stays on the TS side so its tie and NaN semantics are preserved).
/// Replicates the TS selection loop exactly: candidate `0` is always taken
/// first; each round picks the remaining candidate maximizing
/// `lambda * score - (1 - lambda) * maxSimilarity(selected)` with strict
/// `>` comparisons, so ties keep the earliest remaining candidate — and a
/// round where every score is `NaN` picks the first remaining candidate,
/// matching the TS `bestIdx = 0` initialisation. Returns the selected
/// indices into the input order.
///
/// Word tokenization matches `text.toLowerCase().split(/\s+/)` (ECMA `\s`,
/// Unicode default full case conversion). Known divergence: unpaired
/// surrogates arrive here as U+FFFD, while JS keeps the lone surrogate; both
/// tokenize to a single non-whitespace word so Jaccard counts still agree
/// unless a text mixes U+FFFD words with lone-surrogate words.
#[napi]
pub fn mmr_rerank_indices(
	#[napi(ts_arg_type = "Array<string>")] contents: Array,
	scores: Float64Array,
	lambda_param: f64,
	top_k: u32,
) -> Result<Uint32Array> {
	if scores.len() != contents.len() as usize {
		return invalid("scores length must equal contents length");
	}
	let limit = top_k as usize;
	let count = contents.len() as usize;
	if limit == 0 || count == 0 {
		return Ok(Uint32Array::new(Vec::new()));
	}
	let mut sets = Vec::with_capacity(count);
	for index in 0..contents.len() {
		let content = contents
			.get::<JsString>(index)?
			.ok_or_else(|| Error::new(Status::InvalidArg, "contents changed during reranking"))?;
		sets.push(word_set(&js::utf8(content)?));
	}
	let selected = mmr_select_indices(&sets, scores.as_ref(), lambda_param, limit);
	Ok(Uint32Array::new(selected))
}

/// N-API-free MMR greedy selection core, keeping each remaining candidate's
/// running maximum similarity across selection rounds.
#[allow(
	clippy::suboptimal_flops,
	reason = "mul_add rounds differently; bit-exact with the TS loops is the contract"
)]
fn mmr_select_indices(
	sets: &[Vec<Box<str>>],
	scores: &[f64],
	lambda_param: f64,
	limit: usize,
) -> Vec<u32> {
	let count = sets.len();
	if limit == 0 || count == 0 {
		return Vec::new();
	}
	// Intern distinct words across all candidate sets into contiguous `u32` IDs
	// so pairwise Jaccard merges scan L1-resident integer slices instead of
	// chasing heap-allocated string pointers.
	let mut vocab: HashMap<&str, u32> = HashMap::new();
	let mut id_sets: Vec<Vec<u32>> = Vec::with_capacity(count);
	for set in sets {
		let mut ids: Vec<u32> = Vec::with_capacity(set.len());
		for word in set {
			let next_id = vocab.len() as u32;
			let id = *vocab.entry(word.as_ref()).or_insert(next_id);
			ids.push(id);
		}
		ids.sort_unstable();
		ids.dedup();
		id_sets.push(ids);
	}

	let mut selected: Vec<u32> = Vec::with_capacity(limit.min(count));
	selected.push(0);
	let mut remaining: Vec<(u32, f64)> = (1..count as u32).map(|i| (i, 0.0)).collect();
	let mut last_picked = 0usize;

	while !remaining.is_empty() && selected.len() < limit {
		let mut best_idx = 0usize;
		let mut best_score = f64::NEG_INFINITY;
		for (idx, (candidate, max_similarity)) in remaining.iter_mut().enumerate() {
			let similarity = jaccard_sorted_u32(&id_sets[*candidate as usize], &id_sets[last_picked]);
			if similarity > *max_similarity {
				*max_similarity = similarity;
			}
			let relevance = scores[*candidate as usize];
			let mmr_score = lambda_param * relevance - (1.0 - lambda_param) * *max_similarity;
			if mmr_score > best_score {
				best_score = mmr_score;
				best_idx = idx;
			}
		}
		let (picked, _) = remaining.remove(best_idx);
		last_picked = picked as usize;
		selected.push(picked);
	}
	if selected.len() < limit {
		selected.extend(remaining.into_iter().map(|(candidate, _)| candidate));
		selected.truncate(limit);
	}
	selected
}

#[inline]
fn hamming_bits_full(a: &[u8], b: &[u8]) -> u32 {
	let shared = a.len().min(b.len());
	let (a_chunks, a_rem) = a[..shared].as_chunks::<8>();
	let (b_chunks, b_rem) = b[..shared].as_chunks::<8>();
	let mut dist = 0u32;
	for (&ca, &cb) in a_chunks.iter().zip(b_chunks.iter()) {
		let va = u64::from_ne_bytes(ca);
		let vb = u64::from_ne_bytes(cb);
		dist += (va ^ vb).count_ones();
	}
	for (&ba, &bb) in a_rem.iter().zip(b_rem.iter()) {
		dist += (ba ^ bb).count_ones();
	}
	for &byte in &a[shared..] {
		dist += byte.count_ones();
	}
	for &byte in &b[shared..] {
		dist += byte.count_ones();
	}
	dist
}

#[inline]
fn hamming_distance_bits_slice(a: &[u8], b: &[u8], dim_bits: Option<u32>) -> u32 {
	match dim_bits {
		None => hamming_bits_full(a, b),
		Some(dim) => {
			let dim = dim as usize;
			let whole_bytes = dim >> 3;
			let mut dist =
				hamming_bits_full(&a[..whole_bytes.min(a.len())], &b[..whole_bytes.min(b.len())]);
			let rem = dim & 7;
			if rem > 0 {
				let mask = 0xffu8 << (8 - rem);
				let av = a.get(whole_bytes).copied().unwrap_or(0);
				let bv = b.get(whole_bytes).copied().unwrap_or(0);
				dist += ((av ^ bv) & mask).count_ones();
			}
			dist
		},
	}
}

fn binary_vector_distances_core(
	q: &[u8],
	mat: &[u8],
	stride: usize,
	count: usize,
	dim_bits: Option<u32>,
) -> Vec<u32> {
	binary_vector_distances_gated(q, mat, stride, count, dim_bits, binary_scan_parallel_min_bytes())
}

fn binary_vector_distances_gated(
	q: &[u8],
	mat: &[u8],
	stride: usize,
	count: usize,
	dim_bits: Option<u32>,
	parallel_min_bytes: usize,
) -> Vec<u32> {
	let row_dist = |i: usize| -> u32 {
		let row = &mat[i * stride..(i + 1) * stride];
		hamming_distance_bits_slice(q, row, dim_bits)
	};
	if binary_scan_runs_parallel(stride, count, parallel_min_bytes) {
		// Each task scans at least BINARY_SCAN_TASK_MIN_BYTES, so a split never
		// costs more than the rows it hands to a worker.
		let min_rows = (BINARY_SCAN_TASK_MIN_BYTES / stride.max(1)).max(1);
		(0..count)
			.into_par_iter()
			.with_min_len(min_rows)
			.map(row_dist)
			.collect()
	} else {
		(0..count).map(row_dist).collect()
	}
}

/// Scan size (rows x stride bytes) from which the batch Hamming scan fans out
/// to Rayon. A popcount scan streams several GB/s on one core, so small scans
/// cost less than waking the global pool: on a 20-core aarch64 host (GB10,
/// load 30-45) the old `count >= 512` gate made 512 rows of 1024 bits take
/// 192-221 us against 3.5 us sequential. Measured there with 1 MiB tasks
/// (medians of 31 calls, three processes each): 50,000 rows / 6.4 MB
/// 254-305 us sequential vs 297-316 us parallel (a wash), 131,072 rows /
/// 16 MiB 753-856 us vs 420-498 us, 1,048,576 rows / 128 MiB 6.2-7.3 ms vs
/// 1.8-2.0 ms. The gate is therefore by bytes, at the first measured win.
const BINARY_SCAN_PARALLEL_MIN_BYTES: usize = 16 << 20;

/// Minimum bytes per Rayon task once the scan is parallel.
const BINARY_SCAN_TASK_MIN_BYTES: usize = 1 << 20;

/// `PI_NATIVES_BINARY_SCAN_PARALLEL_MIN_BYTES` overrides the gate (read once),
/// so a host whose crossover differs can be measured and tuned without a
/// rebuild: `0` always fans out, a huge value never does.
fn binary_scan_parallel_min_bytes() -> usize {
	static MIN_BYTES: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
	*MIN_BYTES.get_or_init(|| {
		std::env::var("PI_NATIVES_BINARY_SCAN_PARALLEL_MIN_BYTES")
			.ok()
			.and_then(|raw| raw.trim().parse::<usize>().ok())
			.unwrap_or(BINARY_SCAN_PARALLEL_MIN_BYTES)
	})
}

fn binary_scan_runs_parallel(stride: usize, count: usize, parallel_min_bytes: usize) -> bool {
	count > 1
		&& stride.saturating_mul(count) >= parallel_min_bytes
		&& rayon::current_num_threads() > 1
}

/// Bitwise Hamming distance between two packed binary vectors.
///
/// When `dim_bits` is `None`, compares across `max(a.len(), b.len())` bytes
/// (treating missing tail bytes as `0u8`, matching TS `hammingDistance`).
/// When `dim_bits` is `Some(dim)`, compares the first `dim` bits (matching TS
/// `hammingDistanceForDimension`, masking the high `dim & 7` bits of byte
/// `dim >> 3`).
#[napi]
pub fn hamming_distance_bits(a: Uint8Array, b: Uint8Array, dim_bits: Option<u32>) -> u32 {
	hamming_distance_bits_slice(&a, &b, dim_bits)
}

/// Batch bitwise Hamming distances from `query` to `count` contiguous rows of
/// `stride` bytes in `matrix`.
#[napi]
pub fn binary_vector_distances(
	query: Uint8Array,
	matrix: Uint8Array,
	stride: u32,
	count: u32,
	dim_bits: Option<u32>,
) -> Result<Uint32Array> {
	let stride = stride as usize;
	let count = count as usize;
	let mat: &[u8] = &matrix;
	if mat.len() != stride.saturating_mul(count) {
		return invalid("matrix length must equal stride * count");
	}
	Ok(Uint32Array::new(binary_vector_distances_core(&query, mat, stride, count, dim_bits)))
}
#[cfg(test)]
mod tests {
	use super::{
		BINARY_SCAN_PARALLEL_MIN_BYTES, binary_scan_runs_parallel, binary_vector_distances_core,
		binary_vector_distances_gated, cosine_one, cosine_similarity_pairs_core,
		hamming_distance_bits_slice, is_js_whitespace, jaccard_sorted, mmr_select_indices,
		vector_index_top_k_core, word_set,
	};

	#[test]
	fn cosine_matches_reference_semantics() {
		assert_eq!(cosine_one(&[], &[]), 0.0);
		assert_eq!(cosine_one(&[1.0, 0.0], &[0.0, 0.0]), 0.0);
		let same = cosine_one(&[1.0, 2.0, 3.0], &[1.0, 2.0, 3.0]);
		assert!((same - 1.0).abs() < 1e-12);
		// Non-finite entries are zeroed, mismatched lengths pad with zero.
		let sim = cosine_one(&[f64::NAN, 1.0], &[0.5, 1.0, 2.0]);
		let expect = 1.0 / (1.0f64.sqrt() * (0.25f64 + 1.0 + 4.0).sqrt());
		assert!((sim - expect).abs() < 1e-12);
	}

	#[test]
	fn cosine_pairs_matches_pairwise_cosine_one_sequential_and_parallel() {
		for count in [12usize, 72usize] {
			let dim = 16usize;
			let mut data = Vec::with_capacity(count * dim);
			for i in 0..(count * dim) {
				let val = if i % 29 == 0 {
					f64::NAN
				} else {
					((i as f64) * 0.37).sin()
				};
				data.push(val);
			}
			let threshold = 0.15;
			let mut expected = Vec::new();
			for i in 0..count {
				let left = &data[i * dim..(i + 1) * dim];
				for j in (i + 1)..count {
					let right = &data[j * dim..(j + 1) * dim];
					if cosine_one(left, right) >= threshold {
						expected.push(i as u32);
						expected.push(j as u32);
					}
				}
			}
			let actual = cosine_similarity_pairs_core(&data, count, dim, threshold);
			assert_eq!(actual, expected);
		}
	}

	#[test]
	fn vector_index_top_k_matches_full_sort_across_parallel_and_selection_thresholds() {
		let dims = 32usize;
		let count = 300usize;
		let matrix: Vec<f32> = (0..(count * dims))
			.map(|i| ((i as f32) * 0.13).cos())
			.collect();
		let query: Vec<f64> = (0..dims).map(|i| ((i as f64) * 0.29).sin()).collect();
		let (all_idx, all_scores) = vector_index_top_k_core(&matrix, dims, &query, count);
		let (top_idx, top_scores) = vector_index_top_k_core(&matrix, dims, &query, 10);
		assert_eq!(top_idx, all_idx[..10]);
		assert_eq!(top_scores, all_scores[..10]);
		let (empty_idx, empty_scores) = vector_index_top_k_core(&matrix, dims, &query, 0);
		assert!(empty_idx.is_empty());
		assert!(empty_scores.is_empty());
	}

	#[test]
	fn word_set_matches_js_tokenizer() {
		let set = word_set("Hello\u{00a0}WORLD hello\u{feff}world");
		assert_eq!(set, vec![Box::from("hello"), Box::from("world")]);
		assert!(word_set("").is_empty());
		assert!(word_set(" \t\n").is_empty());
		assert!(!is_js_whitespace('\u{200b}')); // ZWSP is not JS \s
	}

	#[test]
	fn jaccard_matches_reference() {
		let a = word_set("the quick brown fox");
		let b = word_set("the lazy brown dog");
		let sim = jaccard_sorted(&a, &b);
		assert!((sim - 2.0 / 6.0).abs() < 1e-12);
		assert_eq!(jaccard_sorted(&a, &word_set("")), 0.0);
	}

	#[test]
	fn mmr_retains_running_max_similarity_and_preserves_tie_and_nan_contracts() {
		// Candidate 1 ("a b") is identical to pick 0 ("a b", sim = 1.0) and
		// disjoint from pick 2 ("c d", sim = 0.0).
		// Round 1 (last_picked = 0):
		//   cand 1: 0.5 * 0.90 - 0.5 * 1.0 = -0.05
		//   cand 2: 0.5 * 0.80 - 0.5 * 0.0 =  0.40  -> picked (2)
		//   cand 3: 0.5 * 0.70 - 0.5 * 0.0 =  0.35
		// Round 2 (last_picked = 2):
		//   cand 1 has sim(1, 2) = 0.0, but its running max_similarity from pick
		// 0   must stay 1.0 (mmr = -0.05), so cand 3 ("c e", sim(3, 2) =
		// 1/3,   mmr = 0.35 - 1/6 = 0.1833...) beats cand 1.
		let sets = vec![word_set("a b"), word_set("a b"), word_set("c d"), word_set("c e")];
		let scores = vec![1.0, 0.90, 0.80, 0.70];
		assert_eq!(mmr_select_indices(&sets, &scores, 0.5, 0), Vec::<u32>::new());
		assert_eq!(mmr_select_indices(&sets, &scores, 0.5, 3), vec![0, 2, 3]);
		assert_eq!(mmr_select_indices(&sets, &scores, 0.5, 10), vec![0, 2, 3, 1]);

		// Tie-breaking: equal MMR scores preserve original candidate order
		// (strict `>`).
		let dup_sets = vec![
			word_set("apple banana"),
			word_set("orange grape"),
			word_set("orange grape"),
			word_set("orange grape"),
		];
		let dup_scores = vec![1.0, 0.5, 0.5, 0.5];
		assert_eq!(mmr_select_indices(&dup_sets, &dup_scores, 0.5, 3), vec![0, 1, 2]);

		// All-NaN round fallback: once candidate 2 (0.8) is picked in round 1,
		// only NaN-scored candidates (1 and 3) remain; `best_idx = 0` picks
		// them in order.
		let nan_sets = vec![word_set("a b"), word_set("c d"), word_set("e f"), word_set("g h")];
		let nan_scores = vec![0.9, f64::NAN, 0.8, f64::NAN];
		assert_eq!(mmr_select_indices(&nan_sets, &nan_scores, 0.5, 4), vec![0, 2, 1, 3]);
	}

	#[test]
	fn hamming_distance_bits_and_batch_distances_match_ts_semantics() {
		let a = [0b1010_0000u8, 0b1111_0000u8];
		let b = [0b0011_0000u8, 0b1100_0000u8];
		assert_eq!(hamming_distance_bits_slice(&a, &b, None), 4);
		// Tail padding when lengths differ:
		assert_eq!(hamming_distance_bits_slice(&a, &[0b0011_0000u8], None), 6);
		// Sub-byte dimension masking:
		// First 4 bits of a (1010) vs b (0011) -> 2 bits differ:
		assert_eq!(hamming_distance_bits_slice(&a, &b, Some(4)), 2);
		// First 12 bits -> 2 (byte 0) + 2 (top 4 bits of byte 1: 1111 vs 1100) =
		// 4:
		assert_eq!(hamming_distance_bits_slice(&a, &b, Some(12)), 4);
		// First 11 bits -> 2 (byte 0) + 1 (top 3 bits of byte 1: 111 vs 110) = 3:
		assert_eq!(hamming_distance_bits_slice(&a, &b, Some(11)), 3);
		// Out-of-bounds dimension pads missing bytes with 0:
		assert_eq!(hamming_distance_bits_slice(&a, &[], Some(16)), 6);

		// 8-byte chunk + remainder coverage on both scan paths:
		let stride = 19usize;
		let count = 520usize;
		let query: Vec<u8> = (0..stride)
			.map(|i| (i as u8).wrapping_mul(37) ^ 0x5a)
			.collect();
		let matrix: Vec<u8> = (0..(count * stride))
			.map(|i| (i as u8).wrapping_mul(13) ^ 0xa5)
			.collect();
		// Gate 0 forces the chunked Rayon path, usize::MAX the sequential one;
		// both must agree with the scalar kernel row for row.
		for gate in [0usize, usize::MAX] {
			let batch_full = binary_vector_distances_gated(&query, &matrix, stride, count, None, gate);
			let batch_dim =
				binary_vector_distances_gated(&query, &matrix, stride, count, Some(147), gate);
			assert_eq!(batch_full.len(), count);
			assert_eq!(batch_dim.len(), count);
			for i in 0..count {
				let row = &matrix[i * stride..(i + 1) * stride];
				assert_eq!(batch_full[i], hamming_distance_bits_slice(&query, row, None));
				assert_eq!(batch_dim[i], hamming_distance_bits_slice(&query, row, Some(147)));
			}
		}
		assert_eq!(
			binary_vector_distances_core(&query, &matrix, stride, count, None),
			binary_vector_distances_gated(&query, &matrix, stride, count, None, usize::MAX)
		);
		// The default gate is by bytes: 520 rows of 19 bytes stay sequential.
		assert!(!binary_scan_runs_parallel(stride, count, BINARY_SCAN_PARALLEL_MIN_BYTES));
		assert!(!binary_scan_runs_parallel(128, 50_000, BINARY_SCAN_PARALLEL_MIN_BYTES));
		assert!(!binary_scan_runs_parallel(128, 1, 0));
	}
}
