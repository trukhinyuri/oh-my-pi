/** Shared council building blocks: avatar with state motion, persona name, ticks, designed states, toasts. */
import type { ChatMessage, Persona, PersonaActivity } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { errorText, isRealPersonPersona, type LocalePref, useCouncilState, useUi } from "./context";
import { useI18n } from "./i18n";
import { IconAlert, IconCheck, IconCheckDouble, IconClock, IconLock, IconOffline } from "./icons";

const SHAPE_PATHS: Record<string, string> = {
	circle: "M50 6a44 44 0 1 1 0 88a44 44 0 1 1 0-88Z",
	squircle: "M50 6C88 6 94 12 94 50S88 94 50 94 6 88 6 50 12 6 50 6Z",
	blob: "M52 7c20 1 38 14 40 36 2 20-9 43-33 48-24 6-48-6-52-30C3 39 18 6 52 7Z",
	hex: "M50 5 89 27.5v45L50 95 11 72.5v-45L50 5Z",
};

function initials(name: string): string {
	const parts = name.trim().split(/\s+/);
	return (parts.length > 1 ? `${parts[0][0]}${parts[1][0]}` : name.slice(0, 2)).toUpperCase();
}

export interface AvatarProps {
	persona: Persona | undefined;
	size: number;
	activity?: PersonaActivity;
	/** 0..1 speech amplitude from viseme events; animates the mouth / core. */
	level?: number;
	/** Draws eyes (blink + gaze) and a mouth: the full-bleed call avatar. */
	face?: boolean;
	gaze?: { x: number; y: number };
	viseme?: "aa" | "ih" | "ou" | "ee" | "oh" | "sil";
	showStatus?: boolean;
	/** Purely visual (inside a labelled control): hidden from assistive tech, no initials. */
	decorative?: boolean;
}

const MOUTH: Record<string, { w: number; h: number }> = {
	aa: { w: 14, h: 10 },
	ih: { w: 16, h: 5 },
	ou: { w: 8, h: 8 },
	ee: { w: 18, h: 4 },
	oh: { w: 11, h: 9 },
	sil: { w: 12, h: 1.5 },
};

/** Shape avatar with state motion (idle/ack/thinking/speaking/listening/working/waiting/blocked/done). */
export function Avatar({
	persona,
	size,
	activity = "idle",
	level = 0,
	face,
	gaze,
	viseme,
	showStatus,
	decorative,
}: AvatarProps): React.JSX.Element {
	const id = useId();
	const { t } = useI18n();
	const [blink, setBlink] = useState(false);
	useEffect(() => {
		if (!face) return;
		let timer: Timer;
		const schedule = () => {
			timer = setTimeout(
				() => {
					setBlink(true);
					timer = setTimeout(() => {
						setBlink(false);
						schedule();
					}, 140);
				},
				2600 + Math.random() * 3200,
			);
		};
		schedule();
		return () => clearTimeout(timer);
	}, [face]);

	const color = persona?.avatar.type === "shape" ? persona.avatar.color : "#5e5ce6";
	const shape =
		persona?.avatar.type === "shape" ? (SHAPE_PATHS[persona.avatar.shape] ?? SHAPE_PATHS.circle) : SHAPE_PATHS.circle;
	const label = persona ? `${persona.name} — ${t(`activity.${activity}`)}` : "";
	const scale = activity === "speaking" ? 1 + 0.06 * level : 1;
	const mouth = MOUTH[viseme ?? "sil"] ?? MOUTH.sil;
	const mouthH = activity === "speaking" ? Math.max(1.5, mouth.h * (0.4 + level)) : 1.5;
	const gx = (gaze?.x ?? 0) * 3;
	const gy = (gaze?.y ?? 0) * 2;
	const statusState =
		activity === "blocked" ? "blocked" : activity === "waiting" ? "waiting" : activity === "idle" ? "idle" : "active";
	const image = persona?.avatar.type === "image" ? persona.avatar.path : null;

	return (
		<span
			className="c-avatar"
			data-activity={activity}
			style={{ width: size, height: size }}
			role={decorative ? undefined : "img"}
			aria-label={decorative ? undefined : label}
			aria-hidden={decorative || undefined}
		>
			<svg width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
				<defs>
					<radialGradient id={`${id}-g`} cx="35%" cy="30%" r="80%">
						<stop offset="0%" stopColor={color} stopOpacity="0.95" />
						<stop offset="100%" stopColor={color} stopOpacity="0.62" />
					</radialGradient>
					<clipPath id={`${id}-clip`}>
						<path d={shape} />
					</clipPath>
				</defs>
				{(activity === "listening" || activity === "speaking") && (
					<path className="c-avatar-ring" d={shape} fill="none" stroke={color} strokeWidth="3" opacity="0.5" />
				)}
				<g className="c-avatar-core" style={{ transform: `scale(${scale})` }}>
					{image ? (
						<image
							href={image}
							x="0"
							y="0"
							width="100"
							height="100"
							clipPath={`url(#${id}-clip)`}
							preserveAspectRatio="xMidYMid slice"
						/>
					) : (
						<path d={shape} fill={`url(#${id}-g)`} />
					)}
					{!image && !face && !decorative && (
						<text
							x="50"
							y="50"
							textAnchor="middle"
							dominantBaseline="central"
							fontSize="34"
							fontWeight="600"
							fill="#fff"
							fontFamily="inherit"
						>
							{persona ? initials(persona.name) : ""}
						</text>
					)}
					{!image && face && (
						<g fill="#fff">
							<ellipse cx={38 + gx} cy={42 + gy} rx="4.2" ry={blink ? 0.6 : 5} />
							<ellipse cx={62 + gx} cy={42 + gy} rx="4.2" ry={blink ? 0.6 : 5} />
							{activity === "speaking" ? (
								<ellipse cx="50" cy="66" rx={mouth.w / 2} ry={mouthH / 2} opacity="0.95" />
							) : (
								<path
									d="M41 64 Q50 71 59 64"
									stroke="#fff"
									strokeWidth="3.2"
									strokeLinecap="round"
									fill="none"
								/>
							)}
						</g>
					)}
				</g>
				{(activity === "thinking" || activity === "working") && (
					<g className="c-avatar-orbit">
						<circle cx="50" cy="3" r="4" fill={color} />
						<circle cx="50" cy="97" r="2.6" fill={color} opacity="0.6" />
					</g>
				)}
				{activity === "done" && (
					<g className="c-avatar-check">
						<circle cx="80" cy="80" r="14" fill="#30d158" />
						<path d="m73 80 5 5 9-10" stroke="#fff" strokeWidth="4" fill="none" strokeLinecap="round" />
					</g>
				)}
			</svg>
			{showStatus && <span className="c-avatar-status" data-state={statusState} />}
		</span>
	);
}

export function PersonaName({
	persona,
	fallback,
}: {
	persona: Persona | undefined;
	fallback?: string;
}): React.JSX.Element {
	const { t } = useI18n();
	return (
		<>
			<span>{persona?.name ?? fallback ?? ""}</span>
			{isRealPersonPersona(persona) && (
				<span className="c-sim-badge" title={t("common.simulationHint")}>
					{t("common.simulation")}
				</span>
			)}
		</>
	);
}

/** Delivery ticks: clock → ✓ → ✓✓ → blue ✓✓ (processed). */
export function Ticks({ status }: { status: ChatMessage["status"] }): React.JSX.Element {
	const { t } = useI18n();
	const label = t(`tick.${status}`);
	return (
		<span className="c-tick" data-status={status} role="img" aria-label={label} title={label}>
			{status === "pending" ? (
				<IconClock size={13} />
			) : status === "sent" ? (
				<IconCheck size={14} />
			) : (
				<IconCheckDouble size={15} />
			)}
		</span>
	);
}

export type StateKind = "empty" | "loading" | "error" | "offline" | "permission";

export function StateView({
	kind,
	title,
	body,
	action,
	icon,
}: {
	kind: StateKind;
	title?: string;
	body?: string;
	action?: React.ReactNode;
	icon?: React.ReactNode;
}): React.JSX.Element {
	const { t } = useI18n();
	if (kind === "loading") {
		return (
			<div className="c-state" role="status" aria-live="polite">
				<div style={{ width: 240, display: "flex", flexDirection: "column", gap: 10 }}>
					<div className="c-skeleton" style={{ height: 14, width: "70%" }} />
					<div className="c-skeleton" style={{ height: 14, width: "100%" }} />
					<div className="c-skeleton" style={{ height: 14, width: "45%" }} />
				</div>
				<p>{title ?? t("state.loading")}</p>
			</div>
		);
	}
	const defaultIcon =
		kind === "offline" ? (
			<IconOffline size={30} />
		) : kind === "permission" ? (
			<IconLock size={30} />
		) : kind === "error" ? (
			<IconAlert size={30} />
		) : null;
	return (
		<div
			className="c-state"
			data-tone={kind === "error" ? "error" : undefined}
			role={kind === "error" ? "alert" : undefined}
		>
			{(icon ?? defaultIcon) && <div className="c-state-icon">{icon ?? defaultIcon}</div>}
			{title && <h2>{title}</h2>}
			{body && <p>{body}</p>}
			{action}
		</div>
	);
}

export function Toasts(): React.JSX.Element {
	const toasts = useCouncilState(s => s.toasts);
	return (
		<div className="c-toasts" role="status" aria-live="polite">
			{toasts.map(toast => (
				<div key={toast.id} className="c-toast" data-tone={toast.tone}>
					{toast.text}
				</div>
			))}
		</div>
	);
}

export function Switch({
	checked,
	onChange,
	label,
	disabled,
}: {
	checked: boolean;
	onChange: (next: boolean) => void;
	label: string;
	disabled?: boolean;
}): React.JSX.Element {
	return (
		<button
			type="button"
			role="switch"
			className="c-switch"
			aria-checked={checked}
			aria-label={label}
			disabled={disabled}
			onClick={() => onChange(!checked)}
		/>
	);
}

/** Runs a council action with uniform error toasts; returns the result or undefined on failure. */
export function useAction(): <T>(fn: () => Promise<T>, success?: string) => Promise<T | undefined> {
	const { store } = useUi();
	const { t } = useI18n();
	return useCallback(
		async <T,>(fn: () => Promise<T>, success?: string): Promise<T | undefined> => {
			try {
				const result = await fn();
				if (success) store.toast(success, "success");
				return result;
			} catch (err) {
				store.toast(errorText(err, t), "error");
				return undefined;
			}
		},
		[store, t],
	);
}

/** Interface language: Auto (system) / Русский / English. Shared by onboarding, the first-run banner and Settings. */
export function LocaleSwitch({ testIdPrefix = "locale" }: { testIdPrefix?: string }): React.JSX.Element {
	const { localePref, setLocalePref } = useUi();
	const { t } = useI18n();
	const choices: LocalePref[] = ["ru", "en", "auto"];
	return (
		<div className="c-segmented" role="radiogroup" aria-label={t("settings.language")}>
			{choices.map(p => (
				<button
					key={p}
					type="button"
					role="radio"
					aria-checked={localePref === p}
					onClick={() => setLocalePref(p)}
					data-testid={`${testIdPrefix}-${p}`}
				>
					{p === "auto" ? t("settings.language.auto") : p === "ru" ? "Русский" : "English"}
				</button>
			))}
		</div>
	);
}
