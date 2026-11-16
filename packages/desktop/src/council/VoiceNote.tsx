/** Voice notes: playback with real waveform (decoded peaks), 1/1.5/2× speed, transcript; and the recorder. */
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatDuration, useI18n } from "./i18n";
import { IconMic, IconPause, IconPlay, IconSend, IconTrash } from "./icons";

const SPEEDS = [1, 1.5, 2] as const;
const BARS = 48;
const peakCache = new Map<string, number[]>();

async function decodePeaks(url: string): Promise<number[]> {
	const cached = peakCache.get(url);
	if (cached) return cached;
	const response = await fetch(url);
	const buffer = await response.arrayBuffer();
	const ctx = new OfflineAudioContext(1, 1, 16_000);
	const audio = await ctx.decodeAudioData(buffer);
	const data = audio.getChannelData(0);
	const block = Math.max(1, Math.floor(data.length / BARS));
	const peaks: number[] = [];
	for (let i = 0; i < BARS; i++) {
		let sum = 0;
		for (let j = 0; j < block; j++) sum += Math.abs(data[i * block + j] ?? 0);
		peaks.push(sum / block);
	}
	const max = Math.max(...peaks, 1e-6);
	const normalized = peaks.map(p => p / max);
	peakCache.set(url, normalized);
	return normalized;
}

/** Bars before `progress` are drawn opaque, the rest at 35% alpha (canvas colors cannot use color-mix). */
function drawBars(canvas: HTMLCanvasElement, peaks: number[], progress: number, color: string): void {
	const dpr = window.devicePixelRatio || 1;
	const width = canvas.clientWidth;
	const height = canvas.clientHeight;
	if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
		canvas.width = width * dpr;
		canvas.height = height * dpr;
	}
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	ctx.clearRect(0, 0, width, height);
	const gap = 2;
	const barW = Math.max(2, (width - gap * (peaks.length - 1)) / peaks.length);
	peaks.forEach((peak, i) => {
		const h = Math.max(3, peak * (height - 4));
		const x = i * (barW + gap);
		ctx.fillStyle = color;
		ctx.globalAlpha = i / peaks.length <= progress ? 1 : 0.35;
		ctx.beginPath();
		ctx.roundRect(x, (height - h) / 2, barW, h, barW / 2);
		ctx.fill();
	});
}

export function VoiceNotePlayer({
	src,
	durationMs,
	transcript,
}: {
	src: string;
	durationMs: number;
	transcript?: string;
}): React.JSX.Element {
	const { t } = useI18n();
	const audioRef = useRef<HTMLAudioElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [peaks, setPeaks] = useState<number[] | null>(null);
	const [playing, setPlaying] = useState(false);
	const [progress, setProgress] = useState(0);
	const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
	const [showTranscript, setShowTranscript] = useState(false);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let alive = true;
		decodePeaks(src)
			.then(p => alive && setPeaks(p))
			.catch(() => alive && setFailed(true));
		return () => {
			alive = false;
		};
	}, [src]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const styles = getComputedStyle(canvas);
		drawBars(canvas, peaks ?? Array.from({ length: BARS }, () => 0.15), progress, styles.color);
	}, [peaks, progress]);

	useEffect(() => {
		if (audioRef.current) audioRef.current.playbackRate = speed;
	}, [speed]);

	const toggle = () => {
		const audio = audioRef.current;
		if (!audio) return;
		if (audio.paused) void audio.play().catch(() => setFailed(true));
		else audio.pause();
	};

	const seek = (e: React.MouseEvent<HTMLCanvasElement>) => {
		const audio = audioRef.current;
		if (!audio || !Number.isFinite(audio.duration)) return;
		const rect = e.currentTarget.getBoundingClientRect();
		audio.currentTime = ((e.clientX - rect.left) / rect.width) * audio.duration;
	};

	const elapsed = audioRef.current && playing ? audioRef.current.currentTime * 1000 : progress * durationMs;
	return (
		<div>
			<div className="c-voice" data-testid="voice-note">
				<button
					type="button"
					className="c-icon-btn"
					onClick={toggle}
					aria-label={playing ? t("chat.pause") : t("chat.play")}
					disabled={failed}
				>
					{playing ? <IconPause size={18} /> : <IconPlay size={18} />}
				</button>
				<canvas
					ref={canvasRef}
					onClick={seek}
					role="slider"
					aria-label={t("list.voiceNote")}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={Math.round(progress * 100)}
					tabIndex={0}
					onKeyDown={e => {
						const audio = audioRef.current;
						if (!audio) return;
						if (e.key === "ArrowRight") audio.currentTime = Math.min(audio.duration, audio.currentTime + 2);
						if (e.key === "ArrowLeft") audio.currentTime = Math.max(0, audio.currentTime - 2);
					}}
				/>
				<span className="c-voice-time">{formatDuration(playing ? elapsed : durationMs)}</span>
				<button
					type="button"
					className="c-voice-speed"
					aria-label={t("chat.speed", { x: speed })}
					onClick={() => setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length])}
					data-testid="voice-speed"
				>
					{speed}×
				</button>
				<audio
					ref={audioRef}
					src={src}
					preload="none"
					onPlay={() => setPlaying(true)}
					onPause={() => setPlaying(false)}
					onEnded={() => {
						setPlaying(false);
						setProgress(0);
					}}
					onTimeUpdate={e => {
						const a = e.currentTarget;
						if (Number.isFinite(a.duration) && a.duration > 0) setProgress(a.currentTime / a.duration);
					}}
					onError={() => setFailed(true)}
				>
					<track kind="captions" />
				</audio>
			</div>
			{transcript && (
				<>
					<button
						type="button"
						className="c-thread-link"
						style={{ paddingLeft: 0 }}
						onClick={() => setShowTranscript(v => !v)}
						aria-expanded={showTranscript}
					>
						{showTranscript ? t("chat.hideTranscript") : t("chat.showTranscript")}
					</button>
					{showTranscript && <div className="c-transcript">{transcript}</div>}
				</>
			)}
		</div>
	);
}

/** Recorder: live level waveform while recording; visible "microphone on" state (I11 indicator). */
export function VoiceRecorder({
	onCancel,
	onDone,
	onDenied,
}: {
	onCancel: () => void;
	onDone: (blob: Blob, durationMs: number) => void;
	onDenied: () => void;
}): React.JSX.Element {
	const { t } = useI18n();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const recorderRef = useRef<MediaRecorder | null>(null);
	const chunksRef = useRef<Blob[]>([]);
	const startRef = useRef(0);
	const sendRef = useRef(false);
	const [elapsed, setElapsed] = useState(0);
	const levels = useRef<number[]>([]);
	/** Latest callbacks; the capture effect must not restart when the parent re-renders mid-recording. */
	const callbacks = useRef({ onCancel, onDone, onDenied });
	callbacks.current = { onCancel, onDone, onDenied };

	const stopAll = useCallback((send: boolean) => {
		sendRef.current = send;
		const rec = recorderRef.current;
		if (rec && rec.state !== "inactive") rec.stop();
	}, []);

	useEffect(() => {
		let stream: MediaStream | null = null;
		let raf = 0;
		let ctx: AudioContext | null = null;
		let cancelled = false;
		(async () => {
			try {
				stream = await navigator.mediaDevices.getUserMedia({
					audio: { echoCancellation: true, noiseSuppression: true },
				});
			} catch {
				callbacks.current.onDenied();
				return;
			}
			if (cancelled) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			ctx = new AudioContext();
			const analyser = ctx.createAnalyser();
			analyser.fftSize = 512;
			ctx.createMediaStreamSource(stream).connect(analyser);
			const data = new Uint8Array(analyser.fftSize);
			const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
			const rec = new MediaRecorder(stream, { mimeType: mime });
			recorderRef.current = rec;
			rec.ondataavailable = e => e.data.size > 0 && chunksRef.current.push(e.data);
			rec.onstop = () => {
				for (const track of stream?.getTracks() ?? []) track.stop();
				void ctx?.close();
				cancelAnimationFrame(raf);
				if (sendRef.current)
					callbacks.current.onDone(
						new Blob(chunksRef.current, { type: "audio/webm" }),
						Date.now() - startRef.current,
					);
				else callbacks.current.onCancel();
			};
			startRef.current = Date.now();
			rec.start(250);
			const tick = () => {
				analyser.getByteTimeDomainData(data);
				let sum = 0;
				for (const v of data) sum += ((v - 128) / 128) ** 2;
				levels.current = [...levels.current.slice(-(BARS - 1)), Math.min(1, Math.sqrt(sum / data.length) * 4)];
				const canvas = canvasRef.current;
				if (canvas) {
					const color = getComputedStyle(canvas).color;
					drawBars(
						canvas,
						[...Array.from({ length: BARS - levels.current.length }, () => 0.05), ...levels.current],
						1,
						color,
					);
				}
				setElapsed(Date.now() - startRef.current);
				raf = requestAnimationFrame(tick);
			};
			raf = requestAnimationFrame(tick);
		})();
		return () => {
			cancelled = true;
			cancelAnimationFrame(raf);
			const rec = recorderRef.current;
			if (rec && rec.state !== "inactive") {
				sendRef.current = false;
				rec.onstop = null;
				rec.stop();
			}
			for (const track of stream?.getTracks() ?? []) track.stop();
			void ctx?.close();
		};
	}, []);

	return (
		<div className="c-rec" role="group" aria-label={t("chat.recording")}>
			<span className="c-rec-dot" aria-hidden="true" />
			<IconMic size={16} />
			<span className="c-voice-time">{formatDuration(elapsed)}</span>
			<canvas ref={canvasRef} aria-hidden="true" style={{ color: "var(--c-danger)" }} />
			<span className="c-sr-only">{t("chat.recording")}</span>
			<button
				type="button"
				className="c-icon-btn"
				aria-label={t("chat.recordCancel")}
				onClick={() => stopAll(false)}
			>
				<IconTrash size={18} />
			</button>
			<button type="button" className="c-send" aria-label={t("chat.recordSend")} onClick={() => stopAll(true)}>
				<IconSend size={18} />
			</button>
		</div>
	);
}
