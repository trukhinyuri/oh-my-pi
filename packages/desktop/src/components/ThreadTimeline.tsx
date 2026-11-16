import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { requireAccepted } from "../multitask-interaction";
import type {
	BackgroundRequestTimelineItem,
	OmpTimelineItem,
	UserTimelineItem,
	AssistantTimelineItem,
	ToolCallTimelineItem,
	ApprovalTimelineItem,
	ElicitationTimelineItem,
	PlanTimelineItem,
	PsiScenarioTimelineItem,
	OmpSubagentInfo,
	ToolDiffBlock,
	ApprovalOption,
	OmpOverlayMode,
} from "../types";
import { AnsiBlock } from "./AnsiBlock";
import {
	areTimelineRowPropsEqual,
	computeUnifiedDiffLines,
	computeTurnDiffSummaryCached,
	createTurnDiffCache,
	derivePlanResolvedChoice,
	derivePsiCardMetrics,
	dispatchPlanApprove,
	dispatchPlanBuildInParallel,
	planDecisionContent,
	dispatchPlanRefine,
	dispatchPsiCommit,
	dispatchPsiNodeUpdate,
	formatNodeCriticality,
	shouldShowPlanCtaButtons,
} from "../lib/timeline-modals-logic";

export { computeUnifiedDiffLines };

export interface ThreadTimelineProps {
	items?: OmpTimelineItem[];
	timeline?: OmpTimelineItem[];
	subagents?: OmpSubagentInfo[];
	isStreaming?: boolean;
	activeCwd?: string;
	sessionId?: string;
	activeOverlays?: OmpOverlayMode[];
	onToggleOverlay?: (overlay: OmpOverlayMode, enabled: boolean) => void;
	onSimulatePsiScenario?: (queryText?: string) => void;
	onUpdatePsiScenario?: (
		scenarioId: string,
		update: {
			nodeId: string;
			updateKind: "hard_observation" | "virtual_evidence" | "jeffrey_soft_evidence" | "atms_toggle";
			observedState?: 0 | 1;
			doValue?: number;
			targetMarginal?: [number, number];
		},
	) => void;
	onCommitPsiScenario?: (scenarioId: string) => void;
	onRespondPermission?: (requestId: string | number, optionId: string) => void;
	onRespondElicitation?: (
		requestId: string | number,
		action: "accept" | "decline" | "cancel",
		content?: Record<string, unknown>,
	) => Promise<void>;
	onStartMultitasking?: (text: string) => Promise<void>;
	onSendPrompt?: (text: string, mode?: "send" | "steer" | "queue") => Promise<void>;
	onForkFromItem?: (itemId: string) => void;
	onEditAndResend?: (itemId: string, newText: string) => void;
	onOpenChangesTab?: (filePath?: string) => void;
	onOpenInPage?: (title: string, content: string, language?: string) => void;
	onInspectSubagent?: (subagent: OmpSubagentInfo) => void;
	/** Opens the child session of a background request shown in this thread. */
	onOpenSession?: (sessionId: string) => void;
	className?: string;
}

function formatDurationMs(ms: number): string {
	if (ms < 1000) {
		return `${Math.max(1, Math.round(ms))}ms`;
	}
	const sec = ms / 1000;
	if (sec < 60) {
		return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
	}
	const mins = Math.floor(sec / 60);
	const remSec = Math.round(sec % 60);
	return `${mins}m ${remSec}s`;
}

function formatToolDynamicTitle(item: ToolCallTimelineItem): string {
	if (item.title && item.title.trim().length > 0 && item.title !== item.name) {
		return item.title;
	}
	const raw = item.rawInput ?? {};
	const cmd = typeof raw.command === "string" ? raw.command : undefined;
	const filePath =
		(typeof raw.path === "string" ? raw.path : undefined) ?? item.locations?.[0]?.path ?? item.diffs?.[0]?.path;

	const verbPast = item.status === "in_progress" ? false : true;
	const lowerName = item.name.toLowerCase();

	if (item.toolKind === "execute" || lowerName === "bash" || lowerName === "terminal") {
		if (cmd) {
			const firstLine = cmd.split("\n")[0]?.trim() ?? "";
			const clipped = firstLine.length > 58 ? `${firstLine.slice(0, 58)}…` : firstLine;
			return `${verbPast ? "Ran" : "Running"} ${clipped}`;
		}
		return `${verbPast ? "Ran" : "Running"} bash command`;
	}
	if (item.toolKind === "edit" || lowerName === "edit" || lowerName === "write") {
		return filePath ? `${verbPast ? "Edited" : "Editing"} ${filePath}` : `${verbPast ? "Edited" : "Editing"} file`;
	}
	if (item.toolKind === "read" || lowerName === "read") {
		return filePath ? `${verbPast ? "Read" : "Reading"} ${filePath}` : `${verbPast ? "Read" : "Reading"} file`;
	}
	if (item.toolKind === "search" || lowerName === "grep" || lowerName === "find" || lowerName === "glob") {
		const pattern =
			(typeof raw.pattern === "string" ? raw.pattern : undefined) ??
			(typeof raw.query === "string" ? raw.query : undefined);
		return pattern
			? `${verbPast ? "Searched" : "Searching"} "${pattern}"`
			: `${verbPast ? "Searched" : "Searching"} workspace`;
	}
	if (item.toolKind === "fetch" || lowerName === "web_search") {
		const query =
			(typeof raw.url === "string" ? raw.url : undefined) ?? (typeof raw.query === "string" ? raw.query : undefined);
		return query
			? `${verbPast ? "Fetched" : "Fetching"} ${query}`
			: `${verbPast ? "Fetched" : "Fetching"} web resource`;
	}
	if (lowerName.includes("task") || lowerName.includes("subagent") || lowerName.includes("agent")) {
		return item.title || `${verbPast ? "Delegated" : "Delegating"} subagent task`;
	}
	return item.title || item.name || "Tool call";
}

function renderToolIcon(toolKind: ToolCallTimelineItem["toolKind"], toolName: string): React.ReactElement {
	const lower = toolName.toLowerCase();
	if (lower.includes("task") || lower.includes("subagent") || lower.includes("agent") || toolKind === "think") {
		// Sparkles / Subagent CPU icon
		return (
			<svg
				width="15"
				height="15"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
				strokeLinecap="round"
				strokeLinejoin="round"
			>
				<path d="M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3z" />
			</svg>
		);
	}
	switch (toolKind) {
		case "execute":
			return (
				<svg
					width="15"
					height="15"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<polyline points="4 17 10 11 4 5" />
					<line x1="12" y1="19" x2="20" y2="19" />
				</svg>
			);
		case "edit":
		case "delete":
		case "move":
			return (
				<svg
					width="15"
					height="15"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
					<path d="M18.375 2.625a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4Z" />
				</svg>
			);
		case "read":
			return (
				<svg
					width="15"
					height="15"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
					<polyline points="14 2 14 8 20 8" />
				</svg>
			);
		case "search":
			return (
				<svg
					width="15"
					height="15"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<circle cx="11" cy="11" r="8" />
					<line x1="21" y1="21" x2="16.65" y2="16.65" />
				</svg>
			);
		case "fetch":
			return (
				<svg
					width="15"
					height="15"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<circle cx="12" cy="12" r="10" />
					<line x1="2" y1="12" x2="22" y2="12" />
					<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
				</svg>
			);
		default:
			return (
				<svg
					width="15"
					height="15"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<rect x="4" y="4" width="16" height="16" rx="2" />
					<rect x="9" y="9" width="6" height="6" />
				</svg>
			);
	}
}

/**
 * Renders inline markdown formatting: `code`, **bold**, *italic*, ~~strike~~, [link](url), @file, $skill.
 */
function renderInlineMarkdown(text: string): React.ReactNode[] {
	if (!text) return [];
	const tokenRegex =
		/(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|\[[^\]]+\]\([^)]+\)|(?:^|\s)@[a-zA-Z0-9_./-]+|(?:^|\s)\$[a-zA-Z0-9_-]+)/g;
	const parts = text.split(tokenRegex);
	return parts.map((part, idx) => {
		if (!part) return null;
		if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
			return (
				<code
					key={idx}
					style={{
						fontFamily: "var(--font-mono)",
						fontSize: "0.9em",
						backgroundColor: "var(--color-surface-elevated-secondary, rgba(128,128,128,0.14))",
						padding: "1.5px 5px",
						borderRadius: "5px",
						border: "1px solid var(--color-border-subtle, rgba(128,128,128,0.12))",
					}}
				>
					{part.slice(1, -1)}
				</code>
			);
		}
		if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
			return <strong key={idx}>{part.slice(2, -2)}</strong>;
		}
		if (part.startsWith("~~") && part.endsWith("~~") && part.length >= 4) {
			return <del key={idx}>{part.slice(2, -2)}</del>;
		}
		if (part.startsWith("*") && part.endsWith("*") && part.length >= 2) {
			return <em key={idx}>{part.slice(1, -1)}</em>;
		}
		if (part.startsWith("[") && part.includes("](") && part.endsWith(")")) {
			const splitIdx = part.indexOf("](");
			const label = part.slice(1, splitIdx);
			const url = part.slice(splitIdx + 2, -1);
			return (
				<a
					key={idx}
					href={url}
					target="_blank"
					rel="noreferrer"
					style={{
						color: "#339cff",
						textDecoration: "underline",
						textUnderlineOffset: "2px",
					}}
				>
					{label}
				</a>
			);
		}
		const trimmed = part.trimStart();
		const leadingSpace = part.slice(0, part.length - trimmed.length);
		if (trimmed.startsWith("@") && trimmed.length > 1) {
			return (
				<React.Fragment key={idx}>
					{leadingSpace}
					<span
						style={{
							display: "inline-flex",
							alignItems: "center",
							gap: "3px",
							padding: "1px 6px",
							borderRadius: "6px",
							fontSize: "12px",
							fontFamily: "var(--font-mono)",
							backgroundColor: "rgba(51, 156, 255, 0.14)",
							color: "#339cff",
							border: "1px solid rgba(51, 156, 255, 0.28)",
						}}
					>
						{trimmed}
					</span>
				</React.Fragment>
			);
		}
		if (trimmed.startsWith("$") && trimmed.length > 1) {
			return (
				<React.Fragment key={idx}>
					{leadingSpace}
					<span
						style={{
							display: "inline-flex",
							alignItems: "center",
							gap: "3px",
							padding: "1px 6px",
							borderRadius: "6px",
							fontSize: "12px",
							fontFamily: "var(--font-mono)",
							backgroundColor: "rgba(16, 163, 127, 0.14)",
							color: "var(--codex-theme-accent-color, #10a37f)",
							border: "1px solid rgba(16, 163, 127, 0.3)",
						}}
					>
						{trimmed}
					</span>
				</React.Fragment>
			);
		}
		return <React.Fragment key={idx}>{part}</React.Fragment>;
	});
}

interface CodeBlockCardProps {
	language: string;
	code: string;
	onOpenInPage?: (title: string, content: string, language?: string) => void;
	onOpenChangesTab?: (filePath?: string) => void;
}

function CodeBlockCard({ language, code, onOpenInPage, onOpenChangesTab }: CodeBlockCardProps): React.ReactElement {
	const [copied, setCopied] = useState(false);

	const handleCopy = useCallback(async () => {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1800);
		} catch {
			// ignore
		}
	}, [code]);

	return (
		<div
			style={{
				margin: "10px 0",
				borderRadius: "var(--radius-lg, 10px)",
				border: "1px solid var(--color-border, rgba(255,255,255,0.12))",
				backgroundColor: "var(--color-codex-terminal-background, #18181b)",
				overflow: "hidden",
			}}
		>
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					padding: "6px 12px",
					backgroundColor: "rgba(255, 255, 255, 0.03)",
					borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
					fontSize: "11.5px",
					color: "var(--color-text-tertiary, #9e9e9e)",
					fontFamily: "var(--font-mono)",
				}}
			>
				<span>{language || "text"}</span>
				<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
					{onOpenInPage && (
						<button
							type="button"
							onClick={() => onOpenInPage(`Snippet (${language || "code"})`, code, language)}
							style={{
								background: "rgba(255,255,255,0.06)",
								color: "var(--color-codex-terminal-foreground, #d4d4d8)",
								border: "1px solid rgba(255,255,255,0.1)",
								borderRadius: "5px",
								padding: "2px 8px",
								fontSize: "11px",
								cursor: "pointer",
							}}
						>
							Open in Page
						</button>
					)}
					{onOpenChangesTab && (language === "diff" || language === "patch") && (
						<button
							type="button"
							onClick={() => onOpenChangesTab()}
							style={{
								background: "rgba(255,255,255,0.06)",
								color: "var(--color-codex-terminal-foreground, #d4d4d8)",
								border: "1px solid rgba(255,255,255,0.1)",
								borderRadius: "5px",
								padding: "2px 8px",
								fontSize: "11px",
								cursor: "pointer",
							}}
						>
							Open in Diff
						</button>
					)}
					<button
						type="button"
						onClick={handleCopy}
						style={{
							background: "rgba(255,255,255,0.06)",
							color: copied
								? "var(--color-codex-terminal-ansi-green, #94f494)"
								: "var(--color-codex-terminal-foreground, #d4d4d8)",
							border: "1px solid rgba(255,255,255,0.1)",
							borderRadius: "5px",
							padding: "2px 8px",
							fontSize: "11px",
							cursor: "pointer",
						}}
					>
						{copied ? "Copied" : "Copy"}
					</button>
				</div>
			</div>
			<pre
				style={{
					margin: 0,
					padding: "12px 14px",
					overflowX: "auto",
					fontFamily: "var(--font-mono)",
					fontSize: "var(--codex-chat-code-font-size, 13px)",
					lineHeight: "1.55",
					color: "var(--color-codex-terminal-foreground, #d4d4d8)",
				}}
			>
				<code>{code}</code>
			</pre>
		</div>
	);
}

interface RichMarkdownProps {
	markdown: string;
	onOpenInPage?: (title: string, content: string, language?: string) => void;
	onOpenChangesTab?: (filePath?: string) => void;
}

export function RichMarkdown({ markdown, onOpenInPage, onOpenChangesTab }: RichMarkdownProps): React.ReactElement {
	const blocks = useMemo(() => {
		const elements: React.ReactNode[] = [];
		const lines = markdown.split("\n");
		let i = 0;

		while (i < lines.length) {
			const line = lines[i] ?? "";

			// Fenced code block
			if (line.trimStart().startsWith("```")) {
				const lang = line.trimStart().slice(3).trim();
				const codeLines: string[] = [];
				i++;
				while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
					codeLines.push(lines[i] ?? "");
					i++;
				}
				i++; // skip closing ```
				elements.push(
					<CodeBlockCard
						key={`code-${i}`}
						language={lang}
						code={codeLines.join("\n")}
						onOpenInPage={onOpenInPage}
						onOpenChangesTab={onOpenChangesTab}
					/>,
				);
				continue;
			}

			// Markdown Table
			if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1] ?? "")) {
				const parseRow = (r: string) =>
					r
						.trim()
						.replace(/^\|/, "")
						.replace(/\|$/, "")
						.split("|")
						.map(c => c.trim());
				const headers = parseRow(line);
				i += 2; // skip header and separator
				const rows: string[][] = [];
				while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
					rows.push(parseRow(lines[i] ?? ""));
					i++;
				}
				elements.push(
					<div key={`table-${i}`} style={{ overflowX: "auto", margin: "10px 0" }}>
						<table
							style={{
								width: "100%",
								borderCollapse: "collapse",
								fontSize: "13px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.12))",
							}}
						>
							<thead>
								<tr style={{ backgroundColor: "var(--color-surface-elevated, rgba(255,255,255,0.04))" }}>
									{headers.map((h, hIdx) => (
										<th
											key={hIdx}
											style={{
												textAlign: "left",
												padding: "7px 10px",
												borderBottom: "1px solid var(--color-border, rgba(255,255,255,0.12))",
												fontWeight: 600,
											}}
										>
											{renderInlineMarkdown(h)}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{rows.map((row, rIdx) => (
									<tr
										key={rIdx}
										style={{ borderBottom: "1px solid var(--color-border-subtle, rgba(255,255,255,0.06))" }}
									>
										{row.map((cell, cIdx) => (
											<td key={cIdx} style={{ padding: "6px 10px" }}>
												{renderInlineMarkdown(cell)}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
					</div>,
				);
				continue;
			}

			// Headings
			const headingMatch = /^(#{1,4})\s+(.*)$/.exec(line);
			if (headingMatch) {
				const level = headingMatch[1]?.length ?? 1;
				const content = headingMatch[2] ?? "";
				const fontSizes: Record<number, string> = {
					1: "19px",
					2: "16.5px",
					3: "15px",
					4: "14px",
				};
				elements.push(
					<div
						key={`h-${i}`}
						style={{
							fontSize: fontSizes[level] ?? "15px",
							fontWeight: 600,
							margin: "14px 0 6px 0",
							lineHeight: 1.35,
						}}
					>
						{renderInlineMarkdown(content)}
					</div>,
				);
				i++;
				continue;
			}

			// Blockquote
			if (line.trimStart().startsWith(">")) {
				const quoteLines: string[] = [];
				while (i < lines.length && (lines[i] ?? "").trimStart().startsWith(">")) {
					quoteLines.push((lines[i] ?? "").trimStart().replace(/^>\s?/, ""));
					i++;
				}
				elements.push(
					<blockquote
						key={`quote-${i}`}
						style={{
							margin: "8px 0",
							padding: "6px 12px",
							borderLeft: "3px solid var(--codex-theme-accent-color, #10a37f)",
							backgroundColor: "var(--color-surface-elevated, rgba(255,255,255,0.03))",
							borderRadius: "0 6px 6px 0",
							color: "var(--color-text-tertiary, #a1a1aa)",
						}}
					>
						{quoteLines.map((ql, qIdx) => (
							<div key={qIdx}>{renderInlineMarkdown(ql)}</div>
						))}
					</blockquote>,
				);
				continue;
			}

			// Unordered / Ordered List
			if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
				const listItems: string[] = [];
				const isOrdered = /^\s*\d+\.\s+/.test(line);
				while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i] ?? "")) {
					listItems.push((lines[i] ?? "").replace(/^\s*([-*+]|\d+\.)\s+/, ""));
					i++;
				}
				const ListTag = isOrdered ? "ol" : "ul";
				elements.push(
					<ListTag
						key={`list-${i}`}
						style={{
							margin: "6px 0",
							paddingLeft: "22px",
							display: "flex",
							flexDirection: "column",
							gap: "4px",
						}}
					>
						{listItems.map((li, lIdx) => (
							<li key={lIdx} style={{ lineHeight: "1.55" }}>
								{renderInlineMarkdown(li)}
							</li>
						))}
					</ListTag>,
				);
				continue;
			}

			// Empty line
			if (line.trim() === "") {
				i++;
				continue;
			}

			// Standard paragraph
			elements.push(
				<p key={`p-${i}`} style={{ margin: "6px 0", lineHeight: "1.6" }}>
					{renderInlineMarkdown(line)}
				</p>,
			);
			i++;
		}

		return elements;
	}, [markdown, onOpenInPage, onOpenChangesTab]);

	return (
		<div
			style={{
				fontSize: "var(--codex-chat-font-size, 14px)",
				color: "var(--color-text-default, #f3f3f3)",
				wordBreak: "break-word",
			}}
		>
			{blocks}
		</div>
	);
}

interface UserMessageRowProps {
	item: UserTimelineItem;
	onForkFromItem?: (itemId: string) => void;
	onEditAndResend?: (itemId: string, newText: string) => void;
	onStartMultitasking?: (text: string) => Promise<void>;
}

const UserMessageRow = React.memo(function UserMessageRow({
	item,
	onForkFromItem,
	onEditAndResend,
	onStartMultitasking,
}: UserMessageRowProps): React.ReactElement {
	const [hovered, setHovered] = useState(false);
	const [copied, setCopied] = useState(false);
	const [isEditing, setIsEditing] = useState(false);
	const [editDraft, setEditDraft] = useState(item.text);
	const [queuePending, setQueuePending] = useState(false);
	const [queueError, setQueueError] = useState("");
	const [queueStarted, setQueueStarted] = useState(false);

	const handleCopy = useCallback(async () => {
		try {
			await navigator.clipboard.writeText(item.text);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1600);
		} catch {
			// ignore
		}
	}, [item.text]);

	const handleSaveEdit = useCallback(() => {
		const trimmed = editDraft.trim();
		if (!trimmed) return;
		setIsEditing(false);
		onEditAndResend?.(item.id, trimmed);
	}, [editDraft, item.id, onEditAndResend]);

	return (
		<div
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			style={{
				display: "flex",
				flexDirection: "column",
				alignItems: "flex-end",
				margin: "12px 0",
				position: "relative",
			}}
		>
			{/* Attachment chips & mentions */}
			{((item.attachments && item.attachments.length > 0) || (item.mentions && item.mentions.length > 0)) && (
				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						gap: "6px",
						marginBottom: "6px",
						justifyContent: "flex-end",
					}}
				>
					{item.attachments?.map(att => (
						<span
							key={att.id}
							style={{
								display: "inline-flex",
								alignItems: "center",
								gap: "6px",
								padding: "4px 10px",
								borderRadius: "9999px",
								fontSize: "12px",
								backgroundColor: "var(--color-surface-elevated, #28282b)",
								border: "1px solid var(--color-border, rgba(255,255,255,0.12))",
								color: "var(--color-text-default, #f3f3f3)",
							}}
						>
							{att.kind === "image" && att.dataUrl ? (
								<img
									src={att.dataUrl}
									alt={att.name}
									style={{ width: "18px", height: "18px", borderRadius: "4px", objectFit: "cover" }}
								/>
							) : (
								<span style={{ opacity: 0.7 }}>
									{att.kind === "diff-note" ? "±" : att.kind === "page" ? "📄" : "📎"}
								</span>
							)}
							<span>{att.name}</span>
						</span>
					))}
					{item.mentions?.map((mention, idx) => {
						const isSkill = mention.startsWith("$");
						return (
							<span
								key={`${mention}-${idx}`}
								style={{
									display: "inline-flex",
									alignItems: "center",
									padding: "3px 8px",
									borderRadius: "6px",
									fontSize: "12px",
									fontFamily: "var(--font-mono)",
									backgroundColor: isSkill ? "rgba(16, 163, 127, 0.15)" : "rgba(51, 156, 255, 0.15)",
									color: isSkill ? "#10a37f" : "#339cff",
									border: isSkill ? "1px solid rgba(16, 163, 127, 0.3)" : "1px solid rgba(51, 156, 255, 0.3)",
								}}
							>
								{mention.startsWith("@") || mention.startsWith("$") ? mention : `@${mention}`}
							</span>
						);
					})}
				</div>
			)}

			{/* Rounded User Bubble */}
			<div
				style={{
					maxWidth: "85%",
					backgroundColor: "var(--color-surface-elevated-secondary, #323235)",
					color: "var(--color-text-default, #f3f3f3)",
					padding: "10px 16px",
					borderRadius: "18px",
					border: "1px solid var(--color-border-subtle, rgba(255,255,255,0.07))",
					fontSize: "var(--codex-chat-font-size, 14px)",
					lineHeight: "1.55",
				}}
			>
				{isEditing ? (
					<div style={{ display: "flex", flexDirection: "column", gap: "8px", minWidth: "320px" }}>
						<textarea
							value={editDraft}
							onChange={e => setEditDraft(e.target.value)}
							rows={3}
							style={{
								width: "100%",
								backgroundColor: "var(--color-surface, #1e1e20)",
								color: "var(--color-text-default, #f3f3f3)",
								border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
								borderRadius: "8px",
								padding: "8px",
								fontSize: "13.5px",
								fontFamily: "inherit",
								resize: "vertical",
							}}
						/>
						<div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
							<button
								type="button"
								onClick={() => {
									setIsEditing(false);
									setEditDraft(item.text);
								}}
								style={{
									padding: "4px 10px",
									borderRadius: "6px",
									border: "1px solid var(--color-border, rgba(255,255,255,0.14))",
									background: "transparent",
									color: "var(--color-text-default)",
									fontSize: "12px",
									cursor: "pointer",
								}}
							>
								Cancel
							</button>
							<button
								type="button"
								onClick={handleSaveEdit}
								style={{
									padding: "4px 12px",
									borderRadius: "6px",
									border: "none",
									background: "var(--codex-theme-accent-color, #10a37f)",
									color: "#ffffff",
									fontSize: "12px",
									fontWeight: 500,
									cursor: "pointer",
								}}
							>
								Resend
							</button>
						</div>
					</div>
				) : (
					<div style={{ whiteSpace: "pre-wrap" }}>{renderInlineMarkdown(item.text)}</div>
				)}
			</div>
			{item.queue === "followUp" && onStartMultitasking && !queueStarted && (
				<div>
					<button
						type="button"
						className="codex-tray-btn"
						disabled={queuePending}
						onClick={async () => {
							setQueuePending(true);
							setQueueError("");
							try {
								await onStartMultitasking(item.text);
								setQueueStarted(true);
							} catch (error) {
								setQueueError(error instanceof Error ? error.message : String(error));
							} finally {
								setQueuePending(false);
							}
						}}
					>
						Start Multitasking
					</button>
					{queueError && (
						<div role="alert" style={{ color: "var(--app-color-accent-red)" }}>
							{queueError}
						</div>
					)}
				</div>
			)}

			{/* Hover Actions: Copy, Fork from here, Edit & Resend */}
			<div
				style={{
					display: "flex",
					alignItems: "center",
					gap: "6px",
					marginTop: "4px",
					opacity: hovered ? 1 : 0,
					pointerEvents: hovered ? "auto" : "none",
					transition: "opacity 0.15s ease",
				}}
			>
				<button
					type="button"
					onClick={handleCopy}
					style={{
						background: "transparent",
						border: "none",
						color: "var(--color-text-tertiary, #9e9e9e)",
						fontSize: "11.5px",
						cursor: "pointer",
						padding: "2px 6px",
						borderRadius: "4px",
					}}
				>
					{copied ? "Copied" : "Copy"}
				</button>
				{onForkFromItem && (
					<button
						type="button"
						onClick={() => onForkFromItem(item.id)}
						style={{
							background: "transparent",
							border: "none",
							color: "var(--color-text-tertiary, #9e9e9e)",
							fontSize: "11.5px",
							cursor: "pointer",
							padding: "2px 6px",
							borderRadius: "4px",
						}}
					>
						Fork from here
					</button>
				)}
				{onEditAndResend && (
					<button
						type="button"
						onClick={() => setIsEditing(true)}
						style={{
							background: "transparent",
							border: "none",
							color: "var(--color-text-tertiary, #9e9e9e)",
							fontSize: "11.5px",
							cursor: "pointer",
							padding: "2px 6px",
							borderRadius: "4px",
						}}
					>
						Edit & Resend
					</button>
				)}
			</div>
		</div>
	);
}, areTimelineRowPropsEqual);

interface AssistantMessageRowProps {
	item: AssistantTimelineItem;
	onOpenInPage?: (title: string, content: string, language?: string) => void;
	onOpenChangesTab?: (filePath?: string) => void;
}

const AssistantMessageRow = React.memo(function AssistantMessageRow({
	item,
	onOpenInPage,
	onOpenChangesTab,
}: AssistantMessageRowProps): React.ReactElement {
	const [thoughtExpanded, setThoughtExpanded] = useState(false);
	const hasThought = Boolean(item.isThinking || (item.thoughtText && item.thoughtText.trim().length > 0));

	const durationSec = item.thoughtDurationMs ? Math.max(1, Math.round(item.thoughtDurationMs / 1000)) : undefined;

	return (
		<div style={{ margin: "12px 0", display: "flex", flexDirection: "column", gap: "8px" }}>
			{hasThought && (
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						alignItems: "flex-start",
					}}
				>
					<button
						type="button"
						onClick={() => setThoughtExpanded(v => !v)}
						style={{
							display: "inline-flex",
							alignItems: "center",
							gap: "6px",
							padding: "4px 10px",
							borderRadius: "9999px",
							backgroundColor: "var(--color-surface-elevated, rgba(255,255,255,0.04))",
							border: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
							color: "var(--color-text-tertiary, #9e9e9e)",
							fontSize: "12.5px",
							fontWeight: 500,
							cursor: "pointer",
						}}
					>
						<svg
							width="12"
							height="12"
							viewBox="0 0 24 24"
							fill="currentColor"
							style={{
								transform: thoughtExpanded ? "rotate(0deg)" : "rotate(-90deg)",
								transition: "transform 0.15s ease",
							}}
						>
							<path d="M4.293 8.293a1 1 0 0 1 1.414 0L12 14.586l6.293-6.293a1 1 0 1 1 1.414 1.414l-7 7a1 1 0 0 1-1.414 0l-7-7a1 1 0 0 1 0-1.414Z" />
						</svg>
						{item.isThinking ? (
							<span className="codex-thinking-shimmer" style={{ color: "var(--color-text-default, #f3f3f3)" }}>
								Thinking...
							</span>
						) : (
							<span>{durationSec ? `Thought for ${durationSec}s` : "Thought"}</span>
						)}
					</button>

					{thoughtExpanded && item.thoughtText && (
						<div
							style={{
								marginTop: "6px",
								padding: "10px 14px",
								borderLeft: "2px solid var(--color-border, rgba(255,255,255,0.16))",
								backgroundColor: "var(--color-surface-elevated, rgba(255,255,255,0.02))",
								borderRadius: "0 8px 8px 0",
								fontSize: "12.5px",
								lineHeight: "1.55",
								color: "var(--color-text-tertiary, #9e9e9e)",
								whiteSpace: "pre-wrap",
								maxWidth: "100%",
							}}
						>
							{item.thoughtText}
						</div>
					)}
				</div>
			)}

			{item.text && (
				<RichMarkdown markdown={item.text} onOpenInPage={onOpenInPage} onOpenChangesTab={onOpenChangesTab} />
			)}
		</div>
	);
}, areTimelineRowPropsEqual);

interface ToolCallActivityRowProps {
	item: ToolCallTimelineItem;
	onOpenChangesTab?: (filePath?: string) => void;
}

const ToolCallActivityRow = React.memo(function ToolCallActivityRow({
	item,
	onOpenChangesTab,
}: ToolCallActivityRowProps): React.ReactElement {
	const [expanded, setExpanded] = useState(item.status === "failed");
	const title = useMemo(() => formatToolDynamicTitle(item), [item]);
	const durationText = useMemo(() => {
		if (item.completedAt && item.startedAt) {
			return formatDurationMs(Math.max(1, item.completedAt - item.startedAt));
		}
		return null;
	}, [item.completedAt, item.startedAt]);

	const commandStr =
		typeof item.rawInput?.command === "string"
			? item.rawInput.command
			: typeof item.rawInput?.query === "string"
				? item.rawInput.query
				: typeof item.rawInput?.pattern === "string"
					? item.rawInput.pattern
					: undefined;

	return (
		<div
			className="agent-activity-item"
			style={{
				margin: "6px 0",
				borderRadius: "var(--radius-lg, 10px)",
				border: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
				backgroundColor: "var(--color-surface-elevated, rgba(255,255,255,0.025))",
				overflow: "hidden",
			}}
		>
			<button
				type="button"
				onClick={() => setExpanded(v => !v)}
				style={{
					width: "100%",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "10px",
					padding: "7px 12px",
					background: "transparent",
					border: "none",
					color: "var(--color-text-default, #f3f3f3)",
					cursor: "pointer",
					textAlign: "left",
					fontSize: "13px",
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: 1 }}>
					<span style={{ color: "var(--color-text-tertiary, #9e9e9e)", display: "inline-flex", flexShrink: 0 }}>
						{renderToolIcon(item.toolKind, item.name)}
					</span>
					<span
						style={{
							fontWeight: 500,
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
							fontFamily: item.toolKind === "execute" ? "var(--font-mono)" : "inherit",
							fontSize: item.toolKind === "execute" ? "12.5px" : "13px",
						}}
					>
						{title}
					</span>
				</div>

				<div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
					{durationText && (
						<span
							style={{
								fontSize: "11.5px",
								color: "var(--color-text-tertiary, #9e9e9e)",
								fontFamily: "var(--font-mono)",
							}}
						>
							{durationText}
						</span>
					)}
					{item.status === "in_progress" && (
						<span
							title="Running"
							style={{
								width: "12px",
								height: "12px",
								borderRadius: "50%",
								border: "2px solid rgba(51, 156, 255, 0.3)",
								borderTopColor: "#339cff",
								display: "inline-block",
								animation: "spin 0.8s linear infinite",
							}}
						/>
					)}
					{item.status === "completed" && (
						<span title="Completed" style={{ color: "#10b981", display: "inline-flex" }}>
							<svg
								width="14"
								height="14"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2.5"
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								<polyline points="20 6 9 17 4 12" />
							</svg>
						</span>
					)}
					{item.status === "failed" && (
						<span title="Failed" style={{ color: "#ef4444", display: "inline-flex" }}>
							<svg
								width="14"
								height="14"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2.5"
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								<line x1="18" y1="6" x2="6" y2="18" />
								<line x1="6" y1="6" x2="18" y2="18" />
							</svg>
						</span>
					)}
					<svg
						width="14"
						height="14"
						viewBox="0 0 24 24"
						fill="currentColor"
						style={{
							color: "var(--color-text-tertiary, #9e9e9e)",
							transform: expanded ? "rotate(0deg)" : "rotate(-90deg)",
							transition: "transform 0.15s ease",
						}}
					>
						<path d="M4.293 8.293a1 1 0 0 1 1.414 0L12 14.586l6.293-6.293a1 1 0 1 1 1.414 1.414l-7 7a1 1 0 0 1-1.414 0l-7-7a1 1 0 0 1 0-1.414Z" />
					</svg>
				</div>
			</button>

			{expanded && (
				<div
					style={{
						padding: "10px 12px",
						borderTop: "1px solid var(--color-border-subtle, rgba(255,255,255,0.07))",
						display: "flex",
						flexDirection: "column",
						gap: "10px",
					}}
				>
					{commandStr && (
						<div
							style={{
								fontFamily: "var(--font-mono)",
								fontSize: "12px",
								padding: "6px 10px",
								borderRadius: "6px",
								backgroundColor: "rgba(0,0,0,0.25)",
								color: "var(--color-codex-terminal-foreground, #d4d4d8)",
								whiteSpace: "pre-wrap",
								wordBreak: "break-all",
							}}
						>
							<span style={{ color: "var(--color-text-tertiary, #9e9e9e)", userSelect: "none" }}>$ </span>
							{commandStr}
						</div>
					)}

					{item.rawInput && !commandStr && Object.keys(item.rawInput).length > 0 && (
						<pre
							style={{
								margin: 0,
								fontFamily: "var(--font-mono)",
								fontSize: "11.5px",
								padding: "6px 10px",
								borderRadius: "6px",
								backgroundColor: "rgba(0,0,0,0.2)",
								color: "var(--color-text-tertiary, #9e9e9e)",
								overflowX: "auto",
							}}
						>
							{JSON.stringify(item.rawInput, null, 2)}
						</pre>
					)}

					{item.diffs && item.diffs.length > 0 && (
						<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
							{item.diffs.map((diffBlock: ToolDiffBlock, dIdx: number) => {
								const computed = computeUnifiedDiffLines(diffBlock.oldText, diffBlock.newText);
								return (
									<div
										key={`${diffBlock.path}-${dIdx}`}
										style={{
											borderRadius: "8px",
											border: "1px solid var(--color-border, rgba(255,255,255,0.12))",
											overflow: "hidden",
										}}
									>
										<div
											style={{
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												padding: "5px 10px",
												backgroundColor: "rgba(255,255,255,0.03)",
												borderBottom: "1px solid var(--color-border-subtle, rgba(255,255,255,0.07))",
												fontSize: "12px",
												fontFamily: "var(--font-mono)",
											}}
										>
											<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
												<span>{diffBlock.path}</span>
												<span style={{ color: "var(--color-codex-git-added, #10b981)" }}>
													+{computed.added}
												</span>
												<span style={{ color: "var(--color-codex-git-deleted, #ef4444)" }}>
													-{computed.deleted}
												</span>
											</div>
											{onOpenChangesTab && (
												<button
													type="button"
													onClick={() => onOpenChangesTab(diffBlock.path)}
													style={{
														background: "rgba(255,255,255,0.07)",
														color: "var(--color-text-default, #f3f3f3)",
														border: "1px solid var(--color-border-subtle, rgba(255,255,255,0.12))",
														borderRadius: "5px",
														padding: "2px 8px",
														fontSize: "11px",
														cursor: "pointer",
													}}
												>
													Open in Changes
												</button>
											)}
										</div>
										<div
											style={{
												maxHeight: "240px",
												overflowY: "auto",
												fontFamily: "var(--font-mono)",
												fontSize: "12px",
												lineHeight: "20px",
											}}
										>
											{computed.lines.slice(0, 120).map((dl, lIdx) => (
												<div
													key={lIdx}
													style={{
														display: "flex",
														padding: "0 10px",
														backgroundColor:
															dl.type === "add"
																? "var(--color-codex-diff-added, rgba(16, 185, 129, 0.2))"
																: dl.type === "del"
																	? "var(--color-codex-diff-deleted, rgba(239, 68, 68, 0.2))"
																	: "transparent",
													}}
												>
													<span
														style={{
															width: "22px",
															flexShrink: 0,
															userSelect: "none",
															color:
																dl.type === "add"
																	? "#10b981"
																	: dl.type === "del"
																		? "#ef4444"
																		: "var(--color-text-tertiary, #6e6e73)",
														}}
													>
														{dl.type === "add" ? "+" : dl.type === "del" ? "-" : " "}
													</span>
													<span style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{dl.text}</span>
												</div>
											))}
										</div>
									</div>
								);
							})}
						</div>
					)}

					{item.outputText && item.outputText.trim().length > 0 && (
						<AnsiBlock text={item.outputText} maxHeight={260} title="Output" />
					)}
				</div>
			)}
		</div>
	);
}, areTimelineRowPropsEqual);

interface ApprovalRequestCardProps {
	item: ApprovalTimelineItem;
	onRespondPermission: (requestId: string | number, optionId: string) => void;
}

const ApprovalRequestCard = React.memo(function ApprovalRequestCard({
	item,
	onRespondPermission,
}: ApprovalRequestCardProps): React.ReactElement {
	const defaultOptions: ApprovalOption[] =
		item.options && item.options.length > 0
			? item.options
			: [
					{ optionId: "allow_once", name: "Approve Once", kind: "allow_once" },
					{ optionId: "allow_always", name: "Always Approve in Session", kind: "allow_always" },
					{ optionId: "reject_once", name: "Decline", kind: "reject_once" },
				];

	return (
		<div
			style={{
				margin: "10px 0",
				padding: "14px 16px",
				borderRadius: "var(--radius-xl, 12px)",
				border: "1px solid rgba(217, 119, 6, 0.45)",
				backgroundColor: "var(--color-warning-subtle, rgba(217, 119, 6, 0.08))",
				display: "flex",
				flexDirection: "column",
				gap: "10px",
			}}
		>
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
				<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
					<span style={{ color: "var(--text-warning, #f59e0b)", display: "inline-flex" }}>
						<svg
							width="18"
							height="18"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
						>
							<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
							<line x1="12" y1="8" x2="12" y2="12" />
							<line x1="12" y1="16" x2="12.01" y2="16" />
						</svg>
					</span>
					<span style={{ fontWeight: 600, fontSize: "13.5px", color: "var(--color-text-default, #f3f3f3)" }}>
						{item.title || "Approval required"}
					</span>
				</div>
				{item.toolName && (
					<span
						style={{
							fontSize: "11px",
							fontFamily: "var(--font-mono)",
							padding: "2px 7px",
							borderRadius: "9999px",
							backgroundColor: "rgba(217, 119, 6, 0.18)",
							color: "#fbbf24",
						}}
					>
						{item.toolName}
					</span>
				)}
			</div>

			{item.command && (
				<div
					style={{
						fontFamily: "var(--font-mono)",
						fontSize: "12.5px",
						padding: "8px 10px",
						borderRadius: "8px",
						backgroundColor: "rgba(0,0,0,0.35)",
						border: "1px solid rgba(255,255,255,0.08)",
						color: "var(--color-codex-terminal-foreground, #d4d4d8)",
						whiteSpace: "pre-wrap",
						wordBreak: "break-all",
					}}
				>
					{item.command}
				</div>
			)}

			{item.cwd && (
				<div style={{ fontSize: "12px", color: "var(--color-text-tertiary, #9e9e9e)" }}>
					Working directory: <code style={{ fontFamily: "var(--font-mono)" }}>{item.cwd}</code>
				</div>
			)}

			{item.resolvedOptionId ? (
				<div
					style={{
						fontSize: "12.5px",
						fontWeight: 500,
						color: item.resolvedOptionId.includes("reject") ? "#ef4444" : "#10b981",
					}}
				>
					Decision recorded:{" "}
					{defaultOptions.find(o => o.optionId === item.resolvedOptionId)?.name ?? item.resolvedOptionId}
				</div>
			) : (
				<div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "2px" }}>
					{defaultOptions.map(opt => {
						const isReject = opt.kind.includes("reject") || opt.optionId.includes("reject");
						const isPrimary = opt.kind === "allow_once" || opt.optionId === "allow_once";
						return (
							<button
								key={opt.optionId}
								type="button"
								onClick={() => onRespondPermission(item.requestId, opt.optionId)}
								style={{
									padding: "6px 14px",
									borderRadius: "8px",
									fontSize: "12.5px",
									fontWeight: 500,
									cursor: "pointer",
									border: isPrimary
										? "none"
										: isReject
											? "1px solid rgba(239, 68, 68, 0.4)"
											: "1px solid var(--color-border, rgba(255,255,255,0.16))",
									backgroundColor: isPrimary
										? "var(--codex-theme-accent-color, #10a37f)"
										: isReject
											? "rgba(239, 68, 68, 0.12)"
											: "var(--color-surface-elevated, #28282b)",
									color: isPrimary ? "#ffffff" : isReject ? "#f87171" : "var(--color-text-default, #f3f3f3)",
								}}
							>
								{opt.name}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}, areTimelineRowPropsEqual);

interface ElicitationCardProps {
	item: ElicitationTimelineItem;
	onRespondElicitation: (
		requestId: string | number,
		action: "accept" | "decline" | "cancel",
		content?: Record<string, unknown>,
	) => void;
}

interface SchemaPropertySpec {
	type?: string;
	title?: string;
	description?: string;
	enum?: string[];
	default?: unknown;
	items?: {
		type?: string;
		enum?: string[];
	};
}

const ElicitationCard = React.memo(function ElicitationCard({
	item,
	onRespondElicitation,
}: ElicitationCardProps): React.ReactElement {
	const properties = useMemo<Record<string, SchemaPropertySpec>>(() => {
		const rawProps = item.requestedSchema?.properties;
		if (rawProps && typeof rawProps === "object") {
			return rawProps as Record<string, SchemaPropertySpec>;
		}
		return {};
	}, [item.requestedSchema]);

	const propKeys = useMemo(() => Object.keys(properties), [properties]);

	const [formValues, setFormValues] = useState<Record<string, unknown>>(() => {
		const initial: Record<string, unknown> = {};
		for (const key of Object.keys(properties)) {
			const spec = properties[key];
			if (spec?.default !== undefined) {
				initial[key] = spec.default;
			} else if (spec?.type === "array") {
				initial[key] = [];
			} else if (spec?.type === "boolean") {
				initial[key] = false;
			} else if (spec?.enum && spec.enum.length > 0) {
				initial[key] = spec.enum[0];
			} else {
				initial[key] = "";
			}
		}
		if (Object.keys(properties).length === 0) {
			initial.response = "";
		}
		return initial;
	});

	const handleSubmit = useCallback(
		(e: React.FormEvent) => {
			e.preventDefault();
			onRespondElicitation(item.requestId, "accept", formValues);
		},
		[formValues, item.requestId, onRespondElicitation],
	);

	return (
		<div
			style={{
				margin: "10px 0",
				padding: "14px 16px",
				borderRadius: "var(--radius-xl, 12px)",
				border: "1px solid rgba(51, 156, 255, 0.4)",
				backgroundColor: "rgba(51, 156, 255, 0.06)",
				display: "flex",
				flexDirection: "column",
				gap: "12px",
			}}
		>
			<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
				<span style={{ color: "#339cff", fontWeight: 600, fontSize: "13.5px" }}>Question from omp</span>
			</div>
			<div style={{ fontSize: "13.5px", color: "var(--color-text-default, #f3f3f3)", lineHeight: "1.5" }}>
				{item.message}
			</div>

			{item.resolvedAction ? (
				<div style={{ fontSize: "12.5px", color: "#10b981", fontWeight: 500 }}>
					{item.resolvedAction === "accept"
						? `Submitted: ${JSON.stringify(item.resolvedContent ?? formValues)}`
						: `Response: ${item.resolvedAction}`}
				</div>
			) : (
				<form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
					{propKeys.length === 0 ? (
						<input
							type="text"
							value={String(formValues.response ?? "")}
							onChange={e => setFormValues({ ...formValues, response: e.target.value })}
							placeholder="Type your response..."
							style={{
								padding: "8px 10px",
								borderRadius: "8px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
								backgroundColor: "var(--color-surface, #1e1e20)",
								color: "var(--color-text-default, #f3f3f3)",
								fontSize: "13px",
							}}
						/>
					) : (
						propKeys.map(key => {
							const spec = properties[key]!;
							const label = spec.title || key;
							const enumOptions = spec.enum;
							const multiOptions = spec.type === "array" ? spec.items?.enum : undefined;

							return (
								<div key={key} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
									<label style={{ fontSize: "12.5px", fontWeight: 500, color: "var(--color-text-default)" }}>
										{label}
									</label>
									{spec.description && (
										<span style={{ fontSize: "11.5px", color: "var(--color-text-tertiary)" }}>
											{spec.description}
										</span>
									)}

									{enumOptions && enumOptions.length > 0 ? (
										<div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
											{enumOptions.map(opt => (
												<label
													key={opt}
													style={{
														display: "flex",
														alignItems: "center",
														gap: "8px",
														fontSize: "13px",
														cursor: "pointer",
													}}
												>
													<input
														type="radio"
														name={`${item.id}-${key}`}
														checked={formValues[key] === opt}
														onChange={() => setFormValues({ ...formValues, [key]: opt })}
													/>
													<span>{opt}</span>
												</label>
											))}
										</div>
									) : multiOptions && multiOptions.length > 0 ? (
										<div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
											{multiOptions.map(opt => {
												const currentArr = Array.isArray(formValues[key])
													? (formValues[key] as string[])
													: [];
												const checked = currentArr.includes(opt);
												return (
													<label
														key={opt}
														style={{
															display: "flex",
															alignItems: "center",
															gap: "8px",
															fontSize: "13px",
															cursor: "pointer",
														}}
													>
														<input
															type="checkbox"
															checked={checked}
															onChange={e => {
																const next = e.target.checked
																	? [...currentArr, opt]
																	: currentArr.filter(x => x !== opt);
																setFormValues({ ...formValues, [key]: next });
															}}
														/>
														<span>{opt}</span>
													</label>
												);
											})}
										</div>
									) : spec.type === "boolean" ? (
										<label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
											<input
												type="checkbox"
												checked={Boolean(formValues[key])}
												onChange={e => setFormValues({ ...formValues, [key]: e.target.checked })}
											/>
											<span>Enable</span>
										</label>
									) : (
										<input
											type={spec.type === "number" || spec.type === "integer" ? "number" : "text"}
											value={String(formValues[key] ?? "")}
											onChange={e => setFormValues({ ...formValues, [key]: e.target.value })}
											style={{
												padding: "7px 10px",
												borderRadius: "8px",
												border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
												backgroundColor: "var(--color-surface, #1e1e20)",
												color: "var(--color-text-default, #f3f3f3)",
												fontSize: "13px",
											}}
										/>
									)}
								</div>
							);
						})
					)}

					<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
						<button
							type="submit"
							style={{
								padding: "6px 14px",
								borderRadius: "8px",
								border: "none",
								backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
								color: "#ffffff",
								fontSize: "12.5px",
								fontWeight: 500,
								cursor: "pointer",
							}}
						>
							Submit
						</button>
						<button
							type="button"
							onClick={() => onRespondElicitation(item.requestId, "cancel")}
							style={{
								padding: "6px 12px",
								borderRadius: "8px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
								backgroundColor: "transparent",
								color: "var(--color-text-tertiary, #9e9e9e)",
								fontSize: "12.5px",
								cursor: "pointer",
							}}
						>
							Cancel
						</button>
					</div>
				</form>
			)}
		</div>
	);
}, areTimelineRowPropsEqual);

const BACKGROUND_REQUEST_STATUS: Record<BackgroundRequestTimelineItem["status"], { label: string; color: string }> = {
	starting: { label: "Starting…", color: "#339cff" },
	running: { label: "Running", color: "#339cff" },
	completed: { label: "Completed", color: "#40c977" },
	failed: { label: "Failed", color: "var(--app-color-accent-red)" },
	cancelled: { label: "Cancelled", color: "#9e9e9e" },
	unknown: { label: "Not confirmed", color: "#f59e0b" },
};

/**
 * The parent thread's record of one background request: shown the moment it is dispatched, linked to
 * the child session once that exists, and updated with the child's real ending.
 */
const BackgroundRequestRow = React.memo(function BackgroundRequestRow({
	item,
	onOpenSession,
}: {
	item: BackgroundRequestTimelineItem;
	onOpenSession?: (sessionId: string) => void;
}): React.ReactElement {
	const status = BACKGROUND_REQUEST_STATUS[item.status] ?? BACKGROUND_REQUEST_STATUS.unknown;
	const childSessionId = item.childSessionId;
	return (
		<div
			data-testid="background-request"
			data-status={item.status}
			style={{
				margin: "8px 0",
				padding: "8px 12px",
				borderRadius: 10,
				border: "1px solid rgba(255,255,255,0.08)",
				backgroundColor: "rgba(255,255,255,0.03)",
				fontSize: 12.5,
			}}
		>
			<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
				<span style={{ color: "var(--color-text-tertiary)" }}>Background request</span>
				<span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
					{item.title}
				</span>
				<span role="status" style={{ color: status.color, fontWeight: 600 }}>
					{status.label}
				</span>
				{childSessionId && onOpenSession && (
					<button type="button" className="codex-tray-btn" onClick={() => onOpenSession(childSessionId)}>
						Open
					</button>
				)}
			</div>
			{item.enabledOverlay === "multitask" && (
				<div style={{ marginTop: 4, color: "var(--color-text-tertiary)" }}>
					Multitask was turned on for this session to start it. Turn it off in the composer if you do not want it.
				</div>
			)}
			{item.error && (
				<div role="alert" style={{ marginTop: 4, color: status.color }}>
					{item.error}
				</div>
			)}
		</div>
	);
});

interface PlanReviewCardProps {
	item: PlanTimelineItem;
	onRespondElicitation: (
		requestId: string | number,
		action: "accept" | "decline" | "cancel",
		content?: Record<string, unknown>,
	) => Promise<void>;
	onSendPrompt?: (text: string, mode?: "send" | "steer" | "queue") => Promise<void>;
	sessionId?: string;
	onToggleOverlay?: (overlay: OmpOverlayMode, enabled: boolean) => void;
}

const PlanReviewCard = React.memo(function PlanReviewCard({
	item,
	onRespondElicitation,
}: PlanReviewCardProps): React.ReactElement {
	const [previewExpanded, setPreviewExpanded] = useState(false);
	const [refining, setRefining] = useState(false);
	const [refineNote, setRefineNote] = useState("");
	const [localChoice, setLocalChoice] = useState<string | undefined>(item.resolvedChoice);
	const [actionError, setActionError] = useState("");
	const [actionPending, setActionPending] = useState(false);
	useEffect(() => {
		setLocalChoice(item.resolvedChoice);
	}, [item.resolvedChoice]);

	useEffect(() => {
		setLocalChoice(item.resolvedChoice);
	}, [item.id, item.elicitationRequestId, item.resolvedChoice]);

	const resolvedChoice = derivePlanResolvedChoice(item, localChoice);
	const showCtaButtons = shouldShowPlanCtaButtons(item, localChoice);

	const totalCount = item.entries.length;
	const completedCount = item.entries.filter(e => e.status === "completed").length;
	const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

	const decidePlan = async (decision: "approve" | "approve_parallel" | "refine") => {
		if (actionPending) return;
		setActionPending(true);
		setActionError("");
		try {
			if (item.elicitationRequestId === undefined) {
				throw new Error(
					"This plan has no pending approval request. Ask for a fresh plan proposal before executing.",
				);
			}
			await onRespondElicitation(item.elicitationRequestId, "accept", planDecisionContent(decision, refineNote));
			setLocalChoice(
				decision === "refine"
					? `Refined: ${refineNote.trim()}`
					: decision === "approve_parallel"
						? "Build in Parallel accepted"
						: "approved",
			);
			setRefining(false);
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setActionPending(false);
		}
	};
	const handleApprovePlan = () => void decidePlan("approve");
	const handleBuildInParallel = () => void decidePlan("approve_parallel");
	const handleSubmitRefinement = () => {
		if (refineNote.trim()) void decidePlan("refine");
	};
	return (
		<div
			style={{
				margin: "10px 0",
				padding: "14px 16px",
				borderRadius: "var(--radius-xl, 12px)",
				border: "1px solid var(--color-border, rgba(255,255,255,0.14))",
				backgroundColor: "var(--color-surface-elevated, #28282b)",
				display: "flex",
				flexDirection: "column",
				gap: "12px",
			}}
		>
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
				<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
					<span style={{ fontWeight: 600, fontSize: "13.5px", color: "var(--color-text-default, #f3f3f3)" }}>
						{item.proposalTitle || "Execution Plan"}
					</span>
					<span style={{ fontSize: "12px", color: "var(--color-text-tertiary, #9e9e9e)" }}>
						{completedCount}/{totalCount} completed
					</span>
				</div>
				<span style={{ fontSize: "12px", fontFamily: "var(--font-mono)", color: "#10b981" }}>{progressPct}%</span>
			</div>

			{/* Progress bar */}
			<div
				style={{
					height: "5px",
					borderRadius: "9999px",
					backgroundColor: "rgba(255,255,255,0.08)",
					overflow: "hidden",
				}}
			>
				<div
					style={{
						width: `${progressPct}%`,
						height: "100%",
						backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
						transition: "width 0.25s ease",
					}}
				/>
			</div>

			{/* Phased entries */}
			<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
				{item.entries.map((entry, idx) => (
					<div
						key={idx}
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: "10px",
							padding: "6px 10px",
							borderRadius: "8px",
							backgroundColor: "rgba(255,255,255,0.025)",
						}}
					>
						<div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
							<span
								style={{
									width: "16px",
									height: "16px",
									borderRadius: "50%",
									display: "inline-flex",
									alignItems: "center",
									justifyContent: "center",
									fontSize: "10px",
									flexShrink: 0,
									backgroundColor:
										entry.status === "completed"
											? "rgba(16, 185, 129, 0.2)"
											: entry.status === "in_progress"
												? "rgba(51, 156, 255, 0.2)"
												: "rgba(255, 255, 255, 0.08)",
									color:
										entry.status === "completed"
											? "#10b981"
											: entry.status === "in_progress"
												? "#339cff"
												: "var(--color-text-tertiary)",
								}}
							>
								{entry.status === "completed" ? "✓" : entry.status === "in_progress" ? "●" : idx + 1}
							</span>
							<span
								style={{
									fontSize: "13px",
									textDecoration: entry.status === "completed" ? "line-through" : "none",
									opacity: entry.status === "completed" ? 0.7 : 1,
								}}
							>
								{entry.content}
							</span>
						</div>

						<span
							style={{
								fontSize: "11px",
								padding: "2px 7px",
								borderRadius: "9999px",
								flexShrink: 0,
								backgroundColor:
									entry.status === "completed"
										? "rgba(16, 185, 129, 0.14)"
										: entry.status === "in_progress"
											? "rgba(51, 156, 255, 0.14)"
											: "rgba(255, 255, 255, 0.06)",
								color:
									entry.status === "completed"
										? "#10b981"
										: entry.status === "in_progress"
											? "#339cff"
											: "var(--color-text-tertiary)",
							}}
						>
							{entry.status.replace("_", " ")}
						</span>
					</div>
				))}
			</div>

			{/* Expandable PLAN.md preview */}
			{item.planContent && (
				<div>
					<button
						type="button"
						onClick={() => setPreviewExpanded(v => !v)}
						style={{
							background: "transparent",
							border: "none",
							color: "#339cff",
							fontSize: "12.5px",
							cursor: "pointer",
							padding: 0,
						}}
					>
						{previewExpanded ? "Hide PLAN.md preview ▲" : "Show PLAN.md preview ▼"}
					</button>
					{previewExpanded && (
						<div
							style={{
								marginTop: "8px",
								padding: "10px 12px",
								borderRadius: "8px",
								backgroundColor: "var(--color-surface, #1e1e20)",
								border: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
								maxHeight: "280px",
								overflowY: "auto",
							}}
						>
							<RichMarkdown markdown={item.planContent} />
						</div>
					)}
				</div>
			)}

			{/* CTA Buttons */}
			{actionError && (
				<div role="alert" style={{ color: "var(--app-color-accent-red)" }}>
					{actionError}
				</div>
			)}
			{resolvedChoice ? (
				<div style={{ fontSize: "12.5px", color: "#10b981", fontWeight: 500 }}>Plan status: {resolvedChoice}</div>
			) : showCtaButtons ? (
				<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
					<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
						<button
							type="button"
							disabled={actionPending}
							onClick={handleApprovePlan}
							style={{
								padding: "6px 14px",
								borderRadius: "8px",
								border: "none",
								backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
								color: "#ffffff",
								fontSize: "12.5px",
								fontWeight: 500,
								cursor: "pointer",
							}}
						>
							Approve and execute
						</button>
						<button
							type="button"
							disabled={actionPending}
							data-testid="plan-build-in-parallel-btn"
							onClick={handleBuildInParallel}
							style={{
								padding: "6px 14px",
								borderRadius: "8px",
								border: "1px solid rgba(51, 156, 255, 0.45)",
								backgroundColor: "rgba(51, 156, 255, 0.16)",
								color: "#60a5fa",
								fontSize: "12.5px",
								fontWeight: 600,
								cursor: "pointer",
							}}
						>
							Build in Parallel
						</button>
						<button
							type="button"
							onClick={() => setRefining(v => !v)}
							style={{
								padding: "6px 12px",
								borderRadius: "8px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
								backgroundColor: "transparent",
								color: "var(--color-text-default, #f3f3f3)",
								fontSize: "12.5px",
								cursor: "pointer",
							}}
						>
							Refine plan
						</button>
					</div>

					{refining && (
						<div style={{ display: "flex", gap: "6px" }}>
							<input
								type="text"
								value={refineNote}
								onChange={e => setRefineNote(e.target.value)}
								placeholder="Describe plan adjustments..."
								style={{
									flex: 1,
									padding: "6px 10px",
									borderRadius: "8px",
									border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
									backgroundColor: "var(--color-surface, #1e1e20)",
									color: "var(--color-text-default)",
									fontSize: "12.5px",
								}}
							/>
							<button
								type="button"
								onClick={handleSubmitRefinement}
								style={{
									padding: "6px 12px",
									borderRadius: "8px",
									border: "none",
									backgroundColor: "#339cff",
									color: "#ffffff",
									fontSize: "12.5px",
									cursor: "pointer",
								}}
							>
								Send
							</button>
						</div>
					)}
				</div>
			) : null}
		</div>
	);
}, areTimelineRowPropsEqual);

interface PsiScenarioCardProps {
	item: PsiScenarioTimelineItem;
	sessionId?: string;
	onToggleOverlay?: (overlay: OmpOverlayMode, enabled: boolean) => void;
	onSendPrompt?: (text: string, mode?: "send" | "steer" | "queue") => Promise<void>;
	onUpdatePsiScenario?: (
		scenarioId: string,
		update: {
			nodeId: string;
			updateKind: "hard_observation" | "virtual_evidence" | "jeffrey_soft_evidence" | "atms_toggle";
			observedState?: 0 | 1;
			doValue?: number;
			targetMarginal?: [number, number];
		},
	) => void;
	onCommitPsiScenario?: (scenarioId: string) => void;
}

export const PsiScenarioCard = React.memo(function PsiScenarioCard({
	item,
	sessionId,
	onToggleOverlay,
	onSendPrompt,
	onUpdatePsiScenario,
	onCommitPsiScenario,
}: PsiScenarioCardProps): React.ReactElement {
	const [localScenario, setLocalScenario] = useState<PsiScenarioTimelineItem>(item);
	const [evsiDispatched, setEvsiDispatched] = useState(false);
	const [psiError, setPsiError] = useState<string | null>(null);

	useEffect(() => {
		setLocalScenario(item);
		setPsiError(null);
	}, [item]);

	const queryModeBadgeLabel =
		localScenario.queryMode === "intervention"
			? "INTERVENTION do(A=a)"
			: localScenario.queryMode === "counterfactual"
				? "COUNTERFACTUAL"
				: "PREDICTIVE";

	const metrics = useMemo(() => derivePsiCardMetrics(localScenario), [localScenario]);
	const priorGroundingStatus = metrics.priorGroundingLabel;
	const groundingColor =
		priorGroundingStatus === "fully_grounded"
			? "#10b981"
			: priorGroundingStatus === "partially_grounded"
				? "#fbbf24"
				: priorGroundingStatus === "unknown"
					? "#9ca3af"
					: "#f87171";
	const groundingBg =
		priorGroundingStatus === "fully_grounded"
			? "rgba(16, 185, 129, 0.18)"
			: priorGroundingStatus === "partially_grounded"
				? "rgba(245, 158, 11, 0.18)"
				: priorGroundingStatus === "unknown"
					? "rgba(156, 163, 175, 0.16)"
					: "rgba(239, 68, 68, 0.18)";

	const handleToggleNodeAssumption = useCallback(
		async (nodeId: string, currentEnabled?: boolean) => {
			const nextState: 0 | 1 = currentEnabled === false ? 1 : 0;
			setPsiError(null);
			const outcome = await dispatchPsiNodeUpdate({
				scenarioId: localScenario.scenarioId,
				sessionId,
				update: {
					nodeId,
					updateKind: "atms_toggle",
					observedState: nextState,
				},
				onUpdatePsiScenario,
				acpExt: typeof window !== "undefined" ? window.ompDesktop?.acpExt : undefined,
			});
			if (!outcome.ok) {
				setPsiError(outcome.errorMessage ?? "Psi update failed.");
				return;
			}
			if (outcome.updated && outcome.updated.outcomeCredal) {
				setLocalScenario(prev => ({
					...prev,
					...outcome.updated,
					kind: "psi_scenario",
					id: prev.id,
				}));
			}
		},
		[localScenario.scenarioId, onUpdatePsiScenario, sessionId],
	);

	const handleDoIntervention = useCallback(
		async (nodeId: string, doValue: number) => {
			setPsiError(null);
			const outcome = await dispatchPsiNodeUpdate({
				scenarioId: localScenario.scenarioId,
				sessionId,
				update: {
					nodeId,
					updateKind: "hard_observation",
					doValue,
				},
				onUpdatePsiScenario,
				acpExt: typeof window !== "undefined" ? window.ompDesktop?.acpExt : undefined,
			});
			if (!outcome.ok) {
				setPsiError(outcome.errorMessage ?? "Psi intervention failed.");
				return;
			}
			if (outcome.updated && outcome.updated.outcomeCredal) {
				setLocalScenario(prev => ({
					...prev,
					...outcome.updated,
					kind: "psi_scenario",
					id: prev.id,
				}));
			}
		},
		[localScenario.scenarioId, onUpdatePsiScenario, sessionId],
	);

	const handleGatherEvsi = useCallback(() => {
		setEvsiDispatched(true);
		onSendPrompt?.("/psi gather", "send");
	}, [onSendPrompt]);

	const handleCommitParallel = useCallback(async () => {
		const prevCommitted = Boolean(localScenario.committed);
		setPsiError(null);
		setLocalScenario(prev => ({ ...prev, committed: true }));
		onToggleOverlay?.("multitask", true);
		const outcome = await dispatchPsiCommit({
			scenarioId: localScenario.scenarioId,
			sessionId,
			onCommitPsiScenario,
			acpExt: typeof window !== "undefined" ? window.ompDesktop?.acpExt : undefined,
		});
		if (!outcome.ok) {
			setLocalScenario(prev => ({ ...prev, committed: prevCommitted }));
			setPsiError(outcome.errorMessage ?? "Psi commit failed.");
		}
	}, [localScenario.committed, localScenario.scenarioId, onCommitPsiScenario, onToggleOverlay, sessionId]);

	const cp = localScenario.criticalPath;
	const feverColor = cp?.feverZone === "red" ? "#ef4444" : cp?.feverZone === "yellow" ? "#f59e0b" : "#10b981";
	return (
		<div
			data-testid="psi-scenario-card"
			style={{
				margin: "12px 0",
				padding: "16px",
				borderRadius: "var(--radius-xl, 12px)",
				border: "1px solid rgba(34, 211, 238, 0.32)",
				background:
					"linear-gradient(180deg, rgba(8, 28, 38, 0.72) 0%, var(--color-surface-elevated, #22252a) 100%)",
				display: "flex",
				flexDirection: "column",
				gap: "12px",
			}}
		>
			{/* Header Badge & Query Mode */}
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					flexWrap: "wrap",
					gap: "8px",
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
					<span
						style={{
							padding: "3px 8px",
							borderRadius: "9999px",
							fontSize: "11px",
							fontWeight: 700,
							letterSpacing: "0.03em",
							backgroundColor: "rgba(6, 182, 212, 0.2)",
							border: "1px solid rgba(34, 211, 238, 0.45)",
							color: "#22d3ee",
							fontFamily: "var(--font-mono)",
						}}
					>
						Ψ PSI FORESIGHT · {metrics.verificationBadgeLabel}
						{metrics.hpcBackendLabel ? ` · ${metrics.hpcBackendLabel}` : ""}
					</span>
					<span
						style={{
							padding: "3px 8px",
							borderRadius: "9999px",
							fontSize: "11px",
							fontWeight: 600,
							backgroundColor: "rgba(99, 102, 241, 0.22)",
							color: "#a5b4fc",
							fontFamily: "var(--font-mono)",
						}}
					>
						{queryModeBadgeLabel}
					</span>
					<span
						data-testid="psi-prior-grounding-badge"
						style={{
							padding: "3px 8px",
							borderRadius: "9999px",
							fontSize: "11px",
							fontWeight: 600,
							backgroundColor: groundingBg,
							border: `1px solid ${groundingColor}66`,
							color: groundingColor,
							fontFamily: "var(--font-mono)",
						}}
					>
						{priorGroundingStatus}
					</span>
					<span
						data-testid="psi-calibration-quality-pill"
						style={{
							padding: "3px 8px",
							borderRadius: "9999px",
							fontSize: "11px",
							fontWeight: 600,
							backgroundColor: "rgba(56, 189, 248, 0.16)",
							border: "1px solid rgba(56, 189, 248, 0.36)",
							color: "#7dd3fc",
							fontFamily: "var(--font-mono)",
						}}
					>
						{metrics.bssLabel} · Credal Status: {metrics.credalStatusLabel}
						{metrics.eceLabel ? ` · ${metrics.eceLabel}` : ""}
					</span>
				</div>
				<span
					style={{
						fontSize: "12px",
						fontWeight: 600,
						fontFamily: "var(--font-mono)",
						color: "#34d399",
					}}
				>
					{metrics.credalIntervalLabel} · EU*: {metrics.euLabel}
				</span>
			</div>

			{/* Query & Optimal Action a* */}
			<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
				<div style={{ fontSize: "13px", fontWeight: 600, color: "var(--color-text-default, #f3f3f3)" }}>
					{localScenario.queryText}
				</div>
				<div style={{ fontSize: "12px", color: "#67e8f9" }}>
					Optimal Action a*: <strong>{localScenario.optimalActionLabel}</strong> ({localScenario.optimalActionId})
				</div>
			</div>

			{/* Credal Interval Meter */}
			<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
				<div style={{ display: "flex", justifyContent: "space-between", fontSize: "11px", color: "#9ca3af" }}>
					<span>Credal Outcome Interval (Split-Conformal + Empirical Bernstein)</span>
					<span style={{ fontFamily: "var(--font-mono)" }}>{metrics.credalIntervalLabel}</span>
				</div>
				<div
					style={{
						position: "relative",
						height: "8px",
						borderRadius: "9999px",
						backgroundColor: "rgba(255, 255, 255, 0.08)",
						overflow: "hidden",
					}}
				>
					<div
						style={{
							position: "absolute",
							left: `${Math.max(0, (metrics.hasValidCredal ? localScenario.outcomeCredal.low : 0) * 100)}%`,
							width: `${Math.max(2, (metrics.hasValidCredal ? localScenario.outcomeCredal.high - localScenario.outcomeCredal.low : 0) * 100)}%`,
							height: "100%",
							backgroundColor: "rgba(34, 211, 238, 0.38)",
						}}
					/>
					<div
						style={{
							position: "absolute",
							left: 0,
							width: `${Math.min(100, (metrics.hasValidCredal ? localScenario.outcomeCredal.point : 0) * 100)}%`,
							height: "100%",
							backgroundColor: "#06b6d4",
						}}
					/>
				</div>
			</div>

			{/* Interactive Assumption & What-If do(X=x) Toggle Pills */}
			{localScenario.nodes.length > 0 && (
				<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
					<div style={{ fontSize: "11.5px", fontWeight: 600, color: "#9ca3af" }}>
						Interactive ATMS Assumptions &amp; Pearl What-If do(X=x) (&lt;10ms Belief Update)
					</div>
					<div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
						{localScenario.nodes.map(node => {
							const isActive = node.enabled !== false;
							return (
								<div
									key={node.nodeId}
									style={{
										display: "inline-flex",
										alignItems: "center",
										gap: "4px",
										padding: "3px 8px",
										borderRadius: "9999px",
										border: isActive
											? "1px solid rgba(34, 211, 238, 0.4)"
											: "1px solid rgba(239, 68, 68, 0.4)",
										backgroundColor: isActive ? "rgba(6, 182, 212, 0.12)" : "rgba(239, 68, 68, 0.12)",
										fontSize: "11px",
									}}
								>
									<button
										type="button"
										data-testid={`psi-toggle-node-${node.nodeId}`}
										onClick={() => void handleToggleNodeAssumption(node.nodeId, isActive)}
										style={{
											background: "transparent",
											border: "none",
											color: isActive ? "#67e8f9" : "#fca5a5",
											fontSize: "11px",
											fontWeight: 600,
											cursor: "pointer",
											padding: 0,
										}}
									>
										{isActive ? "✓" : "✕"} {node.nodeId}: {(node.credalPrior.point * 100).toFixed(0)}%
									</button>
									<button
										type="button"
										data-testid={`psi-do-node-${node.nodeId}`}
										onClick={() => void handleDoIntervention(node.nodeId, isActive ? 0.1 : 0.95)}
										style={{
											background: "rgba(255,255,255,0.08)",
											border: "none",
											borderRadius: "9999px",
											color: "#e5e7eb",
											fontSize: "10px",
											padding: "1px 5px",
											cursor: "pointer",
											fontFamily: "var(--font-mono)",
										}}
									>
										do({node.nodeId}={isActive ? "0" : "1"})
									</button>
								</div>
							);
						})}
					</div>
				</div>
			)}

			{/* Top Event Chains & Tornado Sensitivity Grid */}
			<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
				{/* Top Event Chains */}
				<div
					style={{
						padding: "10px",
						borderRadius: "8px",
						backgroundColor: "rgba(255, 255, 255, 0.03)",
						display: "flex",
						flexDirection: "column",
						gap: "6px",
					}}
				>
					<div style={{ fontSize: "11.5px", fontWeight: 600, color: "#d1d5db" }}>
						Top Event Chains ({metrics.rolloutCountLabel})
					</div>
					{localScenario.topEventChains.map(chain => {
						const pct = Math.round(chain.empiricalProbability * 100);
						return (
							<div key={chain.chainId} style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
								<div
									style={{
										display: "flex",
										justifyContent: "space-between",
										fontSize: "11px",
										gap: "6px",
									}}
								>
									<span style={{ color: "#e5e7eb", overflow: "hidden", textOverflow: "ellipsis" }}>
										#{chain.rank} {chain.labels.join(" → ")}
									</span>
									<span style={{ fontFamily: "var(--font-mono)", color: "#22d3ee", flexShrink: 0 }}>
										{(chain.empiricalProbability * 100).toFixed(1)}% · d50:{chain.expectedMakespanD50}s
									</span>
								</div>
								<div
									style={{
										height: "4px",
										borderRadius: "9999px",
										backgroundColor: "rgba(255,255,255,0.08)",
										overflow: "hidden",
									}}
								>
									<div
										style={{
											width: `${Math.min(100, Math.max(4, pct))}%`,
											height: "100%",
											backgroundColor: chain.rank === 1 ? "#10b981" : "#38bdf8",
										}}
									/>
								</div>
							</div>
						);
					})}
				</div>

				{/* Tornado Sensitivity (Δ P(Success)) */}
				<div
					style={{
						padding: "10px",
						borderRadius: "8px",
						backgroundColor: "rgba(255, 255, 255, 0.03)",
						display: "flex",
						flexDirection: "column",
						gap: "6px",
					}}
				>
					<div style={{ fontSize: "11.5px", fontWeight: 600, color: "#d1d5db" }}>
						Tornado Sensitivity (Δ P(Success) &amp; Sobol S_i)
					</div>
					{localScenario.sensitivityRanking.slice(0, 4).map(entry => {
						const swingPct = (entry.tornadoSwing * 100).toFixed(1);
						const barWidth = Math.min(100, Math.max(8, Math.round(Math.abs(entry.tornadoSwing) * 280)));
						return (
							<div key={entry.nodeId} style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
								<div
									style={{
										display: "flex",
										justifyContent: "space-between",
										fontSize: "11px",
										gap: "6px",
									}}
								>
									<span style={{ color: "#e5e7eb", overflow: "hidden", textOverflow: "ellipsis" }}>
										{entry.nodeId}: {entry.label}
									</span>
									<span style={{ fontFamily: "var(--font-mono)", color: "#fbbf24", flexShrink: 0 }}>
										Δ {swingPct}% (S_i:{entry.sobolFirstOrder.toFixed(2)})
									</span>
								</div>
								<div
									style={{
										height: "4px",
										borderRadius: "9999px",
										backgroundColor: "rgba(255,255,255,0.08)",
										overflow: "hidden",
									}}
								>
									<div
										style={{
											width: `${barWidth}%`,
											height: "100%",
											backgroundColor: "#f59e0b",
										}}
									/>
								</div>
							</div>
						);
					})}
				</div>
			</div>

			{/* Stochastic Critical Path Badges [CRI · d50 · P90 · CVaR95 · Fever Zone] */}
			<div
				style={{
					padding: "8px 10px",
					borderRadius: "8px",
					backgroundColor: "rgba(255, 255, 255, 0.03)",
					display: "flex",
					flexDirection: "column",
					gap: "6px",
				}}
			>
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						flexWrap: "wrap",
						gap: "8px",
						fontSize: "11.5px",
					}}
				>
					<span style={{ fontWeight: 600, color: "#d1d5db" }}>
						Stochastic Critical Path [CRI · d50 · P90 · CVaR95 · Fever Zone]
					</span>
					<span style={{ fontFamily: "var(--font-mono)", color: feverColor, fontWeight: 600 }}>
						d50: {cp.makespanD50}s · P90: {cp.makespanP90}s · CVaR95: {cp.makespanCVaR95}s · BCI:{" "}
						{cp.bufferConsumptionIndex.toFixed(2)} ({cp.feverZone.toUpperCase()})
					</span>
				</div>
				<div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
					{cp.criticalNodeIds.map(cid => {
						const criLabel = formatNodeCriticality(cp.criticalityIndexByNode, cid);
						return (
							<span
								key={cid}
								style={{
									padding: "2px 8px",
									borderRadius: "9999px",
									fontSize: "11px",
									fontFamily: "var(--font-mono)",
									backgroundColor: "rgba(245, 158, 11, 0.16)",
									color: "#fbbf24",
								}}
							>
								{cid} · CRI {criLabel}
							</span>
						);
					})}
				</div>
			</div>

			{/* EVSI Proactive Knowledge Radar */}
			{localScenario.evsiQueries.length > 0 && (
				<div
					style={{
						padding: "8px 10px",
						borderRadius: "8px",
						backgroundColor: "rgba(255, 255, 255, 0.03)",
						display: "flex",
						flexDirection: "column",
						gap: "6px",
					}}
				>
					<div style={{ fontSize: "11.5px", fontWeight: 600, color: "#d1d5db" }}>
						EVSI Proactive Knowledge Radar (NVOI = EVSI - cost &gt; 0)
					</div>
					{localScenario.evsiQueries.map(q => (
						<div
							key={q.id}
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								gap: "8px",
								fontSize: "11.5px",
							}}
						>
							<span style={{ color: "#e5e7eb" }}>
								<strong>[{q.agent}]</strong> {q.question}
							</span>
							<span style={{ fontFamily: "var(--font-mono)", color: "#34d399", flexShrink: 0 }}>
								EVSI +{q.evsi.toFixed(1)} · MI {q.mutualInformationBits.toFixed(2)}b
							</span>
						</div>
					))}
				</div>
			)}
			{psiError && (
				<div
					data-testid="psi-scenario-error"
					style={{
						padding: "8px 10px",
						borderRadius: "8px",
						backgroundColor: "rgba(239, 68, 68, 0.14)",
						border: "1px solid rgba(239, 68, 68, 0.4)",
						color: "#fca5a5",
						fontSize: "12px",
					}}
				>
					{psiError}
				</div>
			)}

			{/* Footer CTA Row: Gather EVSI Context & Execute Optimal Path in Parallel (Multitask) */}
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
					flexWrap: "wrap",
				}}
			>
				<button
					type="button"
					data-testid="psi-gather-evsi-btn"
					onClick={handleGatherEvsi}
					style={{
						padding: "6px 12px",
						borderRadius: "8px",
						border: "1px solid rgba(34, 211, 238, 0.4)",
						backgroundColor: "rgba(6, 182, 212, 0.14)",
						color: "#67e8f9",
						fontSize: "12px",
						fontWeight: 600,
						cursor: "pointer",
					}}
				>
					{evsiDispatched ? "EVSI Probes Dispatched ✓" : "Gather EVSI Context"}
				</button>

				<button
					type="button"
					data-testid="psi-commit-parallel-btn"
					onClick={() => void handleCommitParallel()}
					style={{
						padding: "6px 14px",
						borderRadius: "8px",
						border: "1px solid rgba(51, 156, 255, 0.55)",
						background: "linear-gradient(135deg, rgba(6, 182, 212, 0.28), rgba(59, 130, 246, 0.34))",
						color: "#ffffff",
						fontSize: "12.5px",
						fontWeight: 600,
						cursor: "pointer",
					}}
				>
					{localScenario.committed
						? "Optimal Path Committed to Multitask ✓"
						: "Execute Optimal Path in Parallel (Multitask)"}
				</button>
			</div>
		</div>
	);
}, areTimelineRowPropsEqual);

export function ThreadTimeline({
	items,
	timeline,
	subagents = [],
	isStreaming = false,
	sessionId,
	activeOverlays = [],
	onToggleOverlay,
	onSimulatePsiScenario,
	onUpdatePsiScenario,
	onCommitPsiScenario,
	onRespondPermission,
	onRespondElicitation,
	onSendPrompt,
	onStartMultitasking,
	onForkFromItem,
	onEditAndResend,
	onOpenChangesTab,
	onOpenInPage,
	onInspectSubagent,
	onOpenSession,
	className = "",
}: ThreadTimelineProps): React.ReactElement {
	const timelineItems = items ?? timeline ?? [];
	const openSessionRef = useRef(onOpenSession);
	openSessionRef.current = onOpenSession;
	const stableOnOpenSession = useCallback((id: string) => openSessionRef.current?.(id), []);
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);
	const [autoScrollLocked, setAutoScrollLocked] = useState(true);
	const [inspectedSubagent, setInspectedSubagent] = useState<OmpSubagentInfo | null>(null);
	const [subagentTranscript, setSubagentTranscript] = useState<string>("");
	const [subagentSteerInput, setSubagentSteerInput] = useState<string>("");
	const [subagentError, setSubagentError] = useState("");
	const [subagentPending, setSubagentPending] = useState(false);
	useEffect(() => {
		setInspectedSubagent(previous => (previous ? (subagents.find(sub => sub.id === previous.id) ?? previous) : null));
	}, [subagents]);
	useEffect(() => {
		if (!inspectedSubagent) return;
		const closeOnEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			setInspectedSubagent(null);
			document.querySelector<HTMLTextAreaElement>(".codex-composer-textarea")?.focus();
		};
		window.addEventListener("keydown", closeOnEscape, true);
		return () => window.removeEventListener("keydown", closeOnEscape, true);
	}, [inspectedSubagent?.id]);
	const handleScroll = useCallback(() => {
		const el = scrollContainerRef.current;
		if (!el) return;
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		setAutoScrollLocked(distanceFromBottom < 72);
	}, []);

	useEffect(() => {
		if (autoScrollLocked && scrollContainerRef.current) {
			scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
		}
	}, [timelineItems, isStreaming, autoScrollLocked]);

	const callbacksRef = useRef({
		onToggleOverlay,
		onStartMultitasking,
		onUpdatePsiScenario,
		onCommitPsiScenario,
		onRespondPermission,
		onRespondElicitation,
		onSendPrompt,
		onForkFromItem,
		onEditAndResend,
		onOpenChangesTab,
		onOpenInPage,
	});
	callbacksRef.current = {
		onToggleOverlay,
		onStartMultitasking,
		onUpdatePsiScenario,
		onCommitPsiScenario,
		onRespondPermission,
		onRespondElicitation,
		onSendPrompt,
		onForkFromItem,
		onEditAndResend,
		onOpenChangesTab,
		onOpenInPage,
	};

	const handlePermissionResponse = useCallback((requestId: string | number, optionId: string) => {
		if (callbacksRef.current.onRespondPermission) {
			callbacksRef.current.onRespondPermission(requestId, optionId);
		} else if (typeof window !== "undefined" && window.ompDesktop) {
			void window.ompDesktop.respondPermission({ requestId, optionId });
		}
	}, []);

	const handleElicitationResponse = useCallback(
		async (
			requestId: string | number,
			action: "accept" | "decline" | "cancel",
			content?: Record<string, unknown>,
		) => {
			if (callbacksRef.current.onRespondElicitation) {
				await callbacksRef.current.onRespondElicitation(requestId, action, content);
			} else {
				if (!window.ompDesktop) throw new Error("Desktop transport is unavailable.");
				requireAccepted(await window.ompDesktop.respondElicitation({ requestId, action, content }));
			}
		},
		[],
	);

	const hasForkFromItem = Boolean(onForkFromItem);
	const stableOnForkFromItem = useMemo(
		() => (hasForkFromItem ? (itemId: string) => callbacksRef.current.onForkFromItem?.(itemId) : undefined),
		[hasForkFromItem],
	);

	const hasEditAndResend = Boolean(onEditAndResend);
	const stableOnEditAndResend = useMemo(
		() =>
			hasEditAndResend
				? (itemId: string, newText: string) => callbacksRef.current.onEditAndResend?.(itemId, newText)
				: undefined,
		[hasEditAndResend],
	);

	const hasOpenChangesTab = Boolean(onOpenChangesTab);
	const stableOnOpenChangesTab = useMemo(
		() => (hasOpenChangesTab ? (filePath?: string) => callbacksRef.current.onOpenChangesTab?.(filePath) : undefined),
		[hasOpenChangesTab],
	);

	const hasOpenInPage = Boolean(onOpenInPage);
	const stableOnOpenInPage = useMemo(
		() =>
			hasOpenInPage
				? (title: string, content: string, language?: string) =>
						callbacksRef.current.onOpenInPage?.(title, content, language)
				: undefined,
		[hasOpenInPage],
	);

	const hasSendPrompt = Boolean(onSendPrompt);
	const stableOnSendPrompt = useMemo(
		() =>
			hasSendPrompt
				? (text: string, mode?: "send" | "steer" | "queue") =>
						callbacksRef.current.onSendPrompt?.(text, mode) ?? Promise.resolve()
				: undefined,
		[hasSendPrompt],
	);

	const hasToggleOverlay = Boolean(onToggleOverlay);
	const stableOnToggleOverlay = useMemo(
		() =>
			hasToggleOverlay
				? (overlay: OmpOverlayMode, enabled: boolean) => callbacksRef.current.onToggleOverlay?.(overlay, enabled)
				: undefined,
		[hasToggleOverlay],
	);

	const hasStartMultitasking = Boolean(onStartMultitasking);
	const stableOnStartMultitasking = useMemo(
		() =>
			hasStartMultitasking
				? (text: string) => callbacksRef.current.onStartMultitasking?.(text) ?? Promise.resolve()
				: undefined,
		[hasStartMultitasking],
	);

	const hasUpdatePsiScenario = Boolean(onUpdatePsiScenario);
	const stableOnUpdatePsiScenario = useMemo(
		() =>
			hasUpdatePsiScenario
				? (
						scenarioId: string,
						update: {
							nodeId: string;
							updateKind: "hard_observation" | "virtual_evidence" | "jeffrey_soft_evidence" | "atms_toggle";
							observedState?: 0 | 1;
							doValue?: number;
							targetMarginal?: [number, number];
						},
					) => callbacksRef.current.onUpdatePsiScenario?.(scenarioId, update)
				: undefined,
		[hasUpdatePsiScenario],
	);

	const hasCommitPsiScenario = Boolean(onCommitPsiScenario);
	const stableOnCommitPsiScenario = useMemo(
		() =>
			hasCommitPsiScenario
				? (scenarioId: string) => callbacksRef.current.onCommitPsiScenario?.(scenarioId)
				: undefined,
		[hasCommitPsiScenario],
	);

	const handleClickSubagent = useCallback(
		async (sub: OmpSubagentInfo) => {
			onInspectSubagent?.(sub);
			setInspectedSubagent(sub);
			setSubagentError("");
			setSubagentSteerInput("");
			setSubagentTranscript("Loading subagent transcript...");
			try {
				if (!window.ompDesktop) throw new Error("Desktop transport is unavailable.");
				const res = await window.ompDesktop.acpExt<{ transcript?: string; error?: string; unsupported?: boolean }>(
					"_omp/subagents/transcript",
					{ id: sub.id },
				);
				if (res.error || res.unsupported) throw new Error(res.error || "Transcript is unavailable.");
				setSubagentTranscript(res.transcript || "No transcript entries yet.");
			} catch (error) {
				setSubagentTranscript("");
				setSubagentError(error instanceof Error ? error.message : String(error));
			}
		},
		[onInspectSubagent],
	);

	const handleSteerSubagent = useCallback(async () => {
		if (!inspectedSubagent) return;
		const message = subagentSteerInput.trim();
		if (!message) return;
		if (subagentPending) return;
		setSubagentPending(true);
		setSubagentError("");
		try {
			if (!window.ompDesktop) throw new Error("Desktop transport is unavailable.");
			requireAccepted(
				await window.ompDesktop.acpExt("_omp/subagents/control", {
					subagentId: inspectedSubagent.id,
					action: "steer",
					message,
				}),
			);
			setSubagentSteerInput(current => (current.trim() === message ? "" : current));
		} catch (error) {
			setSubagentError(error instanceof Error ? error.message : String(error));
		} finally {
			setSubagentPending(false);
		}
	}, [inspectedSubagent, subagentSteerInput, subagentPending]);

	const handleControlSubagent = useCallback(
		async (action: "park" | "kill") => {
			if (!inspectedSubagent || subagentPending) return;
			setSubagentPending(true);
			setSubagentError("");
			try {
				if (!window.ompDesktop) throw new Error("Desktop transport is unavailable.");
				requireAccepted(
					await window.ompDesktop.acpExt("_omp/subagents/control", {
						subagentId: inspectedSubagent.id,
						action,
					}),
				);
				// Status comes from the next backend snapshot, never from a button click.
			} catch (error) {
				setSubagentError(error instanceof Error ? error.message : String(error));
			} finally {
				setSubagentPending(false);
			}
		},
		[inspectedSubagent, subagentPending],
	);

	// Aggregate turn diff summary across tool calls in the current turn (cached by item id + content hash)
	const turnDiffCacheRef = useRef(createTurnDiffCache());
	const turnDiffSummary = useMemo(
		() => computeTurnDiffSummaryCached(timelineItems, turnDiffCacheRef.current),
		[timelineItems],
	);

	return (
		<div
			className={`codex-thread-timeline ${className}`.trim()}
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
				position: "relative",
			}}
		>
			{/* Quick Ψ Simulate Scenario Bar when in psi mode */}
			{activeOverlays.includes("psi") && (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						padding: "6px 16px",
						borderBottom: "1px solid rgba(34, 211, 238, 0.25)",
						backgroundColor: "rgba(6, 182, 212, 0.08)",
						fontSize: "12px",
						flexShrink: 0,
					}}
				>
					<span style={{ color: "#67e8f9", fontWeight: 600 }}>
						Ψ Psi Foresight Active · Pearl do-calculus + Credal ATMS
					</span>
					<button
						type="button"
						data-testid="psi-simulate-scenario-btn"
						onClick={() => onSimulatePsiScenario?.()}
						style={{
							padding: "3px 10px",
							borderRadius: "9999px",
							border: "1px solid rgba(34, 211, 238, 0.45)",
							backgroundColor: "rgba(6, 182, 212, 0.2)",
							color: "#22d3ee",
							fontSize: "11.5px",
							fontWeight: 600,
							cursor: "pointer",
						}}
					>
						Ψ Simulate Scenario
					</button>
				</div>
			)}

			{/* Subagent Activity Chip Group Bar */}
			{subagents.length > 0 && (
				<div
					className="subagent-activity-chip-group"
					style={{
						display: "flex",
						alignItems: "center",
						gap: "8px",
						padding: "8px 16px",
						borderBottom: "1px solid var(--color-border-subtle, rgba(255,255,255,0.07))",
						backgroundColor: "var(--color-surface-elevated, rgba(255,255,255,0.02))",
						overflowX: "auto",
						flexShrink: 0,
					}}
				>
					<span style={{ fontSize: "11.5px", fontWeight: 600, color: "var(--color-text-tertiary, #9e9e9e)" }}>
						Subagents ({subagents.length})
					</span>
					{subagents.map(sub => {
						const dotColor =
							sub.status === "running"
								? "#339cff"
								: sub.status === "completed"
									? "#10b981"
									: sub.status === "failed"
										? "#ef4444"
										: "#9ca3af";
						return (
							<button
								key={sub.id}
								type="button"
								onClick={() => void handleClickSubagent(sub)}
								title={sub.activity || `Inspect ${sub.displayName}`}
								style={{
									display: "inline-flex",
									alignItems: "center",
									gap: "6px",
									padding: "4px 10px",
									borderRadius: "9999px",
									border: "1px solid var(--color-border, rgba(255,255,255,0.12))",
									backgroundColor: "var(--color-surface, #1e1e20)",
									color: "var(--color-text-default, #f3f3f3)",
									fontSize: "12px",
									cursor: "pointer",
									whiteSpace: "nowrap",
								}}
							>
								<span
									style={{
										width: "7px",
										height: "7px",
										borderRadius: "50%",
										backgroundColor: dotColor,
									}}
								/>
								<span style={{ fontWeight: 500 }}>{sub.displayName || sub.id}</span>
								<span>{sub.status}</span>
								{typeof sub.waveIndex === "number" && (
									<span
										style={{
											fontSize: "10.5px",
											fontWeight: 600,
											padding: "1px 6px",
											borderRadius: "9999px",
											backgroundColor: sub.isCritical
												? "rgba(245, 158, 11, 0.18)"
												: "rgba(51, 156, 255, 0.14)",
											color: sub.isCritical ? "#fbbf24" : "#60a5fa",
										}}
									>
										{`W${sub.waveIndex + 1}${sub.isCritical ? "·CRIT" : ""}`}
									</span>
								)}
								{sub.feverZone && (
									<span style={{ fontSize: "11px" }}>
										{sub.feverZone === "red" ? "🔴" : sub.feverZone === "yellow" ? "🟡" : "🟢"}
									</span>
								)}
								{sub.agent && (
									<span style={{ fontSize: "11px", color: "var(--color-text-tertiary)" }}>({sub.agent})</span>
								)}
								{sub.activity && (
									<span
										style={{
											fontSize: "11px",
											color: "var(--color-text-tertiary)",
											maxWidth: "150px",
											overflow: "hidden",
											textOverflow: "ellipsis",
										}}
									>
										· {sub.activity}
									</span>
								)}
							</button>
						);
					})}
				</div>
			)}

			{/* Inline Subagent Transcript Drawer when inspected */}
			{inspectedSubagent && (
				<div
					style={{
						padding: "10px 16px",
						borderBottom: "1px solid var(--color-border, rgba(255,255,255,0.12))",
						backgroundColor: "var(--color-surface-elevated, #28282b)",
						maxHeight: "220px",
						overflowY: "auto",
					}}
				>
					<div
						style={{
							display: "flex",
							justifyContent: "space-between",
							alignItems: "center",
							marginBottom: "6px",
							gap: "8px",
						}}
					>
						<span style={{ fontSize: "12.5px", fontWeight: 600 }}>
							Subagent: {inspectedSubagent.displayName} ({inspectedSubagent.status})
							{inspectedSubagent.activity ? ` · ${inspectedSubagent.activity}` : ""}
							{typeof inspectedSubagent.waveIndex === "number"
								? ` · W${inspectedSubagent.waveIndex + 1}${inspectedSubagent.isCritical ? "·CRIT" : ""}`
								: ""}
						</span>
						<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
							<button
								type="button"
								onClick={() => void handleControlSubagent("park")}
								style={{
									padding: "3px 8px",
									borderRadius: "6px",
									border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
									backgroundColor: "transparent",
									color: "var(--color-text-default, #f3f3f3)",
									cursor: "pointer",
									fontSize: "11.5px",
								}}
							>
								Park
							</button>
							<button
								type="button"
								onClick={() => void handleControlSubagent("kill")}
								style={{
									padding: "3px 8px",
									borderRadius: "6px",
									border: "1px solid rgba(239, 68, 68, 0.4)",
									backgroundColor: "rgba(239, 68, 68, 0.12)",
									color: "#f87171",
									cursor: "pointer",
									fontSize: "11.5px",
								}}
							>
								Stop
							</button>
							<button
								type="button"
								onClick={() => {
									setInspectedSubagent(null);
									document.querySelector<HTMLTextAreaElement>(".codex-composer-textarea")?.focus();
								}}
								style={{
									background: "transparent",
									border: "none",
									color: "var(--color-text-tertiary)",
									cursor: "pointer",
									fontSize: "12px",
								}}
							>
								Close ✕
							</button>
						</div>
					</div>
					{subagentError && (
						<div role="alert" style={{ color: "var(--app-color-accent-red)" }}>
							{subagentError}
						</div>
					)}
					<div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "8px" }}>
						<input
							type="text"
							data-testid="subagent-steer-input"
							value={subagentSteerInput}
							onChange={e => setSubagentSteerInput(e.target.value)}
							onKeyDown={e => {
								if (e.key === "Enter") {
									e.preventDefault();
									void handleSteerSubagent();
								}
							}}
							placeholder="Steer subagent..."
							style={{
								flex: 1,
								padding: "5px 9px",
								borderRadius: "6px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
								backgroundColor: "var(--color-surface, #1e1e20)",
								color: "var(--color-text-default, #f3f3f3)",
								fontSize: "12px",
							}}
						/>
						<button
							type="button"
							data-testid="subagent-steer-send-btn"
							onClick={() => void handleSteerSubagent()}
							style={{
								padding: "5px 10px",
								borderRadius: "6px",
								border: "none",
								backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
								color: "#ffffff",
								fontSize: "12px",
								fontWeight: 500,
								cursor: "pointer",
							}}
						>
							Send
						</button>
					</div>
					<pre
						style={{
							margin: 0,
							fontFamily: "var(--font-mono)",
							fontSize: "11.5px",
							whiteSpace: "pre-wrap",
							color: "var(--color-text-tertiary, #a1a1aa)",
						}}
					>
						{subagentTranscript}
					</pre>
				</div>
			)}

			{/* Main Scrollable Timeline Area */}
			<div
				ref={scrollContainerRef}
				onScroll={handleScroll}
				style={{
					flex: 1,
					overflowY: "auto",
					padding: "16px 20px 24px 20px",
				}}
			>
				<div style={{ maxWidth: "var(--thread-content-max-width, 768px)", margin: "0 auto" }}>
					{timelineItems.map(item => {
						switch (item.kind) {
							case "background_request":
								return <BackgroundRequestRow key={item.id} item={item} onOpenSession={stableOnOpenSession} />;
							case "user":
								return (
									<UserMessageRow
										key={item.id}
										item={item}
										onForkFromItem={stableOnForkFromItem}
										onEditAndResend={stableOnEditAndResend}
										onStartMultitasking={stableOnStartMultitasking}
									/>
								);
							case "assistant":
								return (
									<AssistantMessageRow
										key={item.id}
										item={item}
										onOpenInPage={stableOnOpenInPage}
										onOpenChangesTab={stableOnOpenChangesTab}
									/>
								);
							case "tool_call":
								return (
									<ToolCallActivityRow key={item.id} item={item} onOpenChangesTab={stableOnOpenChangesTab} />
								);
							case "approval":
								return (
									<ApprovalRequestCard
										key={item.id}
										item={item}
										onRespondPermission={handlePermissionResponse}
									/>
								);
							case "elicitation":
								return (
									<ElicitationCard
										key={item.id}
										item={item}
										onRespondElicitation={handleElicitationResponse}
									/>
								);
							case "plan":
								return (
									<PlanReviewCard
										key={item.id}
										item={item}
										sessionId={sessionId}
										onToggleOverlay={stableOnToggleOverlay}
										onRespondElicitation={handleElicitationResponse}
										onSendPrompt={stableOnSendPrompt}
									/>
								);
							case "psi_scenario":
								return (
									<PsiScenarioCard
										key={item.id}
										item={item}
										sessionId={sessionId}
										onToggleOverlay={stableOnToggleOverlay}
										onSendPrompt={stableOnSendPrompt}
										onUpdatePsiScenario={stableOnUpdatePsiScenario}
										onCommitPsiScenario={stableOnCommitPsiScenario}
									/>
								);
						}
					})}
				</div>
			</div>

			{/* Turn Diff Summary Bar */}
			{turnDiffSummary.filesCount > 0 && (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						padding: "8px 16px",
						borderTop: "1px solid var(--color-border-subtle, rgba(255,255,255,0.08))",
						backgroundColor: "var(--color-surface-elevated, #28282b)",
						fontSize: "12.5px",
						flexShrink: 0,
					}}
				>
					<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
						<span style={{ fontWeight: 500, color: "var(--color-text-default, #f3f3f3)" }}>
							{turnDiffSummary.filesCount} {turnDiffSummary.filesCount === 1 ? "file" : "files"} changed
						</span>
						<span style={{ fontFamily: "var(--font-mono)", color: "#10b981" }}>
							+{turnDiffSummary.totalAdded}
						</span>
						<span style={{ fontFamily: "var(--font-mono)", color: "#ef4444" }}>
							-{turnDiffSummary.totalDeleted}
						</span>
					</div>
					{onOpenChangesTab && (
						<button
							type="button"
							onClick={() => onOpenChangesTab(turnDiffSummary.files[0])}
							style={{
								padding: "4px 12px",
								borderRadius: "9999px",
								border: "1px solid var(--color-border, rgba(255,255,255,0.16))",
								backgroundColor: "var(--color-surface, #1e1e20)",
								color: "var(--color-text-default, #f3f3f3)",
								fontSize: "12px",
								fontWeight: 500,
								cursor: "pointer",
							}}
						>
							Review changes
						</button>
					)}
				</div>
			)}
		</div>
	);
}

export default ThreadTimeline;
