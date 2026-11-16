/** WhatsApp-style chat list: sections, pins ≤ 3, unread, "needs attention", typing, search, context actions. */
import type { SearchHit } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { Chat, ChatMessage, Persona } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { personaById, useCouncilState, useUi } from "./context";
import { formatListTime, type StringKey, useI18n } from "./i18n";
import { IconAlert, IconMore, IconPin, IconPlus, IconSearch, IconUsers, IconVolumeOff } from "./icons";
import { Avatar, PersonaName, StateView, Ticks, useAction } from "./parts";
import { directChatOf, MAX_PINNED_CHATS, sortChats } from "./store";

type Filter = "all" | "unread" | "attention" | "groups";
const FILTERS: Array<{ id: Filter; key: StringKey }> = [
	{ id: "all", key: "list.filter.all" },
	{ id: "unread", key: "list.filter.unread" },
	{ id: "attention", key: "list.filter.attention" },
	{ id: "groups", key: "list.filter.groups" },
];

function previewOf(message: ChatMessage | undefined, t: (k: StringKey) => string): string {
	if (!message) return t("list.noMessages");
	if (message.residency === "desktop_only" && !message.text) return t("chat.residency");
	if (message.voiceNote && !message.text) return `🎤 ${t("list.voiceNote")}`;
	if (message.attachments?.length && !message.text) return `📎 ${message.attachments[0].name}`;
	return message.text.replace(/\s+/g, " ");
}

export function ChatList({ onNewGroup }: { onNewGroup: () => void }): React.JSX.Element {
	const { store, client } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const personas = useCouncilState(s => s.personas);
	const chats = useCouncilState(s => s.chats);
	const messages = useCouncilState(s => s.messages);
	const activity = useCouncilState(s => s.activity);
	const route = useCouncilState(s => s.route);
	const ready = useCouncilState(s => s.ready);
	const connection = useCouncilState(s => s.connection.status);
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [hits, setHits] = useState<SearchHit[] | null>(null);
	const [menu, setMenu] = useState<{ chatId: string; x: number; y: number } | null>(null);
	const [newMenu, setNewMenu] = useState(false);
	const listRef = useRef<HTMLDivElement>(null);
	const activeChatId = route.name === "chats" ? route.chatId : undefined;

	useEffect(() => {
		const q = query.trim();
		if (q.length < 2 || connection !== "online") {
			setHits(null);
			return;
		}
		const timer = setTimeout(() => {
			client
				.call("council.search", { query: q, scope: ["chats", "memory", "transcripts"] })
				.then(setHits)
				.catch(() => setHits(null));
		}, 220);
		return () => clearTimeout(timer);
	}, [query, client, connection]);

	useEffect(() => {
		if (!menu && !newMenu) return;
		const close = () => {
			setMenu(null);
			setNewMenu(false);
		};
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
		window.addEventListener("click", close);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("click", close);
			window.removeEventListener("keydown", onKey);
		};
	}, [menu, newMenu]);

	const visible = useMemo(() => {
		const hidden = new Set(personas.filter(p => p.hidden).map(p => p.id));
		const q = query.trim().toLowerCase();
		return sortChats(chats, personas).filter(chat => {
			if (chat.kind === "direct" && chat.personaIds.every(id => hidden.has(id))) return false;
			if (filter === "unread" && chat.unread === 0) return false;
			if (filter === "attention" && !chat.needsAttention) return false;
			if (filter === "groups" && chat.kind !== "group") return false;
			if (!q) return true;
			const names = chat.personaIds.map(id => personaById(personas, id)?.name ?? "").join(" ");
			return `${chat.title} ${names}`.toLowerCase().includes(q);
		});
	}, [chats, personas, filter, query]);

	/** Personas with no direct chat yet: listed so a first message is one click away (chat created on open). */
	const chatless = useMemo(() => {
		if (filter !== "all") return [];
		const q = query.trim().toLowerCase();
		return personas.filter(p => !p.hidden && !directChatOf(chats, p.id) && (!q || p.name.toLowerCase().includes(q)));
	}, [chats, personas, filter, query]);

	const isPinned = (chat: Chat) =>
		chat.pinned || (chat.kind === "direct" && chat.personaIds.some(id => personaById(personas, id)?.pinned));
	const pinnedCount = chats.filter(isPinned).length;

	const sections = useMemo(() => {
		const out: Array<{ title: string; chats: Chat[]; personas: Persona[] }> = [];
		const pinned = visible.filter(isPinned);
		if (pinned.length) out.push({ title: t("list.pinned"), chats: pinned, personas: [] });
		const bySection = new Map<string, { chats: Chat[]; personas: Persona[] }>();
		const entry = (title: string) => {
			let found = bySection.get(title);
			if (!found) {
				found = { chats: [], personas: [] };
				bySection.set(title, found);
			}
			return found;
		};
		for (const chat of visible) {
			if (isPinned(chat)) continue;
			const persona = chat.kind === "direct" ? personaById(personas, chat.personaIds[0]) : undefined;
			entry(chat.kind === "group" ? t("list.filter.groups") : (persona?.section ?? t("list.other"))).chats.push(
				chat,
			);
		}
		for (const persona of chatless) entry(persona.section ?? t("list.other")).personas.push(persona);
		for (const [title, list] of bySection) out.push({ title, ...list });
		return out;
		// biome-ignore lint: isPinned depends only on personas
	}, [visible, chatless, personas, t]);

	const togglePin = (chat: Chat) => {
		const pinned = isPinned(chat);
		if (!pinned && pinnedCount >= MAX_PINNED_CHATS) {
			store.toast(t("list.pinLimit"), "error");
			return;
		}
		if (chat.kind === "direct") {
			const persona = personaById(personas, chat.personaIds[0]);
			if (!persona) return;
			void run(async () =>
				store.upsertPersona(
					await client.call("council.persona.upsert", { persona: { ...persona, pinned: !pinned } }),
				),
			);
		} else {
			void run(async () =>
				store.upsertChat(await client.call("council.chat.settings", { chatId: chat.id, pinned: !pinned })),
			);
		}
	};

	const menuChat = menu ? chats.find(c => c.id === menu.chatId) : undefined;
	const menuPersona = menuChat?.kind === "direct" ? personaById(personas, menuChat.personaIds[0]) : undefined;

	const onRowKey = (e: React.KeyboardEvent, index: number) => {
		if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
		e.preventDefault();
		const rows = listRef.current?.querySelectorAll<HTMLButtonElement>(".c-chat-row");
		rows?.[Math.max(0, Math.min((rows?.length ?? 1) - 1, index + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
	};

	let rowIndex = -1;
	return (
		<section className="c-list" aria-label={t("nav.chats")}>
			<header className="c-list-header">
				<h1>{t("app.title")}</h1>
				<div style={{ position: "relative" }}>
					<button
						type="button"
						className="c-icon-btn"
						aria-label={t("list.newChat")}
						title={t("list.newChat")}
						aria-haspopup="menu"
						aria-expanded={newMenu}
						onClick={e => {
							e.stopPropagation();
							setNewMenu(v => !v);
						}}
					>
						<IconPlus />
					</button>
					{newMenu && (
						<div className="c-menu" role="menu" style={{ right: 0, top: 40 }}>
							<button
								type="button"
								role="menuitem"
								className="c-menu-item"
								onClick={() => store.navigate({ name: "studio", template: true })}
							>
								<IconPlus size={16} /> {t("list.newPersona")}
							</button>
							<button type="button" role="menuitem" className="c-menu-item" onClick={onNewGroup}>
								<IconUsers size={16} /> {t("list.newGroup")}
							</button>
						</div>
					)}
				</div>
			</header>
			<div className="c-search">
				<IconSearch size={16} />
				<input
					className="c-input"
					type="search"
					placeholder={t("list.search")}
					aria-label={t("list.search")}
					value={query}
					onChange={e => setQuery(e.target.value)}
				/>
			</div>
			<div className="c-filters" role="tablist" aria-label={t("list.filter.all")}>
				{FILTERS.map(f => (
					<button
						key={f.id}
						type="button"
						role="tab"
						className="c-chip"
						aria-selected={filter === f.id}
						onClick={() => setFilter(f.id)}
					>
						{t(f.key)}
					</button>
				))}
			</div>
			<div className="c-list-scroll" ref={listRef} data-testid="chat-list">
				{!ready ? (
					<StateView kind="loading" />
				) : personas.length === 0 && chats.length === 0 ? (
					<StateView
						kind="empty"
						title={t("list.empty.title")}
						body={t("list.empty.body")}
						action={
							<button
								type="button"
								className="c-btn c-btn-primary"
								onClick={() => store.navigate({ name: "studio", template: true })}
							>
								{t("list.newPersona")}
							</button>
						}
					/>
				) : visible.length === 0 && chatless.length === 0 && !hits?.length ? (
					<StateView kind="empty" title={t("list.noResults")} />
				) : (
					sections.map(section => (
						<div key={section.title} role="group" aria-label={section.title}>
							<div className="c-section-title">{section.title}</div>
							{section.chats.map(chat => {
								rowIndex += 1;
								const index = rowIndex;
								const last = (messages[chat.id] ?? []).at(-1);
								const persona = chat.kind === "direct" ? personaById(personas, chat.personaIds[0]) : undefined;
								const busy = chat.personaIds
									.map(id => ({ id, a: activity[id]?.activity }))
									.find(x => x.a === "thinking" || x.a === "speaking" || x.a === "working");
								const busyName = busy ? personaById(personas, busy.id)?.name : undefined;
								return (
									<button
										key={chat.id}
										type="button"
										className="c-chat-row"
										aria-current={activeChatId === chat.id}
										data-unread={chat.unread > 0}
										data-testid={`chat-row-${chat.id}`}
										onClick={() => store.navigate({ name: "chats", chatId: chat.id })}
										onContextMenu={e => {
											e.preventDefault();
											setMenu({ chatId: chat.id, x: e.clientX, y: e.clientY });
										}}
										onKeyDown={e => onRowKey(e, index)}
									>
										{chat.kind === "group" ? (
											<GroupAvatar personas={chat.personaIds.map(id => personaById(personas, id))} />
										) : (
											<Avatar
												persona={persona}
												size={48}
												activity={activity[chat.personaIds[0]]?.activity ?? "idle"}
												showStatus
											/>
										)}
										<span className="c-chat-row-body">
											<span className="c-chat-row-top">
												<span className="c-chat-name">
													{chat.kind === "direct" ? (
														<PersonaName persona={persona} fallback={chat.title} />
													) : (
														chat.title
													)}
												</span>
												<span className="c-chat-time">{formatListTime(chat.lastMessageAt, locale, t)}</span>
											</span>
											<span className="c-chat-row-bottom">
												<span className="c-chat-preview" data-typing={Boolean(busy)}>
													{busy ? (
														`${chat.kind === "group" && busyName ? `${busyName}: ` : ""}${t(busy.a === "working" ? "list.working" : busy.a === "thinking" ? "list.thinking" : "list.typing")}`
													) : (
														<>
															{last?.author.type === "yuri" && <Ticks status={last.status} />}
															{chat.kind === "group" && last?.author.type === "persona" && (
																<b>{personaById(personas, last.author.personaId)?.name}:</b>
															)}
															<span>{previewOf(last, t)}</span>
														</>
													)}
												</span>
												{chat.needsAttention && (
													<span className="c-attention" title={t("list.needsAttention")}>
														<IconAlert size={13} /> {t("list.needsAttention")}
													</span>
												)}
												{chat.muted && <IconVolumeOff size={14} title={t("list.muted")} />}
												{isPinned(chat) && <IconPin size={14} title={t("list.pinned")} />}
												{chat.unread > 0 && (
													<span className="c-badge" aria-label={`${chat.unread}`}>
														{chat.unread}
													</span>
												)}
											</span>
										</span>
									</button>
								);
							})}
							{section.personas.map(persona => (
								<button
									key={`persona-${persona.id}`}
									type="button"
									className="c-chat-row"
									data-testid={`persona-row-${persona.id}`}
									onClick={() => void run(() => store.openPersonaChat(persona.id))}
								>
									<Avatar
										persona={persona}
										size={48}
										activity={activity[persona.id]?.activity ?? "idle"}
										showStatus
									/>
									<span className="c-chat-row-body">
										<span className="c-chat-row-top">
											<span className="c-chat-name">
												<PersonaName persona={persona} fallback={persona.name} />
											</span>
										</span>
										<span className="c-chat-row-bottom">
											<span className="c-chat-preview">
												<span>{t("chatlist.noChatYet")}</span>
											</span>
										</span>
									</span>
								</button>
							))}
						</div>
					))
				)}
				{hits && hits.length > 0 && (
					<div role="group" aria-label={t("list.hits")}>
						<div className="c-section-title">{t("list.hits")}</div>
						{hits.slice(0, 20).map(hit => (
							<button
								key={`${hit.kind}-${hit.id}`}
								type="button"
								className="c-menu-item"
								style={{ padding: "8px 16px" }}
								onClick={() => {
									if (hit.chatId) store.navigate({ name: "chats", chatId: hit.chatId });
									else if (hit.personaId) store.navigate({ name: "memory", personaId: hit.personaId });
								}}
							>
								<span className="c-kind">{hit.kind}</span>
								<span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
									{hit.snippet}
								</span>
							</button>
						))}
					</div>
				)}
			</div>
			{menu && menuChat && (
				<div className="c-menu" role="menu" style={{ left: menu.x, top: menu.y, position: "fixed" }}>
					<button type="button" role="menuitem" className="c-menu-item" onClick={() => togglePin(menuChat)}>
						<IconPin size={16} /> {isPinned(menuChat) ? t("list.unpin") : t("list.pin")}
					</button>
					<button
						type="button"
						role="menuitem"
						className="c-menu-item"
						onClick={() =>
							void run(async () =>
								store.upsertChat(
									await client.call("council.chat.settings", { chatId: menuChat.id, muted: !menuChat.muted }),
								),
							)
						}
					>
						<IconVolumeOff size={16} /> {menuChat.muted ? t("list.unmute") : t("list.mute")}
					</button>
					{menuPersona && (
						<>
							<button
								type="button"
								role="menuitem"
								className="c-menu-item"
								onClick={() =>
									void run(async () =>
										store.upsertPersona(
											await client.call("council.persona.duplicate", {
												id: menuPersona.id,
												name: `${menuPersona.name} 2`,
											}),
										),
									)
								}
							>
								<IconPlus size={16} /> {t("list.duplicate")}
							</button>
							<button
								type="button"
								role="menuitem"
								className="c-menu-item"
								onClick={() =>
									void run(async () =>
										store.upsertPersona(
											await client.call("council.persona.upsert", {
												persona: { ...menuPersona, hidden: true },
											}),
										),
									)
								}
							>
								<IconMore size={16} /> {t("list.hide")}
							</button>
						</>
					)}
				</div>
			)}
		</section>
	);
}

export function GroupAvatar({
	personas,
	size = 48,
}: {
	personas: Array<Persona | undefined>;
	size?: number;
}): React.JSX.Element {
	const shown = personas.filter((p): p is Persona => Boolean(p)).slice(0, 3);
	const small = Math.round(size * (shown.length > 2 ? 0.52 : 0.64));
	const spots =
		shown.length > 2
			? [
					{ left: 0, top: 0 },
					{ left: size - small, top: 0 },
					{ left: (size - small) / 2, top: size - small },
				]
			: [
					{ left: 0, top: 0 },
					{ left: size - small, top: size - small },
				];
	return (
		<span className="c-avatar" style={{ width: size, height: size, position: "relative" }} aria-hidden="true">
			{shown.map((p, i) => (
				<span key={p.id} className="c-group-member" style={{ position: "absolute", ...spots[i] }}>
					<Avatar persona={p} size={small} />
				</span>
			))}
		</span>
	);
}
