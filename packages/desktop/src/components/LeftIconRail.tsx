import React, { useEffect, useRef, useState } from "react";
import type { OmpAdvisorCard, OmpUsageSummary } from "../types";
import { IconUsers } from "../council/icons";
import { AlertCircle, AppsGrid, BookOpen, Clock, Compass, Home, MoonIcon, MoreDots, Sliders, SunIcon } from "./Icons";

export type RailNavTarget = "home" | "council" | "pages" | "automations" | "skills" | "more" | "apps";

export interface LeftIconRailProps {
	activeNav: RailNavTarget;
	onSelectNav: (nav: RailNavTarget) => void;
	onNewPage?: () => void;
	onOpenAutomations?: () => void;
	onOpenSkills?: () => void;
	onOpenMore?: (tab?: "subagents" | "jobs" | "memory" | "advisor") => void;
	onOpenApps?: () => void;
	onOpenSettings: () => void;
	theme: "dark" | "light";
	onToggleTheme: () => void;
	connected: boolean;
	acpPid?: number;
	usage?: OmpUsageSummary;
	advisorCards?: OmpAdvisorCard[];
	subagentsCount?: number;
	jobsCount?: number;
	/** OS login name detected by the Electron main process. */
	userName?: string;
	/** Hostname detected by the Electron main process. */
	hostName?: string;
}

export const LeftIconRail: React.FC<LeftIconRailProps> = ({
	activeNav,
	onSelectNav,
	onNewPage,
	onOpenAutomations,
	onOpenSkills,
	onOpenMore,
	onOpenApps,
	onOpenSettings,
	theme,
	onToggleTheme,
	connected,
	acpPid,
	usage,
	advisorCards = [],
	subagentsCount = 0,
	jobsCount = 0,
	userName = "",
	hostName = "",
}) => {
	const profileName = userName || "User";
	const profileInitials = profileName.slice(0, 2).toUpperCase();
	const [openPopover, setOpenPopover] = useState<"status" | "profile" | "more" | null>(null);
	const railRef = useRef<HTMLElement | null>(null);

	useEffect(() => {
		if (!openPopover) return;
		const onMouseDown = (e: MouseEvent) => {
			if (railRef.current && !railRef.current.contains(e.target as Node)) {
				setOpenPopover(null);
			}
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpenPopover(null);
		};
		window.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [openPopover]);

	const activeInspectorCount = subagentsCount + jobsCount;
	const contextPct =
		usage && usage.contextSize > 0 ? Math.min(100, Math.round((usage.contextUsed / usage.contextSize) * 100)) : 0;

	return (
		<aside className="codex-left-rail" ref={railRef} aria-label="Global navigation rail">
			<div className="codex-rail-cluster">
				{/* 1. Home (active rounded square pill when on workspace view) */}
				<button
					type="button"
					className={`codex-rail-btn ${activeNav === "home" ? "is-home-active" : ""}`}
					onClick={() => {
						setOpenPopover(null);
						onSelectNav("home");
					}}
					title="Home Workspace"
					aria-label="Home"
				>
					<Home size={20} />
				</button>

				{/* Council: persistent personas (chat, calls, studio) */}
				<button
					type="button"
					className={`codex-rail-btn ${activeNav === "council" ? "is-active" : ""}`}
					onClick={() => {
						setOpenPopover(null);
						onSelectNav("council");
					}}
					title="Совет / Council"
					aria-label="Council"
					data-testid="rail-council"
				>
					<IconUsers size={20} />
				</button>

				{/* 2. Pages (opens/creates New Page document in center stage) */}
				<button
					type="button"
					className={`codex-rail-btn ${activeNav === "pages" ? "is-active" : ""}`}
					onClick={() => {
						setOpenPopover(null);
						onSelectNav("pages");
						onNewPage?.();
					}}
					title="Pages & Canvas Documents"
					aria-label="Pages"
				>
					<BookOpen size={20} />
				</button>

				{/* 3. Clock (opens Automations & Persistent Agents view/modal) */}
				<button
					type="button"
					className={`codex-rail-btn ${activeNav === "automations" ? "is-active" : ""}`}
					onClick={() => {
						setOpenPopover(null);
						onSelectNav("automations");
						onOpenAutomations?.();
					}}
					title="Automations & Persistent Agents"
					aria-label="Automations"
				>
					<Clock size={20} />
				</button>

				{/* 4. Compass (opens Skills & Plugins Marketplace modal) */}
				<button
					type="button"
					className={`codex-rail-btn ${activeNav === "skills" ? "is-active" : ""}`}
					onClick={() => {
						setOpenPopover(null);
						onSelectNav("skills");
						onOpenSkills?.();
					}}
					title="Skills & Plugins Marketplace"
					aria-label="Skills and Plugins"
				>
					<Compass size={20} />
				</button>

				{/* 5. More (...) (Subagent DAG / Background Jobs / Mnemopi Memory / Advisor inspector) */}
				<button
					type="button"
					className={`codex-rail-btn ${activeNav === "more" || openPopover === "more" ? "is-active" : ""}`}
					onClick={() => {
						if (onOpenMore) {
							setOpenPopover(openPopover === "more" ? null : "more");
						} else {
							onSelectNav("more");
						}
					}}
					title="Subagent DAG, Background Jobs (/jobs), Mnemopi Memory & Advisor"
					aria-label="More Inspectors"
				>
					<MoreDots size={20} />
					{activeInspectorCount > 0 && <span className="codex-rail-badge">{activeInspectorCount}</span>}
				</button>

				{/* 6. Apps Grid (opens 17 Chrome Relay Profiles & MCP Connectors modal) */}
				<button
					type="button"
					className={`codex-rail-btn ${activeNav === "apps" ? "is-active" : ""}`}
					onClick={() => {
						setOpenPopover(null);
						onSelectNav("apps");
						onOpenApps?.();
					}}
					title="Chrome Relay Profiles (17) & MCP Connectors"
					aria-label="Apps and Relays"
				>
					<AppsGrid size={20} />
				</button>
			</div>

			{/* More Inspector Popover */}
			{openPopover === "more" && (
				<div className="codex-rail-popover" style={{ top: 170, bottom: "auto" }}>
					<div
						style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-tertiary)", padding: "4px 8px 6px" }}
					>
						OMP Runtime Inspectors
					</div>
					<button
						type="button"
						className="codex-dropdown-item"
						onClick={() => {
							setOpenPopover(null);
							onSelectNav("more");
							onOpenMore?.("subagents");
						}}
					>
						<span>Subagent DAG Tree</span>
						<span className="codex-dropdown-shortcut">{subagentsCount} active</span>
					</button>
					<button
						type="button"
						className="codex-dropdown-item"
						onClick={() => {
							setOpenPopover(null);
							onSelectNav("more");
							onOpenMore?.("jobs");
						}}
					>
						<span>Background Jobs (/jobs)</span>
						<span className="codex-dropdown-shortcut">{jobsCount} running</span>
					</button>
					<button
						type="button"
						className="codex-dropdown-item"
						onClick={() => {
							setOpenPopover(null);
							onSelectNav("more");
							onOpenMore?.("memory");
						}}
					>
						<span>Mnemopi &amp; Knowledge Vault</span>
						<span className="codex-dropdown-shortcut">kb</span>
					</button>
					<button
						type="button"
						className="codex-dropdown-item"
						onClick={() => {
							setOpenPopover(null);
							onSelectNav("more");
							onOpenMore?.("advisor");
						}}
					>
						<span>Watchdog &amp; Advisor</span>
						<span className="codex-dropdown-shortcut">{advisorCards.length}</span>
					</button>
				</div>
			)}

			<div className="codex-rail-cluster">
				{/* Bottom 1: Alert / Status icon (toggles ACP & quota/advisor status popover) */}
				<button
					type="button"
					className={`codex-rail-btn ${openPopover === "status" ? "is-active" : ""}`}
					onClick={() => setOpenPopover(openPopover === "status" ? null : "status")}
					title={connected ? `omp acp connected${acpPid ? ` (PID ${acpPid})` : ""}` : "omp acp status & quota"}
					aria-label="ACP and quota status"
				>
					<AlertCircle size={19} />
					{advisorCards.some(c => c.severity === "blocker" || c.severity === "concern") && (
						<span className="codex-rail-badge" style={{ background: "#f59e0b" }}>
							!
						</span>
					)}
				</button>

				{/* Bottom 2: User Avatar circle (OS user profile + quick theme switch + Settings Ctrl+,) */}
				<button
					type="button"
					className="codex-rail-avatar"
					onClick={() => setOpenPopover(openPopover === "profile" ? null : "profile")}
					title={`${profileName} — Profile & Settings (Ctrl+,)`}
					aria-label="User Profile"
				>
					<svg width="26" height="26" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
						<circle cx="14" cy="14" r="14" fill="#2d323b" />
						<circle cx="14" cy="10.5" r="4.5" fill="#d8dde6" />
						<path d="M5.5 24.5C7.1 19.8 10.2 17.5 14 17.5C17.8 17.5 20.9 19.8 22.5 24.5" fill="#9aa3b2" />
					</svg>
				</button>
			</div>

			{/* Status & Quota Popover */}
			{openPopover === "status" && (
				<div className="codex-rail-popover" style={{ bottom: 48 }}>
					<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
						<span style={{ fontWeight: 600, fontSize: 13 }}>ACP &amp; Runtime Status</span>
						<span
							style={{
								fontSize: 11,
								padding: "2px 8px",
								borderRadius: 9999,
								background: connected ? "rgba(16, 185, 129, 0.16)" : "rgba(239, 68, 68, 0.16)",
								color: connected ? "#34d399" : "#f87171",
							}}
						>
							{connected ? `Connected${acpPid ? ` · PID ${acpPid}` : ""}` : "Disconnected"}
						</span>
					</div>

					<div
						style={{
							fontSize: 12,
							color: "var(--color-text-secondary)",
							display: "flex",
							flexDirection: "column",
							gap: 6,
						}}
					>
						<div style={{ display: "flex", justifyContent: "space-between" }}>
							<span>Context Window</span>
							<span>
								{usage
									? `${Math.round(usage.contextUsed / 1000)}k / ${Math.round(usage.contextSize / 1000)}k (${contextPct}%)`
									: "0k / 1000k"}
							</span>
						</div>
						<div
							style={{
								height: 5,
								borderRadius: 9999,
								background: "rgba(255,255,255,0.08)",
								overflow: "hidden",
							}}
						>
							<div
								style={{
									width: `${contextPct}%`,
									height: "100%",
									background: contextPct > 85 ? "#f59e0b" : "#0285ff",
								}}
							/>
						</div>
						{usage && usage.costUsd > 0 && (
							<div style={{ display: "flex", justifyContent: "space-between" }}>
								<span>Session Cost</span>
								<span>${usage.costUsd.toFixed(4)}</span>
							</div>
						)}
					</div>

					{advisorCards.length > 0 && (
						<div style={{ marginTop: 10, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
							<div
								style={{ fontSize: 11, fontWeight: 600, color: "var(--color-text-tertiary)", marginBottom: 4 }}
							>
								Advisor Alerts ({advisorCards.length})
							</div>
							{advisorCards.slice(0, 3).map(card => (
								<div
									key={card.id}
									style={{ fontSize: 12, padding: "4px 0", color: "var(--color-text-default)" }}
								>
									<strong style={{ color: card.severity === "blocker" ? "#f87171" : "#f59e0b" }}>
										[{card.severity}]
									</strong>{" "}
									{card.title}
								</div>
							))}
						</div>
					)}
				</div>
			)}

			{/* User Avatar Popover */}
			{openPopover === "profile" && (
				<div className="codex-rail-popover" style={{ bottom: 10 }}>
					<div style={{ display: "flex", alignItems: "center", gap: 10, padding: "4px 6px 10px" }}>
						<div className="codex-rail-avatar" style={{ width: 34, height: 34 }}>
							{profileInitials}
						</div>
						<div style={{ minWidth: 0 }}>
							<div style={{ fontWeight: 600, fontSize: 13, color: "var(--color-text)" }}>{profileName}</div>
							<div style={{ fontSize: 11.5, color: "var(--color-text-tertiary)" }} className="truncate">
								{hostName ? `${hostName} · omp acp` : "omp acp"}
							</div>
						</div>
					</div>
					<div className="codex-dropdown-divider" />
					<button
						type="button"
						className="codex-dropdown-item"
						onClick={() => {
							onToggleTheme();
							setOpenPopover(null);
						}}
					>
						<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
							{theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
							<span>Appearance: {theme === "dark" ? "Dark" : "Light"}</span>
						</span>
						<span className="codex-dropdown-shortcut">Switch</span>
					</button>
					<button
						type="button"
						className="codex-dropdown-item"
						onClick={() => {
							setOpenPopover(null);
							onOpenSettings();
						}}
					>
						<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
							<Sliders size={15} />
							<span>Settings &amp; AGENTS.md</span>
						</span>
						<span className="codex-dropdown-shortcut">Ctrl+,</span>
					</button>
				</div>
			)}
		</aside>
	);
};

export default LeftIconRail;
