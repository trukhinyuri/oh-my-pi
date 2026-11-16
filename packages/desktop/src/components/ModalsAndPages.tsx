import React, { useEffect, useMemo, useState } from "react";
import type {
	GuiEpistemicStatus,
	OmpAdvisorCard,
	OmpApprovalMode,
	OmpAutomationInfo,
	OmpBootstrapState,
	OmpChromeRelayProfile,
	OmpJobInfo,
	OmpMemoryItem,
	OmpModelOption,
	OmpPluginInfo,
	OmpSessionInfo,
	OmpServiceTier,
	OmpSkillInfo,
	OmpSubagentInfo,
	OmpThinkingLevel,
} from "../types";
import { AnsiBlock } from "./AnsiBlock";
import {
	AlertCircle,
	AppsGrid,
	Check,
	Clock,
	CloseX,
	Compass,
	Copy,
	Folder,
	GitBranch,
	Globe,
	Pages,
	Play,
	Plus,
	Reload,
	Search,
	ShieldCode,
	ShieldWarning,
	Sliders,
	Sparkles,
	SquareStop,
	TerminalIcon,
	Trash,
} from "./Icons";
import {
	addMarketplaceWithRollback,
	toggleAutomationWithRollback,
	togglePluginWithRollback,
	toggleSkillWithRollback,
} from "../lib/timeline-modals-logic";

// ============================================================================
// 1. Skills & Plugins Marketplace Modal
// ============================================================================

export interface SkillsMarketplaceModalProps {
	isOpen: boolean;
	activeCwd: string;
	initialSkills?: OmpSkillInfo[];
	onClose: () => void;
	onInsertSkill: (skillName: string) => void;
}

export const SkillsMarketplaceModal: React.FC<SkillsMarketplaceModalProps> = ({
	isOpen,
	activeCwd,
	initialSkills = [],
	onClose,
	onInsertSkill,
}) => {
	const [activeTab, setActiveTab] = useState<"installed" | "recommended" | "workspaces" | "marketplaces">("installed");
	const [searchQuery, setSearchQuery] = useState<string>("");
	const [skills, setSkills] = useState<OmpSkillInfo[]>(initialSkills);
	const [plugins, setPlugins] = useState<OmpPluginInfo[]>([]);
	const [loading, setLoading] = useState<boolean>(false);

	const [catalogError, setCatalogError] = useState<string | null>(null);
	// Selected skill for in-app SKILL.md editor
	const [selectedSkill, setSelectedSkill] = useState<OmpSkillInfo | null>(null);
	const [skillMarkdown, setSkillMarkdown] = useState<string>("");
	const [skillSaving, setSkillSaving] = useState<boolean>(false);
	const [skillSavedNotice, setSkillSavedNotice] = useState<string | null>(null);

	// Add Marketplace Dialog state
	const [showAddMarketplace, setShowAddMarketplace] = useState<boolean>(false);
	const [marketplaceSource, setMarketplaceSource] = useState<string>("");
	const [marketplaceRef, setMarketplaceRef] = useState<string>("main");
	const [marketplaceSparsePath, setMarketplaceSparsePath] = useState<string>("skills/");
	const [marketplacesList, setMarketplacesList] = useState<
		Array<{ source: string; ref: string; sparsePath: string; status: string }>
	>([
		{
			source: "~/.omp/agent/skills (Local Canonical Skills)",
			ref: "local",
			sparsePath: "*",
			status: "Active",
		},
		{
			source: "~/.omp/agent/managed-skills (Managed Skills)",
			ref: "local",
			sparsePath: "*",
			status: "Active",
		},
	]);

	const loadCatalog = async () => {
		setLoading(true);
		try {
			const skillsRes = await window.ompDesktop?.acpExt<{ skills?: OmpSkillInfo[] }>("_omp/skills/list", {
				cwd: activeCwd,
			});
			if (skillsRes?.skills && Array.isArray(skillsRes.skills)) {
				setSkills(skillsRes.skills);
			}
			const pluginsRes = await window.ompDesktop?.acpExt<{ plugins?: OmpPluginInfo[] }>("_omp/plugins/list", {
				cwd: activeCwd,
			});
			if (pluginsRes?.plugins && Array.isArray(pluginsRes.plugins)) {
				setPlugins(pluginsRes.plugins);
			}
		} catch {
			// Retain existing list
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		if (isOpen) {
			void loadCatalog();
		}
	}, [isOpen, activeCwd]);

	const handleOpenSkillEditor = async (skill: OmpSkillInfo) => {
		setSelectedSkill(skill);
		setSkillSavedNotice(null);
		try {
			const res = await window.ompDesktop?.acpExt<{ content?: string }>("_omp/skills/get", {
				name: skill.name,
				filePath: skill.filePath,
			});
			if (typeof res?.content === "string") {
				setSkillMarkdown(res.content);
			} else {
				setSkillMarkdown(
					`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n# ${skill.name}\n\n${skill.description}\n`,
				);
			}
		} catch {
			setSkillMarkdown(
				`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n# ${skill.name}\n\n${skill.description}\n`,
			);
		}
	};

	const handleSaveSkillMarkdown = async () => {
		if (!selectedSkill) return;
		setSkillSaving(true);
		try {
			await window.ompDesktop?.acpExt("_omp/skills/save", {
				name: selectedSkill.name,
				filePath: selectedSkill.filePath,
				content: skillMarkdown,
			});
			setSkillSavedNotice(`Saved ${selectedSkill.filePath}`);
			setTimeout(() => setSkillSavedNotice(null), 3000);
		} finally {
			setSkillSaving(false);
		}
	};

	const handleToggleSkillEnabled = async (skill: OmpSkillInfo) => {
		setCatalogError(null);
		const outcome = await toggleSkillWithRollback(
			skills,
			skill.name,
			typeof window !== "undefined" ? window.ompDesktop?.acpExt : undefined,
			optimistic => setSkills(optimistic),
		);
		setSkills(outcome.final);
		if (!outcome.ok && outcome.errorMessage) {
			setCatalogError(outcome.errorMessage);
		}
	};

	const handleTogglePluginEnabled = async (plugin: OmpPluginInfo) => {
		setCatalogError(null);
		const outcome = await togglePluginWithRollback(
			plugins,
			plugin.id,
			typeof window !== "undefined" ? window.ompDesktop?.acpExt : undefined,
			optimistic => setPlugins(optimistic),
		);
		setPlugins(outcome.final);
		if (!outcome.ok && outcome.errorMessage) {
			setCatalogError(outcome.errorMessage);
		}
	};

	const handleAddMarketplaceSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!marketplaceSource.trim()) return;
		setCatalogError(null);
		const entry = {
			source: marketplaceSource.trim(),
			ref: marketplaceRef.trim() || "main",
			sparsePath: marketplaceSparsePath.trim() || "*",
			status: "Synced",
		};
		const outcome = await addMarketplaceWithRollback(
			marketplacesList,
			entry,
			typeof window !== "undefined" ? window.ompDesktop?.acpExt : undefined,
			optimistic => setMarketplacesList(optimistic),
		);
		setMarketplacesList(outcome.final);
		if (!outcome.ok && outcome.errorMessage) {
			setCatalogError(outcome.errorMessage);
		} else {
			setMarketplaceSource("");
		}
		setShowAddMarketplace(false);
	};

	const filteredSkills = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		return skills.filter(s => {
			if (activeTab === "workspaces" && s.source !== "project" && s.source !== "workspace") {
				return false;
			}
			if (!q) return true;
			return (
				s.name.toLowerCase().includes(q) ||
				s.description.toLowerCase().includes(q) ||
				s.source.toLowerCase().includes(q)
			);
		});
	}, [skills, searchQuery, activeTab]);

	if (!isOpen) return null;

	return (
		<div
			onClick={onClose}
			style={{
				position: "fixed",
				inset: 0,
				backgroundColor: "rgba(0, 0, 0, 0.65)",
				backdropFilter: "blur(4px)",
				zIndex: 200,
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				padding: 24,
			}}
		>
			<div
				onClick={e => e.stopPropagation()}
				style={{
					width: "min(1080px, 95vw)",
					height: "min(760px, 90vh)",
					backgroundColor: "#1c1c1c",
					border: "1px solid rgba(255,255,255,0.12)",
					borderRadius: 16,
					boxShadow: "0 24px 64px rgba(0,0,0,0.65)",
					display: "flex",
					flexDirection: "column",
					overflow: "hidden",
					color: "#ededed",
				}}
			>
				{/* Header */}
				<div
					style={{
						padding: "16px 20px",
						borderBottom: "1px solid rgba(255,255,255,0.08)",
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
					}}
				>
					<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
						<Compass size={20} className="text-[#339cff]" />
						<div>
							<div style={{ fontSize: 16, fontWeight: 600 }}>Skills & Plugins Marketplace</div>
							<div style={{ fontSize: 12, color: "#8f8f8f" }}>
								{skills.length} omp skills loaded · Click any skill to inspect or edit SKILL.md, or insert
								$skill into chat
							</div>
						</div>
					</div>
					<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
						<button
							type="button"
							onClick={() => setShowAddMarketplace(true)}
							style={{
								height: 30,
								padding: "0 12px",
								borderRadius: 8,
								border: "1px solid rgba(255,255,255,0.12)",
								backgroundColor: "#282828",
								color: "#f3f3f3",
								fontSize: 12,
								fontWeight: 500,
								display: "flex",
								alignItems: "center",
								gap: 6,
								cursor: "pointer",
							}}
						>
							<Plus size={14} />
							<span>Add Marketplace</span>
						</button>
						<button
							type="button"
							onClick={() => void loadCatalog()}
							title="Refresh skills"
							style={{
								width: 30,
								height: 30,
								borderRadius: 8,
								border: "1px solid rgba(255,255,255,0.08)",
								backgroundColor: "#242424",
								color: "#cfcfcf",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								cursor: "pointer",
							}}
						>
							<Reload size={14} />
						</button>
						<button
							type="button"
							onClick={onClose}
							style={{
								width: 30,
								height: 30,
								borderRadius: 8,
								border: "none",
								background: "transparent",
								color: "#8f8f8f",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								cursor: "pointer",
							}}
						>
							<CloseX size={16} />
						</button>
					</div>
				</div>

				{/* Filter Tabs + Search Bar */}
				<div
					style={{
						padding: "12px 20px",
						borderBottom: "1px solid rgba(255,255,255,0.06)",
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 16,
					}}
				>
					<div style={{ display: "flex", gap: 6 }}>
						{(
							[
								["installed", `Installed (${skills.length})`],
								["recommended", "Recommended & Plugins"],
								["workspaces", "Workspaces"],
								["marketplaces", `Marketplaces (${marketplacesList.length})`],
							] as const
						).map(([tabKey, label]) => (
							<button
								key={tabKey}
								type="button"
								onClick={() => {
									setActiveTab(tabKey);
									setSelectedSkill(null);
								}}
								style={{
									height: 30,
									padding: "0 12px",
									borderRadius: 9999,
									border: "none",
									backgroundColor: activeTab === tabKey ? "#ededed" : "#262626",
									color: activeTab === tabKey ? "#111111" : "#b4b4b4",
									fontSize: 12,
									fontWeight: 500,
									cursor: "pointer",
								}}
							>
								{label}
							</button>
						))}
					</div>

					<div
						style={{
							display: "flex",
							alignItems: "center",
							gap: 8,
							backgroundColor: "#141414",
							border: "1px solid rgba(255,255,255,0.1)",
							borderRadius: 9999,
							padding: "0 12px",
							height: 32,
							width: 300,
						}}
					>
						<Search size={14} className="text-[#8f8f8f]" />
						<input
							type="text"
							value={searchQuery}
							onChange={e => setSearchQuery(e.target.value)}
							placeholder="Search skills, $mentions, or plugins..."
							style={{
								flex: 1,
								background: "transparent",
								border: "none",
								outline: "none",
								color: "#f3f3f3",
								fontSize: 12.5,
							}}
						/>
					</div>
				</div>

				{/* Body: Split between Catalog Grid and In-App SKILL.md Editor */}
				<div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
					{/* Left/Main Catalog */}
					<div
						style={{
							flex: 1,
							overflowY: "auto",
							padding: 20,
						}}
					>
						{catalogError && (
							<div
								data-testid="skills-marketplace-error"
								style={{
									marginBottom: 14,
									padding: "10px 14px",
									borderRadius: 10,
									backgroundColor: "rgba(239, 68, 68, 0.14)",
									border: "1px solid rgba(239, 68, 68, 0.4)",
									color: "#fca5a5",
									fontSize: 12.5,
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									gap: 10,
								}}
							>
								<span>{catalogError}</span>
								<button
									type="button"
									onClick={() => setCatalogError(null)}
									style={{
										background: "transparent",
										border: "none",
										color: "#fca5a5",
										cursor: "pointer",
										fontSize: 12,
									}}
								>
									Dismiss
								</button>
							</div>
						)}
						{loading && skills.length === 0 ? (
							<div style={{ color: "#8f8f8f", fontSize: 13 }}>Loading omp skills & extensions...</div>
						) : activeTab === "marketplaces" ? (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								{marketplacesList.map((mp, idx) => (
									<div
										key={idx}
										style={{
											padding: 14,
											borderRadius: 12,
											backgroundColor: "#242424",
											border: "1px solid rgba(255,255,255,0.07)",
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
										}}
									>
										<div>
											<div style={{ fontSize: 13.5, fontWeight: 600, color: "#f3f3f3" }}>{mp.source}</div>
											<div style={{ fontSize: 11.5, color: "#8f8f8f", marginTop: 2 }}>
												Ref: {mp.ref} · Path: {mp.sparsePath}
											</div>
										</div>
										<span
											style={{
												fontSize: 11,
												padding: "3px 8px",
												borderRadius: 9999,
												backgroundColor: "rgba(4,184,76,0.16)",
												color: "#40c977",
											}}
										>
											{mp.status}
										</span>
									</div>
								))}
							</div>
						) : (
							<>
								{activeTab === "recommended" && plugins.length > 0 && (
									<div style={{ marginBottom: 20 }}>
										<div
											style={{
												fontSize: 12,
												fontWeight: 600,
												color: "#9e9e9e",
												marginBottom: 10,
												textTransform: "uppercase",
											}}
										>
											Extensions & Plugins ({plugins.length})
										</div>
										<div
											style={{
												display: "grid",
												gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
												gap: 12,
											}}
										>
											{plugins.map(plg => (
												<div
													key={plg.id}
													style={{
														padding: 14,
														borderRadius: 12,
														backgroundColor: "#242424",
														border: "1px solid rgba(255,255,255,0.07)",
														display: "flex",
														flexDirection: "column",
														justifyContent: "space-between",
														gap: 10,
													}}
												>
													<div>
														<div
															style={{
																display: "flex",
																justifyContent: "space-between",
																alignItems: "center",
															}}
														>
															<span style={{ fontSize: 13.5, fontWeight: 600 }}>{plg.name}</span>
															<span
																style={{
																	fontSize: 10.5,
																	color: "#8f8f8f",
																	fontFamily: "var(--font-mono)",
																}}
															>
																v{plg.version}
															</span>
														</div>
														<div
															style={{
																fontSize: 12,
																color: "#a8a8a8",
																marginTop: 4,
															}}
														>
															{plg.description}
														</div>
													</div>
													<div
														style={{
															display: "flex",
															justifyContent: "space-between",
															alignItems: "center",
														}}
													>
														<span style={{ fontSize: 11, color: "#767676" }}>{plg.source}</span>
														<button
															type="button"
															onClick={() => void handleTogglePluginEnabled(plg)}
															style={{
																height: 24,
																padding: "0 10px",
																borderRadius: 6,
																border: "none",
																backgroundColor: plg.enabled ? "rgba(4,184,76,0.2)" : "#333",
																color: plg.enabled ? "#40c977" : "#b4b4b4",
																fontSize: 11,
																fontWeight: 500,
																cursor: "pointer",
															}}
														>
															{plg.enabled ? "Enabled" : "Disabled"}
														</button>
													</div>
												</div>
											))}
										</div>
									</div>
								)}

								<div
									style={{
										display: "grid",
										gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
										gap: 12,
									}}
								>
									{filteredSkills.map(skill => {
										const isSelected = selectedSkill?.name === skill.name;
										return (
											<div
												key={skill.name}
												onClick={() => void handleOpenSkillEditor(skill)}
												style={{
													padding: 14,
													borderRadius: 12,
													backgroundColor: isSelected ? "#2c2c2c" : "#232323",
													border: isSelected ? "1px solid #0285ff" : "1px solid rgba(255,255,255,0.06)",
													display: "flex",
													flexDirection: "column",
													justifyContent: "space-between",
													gap: 10,
													cursor: "pointer",
													transition: "border-color 0.12s ease",
												}}
											>
												<div>
													<div
														style={{
															display: "flex",
															alignItems: "center",
															justifyContent: "space-between",
															gap: 6,
														}}
													>
														<span
															style={{
																fontSize: 13.5,
																fontWeight: 600,
																color: "#f3f3f3",
																fontFamily: "var(--font-mono)",
															}}
														>
															${skill.name}
														</span>
														<span
															style={{
																fontSize: 10.5,
																padding: "2px 6px",
																borderRadius: 4,
																backgroundColor: "rgba(255,255,255,0.06)",
																color: "#9e9e9e",
															}}
														>
															{skill.source}
														</span>
													</div>
													<div
														style={{
															fontSize: 12,
															color: "#b0b0b0",
															marginTop: 6,
															lineHeight: 1.45,
															display: "-webkit-box",
															WebkitLineClamp: 2,
															WebkitBoxOrient: "vertical",
															overflow: "hidden",
														}}
													>
														{skill.description}
													</div>
												</div>

												<div
													style={{
														display: "flex",
														alignItems: "center",
														justifyContent: "space-between",
														gap: 6,
														paddingTop: 6,
														borderTop: "1px solid rgba(255,255,255,0.04)",
													}}
													onClick={e => e.stopPropagation()}
												>
													<button
														type="button"
														onClick={() => {
															onInsertSkill(`$${skill.name} `);
															onClose();
														}}
														style={{
															height: 24,
															padding: "0 9px",
															borderRadius: 6,
															border: "none",
															backgroundColor: "#0285ff",
															color: "#ffffff",
															fontSize: 11,
															fontWeight: 500,
															cursor: "pointer",
														}}
													>
														Use ${skill.name}
													</button>

													<div style={{ display: "flex", gap: 6 }}>
														<button
															type="button"
															onClick={() => void handleOpenSkillEditor(skill)}
															style={{
																height: 24,
																padding: "0 8px",
																borderRadius: 6,
																border: "1px solid rgba(255,255,255,0.1)",
																background: "transparent",
																color: "#d4d4d4",
																fontSize: 11,
																cursor: "pointer",
															}}
														>
															SKILL.md
														</button>
														<button
															type="button"
															onClick={() => void handleToggleSkillEnabled(skill)}
															style={{
																height: 24,
																padding: "0 8px",
																borderRadius: 6,
																border: "none",
																backgroundColor: skill.enabled ? "rgba(4,184,76,0.16)" : "#333",
																color: skill.enabled ? "#40c977" : "#888",
																fontSize: 11,
																cursor: "pointer",
															}}
														>
															{skill.enabled ? "On" : "Off"}
														</button>
													</div>
												</div>
											</div>
										);
									})}
								</div>
							</>
						)}
					</div>

					{/* Right In-App SKILL.md Editor Drawer when a skill is clicked */}
					{selectedSkill && (
						<div
							style={{
								width: 420,
								minWidth: 420,
								backgroundColor: "#161616",
								borderLeft: "1px solid rgba(255,255,255,0.08)",
								display: "flex",
								flexDirection: "column",
								padding: 16,
								gap: 10,
							}}
						>
							<div
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
								}}
							>
								<div>
									<div
										style={{
											fontSize: 14,
											fontWeight: 600,
											fontFamily: "var(--font-mono)",
										}}
									>
										${selectedSkill.name}
									</div>
									<div
										style={{
											fontSize: 11,
											color: "#767676",
											fontFamily: "var(--font-mono)",
											wordBreak: "break-all",
										}}
									>
										{selectedSkill.filePath}
									</div>
								</div>
								<button
									type="button"
									onClick={() => setSelectedSkill(null)}
									style={{
										background: "transparent",
										border: "none",
										color: "#8f8f8f",
										cursor: "pointer",
									}}
								>
									<CloseX size={15} />
								</button>
							</div>

							{skillSavedNotice && (
								<div
									style={{
										padding: "6px 10px",
										borderRadius: 6,
										backgroundColor: "rgba(4,184,76,0.15)",
										color: "#66d492",
										fontSize: 11.5,
									}}
								>
									{skillSavedNotice}
								</div>
							)}

							<textarea
								value={skillMarkdown}
								onChange={e => setSkillMarkdown(e.target.value)}
								style={{
									flex: 1,
									width: "100%",
									backgroundColor: "#111111",
									border: "1px solid rgba(255,255,255,0.1)",
									borderRadius: 8,
									padding: 12,
									color: "#ededed",
									fontFamily: "var(--font-mono)",
									fontSize: 12,
									lineHeight: 1.55,
									outline: "none",
									resize: "none",
								}}
							/>

							<div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
								<button
									type="button"
									onClick={() => {
										onInsertSkill(`$${selectedSkill.name} `);
										onClose();
									}}
									style={{
										height: 30,
										padding: "0 12px",
										borderRadius: 8,
										border: "1px solid rgba(255,255,255,0.12)",
										backgroundColor: "#262626",
										color: "#f3f3f3",
										fontSize: 12,
										cursor: "pointer",
									}}
								>
									Insert ${selectedSkill.name} in Composer
								</button>
								<button
									type="button"
									onClick={() => void handleSaveSkillMarkdown()}
									disabled={skillSaving}
									style={{
										height: 30,
										padding: "0 14px",
										borderRadius: 8,
										border: "none",
										backgroundColor: "#0285ff",
										color: "#ffffff",
										fontSize: 12,
										fontWeight: 600,
										cursor: "pointer",
									}}
								>
									{skillSaving ? "Saving..." : "Save SKILL.md"}
								</button>
							</div>
						</div>
					)}
				</div>

				{/* Add Marketplace Nested Modal */}
				{showAddMarketplace && (
					<div
						onClick={() => setShowAddMarketplace(false)}
						style={{
							position: "fixed",
							inset: 0,
							backgroundColor: "rgba(0,0,0,0.55)",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							zIndex: 240,
						}}
					>
						<form
							onClick={e => e.stopPropagation()}
							onSubmit={handleAddMarketplaceSubmit}
							style={{
								width: 440,
								backgroundColor: "#222222",
								border: "1px solid rgba(255,255,255,0.14)",
								borderRadius: 14,
								padding: 20,
								display: "flex",
								flexDirection: "column",
								gap: 12,
							}}
						>
							<div style={{ fontSize: 15, fontWeight: 600 }}>Add Skill Marketplace Repository</div>
							<div>
								<label style={{ fontSize: 11.5, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
									Marketplace Source (Git URL or Repo)
								</label>
								<input
									type="text"
									required
									value={marketplaceSource}
									onChange={e => setMarketplaceSource(e.target.value)}
									placeholder="https://github.com/org/skills-repo.git"
									style={{
										width: "100%",
										height: 32,
										borderRadius: 8,
										border: "1px solid rgba(255,255,255,0.12)",
										backgroundColor: "#161616",
										color: "#f3f3f3",
										padding: "0 10px",
										fontSize: 12.5,
										outline: "none",
									}}
								/>
							</div>
							<div style={{ display: "flex", gap: 10 }}>
								<div style={{ flex: 1 }}>
									<label style={{ fontSize: 11.5, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
										Branch / Tag Ref
									</label>
									<input
										type="text"
										value={marketplaceRef}
										onChange={e => setMarketplaceRef(e.target.value)}
										style={{
											width: "100%",
											height: 32,
											borderRadius: 8,
											border: "1px solid rgba(255,255,255,0.12)",
											backgroundColor: "#161616",
											color: "#f3f3f3",
											padding: "0 10px",
											fontSize: 12.5,
											outline: "none",
										}}
									/>
								</div>
								<div style={{ flex: 1 }}>
									<label style={{ fontSize: 11.5, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
										Sparse Subpath
									</label>
									<input
										type="text"
										value={marketplaceSparsePath}
										onChange={e => setMarketplaceSparsePath(e.target.value)}
										style={{
											width: "100%",
											height: 32,
											borderRadius: 8,
											border: "1px solid rgba(255,255,255,0.12)",
											backgroundColor: "#161616",
											color: "#f3f3f3",
											padding: "0 10px",
											fontSize: 12.5,
											outline: "none",
										}}
									/>
								</div>
							</div>
							<div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
								<button
									type="button"
									onClick={() => setShowAddMarketplace(false)}
									style={{
										height: 30,
										padding: "0 12px",
										borderRadius: 8,
										border: "1px solid rgba(255,255,255,0.1)",
										background: "transparent",
										color: "#b4b4b4",
										fontSize: 12,
										cursor: "pointer",
									}}
								>
									Cancel
								</button>
								<button
									type="submit"
									style={{
										height: 30,
										padding: "0 14px",
										borderRadius: 8,
										border: "none",
										backgroundColor: "#0285ff",
										color: "#ffffff",
										fontSize: 12,
										fontWeight: 600,
										cursor: "pointer",
									}}
								>
									Add Marketplace
								</button>
							</div>
						</form>
					</div>
				)}
			</div>
		</div>
	);
};

// ============================================================================
// 2. Automations & Scheduled Runs Modal
// ============================================================================

export interface AutomationsModalProps {
	isOpen: boolean;
	activeCwd: string;
	models: OmpModelOption[];
	currentModelId: string;
	onClose: () => void;
	onRunAutomationNow: (automation: OmpAutomationInfo) => void;
}

export const AutomationsModal: React.FC<AutomationsModalProps> = ({
	isOpen,
	activeCwd,
	models,
	currentModelId,
	onClose,
	onRunAutomationNow,
}) => {
	const [automations, setAutomations] = useState<OmpAutomationInfo[]>([]);
	const [showBuilder, setShowBuilder] = useState<boolean>(false);
	const [draftName, setDraftName] = useState<string>("");
	const [draftSchedule, setDraftSchedule] = useState<string>("0 9 * * 1-5");
	const [draftCwd, setDraftCwd] = useState<string>(activeCwd);
	const [draftModel, setDraftModel] = useState<string>(currentModelId);
	const [draftEffort, setDraftEffort] = useState<OmpThinkingLevel>("high");
	const [draftPrompt, setDraftPrompt] = useState<string>("");
	const [automationError, setAutomationError] = useState<string | null>(null);

	const loadAutomations = async () => {
		try {
			const res = await window.ompDesktop?.acpExt<{
				automations?: OmpAutomationInfo[];
			}>("_omp/automations/list", { cwd: activeCwd });
			if (res?.automations && Array.isArray(res.automations)) {
				setAutomations(res.automations);
			}
		} catch {
			// Ignore
		}
	};

	useEffect(() => {
		if (isOpen) {
			setDraftCwd(activeCwd);
			setDraftModel(currentModelId);
			void loadAutomations();
		}
	}, [isOpen, activeCwd, currentModelId]);

	const handleCreateAutomation = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!draftName.trim() || !draftPrompt.trim()) return;
		const newAuto: OmpAutomationInfo = {
			id: `auto-${Date.now()}`,
			name: draftName.trim(),
			schedule: draftSchedule.trim() || "Daily 09:00",
			cwd: draftCwd.trim() || activeCwd,
			model: draftModel || currentModelId,
			effort: draftEffort,
			prompt: draftPrompt.trim(),
			enabled: true,
			lastStatus: "idle",
		};
		setAutomations(prev => [newAuto, ...prev]);
		try {
			await window.ompDesktop?.acpExt("_omp/automations/save", {
				automation: newAuto,
			});
		} catch {
			// Saved in state
		}
		setDraftName("");
		setDraftPrompt("");
		setShowBuilder(false);
	};

	const handleToggleEnabled = async (auto: OmpAutomationInfo) => {
		setAutomationError(null);
		const outcome = await toggleAutomationWithRollback(
			automations,
			auto.id,
			typeof window !== "undefined" ? window.ompDesktop?.acpExt : undefined,
			optimistic => setAutomations(optimistic),
		);
		setAutomations(outcome.final);
		if (!outcome.ok && outcome.errorMessage) {
			setAutomationError(outcome.errorMessage);
		}
	};

	const handleDeleteAutomation = async (id: string) => {
		setAutomations(prev => prev.filter(a => a.id !== id));
		try {
			await window.ompDesktop?.acpExt("_omp/automations/delete", { id });
		} catch {
			// Ignore
		}
	};

	if (!isOpen) return null;

	return (
		<div
			onClick={onClose}
			style={{
				position: "fixed",
				inset: 0,
				backgroundColor: "rgba(0, 0, 0, 0.65)",
				backdropFilter: "blur(4px)",
				zIndex: 200,
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				padding: 24,
			}}
		>
			<div
				onClick={e => e.stopPropagation()}
				style={{
					width: "min(920px, 94vw)",
					height: "min(680px, 88vh)",
					backgroundColor: "#1c1c1c",
					border: "1px solid rgba(255,255,255,0.12)",
					borderRadius: 16,
					boxShadow: "0 24px 64px rgba(0,0,0,0.65)",
					display: "flex",
					flexDirection: "column",
					overflow: "hidden",
					color: "#ededed",
				}}
			>
				{/* Header */}
				<div
					style={{
						padding: "16px 20px",
						borderBottom: "1px solid rgba(255,255,255,0.08)",
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
					}}
				>
					<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
						<Clock size={20} className="text-[#ffc300]" />
						<div>
							<div style={{ fontSize: 16, fontWeight: 600 }}>
								Automations, Scheduled Timers & Persistent Agents
							</div>
							<div style={{ fontSize: 12, color: "#8f8f8f" }}>
								Schedule autonomous omp tasks, systemd timers, and /goal missions
							</div>
						</div>
					</div>
					<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
						<button
							type="button"
							onClick={() => setShowBuilder(v => !v)}
							style={{
								height: 30,
								padding: "0 12px",
								borderRadius: 8,
								border: "none",
								backgroundColor: "#0285ff",
								color: "#ffffff",
								fontSize: 12,
								fontWeight: 600,
								display: "flex",
								alignItems: "center",
								gap: 6,
								cursor: "pointer",
							}}
						>
							<Plus size={14} />
							<span>New Automation</span>
						</button>
						<button
							type="button"
							onClick={onClose}
							style={{
								width: 30,
								height: 30,
								borderRadius: 8,
								border: "none",
								background: "transparent",
								color: "#8f8f8f",
								cursor: "pointer",
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
							}}
						>
							<CloseX size={16} />
						</button>
					</div>
				</div>

				{/* Builder Form when active */}
				{showBuilder && (
					<form
						onSubmit={handleCreateAutomation}
						style={{
							padding: 18,
							backgroundColor: "#222222",
							borderBottom: "1px solid rgba(255,255,255,0.08)",
							display: "flex",
							flexDirection: "column",
							gap: 10,
						}}
					>
						<div style={{ fontSize: 13.5, fontWeight: 600 }}>Create Scheduled Automation</div>
						<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
							<div>
								<label style={{ fontSize: 11, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
									Automation Name
								</label>
								<input
									type="text"
									required
									value={draftName}
									onChange={e => setDraftName(e.target.value)}
									placeholder="e.g. Morning Workday Triage"
									style={{
										width: "100%",
										height: 30,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.1)",
										backgroundColor: "#161616",
										color: "#f3f3f3",
										padding: "0 10px",
										fontSize: 12,
										outline: "none",
									}}
								/>
							</div>
							<div>
								<label style={{ fontSize: 11, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
									Cron / Schedule
								</label>
								<input
									type="text"
									value={draftSchedule}
									onChange={e => setDraftSchedule(e.target.value)}
									placeholder="0 9 * * 1-5"
									style={{
										width: "100%",
										height: 30,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.1)",
										backgroundColor: "#161616",
										color: "#f3f3f3",
										padding: "0 10px",
										fontSize: 12,
										fontFamily: "var(--font-mono)",
										outline: "none",
									}}
								/>
							</div>
							<div>
								<label style={{ fontSize: 11, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
									Workspace Folder
								</label>
								<input
									type="text"
									value={draftCwd}
									onChange={e => setDraftCwd(e.target.value)}
									style={{
										width: "100%",
										height: 30,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.1)",
										backgroundColor: "#161616",
										color: "#f3f3f3",
										padding: "0 10px",
										fontSize: 12,
										fontFamily: "var(--font-mono)",
										outline: "none",
									}}
								/>
							</div>
						</div>

						<div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
							<div>
								<label style={{ fontSize: 11, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
									Model
								</label>
								<select
									value={draftModel}
									onChange={e => setDraftModel(e.target.value)}
									style={{
										width: "100%",
										height: 30,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.1)",
										backgroundColor: "#161616",
										color: "#f3f3f3",
										padding: "0 8px",
										fontSize: 12,
										outline: "none",
									}}
								>
									{models.map(m => (
										<option key={m.value} value={m.value}>
											{m.name} ({m.value})
										</option>
									))}
								</select>
							</div>
							<div>
								<label style={{ fontSize: 11, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
									Reasoning Effort
								</label>
								<select
									value={draftEffort}
									onChange={e => setDraftEffort(e.target.value as OmpThinkingLevel)}
									style={{
										width: "100%",
										height: 30,
										borderRadius: 7,
										border: "1px solid rgba(255,255,255,0.1)",
										backgroundColor: "#161616",
										color: "#f3f3f3",
										padding: "0 8px",
										fontSize: 12,
										outline: "none",
									}}
								>
									{(["low", "medium", "high", "xhigh"] as OmpThinkingLevel[]).map(lvl => (
										<option key={lvl} value={lvl}>
											{lvl.toUpperCase()}
										</option>
									))}
								</select>
							</div>
						</div>

						<div>
							<label style={{ fontSize: 11, color: "#9e9e9e", display: "block", marginBottom: 4 }}>
								Prompt Template
							</label>
							<textarea
								required
								rows={3}
								value={draftPrompt}
								onChange={e => setDraftPrompt(e.target.value)}
								placeholder="Enter the prompt omp should execute when triggered..."
								style={{
									width: "100%",
									borderRadius: 8,
									border: "1px solid rgba(255,255,255,0.1)",
									backgroundColor: "#161616",
									color: "#f3f3f3",
									padding: 10,
									fontSize: 12.5,
									outline: "none",
									resize: "vertical",
								}}
							/>
						</div>

						<div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
							<button
								type="button"
								onClick={() => setShowBuilder(false)}
								style={{
									height: 28,
									padding: "0 12px",
									borderRadius: 6,
									border: "1px solid rgba(255,255,255,0.1)",
									background: "transparent",
									color: "#b4b4b4",
									fontSize: 12,
									cursor: "pointer",
								}}
							>
								Cancel
							</button>
							<button
								type="submit"
								style={{
									height: 28,
									padding: "0 14px",
									borderRadius: 6,
									border: "none",
									backgroundColor: "#0285ff",
									color: "#ffffff",
									fontSize: 12,
									fontWeight: 600,
									cursor: "pointer",
								}}
							>
								Save Automation
							</button>
						</div>
					</form>
				)}

				{/* Automations List */}
				<div style={{ flex: 1, overflowY: "auto", padding: 20 }}>
					{automationError && (
						<div
							data-testid="automations-modal-error"
							style={{
								marginBottom: 12,
								padding: "10px 14px",
								borderRadius: 10,
								backgroundColor: "rgba(239, 68, 68, 0.14)",
								border: "1px solid rgba(239, 68, 68, 0.4)",
								color: "#fca5a5",
								fontSize: 12.5,
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								gap: 10,
							}}
						>
							<span>{automationError}</span>
							<button
								type="button"
								onClick={() => setAutomationError(null)}
								style={{
									background: "transparent",
									border: "none",
									color: "#fca5a5",
									cursor: "pointer",
									fontSize: 12,
								}}
							>
								Dismiss
							</button>
						</div>
					)}
					<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						{automations.map(auto => (
							<div
								key={auto.id}
								style={{
									padding: "14px 16px",
									borderRadius: 12,
									backgroundColor: "#232323",
									border: "1px solid rgba(255,255,255,0.07)",
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									gap: 16,
								}}
							>
								<div style={{ flex: 1, minWidth: 0 }}>
									<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
										<span style={{ fontSize: 14, fontWeight: 600, color: "#f3f3f3" }}>{auto.name}</span>
										<span
											style={{
												fontSize: 11,
												fontFamily: "var(--font-mono)",
												padding: "2px 7px",
												borderRadius: 9999,
												backgroundColor: "rgba(255, 195, 0, 0.14)",
												color: "#ffd240",
											}}
										>
											{auto.schedule}
										</span>
										<span
											style={{
												fontSize: 11,
												color: "#8f8f8f",
												fontFamily: "var(--font-mono)",
											}}
										>
											{auto.cwd}
										</span>
									</div>
									<div
										style={{
											fontSize: 12,
											color: "#b4b4b4",
											marginTop: 5,
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap",
										}}
									>
										{auto.prompt}
									</div>
									<div style={{ fontSize: 11, color: "#767676", marginTop: 4 }}>
										Model: {auto.model} · Effort: {auto.effort}
										{auto.unitName ? ` · Unit: ${auto.unitName}` : ""}
									</div>
								</div>

								<div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
									<button
										type="button"
										onClick={() => {
											onRunAutomationNow(auto);
											onClose();
										}}
										style={{
											height: 28,
											padding: "0 12px",
											borderRadius: 7,
											border: "none",
											backgroundColor: "#04b84c",
											color: "#ffffff",
											fontSize: 11.5,
											fontWeight: 600,
											display: "flex",
											alignItems: "center",
											gap: 5,
											cursor: "pointer",
										}}
									>
										<Play size={12} />
										<span>Run Now</span>
									</button>

									<button
										type="button"
										onClick={() => void handleToggleEnabled(auto)}
										style={{
											height: 28,
											padding: "0 10px",
											borderRadius: 7,
											border: "1px solid rgba(255,255,255,0.1)",
											backgroundColor: auto.enabled ? "rgba(2,133,255,0.16)" : "#2c2c2c",
											color: auto.enabled ? "#66b5ff" : "#8f8f8f",
											fontSize: 11.5,
											cursor: "pointer",
										}}
									>
										{auto.enabled ? "Enabled" : "Paused"}
									</button>

									<button
										type="button"
										onClick={() => void handleDeleteAutomation(auto.id)}
										style={{
											width: 28,
											height: 28,
											borderRadius: 7,
											border: "none",
											background: "transparent",
											color: "#8f8f8f",
											display: "flex",
											alignItems: "center",
											justifyContent: "center",
											cursor: "pointer",
										}}
									>
										<Trash size={13} />
									</button>
								</div>
							</div>
						))}
					</div>
				</div>
			</div>
		</div>
	);
};

// ============================================================================
// 3. Subagents DAG, Background Jobs (/jobs), Advisor & Mnemopi Memory View
// ============================================================================

export interface SubagentsAndJobsViewProps {
	sessionId: string;
	activeCwd: string;
	initialTab?: "subagents" | "jobs" | "advisor" | "memory";
	subagents: OmpSubagentInfo[];
	jobs: OmpJobInfo[];
	advisorCards: OmpAdvisorCard[];
	onRefresh: () => void;
	onInsertMemoryToChat?: (memoryText: string) => void;
}

export const SubagentsAndJobsView: React.FC<SubagentsAndJobsViewProps> = ({
	sessionId,
	activeCwd,
	initialTab = "subagents",
	subagents,
	jobs,
	advisorCards,
	onRefresh,
	onInsertMemoryToChat,
}) => {
	const [activeSection, setActiveSection] = useState<"subagents" | "jobs" | "advisor" | "memory">(initialTab);

	// Subagent transcript state
	const [selectedSubagent, setSelectedSubagent] = useState<OmpSubagentInfo | null>(null);
	const [transcriptEntries, setTranscriptEntries] = useState<
		Array<{ role?: string; text?: string; timestamp?: string }>
	>([]);
	const [loadingTranscript, setLoadingTranscript] = useState<boolean>(false);

	// Background job live output state
	const [selectedJob, setSelectedJob] = useState<OmpJobInfo | null>(null);
	const [jobOutputText, setJobOutputText] = useState<string>("");

	// Mnemopi & KB memory search state
	const [memoryQuery, setMemoryQuery] = useState<string>("");
	const [memories, setMemories] = useState<OmpMemoryItem[]>([]);
	const [searchingMemory, setSearchingMemory] = useState<boolean>(false);
	const [epistemicStatus, setEpistemicStatus] = useState<GuiEpistemicStatus>({
		zeroGenerationMandate: true,
		isolateVerifierContext: true,
		recursivePromptCompiler: true,
		recursiveStepGate: true,
		scalableRsi: true,
		hpcAccelerator: "",
		archivePath: "~/.omp/agent/state/dgm-archive/scalable-rsi-archive.json",
		archiveEntries: 0,
		paretoCount: 0,
		critiqueCount: 0,
		psiForesightEngine: true,
		psiModeEnabled: false,
		psiGpuKernelMs: undefined,
		psiDeBruijnTheoremsVerified: undefined,
	});

	useEffect(() => {
		setActiveSection(initialTab);
	}, [initialTab]);

	useEffect(() => {
		let cancelled = false;
		void window.ompDesktop
			?.acpExt<GuiEpistemicStatus>("_omp/epistemic/status", { sessionId, cwd: activeCwd })
			.then(res => {
				if (!cancelled && res && typeof res.zeroGenerationMandate === "boolean") {
					setEpistemicStatus(prev => ({ ...prev, ...res }));
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [sessionId, activeCwd]);
	const handleInspectSubagent = async (sub: OmpSubagentInfo) => {
		setSelectedSubagent(sub);
		setLoadingTranscript(true);
		try {
			const res = await window.ompDesktop?.acpExt<{
				entries?: Array<{ role?: string; text?: string; timestamp?: string }>;
				transcript?: string;
			}>("_omp/subagents/transcript", {
				subagentId: sub.id,
				sessionFile: sub.sessionFile,
			});
			if (Array.isArray(res?.entries)) {
				setTranscriptEntries(res.entries);
			} else if (typeof res?.transcript === "string") {
				setTranscriptEntries([{ role: "assistant", text: res.transcript }]);
			} else {
				setTranscriptEntries([
					{
						role: "assistant",
						text: sub.activity || `Subagent ${sub.displayName} (${sub.status})`,
					},
				]);
			}
		} catch {
			setTranscriptEntries([
				{
					role: "assistant",
					text: sub.activity || `Subagent ${sub.displayName} (${sub.status})`,
				},
			]);
		} finally {
			setLoadingTranscript(false);
		}
	};

	const handleKillSubagent = async (subagentId: string) => {
		await window.ompDesktop?.acpExt("_omp/subagents/control", {
			subagentId,
			action: "kill",
		});
		onRefresh();
	};

	const handleInspectJob = async (job: OmpJobInfo) => {
		setSelectedJob(job);
		setJobOutputText(job.output || "Fetching live stream from proc://...");
		try {
			const res = await window.ompDesktop?.acpExt<{ output?: string }>("_omp/jobs/output", {
				jobId: job.id,
				tailLines: 200,
			});
			if (typeof res?.output === "string") {
				setJobOutputText(res.output);
			}
		} catch {
			setJobOutputText(job.output || "");
		}
	};

	const handleKillJob = async (jobId: string) => {
		await window.ompDesktop?.acpExt("_omp/jobs/kill", { jobId });
		onRefresh();
	};

	const handleSearchMemory = async (queryOverride?: string) => {
		const q = (queryOverride ?? memoryQuery).trim();
		setSearchingMemory(true);
		try {
			const res = await window.ompDesktop?.acpExt<{ memories?: OmpMemoryItem[] }>("_omp/memory/query", {
				query: q || "recent decisions goals architecture",
				limit: 25,
			});
			if (Array.isArray(res?.memories)) {
				setMemories(res.memories);
			}
		} finally {
			setSearchingMemory(false);
		}
	};

	useEffect(() => {
		if (activeSection === "memory" && memories.length === 0) {
			void handleSearchMemory("omp desktop architecture goals");
		}
	}, [activeSection]);

	return (
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
				backgroundColor: "#171717",
				color: "#ededed",
			}}
		>
			{/* Sub-header Bar */}
			<div
				style={{
					height: 46,
					minHeight: 46,
					backgroundColor: "#181818",
					borderBottom: "1px solid rgba(255,255,255,0.06)",
					padding: "0 16px",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: 6 }}>
					{(
						[
							["subagents", `Subagent DAG (${subagents.length})`],
							["jobs", `Background Jobs / proc:// (${jobs.length})`],
							["advisor", `Advisor & Watchdog (${advisorCards.length})`],
							["memory", "Mnemopi & KB Memory"],
						] as const
					).map(([secKey, label]) => (
						<button
							key={secKey}
							type="button"
							onClick={() => setActiveSection(secKey)}
							style={{
								height: 28,
								padding: "0 12px",
								borderRadius: 9999,
								border: "none",
								backgroundColor: activeSection === secKey ? "#2c2c2c" : "transparent",
								color: activeSection === secKey ? "#ffffff" : "#9a9a9a",
								fontSize: 12,
								fontWeight: 500,
								cursor: "pointer",
							}}
						>
							{label}
						</button>
					))}
				</div>

				<button
					type="button"
					onClick={onRefresh}
					style={{
						height: 28,
						padding: "0 10px",
						borderRadius: 7,
						border: "1px solid rgba(255,255,255,0.1)",
						backgroundColor: "#222222",
						color: "#d4d4d4",
						fontSize: 11.5,
						display: "flex",
						alignItems: "center",
						gap: 5,
						cursor: "pointer",
					}}
				>
					<Reload size={12} />
					<span>Refresh</span>
				</button>
			</div>

			{/* Epistemic & Ψ Foresight Engine Status Panel */}
			<div
				data-testid="psi-epistemic-status-panel"
				style={{
					padding: "10px 16px",
					borderBottom: "1px solid rgba(34, 211, 238, 0.22)",
					backgroundColor: "rgba(6, 182, 212, 0.07)",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					flexWrap: "wrap",
					gap: 8,
					fontSize: 12,
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
					<span style={{ color: "#22d3ee", fontWeight: 700, fontFamily: "var(--font-mono)" }}>
						Ψ Foresight Engine: ENABLED
					</span>
					<span style={{ color: "#d4d4d4" }}>
						Pearl do-calculus + Credal ATMS + QRE
						{epistemicStatus.hpcAccelerator ? ` · ${epistemicStatus.hpcAccelerator}` : ""}
					</span>
				</div>
				<div
					style={{
						display: "flex",
						alignItems: "center",
						gap: 10,
						fontFamily: "var(--font-mono)",
						fontSize: 11.5,
					}}
				>
					<span style={{ color: "#34d399" }}>
						{epistemicStatus.psiDeBruijnTheoremsVerified !== undefined
							? `Theorems checked: ${epistemicStatus.psiDeBruijnTheoremsVerified}`
							: "Theorems: not checked"}
					</span>
					<span style={{ color: "#67e8f9" }}>
						GPU Kernel:{" "}
						{epistemicStatus.psiGpuKernelMs !== undefined
							? `${epistemicStatus.psiGpuKernelMs.toFixed(3)}ms`
							: "not measured"}
					</span>
					<span style={{ color: "#a5b4fc" }}>
						RSI Pareto: {epistemicStatus.paretoCount}/{epistemicStatus.archiveEntries}
					</span>
				</div>
			</div>
			{/* Section 1: Subagent DAG & Transcript Inspector */}
			{activeSection === "subagents" && (
				<div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
					<div style={{ flex: 1, overflowY: "auto", padding: 20 }}>
						<div style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: "#cfcfcf" }}>
							Live Subagent Execution Tree (`agent://` & `task` workers)
						</div>
						{subagents.length === 0 ? (
							<div
								style={{
									padding: 28,
									borderRadius: 12,
									backgroundColor: "#1e1e1e",
									border: "1px solid rgba(255,255,255,0.06)",
									color: "#8f8f8f",
									fontSize: 13,
								}}
							>
								No subagents spawned in this session yet. When omp delegates work via <code>task</code> or{" "}
								<code>workpool</code>, their live DAG nodes, token costs, and transcripts appear here.
							</div>
						) : (
							<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
								{subagents.map(sub => {
									const isSelected = selectedSubagent?.id === sub.id;
									const statusColor =
										sub.status === "running"
											? "#0285ff"
											: sub.status === "completed"
												? "#04b84c"
												: sub.status === "failed"
													? "#fa423e"
													: "#8f8f8f";
									return (
										<div
											key={sub.id}
											onClick={() => void handleInspectSubagent(sub)}
											style={{
												padding: "12px 14px",
												borderRadius: 10,
												backgroundColor: isSelected ? "#282828" : "#202020",
												border: isSelected ? "1px solid #0285ff" : "1px solid rgba(255,255,255,0.06)",
												marginLeft: sub.parentId && sub.parentId !== "Main" ? 20 : 0,
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												cursor: "pointer",
											}}
										>
											<div style={{ minWidth: 0, flex: 1 }}>
												<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
													<span
														style={{
															width: 8,
															height: 8,
															borderRadius: 9999,
															backgroundColor: statusColor,
														}}
													/>
													<span style={{ fontSize: 13.5, fontWeight: 600 }}>
														{sub.displayName || sub.id}
													</span>
													<span
														style={{
															fontSize: 11,
															padding: "1px 6px",
															borderRadius: 4,
															backgroundColor: "rgba(255,255,255,0.06)",
															color: "#a8a8a8",
															fontFamily: "var(--font-mono)",
														}}
													>
														{sub.agent || sub.kind || "sub"}
													</span>
													<span style={{ fontSize: 11, color: statusColor }}>{sub.status}</span>
												</div>
												{sub.activity && (
													<div
														style={{
															fontSize: 12,
															color: "#9e9e9e",
															marginTop: 4,
															overflow: "hidden",
															textOverflow: "ellipsis",
															whiteSpace: "nowrap",
														}}
													>
														{sub.activity}
													</div>
												)}
												{sub.usage && (
													<div style={{ fontSize: 11, color: "#767676", marginTop: 3 }}>
														Tokens: {(sub.usage.inputTokens ?? 0).toLocaleString()} in /{" "}
														{(sub.usage.outputTokens ?? 0).toLocaleString()} out
														{typeof sub.usage.cost === "number" ? ` · $${sub.usage.cost.toFixed(4)}` : ""}
													</div>
												)}
											</div>

											<div
												style={{ display: "flex", alignItems: "center", gap: 6 }}
												onClick={e => e.stopPropagation()}
											>
												<button
													type="button"
													onClick={() => void handleInspectSubagent(sub)}
													style={{
														height: 26,
														padding: "0 10px",
														borderRadius: 6,
														border: "1px solid rgba(255,255,255,0.1)",
														background: "transparent",
														color: "#dfdfdf",
														fontSize: 11.5,
														cursor: "pointer",
													}}
												>
													Transcript
												</button>
												{sub.status === "running" && (
													<button
														type="button"
														onClick={() => void handleKillSubagent(sub.id)}
														style={{
															height: 26,
															padding: "0 10px",
															borderRadius: 6,
															border: "none",
															backgroundColor: "rgba(250, 66, 62, 0.2)",
															color: "#ff8583",
															fontSize: 11.5,
															cursor: "pointer",
														}}
													>
														Kill
													</button>
												)}
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>

					{/* Right Subagent Transcript Drawer */}
					{selectedSubagent && (
						<div
							style={{
								width: 440,
								minWidth: 440,
								backgroundColor: "#141414",
								borderLeft: "1px solid rgba(255,255,255,0.08)",
								display: "flex",
								flexDirection: "column",
							}}
						>
							<div
								style={{
									padding: "12px 14px",
									borderBottom: "1px solid rgba(255,255,255,0.07)",
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
								}}
							>
								<div>
									<div style={{ fontSize: 13, fontWeight: 600 }}>history://{selectedSubagent.id}</div>
									<div style={{ fontSize: 11, color: "#8f8f8f" }}>
										{selectedSubagent.status} · {selectedSubagent.agent || "subagent"}
									</div>
								</div>
								<button
									type="button"
									onClick={() => setSelectedSubagent(null)}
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
							<div style={{ flex: 1, overflowY: "auto", padding: 14 }}>
								{loadingTranscript ? (
									<div style={{ fontSize: 12, color: "#8f8f8f" }}>Loading subagent transcript...</div>
								) : (
									<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
										{transcriptEntries.map((entry, idx) => (
											<div
												key={idx}
												style={{
													padding: 10,
													borderRadius: 8,
													backgroundColor: "#1d1d1d",
													border: "1px solid rgba(255,255,255,0.06)",
													fontSize: 12,
													lineHeight: 1.5,
													whiteSpace: "pre-wrap",
												}}
											>
												<div
													style={{
														fontSize: 10.5,
														fontWeight: 600,
														color: "#66b5ff",
														marginBottom: 4,
														textTransform: "uppercase",
													}}
												>
													{entry.role || "event"}
												</div>
												{entry.text}
											</div>
										))}
									</div>
								)}
							</div>
						</div>
					)}
				</div>
			)}

			{/* Section 2: Background Jobs (/jobs & proc://) */}
			{activeSection === "jobs" && (
				<div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
					<div style={{ flex: 1, overflowY: "auto", padding: 20 }}>
						<div style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: "#cfcfcf" }}>
							Background Processes & Services (`proc://`)
						</div>
						{jobs.length === 0 ? (
							<div
								style={{
									padding: 28,
									borderRadius: 12,
									backgroundColor: "#1e1e1e",
									border: "1px solid rgba(255,255,255,0.06)",
									color: "#8f8f8f",
									fontSize: 13,
								}}
							>
								No active background bash jobs (`bg_*` or services). Long-running commands and named services
								stream their live stdout/stderr here.
							</div>
						) : (
							<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
								{jobs.map(job => (
									<div
										key={job.id}
										onClick={() => void handleInspectJob(job)}
										style={{
											padding: "12px 14px",
											borderRadius: 10,
											backgroundColor: selectedJob?.id === job.id ? "#282828" : "#202020",
											border: "1px solid rgba(255,255,255,0.07)",
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											cursor: "pointer",
										}}
									>
										<div style={{ minWidth: 0, flex: 1 }}>
											<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
												<span
													style={{
														fontFamily: "var(--font-mono)",
														fontSize: 12,
														fontWeight: 600,
														color: "#66b5ff",
													}}
												>
													proc://{job.id}
												</span>
												<span
													style={{
														fontSize: 11,
														color: job.status === "running" ? "#04b84c" : "#9e9e9e",
													}}
												>
													{job.status}
												</span>
												{job.pid && <span style={{ fontSize: 11, color: "#767676" }}>PID {job.pid}</span>}
											</div>
											<div
												style={{
													fontSize: 12,
													fontFamily: "var(--font-mono)",
													color: "#dfdfdf",
													marginTop: 4,
													overflow: "hidden",
													textOverflow: "ellipsis",
													whiteSpace: "nowrap",
												}}
											>
												{job.command}
											</div>
										</div>
										<div style={{ display: "flex", gap: 6 }} onClick={e => e.stopPropagation()}>
											<button
												type="button"
												onClick={() => void handleInspectJob(job)}
												style={{
													height: 26,
													padding: "0 10px",
													borderRadius: 6,
													border: "1px solid rgba(255,255,255,0.1)",
													background: "transparent",
													color: "#dfdfdf",
													fontSize: 11.5,
													cursor: "pointer",
												}}
											>
												Output
											</button>
											{job.status === "running" && (
												<button
													type="button"
													onClick={() => void handleKillJob(job.id)}
													style={{
														height: 26,
														padding: "0 10px",
														borderRadius: 6,
														border: "none",
														backgroundColor: "rgba(250,66,62,0.2)",
														color: "#ff8583",
														fontSize: 11.5,
														cursor: "pointer",
													}}
												>
													Kill
												</button>
											)}
										</div>
									</div>
								))}
							</div>
						)}
					</div>

					{selectedJob && (
						<div
							style={{
								width: 460,
								minWidth: 460,
								backgroundColor: "#141414",
								borderLeft: "1px solid rgba(255,255,255,0.08)",
								display: "flex",
								flexDirection: "column",
								padding: 14,
								gap: 10,
							}}
						>
							<div
								style={{
									display: "flex",
									justifyContent: "space-between",
									alignItems: "center",
								}}
							>
								<span
									style={{
										fontSize: 12.5,
										fontWeight: 600,
										fontFamily: "var(--font-mono)",
									}}
								>
									proc://{selectedJob.id} output
								</span>
								<button
									type="button"
									onClick={() => setSelectedJob(null)}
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
							<div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
								<AnsiBlock text={jobOutputText || "(no output yet)"} showLineNumbers />
							</div>
						</div>
					)}
				</div>
			)}

			{/* Section 3: Advisor & Watchdog Cards */}
			{activeSection === "advisor" && (
				<div style={{ flex: 1, overflowY: "auto", padding: 20 }}>
					<div style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: "#cfcfcf" }}>
						Advisor Guidance, Watchdog Health & omp-lease Status
					</div>
					<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						{advisorCards.map(card => {
							const borderCol =
								card.severity === "blocker" ? "#fa423e" : card.severity === "concern" ? "#ffc300" : "#0285ff";
							return (
								<div
									key={card.id}
									style={{
										padding: 14,
										borderRadius: 10,
										backgroundColor: "#202020",
										borderLeft: `3px solid ${borderCol}`,
										borderTop: "1px solid rgba(255,255,255,0.06)",
										borderRight: "1px solid rgba(255,255,255,0.06)",
										borderBottom: "1px solid rgba(255,255,255,0.06)",
									}}
								>
									<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
										<span
											style={{
												fontSize: 10.5,
												textTransform: "uppercase",
												fontWeight: 700,
												color: borderCol,
											}}
										>
											{card.severity}
										</span>
										<span style={{ fontSize: 13.5, fontWeight: 600 }}>{card.title}</span>
									</div>
									<div style={{ fontSize: 12.5, color: "#cfcfcf", marginTop: 6 }}>{card.message}</div>
								</div>
							);
						})}
					</div>
				</div>
			)}

			{/* Section 4: Mnemopi + KB Long-Term Memory Search */}
			{activeSection === "memory" && (
				<div style={{ flex: 1, overflowY: "auto", padding: 20 }}>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							gap: 8,
							marginBottom: 16,
						}}
					>
						<div
							style={{
								flex: 1,
								height: 36,
								borderRadius: 10,
								backgroundColor: "#1e1e1e",
								border: "1px solid rgba(255,255,255,0.1)",
								display: "flex",
								alignItems: "center",
								padding: "0 12px",
								gap: 8,
							}}
						>
							<Search size={15} className="text-[#8f8f8f]" />
							<input
								type="text"
								value={memoryQuery}
								onChange={e => setMemoryQuery(e.target.value)}
								onKeyDown={e => {
									if (e.key === "Enter") void handleSearchMemory();
								}}
								placeholder="Recall facts from Mnemopi SQLite vector store & ~/Documents/Knowledge..."
								style={{
									flex: 1,
									background: "transparent",
									border: "none",
									outline: "none",
									color: "#f3f3f3",
									fontSize: 13,
								}}
							/>
						</div>
						<button
							type="button"
							onClick={() => void handleSearchMemory()}
							disabled={searchingMemory}
							style={{
								height: 36,
								padding: "0 16px",
								borderRadius: 10,
								border: "none",
								backgroundColor: "#0285ff",
								color: "#ffffff",
								fontSize: 12.5,
								fontWeight: 600,
								cursor: "pointer",
							}}
						>
							{searchingMemory ? "Searching..." : "Recall Memory"}
						</button>
					</div>

					<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						{memories.map(mem => (
							<div
								key={mem.id}
								style={{
									padding: 14,
									borderRadius: 10,
									backgroundColor: "#202020",
									border: "1px solid rgba(255,255,255,0.06)",
								}}
							>
								<div
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										marginBottom: 6,
									}}
								>
									<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
										<span
											style={{
												fontSize: 10.5,
												padding: "2px 6px",
												borderRadius: 4,
												backgroundColor:
													mem.source === "mnemopi" ? "rgba(173, 123, 249, 0.2)" : "rgba(2, 133, 255, 0.2)",
												color: mem.source === "mnemopi" ? "#ceb0fb" : "#66b5ff",
												fontWeight: 600,
												textTransform: "uppercase",
											}}
										>
											{mem.source}
										</span>
										{mem.title && <span style={{ fontSize: 13, fontWeight: 600 }}>{mem.title}</span>}
									</div>
									{onInsertMemoryToChat && (
										<button
											type="button"
											onClick={() => onInsertMemoryToChat(mem.content)}
											style={{
												height: 24,
												padding: "0 8px",
												borderRadius: 6,
												border: "1px solid rgba(255,255,255,0.1)",
												background: "transparent",
												color: "#cfcfcf",
												fontSize: 11,
												cursor: "pointer",
											}}
										>
											Insert into Chat
										</button>
									)}
								</div>
								<div
									style={{
										fontSize: 12.5,
										color: "#d4d4d4",
										lineHeight: 1.5,
										whiteSpace: "pre-wrap",
									}}
								>
									{mem.content}
								</div>
							</div>
						))}
					</div>
				</div>
			)}
		</div>
	);
};

// ============================================================================
// 4. Settings & In-App AGENTS.md Editor Modal
// ============================================================================

export type SettingsTabId =
	| "general"
	| "appearance"
	| "agent-models"
	| "approvals"
	| "git-worktrees"
	| "chrome-relays"
	| "mcp-servers"
	| "memory-advisor"
	| "agents-md"
	| "shortcuts";

export interface SettingsModalProps {
	isOpen: boolean;
	initialTab?: SettingsTabId;
	bootstrap: OmpBootstrapState;
	onClose: () => void;
	onToggleTheme: (theme: "dark" | "light") => void;
	onSelectModel: (modelId: string) => void;
	onSelectThinking: (thinkingId: OmpThinkingLevel) => void;
	onSelectApprovalMode: (mode: OmpApprovalMode) => void;
	onSelectServiceTier: (tier: OmpServiceTier) => void;
	/** Desktop preference: what plain Enter does while a turn runs with Multitask on. */
	onSelectEnterWhileBusy?: (value: "steer" | "background") => void;
	onWakeRelay: (emailOrPort: string) => Promise<{ ok: boolean; output: string }>;
}

const KEYBOARD_SHORTCUTS_LIST: Array<{
	command: string;
	shortcut: string;
	category: string;
}> = [
	{ command: "New chat", shortcut: "Ctrl+N", category: "General" },
	{ command: "Spotlight command palette", shortcut: "Ctrl+K", category: "General" },
	{ command: "Switch chat...", shortcut: "Ctrl+P", category: "General" },
	{ command: "Toggle left sidebar", shortcut: "Ctrl+B", category: "Navigation" },
	{ command: "Open Settings", shortcut: "Ctrl+,", category: "General" },
	{ command: "Keyboard shortcuts reference", shortcut: "Ctrl+/", category: "General" },
	{ command: "New browser/stage tab", shortcut: "Ctrl+T", category: "Center Stage" },
	{ command: "Close active stage tab", shortcut: "Ctrl+W", category: "Center Stage" },
	{ command: "Focus browser address bar", shortcut: "Ctrl+L", category: "Center Stage" },
	{ command: "Toggle DOM annotation mode", shortcut: "Ctrl+Shift+A", category: "Center Stage" },
	{ command: "Switch between Chat and Stage", shortcut: "Ctrl+Shift+D", category: "Layout" },
	{ command: "Cycle workspace layout (Split/Full/Chat)", shortcut: "Ctrl+\\", category: "Layout" },
	{ command: "Toggle Git Changes diff review", shortcut: "Ctrl+Shift+C", category: "Center Stage" },
	{ command: "Toggle integrated PTY terminal", shortcut: "Ctrl+`", category: "Center Stage" },
	{
		command: "Send prompt (to the running turn while omp is working)",
		shortcut: "Enter / Ctrl+Enter",
		category: "Composer",
	},
	{ command: "Send to this session's running turn (_session/steering)", shortcut: "Alt+Enter", category: "Composer" },
	{ command: "Start a separate background request", shortcut: "Ctrl/Cmd+Alt+Enter", category: "Composer" },
	{ command: "Queue for after the running turn", shortcut: "Ctrl/Cmd+Shift+Enter", category: "Composer" },
	{ command: "Toggle Plan Mode", shortcut: "Ctrl+Shift+M", category: "Composer" },
	{ command: "Cycle Speed Tier (Standard/Fast/Ultrafast)", shortcut: "Ctrl+Shift+F", category: "Composer" },
	{ command: "Cancel active generation", shortcut: "Esc", category: "Composer" },
];

/** Global AGENTS.md lives in the agent dir the Electron main process detected (PI_CODING_AGENT_DIR or ~/.omp/agent). */
function globalAgentsMdPath(bootstrap: OmpBootstrapState): string {
	return bootstrap.host?.agentDir ? `${bootstrap.host.agentDir}/AGENTS.md` : "AGENTS.md";
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
	isOpen,
	initialTab = "general",
	bootstrap,
	onClose,
	onToggleTheme,
	onSelectModel,
	onSelectThinking,
	onSelectApprovalMode,
	onSelectServiceTier,
	onSelectEnterWhileBusy,
	onWakeRelay,
}) => {
	const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
	const [agentsMdScope, setAgentsMdScope] = useState<"global" | "project">("global");
	const [agentsMdContent, setAgentsMdContent] = useState<string>("");
	const [agentsMdPath, setAgentsMdPath] = useState<string>(globalAgentsMdPath(bootstrap));
	const [savingAgentsMd, setSavingAgentsMd] = useState<boolean>(false);
	const [agentsMdNotice, setAgentsMdNotice] = useState<string | null>(null);
	const [shortcutFilter, setShortcutFilter] = useState<string>("");

	useEffect(() => {
		if (isOpen) {
			setActiveTab(initialTab);
		}
	}, [isOpen, initialTab]);

	const loadAgentsMd = async (scope: "global" | "project") => {
		setAgentsMdScope(scope);
		setAgentsMdNotice(null);
		try {
			const res = await window.ompDesktop?.acpExt<{
				content?: string;
				path?: string;
			}>("_omp/agents-md/get", {
				scope,
				cwd: bootstrap.activeCwd,
			});
			if (typeof res?.content === "string") {
				setAgentsMdContent(res.content);
			}
			if (typeof res?.path === "string") {
				setAgentsMdPath(res.path);
			} else {
				setAgentsMdPath(scope === "global" ? globalAgentsMdPath(bootstrap) : `${bootstrap.activeCwd}/AGENTS.md`);
			}
		} catch {
			setAgentsMdPath(scope === "global" ? globalAgentsMdPath(bootstrap) : `${bootstrap.activeCwd}/AGENTS.md`);
		}
	};

	useEffect(() => {
		if (isOpen && activeTab === "agents-md") {
			void loadAgentsMd(agentsMdScope);
		}
	}, [isOpen, activeTab]);

	const handleSaveAgentsMd = async () => {
		setSavingAgentsMd(true);
		try {
			await window.ompDesktop?.acpExt("_omp/agents-md/save", {
				scope: agentsMdScope,
				cwd: bootstrap.activeCwd,
				path: agentsMdPath,
				content: agentsMdContent,
			});
			setAgentsMdNotice(`Saved ${agentsMdPath}`);
			setTimeout(() => setAgentsMdNotice(null), 3000);
		} finally {
			setSavingAgentsMd(false);
		}
	};

	if (!isOpen) return null;

	const tabs: Array<{ id: SettingsTabId; label: string }> = [
		{ id: "general", label: "General" },
		{ id: "appearance", label: "Appearance" },
		{ id: "agent-models", label: "Agent & Models" },
		{ id: "approvals", label: "Approvals & Sandbox" },
		{ id: "git-worktrees", label: "Git & Worktrees" },
		{ id: "chrome-relays", label: "Chrome Profile Relays" },
		{ id: "mcp-servers", label: "MCP Servers" },
		{ id: "memory-advisor", label: "Memory & Advisor" },
		{ id: "agents-md", label: "AGENTS.md Editor" },
		{ id: "shortcuts", label: "Keyboard Shortcuts" },
	];

	return (
		<div
			onClick={onClose}
			style={{
				position: "fixed",
				inset: 0,
				backgroundColor: "rgba(0, 0, 0, 0.65)",
				backdropFilter: "blur(4px)",
				zIndex: 210,
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				padding: 24,
			}}
		>
			<div
				onClick={e => e.stopPropagation()}
				style={{
					width: "min(980px, 94vw)",
					height: "min(680px, 88vh)",
					backgroundColor: "#1c1c1c",
					border: "1px solid rgba(255,255,255,0.12)",
					borderRadius: 16,
					boxShadow: "0 24px 64px rgba(0,0,0,0.65)",
					display: "flex",
					overflow: "hidden",
					color: "#ededed",
				}}
			>
				{/* Left Settings Navigation Rail */}
				<div
					style={{
						width: 220,
						minWidth: 220,
						backgroundColor: "#161616",
						borderRight: "1px solid rgba(255,255,255,0.07)",
						padding: "16px 10px",
						display: "flex",
						flexDirection: "column",
						gap: 3,
					}}
				>
					<div
						style={{
							fontSize: 14,
							fontWeight: 600,
							padding: "0 10px 10px 10px",
							color: "#f3f3f3",
						}}
					>
						Settings
					</div>
					{tabs.map(t => (
						<button
							key={t.id}
							type="button"
							onClick={() => setActiveTab(t.id)}
							style={{
								height: 32,
								padding: "0 10px",
								borderRadius: 8,
								border: "none",
								backgroundColor: activeTab === t.id ? "#2a2a2a" : "transparent",
								color: activeTab === t.id ? "#ffffff" : "#9e9e9e",
								fontSize: 12.5,
								fontWeight: activeTab === t.id ? 600 : 450,
								textAlign: "left",
								cursor: "pointer",
							}}
						>
							{t.label}
						</button>
					))}
				</div>

				{/* Right Settings Content Pane */}
				<div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
					<div
						style={{
							height: 52,
							padding: "0 24px",
							borderBottom: "1px solid rgba(255,255,255,0.07)",
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
						}}
					>
						<div style={{ fontSize: 15, fontWeight: 600 }}>{tabs.find(t => t.id === activeTab)?.label}</div>
						<button
							type="button"
							onClick={onClose}
							style={{
								background: "transparent",
								border: "none",
								color: "#8f8f8f",
								cursor: "pointer",
							}}
						>
							<CloseX size={16} />
						</button>
					</div>

					<div style={{ flex: 1, overflowY: "auto", padding: 24 }}>
						{activeTab === "general" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
								<div
									style={{
										padding: 16,
										borderRadius: 12,
										backgroundColor: "#242424",
										border: "1px solid rgba(255,255,255,0.07)",
									}}
								>
									<div style={{ fontSize: 14, fontWeight: 600 }}>
										{bootstrap.host?.userName ? `${bootstrap.host.userName} — ` : ""}Local omp ACP Runtime
									</div>
									<div style={{ fontSize: 12.5, color: "#a8a8a8", marginTop: 4 }}>
										Connected directly to <code>omp acp</code> over JSON-RPC 2.0 stdio with 100% unrestricted
										local execution and zero cloud usage lockouts.
									</div>
									<div
										style={{
											marginTop: 10,
											fontSize: 12,
											fontFamily: "var(--font-mono)",
											color: "#40c977",
										}}
									>
										Status: {bootstrap.connected ? "Connected" : "Reconnecting"} · ACP PID:{" "}
										{bootstrap.acpPid ?? "local"} · Active CWD: {bootstrap.activeCwd}
									</div>
								</div>
								<div
									data-testid="settings-enter-while-busy"
									style={{
										padding: 16,
										borderRadius: 12,
										backgroundColor: "#242424",
										border: "1px solid rgba(255,255,255,0.07)",
									}}
								>
									<div style={{ fontSize: 14, fontWeight: 600 }}>
										Enter while omp is working (Multitask on)
									</div>
									<div style={{ fontSize: 12.5, color: "#a8a8a8", marginTop: 4 }}>
										A separate background request is always available with Ctrl/Cmd+Alt+Enter.
									</div>
									{(
										[
											["steer", "Send to this session (default)"],
											["background", "Start a background request"],
										] as const
									).map(([value, label]) => (
										<label
											key={value}
											style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, fontSize: 13 }}
										>
											<input
												type="radio"
												name="multitask-enter-while-busy"
												checked={(bootstrap.multitaskEnterWhileBusy ?? "steer") === value}
												onChange={() => onSelectEnterWhileBusy?.(value)}
											/>
											<span>{label}</span>
										</label>
									))}
								</div>
							</div>
						)}

						{activeTab === "appearance" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
								<div
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										padding: 14,
										borderRadius: 10,
										backgroundColor: "#242424",
									}}
								>
									<div>
										<div style={{ fontSize: 13.5, fontWeight: 600 }}>Theme Mode</div>
										<div style={{ fontSize: 12, color: "#8f8f8f" }}>
											Codex Desktop LightningCSS adaptive theme engine
										</div>
									</div>
									<div style={{ display: "flex", gap: 8 }}>
										{(["dark", "light"] as const).map(thm => (
											<button
												key={thm}
												type="button"
												onClick={() => onToggleTheme(thm)}
												style={{
													height: 30,
													padding: "0 14px",
													borderRadius: 8,
													border: "none",
													backgroundColor: bootstrap.theme === thm ? "#0285ff" : "#303030",
													color: "#ffffff",
													fontSize: 12,
													fontWeight: 500,
													textTransform: "capitalize",
													cursor: "pointer",
												}}
											>
												{thm}
											</button>
										))}
									</div>
								</div>
							</div>
						)}

						{activeTab === "agent-models" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
								<div>
									<label style={{ fontSize: 12, color: "#9e9e9e", display: "block", marginBottom: 6 }}>
										Default Active Model
									</label>
									<select
										value={bootstrap.currentModelId}
										onChange={e => onSelectModel(e.target.value)}
										style={{
											width: "100%",
											height: 36,
											borderRadius: 8,
											border: "1px solid rgba(255,255,255,0.12)",
											backgroundColor: "#161616",
											color: "#f3f3f3",
											padding: "0 10px",
											fontSize: 13,
										}}
									>
										{bootstrap.models.map(m => (
											<option key={m.value} value={m.value}>
												{m.name} ({m.value})
											</option>
										))}
									</select>
								</div>

								<div>
									<label style={{ fontSize: 12, color: "#9e9e9e", display: "block", marginBottom: 6 }}>
										Reasoning Effort
									</label>
									<div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
										{(["off", "auto", "minimal", "low", "medium", "high", "xhigh"] as OmpThinkingLevel[]).map(
											lvl => (
												<button
													key={lvl}
													type="button"
													onClick={() => onSelectThinking(lvl)}
													style={{
														height: 30,
														padding: "0 12px",
														borderRadius: 8,
														border: "none",
														backgroundColor: bootstrap.currentThinkingId === lvl ? "#0285ff" : "#282828",
														color: "#ffffff",
														fontSize: 12,
														cursor: "pointer",
													}}
												>
													{lvl.toUpperCase()}
												</button>
											),
										)}
									</div>
								</div>

								<div>
									<label style={{ fontSize: 12, color: "#9e9e9e", display: "block", marginBottom: 6 }}>
										Speed / Service Tier
									</label>
									<div style={{ display: "flex", gap: 6 }}>
										{(["default", "fast", "ultrafast"] as OmpServiceTier[]).map(tier => (
											<button
												key={tier}
												type="button"
												onClick={() => onSelectServiceTier(tier)}
												style={{
													height: 30,
													padding: "0 12px",
													borderRadius: 8,
													border: "none",
													backgroundColor: bootstrap.serviceTier === tier ? "#0285ff" : "#282828",
													color: "#ffffff",
													fontSize: 12,
													cursor: "pointer",
												}}
											>
												{tier}
											</button>
										))}
									</div>
								</div>
							</div>
						)}

						{activeTab === "approvals" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								{(
									[
										[
											"always-ask",
											"Ask for approval",
											"Prompt before running destructive commands or editing external paths",
										],
										[
											"auto",
											"Approve for me",
											"Auto-approve safe workspace actions; prompt only on sensitive operations",
										],
										[
											"yolo",
											"Full access",
											"Unrestricted execution across local machine (shared resources guarded by omp-lease)",
										],
									] as Array<[OmpApprovalMode, string, string]>
								).map(([modeKey, title, desc]) => (
									<div
										key={modeKey}
										onClick={() => onSelectApprovalMode(modeKey)}
										style={{
											padding: 14,
											borderRadius: 10,
											backgroundColor: "#232323",
											border:
												bootstrap.approvalMode === modeKey
													? "1px solid #0285ff"
													: "1px solid rgba(255,255,255,0.07)",
											cursor: "pointer",
										}}
									>
										<div style={{ fontSize: 13.5, fontWeight: 600 }}>{title}</div>
										<div style={{ fontSize: 12, color: "#9e9e9e", marginTop: 4 }}>{desc}</div>
									</div>
								))}
							</div>
						)}

						{activeTab === "git-worktrees" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
								<div
									style={{
										padding: 14,
										borderRadius: 10,
										backgroundColor: "#242424",
										fontSize: 13,
									}}
								>
									<div>
										<strong>Active Workspace Root:</strong> <code>{bootstrap.activeCwd}</code>
									</div>
									<div style={{ color: "#9e9e9e", marginTop: 6, fontSize: 12 }}>
										Git Worktrees root: <code>~/Personal/Sources/omp-wt/</code>
									</div>
								</div>
							</div>
						)}

						{activeTab === "chrome-relays" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
								{bootstrap.relays.map(r => (
									<div
										key={r.port}
										style={{
											padding: "10px 14px",
											borderRadius: 10,
											backgroundColor: "#232323",
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
										}}
									>
										<div>
											<div style={{ fontSize: 13, fontWeight: 600 }}>{r.email}</div>
											<div style={{ fontSize: 11.5, color: "#8f8f8f" }}>
												{r.profileDir} · Port :{r.port}
											</div>
										</div>
										<button
											type="button"
											onClick={() => void onWakeRelay(r.email)}
											style={{
												height: 28,
												padding: "0 12px",
												borderRadius: 7,
												border: "none",
												backgroundColor: "#0285ff",
												color: "#ffffff",
												fontSize: 12,
												cursor: "pointer",
											}}
										>
											Wake / Connect
										</button>
									</div>
								))}
							</div>
						)}

						{activeTab === "mcp-servers" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<div
									style={{
										padding: 14,
										borderRadius: 10,
										backgroundColor: "#242424",
										fontSize: 12.5,
										lineHeight: 1.6,
									}}
								>
									<div>
										<strong>ACP Native MCP Capabilities:</strong> HTTP + SSE + stdio enabled
									</div>
									<div style={{ color: "#9e9e9e", marginTop: 4 }}>
										Configured in <code>~/.omp/agent/config.yml</code> and <code>~/agent-tools</code>.
									</div>
								</div>
							</div>
						)}

						{activeTab === "memory-advisor" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<div
									style={{
										padding: 14,
										borderRadius: 10,
										backgroundColor: "#242424",
										fontSize: 12.5,
										lineHeight: 1.6,
									}}
								>
									<div>
										<strong>Mnemopi Vector Memory:</strong> Enabled (FastEmbed ONNX local runtime)
									</div>
									<div>
										<strong>Knowledge Vault:</strong>{" "}
										<code>{bootstrap.host?.knowledgeVaultDir || "not set"}</code>
									</div>
									<div>
										<strong>Watchdog & omp-lease:</strong> Active protection on shared config & skills
									</div>
									<div style={{ marginTop: 6, color: "#67e8f9" }}>
										<strong>Ψ Foresight Engine:</strong> Pearl do-calculus + Credal ATMS + QRE
									</div>
								</div>
							</div>
						)}

						{activeTab === "agents-md" && (
							<div
								style={{
									display: "flex",
									flexDirection: "column",
									height: "100%",
									minHeight: 460,
									gap: 10,
								}}
							>
								<div
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
									}}
								>
									<div style={{ display: "flex", gap: 6 }}>
										<button
											type="button"
											onClick={() => void loadAgentsMd("global")}
											style={{
												height: 28,
												padding: "0 12px",
												borderRadius: 7,
												border: "none",
												backgroundColor: agentsMdScope === "global" ? "#0285ff" : "#282828",
												color: "#ffffff",
												fontSize: 12,
												cursor: "pointer",
											}}
										>
											Global (~/.omp/agent/AGENTS.md)
										</button>
										<button
											type="button"
											onClick={() => void loadAgentsMd("project")}
											style={{
												height: 28,
												padding: "0 12px",
												borderRadius: 7,
												border: "none",
												backgroundColor: agentsMdScope === "project" ? "#0285ff" : "#282828",
												color: "#ffffff",
												fontSize: 12,
												cursor: "pointer",
											}}
										>
											Project ({bootstrap.activeCwd}/AGENTS.md)
										</button>
									</div>

									<button
										type="button"
										onClick={() => void handleSaveAgentsMd()}
										disabled={savingAgentsMd}
										style={{
											height: 28,
											padding: "0 14px",
											borderRadius: 7,
											border: "none",
											backgroundColor: "#04b84c",
											color: "#ffffff",
											fontSize: 12,
											fontWeight: 600,
											cursor: "pointer",
										}}
									>
										{savingAgentsMd ? "Saving..." : "Save AGENTS.md"}
									</button>
								</div>

								<div
									style={{
										fontSize: 11,
										color: "#8f8f8f",
										fontFamily: "var(--font-mono)",
									}}
								>
									Editing: {agentsMdPath}
								</div>

								{agentsMdNotice && (
									<div
										style={{
											padding: "6px 10px",
											borderRadius: 6,
											backgroundColor: "rgba(4,184,76,0.16)",
											color: "#66d492",
											fontSize: 12,
										}}
									>
										{agentsMdNotice}
									</div>
								)}

								<textarea
									value={agentsMdContent}
									onChange={e => setAgentsMdContent(e.target.value)}
									style={{
										flex: 1,
										minHeight: 360,
										backgroundColor: "#121212",
										border: "1px solid rgba(255,255,255,0.1)",
										borderRadius: 10,
										padding: 14,
										color: "#ededed",
										fontFamily: "var(--font-mono)",
										fontSize: 12.5,
										lineHeight: 1.6,
										outline: "none",
										resize: "none",
									}}
								/>
							</div>
						)}

						{activeTab === "shortcuts" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<input
									type="text"
									value={shortcutFilter}
									onChange={e => setShortcutFilter(e.target.value)}
									placeholder="Filter keyboard shortcuts..."
									style={{
										height: 32,
										borderRadius: 8,
										border: "1px solid rgba(255,255,255,0.1)",
										backgroundColor: "#141414",
										color: "#f3f3f3",
										padding: "0 12px",
										fontSize: 12.5,
										outline: "none",
									}}
								/>
								{KEYBOARD_SHORTCUTS_LIST.filter(
									k =>
										!shortcutFilter.trim() ||
										k.command.toLowerCase().includes(shortcutFilter.toLowerCase()) ||
										k.shortcut.toLowerCase().includes(shortcutFilter.toLowerCase()),
								).map(item => (
									<div
										key={item.command}
										style={{
											padding: "8px 12px",
											borderRadius: 8,
											backgroundColor: "#232323",
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
										}}
									>
										<div>
											<span style={{ fontSize: 13, color: "#ededed" }}>{item.command}</span>
											<span
												style={{
													marginLeft: 8,
													fontSize: 11,
													color: "#767676",
												}}
											>
												{item.category}
											</span>
										</div>
										<kbd
											style={{
												padding: "3px 8px",
												borderRadius: 6,
												backgroundColor: "#161616",
												border: "1px solid rgba(255,255,255,0.12)",
												fontFamily: "var(--font-mono)",
												fontSize: 11.5,
												color: "#cfcfcf",
											}}
										>
											{item.shortcut}
										</kbd>
									</div>
								))}
							</div>
						)}
					</div>
				</div>
			</div>
		</div>
	);
};

// ============================================================================
// 5. Spotlight Command Palette & Thread Switcher Modal (Ctrl+K / Ctrl+P)
// ============================================================================

export interface SpotlightCommandItem {
	id: string;
	title: string;
	category: string;
	shortcut?: string;
	action: () => void;
}

export interface SpotlightPaletteModalProps {
	isOpen: boolean;
	sessions: OmpSessionInfo[];
	commands: SpotlightCommandItem[];
	onClose: () => void;
	onSelectSession: (sessionId: string, cwd: string) => void;
}

export const SpotlightPaletteModal: React.FC<SpotlightPaletteModalProps> = ({
	isOpen,
	sessions,
	commands,
	onClose,
	onSelectSession,
}) => {
	const [query, setQuery] = useState<string>("");
	const [selectedIndex, setSelectedIndex] = useState<number>(0);
	const [remoteResults, setRemoteResults] = useState<
		Array<{ sessionId: string; cwd: string; title: string; snippet: string }>
	>([]);

	useEffect(() => {
		if (isOpen) {
			setQuery("");
			setSelectedIndex(0);
		}
	}, [isOpen]);

	useEffect(() => {
		if (!isOpen || query.trim().length < 2) {
			setRemoteResults([]);
			return;
		}
		let cancelled = false;
		void window.ompDesktop
			?.searchSessions?.(query.trim())
			.then(res => {
				if (!cancelled && Array.isArray(res)) {
					setRemoteResults(res.slice(0, 10));
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [query, isOpen]);

	const combinedEntries = useMemo(() => {
		const q = query.trim().toLowerCase();
		const matchedCommands = commands
			.filter(
				c =>
					!q ||
					c.title.toLowerCase().includes(q) ||
					c.category.toLowerCase().includes(q) ||
					(c.shortcut && c.shortcut.toLowerCase().includes(q)),
			)
			.map(c => ({
				id: `cmd-${c.id}`,
				title: c.title,
				subtitle: c.category,
				badge: c.shortcut,
				run: () => {
					c.action();
					onClose();
				},
			}));

		const matchedSessions = sessions
			.filter(s => !q || s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q))
			.slice(0, 15)
			.map(s => ({
				id: `sess-${s.sessionId}`,
				title: s.title,
				subtitle: `Thread · ${s.cwd}`,
				badge: "Chat",
				run: () => {
					onSelectSession(s.sessionId, s.cwd);
					onClose();
				},
			}));

		const extraRemote = remoteResults
			.filter(r => !sessions.some(s => s.sessionId === r.sessionId))
			.map(r => ({
				id: `rem-${r.sessionId}`,
				title: r.title,
				subtitle: r.snippet || r.cwd,
				badge: "Archive",
				run: () => {
					onSelectSession(r.sessionId, r.cwd);
					onClose();
				},
			}));

		return [...matchedCommands, ...matchedSessions, ...extraRemote];
	}, [query, commands, sessions, remoteResults, onClose, onSelectSession]);

	if (!isOpen) return null;

	const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setSelectedIndex(i => (combinedEntries.length > 0 ? (i + 1) % combinedEntries.length : 0));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setSelectedIndex(i =>
				combinedEntries.length > 0 ? (i - 1 + combinedEntries.length) % combinedEntries.length : 0,
			);
		} else if (e.key === "Enter") {
			e.preventDefault();
			const target = combinedEntries[selectedIndex];
			if (target) target.run();
		} else if (e.key === "Escape") {
			onClose();
		}
	};

	return (
		<div
			onClick={onClose}
			style={{
				position: "fixed",
				inset: 0,
				backgroundColor: "rgba(0, 0, 0, 0.55)",
				backdropFilter: "blur(3px)",
				zIndex: 250,
				display: "flex",
				alignItems: "flex-start",
				justifyContent: "center",
				paddingTop: "12vh",
			}}
		>
			<div
				onClick={e => e.stopPropagation()}
				style={{
					width: "min(640px, 92vw)",
					maxHeight: "68vh",
					backgroundColor: "#212121",
					border: "1px solid rgba(255,255,255,0.14)",
					borderRadius: 14,
					boxShadow: "0 20px 50px rgba(0,0,0,0.65)",
					display: "flex",
					flexDirection: "column",
					overflow: "hidden",
					color: "#ededed",
				}}
			>
				<div
					style={{
						height: 48,
						padding: "0 16px",
						borderBottom: "1px solid rgba(255,255,255,0.08)",
						display: "flex",
						alignItems: "center",
						gap: 10,
					}}
				>
					<Search size={16} className="text-[#8f8f8f]" />
					<input
						autoFocus
						type="text"
						value={query}
						onChange={e => {
							setQuery(e.target.value);
							setSelectedIndex(0);
						}}
						onKeyDown={handleKeyDown}
						placeholder="Type a command or search threads (Ctrl+K)..."
						style={{
							flex: 1,
							background: "transparent",
							border: "none",
							outline: "none",
							color: "#ffffff",
							fontSize: 14,
						}}
					/>
					<kbd
						style={{
							fontSize: 10.5,
							padding: "2px 6px",
							borderRadius: 4,
							backgroundColor: "#161616",
							color: "#8f8f8f",
							border: "1px solid rgba(255,255,255,0.1)",
						}}
					>
						ESC
					</kbd>
				</div>

				<div style={{ flex: 1, overflowY: "auto", padding: 6 }}>
					{combinedEntries.map((item, idx) => {
						const active = idx === selectedIndex;
						return (
							<div
								key={item.id}
								onMouseEnter={() => setSelectedIndex(idx)}
								onClick={item.run}
								style={{
									padding: "8px 12px",
									borderRadius: 8,
									backgroundColor: active ? "#2f2f2f" : "transparent",
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									cursor: "pointer",
								}}
							>
								<div style={{ minWidth: 0, flex: 1 }}>
									<div
										style={{
											fontSize: 13,
											fontWeight: 500,
											color: "#f3f3f3",
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap",
										}}
									>
										{item.title}
									</div>
									<div
										style={{
											fontSize: 11,
											color: "#8f8f8f",
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap",
										}}
									>
										{item.subtitle}
									</div>
								</div>
								{item.badge && (
									<kbd
										style={{
											fontSize: 11,
											padding: "2px 7px",
											borderRadius: 5,
											backgroundColor: "#171717",
											border: "1px solid rgba(255,255,255,0.08)",
											color: "#b4b4b4",
											fontFamily: "var(--font-mono)",
											marginLeft: 10,
											flexShrink: 0,
										}}
									>
										{item.badge}
									</kbd>
								)}
							</div>
						);
					})}
				</div>
			</div>
		</div>
	);
};
