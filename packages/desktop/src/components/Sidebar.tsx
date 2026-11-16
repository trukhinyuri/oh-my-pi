import React, { useEffect, useRef, useState } from "react";
import type { OmpProjectFolder, OmpSessionInfo } from "../types";
import {
	Bell,
	Check,
	ChevronDown,
	ComposeEdit,
	Folder,
	FolderOpen,
	ForkIcon,
	MoreDots,
	PinIcon,
	Plus,
	Search,
	Trash,
} from "./Icons";

export interface SidebarProps {
	collapsed: boolean;
	width: number;
	onResize?: (width: number) => void;
	brandTitle?: "OMP" | "OMP Studio" | "Frontier" | string;
	onChangeBrandTitle?: (brand: "OMP" | "OMP Studio" | "Frontier") => void;
	activeCwd: string;
	activeSessionId: string;
	projects: OmpProjectFolder[];
	recentSessions: OmpSessionInfo[];
	pinnedSessionIds: string[];
	advisorCount?: number;
	onSelectSession: (sessionId: string, cwd: string) => void;
	onCreateSession: (cwd?: string, projectId?: string) => void;
	onAddProjectFolder?: () => void;
	onToggleFolder?: (folderId: string) => void;
	onRenameSession: (sessionId: string, title: string) => void;
	onPinSession: (sessionId: string, pinned: boolean) => void;
	onForkSession: (sessionId: string, cwd: string) => void;
	onDeleteSession: (sessionId: string) => void;
	onOpenSearch: () => void;
	onOpenNotifications?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
	collapsed,
	width,
	onResize,
	brandTitle: controlledBrand,
	onChangeBrandTitle,
	activeCwd,
	activeSessionId,
	projects,
	recentSessions,
	pinnedSessionIds,
	advisorCount = 0,
	onSelectSession,
	onCreateSession,
	onAddProjectFolder,
	onToggleFolder,
	onRenameSession,
	onPinSession,
	onForkSession,
	onDeleteSession,
	onOpenSearch,
	onOpenNotifications,
}) => {
	const [localBrand, setLocalBrand] = useState<"OMP" | "OMP Studio" | "Frontier">("OMP");
	const brand: "OMP" | "OMP Studio" | "Frontier" =
		controlledBrand === "OMP" || controlledBrand === "OMP Studio" || controlledBrand === "Frontier"
			? controlledBrand
			: localBrand;
	const [brandMenuOpen, setBrandMenuOpen] = useState(false);
	const [collapsedFolderMap, setCollapsedFolderMap] = useState<Record<string, boolean>>({});
	const [openContextMenuId, setOpenContextMenuId] = useState<string | null>(null);
	const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [isResizing, setIsResizing] = useState(false);

	const sidebarRef = useRef<HTMLElement | null>(null);

	useEffect(() => {
		if (!brandMenuOpen && !openContextMenuId) return;
		const onMouseDown = (event: MouseEvent) => {
			if (sidebarRef.current && !sidebarRef.current.contains(event.target as Node)) {
				setBrandMenuOpen(false);
				setOpenContextMenuId(null);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setBrandMenuOpen(false);
				setOpenContextMenuId(null);
				setRenamingSessionId(null);
			}
		};
		window.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [brandMenuOpen, openContextMenuId]);

	const handleStartResize = (e: React.MouseEvent) => {
		if (!onResize) return;
		e.preventDefault();
		setIsResizing(true);
		const startX = e.clientX;
		const startWidth = width;

		const onMouseMove = (moveEvent: MouseEvent) => {
			const nextWidth = Math.max(240, Math.min(520, startWidth + (moveEvent.clientX - startX)));
			onResize(nextWidth);
		};

		const onMouseUp = () => {
			setIsResizing(false);
			window.removeEventListener("mousemove", onMouseMove);
			window.removeEventListener("mouseup", onMouseUp);
		};

		window.addEventListener("mousemove", onMouseMove);
		window.addEventListener("mouseup", onMouseUp);
	};

	if (collapsed) {
		return null;
	}

	const isFolderCollapsed = (folder: OmpProjectFolder): boolean => {
		if (folder.id in collapsedFolderMap) {
			return Boolean(collapsedFolderMap[folder.id]);
		}
		return Boolean(folder.collapsed);
	};

	const toggleFolder = (folder: OmpProjectFolder) => {
		const nextCollapsed = !isFolderCollapsed(folder);
		setCollapsedFolderMap(prev => ({ ...prev, [folder.id]: nextCollapsed }));
		onToggleFolder?.(folder.id);
	};

	const pinnedSet = new Set(pinnedSessionIds);
	const pinnedSessions = recentSessions.filter(s => pinnedSet.has(s.sessionId) || s.pinned);

	const startRename = (sessionId: string, currentTitle: string) => {
		setOpenContextMenuId(null);
		setRenamingSessionId(sessionId);
		setRenameDraft(currentTitle);
	};

	const commitRename = (sessionId: string) => {
		const trimmed = renameDraft.trim();
		if (trimmed) {
			onRenameSession(sessionId, trimmed);
		}
		setRenamingSessionId(null);
	};

	const renderSessionContextMenu = (
		menuKey: string,
		sessionId: string,
		title: string,
		cwd: string,
		isPinned: boolean,
	) => {
		if (openContextMenuId !== menuKey) return null;
		return (
			<div
				className="codex-dropdown-menu"
				style={{ right: 0, left: "auto", top: "calc(100% + 2px)", minWidth: 175 }}
				onClick={e => e.stopPropagation()}
			>
				<button type="button" className="codex-dropdown-item" onClick={() => startRename(sessionId, title)}>
					<span>Rename</span>
				</button>
				<button
					type="button"
					className="codex-dropdown-item"
					onClick={() => {
						setOpenContextMenuId(null);
						onPinSession(sessionId, !isPinned);
					}}
				>
					<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
						<PinIcon size={14} />
						<span>{isPinned ? "Unpin thread" : "Pin thread"}</span>
					</span>
				</button>
				<button
					type="button"
					className="codex-dropdown-item"
					onClick={() => {
						setOpenContextMenuId(null);
						onForkSession(sessionId, cwd);
					}}
				>
					<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
						<ForkIcon size={14} />
						<span>Fork session</span>
					</span>
				</button>
				<div className="codex-dropdown-divider" />
				<button
					type="button"
					className="codex-dropdown-item is-danger"
					onClick={() => {
						setOpenContextMenuId(null);
						onDeleteSession(sessionId);
					}}
				>
					<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
						<Trash size={14} />
						<span>Delete</span>
					</span>
				</button>
			</div>
		);
	};

	return (
		<aside
			className="codex-sidebar"
			ref={sidebarRef}
			style={{ width: `${Math.max(240, Math.min(520, width || 310))}px` }}
			aria-label="Projects and sessions sidebar"
		>
			{/* Header (40-44px): OMP brand dropdown, Notification Bell, Search icon */}
			<div className="codex-sidebar-header">
				<div style={{ position: "relative" }}>
					<button
						type="button"
						className="codex-sidebar-brand-btn"
						onClick={() => setBrandMenuOpen(!brandMenuOpen)}
						title="Switch Workspace Branding & Root"
					>
						<span>{brand}</span>
						<ChevronDown size={14} style={{ color: "var(--color-text-tertiary)" }} />
					</button>

					{brandMenuOpen && (
						<div className="codex-dropdown-menu" style={{ top: "calc(100% + 4px)", left: 0, minWidth: 230 }}>
							{(["OMP", "OMP Studio", "Frontier"] as const).map(option => (
								<button
									key={option}
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setLocalBrand(option);
										onChangeBrandTitle?.(option);
										setBrandMenuOpen(false);
									}}
								>
									<span>{option} Desktop</span>
									{brand === option && <Check size={14} />}
								</button>
							))}
							<div className="codex-dropdown-divider" />
							<div
								style={{ padding: "4px 10px", fontSize: 11, color: "var(--color-text-tertiary)" }}
								className="truncate"
							>
								Root: {activeCwd}
							</div>
							{onAddProjectFolder && (
								<button
									type="button"
									className="codex-dropdown-item"
									onClick={() => {
										setBrandMenuOpen(false);
										onAddProjectFolder();
									}}
								>
									<span>Open / Add Project Folder…</span>
								</button>
							)}
						</div>
					)}
				</div>

				<div className="codex-sidebar-header-actions">
					<button
						type="button"
						className="codex-sidebar-icon-btn"
						onClick={onOpenNotifications}
						title="Notifications & Advisor Alerts"
						aria-label="Notifications"
					>
						<Bell size={17} />
						{advisorCount > 0 && (
							<span
								style={{
									position: "absolute",
									top: 5,
									right: 5,
									width: 6,
									height: 6,
									borderRadius: 9999,
									background: "#0285ff",
								}}
							/>
						)}
					</button>
					<button
						type="button"
						className="codex-sidebar-icon-btn"
						onClick={onOpenSearch}
						title="Spotlight Search (Ctrl+K)"
						aria-label="Search chats"
					>
						<Search size={17} />
					</button>
				</div>
			</div>

			{/* Scrollable Folders, Pinned & Recents */}
			<div className="codex-sidebar-scroll" onClick={() => setOpenContextMenuId(null)}>
				{/* New chat row with compose icon */}
				<div
					className="codex-sidebar-row"
					role="button"
					tabIndex={0}
					onClick={() => onCreateSession(activeCwd)}
					onKeyDown={e => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							onCreateSession(activeCwd);
						}
					}}
				>
					<span className="codex-sidebar-row-icon">
						<ComposeEdit size={16} />
					</span>
					<span className="codex-sidebar-row-label" style={{ color: "var(--color-text-default)" }}>
						New chat
					</span>
				</div>

				{/* Project Folders List */}
				{projects.map(folder => {
					const folderCollapsed = isFolderCollapsed(folder);
					const folderRoot = folder.rootPaths[0] || activeCwd;

					return (
						<div key={folder.id} style={{ display: "flex", flexDirection: "column" }}>
							<div className="codex-sidebar-row" onClick={() => toggleFolder(folder)} title={folderRoot}>
								<span className="codex-sidebar-row-icon">
									{folderCollapsed ? <Folder size={17} /> : <FolderOpen size={17} />}
								</span>
								<span className="codex-sidebar-row-label" style={{ color: "var(--color-text-default)" }}>
									{folder.name}
									{folder.badge ? ` ${folder.badge}` : ""}
								</span>

								<div className="codex-sidebar-row-actions" onClick={e => e.stopPropagation()}>
									<button
										type="button"
										className="codex-sidebar-icon-btn"
										style={{ width: 22, height: 22 }}
										title={`New chat in ${folder.name}`}
										onClick={() => onCreateSession(folderRoot, folder.id)}
									>
										<Plus size={14} />
									</button>
								</div>
							</div>

							{!folderCollapsed && (
								<div>
									{folder.threads.length === 0 ? (
										<div className="codex-sidebar-empty-folder">No chats</div>
									) : (
										folder.threads.map(thread => {
											const isActive = thread.sessionId === activeSessionId;
											const isPinned = pinnedSet.has(thread.sessionId);
											const menuKey = `folder-${folder.id}-${thread.sessionId}`;
											const showBlueDot = Boolean(thread.unread) || thread.status === "running";

											return (
												<div
													key={thread.sessionId}
													className={`codex-sidebar-thread-row ${isActive ? "is-active" : ""}`}
													onClick={() => onSelectSession(thread.sessionId, thread.cwd || folderRoot)}
												>
													{renamingSessionId === thread.sessionId ? (
														<input
															type="text"
															value={renameDraft}
															autoFocus
															onChange={e => setRenameDraft(e.target.value)}
															onBlur={() => commitRename(thread.sessionId)}
															onKeyDown={e => {
																if (e.key === "Enter") commitRename(thread.sessionId);
																if (e.key === "Escape") setRenamingSessionId(null);
															}}
															onClick={e => e.stopPropagation()}
															style={{
																width: "100%",
																background: "rgba(0,0,0,0.35)",
																border: "1px solid var(--blue-400)",
																borderRadius: 5,
																padding: "1px 6px",
																color: "var(--color-text)",
																fontSize: 12.5,
															}}
														/>
													) : (
														<span className="codex-sidebar-row-label">{thread.title}</span>
													)}

													{showBlueDot && (
														<span
															className={`${
																thread.status === "running"
																	? "codex-status-dot-running"
																	: "codex-unread-dot"
															} codex-unread-dot-hide-on-hover`}
														/>
													)}

													<div
														className={`codex-sidebar-row-actions ${
															openContextMenuId === menuKey ? "is-open" : ""
														}`}
														onClick={e => e.stopPropagation()}
													>
														<button
															type="button"
															className="codex-sidebar-icon-btn"
															style={{ width: 22, height: 22 }}
															onClick={() =>
																setOpenContextMenuId(openContextMenuId === menuKey ? null : menuKey)
															}
															aria-label="Thread actions"
														>
															<MoreDots size={14} />
														</button>
													</div>

													{renderSessionContextMenu(
														menuKey,
														thread.sessionId,
														thread.title,
														thread.cwd || folderRoot,
														isPinned,
													)}
												</div>
											);
										})
									)}
								</div>
							)}
						</div>
					);
				})}

				{/* Pinned Section (if any pinned threads) */}
				{pinnedSessions.length > 0 && (
					<>
						<div className="codex-sidebar-section-header">
							<span>Pinned</span>
						</div>
						{pinnedSessions.map(session => {
							const isActive = session.sessionId === activeSessionId;
							const menuKey = `pinned-${session.sessionId}`;
							const showBlueDot = Boolean(session.unread) || session.status === "running";

							return (
								<div
									key={`pin-${session.sessionId}`}
									className={`codex-sidebar-row ${isActive ? "is-active" : ""}`}
									onClick={() => onSelectSession(session.sessionId, session.cwd)}
								>
									<span className="codex-sidebar-row-label">{session.title}</span>
									{showBlueDot && (
										<span
											className={`${
												session.status === "running" ? "codex-status-dot-running" : "codex-unread-dot"
											} codex-unread-dot-hide-on-hover`}
										/>
									)}
									<div
										className={`codex-sidebar-row-actions ${openContextMenuId === menuKey ? "is-open" : ""}`}
										onClick={e => e.stopPropagation()}
									>
										<button
											type="button"
											className="codex-sidebar-icon-btn"
											style={{ width: 22, height: 22 }}
											onClick={() => setOpenContextMenuId(openContextMenuId === menuKey ? null : menuKey)}
											aria-label="Session actions"
										>
											<MoreDots size={14} />
										</button>
									</div>
									{renderSessionContextMenu(menuKey, session.sessionId, session.title, session.cwd, true)}
								</div>
							);
						})}
					</>
				)}

				{/* Recents Section */}
				<div className="codex-sidebar-section-header">
					<span>Recents</span>
					{onAddProjectFolder && (
						<button
							type="button"
							className="codex-sidebar-icon-btn"
							style={{ width: 20, height: 20 }}
							onClick={onAddProjectFolder}
							title="Add Project Folder"
						>
							<Plus size={13} />
						</button>
					)}
				</div>

				{recentSessions.map(session => {
					const isActive = session.sessionId === activeSessionId;
					const isPinned = pinnedSet.has(session.sessionId) || Boolean(session.pinned);
					const menuKey = `recent-${session.sessionId}`;
					const showBlueDot = Boolean(session.unread) || session.status === "running";

					return (
						<div
							key={session.sessionId}
							className={`codex-sidebar-row ${isActive ? "is-active" : ""}`}
							onClick={() => onSelectSession(session.sessionId, session.cwd)}
							title={session.cwd}
						>
							{renamingSessionId === session.sessionId ? (
								<input
									type="text"
									value={renameDraft}
									autoFocus
									onChange={e => setRenameDraft(e.target.value)}
									onBlur={() => commitRename(session.sessionId)}
									onKeyDown={e => {
										if (e.key === "Enter") commitRename(session.sessionId);
										if (e.key === "Escape") setRenamingSessionId(null);
									}}
									onClick={e => e.stopPropagation()}
									style={{
										width: "100%",
										background: "rgba(0,0,0,0.35)",
										border: "1px solid var(--blue-400)",
										borderRadius: 5,
										padding: "1px 6px",
										color: "var(--color-text)",
										fontSize: 12.5,
									}}
								/>
							) : (
								<span className="codex-sidebar-row-label">{session.title}</span>
							)}

							{showBlueDot && (
								<span
									className={`${
										session.status === "running" ? "codex-status-dot-running" : "codex-unread-dot"
									} codex-unread-dot-hide-on-hover`}
								/>
							)}
							{session.status === "approval" && (
								<span className="codex-status-dot-approval codex-unread-dot-hide-on-hover" />
							)}

							<div
								className={`codex-sidebar-row-actions ${openContextMenuId === menuKey ? "is-open" : ""}`}
								onClick={e => e.stopPropagation()}
							>
								<button
									type="button"
									className="codex-sidebar-icon-btn"
									style={{ width: 22, height: 22 }}
									onClick={() => setOpenContextMenuId(openContextMenuId === menuKey ? null : menuKey)}
									aria-label="Session options"
								>
									<MoreDots size={14} />
								</button>
							</div>

							{renderSessionContextMenu(menuKey, session.sessionId, session.title, session.cwd, isPinned)}
						</div>
					);
				})}
			</div>

			{/* Right-edge Resize Handle (240px–520px) */}
			<div
				className={`codex-sidebar-resizer ${isResizing ? "is-dragging" : ""}`}
				onMouseDown={handleStartResize}
				title="Drag to resize sidebar (240px–520px)"
			/>
		</aside>
	);
};

export default Sidebar;
