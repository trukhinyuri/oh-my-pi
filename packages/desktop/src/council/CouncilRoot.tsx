/** Council section root: owns the store, token CSS, i18n, theme (Omarchy light/dark), layout (wide / compact),
 * navigation rail, connection banners, Ctrl+K palette, onboarding, call overlay and the PiP role. */
import type { SearchHit } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CallScreen, PipView } from "./CallScreen";
import { ChatList } from "./ChatList";
import { ChatView } from "./ChatView";
import type { CouncilClient } from "./client";
import { CouncilUiContext, errorText, type LocalePref, type ThemePref, useCouncilState, useUi } from "./context";
import councilCss from "./council.css" with { type: "text" };
import { detectLocale, I18nContext, makeTranslator, type StringKey, useI18n } from "./i18n";
import {
	IconChats,
	IconEye,
	IconMemory,
	IconPhone,
	IconRoutine,
	IconSettings,
	IconShield,
	IconSliders,
	IconTarget,
	IconTerminal,
	IconUser,
} from "./icons";
import { MemoryPage } from "./MemoryPage";
import { ControlsPage, MissionsPage, PrivacyPage, RoutinesPage, SessionsPage, SettingsPage, WatchPage } from "./Pages";
import { Avatar, LocaleSwitch, StateView, Toasts, useAction } from "./parts";
import { CouncilStore, type Route, sortChats, useCouncil } from "./store";
import { StudioPage } from "./Studio";

const STYLE_ID = "omp-council-css";
const THEME_KEY = "omp.council.theme";
const LOCALE_KEY = "omp.council.locale";

function injectCss(): void {
	if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
	const style = document.createElement("style");
	style.id = STYLE_ID;
	style.textContent = councilCss;
	document.head.appendChild(style);
}

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
	try {
		const value = localStorage.getItem(key);
		return allowed.includes(value as T) ? (value as T) : fallback;
	} catch {
		return fallback;
	}
}

function documentTheme(): "light" | "dark" {
	return typeof document !== "undefined" && document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

type NavId = Route["name"];
const NAV: Array<{ id: Exclude<NavId, "call">; key: StringKey; icon: React.ReactNode }> = [
	{ id: "chats", key: "nav.chats", icon: <IconChats /> },
	{ id: "studio", key: "nav.studio", icon: <IconUser /> },
	{ id: "memory", key: "nav.memory", icon: <IconMemory /> },
	{ id: "watch", key: "nav.watch", icon: <IconEye /> },
	{ id: "routines", key: "nav.routines", icon: <IconRoutine /> },
	{ id: "missions", key: "nav.missions", icon: <IconTarget /> },
	{ id: "sessions", key: "nav.sessions", icon: <IconTerminal /> },
	{ id: "controls", key: "nav.controls", icon: <IconSliders /> },
	{ id: "privacy", key: "nav.privacy", icon: <IconShield /> },
	{ id: "settings", key: "nav.settings", icon: <IconSettings /> },
];

function Rail({ compact }: { compact: boolean }): React.JSX.Element {
	const { store } = useUi();
	const { t } = useI18n();
	const route = useCouncilState(s => s.route);
	const unread = useCouncilState(s => s.chats.reduce((sum, c) => sum + (c.muted ? 0 : c.unread), 0));
	return (
		<nav
			className="c-rail"
			aria-label={t("app.title")}
			style={
				compact
					? {
							width: "100%",
							height: 56,
							flexDirection: "row",
							justifyContent: "space-around",
							borderRight: "none",
							borderTop: "1px solid var(--c-border)",
							order: 2,
							padding: 0,
						}
					: undefined
			}
		>
			{(compact ? NAV.filter(n => ["chats", "studio", "memory", "controls", "settings"].includes(n.id)) : NAV).map(
				item => (
					<button
						key={item.id}
						type="button"
						className="c-rail-btn"
						aria-label={item.id === "chats" && unread > 0 ? `${t(item.key)} ${unread}` : t(item.key)}
						title={t(item.key)}
						aria-current={route.name === item.id ? "page" : undefined}
						data-testid={`nav-${item.id}`}
						onClick={() => store.navigate({ name: item.id } as Route)}
					>
						{item.icon}
						{item.id === "chats" && unread > 0 && <span className="c-badge">{unread}</span>}
					</button>
				),
			)}
		</nav>
	);
}

function ConnectionBanner(): React.JSX.Element | null {
	const { client } = useUi();
	const { t } = useI18n();
	const connection = useCouncilState(s => s.connection);
	const fromCache = useCouncilState(s => s.fromCache);
	const polkit = useCouncilState(s => s.polkit);
	if (polkit?.state === "pending") {
		return (
			<div className="c-banner" data-tone="warn" role="status">
				<IconShield size={16} /> {t("polkit.pending")}
			</div>
		);
	}
	if (connection.status === "online") {
		return fromCache ? (
			<div className="c-banner" role="status">
				{t("conn.cached")}
			</div>
		) : null;
	}
	const key: StringKey =
		connection.status === "connecting"
			? "conn.connecting"
			: connection.status === "unauthorized"
				? "conn.unauthorized"
				: connection.status === "protocol_mismatch"
					? "conn.protocol"
					: "conn.offline";
	return (
		<div
			className="c-banner"
			data-tone={connection.status === "connecting" ? undefined : "error"}
			role="status"
			data-testid="connection-banner"
			data-status={connection.status}
		>
			<span className="c-spacer">{t(key)}</span>
			{connection.status !== "connecting" && (
				<button type="button" className="c-btn c-btn-sm" onClick={() => void client.retry()}>
					{t("conn.retry")}
				</button>
			)}
		</div>
	);
}

/** First run with personas but no language picked yet: ask once (LANG is often English while Yuri speaks Russian). */
function LanguageBanner(): React.JSX.Element | null {
	const { localeChosen } = useUi();
	const { t } = useI18n();
	const hasPersonas = useCouncilState(s => s.personas.length > 0);
	if (localeChosen || !hasPersonas) return null;
	return (
		<div
			className="c-banner c-banner-language"
			role="region"
			aria-label={t("onboarding.language")}
			data-testid="language-banner"
		>
			<span className="c-spacer">
				<strong>{t("onboarding.language")}</strong> · {t("onboarding.languageHint")}
			</span>
			<LocaleSwitch testIdPrefix="banner-locale" />
		</div>
	);
}

function Palette(): React.JSX.Element | null {
	const { store, client, setThemePref, theme, setLocalePref } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const open = useCouncilState(s => s.paletteOpen);
	const chats = useCouncilState(s => s.chats);
	const personas = useCouncilState(s => s.personas);
	const connection = useCouncilState(s => s.connection.status);
	const [query, setQuery] = useState("");
	const [index, setIndex] = useState(0);
	const [hits, setHits] = useState<SearchHit[]>([]);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (open) {
			setQuery("");
			setIndex(0);
			setHits([]);
			requestAnimationFrame(() => inputRef.current?.focus());
		}
	}, [open]);
	useEffect(() => {
		const q = query.trim();
		if (!open || q.length < 2 || connection !== "online") {
			setHits([]);
			return;
		}
		const timer = setTimeout(() => {
			client
				.call("council.search", { query: q, scope: ["chats", "memory", "transcripts"] })
				.then(setHits)
				.catch(() => setHits([]));
		}, 200);
		return () => clearTimeout(timer);
	}, [open, query, client, connection]);

	const items = useMemo(() => {
		const q = query.trim().toLowerCase();
		const out: Array<{ id: string; label: string; hint: string; run: () => void }> = [];
		for (const chat of sortChats(chats, personas)) {
			if (q && !chat.title.toLowerCase().includes(q)) continue;
			out.push({
				id: `chat-${chat.id}`,
				label: chat.title,
				hint: t("palette.chats"),
				run: () => store.navigate({ name: "chats", chatId: chat.id }),
			});
		}
		const commands: Array<{ id: string; key: StringKey; run: () => void }> = [
			{ id: "new", key: "palette.cmd.newPersona", run: () => store.navigate({ name: "studio", template: true }) },
			{
				id: "stop",
				key: "palette.cmd.stopAll",
				run: () => void run(() => client.call("council.controls.stopAll", {})),
			},
			{ id: "controls", key: "palette.cmd.controls", run: () => store.navigate({ name: "controls" }) },
			{ id: "privacy", key: "palette.cmd.privacy", run: () => store.navigate({ name: "privacy" }) },
			{ id: "settings", key: "palette.cmd.settings", run: () => store.navigate({ name: "settings" }) },
			{ id: "theme", key: "palette.cmd.theme", run: () => setThemePref(theme === "dark" ? "light" : "dark") },
			{ id: "lang", key: "palette.cmd.language", run: () => setLocalePref(locale === "ru" ? "en" : "ru") },
		];
		for (const cmd of commands) {
			const label = t(cmd.key);
			if (q && !label.toLowerCase().includes(q)) continue;
			out.push({ id: `cmd-${cmd.id}`, label, hint: t("palette.commands"), run: cmd.run });
		}
		for (const hit of hits.slice(0, 8)) {
			out.push({
				id: `hit-${hit.kind}-${hit.id}`,
				label: hit.snippet,
				hint: hit.kind === "memory" ? t("palette.memory") : t("palette.chats"),
				run: () =>
					hit.chatId
						? store.navigate({ name: "chats", chatId: hit.chatId })
						: store.navigate({ name: "memory", personaId: hit.personaId }),
			});
		}
		return out;
	}, [query, chats, personas, hits, t, store, client, run, setThemePref, theme, setLocalePref, locale]);

	if (!open) return null;
	const choose = (i: number) => {
		const item = items[i];
		if (!item) return;
		store.set({ paletteOpen: false });
		item.run();
	};
	return (
		<div
			className="c-scrim"
			role="presentation"
			onMouseDown={e => {
				if (e.target === e.currentTarget) store.set({ paletteOpen: false });
			}}
		>
			<div
				className="c-palette"
				role="dialog"
				aria-modal="true"
				aria-label={t("palette.placeholder")}
				data-testid="palette"
			>
				<input
					ref={inputRef}
					value={query}
					placeholder={t("palette.placeholder")}
					aria-label={t("palette.placeholder")}
					role="combobox"
					aria-expanded="true"
					aria-controls="c-palette-list"
					aria-activedescendant={items[index] ? `c-pal-${items[index].id}` : undefined}
					onChange={e => {
						setQuery(e.target.value);
						setIndex(0);
					}}
					onKeyDown={e => {
						if (e.key === "ArrowDown") {
							e.preventDefault();
							setIndex(i => Math.min(items.length - 1, i + 1));
						} else if (e.key === "ArrowUp") {
							e.preventDefault();
							setIndex(i => Math.max(0, i - 1));
						} else if (e.key === "Enter") {
							e.preventDefault();
							choose(index);
						} else if (e.key === "Escape") {
							store.set({ paletteOpen: false });
						}
					}}
				/>
				<ul id="c-palette-list" role="listbox">
					{items.map((item, i) => (
						<li key={item.id} role="presentation">
							<button
								type="button"
								role="option"
								id={`c-pal-${item.id}`}
								aria-selected={i === index}
								tabIndex={-1}
								onClick={() => choose(i)}
								onMouseMove={() => setIndex(i)}
							>
								<span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
									{item.label}
								</span>
								<small>{item.hint}</small>
							</button>
						</li>
					))}
				</ul>
			</div>
		</div>
	);
}

function NewGroupDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const allPersonas = useCouncilState(s => s.personas);
	const personas = useMemo(() => allPersonas.filter(p => !p.hidden), [allPersonas]);
	const [selected, setSelected] = useState<string[]>([]);
	const [title, setTitle] = useState("");
	return (
		<div className="c-scrim" role="presentation" onMouseDown={e => e.target === e.currentTarget && onClose()}>
			<form
				className="c-modal"
				role="dialog"
				aria-modal="true"
				aria-labelledby="c-newgroup-title"
				onSubmit={e => {
					e.preventDefault();
					void run(async () => {
						const chat = await client.call("council.chat.create", {
							kind: "group",
							personaIds: selected,
							title: title.trim() || undefined,
						});
						store.upsertChat(chat);
						store.navigate({ name: "chats", chatId: chat.id });
						onClose();
					});
				}}
			>
				<h2 id="c-newgroup-title">{t("list.newGroup")}</h2>
				<div className="c-field">
					<label htmlFor="c-group-title">{t("routines.field.title")}</label>
					<input
						id="c-group-title"
						className="c-input"
						value={title}
						onChange={e => setTitle(e.target.value)}
						autoFocus
					/>
				</div>
				{personas.map(p => (
					<label key={p.id} className="c-menu-item">
						<input
							type="checkbox"
							checked={selected.includes(p.id)}
							onChange={() => setSelected(s => (s.includes(p.id) ? s.filter(x => x !== p.id) : [...s, p.id]))}
						/>
						<Avatar persona={p} size={28} /> {p.name}
					</label>
				))}
				<div className="c-row" style={{ marginTop: 16 }}>
					<span className="c-spacer" />
					<button type="button" className="c-btn" onClick={onClose}>
						{t("common.cancel")}
					</button>
					<button type="submit" className="c-btn c-btn-primary" disabled={selected.length < 2}>
						{t("common.create")}
					</button>
				</div>
			</form>
		</div>
	);
}

function Onboarding(): React.JSX.Element {
	const { store } = useUi();
	const { t } = useI18n();
	return (
		<StateView
			kind="empty"
			icon={<IconChats size={30} />}
			title={t("onboarding.title")}
			body={t("onboarding.body")}
			action={
				<div className="c-onboarding-actions">
					<div className="c-onboarding-language" data-testid="onboarding-language">
						<span>{t("onboarding.language")}</span>
						<LocaleSwitch testIdPrefix="onboarding-locale" />
						<span className="c-hint">{t("onboarding.languageHint")}</span>
					</div>
					<button
						type="button"
						className="c-btn c-btn-primary"
						onClick={() => store.navigate({ name: "studio", template: true })}
						data-testid="onboarding-start"
					>
						{t("onboarding.start")}
					</button>
				</div>
			}
		/>
	);
}

function MainPane({ compact }: { compact: boolean }): React.JSX.Element {
	const { store } = useUi();
	const { t } = useI18n();
	const route = useCouncilState(s => s.route);
	const ready = useCouncilState(s => s.ready);
	const personas = useCouncilState(s => s.personas.length);
	const connection = useCouncilState(s => s.connection.status);
	const loadError = useCouncilState(s => s.loadError);
	switch (route.name) {
		case "chats":
			if (route.chatId) return <ChatView chatId={route.chatId} />;
			if (!ready) return <StateView kind="loading" />;
			if (personas === 0 && connection === "online") return <Onboarding />;
			if (personas === 0 && connection !== "online")
				return <StateView kind="offline" title={t("state.offline.title")} body={t("state.offline.body")} />;
			if (loadError) {
				return (
					<StateView
						kind="error"
						title={t("state.error.title")}
						body={loadError}
						action={
							<button type="button" className="c-btn" onClick={() => void store.refresh()}>
								{t("common.retry")}
							</button>
						}
					/>
				);
			}
			return compact ? (
				<></>
			) : (
				<StateView
					kind="empty"
					icon={<IconChats size={30} />}
					title={t("chat.empty.title")}
					body={t("chat.empty.body")}
				/>
			);
		case "call":
			return <StateView kind="loading" />;
		case "studio":
			return <StudioPage personaId={route.personaId} template={route.template} />;
		case "memory":
			return <MemoryPage personaId={route.personaId} />;
		case "watch":
			return <WatchPage />;
		case "routines":
			return <RoutinesPage />;
		case "missions":
			return <MissionsPage />;
		case "sessions":
			return <SessionsPage />;
		case "controls":
			return <ControlsPage />;
		case "privacy":
			return <PrivacyPage />;
		case "settings":
			return <SettingsPage />;
	}
}

function Shell({ layout }: { layout: "wide" | "compact" | "auto" }): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const route = useCouncilState(s => s.route);
	const call = useCouncilState(s => s.call);
	const pipOpen = useCouncilState(s => s.pipOpen);
	const ready = useCouncilState(s => s.ready);
	const [newGroup, setNewGroup] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const [narrow, setNarrow] = useState(false);
	const painted = useRef(false);

	useLayoutEffect(() => {
		const el = rootRef.current;
		if (!el) return;
		const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width <= 600));
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!ready || painted.current) return;
		painted.current = true;
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				void client.platform.perfMark?.("chatlist-painted", performance.timeOrigin + performance.now());
			}),
		);
	}, [ready, client]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
				e.preventDefault();
				store.set(s => ({ paletteOpen: !s.paletteOpen }));
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [store]);

	const compact = layout === "compact" || (layout === "auto" && narrow);
	const showList = route.name === "chats" && (!compact || !route.chatId);
	const showMain = !compact || route.name !== "chats" || Boolean(route.chatId);
	const callVisible = route.name === "call" && call;

	return (
		<div
			ref={rootRef}
			style={{ display: "flex", flex: 1, minWidth: 0, minHeight: 0, flexDirection: compact ? "column" : "row" }}
		>
			<Rail compact={compact} />
			<div
				style={{
					display: "flex",
					flex: 1,
					minWidth: 0,
					minHeight: 0,
					flexDirection: "column",
					order: compact ? 1 : undefined,
				}}
			>
				<ConnectionBanner />
				<LanguageBanner />
				{call && call.state !== "ended" && route.name !== "call" && (
					<button
						type="button"
						className="c-banner"
						style={{ border: "none", cursor: "pointer", background: "var(--c-accent-soft)" }}
						onClick={() => store.navigate({ name: "call", callId: call.callId })}
					>
						<IconPhone size={16} /> {pipOpen ? t("call.expand") : t("chat.call")}
					</button>
				)}
				<div style={{ display: "flex", flex: 1, minWidth: 0, minHeight: 0 }}>
					{showList && <ChatList onNewGroup={() => setNewGroup(true)} />}
					{showMain && (
						<main className="c-main" aria-label={t("app.title")}>
							{compact && route.name === "chats" && route.chatId && (
								<button
									type="button"
									className="c-btn c-btn-ghost c-btn-sm"
									style={{ alignSelf: "flex-start", margin: 4 }}
									onClick={() => store.navigate({ name: "chats" })}
								>
									← {t("common.back")}
								</button>
							)}
							<MainPane compact={compact} />
						</main>
					)}
				</div>
			</div>
			{callVisible && <CallScreen compact={compact} />}
			<Palette />
			{newGroup && <NewGroupDialog onClose={() => setNewGroup(false)} />}
			<Toasts />
		</div>
	);
}

export interface CouncilRootProps {
	client: CouncilClient;
	/** "auto" (default) switches to the single-pane compact layout at ≤ 600 px. */
	layout?: "wide" | "compact" | "auto";
	initialRoute?: Route;
}

export function CouncilRoot({ client, layout = "auto", initialRoute }: CouncilRootProps): React.JSX.Element {
	const [store] = useState(() => new CouncilStore(client, initialRoute));
	const [role, setRole] = useState<"main" | "pip" | null>(null);
	const [startError, setStartError] = useState<unknown>(null);
	const [themePref, setThemePrefState] = useState<ThemePref>(() =>
		readPref(THEME_KEY, ["system", "light", "dark"] as const, "system"),
	);
	const [localePref, setLocalePrefState] = useState<LocalePref>(() =>
		readPref(LOCALE_KEY, ["auto", "ru", "en"] as const, "auto"),
	);
	const [localeChosen, setLocaleChosen] = useState(() => {
		try {
			return localStorage.getItem(LOCALE_KEY) !== null;
		} catch {
			return true;
		}
	});
	const [desktopTheme, setDesktopTheme] = useState(documentTheme);
	const omarchy = useCouncil(store, s => s.theme);

	useLayoutEffect(injectCss, []);
	useEffect(() => {
		let alive = true;
		store
			.start()
			.then(({ role: r }) => alive && setRole(r))
			.catch(err => alive && setStartError(err));
		return () => {
			alive = false;
			store.dispose();
		};
	}, [store]);
	useEffect(() => {
		const observer = new MutationObserver(() => setDesktopTheme(documentTheme()));
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
		return () => observer.disconnect();
	}, []);

	const theme: "light" | "dark" = themePref === "system" ? (omarchy?.mode ?? desktopTheme) : themePref;
	const locale = detectLocale(localePref, typeof navigator !== "undefined" ? navigator.language : "ru");
	const i18n = useMemo(() => ({ locale, t: makeTranslator(locale) }), [locale]);
	const ui = useMemo(
		() => ({
			store,
			client,
			themePref,
			theme,
			localePref,
			localeChosen,
			setThemePref: (pref: ThemePref) => {
				setThemePrefState(pref);
				try {
					localStorage.setItem(THEME_KEY, pref);
				} catch {}
			},
			setLocalePref: (pref: LocalePref) => {
				setLocalePrefState(pref);
				setLocaleChosen(true);
				try {
					localStorage.setItem(LOCALE_KEY, pref);
				} catch {}
			},
		}),
		[store, client, themePref, theme, localePref, localeChosen],
	);

	const style = {
		"--c-omarchy-accent": omarchy?.accent,
		...(themePref === "system" && omarchy && omarchy.mode === theme
			? { "--c-omarchy-bg": omarchy.background, "--c-omarchy-fg": omarchy.foreground }
			: {}),
	} as React.CSSProperties;

	return (
		<CouncilUiContext.Provider value={ui}>
			<I18nContext.Provider value={i18n}>
				<div
					className="council-root"
					data-council-theme={theme}
					lang={locale}
					style={style}
					data-testid="council-root"
				>
					{startError ? (
						<StateView kind="error" title={i18n.t("state.error.title")} body={errorText(startError, i18n.t)} />
					) : role === "pip" ? (
						<PipView />
					) : role === "main" ? (
						<Shell layout={layout} />
					) : (
						<StateView kind="loading" />
					)}
				</div>
			</I18nContext.Provider>
		</CouncilUiContext.Provider>
	);
}
