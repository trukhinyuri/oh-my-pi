/** Call screen: full-bleed avatar (shape with state motion, or VRM with visemes/blink/gaze), timer, captions,
 * perception pills, Mute · Audio off · Screen · proactivity · voice/speed/language · add persona · PiP · end,
 * auto-reconnect states and the post-call card. Also the PiP floating window view. */
import type { Persona, PersonaActivity, ProactivityLevel } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { errorText, personaById, useCouncilState, useUi } from "./context";
import { formatDuration, type StringKey, useI18n } from "./i18n";
import {
	IconExpand,
	IconMic,
	IconMicOff,
	IconPhone,
	IconPhoneEnd,
	IconPip,
	IconPlus,
	IconScreen,
	IconScreenOff,
	IconSliders,
	IconThumbDown,
	IconThumbUp,
	IconVolume,
	IconVolumeOff,
	IconWaves,
} from "./icons";
import { Avatar, PersonaName, useAction } from "./parts";
import type { CallState, VisemeFrame } from "./store";

const VrmAvatar = lazy(() => import("./VrmAvatar"));
const LEVELS: ProactivityLevel[] = ["silent", "ask_first", "normal", "chatty"];
const LANGUAGES = ["auto", "ru", "en"] as const;

function useTicker(ms: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), ms);
		return () => clearInterval(timer);
	}, [ms]);
	return now;
}

function useGaze(): { x: number; y: number } {
	const [gaze, setGaze] = useState({ x: 0, y: 0 });
	useEffect(() => {
		const onMove = (e: PointerEvent) => {
			setGaze({ x: (e.clientX / window.innerWidth) * 2 - 1, y: -((e.clientY / window.innerHeight) * 2 - 1) });
		};
		window.addEventListener("pointermove", onMove);
		return () => window.removeEventListener("pointermove", onMove);
	}, []);
	return gaze;
}

/** Speaking when a viseme arrived in the last 300 ms; otherwise the persona's daemon activity. */
function liveActivity(
	frame: VisemeFrame | undefined,
	fallback: PersonaActivity | undefined,
	now: number,
): PersonaActivity {
	if (frame && frame.shape !== "sil" && now - frame.at < 300) return "speaking";
	return fallback ?? "listening";
}

function CallAvatar({
	persona,
	call,
	size,
}: {
	persona: Persona | undefined;
	call: CallState;
	size: number;
}): React.JSX.Element {
	const { t } = useI18n();
	const activity = useCouncilState(s => (persona ? s.activity[persona.id]?.activity : undefined));
	const now = useTicker(100);
	const gaze = useGaze();
	const frame = persona ? call.visemes[persona.id] : undefined;
	const [vrmMeta, setVrmMeta] = useState<{ title?: string; licence?: string } | null>(null);
	const [vrmFailed, setVrmFailed] = useState(false);
	const { client } = useUi();
	const onMeta = useCallback((meta: { title?: string; licence?: string }) => setVrmMeta(meta), []);
	const onError = useCallback(() => setVrmFailed(true), []);
	const state = liveActivity(frame, activity, now);
	const fresh = frame && now - frame.at < 300 ? frame : undefined;

	if (persona?.avatar.type === "vrm" && !vrmFailed) {
		const url = client.platform.mediaUrl(persona.avatar.path);
		if (url) {
			const licence = persona.avatar.licence || vrmMeta?.licence;
			return (
				<>
					<Suspense fallback={<Avatar persona={persona} size={size} activity={state} face />}>
						<VrmAvatar url={url} viseme={fresh} gaze={gaze} onMeta={onMeta} onError={onError} />
					</Suspense>
					<div className="c-call-licence" data-testid="vrm-licence">
						{t("call.licence", { licence: licence || "—" })}
					</div>
				</>
			);
		}
	}
	return (
		<Avatar
			persona={persona}
			size={size}
			activity={state}
			face
			gaze={gaze}
			viseme={fresh?.shape}
			level={fresh?.weight ?? 0}
		/>
	);
}

function PopoverVoice({
	persona,
	call,
	onClose,
}: {
	persona: Persona;
	call: CallState;
	onClose: () => void;
}): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const [voiceId, setVoiceId] = useState(persona.voice.voiceId);
	const [speed, setSpeed] = useState(persona.voice.speed);
	const [language, setLanguage] = useState(persona.voice.language);
	return (
		<form
			className="c-call-pop"
			onSubmit={e => {
				e.preventDefault();
				void run(
					() =>
						client.call("council.call.settings", {
							callId: call.callId,
							personaId: persona.id,
							voiceId,
							speed,
							language,
						}),
					t("common.saved"),
				);
				onClose();
			}}
		>
			<div className="c-field">
				<label htmlFor="c-call-voice">{t("call.settings.voice")}</label>
				<input id="c-call-voice" className="c-input" value={voiceId} onChange={e => setVoiceId(e.target.value)} />
			</div>
			<div className="c-field">
				<label htmlFor="c-call-speed">
					{t("call.settings.speed")}: {speed.toFixed(2)}×
				</label>
				<input
					id="c-call-speed"
					className="c-slider"
					type="range"
					min={0.5}
					max={2}
					step={0.05}
					value={speed}
					onChange={e => setSpeed(Number(e.target.value))}
				/>
			</div>
			<div className="c-field">
				<label htmlFor="c-call-lang">{t("call.settings.language")}</label>
				<select id="c-call-lang" className="c-select" value={language} onChange={e => setLanguage(e.target.value)}>
					{LANGUAGES.map(l => (
						<option key={l} value={l}>
							{l === "auto" ? t("call.settings.auto") : l.toUpperCase()}
						</option>
					))}
				</select>
			</div>
			<div className="c-row">
				<span className="c-spacer" />
				<button type="button" className="c-btn c-btn-sm" onClick={onClose}>
					{t("common.cancel")}
				</button>
				<button type="submit" className="c-btn c-btn-primary c-btn-sm">
					{t("call.settings.apply")}
				</button>
			</div>
		</form>
	);
}

function PostCall({ call }: { call: CallState }): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const ended = call.ended;
	return (
		<div className="c-call-overlay">
			<div
				className="c-postcall"
				role="dialog"
				aria-modal="true"
				aria-labelledby="c-postcall-title"
				data-testid="post-call"
			>
				<h2 id="c-postcall-title">{t("call.post.title")}</h2>
				<span>{t("call.post.duration", { time: formatDuration(ended?.durationMs ?? 0) })}</span>
				<span className="c-hint">{t("call.post.followups")}</span>
				{ended?.transcriptPath && client.platform.openPath && (
					<button
						type="button"
						className="c-btn"
						onClick={() => void run(async () => client.platform.openPath?.(ended.transcriptPath))}
					>
						{t("call.post.transcript")}
					</button>
				)}
				<strong>{t("call.post.how")}</strong>
				{ended?.rating ? (
					<span className="c-card-state" data-state="approved">
						{t("call.post.thanks")}
					</span>
				) : (
					<div className="c-rating">
						<button
							type="button"
							className="c-btn"
							onClick={() => void run(() => store.rateCall("good"))}
							data-testid="rate-good"
						>
							<IconThumbUp size={16} /> {t("call.post.good")}
						</button>
						<button type="button" className="c-btn" onClick={() => void run(() => store.rateCall("bad"))}>
							<IconThumbDown size={16} /> {t("call.post.bad")}
						</button>
					</div>
				)}
				<button
					type="button"
					className="c-btn c-btn-primary"
					onClick={() => store.closeCall()}
					data-testid="post-call-back"
				>
					{t("call.post.back")}
				</button>
			</div>
		</div>
	);
}

/** Control button whose pressed state comes only from daemon control events (never optimistic). */
function CallButton({
	label,
	pressed,
	icon,
	onClick,
	end,
	testId,
	disabled,
}: {
	label: string;
	pressed?: boolean;
	icon: React.ReactNode;
	onClick: () => void;
	end?: boolean;
	testId?: string;
	disabled?: boolean;
}): React.JSX.Element {
	return (
		<button
			type="button"
			className="c-call-btn"
			aria-pressed={pressed}
			data-end={end}
			onClick={onClick}
			aria-label={label}
			data-testid={testId}
			disabled={disabled}
		>
			<span aria-hidden="true">{icon}</span>
			<span>{label}</span>
		</button>
	);
}

export function CallScreen({ compact }: { compact?: boolean }): React.JSX.Element | null {
	const { store, client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const call = useCouncilState(s => s.call);
	const personas = useCouncilState(s => s.personas);
	const perception = useCouncilState(s => s.perception);
	const connection = useCouncilState(s => s.connection.status);
	useCouncilState(s => s.personaControls);
	useCouncilState(s => s.controls);
	const [pop, setPop] = useState<"voice" | "proactivity" | "add" | null>(null);
	const [pending, setPending] = useState<string | null>(null);
	const now = useTicker(1000);

	const participants = useMemo(
		() => (call?.personaIds ?? []).map(id => personaById(personas, id)).filter((p): p is Persona => Boolean(p)),
		[call?.personaIds, personas],
	);
	if (!call) return null;
	const primary = participants[0];
	const controls = participants.map(p => store.controlsFor(p.id));
	const all = (key: "mute" | "deaf" | "blind") => controls.length > 0 && controls.every(c => c[key]);
	const muted = all("mute");
	const deaf = all("deaf");
	const blind = all("blind");
	const ids = participants.map(p => p.id);
	const duration = call.activeSince ? now - call.activeSince : 0;
	const statusText =
		call.state === "connecting"
			? t("call.connecting")
			: call.state === "reconnecting" || connection !== "online"
				? t("call.reconnecting")
				: call.state === "lost"
					? t("call.lost")
					: formatDuration(duration);

	const toggle = (key: "mute" | "deaf" | "blind", next: boolean) => {
		setPending(key);
		void store
			.setControl(key, next, ids)
			.catch(err => store.toast(errorText(err, t), "error"))
			.finally(() => setPending(null));
	};

	const setLevel = (level: ProactivityLevel) => {
		if (!primary) return;
		void run(async () =>
			store.upsertPersona(
				await client.call("council.persona.upsert", {
					persona: { ...primary, proactivity: { ...primary.proactivity, level } },
				}),
			),
		);
	};

	const captions = call.captions.slice(-2);
	const color = primary?.avatar.type === "shape" ? primary.avatar.color : undefined;
	const others = personas.filter(p => !ids.includes(p.id) && !p.hidden);
	const avatarSize = compact ? 220 : 340;

	return (
		<section
			className="c-call"
			style={{ "--c-call-color": color } as React.CSSProperties}
			aria-label={`${t("chat.call")}: ${participants.map(p => p.name).join(", ")}`}
			data-testid="call-screen"
			data-call-state={call.state}
		>
			<div className="c-call-top">
				<div className="c-call-title">
					<strong className="c-row">
						{participants.length === 1 ? (
							<PersonaName persona={primary} />
						) : (
							participants.map(p => p.name).join(", ")
						)}
					</strong>
					<span data-testid="call-timer" aria-live="polite">
						{statusText}
					</span>
				</div>
				<div className="c-pills">
					{perception ? (
						<>
							<span className="c-pill" data-on={perception.screen} data-testid="pill-screen">
								<i aria-hidden="true" />
								{perception.screen ? t("call.seesScreen") : t("call.screenOff")}
							</span>
							<span className="c-pill" data-on={perception.mic} data-testid="pill-mic">
								<i aria-hidden="true" />
								{perception.mic ? t("call.hears") : t("call.notHearing")}
							</span>
						</>
					) : (
						<span className="c-pill" data-on="unknown" data-testid="pill-capture-unknown">
							<i aria-hidden="true" />
							{t("call.captureUnknown")}
						</span>
					)}
				</div>
			</div>
			<div className="c-call-stage">
				{participants.length > 1 ? (
					<div className="c-row" style={{ gap: 48 }}>
						{participants.map(p => (
							<div
								key={p.id}
								style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}
							>
								<CallAvatar persona={p} call={call} size={Math.round(avatarSize * 0.6)} />
								<span>{p.name}</span>
							</div>
						))}
					</div>
				) : (
					<CallAvatar persona={primary} call={call} size={avatarSize} />
				)}
			</div>
			<div className="c-captions" aria-live="polite" data-testid="captions">
				{deaf && <p data-final="true">{t("call.captionsOnly")}</p>}
				{captions.map(c => (
					<p key={c.id} data-final={c.final}>
						{participants.length > 1 && c.personaId ? `${personaById(personas, c.personaId)?.name}: ` : ""}
						{c.text}
					</p>
				))}
			</div>
			{pop === "voice" && primary && <PopoverVoice persona={primary} call={call} onClose={() => setPop(null)} />}
			{pop === "proactivity" && primary && (
				<div className="c-call-pop" role="dialog" aria-label={t("call.proactivity")}>
					<label className="c-label" htmlFor="c-proactivity">
						{t("call.proactivity")}: {t(`proactivity.${primary.proactivity.level}` as StringKey)}
					</label>
					<input
						id="c-proactivity"
						className="c-slider"
						type="range"
						min={0}
						max={3}
						step={1}
						value={LEVELS.indexOf(primary.proactivity.level)}
						aria-valuetext={t(`proactivity.${primary.proactivity.level}` as StringKey)}
						onChange={e => setLevel(LEVELS[Number(e.target.value)])}
						data-testid="proactivity-slider"
					/>
					<div className="c-row" style={{ justifyContent: "space-between" }}>
						{LEVELS.map(l => (
							<span key={l} className="c-hint">
								{t(`proactivity.${l}` as StringKey)}
							</span>
						))}
					</div>
				</div>
			)}
			{pop === "add" && (
				<div className="c-call-pop" role="dialog" aria-label={t("call.addTitle")}>
					<strong>{t("call.addTitle")}</strong>
					{others.map(p => (
						<button
							key={p.id}
							type="button"
							className="c-menu-item"
							onClick={() => {
								setPop(null);
								void run(async () => {
									await client.presence("council.call.invite", { callId: call.callId, personaId: p.id });
									store.set(s =>
										s.call ? { call: { ...s.call, personaIds: [...s.call.personaIds, p.id] } } : {},
									);
								});
							}}
						>
							<Avatar persona={p} size={28} /> {p.name}
						</button>
					))}
				</div>
			)}
			<div className="c-call-controls" role="toolbar" aria-label={t("chat.call")}>
				<CallButton
					label={muted ? t("call.muted") : t("call.mute")}
					pressed={muted}
					icon={muted ? <IconMicOff /> : <IconMic />}
					onClick={() => toggle("mute", !muted)}
					testId="call-mute"
					disabled={pending === "mute"}
				/>
				<CallButton
					label={deaf ? t("call.audioOffActive") : t("call.audioOff")}
					pressed={deaf}
					icon={deaf ? <IconVolumeOff /> : <IconVolume />}
					onClick={() => toggle("deaf", !deaf)}
					testId="call-audio"
					disabled={pending === "deaf"}
				/>
				<CallButton
					label={blind ? t("call.screenHidden") : t("call.screen")}
					pressed={blind}
					icon={blind ? <IconScreenOff /> : <IconScreen />}
					onClick={() => toggle("blind", !blind)}
					testId="call-screen-toggle"
					disabled={pending === "blind"}
				/>
				{!compact && (
					<>
						<CallButton
							label={t("call.proactivity")}
							pressed={pop === "proactivity"}
							icon={<IconSliders />}
							onClick={() => setPop(pop === "proactivity" ? null : "proactivity")}
							testId="call-proactivity"
						/>
						<CallButton
							label={t("call.voice")}
							pressed={pop === "voice"}
							icon={<IconWaves />}
							onClick={() => setPop(pop === "voice" ? null : "voice")}
						/>
						<CallButton
							label={t("call.addPersona")}
							pressed={pop === "add"}
							icon={<IconPlus />}
							onClick={() => setPop(pop === "add" ? null : "add")}
						/>
					</>
				)}
				{client.platform.pip && (
					<CallButton
						label={t("call.minimize")}
						icon={<IconPip />}
						testId="call-pip"
						onClick={() =>
							void run(async () => {
								await client.platform.pip?.open(
									{ callId: call.callId, chatId: call.chatId, startedAt: call.activeSince ?? call.startedAt },
									primary?.name ?? "",
								);
								store.navigate({ name: "chats", chatId: call.chatId });
							})
						}
					/>
				)}
				<CallButton
					label={t("call.end")}
					end
					icon={<IconPhoneEnd />}
					onClick={() => void store.endCall()}
					testId="call-end"
				/>
			</div>
			{(call.state === "reconnecting" || (connection !== "online" && call.state !== "ended")) &&
				call.state !== "lost" && (
					<div className="c-call-overlay" role="status" aria-live="polite">
						<div className="c-pill" style={{ height: 40, fontSize: 14 }}>
							{t("call.reconnecting")}
						</div>
					</div>
				)}
			{call.state === "lost" && (
				<div className="c-call-overlay" role="alert">
					<div className="c-postcall">
						<h2>{t("call.lost")}</h2>
						<div className="c-row">
							<button
								type="button"
								className="c-btn c-btn-primary"
								onClick={() =>
									void store.startCall(call.chatId).catch(err => store.toast(errorText(err, t), "error"))
								}
							>
								<IconPhone size={16} /> {t("call.redial")}
							</button>
							<button type="button" className="c-btn" onClick={() => void store.endCall()}>
								{t("call.end")}
							</button>
						</div>
					</div>
				</div>
			)}
			{call.state === "ended" && <PostCall call={call} />}
		</section>
	);
}

/** Floating PiP window body (role "pip"): avatar, timer, captions, mic/audio, expand, end. */
export function PipView(): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const call = useCouncilState(s => s.call);
	const personas = useCouncilState(s => s.personas);
	useCouncilState(s => s.personaControls);
	useCouncilState(s => s.controls);
	const now = useTicker(1000);
	useEffect(() => {
		if (call?.state === "ended") void client.platform.pip?.close();
	}, [call?.state, client]);
	if (!call) return <div className="c-pip" />;
	const persona = personaById(personas, call.personaIds[0]);
	const ids = call.personaIds;
	const controls = ids.map(id => store.controlsFor(id));
	const muted = controls.length > 0 && controls.every(c => c.mute);
	const deaf = controls.length > 0 && controls.every(c => c.deaf);
	const caption = call.captions.at(-1);
	const color = persona?.avatar.type === "shape" ? persona.avatar.color : undefined;
	return (
		<div className="c-pip" style={{ "--c-call-color": color } as React.CSSProperties} data-testid="pip">
			<div className="c-call-title" style={{ alignItems: "center" }}>
				<strong>{persona?.name}</strong>
				<span>{formatDuration(now - (call.activeSince ?? call.startedAt))}</span>
			</div>
			<CallAvatar persona={persona} call={call} size={150} />
			<p style={{ margin: 0, minHeight: 40, textAlign: "center", fontSize: 13 }} aria-live="polite">
				{caption?.text}
			</p>
			<div className="c-row">
				<CallButton
					label={muted ? t("call.muted") : t("call.mute")}
					pressed={muted}
					icon={muted ? <IconMicOff size={18} /> : <IconMic size={18} />}
					onClick={() =>
						void store.setControl("mute", !muted, ids).catch(err => store.toast(errorText(err, t), "error"))
					}
				/>
				<CallButton
					label={deaf ? t("call.audioOffActive") : t("call.audioOff")}
					pressed={deaf}
					icon={deaf ? <IconVolumeOff size={18} /> : <IconVolume size={18} />}
					onClick={() =>
						void store.setControl("deaf", !deaf, ids).catch(err => store.toast(errorText(err, t), "error"))
					}
				/>
				<CallButton
					label={t("call.expand")}
					icon={<IconExpand size={18} />}
					onClick={() => void client.platform.pip?.expand(call.callId)}
				/>
				<CallButton
					label={t("call.end")}
					end
					icon={<IconPhoneEnd size={18} />}
					onClick={() => void store.endCall()}
				/>
			</div>
		</div>
	);
}
