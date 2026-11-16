import React, { useEffect, useMemo, useState } from "react";
import type { OmpDocumentBlock, OmpDocumentComment, OmpDocumentPage, UserAttachment } from "../types";
import {
	Check,
	ChevronDown,
	ChevronUp,
	CloseX,
	CommentIcon,
	Copy,
	Folder,
	Pages,
	Plus,
	SendArrowCircle,
	Sparkles,
	Trash,
} from "./Icons";

export interface DocumentPageEditorProps {
	page: OmpDocumentPage;
	onSavePage: (page: OmpDocumentPage) => Promise<void> | void;
	onDeletePage?: (pageId: string) => Promise<void> | void;
	onSendPageToChat: (attachment: UserAttachment, markdownContent: string, promptInstruction?: string) => void;
	/** Vault directory from the desktop bootstrap (desktop-state `knowledgeVaultDir`, else detected). */
	knowledgeVaultDir?: string;
	/** Comment author: the OS user running the desktop (bootstrap `host.userName`). */
	authorName?: string;
}

const BLOCK_TYPE_LABELS: Record<OmpDocumentBlock["type"], string> = {
	h1: "Heading 1",
	h2: "Heading 2",
	h3: "Heading 3",
	paragraph: "Paragraph",
	todo: "Todo Checklist",
	bullet: "Bulleted List",
	code: "Code Block",
	callout: "Callout (💡)",
};

export function blocksToMarkdown(title: string, blocks: OmpDocumentBlock[]): string {
	const lines: string[] = [`# ${title || "Untitled Page"}`, ""];
	for (const block of blocks) {
		switch (block.type) {
			case "h1":
				lines.push(`# ${block.text}`, "");
				break;
			case "h2":
				lines.push(`## ${block.text}`, "");
				break;
			case "h3":
				lines.push(`### ${block.text}`, "");
				break;
			case "todo":
				lines.push(`- [${block.checked ? "x" : " "}] ${block.text}`);
				break;
			case "bullet":
				lines.push(`- ${block.text}`);
				break;
			case "code":
				lines.push("```", block.text, "```", "");
				break;
			case "callout":
				lines.push(`> 💡 ${block.text}`, "");
				break;
			case "paragraph":
			default:
				lines.push(block.text, "");
				break;
		}
	}
	return lines.join("\n").trim() + "\n";
}

export function markdownToBlocks(raw: string): OmpDocumentBlock[] {
	const lines = raw.split(/\r?\n/);
	const blocks: OmpDocumentBlock[] = [];
	let inCodeBlock = false;
	let codeLines: string[] = [];

	const makeId = () => `blk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim().startsWith("```")) {
			if (!inCodeBlock) {
				inCodeBlock = true;
				codeLines = [];
			} else {
				inCodeBlock = false;
				blocks.push({
					id: makeId(),
					type: "code",
					text: codeLines.join("\n"),
				});
			}
			continue;
		}
		if (inCodeBlock) {
			codeLines.push(line);
			continue;
		}
		const trimmed = line.trim();
		if (!trimmed) continue;

		if (trimmed.startsWith("### ")) {
			blocks.push({ id: makeId(), type: "h3", text: trimmed.slice(4) });
		} else if (trimmed.startsWith("## ")) {
			blocks.push({ id: makeId(), type: "h2", text: trimmed.slice(3) });
		} else if (trimmed.startsWith("# ")) {
			blocks.push({ id: makeId(), type: "h1", text: trimmed.slice(2) });
		} else if (/^-\s*\[([ xX])\]\s*(.*)$/.test(trimmed)) {
			const match = trimmed.match(/^-\s*\[([ xX])\]\s*(.*)$/);
			blocks.push({
				id: makeId(),
				type: "todo",
				checked: match?.[1].toLowerCase() === "x",
				text: match?.[2] ?? "",
			});
		} else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
			blocks.push({ id: makeId(), type: "bullet", text: trimmed.slice(2) });
		} else if (trimmed.startsWith(">")) {
			const cleaned = trimmed.replace(/^>\s*(💡\s*)?/, "");
			blocks.push({ id: makeId(), type: "callout", text: cleaned });
		} else {
			blocks.push({ id: makeId(), type: "paragraph", text: line });
		}
	}

	if (inCodeBlock && codeLines.length > 0) {
		blocks.push({
			id: makeId(),
			type: "code",
			text: codeLines.join("\n"),
		});
	}

	if (blocks.length === 0) {
		blocks.push({
			id: makeId(),
			type: "paragraph",
			text: "",
		});
	}

	return blocks;
}

export const DocumentPageEditor: React.FC<DocumentPageEditorProps> = ({
	page,
	onSavePage,
	onDeletePage,
	onSendPageToChat,
	knowledgeVaultDir,
	authorName,
}) => {
	const [title, setTitle] = useState<string>(page.title || "Untitled page");
	const [blocks, setBlocks] = useState<OmpDocumentBlock[]>(
		page.blocks.length > 0
			? page.blocks
			: [
					{
						id: `blk-${Date.now()}-1`,
						type: "h2",
						text: "Overview & Objectives",
					},
					{
						id: `blk-${Date.now()}-2`,
						type: "paragraph",
						text: "Write specifications, architecture notes, or checklists here and send directly to omp over ACP.",
					},
					{
						id: `blk-${Date.now()}-3`,
						type: "todo",
						text: "Review changes and verify acceptance criteria",
						checked: false,
					},
				],
	);
	const [comments, setComments] = useState<OmpDocumentComment[]>(page.comments ?? []);
	const [filePath, setFilePath] = useState<string | undefined>(page.filePath);
	const [rawMarkdownMode, setRawMarkdownMode] = useState<boolean>(false);
	const [rawMarkdownText, setRawMarkdownText] = useState<string>("");
	const [showCommentsSidebar, setShowCommentsSidebar] = useState<boolean>(true);
	const [activeCommentBlockId, setActiveCommentBlockId] = useState<string | undefined>(undefined);
	const [newCommentDraft, setNewCommentDraft] = useState<string>("");
	const [saveStatus, setSaveStatus] = useState<"saved" | "saving" | "dirty">("saved");
	const [vaultNotice, setVaultNotice] = useState<string | null>(null);
	const [copiedMd, setCopiedMd] = useState<boolean>(false);

	useEffect(() => {
		setTitle(page.title || "Untitled page");
		setBlocks(page.blocks.length > 0 ? page.blocks : [{ id: `blk-${Date.now()}`, type: "paragraph", text: "" }]);
		setComments(page.comments ?? []);
		setFilePath(page.filePath);
		setSaveStatus("saved");
	}, [page.id]);

	const compiledMarkdown = useMemo(() => blocksToMarkdown(title, blocks), [title, blocks]);

	const persistPage = async (
		nextTitle = title,
		nextBlocks = blocks,
		nextComments = comments,
		nextFilePath = filePath,
	) => {
		setSaveStatus("saving");
		const updated: OmpDocumentPage = {
			...page,
			title: nextTitle,
			blocks: nextBlocks,
			comments: nextComments,
			filePath: nextFilePath,
			updatedAt: Date.now(),
		};
		await onSavePage(updated);
		setSaveStatus("saved");
	};

	const handleToggleRawMarkdown = () => {
		if (!rawMarkdownMode) {
			setRawMarkdownText(compiledMarkdown);
			setRawMarkdownMode(true);
		} else {
			const parsed = markdownToBlocks(rawMarkdownText);
			setBlocks(parsed);
			setRawMarkdownMode(false);
			void persistPage(title, parsed, comments, filePath);
		}
	};

	const handleUpdateBlock = (blockId: string, patch: Partial<OmpDocumentBlock>) => {
		const next = blocks.map(b => (b.id === blockId ? { ...b, ...patch } : b));
		setBlocks(next);
		setSaveStatus("dirty");
	};

	const handleAddBlockAfter = (afterIndex: number, type: OmpDocumentBlock["type"] = "paragraph") => {
		const newBlock: OmpDocumentBlock = {
			id: `blk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
			type,
			text: "",
			checked: type === "todo" ? false : undefined,
		};
		const next = [...blocks.slice(0, afterIndex + 1), newBlock, ...blocks.slice(afterIndex + 1)];
		setBlocks(next);
		setSaveStatus("dirty");
	};

	const handleMoveBlock = (index: number, direction: -1 | 1) => {
		const targetIndex = index + direction;
		if (targetIndex < 0 || targetIndex >= blocks.length) return;
		const next = [...blocks];
		const [removed] = next.splice(index, 1);
		next.splice(targetIndex, 0, removed);
		setBlocks(next);
		setSaveStatus("dirty");
	};

	const handleDeleteBlock = (blockId: string) => {
		if (blocks.length <= 1) {
			handleUpdateBlock(blockId, { text: "" });
			return;
		}
		const next = blocks.filter(b => b.id !== blockId);
		setBlocks(next);
		setSaveStatus("dirty");
	};

	const handleSaveToKnowledgeVault = async () => {
		const slug =
			(title || "untitled-page")
				.toLowerCase()
				.replace(/[^a-z0-9а-яё]+/gi, "-")
				.replace(/^-+|-+$/g, "") || "untitled-page";
		const targetVaultPath = filePath || (knowledgeVaultDir ? `${knowledgeVaultDir}/${slug}.md` : "");
		if (!targetVaultPath) {
			setVaultNotice("No knowledge vault directory configured");
			setTimeout(() => setVaultNotice(null), 4000);
			return;
		}
		const mdContent = rawMarkdownMode ? rawMarkdownText : compiledMarkdown;
		setFilePath(targetVaultPath);
		await persistPage(title, blocks, comments, targetVaultPath);

		try {
			await window.ompDesktop?.acpExt?.("_omp/files/write", {
				path: targetVaultPath,
				content: mdContent,
			});
			setVaultNotice(`Saved to ${targetVaultPath}`);
		} catch {
			setVaultNotice(`Saved page metadata (${targetVaultPath})`);
		}
		setTimeout(() => setVaultNotice(null), 4000);
	};

	const handleExportMarkdown = async () => {
		const mdContent = rawMarkdownMode ? rawMarkdownText : compiledMarkdown;
		try {
			await navigator.clipboard.writeText(mdContent);
			setCopiedMd(true);
			setTimeout(() => setCopiedMd(false), 2000);
		} catch {
			// Also trigger file download fallback
		}
		const blob = new Blob([mdContent], { type: "text/markdown;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `${(title || "page").replace(/\s+/g, "-").toLowerCase()}.md`;
		a.click();
		URL.revokeObjectURL(url);
	};

	const handleSendToChat = (withCommentsOnly = false) => {
		const mdContent = rawMarkdownMode ? rawMarkdownText : compiledMarkdown;
		const unresolvedComments = comments.filter(c => !c.resolved);
		const commentsDigest =
			unresolvedComments.length > 0
				? `\n\n### Review Comments on Page:\n${unresolvedComments
						.map((c, idx) => {
							const blk = blocks.find(b => b.id === c.blockId);
							const blkRef = blk ? ` (on [${blk.type}] "${blk.text.slice(0, 48)}")` : "";
							return `${idx + 1}. **${c.author}**${blkRef}: ${c.text}`;
						})
						.join("\n")}`
				: "";

		const attachment: UserAttachment = {
			id: `page-${page.id}-${Date.now()}`,
			name: `${title}.md`,
			path: filePath || `local://${page.id}.md`,
			kind: "page",
		};

		const promptInstruction = withCommentsOnly
			? `Please revise the page **${title}** according to these review comments:\n\n\`\`\`markdown\n${mdContent}\n\`\`\`${commentsDigest}`
			: `Attached document page **${title}**:\n\n\`\`\`markdown\n${mdContent}\n\`\`\`${commentsDigest}`;

		onSendPageToChat(attachment, mdContent, promptInstruction);
	};

	const handleAddComment = () => {
		if (!newCommentDraft.trim()) return;
		const nextComment: OmpDocumentComment = {
			id: `cmt-${Date.now()}`,
			blockId: activeCommentBlockId,
			author: authorName?.trim() || "You",
			text: newCommentDraft.trim(),
			createdAt: Date.now(),
			resolved: false,
		};
		const nextComments = [...comments, nextComment];
		setComments(nextComments);
		setNewCommentDraft("");
		void persistPage(title, blocks, nextComments, filePath);
	};

	const handleToggleResolveComment = (commentId: string) => {
		const nextComments = comments.map(c => (c.id === commentId ? { ...c, resolved: !c.resolved } : c));
		setComments(nextComments);
		void persistPage(title, blocks, nextComments, filePath);
	};

	const handleDeleteComment = (commentId: string) => {
		const nextComments = comments.filter(c => c.id !== commentId);
		setComments(nextComments);
		void persistPage(title, blocks, nextComments, filePath);
	};

	return (
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
				backgroundColor: "#171717",
				color: "#dfdfdf",
			}}
		>
			{/* Top Document Action Bar */}
			<div
				style={{
					height: 48,
					minHeight: 48,
					backgroundColor: "#181818",
					borderBottom: "1px solid rgba(255,255,255,0.06)",
					padding: "0 16px",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: 12,
				}}
			>
				{/* Left: Page icon + Editable Title + Save Status */}
				<div style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
					<Pages size={16} className="text-[#9e9e9e] shrink-0" />
					<input
						type="text"
						value={title}
						onChange={e => {
							setTitle(e.target.value);
							setSaveStatus("dirty");
						}}
						onBlur={() => void persistPage(title, blocks, comments, filePath)}
						placeholder="Page title..."
						style={{
							background: "transparent",
							border: "none",
							outline: "none",
							color: "#f3f3f3",
							fontSize: 14,
							fontWeight: 600,
							minWidth: 160,
							flex: 1,
						}}
					/>
					<span
						style={{
							fontSize: 11,
							padding: "2px 8px",
							borderRadius: 9999,
							backgroundColor: saveStatus === "saved" ? "rgba(255,255,255,0.05)" : "rgba(255, 195, 0, 0.14)",
							color: saveStatus === "saved" ? "#8f8f8f" : "#ffd240",
							flexShrink: 0,
						}}
					>
						{saveStatus === "saved" ? "Saved" : saveStatus === "saving" ? "Saving..." : "Unsaved changes"}
					</span>
				</div>

				{/* Right: Save, Knowledge Vault, Raw Markdown Toggle, Export, Comments, Send to Chat */}
				<div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
					{saveStatus === "dirty" && (
						<button
							type="button"
							onClick={() => void persistPage()}
							style={{
								height: 28,
								padding: "0 10px",
								borderRadius: 7,
								border: "1px solid rgba(255,255,255,0.12)",
								backgroundColor: "#262626",
								color: "#f3f3f3",
								fontSize: 11.5,
								cursor: "pointer",
							}}
						>
							Save Now
						</button>
					)}

					<button
						type="button"
						onClick={() => void handleSaveToKnowledgeVault()}
						title="Save page to ~/Documents/Knowledge Markdown Vault"
						style={{
							height: 28,
							padding: "0 10px",
							borderRadius: 7,
							border: "1px solid rgba(255,255,255,0.09)",
							backgroundColor: "#222222",
							color: "#d4d4d4",
							fontSize: 11.5,
							display: "flex",
							alignItems: "center",
							gap: 5,
							cursor: "pointer",
						}}
					>
						<Folder size={13} />
						<span>Save to Knowledge Vault</span>
					</button>

					<button
						type="button"
						onClick={handleToggleRawMarkdown}
						style={{
							height: 28,
							padding: "0 10px",
							borderRadius: 7,
							border: "1px solid rgba(255,255,255,0.09)",
							backgroundColor: rawMarkdownMode ? "#0285ff" : "#222222",
							color: rawMarkdownMode ? "#ffffff" : "#d4d4d4",
							fontSize: 11.5,
							cursor: "pointer",
						}}
					>
						{rawMarkdownMode ? "Blocks View" : "Raw Markdown"}
					</button>

					<button
						type="button"
						onClick={() => void handleExportMarkdown()}
						style={{
							height: 28,
							padding: "0 10px",
							borderRadius: 7,
							border: "1px solid rgba(255,255,255,0.09)",
							backgroundColor: "#222222",
							color: "#d4d4d4",
							fontSize: 11.5,
							display: "flex",
							alignItems: "center",
							gap: 5,
							cursor: "pointer",
						}}
					>
						{copiedMd ? <Check size={13} /> : <Copy size={13} />}
						<span>{copiedMd ? "Copied MD" : "Export MD"}</span>
					</button>

					<button
						type="button"
						onClick={() => setShowCommentsSidebar(v => !v)}
						style={{
							height: 28,
							padding: "0 10px",
							borderRadius: 7,
							border: "1px solid rgba(255,255,255,0.09)",
							backgroundColor: showCommentsSidebar ? "#2c2c2c" : "#222222",
							color: "#e5e5e5",
							fontSize: 11.5,
							display: "flex",
							alignItems: "center",
							gap: 5,
							cursor: "pointer",
						}}
					>
						<CommentIcon size={13} />
						<span>Comments ({comments.filter(c => !c.resolved).length})</span>
					</button>

					<button
						type="button"
						onClick={() => handleSendToChat(false)}
						style={{
							height: 28,
							padding: "0 12px",
							borderRadius: 7,
							border: "none",
							backgroundColor: "#ededed",
							color: "#111111",
							fontSize: 11.5,
							fontWeight: 600,
							display: "flex",
							alignItems: "center",
							gap: 5,
							cursor: "pointer",
						}}
					>
						<SendArrowCircle size={14} />
						<span>Send Page to Chat</span>
					</button>
				</div>
			</div>

			{vaultNotice && (
				<div
					style={{
						padding: "6px 16px",
						backgroundColor: "rgba(4, 184, 76, 0.14)",
						borderBottom: "1px solid rgba(4, 184, 76, 0.25)",
						color: "#66d492",
						fontSize: 12,
					}}
				>
					{vaultNotice}
				</div>
			)}

			{/* Main Split: Canvas Document Area + Right Collapsible Comments Sidebar */}
			<div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
				{/* Left/Center Document Canvas */}
				<div
					style={{
						flex: 1,
						overflowY: "auto",
						padding: "36px 40px 64px 40px",
					}}
				>
					<div style={{ maxWidth: 720, margin: "0 auto" }}>
						{/* Large Editable Document Header */}
						<input
							type="text"
							value={title}
							onChange={e => {
								setTitle(e.target.value);
								setSaveStatus("dirty");
							}}
							onBlur={() => void persistPage(title, blocks, comments, filePath)}
							placeholder="Untitled Page"
							style={{
								width: "100%",
								background: "transparent",
								border: "none",
								outline: "none",
								color: "#ffffff",
								fontSize: 28,
								fontWeight: 650,
								letterSpacing: "-0.4px",
								marginBottom: 8,
							}}
						/>
						{filePath && (
							<div
								style={{
									fontSize: 11.5,
									color: "#767676",
									fontFamily: "var(--font-mono)",
									marginBottom: 20,
								}}
							>
								{filePath}
							</div>
						)}

						{rawMarkdownMode ? (
							<textarea
								value={rawMarkdownText}
								onChange={e => {
									setRawMarkdownText(e.target.value);
									setSaveStatus("dirty");
								}}
								placeholder="# Write Markdown here..."
								style={{
									width: "100%",
									minHeight: 480,
									backgroundColor: "#1d1d1d",
									border: "1px solid rgba(255,255,255,0.08)",
									borderRadius: 12,
									padding: 16,
									color: "#ededed",
									fontFamily: "var(--font-mono)",
									fontSize: 13,
									lineHeight: 1.65,
									outline: "none",
									resize: "vertical",
								}}
							/>
						) : (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								{blocks.map((block, index) => {
									const blockCommentsCount = comments.filter(
										c => c.blockId === block.id && !c.resolved,
									).length;
									const isCommentTarget = activeCommentBlockId === block.id;

									return (
										<div
											key={block.id}
											style={{
												display: "flex",
												alignItems: "flex-start",
												gap: 8,
												padding: "8px 10px",
												borderRadius: 10,
												backgroundColor: isCommentTarget
													? "rgba(2, 133, 255, 0.08)"
													: "rgba(255, 255, 255, 0.015)",
												border: isCommentTarget
													? "1px solid rgba(2, 133, 255, 0.35)"
													: "1px solid rgba(255, 255, 255, 0.04)",
											}}
										>
											{/* Left Block Type Switcher & Reorder Controls */}
											<div
												style={{
													display: "flex",
													flexDirection: "column",
													alignItems: "center",
													gap: 3,
													paddingTop: 2,
													flexShrink: 0,
												}}
											>
												<select
													value={block.type}
													onChange={e =>
														handleUpdateBlock(block.id, {
															type: e.target.value as OmpDocumentBlock["type"],
															checked: e.target.value === "todo" ? Boolean(block.checked) : undefined,
														})
													}
													title="Change block type"
													style={{
														backgroundColor: "#242424",
														color: "#b4b4b4",
														border: "1px solid rgba(255,255,255,0.08)",
														borderRadius: 6,
														fontSize: 10.5,
														padding: "2px 4px",
														outline: "none",
														cursor: "pointer",
													}}
												>
													{(Object.keys(BLOCK_TYPE_LABELS) as Array<OmpDocumentBlock["type"]>).map(
														typeKey => (
															<option key={typeKey} value={typeKey}>
																{BLOCK_TYPE_LABELS[typeKey]}
															</option>
														),
													)}
												</select>

												<div style={{ display: "flex", alignItems: "center", gap: 2 }}>
													<button
														type="button"
														onClick={() => handleMoveBlock(index, -1)}
														disabled={index === 0}
														title="Move block up"
														style={{
															width: 20,
															height: 20,
															border: "none",
															background: "transparent",
															color: index === 0 ? "#444" : "#8f8f8f",
															cursor: index === 0 ? "default" : "pointer",
															display: "flex",
															alignItems: "center",
															justifyContent: "center",
														}}
													>
														<ChevronUp size={12} />
													</button>
													<button
														type="button"
														onClick={() => handleMoveBlock(index, 1)}
														disabled={index === blocks.length - 1}
														title="Move block down"
														style={{
															width: 20,
															height: 20,
															border: "none",
															background: "transparent",
															color: index === blocks.length - 1 ? "#444" : "#8f8f8f",
															cursor: index === blocks.length - 1 ? "default" : "pointer",
															display: "flex",
															alignItems: "center",
															justifyContent: "center",
														}}
													>
														<ChevronDown size={12} />
													</button>
												</div>
											</div>

											{/* Center Block Content Input */}
											<div style={{ flex: 1, minWidth: 0 }}>
												{block.type === "todo" && (
													<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
														<input
															type="checkbox"
															checked={Boolean(block.checked)}
															onChange={e =>
																handleUpdateBlock(block.id, {
																	checked: e.target.checked,
																})
															}
															style={{
																width: 15,
																height: 15,
																cursor: "pointer",
																accentColor: "#0285ff",
															}}
														/>
														<input
															type="text"
															value={block.text}
															onChange={e => handleUpdateBlock(block.id, { text: e.target.value })}
															onBlur={() => void persistPage()}
															placeholder="To-do item..."
															style={{
																flex: 1,
																background: "transparent",
																border: "none",
																outline: "none",
																color: block.checked ? "#767676" : "#ededed",
																textDecoration: block.checked ? "line-through" : "none",
																fontSize: 14,
															}}
														/>
													</div>
												)}

												{block.type === "bullet" && (
													<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
														<span style={{ color: "#8f8f8f", fontSize: 16 }}>•</span>
														<input
															type="text"
															value={block.text}
															onChange={e => handleUpdateBlock(block.id, { text: e.target.value })}
															onBlur={() => void persistPage()}
															placeholder="List item..."
															style={{
																flex: 1,
																background: "transparent",
																border: "none",
																outline: "none",
																color: "#ededed",
																fontSize: 14,
															}}
														/>
													</div>
												)}

												{(block.type === "h1" || block.type === "h2" || block.type === "h3") && (
													<input
														type="text"
														value={block.text}
														onChange={e => handleUpdateBlock(block.id, { text: e.target.value })}
														onBlur={() => void persistPage()}
														placeholder={BLOCK_TYPE_LABELS[block.type]}
														style={{
															width: "100%",
															background: "transparent",
															border: "none",
															outline: "none",
															color: "#ffffff",
															fontSize: block.type === "h1" ? 22 : block.type === "h2" ? 18 : 15,
															fontWeight: 600,
														}}
													/>
												)}

												{block.type === "callout" && (
													<div
														style={{
															display: "flex",
															alignItems: "flex-start",
															gap: 8,
															padding: "8px 12px",
															borderRadius: 8,
															backgroundColor: "rgba(255, 195, 0, 0.08)",
															borderLeft: "3px solid #ffc300",
														}}
													>
														<span>💡</span>
														<textarea
															value={block.text}
															onChange={e => handleUpdateBlock(block.id, { text: e.target.value })}
															onBlur={() => void persistPage()}
															rows={2}
															placeholder="Callout note..."
															style={{
																flex: 1,
																background: "transparent",
																border: "none",
																outline: "none",
																color: "#f3f3f3",
																fontSize: 13.5,
																resize: "vertical",
															}}
														/>
													</div>
												)}

												{block.type === "code" && (
													<textarea
														value={block.text}
														onChange={e => handleUpdateBlock(block.id, { text: e.target.value })}
														onBlur={() => void persistPage()}
														rows={4}
														placeholder="// Code snippet..."
														style={{
															width: "100%",
															backgroundColor: "#121212",
															border: "1px solid rgba(255,255,255,0.08)",
															borderRadius: 8,
															padding: 10,
															color: "#94f494",
															fontFamily: "var(--font-mono)",
															fontSize: 12.5,
															lineHeight: 1.55,
															outline: "none",
															resize: "vertical",
														}}
													/>
												)}

												{block.type === "paragraph" && (
													<textarea
														value={block.text}
														onChange={e => handleUpdateBlock(block.id, { text: e.target.value })}
														onBlur={() => void persistPage()}
														rows={Math.max(2, Math.min(8, block.text.split("\n").length))}
														placeholder="Type paragraph text..."
														style={{
															width: "100%",
															background: "transparent",
															border: "none",
															outline: "none",
															color: "#dfdfdf",
															fontSize: 14,
															lineHeight: 1.6,
															resize: "vertical",
														}}
													/>
												)}
											</div>

											{/* Right Block Actions: Comment, Add Below, Delete */}
											<div
												style={{
													display: "flex",
													alignItems: "center",
													gap: 4,
													flexShrink: 0,
												}}
											>
												<button
													type="button"
													onClick={() => {
														setActiveCommentBlockId(block.id);
														setShowCommentsSidebar(true);
													}}
													title="Add review comment on this block"
													style={{
														height: 24,
														padding: "0 6px",
														borderRadius: 6,
														border: "none",
														backgroundColor:
															blockCommentsCount > 0 ? "rgba(2,133,255,0.2)" : "transparent",
														color: blockCommentsCount > 0 ? "#66b5ff" : "#8f8f8f",
														fontSize: 11,
														display: "flex",
														alignItems: "center",
														gap: 3,
														cursor: "pointer",
													}}
												>
													<CommentIcon size={12} />
													{blockCommentsCount > 0 && <span>{blockCommentsCount}</span>}
												</button>
												<button
													type="button"
													onClick={() => handleAddBlockAfter(index, "paragraph")}
													title="Insert block below"
													style={{
														width: 24,
														height: 24,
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
													<Plus size={13} />
												</button>
												<button
													type="button"
													onClick={() => handleDeleteBlock(block.id)}
													title="Delete block"
													style={{
														width: 24,
														height: 24,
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
													<Trash size={12} />
												</button>
											</div>
										</div>
									);
								})}

								{/* Bottom '+ Add Block' Quick Palette */}
								<div
									style={{
										display: "flex",
										alignItems: "center",
										flexWrap: "wrap",
										gap: 6,
										marginTop: 8,
										paddingTop: 12,
										borderTop: "1px dashed rgba(255,255,255,0.08)",
									}}
								>
									<span style={{ fontSize: 11.5, color: "#8f8f8f", marginRight: 4 }}>+ Add block:</span>
									{(
										[
											["paragraph", "Paragraph"],
											["h2", "Heading 2"],
											["todo", "Todo Checklist"],
											["bullet", "Bullet"],
											["code", "Code Block"],
											["callout", "Callout 💡"],
										] as Array<[OmpDocumentBlock["type"], string]>
									).map(([bType, label]) => (
										<button
											key={bType}
											type="button"
											onClick={() => handleAddBlockAfter(blocks.length - 1, bType)}
											style={{
												height: 26,
												padding: "0 10px",
												borderRadius: 9999,
												border: "1px solid rgba(255,255,255,0.08)",
												backgroundColor: "#222222",
												color: "#d4d4d4",
												fontSize: 11.5,
												cursor: "pointer",
											}}
										>
											{label}
										</button>
									))}
								</div>
							</div>
						)}
					</div>
				</div>

				{/* Right Collapsible Threaded Comments Sidebar */}
				{showCommentsSidebar && (
					<div
						style={{
							width: 300,
							minWidth: 300,
							backgroundColor: "#1b1b1b",
							borderLeft: "1px solid rgba(255,255,255,0.07)",
							display: "flex",
							flexDirection: "column",
							minHeight: 0,
						}}
					>
						<div
							style={{
								padding: "12px 14px",
								borderBottom: "1px solid rgba(255,255,255,0.06)",
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
							}}
						>
							<div style={{ fontSize: 12.5, fontWeight: 600, color: "#f3f3f3" }}>
								Review Comments ({comments.length})
							</div>
							<button
								type="button"
								onClick={() => setShowCommentsSidebar(false)}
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

						{/* New Comment Composer */}
						<div
							style={{
								padding: 12,
								borderBottom: "1px solid rgba(255,255,255,0.06)",
							}}
						>
							{activeCommentBlockId && (
								<div
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										fontSize: 11,
										color: "#66b5ff",
										marginBottom: 6,
									}}
								>
									<span>Anchored to block #{blocks.findIndex(b => b.id === activeCommentBlockId) + 1}</span>
									<button
										type="button"
										onClick={() => setActiveCommentBlockId(undefined)}
										style={{
											background: "transparent",
											border: "none",
											color: "#8f8f8f",
											fontSize: 10.5,
											cursor: "pointer",
										}}
									>
										Clear anchor
									</button>
								</div>
							)}
							<textarea
								value={newCommentDraft}
								onChange={e => setNewCommentDraft(e.target.value)}
								onKeyDown={e => {
									if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
										e.preventDefault();
										handleAddComment();
									}
								}}
								rows={3}
								placeholder="Add a comment or revision instruction for omp..."
								style={{
									width: "100%",
									backgroundColor: "#141414",
									border: "1px solid rgba(255,255,255,0.09)",
									borderRadius: 8,
									padding: 8,
									color: "#ededed",
									fontSize: 12,
									outline: "none",
									resize: "none",
								}}
							/>
							<div
								style={{
									display: "flex",
									justifyContent: "space-between",
									alignItems: "center",
									marginTop: 8,
									gap: 6,
								}}
							>
								<button
									type="button"
									onClick={handleAddComment}
									style={{
										height: 26,
										padding: "0 10px",
										borderRadius: 6,
										border: "1px solid rgba(255,255,255,0.1)",
										backgroundColor: "#2a2a2a",
										color: "#f3f3f3",
										fontSize: 11.5,
										cursor: "pointer",
									}}
								>
									Add Comment
								</button>
								{comments.some(c => !c.resolved) && (
									<button
										type="button"
										onClick={() => handleSendToChat(true)}
										style={{
											height: 26,
											padding: "0 10px",
											borderRadius: 6,
											border: "none",
											backgroundColor: "#0285ff",
											color: "#ffffff",
											fontSize: 11.5,
											fontWeight: 500,
											display: "flex",
											alignItems: "center",
											gap: 4,
											cursor: "pointer",
										}}
									>
										<Sparkles size={12} />
										<span>Ask omp to revise</span>
									</button>
								)}
							</div>
						</div>

						{/* Comments Thread List */}
						<div style={{ flex: 1, overflowY: "auto", padding: 10 }}>
							{comments.length === 0 ? (
								<div
									style={{
										textAlign: "center",
										padding: "28px 12px",
										color: "#767676",
										fontSize: 12,
									}}
								>
									No comments yet. Click the comment icon on any block to anchor feedback, then send to omp to
									revise the page.
								</div>
							) : (
								<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
									{comments.map(cmt => {
										const blkIdx = blocks.findIndex(b => b.id === cmt.blockId);
										return (
											<div
												key={cmt.id}
												style={{
													padding: 10,
													borderRadius: 8,
													backgroundColor: cmt.resolved ? "#161616" : "#232323",
													border: "1px solid rgba(255,255,255,0.06)",
													opacity: cmt.resolved ? 0.6 : 1,
												}}
											>
												<div
													style={{
														display: "flex",
														alignItems: "center",
														justifyContent: "space-between",
														marginBottom: 4,
													}}
												>
													<span
														style={{
															fontSize: 11.5,
															fontWeight: 600,
															color: "#e5e5e5",
														}}
													>
														{cmt.author}
														{blkIdx >= 0 && (
															<span
																style={{
																	marginLeft: 6,
																	fontSize: 10.5,
																	color: "#66b5ff",
																	fontWeight: 400,
																}}
															>
																Block #{blkIdx + 1}
															</span>
														)}
													</span>
													<div style={{ display: "flex", gap: 4 }}>
														<button
															type="button"
															onClick={() => handleToggleResolveComment(cmt.id)}
															title={cmt.resolved ? "Reopen" : "Resolve"}
															style={{
																border: "none",
																background: "transparent",
																color: cmt.resolved ? "#40c977" : "#8f8f8f",
																cursor: "pointer",
																padding: 2,
															}}
														>
															<Check size={12} />
														</button>
														<button
															type="button"
															onClick={() => handleDeleteComment(cmt.id)}
															title="Delete comment"
															style={{
																border: "none",
																background: "transparent",
																color: "#8f8f8f",
																cursor: "pointer",
																padding: 2,
															}}
														>
															<Trash size={12} />
														</button>
													</div>
												</div>
												<div
													style={{
														fontSize: 12,
														color: "#d4d4d4",
														lineHeight: 1.45,
														whiteSpace: "pre-wrap",
													}}
												>
													{cmt.text}
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{onDeletePage && (
							<div
								style={{
									padding: 10,
									borderTop: "1px solid rgba(255,255,255,0.06)",
									display: "flex",
									justifyContent: "flex-end",
								}}
							>
								<button
									type="button"
									onClick={() => void onDeletePage(page.id)}
									style={{
										height: 26,
										padding: "0 10px",
										borderRadius: 6,
										border: "1px solid rgba(250, 66, 62, 0.3)",
										backgroundColor: "rgba(250, 66, 62, 0.1)",
										color: "#ff8583",
										fontSize: 11.5,
										display: "flex",
										alignItems: "center",
										gap: 5,
										cursor: "pointer",
									}}
								>
									<Trash size={12} />
									<span>Delete Page</span>
								</button>
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
};

export default DocumentPageEditor;
