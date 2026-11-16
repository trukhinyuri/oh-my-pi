/** Chat: bubbles, ticks, typing, voice notes, attachments, reply/quote, threads, one reaction, edit ≤ 15 min,
 * pins ≤ 3, starred, search, disappearing messages, media & links, cards, verdict chip then streamed say, Stop now,
 * group room with @mentions and side-by-side independent verdicts. */
import type { Chat, ChatMessage, Persona, PersonaActivity } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CardView, SystemCardRow } from "./Cards";
import { GroupAvatar } from "./ChatList";
import { errorText, personaById, useCouncilState, useUi } from "./context";
import { formatDay, formatDuration, formatTime, type StringKey, useI18n } from "./i18n";
import {
	IconClose,
	IconCopy,
	IconEdit,
	IconFile,
	IconLink,
	IconMic,
	IconMore,
	IconPaperclip,
	IconPhone,
	IconPin,
	IconReply,
	IconSearch,
	IconSend,
	IconSmile,
	IconStar,
	IconStarFilled,
	IconStop,
	IconThread,
	IconTimer,
} from "./icons";
import { Avatar, PersonaName, StateView, Ticks, useAction } from "./parts";
import { BUSY_ACTIVITIES, EDIT_WINDOW_MS, MAX_PINNED_MESSAGES } from "./store";
import { VoiceNotePlayer, VoiceRecorder } from "./VoiceNote";

const REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const URL_RE = /https?:\/\/[^\s<>"')]+/g;
const DISAPPEARING = [0, 24, 168, 2160] as const;

type SidePanel =
	| { kind: "thread"; rootId: string }
	| { kind: "search" }
	| { kind: "media" }
	| { kind: "starred" }
	| { kind: "pinned" }
	| null;

function Linkified({ text }: { text: string }): React.JSX.Element {
	const parts: React.ReactNode[] = [];
	let last = 0;
	for (const match of text.matchAll(URL_RE)) {
		const index = match.index ?? 0;
		if (index > last) parts.push(text.slice(last, index));
		parts.push(
			<a key={index} href={match[0]} target="_blank" rel="noreferrer noopener">
				{match[0]}
			</a>,
		);
		last = index + match[0].length;
	}
	if (last < text.length) parts.push(text.slice(last));
	return <>{parts}</>;
}

function visibleNow(message: ChatMessage, now: number): boolean {
	return !message.expiresAt || Date.parse(message.expiresAt) > now;
}

interface MessageProps {
	message: ChatMessage;
	chat: Chat;
	personas: Persona[];
	all: ChatMessage[];
	streaming: boolean;
	showSender: boolean;
	threadCount: number;
	highlight: boolean;
	onReply(m: ChatMessage): void;
	onEdit(m: ChatMessage): void;
	onThread(m: ChatMessage): void;
	onJump(id: string): void;
}

function MessageRow({
	message,
	chat,
	personas,
	all,
	streaming,
	showSender,
	threadCount,
	highlight,
	onReply,
	onEdit,
	onThread,
	onJump,
}: MessageProps): React.JSX.Element {
	const { client, store } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const [emojiOpen, setEmojiOpen] = useState(false);
	const [pinOpen, setPinOpen] = useState(false);
	const isYuri = message.author.type === "yuri";
	const persona = message.author.type === "persona" ? personaById(personas, message.author.personaId) : undefined;
	const quoted = message.replyTo ? all.find(m => m.id === message.replyTo) : undefined;
	const yuriReaction = message.reactions.yuri;
	const reactionValues = Object.values(message.reactions);
	const editable = isYuri && Date.now() - Date.parse(message.at) < EDIT_WINDOW_MS && !message.id.startsWith("local:");
	const local = message.id.startsWith("local:");
	const systemCards = (message.cards ?? []).filter(c => c.type === "position_change" || c.type === "routine_event");
	const inlineCards = (message.cards ?? []).filter(c => c.type !== "position_change" && c.type !== "routine_event");
	const chip = message.verdictChip;

	const setPin = (pinned: boolean, durationHours?: 24 | 168 | 720) => {
		setPinOpen(false);
		if (pinned && all.filter(m => m.pinned).length >= MAX_PINNED_MESSAGES) {
			store.toast(t("chat.pinLimit"), "error");
			return;
		}
		void run(async () =>
			store.updateMessage(await client.call("council.chat.pin", { messageId: message.id, pinned, durationHours })),
		);
	};

	return (
		<>
			{systemCards.map(card => (
				<SystemCardRow key={card.id} card={card} chip={chip} />
			))}
			{(message.text || message.voiceNote || message.attachments?.length || inlineCards.length || chip) && (
				<div
					className="c-msg"
					data-author={message.author.type}
					data-highlight={highlight}
					data-testid={`msg-${message.id}`}
					id={`council-msg-${message.id}`}
				>
					{showSender && chat.kind === "group" && persona && (
						<span
							className="c-msg-sender"
							style={{ color: persona.avatar.type === "shape" ? persona.avatar.color : undefined }}
						>
							{persona.name}
						</span>
					)}
					{!local && (
						<div className="c-msg-actions" role="toolbar" aria-label={t("chat.react")}>
							<button
								type="button"
								className="c-icon-btn"
								aria-label={t("chat.reply")}
								title={t("chat.reply")}
								onClick={() => onReply(message)}
							>
								<IconReply size={15} />
							</button>
							<button
								type="button"
								className="c-icon-btn"
								aria-label={t("chat.react")}
								title={t("chat.react")}
								aria-expanded={emojiOpen}
								onClick={() => setEmojiOpen(v => !v)}
							>
								<IconSmile size={15} />
							</button>
							<button
								type="button"
								className="c-icon-btn"
								aria-label={t("chat.thread")}
								title={t("chat.thread")}
								onClick={() => onThread(message)}
							>
								<IconThread size={15} />
							</button>
							<button
								type="button"
								className="c-icon-btn"
								aria-label={message.starred ? t("chat.unstar") : t("chat.star")}
								title={message.starred ? t("chat.unstar") : t("chat.star")}
								aria-pressed={Boolean(message.starred)}
								onClick={() =>
									void run(async () =>
										store.updateMessage(
											await client.call("council.chat.star", {
												messageId: message.id,
												starred: !message.starred,
											}),
										),
									)
								}
							>
								{message.starred ? <IconStarFilled size={15} /> : <IconStar size={15} />}
							</button>
							<button
								type="button"
								className="c-icon-btn"
								aria-label={message.pinned ? t("chat.unpin") : t("chat.pin")}
								title={message.pinned ? t("chat.unpin") : t("chat.pin")}
								aria-pressed={Boolean(message.pinned)}
								onClick={() => (message.pinned ? setPin(false) : setPinOpen(v => !v))}
							>
								<IconPin size={15} />
							</button>
							{editable && (
								<button
									type="button"
									className="c-icon-btn"
									aria-label={t("chat.edit")}
									title={t("chat.editWindow")}
									onClick={() => onEdit(message)}
								>
									<IconEdit size={15} />
								</button>
							)}
							<button
								type="button"
								className="c-icon-btn"
								aria-label={t("chat.copy")}
								title={t("chat.copy")}
								onClick={() => {
									void navigator.clipboard.writeText(message.text);
									store.toast(t("common.copied"), "success");
								}}
							>
								<IconCopy size={15} />
							</button>
						</div>
					)}
					{emojiOpen && (
						<div className="c-emoji-pop" role="menu" style={isYuri ? { right: 0 } : { left: 0 }}>
							{REACTIONS.map(emoji => (
								<button
									key={emoji}
									type="button"
									role="menuitemradio"
									aria-checked={yuriReaction === emoji}
									aria-pressed={yuriReaction === emoji}
									aria-label={emoji}
									onClick={() => {
										setEmojiOpen(false);
										void run(async () =>
											store.updateMessage(
												await client.call("council.chat.react", {
													messageId: message.id,
													emoji: yuriReaction === emoji ? null : emoji,
												}),
											),
										);
									}}
								>
									{emoji}
								</button>
							))}
						</div>
					)}
					{pinOpen && (
						<div className="c-menu" role="menu" style={{ top: 18, ...(isYuri ? { right: 0 } : { left: 0 }) }}>
							{([24, 168, 720] as const).map(h => (
								<button
									key={h}
									type="button"
									role="menuitem"
									className="c-menu-item"
									onClick={() => setPin(true, h)}
								>
									{t("chat.pinFor")} {t(`chat.pin.${h}` as StringKey)}
								</button>
							))}
						</div>
					)}
					{chip && (
						<span
							className="c-verdict-chip"
							data-undetermined={chip.choice === "undetermined"}
							data-testid="verdict-chip"
							title={t("chat.confidence", { p: Math.round(chip.confidence * 100) })}
						>
							{chip.choice === "undetermined" ? t("chat.verdictUndetermined") : chip.label}
							<small>{Math.round(chip.confidence * 100)}%</small>
						</span>
					)}
					{message.text || message.voiceNote || message.attachments?.length || inlineCards.length ? (
						<div className="c-bubble">
							{quoted && (
								<button type="button" className="c-quote" onClick={() => onJump(quoted.id)}>
									<b>
										{quoted.author.type === "yuri"
											? t("common.you")
											: personaById(personas, quoted.author.personaId)?.name}
									</b>
									{quoted.text || t("list.voiceNote")}
								</button>
							)}
							{message.attachments?.map((att, i) => {
								const url = att.path ? client.platform.mediaUrl(att.path) : "";
								return (
									<button
										key={`${att.path}-${i}`}
										type="button"
										className="c-attachment"
										disabled={!client.platform.openPath || !att.path}
										onClick={() => void client.platform.openPath?.(att.path)}
									>
										{att.mime.startsWith("image/") && url ? (
											<img src={url} alt={att.name} />
										) : (
											<IconFile size={18} />
										)}
										{!(att.mime.startsWith("image/") && url) && att.name}
									</button>
								);
							})}
							{message.voiceNote &&
								(message.voiceNote.path && client.platform.mediaUrl(message.voiceNote.path) ? (
									<VoiceNotePlayer
										src={client.platform.mediaUrl(message.voiceNote.path)}
										durationMs={message.voiceNote.durationMs}
										transcript={message.voiceNote.transcript}
									/>
								) : (
									<div className="c-transcript">
										🎤 {formatDuration(message.voiceNote.durationMs)} ·{" "}
										{message.voiceNote.transcript || t("list.voiceNote")}
									</div>
								))}
							{message.residency === "desktop_only" && <span className="c-kind">{t("chat.residency")}</span>}
							{message.text && <Linkified text={message.text} />}
							{streaming && <span className="c-caret" aria-hidden="true" />}
							{inlineCards.map(card => (
								<CardView key={card.id} card={card} />
							))}
							<span className="c-msg-meta">
								{message.pinned && <IconPin size={11} />}
								{message.starred && <IconStarFilled size={11} />}
								{message.expiresAt && (
									<IconTimer
										size={11}
										title={t("chat.expires", { when: formatTime(message.expiresAt, locale) })}
									/>
								)}
								{message.editedAt && <span>{t("chat.edited")}</span>}
								{message.aiGenerated && <span className="c-sr-only">{t("common.aiGenerated")}</span>}
								<time dateTime={message.at}>{formatTime(message.at, locale)}</time>
								{isYuri && <Ticks status={message.status} />}
							</span>
						</div>
					) : null}
					{reactionValues.length > 0 && (
						<div className="c-reactions">
							{reactionValues.map((emoji, i) => (
								<span key={`${emoji}-${i}`} className="c-reaction">
									{emoji}
								</span>
							))}
						</div>
					)}
					{threadCount > 0 && (
						<button type="button" className="c-thread-link" onClick={() => onThread(message)}>
							{t("chat.threadReplies", { n: threadCount })}
						</button>
					)}
				</div>
			)}
		</>
	);
}

function TypingRow({
	personas,
	busy,
}: {
	personas: Persona[];
	busy: Array<{ id: string; activity: PersonaActivity }>;
}): React.JSX.Element | null {
	const { t } = useI18n();
	if (busy.length === 0) return null;
	const first = busy[0];
	const name = personaById(personas, first.id)?.name ?? "";
	const key: StringKey =
		first.activity === "working"
			? "chat.working"
			: first.activity === "thinking" || first.activity === "ack"
				? "chat.thinking"
				: "chat.typing";
	return (
		<div className="c-typing" role="status" aria-live="polite" data-testid="typing">
			<i />
			<i />
			<i />
			<span>{t(key, { name })}</span>
		</div>
	);
}

/** Side-by-side independent verdicts of a group room for the latest issue that more than one persona judged. */
function GroupVerdicts({
	messages,
	personas,
}: {
	messages: ChatMessage[];
	personas: Persona[];
}): React.JSX.Element | null {
	const { t } = useI18n();
	const latest = useMemo(() => {
		const byIssue = new Map<string, Map<string, NonNullable<ChatMessage["verdictChip"]>>>();
		let lastIssue: string | null = null;
		for (const m of messages) {
			if (m.author.type !== "persona" || !m.verdictChip) continue;
			const map = byIssue.get(m.verdictChip.issueId) ?? new Map();
			map.set(m.author.personaId, m.verdictChip);
			byIssue.set(m.verdictChip.issueId, map);
			if (map.size > 1) lastIssue = m.verdictChip.issueId;
		}
		return lastIssue ? (byIssue.get(lastIssue) ?? null) : null;
	}, [messages]);
	if (!latest) return null;
	const entries = [...latest.entries()];
	const agree = new Set(entries.map(([, v]) => String(v.choice))).size === 1;
	return (
		<section className="c-verdicts" aria-label={t("chat.verdicts.title")} data-testid="group-verdicts">
			<div style={{ gridColumn: "1 / -1" }} className="c-row">
				<strong style={{ fontSize: "var(--c-text-sm)" }}>{t("chat.verdicts.title")}</strong>
				<span className="c-kind" data-trust={agree ? "evidence" : "testimony"}>
					{agree ? t("chat.verdicts.agree") : t("chat.verdicts.disagree")}
				</span>
			</div>
			{entries.map(([personaId, chip]) => {
				const persona = personaById(personas, personaId);
				return (
					<div key={personaId} className="c-verdict-card">
						<header>
							<Avatar persona={persona} size={24} />
							{persona?.name}
						</header>
						<span
							className="c-verdict-chip"
							data-undetermined={chip.choice === "undetermined"}
							style={{ alignSelf: "flex-start" }}
						>
							{chip.choice === "undetermined" ? t("chat.verdictUndetermined") : chip.label}
							<small>{Math.round(chip.confidence * 100)}%</small>
						</span>
					</div>
				);
			})}
		</section>
	);
}

interface ComposerProps {
	chat: Chat;
	personas: Persona[];
	busy: boolean;
	replyTo: ChatMessage | null;
	editing: ChatMessage | null;
	threadId?: string;
	onClearContext(): void;
	compact?: boolean;
}

function Composer({
	chat,
	personas,
	busy,
	replyTo,
	editing,
	threadId,
	onClearContext,
	compact,
}: ComposerProps): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const [text, setText] = useState("");
	const [recording, setRecording] = useState(false);
	const [attachments, setAttachments] = useState<NonNullable<ChatMessage["attachments"]>>([]);
	const [mention, setMention] = useState<{ query: string; index: number } | null>(null);
	const ref = useRef<HTMLTextAreaElement>(null);

	useEffect(() => {
		if (editing) setText(editing.text);
		ref.current?.focus();
	}, [editing]);
	useEffect(() => {
		if (replyTo) ref.current?.focus();
	}, [replyTo]);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(180, el.scrollHeight)}px`;
	}, [text]);

	const members = chat.personaIds.map(id => personaById(personas, id)).filter((p): p is Persona => Boolean(p));
	const mentionOptions = mention
		? members.filter(p => p.name.toLowerCase().startsWith(mention.query.toLowerCase()))
		: [];

	const submit = () => {
		const body = text.trim();
		if (editing) {
			if (!body) return;
			void run(async () =>
				store.updateMessage(await client.call("council.chat.edit", { messageId: editing.id, text: body })),
			);
			setText("");
			onClearContext();
			return;
		}
		if (!body && attachments.length === 0) return;
		void store.send(chat.id, {
			text: body,
			replyTo: replyTo?.id,
			threadId,
			attachments: attachments.length ? attachments : undefined,
		});
		setText("");
		setAttachments([]);
		onClearContext();
	};

	const insertMention = (persona: Persona) => {
		const el = ref.current;
		const caret = el?.selectionStart ?? text.length;
		const before = text.slice(0, caret).replace(/@[\p{L}\p{N}_-]*$/u, `@${persona.name} `);
		setText(before + text.slice(caret));
		setMention(null);
		requestAnimationFrame(() => el?.focus());
	};

	const onRecorded = useCallback(
		(blob: Blob, durationMs: number) => {
			setRecording(false);
			void run(async () => {
				const path = await client.platform.saveVoiceNote(blob);
				await store.send(chat.id, { text: "", replyTo: replyTo?.id, threadId, voiceNote: { path, durationMs } });
			});
		},
		[client, store, chat.id, replyTo, threadId, run],
	);
	const onCancelRec = useCallback(() => setRecording(false), []);
	const onDenied = useCallback(() => {
		setRecording(false);
		store.toast(t("chat.micDenied"), "error");
	}, [store, t]);

	return (
		<div className="c-composer" style={{ position: "relative" }}>
			{busy && !compact && (
				<button
					type="button"
					className="c-btn c-btn-sm c-stop-now"
					data-testid="stop-now"
					onClick={() => void run(() => client.call("council.chat.stop", { chatId: chat.id }))}
				>
					<IconStop size={12} /> {t("chat.stopNow")}
				</button>
			)}
			{(replyTo || editing) && (
				<div className="c-composer-context">
					<span>
						<b>
							{editing
								? t("chat.editing")
								: t("chat.replyingTo", {
										name:
											replyTo?.author.type === "persona"
												? (personaById(personas, replyTo.author.personaId)?.name ?? "")
												: t("common.you"),
									})}
						</b>
						{" — "}
						{(editing ?? replyTo)?.text}
					</span>
					<button
						type="button"
						className="c-icon-btn"
						aria-label={t("common.cancel")}
						onClick={() => {
							setText("");
							onClearContext();
						}}
					>
						<IconClose size={16} />
					</button>
				</div>
			)}
			{attachments.length > 0 && (
				<div className="c-row" style={{ flexWrap: "wrap" }}>
					{attachments.map(att => (
						<span key={att.path} className="c-chip">
							<IconPaperclip size={12} /> {att.name}
							<button
								type="button"
								className="c-icon-btn"
								style={{ width: 20, height: 20 }}
								aria-label={t("common.delete")}
								onClick={() => setAttachments(list => list.filter(a => a.path !== att.path))}
							>
								<IconClose size={12} />
							</button>
						</span>
					))}
				</div>
			)}
			{mention && mentionOptions.length > 0 && (
				<div className="c-mentions" role="listbox" aria-label={t("chat.mentionHint")}>
					{mentionOptions.map((p, i) => (
						<button
							key={p.id}
							type="button"
							role="option"
							aria-selected={i === mention.index}
							className="c-menu-item"
							onMouseDown={e => {
								e.preventDefault();
								insertMention(p);
							}}
						>
							<Avatar persona={p} size={24} /> {p.name}
						</button>
					))}
				</div>
			)}
			<div className="c-composer-row">
				{recording ? (
					<VoiceRecorder onCancel={onCancelRec} onDone={onRecorded} onDenied={onDenied} />
				) : (
					<>
						{client.platform.pickFiles && !editing && (
							<button
								type="button"
								className="c-icon-btn"
								aria-label={t("chat.attach")}
								title={t("chat.attach")}
								onClick={() =>
									void run(async () => {
										const picked = await client.platform.pickFiles?.("attachments");
										if (picked?.length) setAttachments(list => [...list, ...picked]);
									})
								}
							>
								<IconPaperclip />
							</button>
						)}
						<textarea
							ref={ref}
							rows={1}
							value={text}
							data-testid="composer"
							aria-label={t("chat.composer")}
							placeholder={busy ? t("chat.composerWhileWorking") : t("chat.composer")}
							title={t("chat.composerHint")}
							onChange={e => {
								setText(e.target.value);
								if (chat.kind === "group") {
									const before = e.target.value.slice(0, e.target.selectionStart);
									const match = /@([\p{L}\p{N}_-]*)$/u.exec(before);
									setMention(match ? { query: match[1], index: 0 } : null);
								}
							}}
							onKeyDown={e => {
								if (mention && mentionOptions.length > 0) {
									if (e.key === "ArrowDown" || e.key === "ArrowUp") {
										e.preventDefault();
										const delta = e.key === "ArrowDown" ? 1 : -1;
										setMention({
											...mention,
											index: (mention.index + delta + mentionOptions.length) % mentionOptions.length,
										});
										return;
									}
									if (e.key === "Enter" || e.key === "Tab") {
										e.preventDefault();
										insertMention(mentionOptions[mention.index]);
										return;
									}
									if (e.key === "Escape") {
										setMention(null);
										return;
									}
								}
								if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
									e.preventDefault();
									submit();
								}
								if (e.key === "Escape" && (replyTo || editing)) {
									setText("");
									onClearContext();
								}
							}}
						/>
						{text.trim() || attachments.length || editing ? (
							<button
								type="button"
								className="c-send"
								aria-label={t("chat.send")}
								data-testid="send"
								onClick={submit}
							>
								<IconSend size={18} />
							</button>
						) : (
							<button
								type="button"
								className="c-send"
								aria-label={t("chat.record")}
								data-testid="record"
								onClick={() => setRecording(true)}
							>
								<IconMic size={18} />
							</button>
						)}
					</>
				)}
			</div>
		</div>
	);
}

export function ChatView({ chatId }: { chatId: string }): React.JSX.Element {
	const { store, client } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const chat = useCouncilState(s => s.chats.find(c => c.id === chatId));
	const personas = useCouncilState(s => s.personas);
	const messages = useCouncilState(s => s.messages[chatId]);
	const history = useCouncilState(s => s.history[chatId] ?? "idle");
	const activity = useCouncilState(s => s.activity);
	const connection = useCouncilState(s => s.connection.status);
	const [side, setSide] = useState<SidePanel>(null);
	const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
	const [editing, setEditing] = useState<ChatMessage | null>(null);
	const [highlight, setHighlight] = useState<string | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [now, setNow] = useState(() => Date.now());
	const scrollRef = useRef<HTMLDivElement>(null);
	const stick = useRef(true);

	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	useEffect(() => {
		setSide(null);
		setReplyTo(null);
		setEditing(null);
		stick.current = true;
	}, [chatId]);

	const all = useMemo(() => (messages ?? []).filter(m => visibleNow(m, now)), [messages, now]);
	const main = useMemo(() => all.filter(m => !m.threadId), [all]);
	const threadCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const m of all) if (m.threadId) counts.set(m.threadId, (counts.get(m.threadId) ?? 0) + 1);
		return counts;
	}, [all]);
	const busy = (chat?.personaIds ?? [])
		.map(id => ({ id, activity: activity[id]?.activity ?? ("idle" as PersonaActivity) }))
		.filter(x => BUSY_ACTIVITIES[x.activity]);
	const pinned = all.filter(m => m.pinned);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el && stick.current) el.scrollTop = el.scrollHeight;
	}, [main, busy.length]);

	const jump = (id: string) => {
		const target = all.find(m => m.id === id);
		if (target?.threadId) {
			setSide({ kind: "thread", rootId: target.threadId });
		}
		requestAnimationFrame(() => {
			document.getElementById(`council-msg-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
			setHighlight(id);
			setTimeout(() => setHighlight(null), 1600);
		});
	};

	if (!chat) return <StateView kind="empty" title={t("chat.empty.title")} body={t("chat.empty.body")} />;
	const direct = chat.kind === "direct" ? personaById(personas, chat.personaIds[0]) : undefined;
	const headerActivity = direct ? (activity[direct.id] ?? { activity: "idle" as PersonaActivity }) : undefined;
	const subtitle = direct
		? t(`chat.status.${headerActivity?.activity ?? "idle"}` as StringKey, { detail: headerActivity?.detail ?? "" })
		: chat.personaIds
				.map(id => personaById(personas, id)?.name)
				.filter(Boolean)
				.join(", ");
	const isStreaming = (m: ChatMessage) =>
		m.author.type === "persona" &&
		m.status !== "processed" &&
		BUSY_ACTIVITIES[activity[m.author.personaId]?.activity ?? "idle"] === true;

	const renderList = (list: ChatMessage[], inThread: boolean) => {
		let lastDay = "";
		let lastAuthor = "";
		return list.map(m => {
			const day = formatDay(m.at, locale, t);
			const authorKey = m.author.type === "yuri" ? "yuri" : m.author.personaId;
			const showDay = day !== lastDay;
			const showSender = showDay || authorKey !== lastAuthor;
			lastDay = day;
			lastAuthor = authorKey;
			return (
				<Fragment key={m.id}>
					{showDay && <div className="c-day">{day}</div>}
					<MessageRow
						message={m}
						chat={chat}
						personas={personas}
						all={all}
						streaming={isStreaming(m)}
						showSender={showSender}
						threadCount={inThread ? 0 : (threadCounts.get(m.id) ?? 0)}
						highlight={highlight === m.id}
						onReply={msg => {
							setEditing(null);
							setReplyTo(msg);
						}}
						onEdit={msg => {
							setReplyTo(null);
							setEditing(msg);
						}}
						onThread={msg => setSide({ kind: "thread", rootId: msg.threadId ?? msg.id })}
						onJump={jump}
					/>
				</Fragment>
			);
		});
	};

	const sidePanel = () => {
		if (!side) return null;
		const close = (
			<button type="button" className="c-icon-btn" aria-label={t("common.close")} onClick={() => setSide(null)}>
				<IconClose size={18} />
			</button>
		);
		if (side.kind === "thread") {
			const root = all.find(m => m.id === side.rootId);
			const replies = all.filter(m => m.threadId === side.rootId);
			return (
				<aside className="c-side" aria-label={t("chat.threadTitle")} data-testid="thread-panel">
					<div className="c-side-header">
						<span className="c-spacer">{t("chat.threadTitle")}</span>
						{close}
					</div>
					<div className="c-side-scroll" style={{ background: "var(--c-bg)" }}>
						{root && renderList([root], true)}
						{renderList(replies, true)}
					</div>
					<Composer
						chat={chat}
						personas={personas}
						busy={false}
						replyTo={null}
						editing={null}
						threadId={side.rootId}
						onClearContext={() => {}}
						compact
					/>
				</aside>
			);
		}
		if (side.kind === "search") {
			const q = query.trim().toLowerCase();
			const found = q
				? all.filter(m => m.text.toLowerCase().includes(q) || m.voiceNote?.transcript.toLowerCase().includes(q))
				: [];
			return (
				<aside className="c-side" aria-label={t("chat.searchInChat")}>
					<div className="c-side-header">
						<input
							className="c-input"
							autoFocus
							value={query}
							onChange={e => setQuery(e.target.value)}
							placeholder={t("chat.searchPlaceholder")}
							aria-label={t("chat.searchPlaceholder")}
						/>
						{close}
					</div>
					<div className="c-side-scroll">
						{q && found.length === 0 && <p className="c-hint">{t("chat.searchEmpty")}</p>}
						{found.map(m => (
							<button
								key={m.id}
								type="button"
								className="c-link-row"
								style={{ border: "none", textAlign: "left", cursor: "pointer" }}
								onClick={() => jump(m.id)}
							>
								<span className="c-hint">
									{formatDay(m.at, locale, t)} {formatTime(m.at, locale)}
								</span>
								<span>{m.text || m.voiceNote?.transcript}</span>
							</button>
						))}
					</div>
				</aside>
			);
		}
		const tabs: Array<{ kind: "media" | "starred" | "pinned"; key: StringKey }> = [
			{ kind: "media", key: "chat.tab.media" },
			{ kind: "starred", key: "chat.tab.starred" },
			{ kind: "pinned", key: "chat.tab.pinned" },
		];
		const list = side.kind === "starred" ? all.filter(m => m.starred) : side.kind === "pinned" ? pinned : [];
		const images = all.flatMap(m => (m.attachments ?? []).filter(a => a.mime.startsWith("image/")));
		const files = all.flatMap(m => (m.attachments ?? []).filter(a => !a.mime.startsWith("image/")));
		const links = all.flatMap(m =>
			[...m.text.matchAll(URL_RE)].map(match => ({ url: match[0], at: m.at, id: m.id })),
		);
		return (
			<aside
				className="c-side"
				aria-label={t(tabs.find(x => x.kind === side.kind)?.key ?? "chat.tab.media")}
				data-testid="media-panel"
			>
				<div className="c-side-header">
					<div className="c-segmented" role="tablist">
						{tabs.map(tab => (
							<button
								key={tab.kind}
								type="button"
								role="tab"
								aria-selected={side.kind === tab.kind}
								onClick={() => setSide({ kind: tab.kind })}
							>
								{t(tab.key)}
							</button>
						))}
					</div>
					<span className="c-spacer" />
					{close}
				</div>
				<div className="c-side-scroll">
					{side.kind === "media" ? (
						images.length + files.length + links.length === 0 ? (
							<StateView kind="empty" title={t("chat.noMedia")} />
						) : (
							<>
								{images.length > 0 && (
									<div className="c-media-grid">
										{images.map(img => (
											<img key={img.path} src={client.platform.mediaUrl(img.path)} alt={img.name} />
										))}
									</div>
								)}
								{files.length > 0 && <div className="c-label">{t("chat.files")}</div>}
								{files.map(f => (
									<button
										key={f.path}
										type="button"
										className="c-attachment"
										onClick={() => void client.platform.openPath?.(f.path)}
									>
										<IconFile size={16} /> {f.name}
									</button>
								))}
								{links.length > 0 && <div className="c-label">{t("chat.links")}</div>}
								{links.map(l => (
									<div key={`${l.id}-${l.url}`} className="c-link-row">
										<a href={l.url} target="_blank" rel="noreferrer noopener">
											<IconLink size={12} /> {l.url}
										</a>
										<span className="c-hint">{formatDay(l.at, locale, t)}</span>
									</div>
								))}
							</>
						)
					) : list.length === 0 ? (
						<StateView kind="empty" title={side.kind === "starred" ? t("chat.noStarred") : t("chat.noPinned")} />
					) : (
						list.map(m => (
							<button
								key={m.id}
								type="button"
								className="c-link-row"
								style={{ border: "none", textAlign: "left", cursor: "pointer" }}
								onClick={() => jump(m.id)}
							>
								<span className="c-hint">
									{m.author.type === "yuri"
										? t("common.you")
										: personaById(personas, m.author.personaId)?.name}{" "}
									· {formatTime(m.at, locale)}
								</span>
								<span>{m.text || t("list.voiceNote")}</span>
							</button>
						))
					)}
				</div>
			</aside>
		);
	};

	const hours = chat.disappearingHours ?? 0;
	return (
		<section className="c-chat" aria-label={chat.title} data-testid="chat-view">
			<header className="c-chat-header">
				{chat.kind === "group" ? (
					<GroupAvatar personas={chat.personaIds.map(id => personaById(personas, id))} size={40} />
				) : (
					<Avatar persona={direct} size={40} activity={headerActivity?.activity} showStatus />
				)}
				<div className="c-chat-header-title">
					<strong>{direct ? <PersonaName persona={direct} fallback={chat.title} /> : chat.title}</strong>
					<span
						className="c-chat-header-sub"
						data-live={Boolean(direct && headerActivity && headerActivity.activity !== "idle")}
						data-testid="chat-status"
					>
						{subtitle}
					</span>
				</div>
				<button
					type="button"
					className="c-icon-btn"
					aria-label={t("chat.call")}
					title={t("chat.call")}
					data-testid="start-call"
					disabled={connection !== "online"}
					onClick={() =>
						void store.startCall(chat.id).catch(err => {
							store.toast(errorText(err, t), "error");
						})
					}
				>
					<IconPhone />
				</button>
				<button
					type="button"
					className="c-icon-btn"
					aria-label={t("chat.searchInChat")}
					title={t("chat.searchInChat")}
					aria-pressed={side?.kind === "search"}
					onClick={() => setSide(side?.kind === "search" ? null : { kind: "search" })}
				>
					<IconSearch />
				</button>
				<div style={{ position: "relative" }}>
					<button
						type="button"
						className="c-icon-btn"
						aria-label={t("chat.tab.media")}
						aria-haspopup="menu"
						aria-expanded={menuOpen}
						onClick={() => setMenuOpen(v => !v)}
					>
						<IconMore />
					</button>
					{menuOpen && (
						<div
							className="c-menu"
							role="menu"
							style={{ right: 0, top: 40 }}
							onMouseLeave={() => setMenuOpen(false)}
						>
							<button
								type="button"
								role="menuitem"
								className="c-menu-item"
								onClick={() => (setMenuOpen(false), setSide({ kind: "media" }))}
							>
								<IconLink size={16} /> {t("chat.tab.media")}
							</button>
							<button
								type="button"
								role="menuitem"
								className="c-menu-item"
								onClick={() => (setMenuOpen(false), setSide({ kind: "starred" }))}
							>
								<IconStar size={16} /> {t("chat.tab.starred")}
							</button>
							<button
								type="button"
								role="menuitem"
								className="c-menu-item"
								onClick={() => (setMenuOpen(false), setSide({ kind: "pinned" }))}
							>
								<IconPin size={16} /> {t("chat.tab.pinned")}
							</button>
							<div className="c-section-title" style={{ padding: "8px 8px 4px" }}>
								{t("chat.disappearing")}
							</div>
							{DISAPPEARING.map(h => (
								<button
									key={h}
									type="button"
									role="menuitemradio"
									aria-checked={hours === h}
									className="c-menu-item"
									onClick={() => {
										setMenuOpen(false);
										void run(async () =>
											store.upsertChat(
												await client.call("council.chat.settings", {
													chatId: chat.id,
													disappearingHours: h,
												}),
											),
										);
									}}
								>
									<IconTimer size={16} />{" "}
									{t(h === 0 ? "chat.disappearing.off" : (`chat.disappearing.${h}` as StringKey))}
									{hours === h && " ✓"}
								</button>
							))}
						</div>
					)}
				</div>
			</header>
			{pinned.length > 0 && (
				<button
					type="button"
					className="c-pinned-bar"
					onClick={() => jump(pinned[pinned.length - 1].id)}
					data-testid="pinned-bar"
				>
					<IconPin size={14} />
					<span>
						{pinned.length > 1 && `${pinned.length}/${MAX_PINNED_MESSAGES} · `}
						{pinned[pinned.length - 1].text}
					</span>
				</button>
			)}
			{hours > 0 && (
				<div className="c-banner">
					<IconTimer size={14} />{" "}
					{t("chat.disappearing.on", { period: t(`chat.disappearing.${hours}` as StringKey) })}
				</div>
			)}
			{chat.kind === "group" && <GroupVerdicts messages={main} personas={personas} />}
			<div className="c-body">
				<div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
					<div
						className="c-messages"
						ref={scrollRef}
						role="log"
						aria-live="polite"
						aria-label={chat.title}
						tabIndex={0}
						onScroll={e => {
							const el = e.currentTarget;
							stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
						}}
					>
						{history === "loading" && main.length === 0 ? (
							<StateView kind="loading" />
						) : history === "error" && main.length === 0 ? (
							<StateView
								kind="error"
								title={t("chat.history.error")}
								action={
									<button type="button" className="c-btn" onClick={() => void store.loadHistory(chatId, true)}>
										{t("common.retry")}
									</button>
								}
							/>
						) : history === "loaded" && main.length === 0 && busy.length === 0 ? (
							<StateView
								kind="empty"
								title={t("chat.first.title")}
								body={t(chat.kind === "group" ? "chat.first.group" : "chat.first.direct")}
							/>
						) : (
							renderList(main, false)
						)}
						<TypingRow personas={personas} busy={busy} />
					</div>
					<Composer
						chat={chat}
						personas={personas}
						busy={busy.length > 0}
						replyTo={replyTo}
						editing={editing}
						onClearContext={() => {
							setReplyTo(null);
							setEditing(null);
						}}
					/>
				</div>
				{sidePanel()}
			</div>
		</section>
	);
}
