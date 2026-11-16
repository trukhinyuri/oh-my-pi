import React, { useEffect, useRef, useState } from "react";
import type { GuiEpistemicStatus, WorkspaceLayoutMode } from "../types";
import { ArrowLeft, ArrowRight, MenuSidebar, PanelRightIcon, WindowClose, WindowMax, WindowMin } from "./Icons";

export interface TitleBarProps {
	sidebarCollapsed: boolean;
	layoutMode: WorkspaceLayoutMode;
	canGoBack?: boolean;
	canGoForward?: boolean;
	onBack?: () => void;
	onForward?: () => void;
	onToggleSidebar: () => void;
	onNewChat: () => void;
	onNewPage: () => void;
	onNewBrowserTab: () => void;
	onOpenFolder: () => void;
	onToggleTerminal: () => void;
	onToggleChanges: () => void;
	onCycleLayout: () => void;
	onSetLayoutMode?: (mode: WorkspaceLayoutMode) => void;
	onOpenSettings: () => void;
	onOpenShortcuts?: () => void;
	onOpenSearch?: () => void;
	epistemicStatus?: GuiEpistemicStatus;
}

type MenuId = "file" | "edit" | "view" | "help" | null;

export const TitleBar: React.FC<TitleBarProps> = ({
	sidebarCollapsed,
	layoutMode,
	canGoBack = false,
	canGoForward = false,
	onBack,
	onForward,
	onToggleSidebar,
	onNewChat,
	onNewPage,
	onNewBrowserTab,
	onOpenFolder,
	onToggleTerminal,
	onToggleChanges,
	onCycleLayout,
	onSetLayoutMode,
	onOpenSettings,
	onOpenShortcuts,
	onOpenSearch,
	epistemicStatus,
}) => {
	const [openMenu, setOpenMenu] = useState<MenuId>(null);
	const menuBarRef = useRef<HTMLDivElement | null>(null);
	const [liveEpistemicStatus, setLiveEpistemicStatus] = useState<GuiEpistemicStatus | undefined>(epistemicStatus);

	useEffect(() => {
		if (epistemicStatus) {
			setLiveEpistemicStatus(epistemicStatus);
			return;
		}
		let cancelled = false;
		void window.ompDesktop
			?.acpExt<GuiEpistemicStatus>("_omp/epistemic/status", {})
			.then(status => {
				if (!cancelled && status && typeof status.zeroGenerationMandate === "boolean") {
					setLiveEpistemicStatus(status);
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [epistemicStatus]);

	useEffect(() => {
		if (!openMenu) return;
		const onMouseDown = (event: MouseEvent) => {
			if (menuBarRef.current && !menuBarRef.current.contains(event.target as Node)) {
				setOpenMenu(null);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setOpenMenu(null);
			}
		};
		window.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [openMenu]);

	const triggerWindowControl = (action: "minimize" | "maximize" | "close" | "toggleDevTools") => {
		void window.ompDesktop?.windowControl(action);
	};

	const runMenuAction = (fn?: () => void) => {
		setOpenMenu(null);
		fn?.();
	};

	return (
		<header className="codex-titlebar" role="banner">
			<div className="codex-titlebar-left">
				<button
					type="button"
					className="codex-titlebar-icon-btn"
					onClick={onBack}
					disabled={!canGoBack && !onBack}
					title="Navigate Back (Alt+Left)"
					aria-label="Back"
				>
					<ArrowLeft size={15} />
				</button>
				<button
					type="button"
					className="codex-titlebar-icon-btn"
					onClick={onForward}
					disabled={!canGoForward && !onForward}
					title="Navigate Forward (Alt+Right)"
					aria-label="Forward"
				>
					<ArrowRight size={15} />
				</button>
				<button
					type="button"
					className={`codex-titlebar-icon-btn ${!sidebarCollapsed ? "is-active" : ""}`}
					onClick={onToggleSidebar}
					title="Toggle Sidebar (Ctrl+B)"
					aria-label="Toggle Sidebar"
				>
					<MenuSidebar size={16} />
				</button>

				<nav className="codex-menubar" ref={menuBarRef} aria-label="Application menu">
					{/* FILE MENU */}
					<div className="codex-menubar-item">
						<button
							type="button"
							className={`codex-menubar-trigger ${openMenu === "file" ? "is-open" : ""}`}
							onClick={() => setOpenMenu(openMenu === "file" ? null : "file")}
							onMouseEnter={() => openMenu && setOpenMenu("file")}
						>
							File
						</button>
						{openMenu === "file" && (
							<div className="codex-dropdown-menu" role="menu">
								<button type="button" className="codex-dropdown-item" onClick={() => runMenuAction(onNewChat)}>
									<span>New Chat</span>
									<span className="codex-dropdown-shortcut">Ctrl+N</span>
								</button>
								<button type="button" className="codex-dropdown-item" onClick={() => runMenuAction(onNewPage)}>
									<span>New Page</span>
									<span className="codex-dropdown-shortcut">Ctrl+Shift+N</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onNewBrowserTab)}
								>
									<span>New Browser Tab</span>
									<span className="codex-dropdown-shortcut">Ctrl+T</span>
								</button>
								<div className="codex-dropdown-divider" />
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onOpenFolder)}
								>
									<span>Open Folder…</span>
									<span className="codex-dropdown-shortcut">Ctrl+O</span>
								</button>
								<div className="codex-dropdown-divider" />
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onOpenSettings)}
								>
									<span>Settings</span>
									<span className="codex-dropdown-shortcut">Ctrl+,</span>
								</button>
								<div className="codex-dropdown-divider" />
								<button
									type="button"
									className="codex-dropdown-item is-danger"
									onClick={() => {
										setOpenMenu(null);
										triggerWindowControl("close");
									}}
								>
									<span>Quit</span>
									<span className="codex-dropdown-shortcut">Ctrl+Q</span>
								</button>
							</div>
						)}
					</div>

					{/* EDIT MENU */}
					<div className="codex-menubar-item">
						<button
							type="button"
							className={`codex-menubar-trigger ${openMenu === "edit" ? "is-open" : ""}`}
							onClick={() => setOpenMenu(openMenu === "edit" ? null : "edit")}
							onMouseEnter={() => openMenu && setOpenMenu("edit")}
						>
							Edit
						</button>
						{openMenu === "edit" && (
							<div className="codex-dropdown-menu" role="menu">
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setOpenMenu(null);
										document.execCommand("undo");
									}}
								>
									<span>Undo</span>
									<span className="codex-dropdown-shortcut">Ctrl+Z</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setOpenMenu(null);
										document.execCommand("redo");
									}}
								>
									<span>Redo</span>
									<span className="codex-dropdown-shortcut">Ctrl+Shift+Z</span>
								</button>
								<div className="codex-dropdown-divider" />
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setOpenMenu(null);
										document.execCommand("cut");
									}}
								>
									<span>Cut</span>
									<span className="codex-dropdown-shortcut">Ctrl+X</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setOpenMenu(null);
										document.execCommand("copy");
									}}
								>
									<span>Copy</span>
									<span className="codex-dropdown-shortcut">Ctrl+C</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setOpenMenu(null);
										document.execCommand("paste");
									}}
								>
									<span>Paste</span>
									<span className="codex-dropdown-shortcut">Ctrl+V</span>
								</button>
								<div className="codex-dropdown-divider" />
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onOpenSearch)}
								>
									<span>Spotlight Search…</span>
									<span className="codex-dropdown-shortcut">Ctrl+K</span>
								</button>
							</div>
						)}
					</div>

					{/* VIEW MENU */}
					<div className="codex-menubar-item">
						<button
							type="button"
							className={`codex-menubar-trigger ${openMenu === "view" ? "is-open" : ""}`}
							onClick={() => setOpenMenu(openMenu === "view" ? null : "view")}
							onMouseEnter={() => openMenu && setOpenMenu("view")}
						>
							View
						</button>
						{openMenu === "view" && (
							<div className="codex-dropdown-menu" role="menu">
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onToggleSidebar)}
								>
									<span>Toggle Sidebar</span>
									<span className="codex-dropdown-shortcut">Ctrl+B</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onToggleTerminal)}
								>
									<span>Toggle Terminal</span>
									<span className="codex-dropdown-shortcut">Ctrl+`</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onToggleChanges)}
								>
									<span>Toggle Changes</span>
									<span className="codex-dropdown-shortcut">Ctrl+Shift+C</span>
								</button>
								<div className="codex-dropdown-divider" />
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onCycleLayout)}
								>
									<span>Cycle Layout ({layoutMode})</span>
									<span className="codex-dropdown-shortcut">Ctrl+\</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(() => onSetLayoutMode?.("split"))}
								>
									<span>Split Stage &amp; Chat</span>
									<span className="codex-dropdown-shortcut">Ctrl+Shift+D</span>
								</button>
								<div className="codex-dropdown-divider" />
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setOpenMenu(null);
										triggerWindowControl("toggleDevTools");
									}}
								>
									<span>Toggle Developer Tools</span>
									<span className="codex-dropdown-shortcut">Ctrl+Shift+I</span>
								</button>
							</div>
						)}
					</div>

					{/* HELP MENU */}
					<div className="codex-menubar-item">
						<button
							type="button"
							className={`codex-menubar-trigger ${openMenu === "help" ? "is-open" : ""}`}
							onClick={() => setOpenMenu(openMenu === "help" ? null : "help")}
							onMouseEnter={() => openMenu && setOpenMenu("help")}
						>
							Help
						</button>
						{openMenu === "help" && (
							<div className="codex-dropdown-menu" role="menu">
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onOpenShortcuts ?? onOpenSettings)}
								>
									<span>Keyboard Shortcuts</span>
									<span className="codex-dropdown-shortcut">Ctrl+/</span>
								</button>
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => runMenuAction(onOpenSettings)}
								>
									<span>ACP &amp; Agent Settings</span>
									<span className="codex-dropdown-shortcut">Ctrl+,</span>
								</button>
							</div>
						)}
					</div>
				</nav>
			</div>

			<div className="codex-titlebar-drag" onDoubleClick={() => triggerWindowControl("maximize")} />

			<div className="codex-titlebar-right">
				<span
					className="codex-titlebar-epistemic-badge"
					title={`Proof-Carrying Epistemic Kernel & Scalable RSI (Zero-Generation Math/Z3/SymPy)${liveEpistemicStatus?.hpcAccelerator ? ` · ${liveEpistemicStatus.hpcAccelerator}` : ""}`}
					data-epistemic-entries={liveEpistemicStatus?.archiveEntries ?? 0}
					data-epistemic-pareto={liveEpistemicStatus?.paretoCount ?? 0}
					style={{
						background: "#1c1c1c",
						color: "#b9b9b9",
						border: "1px solid rgba(255, 255, 255, 0.08)",
						borderRadius: "6px",
						padding: "2px 8px",
						fontSize: "11px",
						fontWeight: 500,
						marginRight: "4px",
						userSelect: "none",
						whiteSpace: "nowrap",
					}}
				>
					PCEK · RSI
				</span>
				{onSetLayoutMode && (
					<button
						type="button"
						className="codex-titlebar-icon-btn"
						onClick={onCycleLayout}
						title={`Layout: ${layoutMode} (Click to cycle Split / Full Stage / Full Chat)`}
						aria-label="Cycle Layout"
					>
						<PanelRightIcon size={15} />
					</button>
				)}
				<button
					type="button"
					className="codex-window-control-btn"
					onClick={() => triggerWindowControl("minimize")}
					title="Minimize"
					aria-label="Minimize window"
				>
					<WindowMin size={12} />
				</button>
				<button
					type="button"
					className="codex-window-control-btn"
					onClick={() => triggerWindowControl("maximize")}
					title="Maximize"
					aria-label="Maximize window"
				>
					<WindowMax size={12} />
				</button>
				<button
					type="button"
					className="codex-window-control-btn is-close"
					onClick={() => triggerWindowControl("close")}
					title="Close"
					aria-label="Close window"
				>
					<WindowClose size={12} />
				</button>
			</div>
		</header>
	);
};

export default TitleBar;
