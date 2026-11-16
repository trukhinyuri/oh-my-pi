/**
 * Whisper log-mel features exactly as `transformers.WhisperFeatureExtractor`
 * computes them (n_fft 400, hop 160, 80 Slaney mels 0–8 kHz, periodic Hann,
 * centred reflect padding, log10 with 1e-10 floor, drop last frame, clamp to
 * max−8, (x+4)/4), used for Pipecat Smart Turn v3 (`input_features` 1×80×800
 * for 8 s of 16 kHz audio, left zero-padded, zero-mean/unit-variance normalised).
 */

export const SAMPLE_RATE = 16_000;
export const N_FFT = 400;
export const HOP = 160;
export const N_MELS = 80;
export const SMART_TURN_SECONDS = 8;
export const SMART_TURN_SAMPLES = SMART_TURN_SECONDS * SAMPLE_RATE;
export const SMART_TURN_FRAMES = SMART_TURN_SAMPLES / HOP;

/** Mixed-radix complex FFT for a fixed composite size (400 = 2⁴·5²), allocation-free per call. */
export class MixedRadixFft {
	readonly n: number;
	readonly #factors: number[];
	readonly #cos: Float64Array;
	readonly #sin: Float64Array;
	readonly #tmpRe: Float64Array;
	readonly #tmpIm: Float64Array;

	constructor(n: number) {
		this.n = n;
		this.#factors = [];
		let rest = n;
		for (const p of [4, 2, 3, 5]) {
			while (rest % p === 0) {
				this.#factors.push(p);
				rest /= p;
			}
		}
		for (let p = 7; rest > 1; p += 2) {
			while (rest % p === 0) {
				this.#factors.push(p);
				rest /= p;
			}
		}
		this.#cos = new Float64Array(n);
		this.#sin = new Float64Array(n);
		for (let i = 0; i < n; i++) {
			this.#cos[i] = Math.cos((-2 * Math.PI * i) / n);
			this.#sin[i] = Math.sin((-2 * Math.PI * i) / n);
		}
		const maxP = Math.max(...this.#factors, 1);
		this.#tmpRe = new Float64Array(maxP);
		this.#tmpIm = new Float64Array(maxP);
	}

	/** Forward DFT of real input `x` into (outRe, outIm). */
	transformReal(x: Float64Array, outRe: Float64Array, outIm: Float64Array): void {
		this.#rec(x, 0, 1, this.n, 0, outRe, outIm, 0);
	}

	#rec(
		x: Float64Array,
		inOff: number,
		stride: number,
		n: number,
		fi: number,
		re: Float64Array,
		im: Float64Array,
		outOff: number,
	): void {
		if (n === 1) {
			re[outOff] = x[inOff];
			im[outOff] = 0;
			return;
		}
		const p = this.#factors[fi];
		const m = n / p;
		for (let q = 0; q < p; q++) this.#rec(x, inOff + q * stride, stride * p, m, fi + 1, re, im, outOff + q * m);
		const N = this.n;
		const scale = N / n;
		const tRe = this.#tmpRe;
		const tIm = this.#tmpIm;
		const cos = this.#cos;
		const sin = this.#sin;
		for (let k = 0; k < m; k++) {
			for (let u = 0; u < p; u++) {
				let sr = 0;
				let si = 0;
				// Twiddle W_n^(q·kk) = W_N^(q·kk·scale); the index advances by kk·scale (mod N) per q.
				const step = ((k + u * m) * scale) % N;
				let idx = 0;
				for (let q = 0; q < p; q++) {
					const yr = re[outOff + q * m + k];
					const yi = im[outOff + q * m + k];
					const c = cos[idx];
					const s = sin[idx];
					sr += yr * c - yi * s;
					si += yr * s + yi * c;
					idx += step;
					if (idx >= N) idx -= N;
				}
				tRe[u] = sr;
				tIm[u] = si;
			}
			for (let u = 0; u < p; u++) {
				re[outOff + k + u * m] = tRe[u];
				im[outOff + k + u * m] = tIm[u];
			}
		}
	}
}

function hzToMelSlaney(f: number): number {
	const minLogHz = 1000;
	const minLogMel = 15;
	const logstep = 27 / Math.log(6.4);
	return f >= minLogHz ? minLogMel + Math.log(f / minLogHz) * logstep : (3 * f) / 200;
}

function melToHzSlaney(m: number): number {
	const minLogHz = 1000;
	const minLogMel = 15;
	const logstep = Math.log(6.4) / 27;
	return m >= minLogMel ? minLogHz * Math.exp(logstep * (m - minLogMel)) : (200 * m) / 3;
}

/** Slaney-normalised triangular mel filters, shape [nMels][nFreq] (transposed transformers layout). */
export function melFilterBank(
	nFreq = N_FFT / 2 + 1,
	nMels = N_MELS,
	fMin = 0,
	fMax = 8000,
	sr = SAMPLE_RATE,
): Float64Array[] {
	const melMin = hzToMelSlaney(fMin);
	const melMax = hzToMelSlaney(fMax);
	const filterFreqs = new Float64Array(nMels + 2);
	for (let i = 0; i < nMels + 2; i++) filterFreqs[i] = melToHzSlaney(melMin + ((melMax - melMin) * i) / (nMels + 1));
	const fftFreqs = new Float64Array(nFreq);
	for (let i = 0; i < nFreq; i++) fftFreqs[i] = (Math.floor(sr / 2) * i) / (nFreq - 1);
	const out: Float64Array[] = [];
	for (let m = 0; m < nMels; m++) {
		const row = new Float64Array(nFreq);
		const lower = filterFreqs[m];
		const center = filterFreqs[m + 1];
		const upper = filterFreqs[m + 2];
		const enorm = 2 / (upper - lower);
		for (let f = 0; f < nFreq; f++) {
			const down = (fftFreqs[f] - lower) / (center - lower);
			const up = (upper - fftFreqs[f]) / (upper - center);
			row[f] = Math.max(0, Math.min(down, up)) * enorm;
		}
		out.push(row);
	}
	return out;
}

interface MelPlan {
	fft: MixedRadixFft;
	window: Float64Array;
	filters: Float64Array[];
	/** Non-zero bin span [lo, hi) of each triangular filter (they cover a few bins each). */
	spans: Array<[number, number]>;
}

let cached: MelPlan | null = null;

function plan(): MelPlan {
	if (cached) return cached;
	const window = new Float64Array(N_FFT);
	for (let i = 0; i < N_FFT; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);
	const filters = melFilterBank();
	const spans = filters.map((row): [number, number] => {
		let lo = 0;
		while (lo < row.length && row[lo] === 0) lo++;
		let hi = row.length;
		while (hi > lo && row[hi - 1] === 0) hi--;
		return [lo, hi];
	});
	cached = { fft: new MixedRadixFft(N_FFT), window, filters, spans };
	return cached;
}

/** Last 8 s of 16 kHz mono audio, left zero-padded, as the model sees it. */
export function smartTurnWindow(audio: Float32Array): Float64Array {
	const out = new Float64Array(SMART_TURN_SAMPLES);
	const take = Math.min(audio.length, SMART_TURN_SAMPLES);
	const src = audio.subarray(audio.length - take);
	out.set(src, SMART_TURN_SAMPLES - take);
	return out;
}

/** Log-mel features [N_MELS × frames] (row-major) for already-windowed audio. */
export function whisperLogMel(samples: Float64Array, normalize = true): { data: Float32Array; frames: number } {
	const { fft, window, filters, spans } = plan();
	const x = Float64Array.from(samples);
	if (normalize) {
		let mean = 0;
		for (const v of x) mean += v;
		mean /= x.length;
		let variance = 0;
		for (const v of x) variance += (v - mean) * (v - mean);
		variance /= x.length;
		const denom = Math.sqrt(variance + 1e-7);
		for (let i = 0; i < x.length; i++) x[i] = (x[i] - mean) / denom;
	}
	const pad = N_FFT / 2;
	const padded = new Float64Array(x.length + 2 * pad);
	padded.set(x, pad);
	for (let i = 0; i < pad; i++) {
		padded[pad - 1 - i] = x[Math.min(x.length - 1, i + 1)];
		padded[pad + x.length + i] = x[Math.max(0, x.length - 2 - i)];
	}
	const totalFrames = 1 + Math.floor((padded.length - N_FFT) / HOP);
	const frames = totalFrames - 1; // Whisper drops the last frame
	const nFreq = N_FFT / 2 + 1;
	const data = new Float32Array(N_MELS * frames);
	const frame = new Float64Array(N_FFT);
	const re = new Float64Array(N_FFT);
	const im = new Float64Array(N_FFT);
	const power = new Float64Array(nFreq);
	let maxLog = Number.NEGATIVE_INFINITY;
	for (let t = 0; t < frames; t++) {
		const start = t * HOP;
		for (let i = 0; i < N_FFT; i++) frame[i] = padded[start + i] * window[i];
		fft.transformReal(frame, re, im);
		for (let f = 0; f < nFreq; f++) power[f] = re[f] * re[f] + im[f] * im[f];
		for (let m = 0; m < N_MELS; m++) {
			const row = filters[m];
			const [lo, hi] = spans[m];
			let e = 0;
			for (let f = lo; f < hi; f++) e += row[f] * power[f];
			const v = Math.log10(Math.max(1e-10, e));
			data[m * frames + t] = v;
			if (v > maxLog) maxLog = v;
		}
	}
	const floor = maxLog - 8;
	for (let i = 0; i < data.length; i++) data[i] = (Math.max(data[i], floor) + 4) / 4;
	return { data, frames };
}
