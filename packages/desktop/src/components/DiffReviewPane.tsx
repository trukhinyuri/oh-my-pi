import React, { useState, useEffect, useCallback, useMemo } from "react";
import type { OmpGitStatus, OmpGitFileStatus, OmpDiffAnnotation } from "../types";
import { computeUnifiedDiffLines } from "./ThreadTimeline";

export interface DiffReviewPaneProps {
	cwd: string;
	sessionId?: string;
	gitStatus?: OmpGitStatus | null;
	annotations?: OmpDiffAnnotation[];
	selectedFilePath?: string | null;
	onAnnotationsChange?: (annotations: OmpDiffAnnotation[]) => void;
	onSendAnnotationsToChat?: (formattedPrompt: string, annotations: OmpDiffAnnotation[]) => void;
	onSwitchCwd?: (newCwd: string) => void;
	onRefreshGit?: () => void;
	className?: string;
}

interface DiffFilePayload {
	path: string;
	oldText: string;
	newText: string;
	added: number;
	deleted: number;
}

interface SplitDiffRow {
	oldLine?: number;
	oldText?: string;
	oldType: "context" | "del" | "empty";
	newLine?: number;
	newText?: string;
	newType: "context" | "add" | "empty";
}

function buildSplitDiffRows(
	unifiedLines: Array<{ type: "context" | "add" | "del"; oldLine?: number; newLine?: number; text: string }>,
): SplitDiffRow[] {
	const rows: SplitDiffRow[] = [];
	let idx = 0;
	while (idx < unifiedLines.length) {
		const line = unifiedLines[idx]!;
		if (line.type === "context") {
			rows.push({
				oldLine: line.oldLine,
				oldText: line.text,
				oldType: "context",
				newLine: line.newLine,
				newText: line.text,
				newType: "context",
			});
			idx++;
			continue;
		}
		// Collect contiguous del and add blocks to pair side-by-side
		const dels: typeof unifiedLines = [];
		const adds: typeof unifiedLines = [];
		while (idx < unifiedLines.length && unifiedLines[idx]!.type === "del") {
			dels.push(unifiedLines[idx]!);
			idx++;
		}
		while (idx < unifiedLines.length && unifiedLines[idx]!.type === "add") {
			adds.push(unifiedLines[idx]!);
			idx++;
		}
		const maxLen = Math.max(dels.length, adds.length);
		for (let k = 0; k < maxLen; k++) {
			const d = dels[k];
			const a = adds[k];
			rows.push({
				oldLine: d?.oldLine,
				oldText: d?.text,
				oldType: d ? "del" : "empty",
				newLine: a?.newLine,
				newText: a?.text,
				newType: a ? "add" : "empty",
			});
		}
	}
	return rows;
}

export function DiffReviewPane({
	cwd,
	sessionId,
	gitStatus: externalGitStatus,
	annotations: externalAnnotations,
	selectedFilePath: externalSelectedFile,
	onAnnotationsChange,
	onSendAnnotationsToChat,
	onSwitchCwd,
	onRefreshGit,
	className = "",
}: DiffReviewPaneProps): React.ReactElement {
	const [localGitStatus, setLocalGitStatus] = useState<OmpGitStatus | null>(externalGitStatus ?? null);
	const [diffFiles, setDiffFiles] = useState<DiffFilePayload[]>([]);
	const [selectedPath, setSelectedPath] = useState<string | null>(externalSelectedFile ?? null);
	const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
	const [stageFilter, setStageFilter] = useState<"all" | "staged" | "unstaged">("all");
	const [loading, setLoading] = useState(false);

	// Branch & Worktree state
	const [branches, setBranches] = useState<string[]>([]);
	const [currentBranch, setCurrentBranch] = useState<string>("");
	const [branchMenuOpen, setBranchMenuOpen] = useState(false);
	const [newBranchName, setNewBranchName] = useState("");
	const [worktrees, setWorktrees] = useState<Array<{ path: string; branch: string; head: string }>>([]);
	const [worktreeMenuOpen, setWorktreeMenuOpen] = useState(false);
	const [newWorktreeBranch, setNewWorktreeBranch] = useState("");

	// Commit bar state
	const [commitMessage, setCommitMessage] = useState("");
	const [commitBusy, setCommitBusy] = useState(false);
	const [statusBanner, setStatusBanner] = useState<string | null>(null);

	// Line Annotations state
	const [localAnnotations, setLocalAnnotations] = useState<OmpDiffAnnotation[]>(externalAnnotations ?? []);
	const [activeEditorTarget, setActiveEditorTarget] = useState<{
		path: string;
		line: number;
		side: "old" | "new";
		quote: string;
	} | null>(null);
	const [draftNote, setDraftNote] = useState("");

	const annotations = externalAnnotations ?? localAnnotations;

	const updateAnnotations = useCallback(
		(next: OmpDiffAnnotation[]) => {
			setLocalAnnotations(next);
			onAnnotationsChange?.(next);
		},
		[onAnnotationsChange],
	);

	const refreshAll = useCallback(async () => {
		if (!cwd || typeof window === "undefined" || !window.ompDesktop) return;
		setLoading(true);
		try {
			const [statusRes, unstagedDiff, stagedDiff, branchRes, wtRes] = await Promise.all([
				window.ompDesktop.gitStatus(cwd),
				window.ompDesktop.gitDiff({ cwd, cached: false }),
				window.ompDesktop.gitDiff({ cwd, cached: true }),
				window.ompDesktop.gitBranches({ cwd, action: "list" }),
				window.ompDesktop.gitWorktrees({ cwd, action: "list" }),
			]);
			setLocalGitStatus(statusRes);
			setCurrentBranch(branchRes.current || statusRes.branch || "main");
			setBranches(branchRes.branches ?? []);
			setWorktrees(wtRes.worktrees ?? statusRes.worktrees ?? []);

			// Merge unstaged & staged file diffs
			const byPath = new Map<string, DiffFilePayload>();
			for (const f of unstagedDiff.files ?? []) {
				byPath.set(f.path, f);
			}
			for (const f of stagedDiff.files ?? []) {
				if (!byPath.has(f.path)) {
					byPath.set(f.path, f);
				}
			}
			const mergedFiles = Array.from(byPath.values());
			setDiffFiles(mergedFiles);
			setSelectedPath(prev => {
				if (prev && (byPath.has(prev) || statusRes.files.some(sf => sf.path === prev))) {
					return prev;
				}
				return statusRes.files[0]?.path ?? mergedFiles[0]?.path ?? null;
			});
			onRefreshGit?.();
		} catch (err) {
			setStatusBanner(err instanceof Error ? err.message : "Failed to load git status");
		} finally {
			setLoading(false);
		}
	}, [cwd, onRefreshGit]);

	useEffect(() => {
		void refreshAll();
	}, [refreshAll]);

	useEffect(() => {
		if (externalGitStatus) {
			setLocalGitStatus(externalGitStatus);
		}
	}, [externalGitStatus]);

	useEffect(() => {
		if (externalSelectedFile) {
			setSelectedPath(externalSelectedFile);
		}
	}, [externalSelectedFile]);

	const statusObj = localGitStatus;

	const filteredFiles = useMemo<OmpGitFileStatus[]>(() => {
		const rawFiles = statusObj?.files ?? [];
		if (stageFilter === "staged") {
			return rawFiles.filter(f => f.staged);
		}
		if (stageFilter === "unstaged") {
			return rawFiles.filter(f => !f.staged);
		}
		return rawFiles;
	}, [statusObj, stageFilter]);

	const activeDiffPayload = useMemo<DiffFilePayload | null>(() => {
		if (!selectedPath) return diffFiles[0] ?? null;
		const found = diffFiles.find(d => d.path === selectedPath);
		if (found) return found;
		return {
			path: selectedPath,
			oldText: "",
			newText: "",
			added: 0,
			deleted: 0,
		};
	}, [diffFiles, selectedPath]);

	const computedDiff = useMemo(() => {
		if (!activeDiffPayload) {
			return { lines: [], added: 0, deleted: 0 };
		}
		return computeUnifiedDiffLines(activeDiffPayload.oldText, activeDiffPayload.newText);
	}, [activeDiffPayload]);

	const splitRows = useMemo(() => buildSplitDiffRows(computedDiff.lines), [computedDiff.lines]);

	const handleStageAction = useCallback(
		async (paths: string[], action: "stage" | "unstage" | "discard") => {
			if (!cwd || paths.length === 0 || !window.ompDesktop) return;
			try {
				const updated = await window.ompDesktop.gitStage({ cwd, paths, action });
				setLocalGitStatus(updated);
				await refreshAll();
			} catch (err) {
				setStatusBanner(err instanceof Error ? err.message : `Failed to ${action}`);
			}
		},
		[cwd, refreshAll],
	);

	const handleCommit = useCallback(
		async (push: boolean) => {
			const msg = commitMessage.trim();
			if (!msg || !cwd || !window.ompDesktop) return;
			setCommitBusy(true);
			setStatusBanner(null);
			try {
				const res = await window.ompDesktop.gitCommit({ cwd, message: msg, push });
				if (res.success) {
					setCommitMessage("");
					setStatusBanner(push ? `Committed ${res.sha ?? ""} & pushed` : `Committed ${res.sha ?? ""}`);
					await refreshAll();
				} else {
					setStatusBanner(res.output || "Commit failed");
				}
			} catch (err) {
				setStatusBanner(err instanceof Error ? err.message : "Commit error");
			} finally {
				setCommitBusy(false);
			}
		},
		[commitMessage, cwd, refreshAll],
	);

	const handleCheckoutBranch = useCallback(
		async (branch: string) => {
			if (!cwd || !branch || !window.ompDesktop) return;
			setBranchMenuOpen(false);
			await window.ompDesktop.gitBranches({ cwd, action: "checkout", branch });
			await refreshAll();
		},
		[cwd, refreshAll],
	);

	const handleCreateBranch = useCallback(async () => {
		const trimmed = newBranchName.trim();
		if (!cwd || !trimmed || !window.ompDesktop) return;
		setNewBranchName("");
		setBranchMenuOpen(false);
		await window.ompDesktop.gitBranches({ cwd, action: "create", branch: trimmed });
		await refreshAll();
	}, [cwd, newBranchName, refreshAll]);

	const handleCreateWorktree = useCallback(async () => {
		const branch = newWorktreeBranch.trim();
		if (!cwd || !branch || !window.ompDesktop) return;
		setNewWorktreeBranch("");
		setWorktreeMenuOpen(false);
		const res = await window.ompDesktop.gitWorktrees({ cwd, action: "create", branch });
		setWorktrees(res.worktrees ?? []);
		const created = res.worktrees?.find(w => w.branch === branch);
		if (created && onSwitchCwd) {
			onSwitchCwd(created.path);
		}
	}, [cwd, newWorktreeBranch, onSwitchCwd]);

	const handleSaveAnnotation = useCallback(() => {
		if (!activeEditorTarget || !draftNote.trim()) return;
		const newAnnotation: OmpDiffAnnotation = {
			id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			path: activeEditorTarget.path,
			line: activeEditorTarget.line,
			side: activeEditorTarget.side,
			note: draftNote.trim(),
			quote: activeEditorTarget.quote,
			createdAt: Date.now(),
		};
		updateAnnotations([...annotations, newAnnotation]);
		setActiveEditorTarget(null);
		setDraftNote("");
	}, [activeEditorTarget, annotations, draftNote, updateAnnotations]);

	const handleDeleteAnnotation = useCallback(
		(id: string) => {
			updateAnnotations(annotations.filter(a => a.id !== id));
		},
		[annotations, updateAnnotations],
	);

	const handleSendAnnotations = useCallback(() => {
		if (annotations.length === 0) return;
		const lines: string[] = [
			`Please address the following ${annotations.length} code review comment${annotations.length === 1 ? "" : "s"}:`,
			"",
		];
		for (const ann of annotations) {
			lines.push(
				`- **\`${ann.path}:${ann.line}\`** (${ann.side === "old" ? "removed line" : "added/current line"}):`,
			);
			if (ann.quote) {
				lines.push(`  > \`${ann.quote.trim()}\``);
			}
			lines.push(`  ${ann.note}`);
		}
		const formatted = lines.join("\n");
		if (onSendAnnotationsToChat) {
			onSendAnnotationsToChat(formatted, annotations);
		} else if (typeof window !== "undefined" && window.ompDesktop && sessionId) {
			void window.ompDesktop.sendPrompt({
				sessionId,
				text: formatted,
				mode: "send",
			});
		}
		setStatusBanner(`Sent ${annotations.length} review comment(s) to chat`);
	}, [annotations, onSendAnnotationsToChat, sessionId]);

	const isWorktree = useMemo(() => {
		if (worktrees.length <= 1) return false;
		const idx = worktrees.findIndex(w => w.path === cwd);
		return idx > 0;
	}, [cwd, worktrees]);

	return (
		<div
			className={`codex-diff-review-pane ${className}`.trim()}
			style={{
				display: "flex",
				flexDirection: "column",
				height: "100%",
				width: "100%",
				backgroundColor: "var(--color-surface, #1e1e20)",
				color: "var(--color-text-default, #f3f3f3)",
				overflow: "hidden",
			}}
		>
			{/* Top Toolbar: Repo path, Branch Picker, Worktree switcher, Unified/Split toggle, Filter, Refresh */}
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					flexWrap: "wrap",
					gap: "8px",
					padding: "8px 12px",
					borderBottom: "1px solid var(--color-border, rgba(255,255,255,0.12))",
					backgroundColor: "var(--color-surface-elevated, #28282b)",
					fontSize: "12.5px",
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
					{/* Repo Path Badge */}
					<span
						title={cwd}
						style={{
							fontFamily: "var(--font-mono)",
							fontSize: "11.5px",
							color: "var(--color-text-tertiary, #9e9e9e)",
							maxWidth: "220px",
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
						}}
					>
						{cwd}
					</span>

					{/* Git Branch Picker */}
					<div style={{ position: "relative" }}>
						<button
							type="button"
							onClick={() => setBranchMenuOpen(v => !v)}
							style={{
								display: "inline-flex",
								alignItems: "center",
								gap: "5px",
								padding: "4px 10px",
								borderRadius: "6px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.14))",
								backgroundColor: "var(--color-surface, #1e1e20)",
								color: "var(--color-text-default, #f3f3f3)",
								fontSize: "12px",
								fontFamily: "var(--font-mono)",
								cursor: "pointer",
							}}
						>
							<span>⎇ {currentBranch || statusObj?.branch || "HEAD"}</span>
							<span style={{ opacity: 0.6 }}>▾</span>
						</button>

						{branchMenuOpen && (
							<div
								style={{
									position: "absolute",
									top: "calc(100% + 4px)",
									left: 0,
									zIndex: 40,
									width: "240px",
									padding: "8px",
									borderRadius: "10px",
									border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
									backgroundColor: "var(--color-surface-elevated, #28282b)",
									boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
									display: "flex",
									flexDirection: "column",
									gap: "6px",
								}}
							>
								<div style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-text-tertiary)" }}>
									Switch Branch
								</div>
								<div
									style={{
										maxHeight: "150px",
										overflowY: "auto",
										display: "flex",
										flexDirection: "column",
										gap: "2px",
									}}
								>
									{branches.map(b => (
										<button
											key={b}
											type="button"
											onClick={() => void handleCheckoutBranch(b)}
											style={{
												textAlign: "left",
												padding: "5px 8px",
												borderRadius: "6px",
												border: "none",
												backgroundColor: b === currentBranch ? "rgba(16, 163, 127, 0.2)" : "transparent",
												color: b === currentBranch ? "#10b981" : "var(--color-text-default)",
												fontFamily: "var(--font-mono)",
												fontSize: "12px",
												cursor: "pointer",
											}}
										>
											{b === currentBranch ? `✓ ${b}` : b}
										</button>
									))}
								</div>
								<div style={{ display: "flex", gap: "4px", marginTop: "4px" }}>
									<input
										type="text"
										value={newBranchName}
										onChange={e => setNewBranchName(e.target.value)}
										placeholder="New branch name..."
										style={{
											flex: 1,
											padding: "4px 7px",
											borderRadius: "5px",
											border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
											backgroundColor: "var(--color-surface, #1e1e20)",
											color: "var(--color-text-default)",
											fontSize: "11.5px",
										}}
									/>
									<button
										type="button"
										onClick={() => void handleCreateBranch()}
										style={{
											padding: "4px 8px",
											borderRadius: "5px",
											border: "none",
											backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
											color: "#ffffff",
											fontSize: "11.5px",
											cursor: "pointer",
										}}
									>
										Create
									</button>
								</div>
							</div>
						)}
					</div>

					{/* Worktree Switcher (Local vs Worktree) */}
					<div style={{ position: "relative" }}>
						<button
							type="button"
							onClick={() => setWorktreeMenuOpen(v => !v)}
							style={{
								display: "inline-flex",
								alignItems: "center",
								gap: "5px",
								padding: "4px 10px",
								borderRadius: "6px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.14))",
								backgroundColor: isWorktree ? "rgba(51, 156, 255, 0.14)" : "var(--color-surface, #1e1e20)",
								color: isWorktree ? "#339cff" : "var(--color-text-default, #f3f3f3)",
								fontSize: "12px",
								cursor: "pointer",
							}}
						>
							<span>{isWorktree ? "Worktree" : "Local"}</span>
							<span style={{ opacity: 0.6 }}>▾</span>
						</button>

						{worktreeMenuOpen && (
							<div
								style={{
									position: "absolute",
									top: "calc(100% + 4px)",
									left: 0,
									zIndex: 40,
									width: "280px",
									padding: "8px",
									borderRadius: "10px",
									border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
									backgroundColor: "var(--color-surface-elevated, #28282b)",
									boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
									display: "flex",
									flexDirection: "column",
									gap: "6px",
								}}
							>
								<div style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-text-tertiary)" }}>
									Worktrees ({worktrees.length || 1})
								</div>
								{worktrees.map((wt, idx) => (
									<button
										key={wt.path}
										type="button"
										onClick={() => {
											setWorktreeMenuOpen(false);
											onSwitchCwd?.(wt.path);
										}}
										style={{
											textAlign: "left",
											padding: "5px 8px",
											borderRadius: "6px",
											border: "none",
											backgroundColor: wt.path === cwd ? "rgba(51, 156, 255, 0.18)" : "transparent",
											color: wt.path === cwd ? "#339cff" : "var(--color-text-default)",
											fontSize: "11.5px",
											cursor: "pointer",
										}}
									>
										<div style={{ fontWeight: 600 }}>
											{idx === 0 ? "Local" : "Worktree"} · {wt.branch}
										</div>
										<div
											style={{
												fontSize: "10.5px",
												color: "var(--color-text-tertiary)",
												overflow: "hidden",
												textOverflow: "ellipsis",
											}}
										>
											{wt.path}
										</div>
									</button>
								))}
								<div style={{ display: "flex", gap: "4px", marginTop: "4px" }}>
									<input
										type="text"
										value={newWorktreeBranch}
										onChange={e => setNewWorktreeBranch(e.target.value)}
										placeholder="New worktree branch..."
										style={{
											flex: 1,
											padding: "4px 7px",
											borderRadius: "5px",
											border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
											backgroundColor: "var(--color-surface, #1e1e20)",
											color: "var(--color-text-default)",
											fontSize: "11.5px",
										}}
									/>
									<button
										type="button"
										onClick={() => void handleCreateWorktree()}
										style={{
											padding: "4px 8px",
											borderRadius: "5px",
											border: "none",
											backgroundColor: "#339cff",
											color: "#ffffff",
											fontSize: "11.5px",
											cursor: "pointer",
										}}
									>
										+ Worktree
									</button>
								</div>
							</div>
						)}
					</div>
				</div>

				{/* Right Toolbar Controls: Stage Filter, Unified vs Side-by-Side, Refresh */}
				<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
					{/* Staged / Unstaged filter */}
					<div
						style={{
							display: "inline-flex",
							padding: "2px",
							borderRadius: "7px",
							backgroundColor: "var(--color-surface, #1e1e20)",
							border: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
						}}
					>
						{(["all", "unstaged", "staged"] as const).map(f => (
							<button
								key={f}
								type="button"
								onClick={() => setStageFilter(f)}
								style={{
									padding: "3px 8px",
									borderRadius: "5px",
									border: "none",
									backgroundColor:
										stageFilter === f ? "var(--color-surface-elevated-secondary, #323235)" : "transparent",
									color: stageFilter === f ? "var(--color-text-default)" : "var(--color-text-tertiary)",
									fontSize: "11.5px",
									cursor: "pointer",
									textTransform: "capitalize",
								}}
							>
								{f}
							</button>
						))}
					</div>

					{/* Unified vs Side-by-Side toggle */}
					<div
						style={{
							display: "inline-flex",
							padding: "2px",
							borderRadius: "7px",
							backgroundColor: "var(--color-surface, #1e1e20)",
							border: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
						}}
					>
						<button
							type="button"
							onClick={() => setViewMode("unified")}
							style={{
								padding: "3px 8px",
								borderRadius: "5px",
								border: "none",
								backgroundColor:
									viewMode === "unified" ? "var(--color-surface-elevated-secondary, #323235)" : "transparent",
								color: viewMode === "unified" ? "var(--color-text-default)" : "var(--color-text-tertiary)",
								fontSize: "11.5px",
								cursor: "pointer",
							}}
						>
							Unified
						</button>
						<button
							type="button"
							onClick={() => setViewMode("split")}
							style={{
								padding: "3px 8px",
								borderRadius: "5px",
								border: "none",
								backgroundColor:
									viewMode === "split" ? "var(--color-surface-elevated-secondary, #323235)" : "transparent",
								color: viewMode === "split" ? "var(--color-text-default)" : "var(--color-text-tertiary)",
								fontSize: "11.5px",
								cursor: "pointer",
							}}
						>
							Side-by-Side
						</button>
					</div>

					<button
						type="button"
						onClick={() => void refreshAll()}
						disabled={loading}
						style={{
							padding: "4px 10px",
							borderRadius: "6px",
							border: "1px solid var(--color-border, rgba(255,255,255,0.14))",
							backgroundColor: "var(--color-surface, #1e1e20)",
							color: "var(--color-text-default, #f3f3f3)",
							fontSize: "12px",
							cursor: "pointer",
						}}
					>
						{loading ? "Refreshing..." : "↻ Refresh"}
					</button>
				</div>
			</div>

			{/* Commit Bar */}
			<div
				style={{
					display: "flex",
					alignItems: "center",
					gap: "8px",
					padding: "8px 12px",
					borderBottom: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
					backgroundColor: "var(--color-surface, #1e1e20)",
				}}
			>
				<input
					type="text"
					value={commitMessage}
					onChange={e => setCommitMessage(e.target.value)}
					placeholder="Commit message..."
					style={{
						flex: 1,
						padding: "6px 10px",
						borderRadius: "7px",
						border: "1px solid var(--color-border, rgba(255,255,255,0.15))",
						backgroundColor: "var(--color-surface-elevated, #28282b)",
						color: "var(--color-text-default, #f3f3f3)",
						fontSize: "12.5px",
					}}
				/>
				<button
					type="button"
					disabled={commitBusy || !commitMessage.trim()}
					onClick={() => void handleCommit(false)}
					style={{
						padding: "6px 12px",
						borderRadius: "7px",
						border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
						backgroundColor: "var(--color-surface-elevated, #28282b)",
						color: "var(--color-text-default, #f3f3f3)",
						fontSize: "12px",
						fontWeight: 500,
						cursor: commitBusy || !commitMessage.trim() ? "not-allowed" : "pointer",
						opacity: commitBusy || !commitMessage.trim() ? 0.5 : 1,
					}}
				>
					Commit
				</button>
				<button
					type="button"
					disabled={commitBusy || !commitMessage.trim()}
					onClick={() => void handleCommit(true)}
					style={{
						padding: "6px 12px",
						borderRadius: "7px",
						border: "none",
						backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
						color: "#ffffff",
						fontSize: "12px",
						fontWeight: 500,
						cursor: commitBusy || !commitMessage.trim() ? "not-allowed" : "pointer",
						opacity: commitBusy || !commitMessage.trim() ? 0.5 : 1,
					}}
				>
					Commit & Push
				</button>
			</div>

			{/* Annotations Summary Bar */}
			{annotations.length > 0 && (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						padding: "7px 12px",
						backgroundColor: "rgba(16, 163, 127, 0.12)",
						borderBottom: "1px solid rgba(16, 163, 127, 0.3)",
						fontSize: "12.5px",
					}}
				>
					<span style={{ fontWeight: 500 }}>
						💬 {annotations.length} review {annotations.length === 1 ? "comment" : "comments"} anchored to diff
						lines
					</span>
					<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
						<button
							type="button"
							onClick={() => updateAnnotations([])}
							style={{
								padding: "4px 9px",
								borderRadius: "6px",
								border: "1px solid rgba(255,255,255,0.14)",
								background: "transparent",
								color: "var(--color-text-tertiary)",
								fontSize: "11.5px",
								cursor: "pointer",
							}}
						>
							Clear all
						</button>
						<button
							type="button"
							onClick={handleSendAnnotations}
							style={{
								padding: "4px 12px",
								borderRadius: "6px",
								border: "none",
								backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
								color: "#ffffff",
								fontSize: "12px",
								fontWeight: 600,
								cursor: "pointer",
							}}
						>
							Send {annotations.length} review {annotations.length === 1 ? "comment" : "comments"} to chat
						</button>
					</div>
				</div>
			)}

			{statusBanner && (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						padding: "5px 12px",
						backgroundColor: "rgba(51, 156, 255, 0.12)",
						borderBottom: "1px solid rgba(51, 156, 255, 0.25)",
						fontSize: "12px",
					}}
				>
					<span>{statusBanner}</span>
					<button
						type="button"
						onClick={() => setStatusBanner(null)}
						style={{ background: "transparent", border: "none", color: "inherit", cursor: "pointer" }}
					>
						✕
					</button>
				</div>
			)}

			{/* Main Workbench Split: Left File List + Center Diff Viewer */}
			<div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
				{/* Left File List */}
				<div
					style={{
						width: "260px",
						flexShrink: 0,
						borderRight: "1px solid var(--color-border, rgba(255,255,255,0.12))",
						display: "flex",
						flexDirection: "column",
						overflowY: "auto",
						backgroundColor: "var(--color-surface-elevated, #28282b)",
					}}
				>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							padding: "8px 10px",
							borderBottom: "1px solid var(--color-border-subtle, rgba(255,255,255,0.07))",
							fontSize: "11.5px",
							color: "var(--color-text-tertiary, #9e9e9e)",
						}}
					>
						<span>Changed Files ({filteredFiles.length})</span>
						{filteredFiles.length > 0 && (
							<div style={{ display: "flex", gap: "4px" }}>
								<button
									type="button"
									onClick={() =>
										void handleStageAction(
											filteredFiles.map(f => f.path),
											"stage",
										)
									}
									style={{
										background: "transparent",
										border: "none",
										color: "#10b981",
										fontSize: "11px",
										cursor: "pointer",
									}}
								>
									+Stage All
								</button>
							</div>
						)}
					</div>

					{filteredFiles.length === 0 ? (
						<div
							style={{
								padding: "20px 12px",
								fontSize: "12.5px",
								color: "var(--color-text-tertiary)",
								textAlign: "center",
							}}
						>
							Working tree clean
						</div>
					) : (
						filteredFiles.map(file => {
							const isSelected = file.path === selectedPath;
							const badgeLetter =
								file.status === "modified"
									? "M"
									: file.status === "added"
										? "A"
										: file.status === "deleted"
											? "D"
											: file.status === "untracked"
												? "U"
												: file.status === "renamed"
													? "R"
													: "C";
							const badgeColor =
								badgeLetter === "A" || badgeLetter === "U"
									? "var(--color-codex-git-added, #10b981)"
									: badgeLetter === "D"
										? "var(--color-codex-git-deleted, #ef4444)"
										: "var(--color-codex-git-modified, #f59e0b)";

							return (
								<div
									key={`${file.path}-${file.staged ? "s" : "u"}`}
									onClick={() => setSelectedPath(file.path)}
									style={{
										display: "flex",
										flexDirection: "column",
										gap: "4px",
										padding: "8px 10px",
										cursor: "pointer",
										borderBottom: "1px solid var(--color-border-subtle, rgba(255,255,255,0.05))",
										backgroundColor: isSelected
											? "var(--color-surface-elevated-secondary, #323235)"
											: "transparent",
									}}
								>
									<div
										style={{
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											gap: "6px",
										}}
									>
										<div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
											<span
												style={{
													fontFamily: "var(--font-mono)",
													fontSize: "11px",
													fontWeight: 700,
													color: badgeColor,
													width: "14px",
													flexShrink: 0,
												}}
											>
												{badgeLetter}
											</span>
											<span
												title={file.path}
												style={{
													fontSize: "12.5px",
													overflow: "hidden",
													textOverflow: "ellipsis",
													whiteSpace: "nowrap",
												}}
											>
												{file.path}
											</span>
										</div>

										<div
											style={{
												display: "flex",
												alignItems: "center",
												gap: "4px",
												fontSize: "11px",
												fontFamily: "var(--font-mono)",
												flexShrink: 0,
											}}
										>
											{file.added !== undefined && file.added > 0 && (
												<span style={{ color: "#10b981" }}>+{file.added}</span>
											)}
											{file.deleted !== undefined && file.deleted > 0 && (
												<span style={{ color: "#ef4444" }}>-{file.deleted}</span>
											)}
										</div>
									</div>

									{/* Per-file Stage / Unstage / Discard controls */}
									<div
										style={{
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											gap: "4px",
										}}
										onClick={e => e.stopPropagation()}
									>
										<span style={{ fontSize: "10.5px", color: "var(--color-text-tertiary)" }}>
											{file.staged ? "Staged" : "Unstaged"}
										</span>
										<div style={{ display: "flex", gap: "4px" }}>
											{file.staged ? (
												<button
													type="button"
													onClick={() => void handleStageAction([file.path], "unstage")}
													style={{
														padding: "1px 6px",
														borderRadius: "4px",
														border: "1px solid var(--color-border, rgba(255,255,255,0.14))",
														background: "transparent",
														color: "var(--color-text-default)",
														fontSize: "10.5px",
														cursor: "pointer",
													}}
												>
													Unstage
												</button>
											) : (
												<button
													type="button"
													onClick={() => void handleStageAction([file.path], "stage")}
													style={{
														padding: "1px 6px",
														borderRadius: "4px",
														border: "1px solid rgba(16, 185, 129, 0.35)",
														background: "rgba(16, 185, 129, 0.1)",
														color: "#10b981",
														fontSize: "10.5px",
														cursor: "pointer",
													}}
												>
													Stage
												</button>
											)}
											<button
												type="button"
												onClick={() => void handleStageAction([file.path], "discard")}
												style={{
													padding: "1px 6px",
													borderRadius: "4px",
													border: "1px solid rgba(239, 68, 68, 0.35)",
													background: "rgba(239, 68, 68, 0.1)",
													color: "#f87171",
													fontSize: "10.5px",
													cursor: "pointer",
												}}
											>
												Discard
											</button>
										</div>
									</div>
								</div>
							);
						})
					)}
				</div>

				{/* Center Diff Viewer */}
				<div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
					{activeDiffPayload ? (
						<>
							<div
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									padding: "8px 14px",
									borderBottom: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
									backgroundColor: "rgba(255,255,255,0.02)",
									fontFamily: "var(--font-mono)",
									fontSize: "12.5px",
								}}
							>
								<span>{activeDiffPayload.path}</span>
								<div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
									<span style={{ color: "#10b981" }}>+{computedDiff.added}</span>
									<span style={{ color: "#ef4444" }}>-{computedDiff.deleted}</span>
									<span
										style={{
											fontSize: "11px",
											color: "var(--color-text-tertiary)",
											fontFamily: "var(--font-sans)",
										}}
									>
										Click + on any line gutter to add a review comment
									</span>
								</div>
							</div>

							<div
								style={{
									flex: 1,
									overflowY: "auto",
									fontFamily: "var(--font-mono)",
									fontSize: "var(--diffs-font-size, 12.5px)",
									lineHeight: "var(--diffs-line-height, 21px)",
								}}
							>
								{viewMode === "unified"
									? computedDiff.lines.map((dl, idx) => {
											const lineNum = dl.newLine ?? dl.oldLine ?? idx + 1;
											const side: "old" | "new" = dl.type === "del" ? "old" : "new";
											const lineAnnotations = annotations.filter(
												a => a.path === activeDiffPayload.path && a.line === lineNum && a.side === side,
											);
											const isEditingThisLine =
												activeEditorTarget?.path === activeDiffPayload.path &&
												activeEditorTarget?.line === lineNum &&
												activeEditorTarget?.side === side;

											return (
												<React.Fragment key={idx}>
													<div
														style={{
															display: "flex",
															alignItems: "baseline",
															backgroundColor:
																dl.type === "add"
																	? "var(--color-codex-diff-added, rgba(16, 185, 129, 0.2))"
																	: dl.type === "del"
																		? "var(--color-codex-diff-deleted, rgba(239, 68, 68, 0.2))"
																		: "transparent",
														}}
													>
														{/* Gutter + button */}
														<button
															type="button"
															title="Add review comment on this line"
															onClick={() => {
																setActiveEditorTarget({
																	path: activeDiffPayload.path,
																	line: lineNum,
																	side,
																	quote: dl.text,
																});
																setDraftNote("");
															}}
															style={{
																width: "24px",
																flexShrink: 0,
																background: "transparent",
																border: "none",
																color: "#339cff",
																cursor: "pointer",
																fontSize: "13px",
																fontWeight: 700,
																padding: 0,
																userSelect: "none",
															}}
														>
															+
														</button>
														<span
															style={{
																width: "40px",
																flexShrink: 0,
																textAlign: "right",
																paddingRight: "8px",
																color: "var(--color-text-tertiary, #6e6e73)",
																userSelect: "none",
																fontSize: "11px",
															}}
														>
															{dl.oldLine ?? ""}
														</span>
														<span
															style={{
																width: "40px",
																flexShrink: 0,
																textAlign: "right",
																paddingRight: "8px",
																color: "var(--color-text-tertiary, #6e6e73)",
																userSelect: "none",
																fontSize: "11px",
															}}
														>
															{dl.newLine ?? ""}
														</span>
														<span
															style={{
																width: "18px",
																flexShrink: 0,
																userSelect: "none",
																color:
																	dl.type === "add"
																		? "#10b981"
																		: dl.type === "del"
																			? "#ef4444"
																			: "var(--color-text-tertiary)",
															}}
														>
															{dl.type === "add" ? "+" : dl.type === "del" ? "-" : " "}
														</span>
														<span
															style={{
																flex: 1,
																whiteSpace: "pre-wrap",
																wordBreak: "break-all",
																paddingRight: "12px",
															}}
														>
															{dl.text || "\u00a0"}
														</span>
													</div>

													{/* Pinned Annotations on this line */}
													{lineAnnotations.map(ann => (
														<div
															key={ann.id}
															style={{
																margin: "6px 16px 6px 80px",
																padding: "8px 12px",
																borderRadius: "8px",
																border: "1px solid rgba(16, 163, 127, 0.4)",
																backgroundColor: "var(--color-surface-elevated, #28282b)",
																fontFamily: "var(--font-sans)",
																fontSize: "12.5px",
																display: "flex",
																alignItems: "center",
																justifyContent: "space-between",
																gap: "10px",
															}}
														>
															<div>
																<div style={{ fontSize: "11px", color: "#10b981", fontWeight: 600 }}>
																	Line {ann.line} ({ann.side})
																</div>
																<div>{ann.note}</div>
															</div>
															<button
																type="button"
																onClick={() => handleDeleteAnnotation(ann.id)}
																style={{
																	background: "transparent",
																	border: "none",
																	color: "#f87171",
																	fontSize: "11.5px",
																	cursor: "pointer",
																}}
															>
																Delete
															</button>
														</div>
													))}

													{/* AnnotationCommentEditorCard */}
													{isEditingThisLine && (
														<div
															className="annotation-comment-editor-card"
															style={{
																margin: "8px 16px 8px 80px",
																padding: "10px 12px",
																borderRadius: "10px",
																border: "1px solid rgba(51, 156, 255, 0.45)",
																backgroundColor: "var(--color-surface-elevated, #28282b)",
																fontFamily: "var(--font-sans)",
																display: "flex",
																flexDirection: "column",
																gap: "8px",
															}}
														>
															<div style={{ fontSize: "11.5px", fontWeight: 600, color: "#339cff" }}>
																Add review note on {activeDiffPayload.path}:{lineNum}
															</div>
															<textarea
																value={draftNote}
																onChange={e => setDraftNote(e.target.value)}
																placeholder="Write a review comment for omp..."
																rows={2}
																autoFocus
																style={{
																	width: "100%",
																	padding: "7px 9px",
																	borderRadius: "6px",
																	border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
																	backgroundColor: "var(--color-surface, #1e1e20)",
																	color: "var(--color-text-default, #f3f3f3)",
																	fontSize: "12.5px",
																	fontFamily: "inherit",
																}}
															/>
															<div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
																<button
																	type="button"
																	onClick={() => setActiveEditorTarget(null)}
																	style={{
																		padding: "4px 10px",
																		borderRadius: "6px",
																		border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
																		background: "transparent",
																		color: "var(--color-text-tertiary)",
																		fontSize: "12px",
																		cursor: "pointer",
																	}}
																>
																	Cancel
																</button>
																<button
																	type="button"
																	onClick={handleSaveAnnotation}
																	style={{
																		padding: "4px 12px",
																		borderRadius: "6px",
																		border: "none",
																		backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
																		color: "#ffffff",
																		fontSize: "12px",
																		fontWeight: 500,
																		cursor: "pointer",
																	}}
																>
																	Add Comment
																</button>
															</div>
														</div>
													)}
												</React.Fragment>
											);
										})
									: /* Side-by-Side Split Diff View */
										splitRows.map((row, rIdx) => (
											<div
												key={rIdx}
												style={{
													display: "grid",
													gridTemplateColumns: "1fr 1fr",
													borderBottom: "1px solid rgba(255,255,255,0.03)",
												}}
											>
												{/* Left (Old) Pane */}
												<div
													style={{
														display: "flex",
														alignItems: "baseline",
														borderRight: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
														backgroundColor:
															row.oldType === "del"
																? "var(--color-codex-diff-deleted, rgba(239, 68, 68, 0.2))"
																: "transparent",
													}}
												>
													{row.oldLine !== undefined ? (
														<button
															type="button"
															onClick={() => {
																setActiveEditorTarget({
																	path: activeDiffPayload.path,
																	line: row.oldLine!,
																	side: "old",
																	quote: row.oldText ?? "",
																});
																setDraftNote("");
															}}
															style={{
																width: "22px",
																background: "transparent",
																border: "none",
																color: "#339cff",
																cursor: "pointer",
															}}
														>
															+
														</button>
													) : (
														<span style={{ width: "22px" }} />
													)}
													<span
														style={{
															width: "36px",
															textAlign: "right",
															paddingRight: "8px",
															color: "var(--color-text-tertiary)",
															fontSize: "11px",
															userSelect: "none",
														}}
													>
														{row.oldLine ?? ""}
													</span>
													<span
														style={{
															flex: 1,
															whiteSpace: "pre-wrap",
															wordBreak: "break-all",
															paddingRight: "8px",
														}}
													>
														{row.oldText ?? ""}
													</span>
												</div>

												{/* Right (New) Pane */}
												<div
													style={{
														display: "flex",
														alignItems: "baseline",
														backgroundColor:
															row.newType === "add"
																? "var(--color-codex-diff-added, rgba(16, 185, 129, 0.2))"
																: "transparent",
													}}
												>
													{row.newLine !== undefined ? (
														<button
															type="button"
															onClick={() => {
																setActiveEditorTarget({
																	path: activeDiffPayload.path,
																	line: row.newLine!,
																	side: "new",
																	quote: row.newText ?? "",
																});
																setDraftNote("");
															}}
															style={{
																width: "22px",
																background: "transparent",
																border: "none",
																color: "#339cff",
																cursor: "pointer",
															}}
														>
															+
														</button>
													) : (
														<span style={{ width: "22px" }} />
													)}
													<span
														style={{
															width: "36px",
															textAlign: "right",
															paddingRight: "8px",
															color: "var(--color-text-tertiary)",
															fontSize: "11px",
															userSelect: "none",
														}}
													>
														{row.newLine ?? ""}
													</span>
													<span
														style={{
															flex: 1,
															whiteSpace: "pre-wrap",
															wordBreak: "break-all",
															paddingRight: "8px",
														}}
													>
														{row.newText ?? ""}
													</span>
												</div>
											</div>
										))}
							</div>
						</>
					) : (
						<div
							style={{
								flex: 1,
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								color: "var(--color-text-tertiary, #9e9e9e)",
								fontSize: "13px",
							}}
						>
							Select a changed file to inspect diffs and add line annotations
						</div>
					)}
				</div>
			</div>
		</div>
	);
}

export default DiffReviewPane;
