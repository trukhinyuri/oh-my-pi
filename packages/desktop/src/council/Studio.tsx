/** Persona studio: create from a template in ≤ 3 steps (permissions explained first), and full editing:
 * profile, avatar (shape/upload/VRM/generate), voice preview, SOUL, temperament, lens, subject + consent
 * (polkit-gated), models per role, limits, version rollback. */
import type { ConsentRecord, ModelStage, Persona, SubjectClass } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import type { AvatarCatalogEntry } from "./client";
import { errorText, personaById, useCouncilState, useUi } from "./context";
import { type StringKey, useI18n } from "./i18n";
import { IconChats, IconEye, IconMic, IconPhone, IconPlay, IconPlus, IconShield, IconSparkle } from "./icons";
import { Avatar, StateView, useAction } from "./parts";

const SHAPES = ["circle", "squircle", "blob", "hex"];
const COLORS = ["#0A84FF", "#30D158", "#BF5AF2", "#FF9F0A", "#FF453A", "#64D2FF", "#5E5CE6", "#AC8E68"];
const SUBJECTS: SubjectClass[] = ["fictional", "self", "public_figure", "consenting", "family", "deceased"];
const NEEDS_CONSENT: SubjectClass[] = ["consenting", "family"];
const STAGES: ModelStage[] = [
	"extract",
	"leak",
	"verdict",
	"verdict2",
	"render",
	"chat",
	"salience",
	"perception",
	"edd",
];
const TEMPERAMENT = ["openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism"] as const;
type Template = { id: string; title: string; persona: Partial<Persona> };

function slug(name: string): string {
	const base = name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-|-$/g, "");
	return `${base || "persona"}-${Date.now().toString(36)}`;
}

export function blankPersona(name: string, template?: Partial<Persona>): Persona {
	const now = new Date().toISOString();
	return {
		id: slug(name),
		name,
		kind: "colleague",
		title: "",
		primary: false,
		avatar: { type: "shape", shape: "circle", color: COLORS[0] },
		voice: { engine: "default", voiceId: "default", speed: 1, language: "auto" },
		soul: "",
		temperament: { openness: 0.5, conscientiousness: 0.5, extraversion: 0.5, agreeableness: 0.5, neuroticism: 0.3 },
		lens: { domains: [], checklist: [] },
		subject: { class: "fictional", context: "private" },
		proactivity: { level: "ask_first", maxUnsolicitedPerHour: 2 },
		models: {},
		toolCaps: [],
		budgets: { maxRunsPerDay: 50, maxTokensPerDay: 400_000 },
		version: 1,
		createdAt: now,
		updatedAt: now,
		...template,
	};
}

/** Speaks a preview line with the system speech engine (the daemon's TTS speaks in calls). */
function speak(text: string, persona: Persona): void {
	if (!("speechSynthesis" in window)) return;
	const utterance = new SpeechSynthesisUtterance(text);
	utterance.rate = persona.voice.speed;
	if (persona.voice.language !== "auto") utterance.lang = persona.voice.language;
	window.speechSynthesis.cancel();
	window.speechSynthesis.speak(utterance);
}

function subjectProblem(persona: Persona, consents: ConsentRecord[], t: (k: StringKey) => string): string | null {
	const subject = persona.subject;
	const realPerson = subject.class !== "fictional" && subject.class !== "self";
	if (subject.context === "work" && realPerson && subject.class !== "public_figure") {
		const consent = consents.find(c => c.id === subject.consentId && !c.revokedAt);
		if (!consent) return t("studio.workRefused");
	}
	if (NEEDS_CONSENT.includes(subject.class) && !consents.some(c => c.id === subject.consentId && !c.revokedAt)) {
		return t("studio.consentNeeded");
	}
	return null;
}

function AvatarEditor({ persona, onChange }: { persona: Persona; onChange: (p: Persona) => void }): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const [prompt, setPrompt] = useState("");
	const [generating, setGenerating] = useState(false);
	const shape =
		persona.avatar.type === "shape" ? persona.avatar : { type: "shape" as const, shape: "circle", color: COLORS[0] };
	return (
		<div className="c-grid-2">
			<div>
				<div className="c-label">{t("studio.avatar.shape")}</div>
				<div className="c-row" style={{ margin: "8px 0 16px" }}>
					{SHAPES.map(s => (
						<button
							key={s}
							type="button"
							className="c-tile"
							style={{ padding: 8 }}
							aria-pressed={persona.avatar.type === "shape" && shape.shape === s}
							aria-label={s}
							onClick={() => onChange({ ...persona, avatar: { ...shape, shape: s } })}
						>
							<Avatar persona={{ ...persona, avatar: { ...shape, shape: s } }} size={40} decorative />
						</button>
					))}
				</div>
				<div className="c-label">{t("studio.avatar.color")}</div>
				<div className="c-row" style={{ margin: "8px 0 16px", flexWrap: "wrap" }}>
					{COLORS.map(c => (
						<button
							key={c}
							type="button"
							aria-label={c}
							aria-pressed={shape.color === c}
							onClick={() => onChange({ ...persona, avatar: { ...shape, color: c } })}
							style={{
								width: 28,
								height: 28,
								borderRadius: "50%",
								background: c,
								border: shape.color === c ? "3px solid var(--c-text)" : "2px solid transparent",
								cursor: "pointer",
							}}
						/>
					))}
				</div>
			</div>
			<div>
				<div className="c-row" style={{ flexWrap: "wrap", marginBottom: 12 }}>
					{client.platform.pickFiles && (
						<>
							<button
								type="button"
								className="c-btn c-btn-sm"
								onClick={() =>
									void run(async () => {
										const [file] = (await client.platform.pickFiles?.("avatar-image")) ?? [];
										if (file) onChange({ ...persona, avatar: { type: "image", path: file.path } });
									})
								}
							>
								{t("studio.avatar.upload")}
							</button>
							<button
								type="button"
								className="c-btn c-btn-sm"
								onClick={() =>
									void run(async () => {
										const [file] = (await client.platform.pickFiles?.("avatar-vrm")) ?? [];
										if (file) onChange({ ...persona, avatar: { type: "vrm", path: file.path, licence: "" } });
									})
								}
							>
								{t("studio.avatar.vrm")}
							</button>
						</>
					)}
				</div>
				{persona.avatar.type === "vrm" && (
					<div className="c-field">
						<label htmlFor="c-vrm-licence">{t("studio.avatar.licence")}</label>
						<input
							id="c-vrm-licence"
							className="c-input"
							value={persona.avatar.licence}
							onChange={e =>
								onChange({
									...persona,
									avatar: {
										type: "vrm",
										path: persona.avatar.type === "vrm" ? persona.avatar.path : "",
										licence: e.target.value,
									},
								})
							}
						/>
						<span className="c-hint">{persona.avatar.path}</span>
					</div>
				)}
				<div className="c-field">
					<label htmlFor="c-avatar-prompt">{t("studio.avatar.prompt")}</label>
					<div className="c-row">
						<input
							id="c-avatar-prompt"
							className="c-input"
							value={prompt}
							onChange={e => setPrompt(e.target.value)}
						/>
						<button
							type="button"
							className="c-btn c-btn-sm"
							disabled={!prompt.trim() || generating}
							onClick={() => {
								setGenerating(true);
								void run(async () => {
									const res = await client.call("council.persona.generateAvatar", {
										id: persona.id,
										prompt: prompt.trim(),
									});
									onChange({
										...persona,
										avatar: { type: "image", path: client.platform.mediaUrl(res.path) || res.path },
									});
								}).finally(() => setGenerating(false));
							}}
						>
							<IconSparkle size={14} />{" "}
							{generating ? t("studio.avatar.generating") : t("studio.avatar.generate")}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}

/** Licence-verified default VRM avatars: download on demand (SHA-256 pinned), pick; licence/credit always shown. */
function AvatarCatalog({
	persona,
	onChange,
}: {
	persona: Persona;
	onChange: (p: Persona) => void;
}): React.JSX.Element | null {
	const { client, store } = useUi();
	const { t, locale } = useI18n();
	const avatars = client.platform.avatars;
	const [entries, setEntries] = useState<AvatarCatalogEntry[] | null>(null);
	const [progress, setProgress] = useState<Record<string, number>>({});
	const [busy, setBusy] = useState<Record<string, boolean>>({});

	useEffect(() => {
		if (!avatars) return;
		let alive = true;
		avatars
			.list()
			.then(list => alive && setEntries(list))
			.catch(err => alive && store.toast(errorText(err, t), "error"));
		const off = avatars.onProgress(p => setProgress(s => ({ ...s, [p.id]: p.total > 0 ? p.received / p.total : 0 })));
		return () => {
			alive = false;
			off();
		};
	}, [avatars, store, t]);

	if (!avatars) return null;
	const download = async (entry: AvatarCatalogEntry) => {
		setBusy(s => ({ ...s, [entry.id]: true }));
		try {
			await avatars.download(entry.id);
			setEntries(await avatars.list());
		} catch (err) {
			store.toast(errorText(err, t), "error");
		} finally {
			setBusy(s => ({ ...s, [entry.id]: false }));
			setProgress(s => ({ ...s, [entry.id]: 0 }));
		}
	};
	const numberLocale = locale === "ru" ? "ru-RU" : "en-GB";
	return (
		<section style={{ marginTop: 16 }} aria-labelledby="c-avatar-catalog" data-testid="avatar-catalog">
			<div className="c-label" id="c-avatar-catalog">
				{t("studio.avatarCatalog.title")}
			</div>
			<p className="c-hint">{t("studio.avatarCatalog.lead")}</p>
			{entries === null ? (
				<StateView kind="loading" />
			) : (
				<div className="c-grid-2">
					{entries.map(entry => {
						const selected =
							persona.avatar.type === "vrm" && entry.path !== null && persona.avatar.path === entry.path;
						return (
							<div
								key={entry.id}
								className="c-tile"
								aria-current={selected}
								data-testid={`avatar-${entry.id}`}
								style={{ cursor: "default" }}
							>
								<strong>{entry.name}</strong>
								<span>
									{entry.author} · VRM {entry.vrmVersion} ·{" "}
									{t("studio.avatarCatalog.size", {
										mb: (entry.bytes / 1_048_576).toLocaleString(numberLocale, { maximumFractionDigits: 1 }),
									})}
								</span>
								<span>
									{t("studio.avatarCatalog.licence")}:{" "}
									<a href={entry.licenceUrl} target="_blank" rel="noreferrer noopener">
										{entry.licence}
									</a>
									{" · "}
									<a href={entry.pageUrl} target="_blank" rel="noreferrer noopener">
										{t("studio.avatarCatalog.source")}
									</a>
								</span>
								{entry.installed && (
									<span className="c-kind" data-trust="evidence">
										{t("studio.avatarCatalog.verified")}
									</span>
								)}
								<div className="c-row">
									{entry.installed && entry.path ? (
										<button
											type="button"
											className="c-btn c-btn-sm c-btn-primary"
											disabled={selected}
											onClick={() => {
												if (entry.path)
													onChange({
														...persona,
														avatar: { type: "vrm", path: entry.path, licence: entry.credit },
													});
											}}
											data-testid={`avatar-select-${entry.id}`}
										>
											{selected ? t("studio.avatarCatalog.selected") : t("studio.avatarCatalog.select")}
										</button>
									) : (
										<button
											type="button"
											className="c-btn c-btn-sm"
											disabled={busy[entry.id]}
											onClick={() => void download(entry)}
											data-testid={`avatar-download-${entry.id}`}
										>
											{busy[entry.id]
												? t("studio.avatarCatalog.downloading", {
														p: Math.round((progress[entry.id] ?? 0) * 100),
													})
												: t("studio.avatarCatalog.download")}
										</button>
									)}
								</div>
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}

function VoiceEditor({ persona, onChange }: { persona: Persona; onChange: (p: Persona) => void }): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	return (
		<>
			<div className="c-grid-2">
				<div className="c-field">
					<label htmlFor="c-voice-id">{t("studio.voice")}</label>
					<input
						id="c-voice-id"
						className="c-input"
						value={persona.voice.voiceId}
						onChange={e => onChange({ ...persona, voice: { ...persona.voice, voiceId: e.target.value } })}
					/>
				</div>
				<div className="c-field">
					<label htmlFor="c-voice-lang">{t("studio.language")}</label>
					<select
						id="c-voice-lang"
						className="c-select"
						value={persona.voice.language}
						onChange={e => onChange({ ...persona, voice: { ...persona.voice, language: e.target.value } })}
					>
						<option value="auto">{t("call.settings.auto")}</option>
						<option value="ru">Русский</option>
						<option value="en">English</option>
					</select>
				</div>
			</div>
			<div className="c-field">
				<label htmlFor="c-voice-speed">
					{t("studio.speed")}: {persona.voice.speed.toFixed(2)}×
				</label>
				<input
					id="c-voice-speed"
					className="c-slider"
					type="range"
					min={0.5}
					max={2}
					step={0.05}
					value={persona.voice.speed}
					onChange={e => onChange({ ...persona, voice: { ...persona.voice, speed: Number(e.target.value) } })}
				/>
			</div>
			<div className="c-row">
				<button
					type="button"
					className="c-btn c-btn-sm"
					onClick={() => speak(t("studio.voicePreviewText", { name: persona.name }), persona)}
				>
					<IconPlay size={14} /> {t("studio.voicePreview")}
				</button>
				{client.platform.pickFiles && (
					<button
						type="button"
						className="c-btn c-btn-sm"
						onClick={() =>
							void run(async () => {
								const [file] = (await client.platform.pickFiles?.("voice-reference")) ?? [];
								if (file) onChange({ ...persona, voice: { ...persona.voice, referenceAudio: file.path } });
							})
						}
					>
						<IconMic size={14} /> {t("studio.voiceRef")}
					</button>
				)}
				{persona.voice.referenceAudio && <span className="c-hint">{persona.voice.referenceAudio}</span>}
			</div>
		</>
	);
}

function SubjectEditor({
	persona,
	onChange,
	consents,
	onConsents,
}: {
	persona: Persona;
	onChange: (p: Persona) => void;
	consents: ConsentRecord[];
	onConsents: (list: ConsentRecord[]) => void;
}): React.JSX.Element {
	const { client, store } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const [scope, setScope] = useState("");
	const [signedText, setSignedText] = useState("");
	const [art9, setArt9] = useState(false);
	const [modalities, setModalities] = useState<ConsentRecord["modalities"]>(["text"]);
	const subject = persona.subject;
	const realPerson = subject.class !== "fictional" && subject.class !== "self";
	const own = consents.filter(c => c.personaId === persona.id);
	const problem = subjectProblem(persona, consents, t);

	const record = () =>
		void run(async () => {
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signedText));
			const sha = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
			const created = await client.presence("council.consent.record", {
				record: {
					personaId: persona.id,
					subjectName: subject.realName ?? persona.name,
					scope,
					modalities,
					art9Explicit: art9,
					hrUse: false,
					signedTextSha256: sha,
				},
			});
			onConsents([...consents, created]);
			onChange({ ...persona, subject: { ...subject, consentId: created.id } });
		}, t("studio.consent.recorded"));

	return (
		<>
			<div className="c-grid-2">
				<div className="c-field">
					<label htmlFor="c-subject">{t("studio.subject")}</label>
					<select
						id="c-subject"
						className="c-select"
						value={subject.class}
						onChange={e =>
							onChange({ ...persona, subject: { ...subject, class: e.target.value as SubjectClass } })
						}
					>
						{SUBJECTS.map(s => (
							<option key={s} value={s}>
								{t(`studio.subject.${s}` as StringKey)}
							</option>
						))}
					</select>
				</div>
				<div className="c-field">
					<label htmlFor="c-context">{t("studio.context")}</label>
					<select
						id="c-context"
						className="c-select"
						value={subject.context}
						onChange={e =>
							onChange({ ...persona, subject: { ...subject, context: e.target.value as "private" | "work" } })
						}
					>
						<option value="private">{t("studio.context.private")}</option>
						<option value="work">{t("studio.context.work")}</option>
					</select>
				</div>
			</div>
			{realPerson && (
				<div className="c-field">
					<label htmlFor="c-realname">{t("studio.realName")}</label>
					<input
						id="c-realname"
						className="c-input"
						value={subject.realName ?? ""}
						onChange={e => onChange({ ...persona, subject: { ...subject, realName: e.target.value } })}
					/>
				</div>
			)}
			{problem && (
				<div className="c-banner" data-tone="warn" role="alert" style={{ borderRadius: 10, marginBottom: 16 }}>
					<IconShield size={16} /> {problem}
				</div>
			)}
			{realPerson && (
				<div className="c-panel">
					<div className="c-card-title">{t("studio.consent.list")}</div>
					{own.map(c => (
						<div key={c.id} className="c-row" style={{ padding: "6px 0" }}>
							<span className="c-spacer">
								{c.subjectName} · {c.scope} · {c.modalities.join(", ")}
								{c.revokedAt && ` · ${t("watch.status.revoked")}`}
							</span>
							{!c.revokedAt && (
								<button
									type="button"
									className="c-btn c-btn-sm c-btn-danger"
									onClick={() =>
										void run(async () => {
											const res = await client.presence("council.consent.revoke", { id: c.id });
											onConsents(
												consents.map(x =>
													x.id === c.id ? { ...x, revokedAt: new Date().toISOString() } : x,
												),
											);
											return res;
										}).then(
											res =>
												res &&
												store.toast(t("studio.consent.revoked", { path: res.receiptPath }), "success"),
										)
									}
								>
									{t("studio.consent.revoke")}
								</button>
							)}
						</div>
					))}
					<div className="c-field">
						<label htmlFor="c-consent-scope">{t("studio.consent.scope")}</label>
						<input
							id="c-consent-scope"
							className="c-input"
							value={scope}
							onChange={e => setScope(e.target.value)}
						/>
					</div>
					<div className="c-field">
						<span className="c-label">{t("studio.consent.modalities")}</span>
						<div className="c-row">
							{(["text", "voice", "image", "code"] as const).map(m => (
								<button
									key={m}
									type="button"
									className="c-chip"
									aria-pressed={modalities.includes(m)}
									onClick={() =>
										setModalities(list => (list.includes(m) ? list.filter(x => x !== m) : [...list, m]))
									}
								>
									{m}
								</button>
							))}
						</div>
					</div>
					<label className="c-row" style={{ marginBottom: 12 }}>
						<input type="checkbox" checked={art9} onChange={e => setArt9(e.target.checked)} />
						{t("studio.consent.art9")}
					</label>
					<div className="c-field">
						<label htmlFor="c-consent-text">{t("studio.consent.text")}</label>
						<textarea
							id="c-consent-text"
							className="c-textarea"
							value={signedText}
							onChange={e => setSignedText(e.target.value)}
						/>
					</div>
					<div className="c-row">
						<span className="c-hint c-spacer">{t("studio.consent.polkit")}</span>
						<button
							type="button"
							className="c-btn c-btn-primary c-btn-sm"
							disabled={!scope.trim() || !signedText.trim()}
							onClick={record}
						>
							{t("studio.consent.record")}
						</button>
					</div>
				</div>
			)}
		</>
	);
}

function TemplateWizard({
	templates,
	consents,
	onConsents,
}: {
	templates: Template[] | null;
	consents: ConsentRecord[];
	onConsents: (l: ConsentRecord[]) => void;
}): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const [step, setStep] = useState(0);
	const [draft, setDraft] = useState<Persona | null>(null);
	const [permissionsSeen, setPermissionsSeen] = useState(false);
	const problem = draft ? subjectProblem(draft, consents, t) : null;

	const pick = (template?: Template) => {
		setDraft(blankPersona(template?.persona.name ?? "", template?.persona));
		setStep(1);
	};
	const create = () => {
		if (!draft) return;
		void run(async () => {
			const created = await client.call("council.persona.upsert", { persona: { ...draft, id: slug(draft.name) } });
			store.upsertPersona(created);
			const chats = await client.call("council.chat.list", {});
			store.set({ chats });
			const chat = chats.find(c => c.kind === "direct" && c.personaIds.includes(created.id));
			store.navigate(chat ? { name: "chats", chatId: chat.id } : { name: "studio", personaId: created.id });
		}, t("studio.created"));
	};

	return (
		<div className="c-page-inner" data-testid="studio-wizard">
			<h2>{t("studio.new")}</h2>
			<div
				className="c-steps"
				role="progressbar"
				aria-valuemin={1}
				aria-valuemax={3}
				aria-valuenow={step + 1}
				aria-label={t("studio.new")}
			>
				{[0, 1, 2].map(i => (
					<div key={i} className="c-step" data-done={i <= step} />
				))}
			</div>
			{step === 0 && (
				<>
					<h3>{t("studio.templates.title")}</h3>
					{templates === null ? (
						<StateView kind="loading" />
					) : (
						<div className="c-grid-3">
							{templates.map(tpl => (
								<button
									key={tpl.id}
									type="button"
									className="c-tile"
									onClick={() => pick(tpl)}
									data-testid={`template-${tpl.id}`}
								>
									<Avatar persona={blankPersona(tpl.title, tpl.persona)} size={44} />
									<strong>{tpl.title}</strong>
									<span>{tpl.persona.title}</span>
								</button>
							))}
							<button type="button" className="c-tile" onClick={() => pick()}>
								<IconPlus size={28} />
								<strong>{t("studio.blank")}</strong>
								<span>{t("studio.blankHint")}</span>
							</button>
						</div>
					)}
				</>
			)}
			{step === 1 && draft && (
				<div className="c-panel">
					<div className="c-grid-2">
						<div className="c-field">
							<label htmlFor="c-new-name">{t("studio.name")}</label>
							<input
								id="c-new-name"
								className="c-input"
								autoFocus
								value={draft.name}
								onChange={e => setDraft({ ...draft, name: e.target.value })}
								data-testid="studio-name"
							/>
						</div>
						<div className="c-field">
							<label htmlFor="c-new-title">{t("studio.titleField")}</label>
							<input
								id="c-new-title"
								className="c-input"
								value={draft.title}
								onChange={e => setDraft({ ...draft, title: e.target.value })}
							/>
						</div>
					</div>
					<div className="c-field">
						<span className="c-label">{t("studio.kind")}</span>
						<div className="c-segmented" role="radiogroup" aria-label={t("studio.kind")}>
							{(["colleague", "friend"] as const).map(k => (
								<button
									key={k}
									type="button"
									role="radio"
									aria-checked={draft.kind === k}
									onClick={() => setDraft({ ...draft, kind: k })}
								>
									{t(`studio.kind.${k}`)}
								</button>
							))}
						</div>
					</div>
					<SubjectEditor persona={draft} onChange={setDraft} consents={consents} onConsents={onConsents} />
					<div className="c-row">
						<button type="button" className="c-btn" onClick={() => setStep(0)}>
							{t("common.back")}
						</button>
						<span className="c-spacer" />
						<button
							type="button"
							className="c-btn c-btn-primary"
							disabled={!draft.name.trim() || Boolean(problem)}
							onClick={() => setStep(2)}
							data-testid="studio-next"
						>
							{t("common.next")}
						</button>
					</div>
				</div>
			)}
			{step === 2 && draft && (
				<>
					{!permissionsSeen ? (
						<div
							className="c-panel"
							role="dialog"
							aria-labelledby="c-perm-title"
							data-testid="permissions-explainer"
						>
							<h3 id="c-perm-title" style={{ marginTop: 0 }} className="c-row">
								<IconEye /> {t("studio.permissions.title")}
							</h3>
							<p>{t("studio.permissions.body")}</p>
							<p className="c-hint">{t("privacy.noEmotion")}</p>
							<button
								type="button"
								className="c-btn c-btn-primary"
								onClick={() => setPermissionsSeen(true)}
								data-testid="permissions-ok"
							>
								{t("studio.permissions.ok")}
							</button>
						</div>
					) : (
						<div className="c-panel">
							<AvatarEditor persona={draft} onChange={setDraft} />
							<AvatarCatalog persona={draft} onChange={setDraft} />
							<VoiceEditor persona={draft} onChange={setDraft} />
							<div className="c-row" style={{ marginTop: 20 }}>
								<button type="button" className="c-btn" onClick={() => setStep(1)}>
									{t("common.back")}
								</button>
								<span className="c-spacer" />
								<button
									type="button"
									className="c-btn c-btn-primary"
									onClick={create}
									data-testid="studio-create"
								>
									{t("common.create")}
								</button>
							</div>
						</div>
					)}
				</>
			)}
		</div>
	);
}

type Tab = "profile" | "character" | "voice" | "expertise" | "limits" | "consent";
const TABS: Tab[] = ["profile", "character", "voice", "expertise", "limits", "consent"];

function PersonaEditor({
	persona,
	consents,
	onConsents,
}: {
	persona: Persona;
	consents: ConsentRecord[];
	onConsents: (l: ConsentRecord[]) => void;
}): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const [draft, setDraft] = useState(persona);
	const [tab, setTab] = useState<Tab>("profile");
	const [rollbackTo, setRollbackTo] = useState(Math.max(1, persona.version - 1));
	useEffect(() => setDraft(persona), [persona]);
	const dirty = JSON.stringify(draft) !== JSON.stringify(persona);
	const problem = subjectProblem(draft, consents, t);
	const csv = (v: string[]) => v.join(", ");
	const parse = (v: string) =>
		v
			.split(",")
			.map(s => s.trim())
			.filter(Boolean);

	return (
		<div className="c-page-inner" data-testid="persona-editor">
			<div className="c-row" style={{ marginBottom: 16 }}>
				<Avatar persona={draft} size={56} />
				<div className="c-spacer">
					<h2>{draft.name}</h2>
					<span className="c-hint">{t("studio.version", { v: persona.version })}</span>
				</div>
				<button
					type="button"
					className="c-btn c-btn-primary"
					disabled={!dirty || Boolean(problem)}
					onClick={() =>
						void run(
							async () => store.upsertPersona(await client.call("council.persona.upsert", { persona: draft })),
							t("common.saved"),
						)
					}
					data-testid="studio-save"
				>
					{t("common.save")}
				</button>
			</div>
			<div className="c-segmented" role="tablist" style={{ marginBottom: 20, flexWrap: "wrap" }}>
				{TABS.map(x => (
					<button key={x} type="button" role="tab" aria-selected={tab === x} onClick={() => setTab(x)}>
						{t(`studio.tab.${x}` as StringKey)}
					</button>
				))}
			</div>
			<div className="c-panel">
				{tab === "profile" && (
					<>
						<div className="c-grid-2">
							<div className="c-field">
								<label htmlFor="c-ed-name">{t("studio.name")}</label>
								<input
									id="c-ed-name"
									className="c-input"
									value={draft.name}
									onChange={e => setDraft({ ...draft, name: e.target.value })}
								/>
							</div>
							<div className="c-field">
								<label htmlFor="c-ed-title">{t("studio.titleField")}</label>
								<input
									id="c-ed-title"
									className="c-input"
									value={draft.title}
									onChange={e => setDraft({ ...draft, title: e.target.value })}
								/>
							</div>
							<div className="c-field">
								<label htmlFor="c-ed-kind">{t("studio.kind")}</label>
								<select
									id="c-ed-kind"
									className="c-select"
									value={draft.kind}
									onChange={e => setDraft({ ...draft, kind: e.target.value as Persona["kind"] })}
								>
									<option value="colleague">{t("studio.kind.colleague")}</option>
									<option value="friend">{t("studio.kind.friend")}</option>
								</select>
							</div>
							<div className="c-field">
								<label htmlFor="c-ed-section">{t("studio.section")}</label>
								<input
									id="c-ed-section"
									className="c-input"
									value={draft.section ?? ""}
									onChange={e => setDraft({ ...draft, section: e.target.value || undefined })}
								/>
							</div>
						</div>
						<label className="c-row">
							<input
								type="checkbox"
								checked={draft.primary}
								onChange={e => setDraft({ ...draft, primary: e.target.checked })}
							/>
							{t("studio.primary")}
						</label>
					</>
				)}
				{tab === "character" && (
					<>
						<div className="c-field">
							<label htmlFor="c-ed-soul">{t("studio.soul")}</label>
							<textarea
								id="c-ed-soul"
								className="c-textarea"
								rows={6}
								value={draft.soul}
								onChange={e => setDraft({ ...draft, soul: e.target.value })}
							/>
							<span className="c-hint">{t("studio.soulHint")}</span>
						</div>
						<h3>{t("studio.temperament")}</h3>
						{TEMPERAMENT.map(k => (
							<div key={k} className="c-field">
								<label htmlFor={`c-t-${k}`}>
									{t(`studio.t.${k}` as StringKey)}: {Math.round(draft.temperament[k] * 100)}
								</label>
								<input
									id={`c-t-${k}`}
									className="c-slider"
									type="range"
									min={0}
									max={1}
									step={0.05}
									value={draft.temperament[k]}
									onChange={e =>
										setDraft({ ...draft, temperament: { ...draft.temperament, [k]: Number(e.target.value) } })
									}
								/>
							</div>
						))}
						<h3>{t("studio.proactivity")}</h3>
						<div className="c-grid-2">
							<div className="c-field">
								<label htmlFor="c-ed-pro">{t("studio.proactivity")}</label>
								<select
									id="c-ed-pro"
									className="c-select"
									value={draft.proactivity.level}
									onChange={e =>
										setDraft({
											...draft,
											proactivity: {
												...draft.proactivity,
												level: e.target.value as Persona["proactivity"]["level"],
											},
										})
									}
								>
									{(["silent", "ask_first", "normal", "chatty"] as const).map(l => (
										<option key={l} value={l}>
											{t(`proactivity.${l}`)}
										</option>
									))}
								</select>
							</div>
							<div className="c-field">
								<label htmlFor="c-ed-maxh">
									{t("studio.maxPerHour", { n: draft.proactivity.maxUnsolicitedPerHour })}
								</label>
								<input
									id="c-ed-maxh"
									className="c-input"
									type="number"
									min={0}
									max={30}
									value={draft.proactivity.maxUnsolicitedPerHour}
									onChange={e =>
										setDraft({
											...draft,
											proactivity: { ...draft.proactivity, maxUnsolicitedPerHour: Number(e.target.value) },
										})
									}
								/>
							</div>
							<div className="c-field">
								<label htmlFor="c-ed-hours">{t("studio.activeHours")}</label>
								<input
									id="c-ed-hours"
									className="c-input"
									placeholder="09:00-19:00"
									value={draft.proactivity.activeHours ?? ""}
									onChange={e =>
										setDraft({
											...draft,
											proactivity: { ...draft.proactivity, activeHours: e.target.value || undefined },
										})
									}
								/>
							</div>
						</div>
					</>
				)}
				{tab === "voice" && (
					<>
						<AvatarEditor persona={draft} onChange={setDraft} />
						<AvatarCatalog persona={draft} onChange={setDraft} />
						<h3>{t("studio.voice")}</h3>
						<VoiceEditor persona={draft} onChange={setDraft} />
					</>
				)}
				{tab === "expertise" && (
					<>
						<div className="c-field">
							<label htmlFor="c-ed-domains">{t("studio.lensDomains")}</label>
							<input
								id="c-ed-domains"
								className="c-input"
								value={csv(draft.lens.domains)}
								onChange={e => setDraft({ ...draft, lens: { ...draft.lens, domains: parse(e.target.value) } })}
							/>
						</div>
						<div className="c-field">
							<label htmlFor="c-ed-check">{t("studio.lensChecklist")}</label>
							<input
								id="c-ed-check"
								className="c-input"
								value={csv(draft.lens.checklist)}
								onChange={e =>
									setDraft({ ...draft, lens: { ...draft.lens, checklist: parse(e.target.value) } })
								}
							/>
							<span className="c-hint">{t("studio.lensHint")}</span>
						</div>
					</>
				)}
				{tab === "limits" && (
					<>
						<h3 style={{ marginTop: 0 }}>{t("studio.models")}</h3>
						<table className="c-table">
							<thead>
								<tr>
									<th scope="col">role</th>
									<th scope="col">{t("settings.models.main")}</th>
									<th scope="col">{t("settings.models.local")}</th>
								</tr>
							</thead>
							<tbody>
								{STAGES.map(stage => (
									<tr key={stage}>
										<td>{stage}</td>
										{(["main", "local"] as const).map(install => (
											<td key={install}>
												<input
													className="c-input"
													aria-label={`${stage} ${install}`}
													value={draft.models[install]?.[stage] ?? ""}
													disabled={install === "local" && stage === "verdict2"}
													onChange={e =>
														setDraft({
															...draft,
															models: {
																...draft.models,
																[install]: {
																	...draft.models[install],
																	[stage]: e.target.value || undefined,
																},
															},
														})
													}
												/>
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
						<h3>{t("studio.budget")}</h3>
						<div className="c-grid-2">
							<div className="c-field">
								<label htmlFor="c-ed-runs">{t("studio.maxRuns")}</label>
								<input
									id="c-ed-runs"
									className="c-input"
									type="number"
									min={0}
									value={draft.budgets.maxRunsPerDay}
									onChange={e =>
										setDraft({
											...draft,
											budgets: { ...draft.budgets, maxRunsPerDay: Number(e.target.value) },
										})
									}
								/>
							</div>
							<div className="c-field">
								<label htmlFor="c-ed-tokens">{t("studio.maxTokens")}</label>
								<input
									id="c-ed-tokens"
									className="c-input"
									type="number"
									min={0}
									step={1000}
									value={draft.budgets.maxTokensPerDay}
									onChange={e =>
										setDraft({
											...draft,
											budgets: { ...draft.budgets, maxTokensPerDay: Number(e.target.value) },
										})
									}
								/>
							</div>
						</div>
						{persona.version > 1 && (
							<div className="c-row">
								<label htmlFor="c-rollback" className="c-label">
									{t("studio.rollback")}
								</label>
								<input
									id="c-rollback"
									className="c-input"
									style={{ width: 90 }}
									type="number"
									min={1}
									max={persona.version - 1}
									value={rollbackTo}
									onChange={e => setRollbackTo(Number(e.target.value))}
								/>
								<button
									type="button"
									className="c-btn c-btn-sm"
									onClick={() =>
										void run(
											async () =>
												store.upsertPersona(
													await client.call("council.persona.rollback", {
														id: persona.id,
														version: rollbackTo,
													}),
												),
											t("common.saved"),
										)
									}
								>
									{t("studio.rollback")}
								</button>
							</div>
						)}
					</>
				)}
				{tab === "consent" && (
					<SubjectEditor persona={draft} onChange={setDraft} consents={consents} onConsents={onConsents} />
				)}
			</div>
		</div>
	);
}

export function StudioPage({ personaId, template }: { personaId?: string; template?: boolean }): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const personas = useCouncilState(s => s.personas);
	const connection = useCouncilState(s => s.connection.status);
	const [templates, setTemplates] = useState<Template[] | null>(null);
	const [consents, setConsents] = useState<ConsentRecord[]>([]);
	const persona = personaById(personas, personaId);
	const visible = useMemo(() => personas.filter(p => !p.hidden), [personas]);
	const run = useAction();

	useEffect(() => {
		if (connection !== "online") return;
		void client
			.call("council.persona.templates", {})
			.then(setTemplates)
			.catch(() => setTemplates([]));
		void client
			.call("council.consent.list", {})
			.then(setConsents)
			.catch(() => setConsents([]));
	}, [client, connection]);

	if (connection !== "online" && (template || !persona)) {
		return (
			<div className="c-page">
				<StateView kind="offline" title={t("state.offline.title")} body={t("state.offline.body")} />
			</div>
		);
	}
	return (
		<div className="c-page">
			{template || !personaId ? (
				template || visible.length === 0 ? (
					<TemplateWizard templates={templates} consents={consents} onConsents={setConsents} />
				) : (
					<div className="c-page-inner">
						<h2>{t("studio.title")}</h2>
						<p className="c-page-lead">{t("studio.lead")}</p>
						<div className="c-grid-3">
							{visible.map(p => (
								<div key={p.id} className="c-tile c-persona-card" data-testid={`persona-card-${p.id}`}>
									<button
										type="button"
										className="c-persona-card-main"
										title={t("studio.edit")}
										onClick={() => store.navigate({ name: "studio", personaId: p.id })}
									>
										<Avatar persona={p} size={44} decorative />
										<strong>{p.name}</strong>
										<span>{p.title}</span>
									</button>
									<div className="c-persona-card-actions">
										<button
											type="button"
											className="c-btn c-btn-sm"
											data-testid={`persona-write-${p.id}`}
											onClick={() => void run(() => store.openPersonaChat(p.id))}
										>
											<IconChats size={16} />
											{t("persona.write")}
										</button>
										<button
											type="button"
											className="c-btn c-btn-sm c-btn-primary"
											data-testid={`persona-call-${p.id}`}
											onClick={() => void run(() => store.callPersona(p.id))}
										>
											<IconPhone size={16} />
											{t("chat.call")}
										</button>
									</div>
								</div>
							))}
							<button
								type="button"
								className="c-tile"
								onClick={() => store.navigate({ name: "studio", template: true })}
								data-testid="studio-new"
							>
								<IconPlus size={28} />
								<strong>{t("studio.new")}</strong>
							</button>
						</div>
					</div>
				)
			) : persona ? (
				<PersonaEditor persona={persona} consents={consents} onConsents={setConsents} />
			) : (
				<StateView kind="empty" title={t("list.noResults")} />
			)}
		</div>
	);
}
