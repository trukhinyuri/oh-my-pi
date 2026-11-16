import React, { useEffect, useRef, useState } from "react";
import type { OmpBrowserAnnotation, OmpBrowserTab, OmpChromeRelayProfile, UserAttachment } from "../types";
import {
	ArrowLeft,
	ArrowRight,
	AtSign,
	Check,
	ChevronDown,
	CloseX,
	Collapse,
	Expand,
	ExternalLink,
	GitDiff,
	Globe,
	MoreDots,
	Pages,
	Plus,
	Reload,
	Search,
	Sparkles,
	TerminalIcon,
} from "./Icons";

export interface CenterStageBrowserProps {
	tabs: OmpBrowserTab[];
	activeTabId: string;
	isExpanded: boolean;
	relays: OmpChromeRelayProfile[];
	addressBarRef?: React.RefObject<HTMLInputElement | null>;
	onSelectTab: (tabId: string) => void;
	onCloseTab: (tabId: string) => void;
	onNewTab: (kind?: OmpBrowserTab["kind"], initialUrl?: string, title?: string) => void;
	onUpdateTab: (tabId: string, patch: Partial<OmpBrowserTab>) => void;
	onToggleExpand: () => void;
	onOpenNewPage: () => void;
	onAttachToComposer: (attachment: UserAttachment, promptText?: string) => void;
	onWakeRelay: (emailOrPort: string) => Promise<{ ok: boolean; output: string }>;
	renderPageTab?: (tab: OmpBrowserTab) => React.ReactNode;
	renderChangesTab?: (tab: OmpBrowserTab) => React.ReactNode;
	renderTerminalTab?: (tab: OmpBrowserTab) => React.ReactNode;
	renderSubagentsTab?: (tab: OmpBrowserTab) => React.ReactNode;
}

interface SuggestedSiteCard {
	id: string;
	title: string;
	fullTitle: string;
	url: string;
	badgeKind: "linkedin" | "omp" | "globe" | "medium";
}

const SUGGESTED_SITES: SuggestedSiteCard[] = [
	{
		id: "mercury-writing",
		title: "Mercury Writing Principle...",
		fullTitle: "Mercury Writing Principles — LinkedIn",
		url: "https://www.linkedin.com/pulse/mercury-writing-principles/",
		badgeKind: "linkedin",
	},
	{
		id: "omp-documentation",
		title: "OMP Documentation",
		fullTitle: "OMP Documentation — oh-my-pi",
		url: "https://github.com/trukhinyuri/oh-my-pi",
		badgeKind: "omp",
	},
	{
		id: "frontier-studio",
		title: "Frontier Studio",
		fullTitle: "Frontier Studio — Local Control Plane",
		url: "http://127.0.0.1:4820",
		badgeKind: "globe",
	},
	{
		id: "medium",
		title: "Medium",
		fullTitle: "Medium — Where good ideas find you",
		url: "https://medium.com",
		badgeKind: "medium",
	},
];

interface WebviewElement extends HTMLElement {
	src: string;
	goBack?: () => void;
	goForward?: () => void;
	reload?: () => void;
	canGoBack?: () => boolean;
	canGoForward?: () => boolean;
	getURL?: () => string;
	getTitle?: () => string;
	send?: (channel: string, payload?: unknown) => void;
}

export const CenterStageBrowser: React.FC<CenterStageBrowserProps> = ({
	tabs,
	activeTabId,
	isExpanded,
	relays,
	addressBarRef: externalAddressRef,
	onSelectTab,
	onCloseTab,
	onNewTab,
	onUpdateTab,
	onToggleExpand,
	onOpenNewPage,
	onAttachToComposer,
	onWakeRelay,
	renderPageTab,
	renderChangesTab,
	renderTerminalTab,
	renderSubagentsTab,
}) => {
	const internalAddressRef = useRef<HTMLInputElement | null>(null);
	const addressInputRef = externalAddressRef ?? internalAddressRef;
	const webviewRef = useRef<WebviewElement | null>(null);

	const activeTab = tabs.find(t => t.id === activeTabId) ?? tabs[0];
	const [urlDraft, setUrlDraft] = useState<string>("");
	const [urlFocused, setUrlFocused] = useState<boolean>(false);
	const [showRelayMenu, setShowRelayMenu] = useState<boolean>(false);
	const [showMoreMenu, setShowMoreMenu] = useState<boolean>(false);
	const [relayFilter, setRelayFilter] = useState<string>("");
	const [wakingRelay, setWakingRelay] = useState<string | null>(null);
	const [relayFeedback, setRelayFeedback] = useState<string | null>(null);
	const [capturingScreenshot, setCapturingScreenshot] = useState<boolean>(false);

	// Annotation draft popover state when user clicks on the overlay
	const [pendingPin, setPendingPin] = useState<{
		x: number;
		y: number;
		selector: string;
		tagName: string;
		textSnippet: string;
		note: string;
	} | null>(null);

	const isElectron =
		typeof window !== "undefined" &&
		(window.ompDesktop?.windowType === "electron" || navigator.userAgent.toLowerCase().includes("electron"));

	useEffect(() => {
		if (!activeTab) return;
		if (activeTab.kind === "new-tab" || activeTab.url === "about:newtab") {
			setUrlDraft("");
		} else {
			setUrlDraft(activeTab.url);
		}
	}, [activeTab?.id, activeTab?.url, activeTab?.kind]);

	// Attach Electron <webview> event listeners when a web tab is active
	useEffect(() => {
		const el = webviewRef.current;
		if (!el || !isElectron || activeTab?.kind !== "web") return;

		const handleNavigate = (event: Event) => {
			const navEvent = event as Event & { url?: string };
			const nextUrl = navEvent.url ?? el.getURL?.() ?? activeTab.url;
			onUpdateTab(activeTab.id, {
				url: nextUrl,
				canGoBack: el.canGoBack ? el.canGoBack() : true,
				canGoForward: el.canGoForward ? el.canGoForward() : false,
			});
		};

		const handleTitle = (event: Event) => {
			const titleEvent = event as Event & { title?: string };
			if (titleEvent.title) {
				onUpdateTab(activeTab.id, { title: titleEvent.title });
			}
		};

		const handleStartLoading = () => {
			onUpdateTab(activeTab.id, { isLoading: true });
		};

		const handleStopLoading = () => {
			onUpdateTab(activeTab.id, {
				isLoading: false,
				canGoBack: el.canGoBack ? el.canGoBack() : activeTab.canGoBack,
				canGoForward: el.canGoForward ? el.canGoForward() : activeTab.canGoForward,
			});
		};

		const handleIpcMessage = (event: Event) => {
			const ipcEvent = event as Event & { channel?: string; args?: unknown[] };
			if (ipcEvent.channel === "omp-browser-annotation" && Array.isArray(ipcEvent.args) && ipcEvent.args[0]) {
				const raw = ipcEvent.args[0] as Record<string, unknown>;
				setPendingPin({
					x: typeof raw.x === "number" ? raw.x : 240,
					y: typeof raw.y === "number" ? raw.y : 180,
					selector: typeof raw.selector === "string" ? raw.selector : "body",
					tagName: typeof raw.tagName === "string" ? raw.tagName : "DIV",
					textSnippet: typeof raw.textSnippet === "string" ? raw.textSnippet : "",
					note: "",
				});
			}
		};

		el.addEventListener("did-navigate", handleNavigate);
		el.addEventListener("did-navigate-in-page", handleNavigate);
		el.addEventListener("page-title-updated", handleTitle);
		el.addEventListener("did-start-loading", handleStartLoading);
		el.addEventListener("did-stop-loading", handleStopLoading);
		el.addEventListener("ipc-message", handleIpcMessage);

		return () => {
			el.removeEventListener("did-navigate", handleNavigate);
			el.removeEventListener("did-navigate-in-page", handleNavigate);
			el.removeEventListener("page-title-updated", handleTitle);
			el.removeEventListener("did-start-loading", handleStartLoading);
			el.removeEventListener("did-stop-loading", handleStopLoading);
			el.removeEventListener("ipc-message", handleIpcMessage);
		};
	}, [activeTab?.id, activeTab?.kind, isElectron, onUpdateTab]);

	const resolveUrlOrSearch = (rawInput: string): { url: string; title: string } => {
		const trimmed = rawInput.trim();
		if (!trimmed) {
			return { url: "about:newtab", title: "New tab" };
		}
		if (
			trimmed.startsWith("http://") ||
			trimmed.startsWith("https://") ||
			trimmed.startsWith("file://") ||
			trimmed.startsWith("data:")
		) {
			try {
				const parsed = new URL(trimmed);
				return { url: trimmed, title: parsed.hostname || trimmed };
			} catch {
				return { url: trimmed, title: trimmed };
			}
		}
		if (trimmed.startsWith("/")) {
			return { url: `file://${trimmed}`, title: trimmed.split("/").pop() || trimmed };
		}
		const looksLikeDomain =
			/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(:[0-9]+)?(\/.*)?$/.test(trimmed) ||
			/^localhost(:[0-9]+)?(\/.*)?$/.test(trimmed) ||
			/^127\.0\.0\.1(:[0-9]+)?(\/.*)?$/.test(trimmed);
		if (looksLikeDomain) {
			const isLocal = trimmed.startsWith("localhost") || trimmed.startsWith("127.0.0.1");
			const url = `${isLocal ? "http" : "https"}://${trimmed}`;
			return { url, title: trimmed.split("/")[0] };
		}
		const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
		return { url: searchUrl, title: `${trimmed} - Search` };
	};

	const navigateActiveTab = (input: string, explicitTitle?: string) => {
		if (!activeTab) return;
		const { url, title } = resolveUrlOrSearch(input);
		if (url === "about:newtab") {
			onUpdateTab(activeTab.id, {
				kind: "new-tab",
				url: "about:newtab",
				title: "New tab",
			});
			return;
		}
		onUpdateTab(activeTab.id, {
			kind: "web",
			url,
			title: explicitTitle ?? title,
			canGoBack: true,
		});
		setUrlDraft(url);
	};

	const handleAddressKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Enter") {
			e.preventDefault();
			navigateActiveTab(urlDraft);
			e.currentTarget.blur();
		} else if (e.key === "Escape") {
			setUrlFocused(false);
			e.currentTarget.blur();
		}
	};

	const handleBack = () => {
		if (!activeTab) return;
		if (isElectron && webviewRef.current?.canGoBack?.()) {
			webviewRef.current.goBack?.();
			return;
		}
		if (activeTab.kind === "web") {
			onUpdateTab(activeTab.id, {
				kind: "new-tab",
				url: "about:newtab",
				title: "New tab",
				canGoBack: false,
			});
			setUrlDraft("");
		}
	};

	const handleForward = () => {
		if (isElectron && webviewRef.current?.canGoForward?.()) {
			webviewRef.current.goForward?.();
		}
	};

	const handleReload = () => {
		if (!activeTab) return;
		if (isElectron && webviewRef.current?.reload) {
			webviewRef.current.reload();
			return;
		}
		if (activeTab.kind === "web") {
			onUpdateTab(activeTab.id, { isLoading: true });
			setTimeout(() => {
				onUpdateTab(activeTab.id, { isLoading: false });
			}, 250);
		}
	};

	const handleAttachTabToChat = () => {
		if (!activeTab) return;
		const annotations = activeTab.annotations ?? [];
		const notesSummary =
			annotations.length > 0
				? `\nAnnotations:\n${annotations
						.map((a, idx) => `${idx + 1}. [${a.tagName} ${a.selector}] (${a.x},${a.y}): ${a.note}`)
						.join("\n")}`
				: "";
		const attachment: UserAttachment = {
			id: `tab-${activeTab.id}-${Date.now()}`,
			name: `${activeTab.title} (${activeTab.url || activeTab.kind})`,
			path: activeTab.url,
			kind: "tab",
		};
		onAttachToComposer(attachment, `Context from tab "${activeTab.title}" (${activeTab.url}):${notesSummary}`);
	};

	const handleCaptureScreenshotToChat = async () => {
		if (!activeTab || capturingScreenshot) return;
		setCapturingScreenshot(true);
		try {
			const res = await window.ompDesktop?.captureWebviewScreenshot?.();
			const attachment: UserAttachment = {
				id: `screenshot-${Date.now()}`,
				name: `Screenshot - ${activeTab.title}.png`,
				mimeType: "image/png",
				dataUrl: res?.dataUrl,
				kind: "image",
			};
			onAttachToComposer(attachment);
		} finally {
			setCapturingScreenshot(false);
		}
	};

	const handleToggleAnnotationMode = () => {
		if (!activeTab) return;
		const nextEnabled = !activeTab.annotationMode;
		onUpdateTab(activeTab.id, {
			annotationMode: nextEnabled,
		});
		webviewRef.current?.send?.("omp-browser:set-annotation-mode", {
			enabled: nextEnabled,
		});
		setPendingPin(null);
	};

	const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
		if (!activeTab?.annotationMode) return;
		const rect = e.currentTarget.getBoundingClientRect();
		const x = Math.round(e.clientX - rect.left);
		const y = Math.round(e.clientY - rect.top);
		setPendingPin({
			x,
			y,
			selector: `viewport(${x}px, ${y}px)`,
			tagName: "ELEMENT",
			textSnippet: activeTab.title,
			note: "",
		});
	};

	const handleSaveAnnotationPin = () => {
		if (!activeTab || !pendingPin || !pendingPin.note.trim()) return;
		const nextAnnotation: OmpBrowserAnnotation = {
			id: `ann-${Date.now()}`,
			selector: pendingPin.selector,
			tagName: pendingPin.tagName,
			textSnippet: pendingPin.textSnippet,
			note: pendingPin.note.trim(),
			x: pendingPin.x,
			y: pendingPin.y,
			createdAt: Date.now(),
		};
		const existing = activeTab.annotations ?? [];
		onUpdateTab(activeTab.id, {
			annotations: [...existing, nextAnnotation],
		});
		setPendingPin(null);
	};

	const handleDeleteAnnotation = (annotationId: string) => {
		if (!activeTab) return;
		const existing = activeTab.annotations ?? [];
		onUpdateTab(activeTab.id, {
			annotations: existing.filter(a => a.id !== annotationId),
		});
	};

	const handleSendAnnotationsToChat = () => {
		if (!activeTab) return;
		const annotations = activeTab.annotations ?? [];
		if (annotations.length === 0) return;
		const formatted = [
			`Browser DOM Annotations on **${activeTab.title}** (\`${activeTab.url}\`):`,
			...annotations.map(
				(a, i) =>
					`${i + 1}. \`${a.selector}\` (<${a.tagName.toLowerCase()}> at ${a.x}px, ${a.y}px): ${a.note}${
						a.textSnippet ? ` — *"${a.textSnippet}"*` : ""
					}`,
			),
		].join("\n");
		const attachment: UserAttachment = {
			id: `tab-annotations-${Date.now()}`,
			name: `${annotations.length} Browser Annotations (${activeTab.title})`,
			path: activeTab.url,
			kind: "tab",
		};
		onAttachToComposer(attachment, formatted);
	};

	const handleWakeRelayClick = async (profile: OmpChromeRelayProfile) => {
		setWakingRelay(profile.email);
		setRelayFeedback(null);
		try {
			const res = await onWakeRelay(profile.email || String(profile.port));
			onUpdateTab(activeTab.id, { relayPort: profile.port });
			setRelayFeedback(
				res.ok
					? `Connected ${profile.email} (:${profile.port})`
					: `Relay ${profile.email}: ${res.output || "woke profile"}`,
			);
		} catch (err) {
			setRelayFeedback(err instanceof Error ? err.message : "Failed to wake relay");
		} finally {
			setWakingRelay(null);
		}
	};

	const filteredRelays = relays.filter(
		r =>
			!relayFilter.trim() ||
			r.email.toLowerCase().includes(relayFilter.toLowerCase()) ||
			String(r.port).includes(relayFilter.trim()) ||
			r.profileDir.toLowerCase().includes(relayFilter.toLowerCase()),
	);

	const renderTabIcon = (tab: OmpBrowserTab) => {
		switch (tab.kind) {
			case "page":
				return <Pages size={14} className="shrink-0 text-[#a8a8a8]" />;
			case "changes":
				return <GitDiff size={14} className="shrink-0 text-[#40c977]" />;
			case "terminal":
				return <TerminalIcon size={14} className="shrink-0 text-[#339cff]" />;
			case "subagents":
				return <Sparkles size={14} className="shrink-0 text-[#ad7bf9]" />;
			case "new-tab":
			case "web":
			default:
				return <Globe size={14} className="shrink-0 text-[#b4b4b4]" />;
		}
	};

	const renderSuggestedBadge = (kind: SuggestedSiteCard["badgeKind"]) => {
		switch (kind) {
			case "linkedin":
				return (
					<div
						style={{
							width: 32,
							height: 32,
							borderRadius: 7,
							backgroundColor: "#0a66c2",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							color: "#ffffff",
							fontWeight: 700,
							fontSize: 18,
							fontFamily: "var(--font-sans)",
							letterSpacing: "-0.5px",
							boxShadow: "0 1px 3px rgba(0,0,0,0.35)",
						}}
					>
						in
					</div>
				);
			case "omp":
				return (
					<div
						style={{
							width: 32,
							height: 32,
							borderRadius: 7,
							backgroundColor: "#ffffff",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							color: "#0d0d0d",
							boxShadow: "0 1px 3px rgba(0,0,0,0.35)",
						}}
					>
						<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#111111" strokeWidth="1.75">
							<path d="M12 3.5a4.2 4.2 0 0 1 3.9 2.6 4.2 4.2 0 0 1 4.2 2.4 4.2 4.2 0 0 1-.6 4.8 4.2 4.2 0 0 1-1.9 4.5 4.2 4.2 0 0 1-4.7.8A4.2 4.2 0 0 1 9 20.5a4.2 4.2 0 0 1-3.9-2.6 4.2 4.2 0 0 1-4.2-2.4 4.2 4.2 0 0 1 .6-4.8 4.2 4.2 0 0 1 1.9-4.5 4.2 4.2 0 0 1 4.7-.8A4.2 4.2 0 0 1 12 3.5Z" />
							<polygon points="12,8.2 15.3,10.1 15.3,13.9 12,15.8 8.7,13.9 8.7,10.1" />
						</svg>
					</div>
				);
			case "globe":
				return (
					<div
						style={{
							width: 32,
							height: 32,
							borderRadius: 7,
							backgroundColor: "#262626",
							border: "1px solid rgba(255,255,255,0.08)",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							color: "#e5e5e5",
							boxShadow: "0 1px 3px rgba(0,0,0,0.35)",
						}}
					>
						<Globe size={18} />
					</div>
				);
			case "medium":
				return (
					<div
						style={{
							width: 32,
							height: 32,
							borderRadius: 7,
							backgroundColor: "#1f1f1f",
							border: "1px solid rgba(255,255,255,0.08)",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							color: "#ffffff",
							fontFamily: "Georgia, 'Times New Roman', serif",
							fontWeight: 700,
							fontSize: 15,
							letterSpacing: "-0.4px",
							boxShadow: "0 1px 3px rgba(0,0,0,0.35)",
						}}
					>
						Me
					</div>
				);
		}
	};

	const showBrowserToolbar = !activeTab || activeTab.kind === "new-tab" || activeTab.kind === "web";

	return (
		<div
			className="omp-center-stage"
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minWidth: 0,
				minHeight: 0,
				height: "100%",
				backgroundColor: "#171717",
				borderRight: "1px solid rgba(255, 255, 255, 0.06)",
				userSelect: "none",
				position: "relative",
			}}
		>
			{/* 1. Top Tab Bar (42px height, #181818) */}
			<div
				style={{
					height: 42,
					minHeight: 42,
					backgroundColor: "#181818",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					padding: "0 8px",
					gap: 6,
					borderBottom: showBrowserToolbar ? "none" : "1px solid rgba(255,255,255,0.06)",
				}}
			>
				{/* Left: Open Tabs + '+' New Tab button */}
				<div
					style={{
						display: "flex",
						alignItems: "center",
						gap: 4,
						flex: 1,
						minWidth: 0,
						overflowX: "auto",
					}}
				>
					{tabs.map(tab => {
						const isActive = tab.id === activeTab?.id;
						return (
							<div
								key={tab.id}
								onClick={() => onSelectTab(tab.id)}
								title={`${tab.title}${tab.url && tab.url !== "about:newtab" ? ` — ${tab.url}` : ""}`}
								style={{
									height: 30,
									minWidth: 215,
									maxWidth: 245,
									padding: "0 8px 0 10px",
									borderRadius: 8,
									backgroundColor: isActive ? "#2a2a2a" : "transparent",
									color: isActive ? "#ededed" : "#9a9a9a",
									display: "flex",
									alignItems: "center",
									gap: 7,
									cursor: "pointer",
									fontSize: 12.5,
									fontWeight: 450,
									transition: "background-color 0.12s ease, color 0.12s ease",
									flexShrink: 0,
								}}
							>
								{renderTabIcon(tab)}
								<span
									style={{
										flex: 1,
										overflow: "hidden",
										textOverflow: "ellipsis",
										whiteSpace: "nowrap",
									}}
								>
									{tab.title}
								</span>
								{tab.relayPort && (
									<span
										style={{
											fontSize: 10,
											padding: "1px 4px",
											borderRadius: 4,
											backgroundColor: "rgba(2, 133, 255, 0.2)",
											color: "#66b5ff",
										}}
									>
										:{tab.relayPort}
									</span>
								)}
								<button
									type="button"
									onClick={e => {
										e.stopPropagation();
										onCloseTab(tab.id);
									}}
									title="Close tab (Ctrl+W)"
									style={{
										width: 18,
										height: 18,
										borderRadius: 4,
										border: "none",
										background: "transparent",
										color: "#9a9a9a",
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										cursor: "pointer",
										padding: 0,
									}}
								>
									<CloseX size={12} />
								</button>
							</div>
						);
					})}

					<button
						type="button"
						onClick={() => onNewTab("new-tab", "about:newtab", "New tab")}
						title="New browser tab (Ctrl+T)"
						style={{
							width: 28,
							height: 28,
							borderRadius: 8,
							border: "none",
							background: "transparent",
							color: "#9e9e9e",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							cursor: "pointer",
							flexShrink: 0,
						}}
					>
						<Plus size={15} />
					</button>
				</div>

				{/* Right: Expand Stage Button */}
				<div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
					<button
						type="button"
						onClick={onToggleExpand}
						title={isExpanded ? "Restore split view (Ctrl+Shift+D)" : "Expand stage full width (Ctrl+Shift+D)"}
						style={{
							width: 28,
							height: 28,
							borderRadius: 6,
							border: "none",
							background: "transparent",
							color: "#8f8f8f",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							cursor: "pointer",
						}}
					>
						{isExpanded ? <Collapse size={15} /> : <Expand size={15} />}
					</button>
				</div>
			</div>

			{/* 2. Browser Navigation Toolbar (50px height, #181818) */}
			{showBrowserToolbar && (
				<div
					style={{
						height: 50,
						minHeight: 50,
						backgroundColor: "#181818",
						borderBottom: "1px solid rgba(255, 255, 255, 0.06)",
						display: "flex",
						alignItems: "center",
						padding: "0 10px",
						gap: 8,
						position: "relative",
					}}
				>
					{/* Left Navigation Pill: Back, Forward, Reload */}
					<div
						style={{
							height: 32,
							borderRadius: 9999,
							backgroundColor: "#222222",
							display: "flex",
							alignItems: "center",
							padding: "0 4px",
							gap: 2,
							flexShrink: 0,
						}}
					>
						<button
							type="button"
							onClick={handleBack}
							disabled={!activeTab?.canGoBack && activeTab?.kind !== "web"}
							title="Back"
							style={{
								width: 26,
								height: 26,
								borderRadius: 9999,
								border: "none",
								background: "transparent",
								color: activeTab?.canGoBack || activeTab?.kind === "web" ? "#d4d4d4" : "#555555",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								cursor: activeTab?.canGoBack || activeTab?.kind === "web" ? "pointer" : "default",
							}}
						>
							<ArrowLeft size={14} />
						</button>
						<button
							type="button"
							onClick={handleForward}
							disabled={!activeTab?.canGoForward}
							title="Forward"
							style={{
								width: 26,
								height: 26,
								borderRadius: 9999,
								border: "none",
								background: "transparent",
								color: activeTab?.canGoForward ? "#d4d4d4" : "#555555",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								cursor: activeTab?.canGoForward ? "pointer" : "default",
							}}
						>
							<ArrowRight size={14} />
						</button>
						<button
							type="button"
							onClick={handleReload}
							title="Reload page (Ctrl+R)"
							style={{
								width: 26,
								height: 26,
								borderRadius: 9999,
								border: "none",
								background: "transparent",
								color: "#d4d4d4",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								cursor: "pointer",
							}}
						>
							<Reload size={14} />
						</button>
					</div>

					{/* Center Rounded-Full URL / Search Input Pill (#222222) */}
					<div
						style={{
							flex: 1,
							height: 32,
							borderRadius: 9999,
							backgroundColor: "#222222",
							border: urlFocused ? "1px solid rgba(51, 156, 255, 0.55)" : "1px solid rgba(255, 255, 255, 0.03)",
							display: "flex",
							alignItems: "center",
							padding: "0 14px",
							position: "relative",
							minWidth: 160,
						}}
					>
						<input
							ref={addressInputRef}
							type="text"
							value={urlDraft}
							onFocus={e => {
								setUrlFocused(true);
								e.currentTarget.select();
							}}
							onBlur={() => setUrlFocused(false)}
							onChange={e => setUrlDraft(e.target.value)}
							onKeyDown={handleAddressKeyDown}
							placeholder="Search or enter a URL"
							style={{
								width: "100%",
								height: "100%",
								background: "transparent",
								border: "none",
								outline: "none",
								color: "#ececec",
								fontSize: 13,
								textAlign: !urlFocused && !urlDraft ? "center" : "left",
								fontFamily: "var(--font-sans)",
							}}
						/>
						{activeTab?.kind === "web" && (
							<div style={{ display: "flex", alignItems: "center", gap: 4, marginLeft: 6 }}>
								<button
									type="button"
									onClick={handleAttachTabToChat}
									title="Attach active tab (@tab) to Chat Composer"
									style={{
										height: 22,
										padding: "0 7px",
										borderRadius: 9999,
										border: "1px solid rgba(255,255,255,0.08)",
										backgroundColor: "#2c2c2c",
										color: "#cfcfcf",
										fontSize: 11,
										display: "flex",
										alignItems: "center",
										gap: 3,
										cursor: "pointer",
									}}
								>
									<AtSign size={11} />
									<span>tab</span>
								</button>
								<button
									type="button"
									onClick={handleToggleAnnotationMode}
									title="Toggle interactive DOM element annotation mode (Ctrl+Shift+A)"
									style={{
										width: 22,
										height: 22,
										borderRadius: 9999,
										border: "none",
										backgroundColor: activeTab.annotationMode ? "#0285ff" : "transparent",
										color: activeTab.annotationMode ? "#ffffff" : "#9e9e9e",
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										cursor: "pointer",
									}}
								>
									<svg
										width="13"
										height="13"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
									>
										<path d="m3 3 7.07 16.97 2.51-7.39 7.39-2.51L3 3z" />
										<path d="m13 13 6 6" />
									</svg>
								</button>
								<button
									type="button"
									onClick={handleCaptureScreenshotToChat}
									title="Capture browser viewport screenshot to Chat Composer"
									style={{
										width: 22,
										height: 22,
										borderRadius: 9999,
										border: "none",
										backgroundColor: "transparent",
										color: capturingScreenshot ? "#40c977" : "#9e9e9e",
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										cursor: "pointer",
									}}
								>
									<svg
										width="13"
										height="13"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
									>
										<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
										<circle cx="12" cy="13" r="3" />
									</svg>
								</button>
							</div>
						)}
					</div>

					{/* Right Toolbar Icons: Extensions/Relay Button & More (...) Button matching screenshot */}
					<div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
						{/* Puzzle / Chrome Profile Relay Switcher Button (#222222 circle) */}
						<button
							type="button"
							onClick={() => {
								setShowRelayMenu(v => !v);
								setShowMoreMenu(false);
							}}
							title="Chrome Profile Relays & Browser Tools (17 profiles)"
							style={{
								height: 32,
								minWidth: 32,
								padding: activeTab?.relayPort ? "0 10px" : "0",
								borderRadius: 9999,
								border: showRelayMenu ? "1px solid rgba(51, 156, 255, 0.5)" : "none",
								backgroundColor: "#222222",
								color: activeTab?.relayPort ? "#66b5ff" : "#cfcfcf",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								gap: 5,
								cursor: "pointer",
							}}
						>
							<svg
								width="15"
								height="15"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.9"
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								<path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z" />
							</svg>
							{activeTab?.relayPort && (
								<span style={{ fontSize: 11, fontWeight: 500 }}>:{activeTab.relayPort}</span>
							)}
						</button>

						{/* More (...) Menu Button (#222222 circle) */}
						<button
							type="button"
							onClick={() => {
								setShowMoreMenu(v => !v);
								setShowRelayMenu(false);
							}}
							title="Browser & Stage Options"
							style={{
								width: 32,
								height: 32,
								borderRadius: 9999,
								border: "none",
								backgroundColor: "#222222",
								color: "#cfcfcf",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								cursor: "pointer",
							}}
						>
							<MoreDots size={16} />
						</button>
					</div>

					{/* Chrome Profile Relay Switcher Popover */}
					{showRelayMenu && (
						<div
							style={{
								position: "absolute",
								top: 48,
								right: 44,
								width: 360,
								maxHeight: 440,
								backgroundColor: "#212121",
								border: "1px solid rgba(255,255,255,0.12)",
								borderRadius: 12,
								boxShadow: "0 12px 32px rgba(0,0,0,0.55)",
								zIndex: 80,
								display: "flex",
								flexDirection: "column",
								overflow: "hidden",
							}}
						>
							<div
								style={{
									padding: "10px 12px",
									borderBottom: "1px solid rgba(255,255,255,0.08)",
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
								}}
							>
								<div>
									<div style={{ fontSize: 12.5, fontWeight: 600, color: "#f3f3f3" }}>
										Browser Tools & Chrome Profile Relays
									</div>
									<div style={{ fontSize: 11, color: "#8f8f8f" }}>
										{relays.length} isolated Chrome debugging profiles
									</div>
								</div>
								<button
									type="button"
									onClick={() => setShowRelayMenu(false)}
									style={{
										background: "transparent",
										border: "none",
										color: "#8f8f8f",
										cursor: "pointer",
									}}
								>
									<CloseX size={14} />
								</button>
							</div>

							{/* Quick Page Actions row inside Relay popover */}
							<div
								style={{
									padding: "8px 10px",
									borderBottom: "1px solid rgba(255,255,255,0.06)",
									display: "flex",
									gap: 6,
								}}
							>
								<button
									type="button"
									onClick={() => {
										handleAttachTabToChat();
										setShowRelayMenu(false);
									}}
									style={{
										flex: 1,
										height: 28,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.08)",
										backgroundColor: "#2a2a2a",
										color: "#e5e5e5",
										fontSize: 11.5,
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										gap: 5,
										cursor: "pointer",
									}}
								>
									<AtSign size={12} />
									<span>Send @tab</span>
								</button>
								<button
									type="button"
									onClick={() => {
										handleToggleAnnotationMode();
										setShowRelayMenu(false);
									}}
									style={{
										flex: 1,
										height: 28,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.08)",
										backgroundColor: activeTab?.annotationMode ? "#0285ff" : "#2a2a2a",
										color: "#e5e5e5",
										fontSize: 11.5,
										cursor: "pointer",
									}}
								>
									{activeTab?.annotationMode ? "Annotating ON" : "Annotate DOM"}
								</button>
								<button
									type="button"
									onClick={() => {
										void handleCaptureScreenshotToChat();
										setShowRelayMenu(false);
									}}
									style={{
										flex: 1,
										height: 28,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.08)",
										backgroundColor: "#2a2a2a",
										color: "#e5e5e5",
										fontSize: 11.5,
										cursor: "pointer",
									}}
								>
									Screenshot
								</button>
							</div>

							{/* Search filter */}
							<div style={{ padding: "8px 10px" }}>
								<div
									style={{
										display: "flex",
										alignItems: "center",
										gap: 6,
										backgroundColor: "#181818",
										borderRadius: 8,
										padding: "0 8px",
										height: 28,
										border: "1px solid rgba(255,255,255,0.07)",
									}}
								>
									<Search size={13} className="text-[#8f8f8f]" />
									<input
										type="text"
										value={relayFilter}
										onChange={e => setRelayFilter(e.target.value)}
										placeholder="Filter profile email or port..."
										style={{
											flex: 1,
											background: "transparent",
											border: "none",
											outline: "none",
											color: "#e5e5e5",
											fontSize: 12,
										}}
									/>
								</div>
							</div>

							{relayFeedback && (
								<div
									style={{
										margin: "0 10px 6px 10px",
										padding: "6px 8px",
										borderRadius: 6,
										backgroundColor: "rgba(4, 184, 76, 0.14)",
										color: "#66d492",
										fontSize: 11,
									}}
								>
									{relayFeedback}
								</div>
							)}

							<div style={{ overflowY: "auto", maxHeight: 260, padding: "0 6px 8px 6px" }}>
								{filteredRelays.map(profile => {
									const isCurrent = activeTab?.relayPort === profile.port;
									return (
										<div
											key={`${profile.email}-${profile.port}`}
											style={{
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												padding: "6px 8px",
												borderRadius: 8,
												backgroundColor: isCurrent ? "rgba(2,133,255,0.14)" : "transparent",
											}}
										>
											<div style={{ minWidth: 0, flex: 1 }}>
												<div
													style={{
														display: "flex",
														alignItems: "center",
														gap: 6,
														fontSize: 12,
														color: "#ececec",
														fontWeight: 500,
													}}
												>
													<span
														style={{
															width: 7,
															height: 7,
															borderRadius: 9999,
															backgroundColor: profile.active ? "#04b84c" : "#5d5d5d",
															flexShrink: 0,
														}}
													/>
													<span
														style={{
															overflow: "hidden",
															textOverflow: "ellipsis",
															whiteSpace: "nowrap",
														}}
													>
														{profile.email}
													</span>
												</div>
												<div style={{ fontSize: 10.5, color: "#8a8a8a", paddingLeft: 13 }}>
													{profile.profileDir} · CDP :{profile.port}
												</div>
											</div>
											<button
												type="button"
												onClick={() => void handleWakeRelayClick(profile)}
												disabled={wakingRelay === profile.email}
												style={{
													height: 24,
													padding: "0 9px",
													borderRadius: 6,
													border: "1px solid rgba(255,255,255,0.1)",
													backgroundColor: isCurrent ? "#0285ff" : "#2c2c2c",
													color: "#ffffff",
													fontSize: 11,
													fontWeight: 500,
													cursor: "pointer",
													flexShrink: 0,
												}}
											>
												{wakingRelay === profile.email
													? "Waking..."
													: isCurrent
														? "Connected"
														: "Wake / Connect"}
											</button>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{/* '...' More Dropdown Menu */}
					{showMoreMenu && (
						<div
							style={{
								position: "absolute",
								top: 48,
								right: 10,
								width: 230,
								backgroundColor: "#212121",
								border: "1px solid rgba(255,255,255,0.12)",
								borderRadius: 10,
								boxShadow: "0 10px 28px rgba(0,0,0,0.5)",
								padding: 5,
								zIndex: 80,
							}}
						>
							{[
								{
									label: "New Page (Canvas Editor)",
									action: () => {
										onOpenNewPage();
										setShowMoreMenu(false);
									},
								},
								{
									label: "Attach @tab to Chat",
									action: () => {
										handleAttachTabToChat();
										setShowMoreMenu(false);
									},
								},
								{
									label: activeTab?.annotationMode
										? "Disable DOM Annotation Mode"
										: "Enable DOM Annotation Mode",
									action: () => {
										handleToggleAnnotationMode();
										setShowMoreMenu(false);
									},
								},
								{
									label: "Capture Screenshot to Chat",
									action: () => {
										void handleCaptureScreenshotToChat();
										setShowMoreMenu(false);
									},
								},
								{
									label: "Open Git Changes Review",
									action: () => {
										onNewTab("changes", "omp://changes", "Changes");
										setShowMoreMenu(false);
									},
								},
								{
									label: "Open Integrated Terminal",
									action: () => {
										onNewTab("terminal", "omp://terminal", "Terminal");
										setShowMoreMenu(false);
									},
								},
								{
									label: "Open Subagents & Jobs",
									action: () => {
										onNewTab("subagents", "omp://subagents", "Subagents & Jobs");
										setShowMoreMenu(false);
									},
								},
							].map(item => (
								<button
									key={item.label}
									type="button"
									onClick={item.action}
									style={{
										width: "100%",
										textAlign: "left",
										padding: "7px 10px",
										borderRadius: 6,
										border: "none",
										background: "transparent",
										color: "#e5e5e5",
										fontSize: 12.5,
										cursor: "pointer",
										display: "block",
									}}
								>
									{item.label}
								</button>
							))}
						</div>
					)}
				</div>
			)}

			{/* 3. Main Stage Surface Content */}
			<div
				style={{
					flex: 1,
					minHeight: 0,
					position: "relative",
					display: "flex",
					flexDirection: "column",
					backgroundColor: "#171717",
					overflow: "hidden",
				}}
			>
				{/* A. New Tab Page (Matches reference screenshot 1:1) */}
				{(!activeTab || activeTab.kind === "new-tab") && (
					<div
						style={{
							flex: 1,
							overflowY: "auto",
							padding: "56px 32px 40px 32px",
						}}
					>
						<div
							style={{
								maxWidth: 640,
								margin: "0 auto",
							}}
						>
							{/* Tools Section */}
							<div
								style={{
									fontSize: 13,
									fontWeight: 500,
									color: "#9b9b9b",
									marginBottom: 12,
									letterSpacing: "-0.1px",
								}}
							>
								Tools
							</div>

							<button
								type="button"
								onClick={onOpenNewPage}
								style={{
									width: 270,
									height: 44,
									borderRadius: 12,
									backgroundColor: "#242424",
									border: "1px solid rgba(255, 255, 255, 0.04)",
									padding: "0 14px",
									display: "flex",
									alignItems: "center",
									gap: 10,
									cursor: "pointer",
									color: "#e8e8e8",
									fontSize: 13,
									fontWeight: 500,
									textAlign: "left",
									transition: "background-color 0.14s ease",
								}}
							>
								<svg
									width="16"
									height="16"
									viewBox="0 0 24 24"
									fill="none"
									stroke="#9b9b9b"
									strokeWidth="1.9"
									strokeLinecap="round"
									strokeLinejoin="round"
								>
									<rect x="4" y="3" width="16" height="18" rx="3" />
									<line x1="8" y1="8" x2="16" y2="8" />
									<line x1="8" y1="12" x2="13" y2="12" />
								</svg>
								<span>New page</span>
							</button>

							{/* Suggested Section */}
							<div
								style={{
									fontSize: 13,
									fontWeight: 500,
									color: "#9b9b9b",
									marginTop: 34,
									marginBottom: 24,
									letterSpacing: "-0.1px",
								}}
							>
								Suggested
							</div>

							<div
								style={{
									display: "grid",
									gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
									gap: 16,
								}}
							>
								{SUGGESTED_SITES.map(site => (
									<button
										key={site.id}
										type="button"
										onClick={() => navigateActiveTab(site.url, site.fullTitle)}
										title={`${site.fullTitle} (${site.url})`}
										style={{
											background: "transparent",
											border: "none",
											borderRadius: 12,
											padding: "10px 6px",
											display: "flex",
											flexDirection: "column",
											alignItems: "center",
											gap: 12,
											cursor: "pointer",
											color: "#d4d4d4",
											minWidth: 0,
										}}
									>
										{renderSuggestedBadge(site.badgeKind)}
										<span
											style={{
												fontSize: 12.5,
												color: "#d4d4d4",
												fontWeight: 400,
												width: "100%",
												overflow: "hidden",
												textOverflow: "ellipsis",
												whiteSpace: "nowrap",
												textAlign: "center",
											}}
										>
											{site.title}
										</span>
									</button>
								))}
							</div>
						</div>
					</div>
				)}

				{/* B. Active Web Tab (Real Electron <webview> or fallback <iframe> + Annotation Overlay) */}
				{activeTab?.kind === "web" && (
					<div style={{ flex: 1, position: "relative", display: "flex", flexDirection: "column" }}>
						{/* Annotation Toolbar Banner when annotationMode or annotations exist */}
						{(activeTab.annotationMode || (activeTab.annotations?.length ?? 0) > 0) && (
							<div
								style={{
									height: 36,
									backgroundColor: "#202020",
									borderBottom: "1px solid rgba(255,255,255,0.08)",
									padding: "0 12px",
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									fontSize: 12,
									color: "#dfdfdf",
								}}
							>
								<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
									<span
										style={{
											width: 8,
											height: 8,
											borderRadius: 9999,
											backgroundColor: activeTab.annotationMode ? "#0285ff" : "#40c977",
										}}
									/>
									<span>
										{activeTab.annotationMode
											? "DOM Annotation Mode active — click anywhere on the page to pin a review note"
											: `${activeTab.annotations?.length ?? 0} page annotations pinned`}
									</span>
								</div>
								<div style={{ display: "flex", alignItems: "center", gap: 6 }}>
									{(activeTab.annotations?.length ?? 0) > 0 && (
										<button
											type="button"
											onClick={handleSendAnnotationsToChat}
											style={{
												height: 24,
												padding: "0 10px",
												borderRadius: 6,
												border: "none",
												backgroundColor: "#0285ff",
												color: "#ffffff",
												fontSize: 11.5,
												fontWeight: 500,
												cursor: "pointer",
											}}
										>
											Send {activeTab.annotations?.length} annotations to chat
										</button>
									)}
									<button
										type="button"
										onClick={handleToggleAnnotationMode}
										style={{
											height: 24,
											padding: "0 8px",
											borderRadius: 6,
											border: "1px solid rgba(255,255,255,0.12)",
											background: "transparent",
											color: "#cfcfcf",
											fontSize: 11.5,
											cursor: "pointer",
										}}
									>
										{activeTab.annotationMode ? "Done" : "Add Pin"}
									</button>
								</div>
							</div>
						)}

						{/* Web Viewport */}
						<div style={{ flex: 1, position: "relative", backgroundColor: "#ffffff" }}>
							{isElectron ? (
								React.createElement("webview", {
									ref: webviewRef,
									src: activeTab.url,
									partition: "persist:omp-browser",
									allowpopups: "true",
									style: {
										width: "100%",
										height: "100%",
										border: "none",
									},
								})
							) : (
								<iframe
									src={activeTab.url}
									title={activeTab.title}
									sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
									style={{
										width: "100%",
										height: "100%",
										border: "none",
										backgroundColor: "#ffffff",
									}}
								/>
							)}

							{/* Interactive DOM Annotation Overlay */}
							{(activeTab.annotationMode || (activeTab.annotations?.length ?? 0) > 0) && (
								<div
									onClick={handleOverlayClick}
									style={{
										position: "absolute",
										inset: 0,
										pointerEvents: activeTab.annotationMode ? "auto" : "none",
										cursor: activeTab.annotationMode ? "crosshair" : "default",
										backgroundColor: activeTab.annotationMode ? "rgba(2, 133, 255, 0.04)" : "transparent",
									}}
								>
									{(activeTab.annotations ?? []).map((ann, idx) => (
										<div
											key={ann.id}
											onClick={e => e.stopPropagation()}
											style={{
												position: "absolute",
												left: ann.x,
												top: ann.y,
												transform: "translate(-50%, -50%)",
												pointerEvents: "auto",
												zIndex: 20,
											}}
										>
											<div
												title={`${ann.selector}: ${ann.note}`}
												style={{
													display: "flex",
													alignItems: "center",
													gap: 6,
													backgroundColor: "#181818",
													color: "#ffffff",
													border: "1.5px solid #0285ff",
													borderRadius: 9999,
													padding: "3px 8px 3px 6px",
													boxShadow: "0 4px 12px rgba(0,0,0,0.45)",
													fontSize: 11.5,
												}}
											>
												<span
													style={{
														width: 18,
														height: 18,
														borderRadius: 9999,
														backgroundColor: "#0285ff",
														color: "#ffffff",
														fontWeight: 700,
														fontSize: 10.5,
														display: "flex",
														alignItems: "center",
														justifyContent: "center",
													}}
												>
													{idx + 1}
												</span>
												<span
													style={{
														maxWidth: 180,
														overflow: "hidden",
														textOverflow: "ellipsis",
														whiteSpace: "nowrap",
													}}
												>
													{ann.note}
												</span>
												<button
													type="button"
													onClick={() => handleDeleteAnnotation(ann.id)}
													style={{
														border: "none",
														background: "transparent",
														color: "#8f8f8f",
														cursor: "pointer",
														padding: 0,
														display: "flex",
													}}
												>
													<CloseX size={11} />
												</button>
											</div>
										</div>
									))}

									{/* Pending Annotation Editor Card */}
									{pendingPin && (
										<div
											onClick={e => e.stopPropagation()}
											style={{
												position: "absolute",
												left: Math.min(pendingPin.x, 420),
												top: Math.max(16, pendingPin.y - 20),
												width: 280,
												backgroundColor: "#212121",
												border: "1px solid rgba(255,255,255,0.16)",
												borderRadius: 12,
												padding: 10,
												boxShadow: "0 12px 28px rgba(0,0,0,0.55)",
												pointerEvents: "auto",
												zIndex: 30,
											}}
										>
											<div
												style={{
													fontSize: 11,
													color: "#8f8f8f",
													marginBottom: 6,
													fontFamily: "var(--font-mono)",
												}}
											>
												{pendingPin.selector}
											</div>
											<textarea
												autoFocus
												value={pendingPin.note}
												onChange={e =>
													setPendingPin(prev => (prev ? { ...prev, note: e.target.value } : null))
												}
												onKeyDown={e => {
													if (e.key === "Enter" && !e.shiftKey) {
														e.preventDefault();
														handleSaveAnnotationPin();
													} else if (e.key === "Escape") {
														setPendingPin(null);
													}
												}}
												placeholder="Describe what omp should inspect or fix here..."
												rows={3}
												style={{
													width: "100%",
													backgroundColor: "#161616",
													border: "1px solid rgba(255,255,255,0.1)",
													borderRadius: 8,
													padding: 8,
													color: "#ececec",
													fontSize: 12,
													resize: "none",
													outline: "none",
												}}
											/>
											<div
												style={{
													display: "flex",
													justifyContent: "flex-end",
													gap: 6,
													marginTop: 8,
												}}
											>
												<button
													type="button"
													onClick={() => setPendingPin(null)}
													style={{
														height: 26,
														padding: "0 10px",
														borderRadius: 6,
														border: "1px solid rgba(255,255,255,0.1)",
														background: "transparent",
														color: "#b4b4b4",
														fontSize: 11.5,
														cursor: "pointer",
													}}
												>
													Cancel
												</button>
												<button
													type="button"
													onClick={handleSaveAnnotationPin}
													style={{
														height: 26,
														padding: "0 10px",
														borderRadius: 6,
														border: "none",
														backgroundColor: "#0285ff",
														color: "#ffffff",
														fontSize: 11.5,
														fontWeight: 500,
														cursor: "pointer",
													}}
												>
													Pin Note
												</button>
											</div>
										</div>
									)}
								</div>
							)}
						</div>
					</div>
				)}

				{/* C. Document Page Editor Tab */}
				{activeTab?.kind === "page" && renderPageTab && renderPageTab(activeTab)}

				{/* D. Code Diff & Review Tab */}
				{activeTab?.kind === "changes" && renderChangesTab && renderChangesTab(activeTab)}

				{/* E. Integrated Terminal Tab */}
				{activeTab?.kind === "terminal" && renderTerminalTab && renderTerminalTab(activeTab)}

				{/* F. Subagents, Background Jobs & Memory Tab */}
				{activeTab?.kind === "subagents" && renderSubagentsTab && renderSubagentsTab(activeTab)}
			</div>
		</div>
	);
};

export default CenterStageBrowser;
