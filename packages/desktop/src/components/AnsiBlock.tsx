import React, { useMemo, useState, useCallback } from "react";

export interface AnsiStyleState {
	fg?: string;
	bg?: string;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	underline?: boolean;
	inverse?: boolean;
	strikethrough?: boolean;
}

export interface AnsiSpan {
	text: string;
	style: AnsiStyleState;
}

export interface AnsiParsedLine {
	lineNumber: number;
	spans: AnsiSpan[];
}

export interface AnsiBlockProps {
	text: string;
	showLineNumbers?: boolean;
	showCopyButton?: boolean;
	maxHeight?: string | number;
	className?: string;
	title?: string;
	wrapLines?: boolean;
	autoScrollToBottom?: boolean;
}

const ANSI_STD_COLOR_VARS: readonly string[] = [
	"var(--color-codex-terminal-ansi-black, #000000)",
	"var(--color-codex-terminal-ansi-red, #ff6666)",
	"var(--color-codex-terminal-ansi-green, #94f494)",
	"var(--color-codex-terminal-ansi-yellow, #f4f47b)",
	"var(--color-codex-terminal-ansi-blue, #9e9eff)",
	"var(--color-codex-terminal-ansi-magenta, #db6bdb)",
	"var(--color-codex-terminal-ansi-cyan, #81eeee)",
	"var(--color-codex-terminal-ansi-white, #d6d6d6)",
];

const ANSI_BRIGHT_COLOR_VARS: readonly string[] = [
	"var(--color-codex-terminal-ansi-bright-black, #6e6e6e)",
	"var(--color-codex-terminal-ansi-bright-red, #ffa8a8)",
	"var(--color-codex-terminal-ansi-bright-green, #00ff00)",
	"var(--color-codex-terminal-ansi-bright-yellow, #ffffa8)",
	"var(--color-codex-terminal-ansi-bright-blue, #9494ff)",
	"var(--color-codex-terminal-ansi-bright-magenta, #ffb3ff)",
	"var(--color-codex-terminal-ansi-bright-cyan, #adffff)",
	"var(--color-codex-terminal-ansi-bright-white, #ffffff)",
];

const CUBE_STEPS: readonly number[] = [0, 95, 135, 175, 215, 255];

export function resolveAnsi256Color(index: number): string {
	const clamped = Math.max(0, Math.min(255, index | 0));
	if (clamped < 8) {
		return ANSI_STD_COLOR_VARS[clamped] ?? ANSI_STD_COLOR_VARS[7]!;
	}
	if (clamped < 16) {
		return ANSI_BRIGHT_COLOR_VARS[clamped - 8] ?? ANSI_BRIGHT_COLOR_VARS[7]!;
	}
	if (clamped < 232) {
		const c = clamped - 16;
		const rIdx = Math.floor(c / 36) % 6;
		const gIdx = Math.floor(c / 6) % 6;
		const bIdx = c % 6;
		const r = CUBE_STEPS[rIdx] ?? 0;
		const g = CUBE_STEPS[gIdx] ?? 0;
		const b = CUBE_STEPS[bIdx] ?? 0;
		return `rgb(${r}, ${g}, ${b})`;
	}
	const gray = 8 + (clamped - 232) * 10;
	return `rgb(${gray}, ${gray}, ${gray})`;
}

function stylesEqual(a: AnsiStyleState, b: AnsiStyleState): boolean {
	return (
		a.fg === b.fg &&
		a.bg === b.bg &&
		Boolean(a.bold) === Boolean(b.bold) &&
		Boolean(a.dim) === Boolean(b.dim) &&
		Boolean(a.italic) === Boolean(b.italic) &&
		Boolean(a.underline) === Boolean(b.underline) &&
		Boolean(a.inverse) === Boolean(b.inverse) &&
		Boolean(a.strikethrough) === Boolean(b.strikethrough)
	);
}

function cloneStyle(s: AnsiStyleState): AnsiStyleState {
	return {
		fg: s.fg,
		bg: s.bg,
		bold: s.bold,
		dim: s.dim,
		italic: s.italic,
		underline: s.underline,
		inverse: s.inverse,
		strikethrough: s.strikethrough,
	};
}

function applySgrParams(params: number[], state: AnsiStyleState): void {
	if (params.length === 0) {
		state.fg = undefined;
		state.bg = undefined;
		state.bold = false;
		state.dim = false;
		state.italic = false;
		state.underline = false;
		state.inverse = false;
		state.strikethrough = false;
		return;
	}

	let i = 0;
	while (i < params.length) {
		const code = params[i] ?? 0;
		if (code === 0) {
			state.fg = undefined;
			state.bg = undefined;
			state.bold = false;
			state.dim = false;
			state.italic = false;
			state.underline = false;
			state.inverse = false;
			state.strikethrough = false;
		} else if (code === 1) {
			state.bold = true;
		} else if (code === 2) {
			state.dim = true;
		} else if (code === 3) {
			state.italic = true;
		} else if (code === 4) {
			state.underline = true;
		} else if (code === 7) {
			state.inverse = true;
		} else if (code === 9) {
			state.strikethrough = true;
		} else if (code === 21 || code === 22) {
			state.bold = false;
			state.dim = false;
		} else if (code === 23) {
			state.italic = false;
		} else if (code === 24) {
			state.underline = false;
		} else if (code === 27) {
			state.inverse = false;
		} else if (code === 29) {
			state.strikethrough = false;
		} else if (code >= 30 && code <= 37) {
			state.fg = ANSI_STD_COLOR_VARS[code - 30];
		} else if (code === 39) {
			state.fg = undefined;
		} else if (code >= 40 && code <= 47) {
			state.bg = ANSI_STD_COLOR_VARS[code - 40];
		} else if (code === 49) {
			state.bg = undefined;
		} else if (code >= 90 && code <= 97) {
			state.fg = ANSI_BRIGHT_COLOR_VARS[code - 90];
		} else if (code >= 100 && code <= 107) {
			state.bg = ANSI_BRIGHT_COLOR_VARS[code - 100];
		} else if (code === 38 || code === 48) {
			const isFg = code === 38;
			const mode = params[i + 1];
			if (mode === 5 && i + 2 < params.length) {
				const colorIdx = params[i + 2] ?? 0;
				const resolved = resolveAnsi256Color(colorIdx);
				if (isFg) state.fg = resolved;
				else state.bg = resolved;
				i += 2;
			} else if (mode === 2 && i + 4 < params.length) {
				const r = Math.max(0, Math.min(255, params[i + 2] ?? 0));
				const g = Math.max(0, Math.min(255, params[i + 3] ?? 0));
				const b = Math.max(0, Math.min(255, params[i + 4] ?? 0));
				const resolved = `rgb(${r}, ${g}, ${b})`;
				if (isFg) state.fg = resolved;
				else state.bg = resolved;
				i += 4;
			}
		}
		i += 1;
	}
}

interface StyledCell {
	ch: string;
	style: AnsiStyleState;
}

function cellsToSpans(cells: StyledCell[]): AnsiSpan[] {
	if (cells.length === 0) {
		return [];
	}
	const spans: AnsiSpan[] = [];
	let currentText = cells[0]!.ch;
	let currentStyle = cells[0]!.style;

	for (let i = 1; i < cells.length; i++) {
		const cell = cells[i]!;
		if (stylesEqual(currentStyle, cell.style)) {
			currentText += cell.ch;
		} else {
			spans.push({ text: currentText, style: currentStyle });
			currentText = cell.ch;
			currentStyle = cell.style;
		}
	}
	spans.push({ text: currentText, style: currentStyle });
	return spans;
}

/**
 * Strips all ANSI escape sequences and resolves carriage-return overwrites for clean clipboard copy.
 */
export function stripAnsi(input: string): string {
	if (!input) return "";
	const parsed = parseAnsiToLines(input);
	return parsed.map(line => line.spans.map(s => s.text).join("")).join("\n");
}

/**
 * Parses raw terminal text with ANSI SGR codes, carriage-return (\r) line overwrites,
 * backspace (\b), and line erase (\x1b[K) into structured styled lines.
 */
export function parseAnsiToLines(input: string): AnsiParsedLine[] {
	if (!input) {
		return [{ lineNumber: 1, spans: [] }];
	}

	// Strip OSC sequences (\x1b]...\x07 or \x1b]...\x1b\\)
	const cleaned = input.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

	const styleState: AnsiStyleState = {};
	let activeStyleSnapshot: AnsiStyleState = {};
	const completedLines: AnsiParsedLine[] = [];
	let currentCells: StyledCell[] = [];
	let cursorCol = 0;

	const len = cleaned.length;
	let idx = 0;

	while (idx < len) {
		const ch = cleaned[idx]!;

		if (ch === "\x1b") {
			const next = cleaned[idx + 1];
			if (next === "[") {
				// CSI sequence: \x1b[ ... final byte in 0x40-0x7E
				let seqEnd = idx + 2;
				while (seqEnd < len) {
					const code = cleaned.charCodeAt(seqEnd);
					if (code >= 0x40 && code <= 0x7e) {
						break;
					}
					seqEnd += 1;
				}
				if (seqEnd < len) {
					const paramStr = cleaned.slice(idx + 2, seqEnd);
					const finalChar = cleaned[seqEnd]!;
					if (finalChar === "m") {
						const rawParts =
							paramStr.length === 0
								? [0]
								: paramStr.split(";").map(part => {
										const parsed = Number.parseInt(part, 10);
										return Number.isNaN(parsed) ? 0 : parsed;
									});
						applySgrParams(rawParts, styleState);
						activeStyleSnapshot = cloneStyle(styleState);
					} else if (finalChar === "K") {
						const mode = paramStr === "" ? 0 : Number.parseInt(paramStr, 10);
						if (mode === 0) {
							currentCells.length = cursorCol;
						} else if (mode === 1) {
							const blankStyle: AnsiStyleState = {};
							for (let c = 0; c <= cursorCol && c < currentCells.length; c++) {
								currentCells[c] = { ch: " ", style: blankStyle };
							}
						} else if (mode === 2) {
							currentCells = [];
							cursorCol = 0;
						}
					} else if (finalChar === "G") {
						const targetCol = Math.max(1, Number.parseInt(paramStr || "1", 10)) - 1;
						cursorCol = targetCol;
					}
					idx = seqEnd + 1;
					continue;
				}
			}
			// Unrecognized short escape
			idx += 1;
			continue;
		}

		if (ch === "\r") {
			if (cleaned[idx + 1] === "\n") {
				completedLines.push({
					lineNumber: completedLines.length + 1,
					spans: cellsToSpans(currentCells),
				});
				currentCells = [];
				cursorCol = 0;
				idx += 2;
				continue;
			}
			// Standalone carriage return overwrites from start of current line
			cursorCol = 0;
			idx += 1;
			continue;
		}

		if (ch === "\n") {
			completedLines.push({
				lineNumber: completedLines.length + 1,
				spans: cellsToSpans(currentCells),
			});
			currentCells = [];
			cursorCol = 0;
			idx += 1;
			continue;
		}

		if (ch === "\b") {
			if (cursorCol > 0) {
				cursorCol -= 1;
			}
			idx += 1;
			continue;
		}

		if (ch === "\t") {
			const spacesToInsert = 4 - (cursorCol % 4);
			for (let s = 0; s < spacesToInsert; s++) {
				if (cursorCol < currentCells.length) {
					currentCells[cursorCol] = { ch: " ", style: activeStyleSnapshot };
				} else {
					currentCells.push({ ch: " ", style: activeStyleSnapshot });
				}
				cursorCol += 1;
			}
			idx += 1;
			continue;
		}

		// Printable character
		while (currentCells.length < cursorCol) {
			currentCells.push({ ch: " ", style: {} });
		}
		if (cursorCol < currentCells.length) {
			currentCells[cursorCol] = { ch, style: activeStyleSnapshot };
		} else {
			currentCells.push({ ch, style: activeStyleSnapshot });
		}
		cursorCol += 1;
		idx += 1;
	}

	completedLines.push({
		lineNumber: completedLines.length + 1,
		spans: cellsToSpans(currentCells),
	});

	return completedLines;
}

function spanToInlineStyle(style: AnsiStyleState): React.CSSProperties {
	const css: React.CSSProperties = {};
	const defaultFg = "var(--color-codex-terminal-foreground, #d4d4d8)";
	const defaultBg = "var(--color-codex-terminal-background, #18181b)";

	if (style.inverse) {
		css.color = style.bg ?? defaultBg;
		css.backgroundColor = style.fg ?? defaultFg;
	} else {
		if (style.fg) css.color = style.fg;
		if (style.bg) css.backgroundColor = style.bg;
	}

	if (style.bold) {
		css.fontWeight = 600;
	}
	if (style.dim) {
		css.opacity = 0.65;
	}
	if (style.italic) {
		css.fontStyle = "italic";
	}

	const decorations: string[] = [];
	if (style.underline) decorations.push("underline");
	if (style.strikethrough) decorations.push("line-through");
	if (decorations.length > 0) {
		css.textDecoration = decorations.join(" ");
	}

	return css;
}

export function AnsiBlock({
	text,
	showLineNumbers = false,
	showCopyButton = true,
	maxHeight,
	className = "",
	title,
	wrapLines = true,
}: AnsiBlockProps): React.ReactElement {
	const [copied, setCopied] = useState(false);
	const [lineNumbersVisible, setLineNumbersVisible] = useState(showLineNumbers);

	const lines = useMemo(() => parseAnsiToLines(text), [text]);

	const handleCopy = useCallback(async () => {
		const plain = stripAnsi(text);
		try {
			await navigator.clipboard.writeText(plain);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1800);
		} catch {
			// Fallback copy
			const textarea = document.createElement("textarea");
			textarea.value = plain;
			document.body.appendChild(textarea);
			textarea.select();
			document.execCommand("copy");
			document.body.removeChild(textarea);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1800);
		}
	}, [text]);

	const containerStyle: React.CSSProperties = {
		backgroundColor: "var(--color-codex-terminal-background, #18181b)",
		color: "var(--color-codex-terminal-foreground, #d4d4d8)",
		fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)",
		fontSize: "var(--codex-chat-code-font-size, 12.5px)",
		lineHeight: "1.55",
		borderRadius: "var(--radius-md, 8px)",
		border: "1px solid var(--color-border-subtle, rgba(255, 255, 255, 0.08))",
		position: "relative",
		overflow: "hidden",
	};

	const viewportStyle: React.CSSProperties = {
		maxHeight: typeof maxHeight === "number" ? `${maxHeight}px` : maxHeight,
		overflowY: maxHeight ? "auto" : "visible",
		overflowX: wrapLines ? "hidden" : "auto",
		padding: "10px 12px",
		margin: 0,
		whiteSpace: wrapLines ? "pre-wrap" : "pre",
		wordBreak: wrapLines ? "break-word" : "normal",
	};

	const gutterWidthCh = Math.max(2, String(lines.length).length);

	return (
		<div className={`codex-ansi-block ${className}`.trim()} style={containerStyle}>
			{(title || showCopyButton) && (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						padding: "5px 10px",
						borderBottom: "1px solid rgba(255, 255, 255, 0.07)",
						backgroundColor: "rgba(255, 255, 255, 0.02)",
						fontSize: "11px",
						color: "var(--color-text-tertiary, #9e9e9e)",
					}}
				>
					<span style={{ fontWeight: 500, letterSpacing: "0.01em", overflow: "hidden", textOverflow: "ellipsis" }}>
						{title ?? "Terminal Output"}
					</span>
					<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
						<button
							type="button"
							onClick={() => setLineNumbersVisible(v => !v)}
							title="Toggle line numbers"
							style={{
								background: lineNumbersVisible ? "rgba(255, 255, 255, 0.1)" : "transparent",
								color: lineNumbersVisible ? "#ffffff" : "var(--color-text-tertiary, #9e9e9e)",
								border: "1px solid rgba(255, 255, 255, 0.1)",
								borderRadius: "4px",
								padding: "2px 6px",
								fontSize: "10.5px",
								cursor: "pointer",
								fontFamily: "var(--font-mono)",
							}}
						>
							#
						</button>
						{showCopyButton && (
							<button
								type="button"
								onClick={handleCopy}
								title="Copy plain output"
								style={{
									display: "inline-flex",
									alignItems: "center",
									gap: "4px",
									background: "rgba(255, 255, 255, 0.06)",
									color: copied
										? "var(--color-codex-terminal-ansi-green, #94f494)"
										: "var(--color-codex-terminal-foreground, #d4d4d8)",
									border: "1px solid rgba(255, 255, 255, 0.1)",
									borderRadius: "4px",
									padding: "2px 8px",
									fontSize: "11px",
									cursor: "pointer",
								}}
							>
								{copied ? "Copied" : "Copy"}
							</button>
						)}
					</div>
				</div>
			)}

			<div style={viewportStyle}>
				{lines.map(line => (
					<div
						key={line.lineNumber}
						style={{
							display: "flex",
							alignItems: "baseline",
							minHeight: "19px",
						}}
					>
						{lineNumbersVisible && (
							<span
								style={{
									userSelect: "none",
									width: `${gutterWidthCh + 1.5}ch`,
									flexShrink: 0,
									textAlign: "right",
									paddingRight: "1.2ch",
									color: "rgba(255, 255, 255, 0.28)",
									fontSize: "11px",
								}}
							>
								{line.lineNumber}
							</span>
						)}
						<span style={{ flex: 1, minWidth: 0 }}>
							{line.spans.length === 0
								? "\u00a0"
								: line.spans.map((span, idx) => (
										<span key={idx} style={spanToInlineStyle(span.style)}>
											{span.text}
										</span>
									))}
						</span>
					</div>
				))}
			</div>
		</div>
	);
}

export default AnsiBlock;
