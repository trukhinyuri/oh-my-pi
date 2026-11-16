import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import type { OmpTerminalTab } from "../types";
import { AnsiBlock, stripAnsi } from "./AnsiBlock";

export interface TerminalPaneProps {
	cwd: string;
	sessionId?: string;
	terminals?: OmpTerminalTab[];
	activeTerminalId?: string | null;
	onActiveTerminalChange?: (id: string) => void;
	onTerminalsChange?: (terminals: OmpTerminalTab[]) => void;
	onSendOutputToChat?: (formattedText: string, terminal: OmpTerminalTab) => void;
	className?: string;
}

export function TerminalPane({
	cwd,
	sessionId,
	terminals: externalTerminals,
	activeTerminalId: externalActiveId,
	onActiveTerminalChange,
	onTerminalsChange,
	onSendOutputToChat,
	className = "",
}: TerminalPaneProps): React.ReactElement {
	const [localTerminals, setLocalTerminals] = useState<OmpTerminalTab[]>(externalTerminals ?? []);
	const [localActiveId, setLocalActiveId] = useState<string | null>(externalActiveId ?? null);
	const [clearedOffsets, setClearedOffsets] = useState<Record<string, number>>({});
	const [commandInput, setCommandInput] = useState("");
	const [commandHistory, setCommandHistory] = useState<string[]>([]);
	const [historyIndex, setHistoryIndex] = useState<number>(-1);
	const [viewportFocused, setViewportFocused] = useState(false);
	const [sentNotice, setSentNotice] = useState(false);

	const viewportRef = useRef<HTMLDivElement | null>(null);

	const terminals = externalTerminals ?? localTerminals;
	const activeId = externalActiveId ?? localActiveId ?? terminals[0]?.id ?? null;

	const updateTerminals = useCallback(
		(updater: (prev: OmpTerminalTab[]) => OmpTerminalTab[]) => {
			setLocalTerminals(prev => {
				const base = externalTerminals ?? prev;
				const next = updater(base);
				onTerminalsChange?.(next);
				return next;
			});
		},
		[externalTerminals, onTerminalsChange],
	);

	const selectTerminal = useCallback(
		(id: string) => {
			setLocalActiveId(id);
			onActiveTerminalChange?.(id);
		},
		[onActiveTerminalChange],
	);

	// Load existing terminals on mount, or spawn an initial bash PTY if none exist
	useEffect(() => {
		if (typeof window === "undefined" || !window.ompDesktop) return;
		let cancelled = false;

		const initTerminals = async () => {
			try {
				const list = await window.ompDesktop.terminalList();
				if (cancelled) return;
				if (list && list.length > 0) {
					setLocalTerminals(list);
					onTerminalsChange?.(list);
					if (!activeId && list[0]) {
						selectTerminal(list[0].id);
					}
				} else if (!externalTerminals || externalTerminals.length === 0) {
					const created = await window.ompDesktop.terminalCreate({
						cwd: cwd || "/",
						title: "bash",
					});
					if (cancelled) return;
					setLocalTerminals([created]);
					onTerminalsChange?.([created]);
					selectTerminal(created.id);
				}
			} catch {
				// Ignore initial load error if bridge is still booting
			}
		};

		void initTerminals();

		// Subscribe to live PTY events from main process
		const unsubscribe = window.ompDesktop.onEvent(evt => {
			if (evt.type === "terminal:data" || evt.type === "terminal:output") {
				const payload = evt.payload as { id?: string; data?: string; output?: string } | undefined;
				if (!payload?.id) return;
				const chunk = payload.data ?? payload.output ?? "";
				updateTerminals(prev =>
					prev.map(t =>
						t.id === payload.id
							? {
									...t,
									output: payload.output !== undefined && !payload.data ? payload.output : t.output + chunk,
								}
							: t,
					),
				);
			} else if (evt.type === "terminal:exit") {
				const payload = evt.payload as { id?: string; exitCode?: number | null } | undefined;
				if (!payload?.id) return;
				updateTerminals(prev =>
					prev.map(t => (t.id === payload.id ? { ...t, isRunning: false, exitCode: payload.exitCode ?? 0 } : t)),
				);
			} else if (evt.type === "terminal:created") {
				const payload = evt.payload as OmpTerminalTab | undefined;
				if (!payload?.id) return;
				updateTerminals(prev => {
					if (prev.some(t => t.id === payload.id)) return prev;
					return [...prev, payload];
				});
			}
		});

		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [cwd]);

	const activeTerminal = useMemo<OmpTerminalTab | null>(() => {
		if (!activeId) return terminals[0] ?? null;
		return terminals.find(t => t.id === activeId) ?? terminals[0] ?? null;
	}, [activeId, terminals]);

	// Auto-scroll viewport to bottom when output grows
	useEffect(() => {
		if (viewportRef.current) {
			viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
		}
	}, [activeTerminal?.output, activeTerminal?.id]);

	// Observe container size and notify PTY resize
	useEffect(() => {
		const el = viewportRef.current;
		const termId = activeTerminal?.id;
		if (!el || !termId || typeof ResizeObserver === "undefined" || !window.ompDesktop) return;

		const observer = new ResizeObserver(entries => {
			const rect = entries[0]?.contentRect;
			if (!rect) return;
			const cols = Math.max(40, Math.floor((rect.width - 28) / 7.6));
			const rows = Math.max(10, Math.floor((rect.height - 20) / 19));
			void window.ompDesktop.terminalResize({ id: termId, cols, rows });
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [activeTerminal?.id]);

	const handleCreateTerminal = useCallback(
		async (presetTitle = "bash", command?: string) => {
			if (typeof window === "undefined" || !window.ompDesktop) return;
			try {
				const created = await window.ompDesktop.terminalCreate({
					cwd: cwd || "/",
					title: presetTitle,
					command,
				});
				updateTerminals(prev => [...prev.filter(t => t.id !== created.id), created]);
				selectTerminal(created.id);
			} catch {
				// ignore
			}
		},
		[cwd, selectTerminal, updateTerminals],
	);

	const handleClearTerminal = useCallback(() => {
		if (!activeTerminal) return;
		setClearedOffsets(prev => ({
			...prev,
			[activeTerminal.id]: activeTerminal.output.length,
		}));
	}, [activeTerminal]);

	const handleKillTerminal = useCallback(
		async (idToKill?: string) => {
			const targetId = idToKill ?? activeTerminal?.id;
			if (!targetId || typeof window === "undefined" || !window.ompDesktop) return;
			try {
				await window.ompDesktop.terminalKill({ id: targetId });
				updateTerminals(prev => {
					const remaining = prev.filter(t => t.id !== targetId);
					if (activeId === targetId && remaining[0]) {
						selectTerminal(remaining[0].id);
					}
					return remaining;
				});
			} catch {
				// ignore
			}
		},
		[activeId, activeTerminal?.id, selectTerminal, updateTerminals],
	);

	const handleSendToChat = useCallback(() => {
		if (!activeTerminal) return;
		const offset = clearedOffsets[activeTerminal.id] ?? 0;
		const visibleRaw = activeTerminal.output.slice(offset);
		const cleanText = stripAnsi(visibleRaw).trim();
		if (!cleanText) return;

		const tail = cleanText.length > 4000 ? `...\n${cleanText.slice(-4000)}` : cleanText;
		const formatted = `Terminal output from \`${activeTerminal.title}\` (\`${activeTerminal.cwd}\`):\n\`\`\`text\n${tail}\n\`\`\``;

		if (onSendOutputToChat) {
			onSendOutputToChat(formatted, activeTerminal);
		} else if (typeof window !== "undefined" && window.ompDesktop && sessionId) {
			void window.ompDesktop.sendPrompt({
				sessionId,
				text: formatted,
				mode: "send",
			});
		}
		setSentNotice(true);
		window.setTimeout(() => setSentNotice(false), 1800);
	}, [activeTerminal, clearedOffsets, onSendOutputToChat, sessionId]);

	const writeToActivePty = useCallback(
		(data: string) => {
			if (!activeTerminal || typeof window === "undefined" || !window.ompDesktop) return;
			void window.ompDesktop.terminalWrite({ id: activeTerminal.id, data });
		},
		[activeTerminal],
	);

	const handleViewportKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			if (!activeTerminal) return;

			// Allow standard copy shortcut when user has selected text
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
				const selection = window.getSelection()?.toString();
				if (selection && selection.length > 0) {
					return;
				}
				e.preventDefault();
				writeToActivePty("\x03");
				return;
			}

			if (e.ctrlKey && !e.metaKey && !e.altKey) {
				const lower = e.key.toLowerCase();
				if (lower === "d") {
					e.preventDefault();
					writeToActivePty("\x04");
					return;
				}
				if (lower === "l") {
					e.preventDefault();
					handleClearTerminal();
					writeToActivePty("\x0c");
					return;
				}
				if (lower === "z") {
					e.preventDefault();
					writeToActivePty("\x1a");
					return;
				}
				if (lower === "u") {
					e.preventDefault();
					writeToActivePty("\x15");
					return;
				}
				if (lower === "a") {
					e.preventDefault();
					writeToActivePty("\x01");
					return;
				}
				if (lower === "e") {
					e.preventDefault();
					writeToActivePty("\x05");
					return;
				}
			}

			switch (e.key) {
				case "Enter":
					e.preventDefault();
					writeToActivePty("\r");
					return;
				case "Backspace":
					e.preventDefault();
					writeToActivePty("\x7f");
					return;
				case "Tab":
					e.preventDefault();
					writeToActivePty("\t");
					return;
				case "Escape":
					e.preventDefault();
					writeToActivePty("\x1b");
					return;
				case "ArrowUp":
					e.preventDefault();
					writeToActivePty("\x1b[A");
					return;
				case "ArrowDown":
					e.preventDefault();
					writeToActivePty("\x1b[B");
					return;
				case "ArrowRight":
					e.preventDefault();
					writeToActivePty("\x1b[C");
					return;
				case "ArrowLeft":
					e.preventDefault();
					writeToActivePty("\x1b[D");
					return;
				case "Home":
					e.preventDefault();
					writeToActivePty("\x1b[H");
					return;
				case "End":
					e.preventDefault();
					writeToActivePty("\x1b[F");
					return;
				case "Delete":
					e.preventDefault();
					writeToActivePty("\x1b[3~");
					return;
				default:
					break;
			}

			if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
				e.preventDefault();
				writeToActivePty(e.key);
			}
		},
		[activeTerminal, handleClearTerminal, writeToActivePty],
	);

	const handleViewportPaste = useCallback(
		(e: React.ClipboardEvent<HTMLDivElement>) => {
			const pasted = e.clipboardData.getData("text");
			if (pasted) {
				e.preventDefault();
				writeToActivePty(pasted);
			}
		},
		[writeToActivePty],
	);

	const handleRunQuickCommand = useCallback(
		(e: React.FormEvent) => {
			e.preventDefault();
			if (!commandInput.trim() && commandInput === "") {
				writeToActivePty("\r");
				return;
			}
			writeToActivePty(`${commandInput}\r`);
			setCommandHistory(prev => [commandInput, ...prev.slice(0, 49)]);
			setHistoryIndex(-1);
			setCommandInput("");
		},
		[commandInput, writeToActivePty],
	);

	const handleQuickInputKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLInputElement>) => {
			if (e.key === "ArrowUp") {
				if (commandHistory.length > 0 && historyIndex + 1 < commandHistory.length) {
					e.preventDefault();
					const nextIdx = historyIndex + 1;
					setHistoryIndex(nextIdx);
					setCommandInput(commandHistory[nextIdx] ?? "");
				}
			} else if (e.key === "ArrowDown") {
				if (historyIndex > 0) {
					e.preventDefault();
					const nextIdx = historyIndex - 1;
					setHistoryIndex(nextIdx);
					setCommandInput(commandHistory[nextIdx] ?? "");
				} else if (historyIndex === 0) {
					e.preventDefault();
					setHistoryIndex(-1);
					setCommandInput("");
				}
			}
		},
		[commandHistory, historyIndex],
	);

	const visibleOutput = useMemo(() => {
		if (!activeTerminal) return "";
		const offset = clearedOffsets[activeTerminal.id] ?? 0;
		return activeTerminal.output.slice(offset);
	}, [activeTerminal, clearedOffsets]);

	return (
		<div
			className={`codex-terminal-pane ${className}`.trim()}
			style={{
				display: "flex",
				flexDirection: "column",
				height: "100%",
				width: "100%",
				backgroundColor: "var(--color-codex-terminal-background, #18181b)",
				color: "var(--color-codex-terminal-foreground, #d4d4d8)",
				overflow: "hidden",
			}}
		>
			{/* Top Multi-Tab Bar & Actions */}
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
					padding: "6px 10px",
					borderBottom: "1px solid rgba(255, 255, 255, 0.09)",
					backgroundColor: "var(--color-surface-elevated, #202023)",
					flexShrink: 0,
				}}
			>
				{/* Terminal Tabs */}
				<div
					style={{
						display: "flex",
						alignItems: "center",
						gap: "4px",
						overflowX: "auto",
						flex: 1,
						minWidth: 0,
					}}
				>
					{terminals.map(tab => {
						const isActive = tab.id === activeTerminal?.id;
						return (
							<div
								key={tab.id}
								onClick={() => selectTerminal(tab.id)}
								style={{
									display: "inline-flex",
									alignItems: "center",
									gap: "6px",
									padding: "4px 10px",
									borderRadius: "6px",
									cursor: "pointer",
									fontSize: "12px",
									fontFamily: "var(--font-mono)",
									backgroundColor: isActive
										? "var(--color-codex-terminal-background, #18181b)"
										: "rgba(255,255,255,0.03)",
									border: isActive ? "1px solid rgba(255,255,255,0.16)" : "1px solid transparent",
									color: isActive ? "#ffffff" : "var(--color-text-tertiary, #9e9e9e)",
									whiteSpace: "nowrap",
								}}
							>
								<span
									style={{
										width: "7px",
										height: "7px",
										borderRadius: "50%",
										backgroundColor: tab.isRunning ? "#10b981" : "#6b7280",
									}}
								/>
								<span>{tab.title || "bash"}</span>
								{tab.isAcpOwned && (
									<span
										style={{
											fontSize: "9.5px",
											fontWeight: 700,
											padding: "1px 5px",
											borderRadius: "4px",
											backgroundColor: "rgba(51, 156, 255, 0.2)",
											color: "#339cff",
										}}
									>
										ACP
									</span>
								)}
								{!tab.isRunning && tab.exitCode !== undefined && tab.exitCode !== null && (
									<span style={{ fontSize: "10px", color: tab.exitCode === 0 ? "#9ca3af" : "#ef4444" }}>
										({tab.exitCode})
									</span>
								)}
								<button
									type="button"
									title="Kill terminal tab"
									onClick={e => {
										e.stopPropagation();
										void handleKillTerminal(tab.id);
									}}
									style={{
										background: "transparent",
										border: "none",
										color: "var(--color-text-tertiary)",
										fontSize: "11px",
										cursor: "pointer",
										padding: "0 2px",
									}}
								>
									✕
								</button>
							</div>
						);
					})}

					<button
						type="button"
						onClick={() => void handleCreateTerminal("bash")}
						title="New bash terminal"
						style={{
							padding: "4px 8px",
							borderRadius: "6px",
							border: "1px solid rgba(255,255,255,0.12)",
							backgroundColor: "rgba(255,255,255,0.05)",
							color: "var(--color-codex-terminal-foreground, #d4d4d8)",
							fontSize: "11.5px",
							cursor: "pointer",
							whiteSpace: "nowrap",
						}}
					>
						+ New Terminal
					</button>

					<button
						type="button"
						onClick={() => void handleCreateTerminal("omp", "omp")}
						title="Launch omp TUI in a new terminal tab"
						style={{
							padding: "4px 8px",
							borderRadius: "6px",
							border: "1px solid rgba(16, 163, 127, 0.3)",
							backgroundColor: "rgba(16, 163, 127, 0.1)",
							color: "#10b981",
							fontSize: "11.5px",
							cursor: "pointer",
							whiteSpace: "nowrap",
						}}
					>
						+ omp
					</button>
				</div>

				{/* Right Terminal Action Buttons: Clear, Kill, Send output to chat */}
				<div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
					<button
						type="button"
						onClick={handleClearTerminal}
						style={{
							padding: "4px 9px",
							borderRadius: "6px",
							border: "1px solid rgba(255,255,255,0.12)",
							backgroundColor: "transparent",
							color: "var(--color-text-tertiary, #9e9e9e)",
							fontSize: "11.5px",
							cursor: "pointer",
						}}
					>
						Clear
					</button>
					<button
						type="button"
						onClick={() => void handleKillTerminal()}
						disabled={!activeTerminal}
						style={{
							padding: "4px 9px",
							borderRadius: "6px",
							border: "1px solid rgba(239, 68, 68, 0.35)",
							backgroundColor: "rgba(239, 68, 68, 0.1)",
							color: "#f87171",
							fontSize: "11.5px",
							cursor: activeTerminal ? "pointer" : "not-allowed",
						}}
					>
						Kill
					</button>
					<button
						type="button"
						onClick={handleSendToChat}
						disabled={!activeTerminal}
						style={{
							padding: "4px 10px",
							borderRadius: "6px",
							border: "1px solid rgba(16, 163, 127, 0.4)",
							backgroundColor: "rgba(16, 163, 127, 0.15)",
							color: sentNotice ? "#10b981" : "#ffffff",
							fontSize: "11.5px",
							fontWeight: 500,
							cursor: activeTerminal ? "pointer" : "not-allowed",
						}}
					>
						{sentNotice ? "Sent to chat ✓" : "Send output to chat"}
					</button>
				</div>
			</div>

			{/* Interactive Terminal Viewport */}
			<div
				ref={viewportRef}
				tabIndex={0}
				onFocus={() => setViewportFocused(true)}
				onBlur={() => setViewportFocused(false)}
				onKeyDown={handleViewportKeyDown}
				onPaste={handleViewportPaste}
				style={{
					flex: 1,
					overflowY: "auto",
					padding: "8px 10px",
					outline: "none",
					border: viewportFocused ? "1px solid rgba(51, 156, 255, 0.35)" : "1px solid transparent",
					cursor: "text",
					position: "relative",
				}}
			>
				{activeTerminal ? (
					<AnsiBlock text={visibleOutput} showCopyButton={false} showLineNumbers={false} wrapLines={true} />
				) : (
					<div
						style={{
							height: "100%",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							color: "var(--color-text-tertiary, #9e9e9e)",
							fontSize: "13px",
						}}
					>
						No open terminal sessions. Click &ldquo;+ New Terminal&rdquo; to launch a PTY shell.
					</div>
				)}
			</div>

			{/* Bottom Quick Command Input Bar */}
			<form
				onSubmit={handleRunQuickCommand}
				style={{
					display: "flex",
					alignItems: "center",
					gap: "8px",
					padding: "7px 10px",
					borderTop: "1px solid rgba(255,255,255,0.09)",
					backgroundColor: "var(--color-surface-elevated, #202023)",
					flexShrink: 0,
				}}
			>
				<span
					style={{
						fontFamily: "var(--font-mono)",
						fontSize: "12.5px",
						color: "#10b981",
						fontWeight: 600,
						userSelect: "none",
					}}
				>
					{activeTerminal?.cwd ? `${activeTerminal.cwd.split("/").pop() || "/"} $` : "$"}
				</span>
				<input
					type="text"
					value={commandInput}
					onChange={e => setCommandInput(e.target.value)}
					onKeyDown={handleQuickInputKeyDown}
					placeholder="Run command or click viewport above to type directly in PTY..."
					disabled={!activeTerminal}
					style={{
						flex: 1,
						padding: "5px 10px",
						borderRadius: "6px",
						border: "1px solid rgba(255,255,255,0.14)",
						backgroundColor: "var(--color-codex-terminal-background, #18181b)",
						color: "var(--color-codex-terminal-foreground, #d4d4d8)",
						fontFamily: "var(--font-mono)",
						fontSize: "12.5px",
					}}
				/>
				<button
					type="button"
					onClick={() => writeToActivePty("\x03")}
					disabled={!activeTerminal}
					title="Send SIGINT (Ctrl+C)"
					style={{
						padding: "4px 8px",
						borderRadius: "5px",
						border: "1px solid rgba(255,255,255,0.14)",
						backgroundColor: "rgba(255,255,255,0.05)",
						color: "var(--color-text-tertiary)",
						fontFamily: "var(--font-mono)",
						fontSize: "11px",
						cursor: "pointer",
					}}
				>
					^C
				</button>
				<button
					type="submit"
					disabled={!activeTerminal}
					style={{
						padding: "5px 12px",
						borderRadius: "6px",
						border: "none",
						backgroundColor: "var(--codex-theme-accent-color, #10a37f)",
						color: "#ffffff",
						fontSize: "12px",
						fontWeight: 500,
						cursor: activeTerminal ? "pointer" : "not-allowed",
					}}
				>
					Run
				</button>
			</form>
		</div>
	);
}

export default TerminalPane;
