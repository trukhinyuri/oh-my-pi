import type { ImageContent } from "@oh-my-pi/pi-ai";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import { BracketedPasteHandler } from "../bracketed-paste";
import {
	compactImageMarkers,
	formatVisionMarker,
	PLACEHOLDER_REGEX,
	renderPlaceholders,
} from "../prompt/composer-attachments";
import { extractImagePastePathsFromText } from "../prompt/custom-editor";
import {
	type AutocompleteProvider,
	type Component,
	Editor,
	Ellipsis,
	type Focusable,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	padding,
	parseSgrMouse,
	renderInlineMarkdown,
	replaceTabs,
	ScrollView,
	type SgrMouseEvent,
	type Tab,
	TabBar,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../index";
/** One selectable answer in an ask dialog. */
export interface ExtensionAskDialogOption {
	label: string;
	description?: string;
	preview?: string;
}

/** Question and answer choices displayed by the ask dialog. */
export interface ExtensionAskDialogQuestion {
	id: string;
	question: string;
	header?: string;
	options: ExtensionAskDialogOption[];
	multi?: boolean;
	recommended?: number;
}

/** Prompt text and the images pasted into it (custom answers and notes). */
export interface AskDialogPromptValue {
	text: string;
	images?: ImageContent[];
}

/** A prompt left without submitting: what it still held, offered again when the custom answer reopens. */
export interface AskDialogPromptDraft {
	draft: AskDialogPromptValue;
}

/** Submitted answer to one dialog question. */
export interface ExtensionAskDialogResultItem {
	id: string;
	question: string;
	options: string[];
	multi: boolean;
	selectedOptions: string[];
	customInput?: string;
	customInputImages?: ImageContent[];
	note?: string;
	noteImages?: ImageContent[];
	/** Label of the option the note is on; unset when it is on the custom answer. */
	noteOption?: string;
	timedOut?: boolean;
}

/** Answers submitted from the dialog. */
export interface ExtensionAskDialogSubmitResult {
	kind: "submit";
	results: ExtensionAskDialogResultItem[];
	operatorElapsedMs?: number;
}

/** Request to discuss the question instead of answering it. */
export interface ExtensionAskDialogChatResult {
	kind: "chat";
}

/** Request to revisit the previous answered step (`← Назад`). */
export interface ExtensionAskDialogBackResult {
	kind: "back";
	draft?: ExtensionAskDialogResultItem;
	operatorElapsedMs?: number;
	/** Empty on navigation results so callers narrowing `result.kind !== "chat"` read `results[0] === undefined` safely. */
	results: ExtensionAskDialogResultItem[];
}

/** Request to defer the current question for later (`Отложить`). */
export interface ExtensionAskDialogDeferResult {
	kind: "defer";
	questionId: string;
	draft?: ExtensionAskDialogResultItem;
	operatorElapsedMs?: number;
	/** Empty on navigation results so callers narrowing `result.kind !== "chat"` read `results[0] === undefined` safely. */
	results: ExtensionAskDialogResultItem[];
}

/** Completed dialog action, distinct from cancellation. */
export type ExtensionAskDialogResult =
	| ExtensionAskDialogSubmitResult
	| ExtensionAskDialogChatResult
	| ExtensionAskDialogBackResult
	| ExtensionAskDialogDeferResult;
import { disambiguateDisplayLabels, expandKeyHint, sanitizeCarriageReturns } from "../render/render-utils";
import { getTabBarTheme } from "../chrome/shared";
import { getEditorTheme, getMarkdownTheme, highlightCode, theme } from "../theme/theme";
import {
	matchesAppExternalEditor,
	matchesAppFollowUp,
	matchesAppToolsExpand,
	matchesSelectCancel,
	matchesSelectDown,
	matchesSelectPageDown,
	matchesSelectPageUp,
	matchesSelectUp,
} from "../keybinding-matchers";
import { optionMarker } from "../tools/ask";
import { CountdownTimer } from "../chrome/countdown-timer";
import { editorKey, editorKeys } from "../chrome/keybinding-hints";
import { formatKeyHint, formatKeyHints, formatTooltipKey } from "../app-keybindings";
import { OverlayPanel, PanelDivider, PanelRows } from "../chrome/overlay-box";
import { handleTabSwitchKey } from "../chrome/selector-helpers";
import { col, node, span, text } from "../native/describe";
import {
	type DescribeContext,
	leafKey,
	type NativeChild,
	type NativeNode,
	type NativeUiEvent,
	type TspSpan,
} from "../native/node";
import { actionBar, actionButton } from "../native/overlay";
import { getKeybindings } from "../keybindings";
import { extractPrintableText } from "../keys";
import { plainText } from "../native/spans";

/** Post-mount arming window (ms) during which printable keys, Space, and Enter route to the draft handler
 *  until the user explicitly navigates (`Up`/`Down`/`Left`/`Right`/`Tab`) or clicks the dialog. */
export const ASK_ARM_MS = 400;

const OTHER_OPTION = "Other (type your own)";
const SUBMIT_OPTION = "Submit";
const RECOMMENDED_SUFFIX = " (Recommended)";
/** Native labels: the free-text row and the answers-review tab. */
const OTHER_LABEL = "Other…";
const REVIEW_TAB = "Review";

// Action rows appended by the guest race participant. An option sanitizing
// to one of these must disambiguate identically on both sides, or the same
// question renders different rows depending on who answers.
const GUEST_ACTION_LABELS = ["Chat about this", "Next →"];

/** Fraction of the terminal the dialog may occupy. The box height is fixed
 *  at spawn from the tallest tab's content (re-measured only on viewport
 *  resize) and clamped to this ratio; it rises from the bottom as a stable
 *  panel that never resizes on tab switches or cursor moves. */
const DIALOG_HEIGHT_RATIO = 0.7;
const MIN_DIALOG_ROWS = 12;
const MIN_BODY_ROWS = 5;
const MAX_HEADER_CHIP_WIDTH = 16;
/** Maximum number of wrapped lines for an in-body question header, so a long
 *  or multi-line question cannot push the option list off-screen. Mirrors the
 *  row-cap pattern of the prompt editor's title (`boundPromptTitle`). */
const MAX_HEADER_ROWS = 4;
/** Maximum number of wrapped lines shown for an option description before
 *  Ctrl+O expansion. Mirrors the header row-cap above so long descriptions
 *  cannot push later options off-screen. */
const MAX_DESC_ROWS = 2;

/** What a custom-answer or note prompt asks: the host shows `title` over `question` (`HookEditorOptions.question`). */
export interface AskDialogPrompt {
	/** `Custom answer`, `Note for <option>`. */
	title: string;
	/** The question being answered, verbatim. */
	question: string;
}

export interface AskDialogCallbacks {
	onSubmit(result: ExtensionAskDialogSubmitResult): void;
	onNavigate?(result: ExtensionAskDialogBackResult | ExtensionAskDialogDeferResult): void;
	onCancel(): void;
	/** Resolves the submitted text; on cancel, the editor's draft, or `undefined` when none is kept. */
	onPrompt(prompt: AskDialogPrompt, prefill?: string): Promise<string | AskDialogPromptDraft | undefined>;
	/** Prompt that accepts pasted images; without it, prompts use `onPrompt`. Resolves like `onPrompt`. */
	onImagePrompt?(
		prompt: AskDialogPrompt,
		prefill: AskDialogPromptValue | undefined,
	): Promise<AskDialogPromptValue | AskDialogPromptDraft | undefined>;
}

/**
 * Routes typing to a composer draft that was in progress when the dialog
 * opened, so in-flight keystrokes never answer by accident. The up/down select
 * keys are the explicit hand-off: they release the guard for the rest of the
 * dialog's life and the draft stays parked (intact) beneath it.
 */
export interface AskDialogInputGuard {
	isBlocked(): boolean;
	handleInput(keyData: string): void;
	/** Optional check for push-to-talk keys while a single-select option row has no use for Space. */
	matchesPushToTalk?(keyData: string): boolean;
	/** Shown after the release keys while the guard holds input. */
	hint: string;
	/** Mirror the guard's blocked state onto the proxied draft surface each
	 *  render, so a draft that owns input shows a visible insertion cursor even
	 *  though this dialog holds TUI focus, and drops it once the dialog takes over. */
	syncPresentation?(blocked: boolean): void;
}

export interface AskDialogOptions {
	timeout?: number;
	onTimeout?: () => void;
	tui?: TUI;
	inputGuard?: AskDialogInputGuard;
	onDraftInput?: (keyData: string) => void;
	armingDelayMs?: number;
	autoInlineOther?: boolean;
	tripleEnterConfirm?: boolean;
	confirmDecayMs?: number;
	undoCountdownMs?: number;
	canGoBack?: boolean;
	previousStepLabel?: string;
	allowDefer?: boolean;
	deferredCount?: number;
	priorOperatorElapsedMs?: number;
	stageStartedAtMs?: number;
	now?: () => number;
	autocompleteProvider?: AutocompleteProvider;
	acceptImages?: boolean;
	externalEditor?: (text: string) => Promise<string | null>;
	onPasteImage?: () => Promise<boolean>;
	onPasteImagePath?: (path: string) => void | Promise<void>;
}

interface QuestionState {
	selectedOptions: Set<string>;
	customInput: string | undefined;
	customInputImages: ImageContent[] | undefined;
	rawImages: ImageContent[];
	inlineEditor: Editor;
	inlineCustomDirty?: boolean;
	/** Unsubmitted custom answer left by a cancelled prompt; prefills the next one over `customInput`. */
	customDraft: AskDialogPromptValue | undefined;
	note: string | undefined;
	noteImages: ImageContent[] | undefined;
	noteRowKey: string | undefined;
	cursorIndex: number;
	scrollOffset: number;
	manualScroll: boolean;
	timedOut: boolean;
}

type QuestionRowKind = "option" | "other";

interface QuestionRow {
	kind: QuestionRowKind;
	key: string;
	label: string;
	optionIndex: number | undefined;
}

interface RenderedList {
	lines: string[];
	scrollOffset: number;
	indicator: string;
}

interface PreviewSegment {
	kind: "markdown" | "code";
	text: string;
	language: string | undefined;
}

type PreviewRenderCache = Map<string, Map<number, readonly string[]>>;

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(value, max));
}

function formatElapsedClock(totalSeconds: number): string {
	const clamped = Math.max(0, Math.floor(totalSeconds));
	const hours = Math.floor(clamped / 3600);
	const minutes = Math.floor((clamped % 3600) / 60);
	const seconds = clamped % 60;
	const mm = String(minutes).padStart(2, "0");
	const ss = String(seconds).padStart(2, "0");
	return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Full tab label; the ANSI tab strip and review list clip it to a chip. */
function questionTabName(question: ExtensionAskDialogQuestion, index: number): string {
	return replaceTabs(question.header?.trim() || sanitizeCarriageReturns(question.id) || `Q${index + 1}`);
}

function questionTabLabel(question: ExtensionAskDialogQuestion, index: number): string {
	return truncateToWidth(questionTabName(question, index), MAX_HEADER_CHIP_WIDTH, Ellipsis.Unicode);
}

function wrapQuestionTitle(question: ExtensionAskDialogQuestion, width: number): string[] {
	return renderPreviewContent(sanitizeCarriageReturns(question.question), Math.max(1, width));
}

function renderQuestionTitle(question: ExtensionAskDialogQuestion, width: number, maxRows = MAX_HEADER_ROWS): string[] {
	const wrapped = wrapQuestionTitle(question, width);
	if (wrapped.length <= maxRows) return wrapped;
	return [
		...wrapped.slice(0, maxRows - 1),
		truncateToWidth(wrapped.slice(maxRows - 1).join(" "), Math.max(1, width), Ellipsis.Unicode),
	];
}
/** Wrap an option description exactly as the option list renders it, so
 *  overflow detection and expanded rendering stay in sync with the row. */
function wrapOptionDescription(description: string, contentWidth: number, selected = false): string[] {
	const mdTheme = getMarkdownTheme();
	const baseColor = selected ? "text" : "dim";
	const stylePart = (t: string): string => {
		const parts = t.split(/(Риск:|Risk:)/g);
		if (parts.length === 1) return theme.fg(baseColor, t);
		return parts
			.map(part =>
				part === "Риск:" || part === "Risk:" ? theme.fg("warning", part) : part ? theme.fg(baseColor, part) : "",
			)
			.join("");
	};
	const rendered = renderInlineMarkdown(description.trim(), mdTheme, stylePart);
	return wrapTextWithAnsi(rendered, Math.max(1, contentWidth - 6));
}

/** True when any option description of the question wraps past the collapsed
 *  row-cap at the given content width. */
function questionDescriptionsOverflow(question: ExtensionAskDialogQuestion, contentWidth: number): boolean {
	return question.options.some(option => {
		if (!option?.description?.trim()) return false;
		return wrapOptionDescription(option.description, contentWidth).length > MAX_DESC_ROWS;
	});
}

function splitPreviewSegments(preview: string): PreviewSegment[] {
	const segments: PreviewSegment[] = [];
	const markdownBuffer: string[] = [];
	let fenceChar: string | undefined;
	let fenceLength = 0;
	let fenceLanguage: string | undefined;
	let codeBuffer: string[] = [];

	const flushMarkdown = (): void => {
		if (markdownBuffer.length === 0) return;
		segments.push({ kind: "markdown", text: markdownBuffer.join("\n"), language: undefined });
		markdownBuffer.length = 0;
	};
	const flushCode = (): void => {
		segments.push({ kind: "code", text: codeBuffer.join("\n"), language: fenceLanguage });
		codeBuffer = [];
		fenceChar = undefined;
		fenceLength = 0;
		fenceLanguage = undefined;
	};

	for (const line of replaceTabs(preview).split("\n")) {
		const fenceMatch = /^(\s{0,3})(`{3,}|~{3,})(.*)$/.exec(line);
		if (fenceChar !== undefined) {
			if (fenceMatch) {
				const marker = fenceMatch[2] ?? "";
				const info = fenceMatch[3]?.trim() ?? "";
				if (marker.startsWith(fenceChar) && marker.length >= fenceLength && info === "") {
					flushCode();
					continue;
				}
			}
			codeBuffer.push(line);
			continue;
		}
		if (fenceMatch) {
			flushMarkdown();
			const marker = fenceMatch[2] ?? "";
			fenceChar = marker[0];
			fenceLength = marker.length;
			fenceLanguage = fenceMatch[3]?.trim().split(/\s+/, 1)[0] || undefined;
			codeBuffer = [];
			continue;
		}
		markdownBuffer.push(line);
	}

	if (fenceChar !== undefined) {
		segments.push({ kind: "code", text: codeBuffer.join("\n"), language: fenceLanguage });
	} else {
		flushMarkdown();
	}
	return segments;
}

function renderPreviewContent(preview: string, width: number): string[] {
	const out: string[] = [];
	const mdTheme = getMarkdownTheme();
	// Primary text colour: a preview is content to read, and `muted` loses contrast on light terminals.
	const accentStyle = { color: (text: string) => theme.fg("text", text) };
	for (const segment of splitPreviewSegments(preview)) {
		if (segment.kind === "code") {
			const highlighted = highlightCode(segment.text, segment.language);
			const text = new Text(highlighted.join("\n"), 0, 0);
			out.push(...text.render(Math.max(1, width)));
			continue;
		}
		const markdown = new Markdown(segment.text, 0, 0, mdTheme, accentStyle);
		out.push(...markdown.render(Math.max(1, width)));
	}
	return out;
}

function renderCachedPreview(cache: PreviewRenderCache, preview: string, width: number): readonly string[] {
	let byWidth = cache.get(preview);
	if (!byWidth) {
		byWidth = new Map();
		cache.set(preview, byWidth);
	}
	let rendered = byWidth.get(width);
	if (!rendered) {
		rendered = renderPreviewContent(preview, width).map(line => `      ${theme.fg("border", "│")} ${line}`);
		byWidth.set(width, rendered);
	}
	return rendered;
}

function normalizedInlineInput(input: string): string {
	return replaceTabs(input).replace(/\s+/g, " ").trim();
}

const ASK_INLINE_LANG_ALIASES: Readonly<Record<string, string>> = {
	auto: "auto",
	en: "en",
	english: "en",
	ru: "ru",
	russian: "ru",
	nl: "nl",
	dutch: "nl",
	nederlands: "nl",
	de: "de",
	german: "de",
	deutsch: "de",
	es: "es",
	spanish: "es",
	fr: "fr",
	french: "fr",
	it: "it",
	italian: "it",
	pt: "pt",
	portuguese: "pt",
	zh: "zh",
	chinese: "zh",
	ja: "ja",
	japanese: "ja",
	uk: "uk",
	ukrainian: "uk",
	hy: "hy",
	armenian: "hy",
};

function resolveAskInlineTranslate(rawInput: string | undefined):
	| {
			directionLabel: string;
			resolvedTargetLang: string;
			sourceText: string;
			formattedCustomInput: string;
	  }
	| undefined {
	if (!rawInput) return undefined;
	const cmdMatch = /^\s*\/(?:translate|transtate|traslate|tr|перевод)(?:\s+([\s\S]*))?$/i.exec(rawInput);
	if (!cmdMatch) return undefined;
	const rest = (cmdMatch[1] ?? "").trim();
	let explicitLang = "auto";
	let sourceText = rest;

	const naturalPrefixes: ReadonlyArray<{ re: RegExp; lang: string }> = [
		{ re: /^(?:на\s+английский|to\s+english)(?:\s*[:—-]\s*|\s+)([\s\S]*)$/i, lang: "en" },
		{ re: /^(?:на\s+русский|to\s+russian)(?:\s*[:—-]\s*|\s+)([\s\S]*)$/i, lang: "ru" },
		{
			re: /^(?:на\s+(?:нидерландский|голландский)|to\s+(?:dutch|nederlands))(?:\s*[:—-]\s*|\s+)([\s\S]*)$/i,
			lang: "nl",
		},
		{ re: /^(?:на\s+немецкий|to\s+(?:german|deutsch))(?:\s*[:—-]\s*|\s+)([\s\S]*)$/i, lang: "de" },
		{ re: /^(?:на\s+испанский|to\s+spanish)(?:\s*[:—-]\s*|\s+)([\s\S]*)$/i, lang: "es" },
		{ re: /^(?:на\s+французский|to\s+french)(?:\s*[:—-]\s*|\s+)([\s\S]*)$/i, lang: "fr" },
	];
	let matchedNatural = false;
	for (const entry of naturalPrefixes) {
		const m = entry.re.exec(rest);
		if (m) {
			explicitLang = entry.lang;
			sourceText = (m[1] ?? "").trim();
			matchedNatural = true;
			break;
		}
	}
	if (!matchedNatural && rest) {
		const tokens = rest.split(/\s+/);
		const firstTok = (tokens[0] ?? "").toLowerCase().replace(/[:—-]+$/, "");
		const mapped = ASK_INLINE_LANG_ALIASES[firstTok];
		if (mapped) {
			explicitLang = mapped;
			sourceText = tokens.slice(1).join(" ").trim();
		}
	}

	const isCyrillic = /[а-яёіїєґ]/i.test(sourceText);
	const resolvedTargetLang = explicitLang !== "auto" ? explicitLang : isCyrillic ? "en" : "ru";
	const directionLabel =
		explicitLang !== "auto"
			? `→ ${explicitLang} (${isCyrillic ? "RU" : "EN"} → ${explicitLang.toUpperCase()})`
			: isCyrillic
				? "RU → EN"
				: "EN → RU";
	const formattedCustomInput = sourceText
		? `[🌐 Translate ${directionLabel}] ${sourceText}`
		: `[🌐 Translate ${directionLabel}]`;
	return {
		directionLabel,
		resolvedTargetLang,
		sourceText,
		formattedCustomInput,
	};
}

/**
 * Final display labels for a question's options: sanitized, badged, unique,
 * and sentinel-safe. The recommendation badge goes on BEFORE collision
 * disambiguation — badging itself can collide two rows (`Retry\rnow`
 * recommended vs a literal `Retry now (Recommended)`). Mirrors the guest
 * selector (`#runGuestAskQuestion`): same inputs, same rows, whichever
 * participant answers. State and results keep originals.
 */
function displayOptionLabels(question: ExtensionAskDialogQuestion): string[] {
	const badged = question.options.map((option, index) => {
		const base = sanitizeCarriageReturns(option.label);
		return question.recommended === index && !base.endsWith(RECOMMENDED_SUFFIX)
			? `${base}${RECOMMENDED_SUFFIX}`
			: base;
	});
	return disambiguateDisplayLabels(badged, [OTHER_OPTION, ...GUEST_ACTION_LABELS]);
}

function renderAnswerSummary(question: ExtensionAskDialogQuestion, state: QuestionState): string {
	const display = displayOptionLabels(question);
	const selected = question.options
		.map((option, index) => ({
			raw: option.label,
			display: display[index] ?? sanitizeCarriageReturns(option.label),
		}))
		.filter(entry => state.selectedOptions.has(entry.raw))
		.map(entry => entry.display);
	if (question.multi) {
		const answers = [...selected];
		if (state.customInput !== undefined) answers.push(`Other: “${normalizedInlineInput(state.customInput)}”`);
		return answers.length > 0 ? answers.join(", ") : theme.fg("warning", "unanswered");
	}
	if (state.customInput !== undefined) return `“${normalizedInlineInput(state.customInput)}”`;
	if (selected.length === 0) return theme.fg("warning", "unanswered");
	return selected[0] ?? theme.fg("warning", "unanswered");
}

/** Inline markdown code (`` `x` ``) as mono `code` spans, the rest plain, as the ANSI rows render it. */
function inlineCodeSpans(value: string): TspSpan[] {
	return value
		.split(/(`[^`]+`)/)
		.flatMap(piece =>
			piece === ""
				? []
				: piece.length > 2 && piece.startsWith("`") && piece.endsWith("`")
					? [span(piece.slice(1, -1), "code")]
					: [span(piece)],
		);
}

/** An option's native label: the `(Recommended)` suffix goes (the row's badge says it), inline code runs mono. */
function optionLabelSpans(question: ExtensionAskDialogQuestion, optionIndex: number, label: string): TspSpan[] {
	const recommended = question.recommended === optionIndex && label.endsWith(RECOMMENDED_SUFFIX);
	return inlineCodeSpans(recommended ? label.slice(0, -RECOMMENDED_SUFFIX.length) : label);
}

function isAnswered(state: QuestionState): boolean {
	return state.selectedOptions.size > 0 || state.customInput !== undefined;
}

/** The answer to one question for the Review tab: the chosen labels (code mono), the custom answer, the note. */
function describeAnswer(question: ExtensionAskDialogQuestion, state: QuestionState): readonly TspSpan[] {
	if (!isAnswered(state)) return [span("Unanswered", "warning")];
	const labels = displayOptionLabels(question);
	const spans: TspSpan[] = [];
	const push = (parts: readonly TspSpan[]): void => {
		if (spans.length > 0) spans.push(span(", ", "dim"));
		spans.push(...parts);
	};
	question.options.forEach((option, index) => {
		if (state.selectedOptions.has(option.label))
			push(optionLabelSpans(question, index, labels[index] ?? option.label));
	});
	if (state.customInput !== undefined) push([span(`“${normalizedInlineInput(state.customInput)}”`)]);
	const note = noteForSubmittedAnswer(question, state)?.text.trim();
	if (note) spans.push(span("  ✎ ", "dim"), span(normalizedInlineInput(note), "em"));
	return spans;
}

/** Native `item.detail` of an option row: its description or the typed custom answer, then its note (`em`). */
function describeRowDetail(
	rowItem: QuestionRow,
	question: ExtensionAskDialogQuestion,
	state: QuestionState,
): readonly TspSpan[] | undefined {
	const spans: TspSpan[] = [];
	if (rowItem.kind === "option") {
		const description = question.options[rowItem.optionIndex ?? -1]?.description?.trim();
		if (description) spans.push(...inlineCodeSpans(normalizedInlineInput(description)));
	} else if (state.customInput !== undefined) {
		spans.push(span(`“${normalizedInlineInput(state.customInput)}”`));
	}
	if (state.note && state.noteRowKey === rowItem.key) {
		spans.push(span(`${spans.length > 0 ? "  " : ""}✎ `, "dim"), span(normalizedInlineInput(state.note), "em"));
	}
	return spans.length > 0 ? spans : undefined;
}

/** A prompt's outcome: the submitted value, or after a cancel the draft the host kept, if any. */
type PromptOutcome =
	| { submitted: true; text: string; images: ImageContent[] | undefined }
	| { submitted: false; draft: AskDialogPromptValue | undefined };

/** Normalize the result of either prompt callback. */
function promptOutcome(result: string | AskDialogPromptValue | AskDialogPromptDraft | undefined): PromptOutcome {
	if (result === undefined) return { submitted: false, draft: undefined };
	if (typeof result === "string") return { submitted: true, text: result, images: undefined };
	if ("draft" in result) return { submitted: false, draft: result.draft };
	return { submitted: true, text: result.text, images: result.images?.length ? result.images : undefined };
}

function clearNote(state: QuestionState): void {
	state.note = undefined;
	state.noteImages = undefined;
	state.noteRowKey = undefined;
}

function clearNoteIfRow(state: QuestionState, rowKey: string): void {
	if (state.noteRowKey === rowKey) clearNote(state);
}

function clearNoteUnlessRow(state: QuestionState, rowKey: string): void {
	if (state.noteRowKey !== undefined && state.noteRowKey !== rowKey) clearNote(state);
}

/** The note that goes out with the answer (its row is part of it), and the option it is on (unset for Other). */
function noteForSubmittedAnswer(
	question: ExtensionAskDialogQuestion,
	state: QuestionState,
): { text: string; option?: string } | undefined {
	if (state.note === undefined || state.noteRowKey === undefined) return undefined;
	if (state.noteRowKey === "other") return state.customInput !== undefined ? { text: state.note } : undefined;
	const match = /^option:(\d+)$/.exec(state.noteRowKey);
	const optionIndex = match?.[1] === undefined ? Number.NaN : Number.parseInt(match[1], 10);
	const option = Number.isInteger(optionIndex) ? question.options[optionIndex] : undefined;
	return option && state.selectedOptions.has(option.label) ? { text: state.note, option: option.label } : undefined;
}

/** Note attached to an in-progress draft (preserves notes on highlighted options before Enter commits them). */
function noteForDraftAnswer(
	question: ExtensionAskDialogQuestion,
	state: QuestionState,
): { text: string; option?: string } | undefined {
	if (state.note === undefined || state.noteRowKey === undefined) return undefined;
	if (state.noteRowKey === "other") return { text: state.note };
	const match = /^option:(\d+)$/.exec(state.noteRowKey);
	const optionIndex = match?.[1] === undefined ? Number.NaN : Number.parseInt(match[1], 10);
	const option = Number.isInteger(optionIndex) ? question.options[optionIndex] : undefined;
	return option ? { text: state.note, option: option.label } : { text: state.note };
}

function renderRowLabel(
	rowItem: QuestionRow,
	question: ExtensionAskDialogQuestion,
	state: QuestionState,
	selected: boolean,
	mdTheme: MarkdownTheme,
	previewCache: PreviewRenderCache,
	width: number,
	expanded = false,
	confirmDots = "",
	options?: {
		inlineOtherEnabled?: boolean;
		inlineEditorFocused?: boolean;
		measureOnly?: boolean;
	},
): string[] {
	const isOption = rowItem.kind === "option";
	const isOther = rowItem.kind === "other";
	const inlineOtherEnabled = options?.inlineOtherEnabled ?? true;
	const measureOnly = options?.measureOnly ?? false;
	const option = isOption ? question.options[rowItem.optionIndex ?? -1] : undefined;
	const hasCustomImages = !measureOnly && isOther && (state.customInputImages?.length ?? 0) > 0;
	const hasCustomText = !measureOnly && isOther && state.customInput !== undefined && state.customInput.length > 0;
	const checked =
		option !== undefined
			? state.selectedOptions.has(option.label)
			: !measureOnly && isOther && (state.customInput !== undefined || hasCustomImages);
	const color = selected ? "accent" : hasCustomText || hasCustomImages ? "warning" : checked ? "toolOutput" : "muted";
	const markerColor = checked ? "success" : selected ? "accent" : "dim";
	const marker = `${theme.fg(markerColor, optionMarker(theme, question.multi, checked))} `;
	const cursor = selected ? theme.bold(theme.fg("accent", `${theme.nav.cursor} `)) : "  ";
	const styleLabelText = (t: string): string =>
		selected ? theme.bold(theme.fg(isOther ? "text" : "accent", t)) : theme.fg(color, t);
	let rawLabel = rowItem.label;
	let recommendedBadge = "";
	if (rawLabel.endsWith(RECOMMENDED_SUFFIX)) {
		rawLabel = rawLabel.slice(0, -RECOMMENDED_SUFFIX.length);
		recommendedBadge = theme.fg("muted", RECOMMENDED_SUFFIX);
	}
	const otherCue = isOther && selected ? theme.bold(theme.fg("text", "✎ ")) : "";
	let inlineCustomSuffix = "";
	if (isOther && !measureOnly) {
		const charCount = state.customInput?.length ?? 0;
		const imageCount = state.customInputImages?.length ?? 0;
		const metaParts: string[] = [];
		if (selected && inlineOtherEnabled) metaParts.push("Editor");
		if (charCount > 0) metaParts.push(`${charCount} char${charCount === 1 ? "" : "s"}`);
		if (imageCount > 0) metaParts.push(`${imageCount} image${imageCount === 1 ? "" : "s"}`);
		if (metaParts.length > 0) {
			const badgeText = ` [${metaParts.join(" · ")}]`;
			inlineCustomSuffix = selected
				? theme.fg(charCount > 0 || imageCount > 0 ? "text" : "muted", badgeText)
				: theme.fg("warning", badgeText);
		}
	}
	const dotsBadge = selected && confirmDots ? ` ${theme.fg("warning", `[${confirmDots}]`)}` : "";
	const label = `${otherCue}${renderInlineMarkdown(rawLabel, mdTheme, styleLabelText)}${recommendedBadge}${inlineCustomSuffix}${dotsBadge}`;
	const noteMarker =
		!measureOnly && state.note && state.noteRowKey === rowItem.key ? theme.fg("success", "  ✎ note") : "";
	const noteWidth = noteMarker ? visibleWidth(noteMarker) : 0;
	const labelWidth = Math.max(1, width - visibleWidth(cursor) - visibleWidth(marker) - noteWidth);
	const wrappedLabel = wrapTextWithAnsi(label, labelWidth);
	const indent = padding(visibleWidth(cursor) + visibleWidth(marker));
	const headerLines = [`${cursor}${marker}${wrappedLabel[0] ?? ""}${noteMarker}`];
	for (let i = 1; i < wrappedLabel.length; i++) {
		headerLines.push(`${indent}${wrappedLabel[i] ?? ""}`);
	}
	if (isOption) {
		const lines = [...headerLines];
		if (option?.description?.trim()) {
			const wrapped = wrapOptionDescription(option.description, width, selected);
			const shown = expanded ? wrapped : wrapped.slice(0, MAX_DESC_ROWS);
			for (const line of shown) {
				lines.push(`      ${truncateToWidth(line, Math.max(1, width - 6), Ellipsis.Unicode)}`);
			}
		}
		if (option?.preview?.trim()) {
			const previewWidth = Math.max(1, width - 8);
			lines.push(...renderCachedPreview(previewCache, option.preview, previewWidth));
		}
		return selected ? lines.map(line => theme.bg("selectedBg", line)) : lines;
	}

	const styledHeader = selected ? headerLines.map(line => theme.bg("selectedBg", line)) : headerLines;
	if (measureOnly) return styledHeader;

	const bodyLines: string[] = [];
	if (selected && inlineOtherEnabled) {
		const editorWidth = Math.max(12, width - 6);
		state.inlineEditor.focused = options?.inlineEditorFocused ?? true;
		const editorRendered = state.inlineEditor.render(editorWidth);
		const gutterPrefix = `    ${theme.fg("accent", "│")} `;
		for (const editorLine of editorRendered) {
			bodyLines.push(`${gutterPrefix}${editorLine}`);
		}
		const trResolved = resolveAskInlineTranslate(state.customInput);
		if (trResolved) {
			const trPreview = `🌐 Translate [${trResolved.directionLabel}]: ${trResolved.sourceText || "(auto)"}`;
			for (const pLine of wrapTextWithAnsi(trPreview, Math.max(1, width - 6))) {
				bodyLines.push(`      ${theme.fg("muted", pLine)}`);
			}
		}
	} else if (state.customInput !== undefined || hasCustomImages) {
		const trResolved = resolveAskInlineTranslate(state.customInput);
		const fallbackMarkers =
			state.customInput === undefined && state.customInputImages?.length
				? state.customInputImages.map((_, idx) => formatVisionMarker("image", idx + 1)).join(" ")
				: "";
		const rawPreview = trResolved
			? `🌐 Translate [${trResolved.directionLabel}]: ${trResolved.sourceText || "(auto)"}`
			: replaceTabs(sanitizeCarriageReturns(state.customInput ?? fallbackMarkers));
		const wrapWidth = Math.max(1, width - 6);
		const wrappedPreviewLines = rawPreview
			.split("\n")
			.flatMap(paragraph => wrapTextWithAnsi(paragraph || " ", wrapWidth));
		for (const pLine of wrappedPreviewLines) {
			bodyLines.push(theme.fg(selected ? "text" : "warning", `      ${pLine}`));
		}
	}
	return [...styledHeader, ...bodyLines];
}

/**
 * Coerce untrusted dialog questions into a render-safe shape. The live ask
 * dialog is reached from the public `askDialog` extension surface and from
 * streamed tool args, where a question entry can arrive with a missing or
 * non-string `question` field. The render helpers (`replaceTabs`,
 * `renderQuestionTitle`, `questionTabLabel`) assume strings, so a malformed
 * entry throws and takes down the whole TUI render loop. Mirrors
 * `normalizeRenderQuestions` on the transcript path.
 */
export function normalizeDialogQuestions(questions: ExtensionAskDialogQuestion[]): ExtensionAskDialogQuestion[] {
	if (!Array.isArray(questions)) return [];
	const out: ExtensionAskDialogQuestion[] = [];
	for (const entry of questions) {
		if (!entry || typeof entry !== "object") continue;
		const q = entry as Partial<ExtensionAskDialogQuestion>;
		const options: ExtensionAskDialogOption[] = [];
		if (Array.isArray(q.options)) {
			for (const opt of q.options) {
				if (!opt || typeof opt !== "object") continue;
				const o = opt as Partial<ExtensionAskDialogOption>;
				options.push({
					// The label is a caller-supplied correlation key echoed verbatim
					// in results (matching the guest path) — sanitize only the
					// display copy (`displayOptionLabels`).
					label: typeof o.label === "string" ? o.label : "",
					...(typeof o.description === "string" ? { description: sanitizeCarriageReturns(o.description) } : {}),
					...(typeof o.preview === "string" ? { preview: sanitizeCarriageReturns(o.preview) } : {}),
				});
			}
		}
		out.push({
			// The id is a caller-supplied correlation key echoed verbatim in
			// results — sanitize only the display copy (`questionTabLabel`).
			id: typeof q.id === "string" ? q.id : "?",
			// The question is echoed verbatim in results (matching the guest
			// path) — sanitize only the display copy (`wrapQuestionTitle`).
			question: typeof q.question === "string" ? q.question : "",
			...(typeof q.header === "string" ? { header: sanitizeCarriageReturns(q.header) } : {}),
			options,
			...(typeof q.multi === "boolean" ? { multi: q.multi } : {}),
			...(Number.isInteger(q.recommended) ? { recommended: q.recommended } : {}),
		});
	}
	return out;
}

export class AskDialogComponent implements Component, Focusable {
	focused = false;
	#states: QuestionState[];
	#activeTabIndex = 0;
	#submitScrollOffset = 0;
	#bodyRows = MIN_BODY_ROWS;
	#questionCanPage = false;
	#remainingSeconds: number | undefined;
	#countdown: CountdownTimer | undefined;
	#promptActive = false;
	#timeoutExpired = false;
	#closed = false;
	#tabBar: TabBar | undefined;
	#stableHeight: { key: string; total: number } | undefined;
	#previewCache: PreviewRenderCache = new Map();
	#overflowLayouts = new WeakMap<ExtensionAskDialogQuestion, Set<string>>();
	#expanded = false;
	#dialogWidth = 80;
	#contentWidth = 76;
	#visitHistory: number[] = [];
	#deferredTabs = new Set<number>();
	#headerExpandable = false;
	#descExpandable = false;
	/** Collapsed to one line (`app.ask.hide` / the Hide button) while the question stays pending. */
	#hidden = false;
	/** Memoized native description; dropped whenever dialog state may have changed. */
	#native: NativeNode | undefined;
	/** Input-guard blocked state {@link #native} was described with (the guard flips outside this dialog). */
	#nativeBlocked = false;
	/** Set once the user explicitly takes the dialog (up/down, or a pointer action) while a draft held input. */
	#guardReleased = false;
	/** Set once the user explicitly navigates or clicks the dialog, lifting the post-mount arming guard. */
	#armed = false;
	/** When the countdown runs out (epoch ms), for the native ring. */
	#countdownDeadline = 0;
	/** Once-a-second re-describe while the native countdown ring is shown. */
	#ringTick: NodeJS.Timeout | undefined;
	#elapsedTimer: NodeJS.Timeout | undefined;
	#confirmTapCount = 0;
	#confirmDecayTimer: NodeJS.Timeout | undefined;
	#undoActive = false;
	#undoRemainingMs = 0;
	#undoTimer: NodeJS.Timeout | undefined;
	#savedUndoTabIndex = 0;
	#savedUndoCursorIndex = 0;
	#lastHeaderLinesCount = 1;
	#lastLineStartByRow: number[] = [];
	#autocompleteProvider: AutocompleteProvider | undefined;
	#syncingInlineEditor = false;
	#pasteHandler = new BracketedPasteHandler();
	#pendingPastes: { questionIndex: number; settled: boolean; text: string | undefined }[] = [];
	#inlineSubmitQueuedQuestionIndex: number | undefined;
	readonly #panel: OverlayPanel;
	readonly #headerRegion: PanelRows;
	readonly #bodyRegion: PanelRows;
	readonly #footerRegion: PanelRows;
	readonly #questions: ExtensionAskDialogQuestion[];
	readonly #now: () => number;
	readonly #mountedAtMs: number;
	readonly #armMountedAtMs: number;
	readonly #armingDelayMs: number;
	readonly #stageStartedAtMs: number;
	readonly #tracksOperatorElapsed: boolean;

	constructor(
		questions: ExtensionAskDialogQuestion[],
		private readonly callbacks: AskDialogCallbacks,
		private readonly options: AskDialogOptions = {},
	) {
		this.#questions = normalizeDialogQuestions(questions);
		this.#now = options.now ?? Date.now;
		this.#mountedAtMs = this.#now();
		this.#armMountedAtMs = performance.now();
		this.#armingDelayMs = options.armingDelayMs ?? ASK_ARM_MS;
		this.#stageStartedAtMs = options.stageStartedAtMs ?? this.#mountedAtMs;
		this.#tracksOperatorElapsed =
			options.priorOperatorElapsedMs !== undefined ||
			options.stageStartedAtMs !== undefined ||
			options.now !== undefined;
		this.#autocompleteProvider = options.autocompleteProvider;
		this.#states = this.#questions.map((question, index) => {
			const recommended = Number.isInteger(question.recommended) ? question.recommended : 0;
			const maxIndex = Math.max(0, question.options.length - 1);
			return {
				selectedOptions: new Set<string>(),
				customInput: undefined,
				customInputImages: undefined,
				rawImages: [],
				inlineEditor: this.#createInlineEditor(index),
				customDraft: undefined,
				note: undefined,
				noteImages: undefined,
				noteRowKey: undefined,
				cursorIndex: clamp(recommended ?? 0, 0, maxIndex),
				scrollOffset: 0,
				manualScroll: false,
				timedOut: false,
			};
		});
		if (options.timeout && options.timeout > 0) {
			this.#countdown = new CountdownTimer(
				options.timeout,
				options.tui,
				seconds => {
					this.#remainingSeconds = seconds;
					// Fires on every (re)start: the native ring's deadline.
					this.#countdownDeadline = Date.now() + seconds * 1000;
				},
				() => this.#handleTimeout(),
			);
		}
		this.#panel = new OverlayPanel("Ask");
		this.#headerRegion = new PanelRows();
		this.#bodyRegion = new PanelRows();
		this.#footerRegion = new PanelRows();
		this.#footerRegion.setHeight(1);
		this.#panel.addChild(this.#headerRegion);
		this.#panel.addChild(new PanelDivider());
		this.#panel.addChild(this.#bodyRegion);
		this.#panel.addChild(new PanelDivider());
		this.#panel.addChild(this.#footerRegion);
		this.#startElapsedTick();
	}

	invalidate(): void {
		this.#native = undefined;
		this.#stableHeight = undefined;
		this.#previewCache.clear();
		this.#overflowLayouts = new WeakMap();
		this.#tabBar?.invalidate();
		this.#panel.invalidate();
	}

	dispose(): void {
		this.#closed = true;
		this.#inlineSubmitQueuedQuestionIndex = undefined;
		this.#pendingPastes.length = 0;
		this.#countdown?.dispose();
		this.#stopElapsedTick();
		this.#stopRingTick();
		this.#clearConfirmDecayTimer();
		this.#clearUndoTimer();
		this.#panel.dispose();
	}

	/** Attach or replace the inline Other editor's autocomplete provider across all questions. */
	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.#autocompleteProvider = provider;
		for (const state of this.#states) {
			state.inlineEditor.setAutocompleteProvider(provider);
		}
	}

	/** Keep nested inline editors aligned with software/hardware terminal cursor mode. */
	setUseTerminalCursor(useTerminalCursor: boolean): void {
		for (const state of this.#states) {
			state.inlineEditor.setUseTerminalCursor(useTerminalCursor);
		}
	}

	/** Whether inline Other answers currently accept clipboard image attachments (`PasteTarget`). */
	get acceptsImages(): boolean {
		return (this.options.acceptImages ?? true) && !this.#closed && !this.#promptActive;
	}

	/** True when this dialog already carries its own empty-bracketed-paste callback (`onPasteImage`). */
	get hasPasteImageCallback(): boolean {
		return typeof this.options.onPasteImage === "function";
	}

	/** True when inline Other is focused and configured with an external editor (`Ctrl+G`). */
	isInlineExternalEditorAvailable(): boolean {
		if (this.#closed || this.#promptActive || this.#hidden || !this.options.externalEditor) return false;
		return this.#isInlineEditorFocused();
	}

	#ensureOtherTargetQuestionIndex(): number | undefined {
		if (this.#questions.length === 0) return undefined;
		let questionIndex = this.#currentQuestionIndex();
		if (this.#isSubmitTab()) {
			questionIndex = clamp(this.#visitHistory.at(-1) ?? 0, 0, this.#questions.length - 1);
			this.#activeTabIndex = questionIndex;
		}
		const question = this.#questions[questionIndex];
		const state = this.#states[questionIndex];
		if (!question || !state) return undefined;
		const rows = this.#questionRows(question);
		const otherIdx = rows.findIndex(r => r.kind === "other");
		if (otherIdx >= 0 && state.cursorIndex !== otherIdx) {
			state.cursorIndex = otherIdx;
			state.manualScroll = false;
		}
		return questionIndex;
	}

	/** Attach an image to the active question's Other answer and return its `[Image #N]` marker (`PasteTarget`). */
	attachImage(image: ImageContent, dims?: { width: number; height: number }): string | undefined {
		if (!this.acceptsImages) return undefined;
		const questionIndex = this.#ensureOtherTargetQuestionIndex();
		if (questionIndex === undefined) return undefined;
		const state = this.#states[questionIndex];
		if (!state) return undefined;
		state.rawImages.push(image);
		state.inlineCustomDirty = true;
		return formatVisionMarker("image", state.rawImages.length, dims);
	}

	/** Reserve ordered clipboard delivery into the active question's inline Other editor (`PasteTarget`). */
	beginPaste(): (text: string | undefined) => boolean {
		if (this.#closed || this.#promptActive) return () => false;
		const questionIndex = this.#ensureOtherTargetQuestionIndex();
		if (questionIndex === undefined) return () => false;
		const pending = { questionIndex, settled: false, text: undefined as string | undefined };
		this.#pendingPastes.push(pending);
		return text => {
			if (this.#closed || pending.settled) return false;
			pending.settled = true;
			pending.text = text;
			if (!text) this.#inlineSubmitQueuedQuestionIndex = undefined;
			let delivered = 0;
			for (const item of this.#pendingPastes) {
				if (!item.settled) break;
				if (item.text) {
					const targetState = this.#states[item.questionIndex];
					if (targetState) {
						targetState.inlineCustomDirty = true;
						targetState.inlineEditor.pasteText(item.text);
						this.#syncQuestionFromInlineEditor(item.questionIndex);
					}
				}
				delivered++;
			}
			if (delivered > 0) this.#pendingPastes.splice(0, delivered);
			if (this.#pendingPastes.length === 0 && this.#inlineSubmitQueuedQuestionIndex !== undefined) {
				const queuedIdx = this.#inlineSubmitQueuedQuestionIndex;
				this.#inlineSubmitQueuedQuestionIndex = undefined;
				const q = this.#questions[queuedIdx];
				const st = this.#states[queuedIdx];
				const row = q && st ? this.#questionRows(q)[st.cursorIndex] : undefined;
				if (q && st && row?.kind === "other") {
					this.#submitInlineOtherAnswer(q, st, row);
				}
			}
			this.#requestRender();
			return !!text;
		};
	}

	/** Route pasted text into the active question's inline Other editor (`PasteTarget`). */
	pasteText(text: string): void {
		if (this.#closed || this.#promptActive || this.options.autoInlineOther === false) return;
		const questionIndex = this.#ensureOtherTargetQuestionIndex();
		if (questionIndex === undefined) return;
		if (this.#pendingPastes.length > 0) {
			this.beginPaste()(text);
			return;
		}
		const state = this.#states[questionIndex];
		if (!state) return;
		state.inlineCustomDirty = true;
		state.inlineEditor.pasteText(text);
		this.#syncQuestionFromInlineEditor(questionIndex);
		this.#requestRender();
	}

	/** Load and attach an image from a local file path into the active question's Other answer (`PasteTarget`). */
	async pasteImagePath(path: string): Promise<boolean> {
		if (this.#closed || this.#promptActive) return false;
		if (!this.acceptsImages) {
			this.pasteText(path);
			return false;
		}
		if (this.options.onPasteImagePath) {
			this.#ensureOtherTargetQuestionIndex();
			await this.options.onPasteImagePath(path);
			return true;
		}
		const finish = this.beginPaste();
		try {
			const bytes = await Bun.file(path).bytes();
			const meta = parseImageMetadata(bytes);
			if (!meta) return finish(path);
			const dims = meta.width && meta.height ? { width: meta.width, height: meta.height } : undefined;
			const marker = this.attachImage({ type: "image", data: bytes.toBase64(), mimeType: meta.mimeType }, dims);
			return finish(marker);
		} catch {
			finish(undefined);
			return false;
		}
	}

	/** Total active operator time (ms) across prior dialogs plus the current mounted dialog. */
	getOperatorElapsedMs(): number {
		return (this.options.priorOperatorElapsedMs ?? 0) + this.#dialogElapsedMs();
	}

	#dialogElapsedMs(): number {
		return Math.max(0, this.#now() - this.#mountedAtMs);
	}
	/**
	 * Toggle truncated question headers and option descriptions. Returns false
	 * when there is nothing to expand so the global Ctrl+O listener can still
	 * expand transcript tools.
	 */
	toggleQuestionExpansion(): boolean {
		if (!this.#canToggleExpansion()) return false;
		this.#expanded = !this.#expanded;
		this.invalidate();
		this.#requestRender();
		return true;
	}

	/** Save in-progress draft when HookEditorComponent returns to options via Shift+Up / Up. */
	saveDraftOnReturnToOptions(draft: string): void {
		const active = this.#activeQuestionState();
		if (!active) return;
		const trimmed = draft.trim();
		active.state.customInput = trimmed.length > 0 ? draft : undefined;
		active.state.inlineCustomDirty = trimmed.length > 0;
		this.#setInlineEditorText(active.state, active.state.customInput ?? "");
		this.#requestRender();
	}

	#canToggleExpansion(): boolean {
		if (this.#closed || this.#hidden || this.#isSubmitTab()) return false;
		const question = this.#questions[this.#currentQuestionIndex()];
		if (!question) return false;
		if (this.#expanded) return true;
		return (
			wrapQuestionTitle(question, this.#contentWidth).length > MAX_HEADER_ROWS ||
			questionDescriptionsOverflow(question, this.#contentWidth)
		);
	}

	handleInput(keyData: string): void {
		if (this.#closed || this.#promptActive) return;
		if (this.#undoActive) {
			if (
				keyData === "\x1b" ||
				matchesKey(keyData, "escape") ||
				matchesKey(keyData, "esc") ||
				matchesSelectCancel(keyData) ||
				matchesKey(keyData, "backspace") ||
				keyData === "\x7f" ||
				keyData === "\b"
			) {
				this.#clearUndoTimer();
				this.#undoActive = false;
				this.#undoRemainingMs = 0;
				this.#confirmTapCount = 0;
				this.#activeTabIndex = this.#savedUndoTabIndex;
				const active = this.#activeQuestionState();
				if (active) active.state.cursorIndex = this.#savedUndoCursorIndex;
				this.#requestRender();
				return;
			}
			if (matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n") {
				this.#clearUndoTimer();
				this.#undoActive = false;
				this.#undoRemainingMs = 0;
				this.#commitFinalSubmit();
				return;
			}
			return;
		}
		// Reset the inactivity countdown on any key that reaches past the
		// closed/prompt guards, matching HookSelector/HookInput semantics.
		this.#countdown?.reset();
		this.#native = undefined;
		const paste = this.#pasteHandler.process(keyData);
		if (paste.handled) {
			if (paste.pasteContent === undefined) return;
			const content = paste.pasteContent;
			if (this.acceptsImages && content.length === 0 && this.options.onPasteImage) {
				void this.options.onPasteImage();
			} else {
				const imagePaths = this.acceptsImages ? extractImagePastePathsFromText(content) : undefined;
				if (imagePaths && this.options.onPasteImagePath) {
					this.#ensureOtherTargetQuestionIndex();
					for (const path of imagePaths) void this.options.onPasteImagePath(path);
				} else if (this.options.autoInlineOther !== false) {
					this.pasteText(content);
				}
			}
			if (paste.remaining.length > 0) this.handleInput(paste.remaining);
			return;
		}
		if (this.#handleInlineAutocompleteInput(keyData)) {
			this.#requestRender();
			return;
		}
		if (matchesSelectCancel(keyData)) {
			this.#finishCancel();
			return;
		}
		if (getKeybindings().matches(keyData, "app.ask.hide")) {
			this.#setHidden(!this.#hidden);
			return;
		}
		// Expand before the draft-input guard so Ctrl+O can reveal a truncated
		// question even while a pending prompt still owns typing.
		if (matchesAppToolsExpand(keyData)) {
			this.toggleQuestionExpansion();
			return;
		}
		if (keyData.startsWith("\x1b[<")) {
			const mouse = parseSgrMouse(keyData);
			if (mouse) {
				// Motion/hover/release reports must never release the draft guard; only a real wheel or left click acts.
				if (this.#guardBlocks() && mouse.wheel === null && !mouse.leftClick) return;
				this.handleMouse(mouse);
				return;
			}
		}
		const inArmingWindow =
			!this.#armed &&
			(this.options.onDraftInput !== undefined || this.options.inputGuard !== undefined) &&
			performance.now() - this.#armMountedAtMs < this.#armingDelayMs;
		if (inArmingWindow && this.#isArmingEnterKey(keyData)) {
			// Swallow Enter during post-mount arming: neither answer the newly mounted card nor submit/abort the composer.
			return;
		}
		if (this.#guardBlocks()) {
			if (
				getKeybindings().matches(keyData, "tui.select.up") ||
				getKeybindings().matches(keyData, "tui.select.down")
			) {
				this.#releaseGuard();
				return;
			}
			if (this.options.onDraftInput) this.options.onDraftInput(keyData);
			else this.options.inputGuard?.handleInput(keyData);
			this.#requestRender();
			return;
		}
		if (this.#hidden) {
			if (matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n") {
				this.#setHidden(false);
			}
			return;
		}
		if (inArmingWindow) {
			if (this.#isNavigationArmKey(keyData)) {
				this.#armed = true;
			} else if (this.#isArmingGuardedInput(keyData)) {
				if (this.options.onDraftInput) this.options.onDraftInput(keyData);
				else this.options.inputGuard?.handleInput(keyData);
				this.#requestRender();
				return;
			}
		}
		const inlineTyping = this.#isInlineEditorFocused();
		if (this.#isBackShortcut(keyData, inlineTyping)) {
			this.#handleBackNavigation();
			return;
		}
		if (this.#isDeferShortcut(keyData, inlineTyping)) {
			this.#handleDeferNavigation();
			return;
		}
		if (
			matchesKey(keyData, "shift+up") ||
			matchesKey(keyData, "shift+down") ||
			matchesKey(keyData, "ctrl+pageUp") ||
			matchesKey(keyData, "ctrl+pageDown")
		) {
			const dir = matchesKey(keyData, "shift+up") || matchesKey(keyData, "ctrl+pageUp") ? -1 : 1;
			if (this.#questions.length > 1) {
				this.#switchTab(dir);
			} else {
				const active = this.#activeQuestionState();
				if (active) {
					const rows = this.#questionRows(active.question);
					active.state.cursorIndex = clamp(active.state.cursorIndex + dir, 0, Math.max(0, rows.length - 1));
					active.state.manualScroll = false;
				}
			}
			this.#requestRender();
			return;
		}
		const inlineEditorFocused = this.#isInlineEditorFocused();
		if (
			this.#hasSubmitTab() &&
			!inlineEditorFocused &&
			handleTabSwitchKey(keyData, direction => this.#switchTab(direction))
		) {
			this.#requestRender();
			return;
		}
		if (this.#isSubmitTab()) {
			this.#handleSubmitTabInput(keyData);
			return;
		}
		this.#handleQuestionInput(keyData);
	}

	handleMouse(mouse: SgrMouseEvent): void {
		if (this.#closed || this.#promptActive || this.#hidden) return;
		this.#countdown?.reset();
		this.#native = undefined;
		if (mouse.leftClick) this.#releaseGuardForPointer();

		if (mouse.wheel !== null) {
			if (this.#isSubmitTab()) {
				this.#submitScrollOffset = Math.max(0, this.#submitScrollOffset + mouse.wheel);
			} else {
				const active = this.#activeQuestionState();
				if (active) {
					const rows = this.#questionRows(active.question);
					this.#confirmTapCount = 0;
					this.#clearConfirmDecayTimer();
					active.state.cursorIndex = clamp(
						active.state.cursorIndex + mouse.wheel,
						0,
						Math.max(0, rows.length - 1),
					);
					active.state.manualScroll = false;
				}
			}
			this.#requestRender();
			return;
		}

		if (!mouse.leftClick) return;

		if (this.#hasSubmitTab() && mouse.row <= 1) {
			const tabLabels = [...this.#questions.map((q, idx) => this.#questionChipLabel(q, idx)), "Submit"];
			let colCursor = 2;
			let matchedTab: number | undefined;
			for (let t = 0; t < tabLabels.length; t++) {
				const tabW = visibleWidth(tabLabels[t] ?? "") + 4;
				if (mouse.col >= colCursor && mouse.col < colCursor + tabW) {
					matchedTab = t;
					break;
				}
				colCursor += tabW;
			}
			if (matchedTab !== undefined && matchedTab !== this.#activeTabIndex) {
				this.#recordTabVisit(this.#activeTabIndex);
				this.#activeTabIndex = matchedTab;
				this.#submitScrollOffset = 0;
			} else {
				this.#switchTab(1);
			}
			this.#requestRender();
			return;
		}

		if (this.#isSubmitTab()) {
			this.#finishSubmit();
			return;
		}

		const active = this.#activeQuestionState();
		if (!active) return;
		const rows = this.#questionRows(active.question);
		const headerCount = this.#lastHeaderLinesCount > 0 ? this.#lastHeaderLinesCount : this.#hasSubmitTab() ? 2 : 1;
		const bodyStartRow = 1 + headerCount + 1;
		const relativeBodyLine = Math.max(0, mouse.row - bodyStartRow) + active.state.scrollOffset;
		let targetIdx = clamp(mouse.row - bodyStartRow, 0, Math.max(0, rows.length - 1));
		if (this.#lastLineStartByRow.length === rows.length) {
			for (let i = this.#lastLineStartByRow.length - 1; i >= 0; i--) {
				if (relativeBodyLine >= (this.#lastLineStartByRow[i] ?? 0)) {
					targetIdx = i;
					break;
				}
			}
		}
		this.#confirmTapCount = 0;
		this.#clearConfirmDecayTimer();
		active.state.cursorIndex = targetIdx;
		active.state.manualScroll = false;
		const clickedRow = rows[targetIdx];
		if (clickedRow?.kind === "option") {
			const option = active.question.options[clickedRow.optionIndex ?? -1];
			if (option) {
				if (active.question.multi) {
					if (active.state.selectedOptions.has(option.label)) {
						active.state.selectedOptions.delete(option.label);
						clearNoteIfRow(active.state, clickedRow.key);
					} else {
						active.state.selectedOptions.add(option.label);
					}
				} else {
					active.state.selectedOptions = new Set([option.label]);
					active.state.customInput = undefined;
					active.state.customInputImages = undefined;
					active.state.rawImages = [];
					active.state.inlineCustomDirty = false;
					this.#setInlineEditorText(active.state, "");
					clearNoteUnlessRow(active.state, clickedRow.key);
				}
			}
		}
		this.#requestRender();
	}

	routeMouse(event: SgrMouseEvent, line: number, col: number): void {
		this.handleMouse({ ...event, row: line, col });
	}

	render(width: number): readonly string[] {
		// Keep the proxied draft's cursor visible while it owns input (the editor
		// renders as the next sibling in the same container, so this lands in the
		// same frame).
		this.options.inputGuard?.syncPresentation?.(this.#guardBlocks());
		if (this.#hidden) return this.#renderHidden(width);
		this.#dialogWidth = width;
		const innerWidth = Math.max(1, width - 4);
		this.#contentWidth = innerWidth;
		// re-measured only when the viewport or the footer height changes. Tab
		// switches, cursor moves, and later answers never resize the box;
		// content that outgrows it scrolls. Expanding a truncated question
		// uses the space available within the existing height cap.
		const termRows = this.options.tui?.terminal?.rows || process.stdout.rows || 40;
		const undoFooterLines = this.#undoActive ? this.#renderUndoFooterLines(innerWidth) : undefined;
		const footerRowCount = undoFooterLines ? undoFooterLines.length : 1;
		const totalRows = this.#dialogHeight(innerWidth, termRows, footerRowCount);
		const tabBarRows = this.#hasSubmitTab() ? 1 : 0;
		// topBorder (1) + header (N) + divider (1) + body + divider (1) +
		// footer + bottomBorder (1): 4 + footer rows outside header and body.
		// Without the bottom border term the dialog overflowed the viewport
		// by one row (PRRT_kwDOQxs0bc6OFbDY).
		const chromeRows = 4 + footerRowCount;
		const maxTitleRows = Math.max(1, totalRows - chromeRows - MIN_BODY_ROWS - tabBarRows);
		const headerLines = this.#renderHeader(innerWidth, maxTitleRows);
		this.#lastHeaderLinesCount = headerLines.length;
		// The header is capped so the body keeps MIN_BODY_ROWS; in a pane too
		// short for both, the body takes what is left rather than pushing the
		// panel past its measured height.
		const bodyRows = Math.max(1, totalRows - chromeRows - headerLines.length);
		this.#bodyRows = bodyRows;
		const bodyLines = this.#isSubmitTab()
			? this.#renderSubmitBody(innerWidth, bodyRows)
			: this.#renderQuestionBody(innerWidth, bodyRows);
		const finalFooterLines = undoFooterLines ?? [theme.fg("dim", this.#footerHintText(bodyLines.indicator))];
		this.#panel.title = this.#titleText();
		this.#headerRegion.setLines(headerLines);
		this.#bodyRegion.setLines(bodyLines.lines);
		this.#bodyRegion.setHeight(bodyRows);
		this.#footerRegion.setHeight(finalFooterLines.length);
		this.#footerRegion.setLines(finalFooterLines);
		const panelLines = this.#panel.render(width);
		const customTopBorder = this.#renderTopBorderWithStatus(width, this.#titleText());
		if (!customTopBorder || panelLines.length === 0) return panelLines;
		return [customTopBorder, ...panelLines.slice(1)];
	}

	/**
	 * In the dock, in the composer's place and framed as the composer is: a
	 * `col` with an `omp.editor.*` root role (`omp.editor.ask`, collapsed
	 * `omp.editor.ask.hidden`), so the terminal draws the composer's shell
	 * around it. Not a modal `overlay` sheet: one anchored at the bottom
	 * covered the transcript rows that explain the question and blocked
	 * scrolling until the question was answered.
	 *
	 * Anatomy: the question tabs (several questions), the question, its
	 * answers as radio/check rows, and the action bar as the footer (the
	 * countdown, Hide, then Note, Skip and the primary Submit/Next).
	 */
	describe(cx: DescribeContext): NativeNode {
		// Same draft-cursor mirroring as render(): the proxied draft describes itself next to this dialog.
		const blocked = this.#guardBlocks();
		this.options.inputGuard?.syncPresentation?.(blocked);
		const ring = this.#countdown !== undefined && cx.supports("meter");
		if (ring) this.#startRingTick();
		if (this.#native && this.#nativeBlocked === blocked) return this.#native;
		if (this.#hidden) {
			this.#native = this.#describeHidden(ring);
			this.#nativeBlocked = blocked;
			return this.#native;
		}
		const children: NativeChild[] = [];
		const head = this.#describeHead();
		if (head) children.push(head);
		if (this.#isSubmitTab()) this.#describeSubmitBody(children);
		else this.#describeQuestionBody(children);
		children.push(this.#describeActions(blocked, ring));
		this.#native = col(children, { role: "omp.editor.ask", gap: "md" });
		this.#nativeBlocked = blocked;
		return this.#native;
	}

	/** The question tabs, an answered one checked, then Review; none for a lone single-choice question. */
	#describeHead(): NativeNode | undefined {
		if (!this.#hasSubmitTab()) return undefined;
		const items = this.#questions.map((question, index) => {
			const name = questionTabName(question, index);
			const state = this.#states[index];
			return {
				id: String(index),
				label: this.#deferredTabs.has(index)
					? [span("⏸ ", "warning"), span(name)]
					: state && isAnswered(state)
						? [span("✓ ", "success"), span(name)]
						: [span(name)],
			};
		});
		items.push({ id: "submit", label: [span(REVIEW_TAB)] });
		const active = this.#isSubmitTab() ? "submit" : String(this.#activeTabIndex);
		return node(
			"row",
			{ role: "omp.ask.head", align: "center" },
			[
				node(
					"tabs",
					{
						items,
						active,
						role: "omp.ask.questions",
						title: "Next question  tab · Previous  shift+tab",
						actions: { click: "select" },
					},
					undefined,
					"tabs",
				),
			],
			"head",
		);
	}

	/** The countdown: a ring when the terminal draws meters, else a clocked `elapsed`. */
	#describeTimer(countdown: CountdownTimer, ring: boolean): NativeNode {
		if (!ring) return countdown.describe();
		const total = Math.max(1, this.options.timeout ?? 1);
		const left = Math.max(0, this.#countdownDeadline - Date.now());
		return node(
			"meter",
			{
				value: Math.round((left / total) * 1000) / 1000,
				style: "ring",
				size: "sm",
				label: `${Math.ceil(left / 1000)}s`,
				title: "Answers the recommended option when the time runs out",
			},
			undefined,
			"timer",
		);
	}

	/** Hidden: one row in the composer's place — the countdown, the question clipped to a line, Skip and Show. */
	#describeHidden(ring: boolean): NativeNode {
		const question = this.#questions[this.#currentQuestionIndex()];
		const more = this.#questions.length > 1 ? `  +${this.#questions.length - 1} more` : "";
		const summary = text(
			[
				span("Question  ", "muted"),
				span(normalizedInlineInput(sanitizeCarriageReturns(question?.question ?? ""))),
				...(more ? [span(more, "muted")] : []),
			],
			{ truncate: "end", role: "omp.ask.summary" },
		);
		const hideKey = getKeybindings().getKeys("app.ask.hide")[0];
		const show = actionButton("Show", "show", {
			tone: "accent",
			...(hideKey ? { keys: hideKey } : {}),
			title: `Show the question${hideKey ? `  ${formatTooltipKey(hideKey)}` : ""}`,
		});
		const cancelKey = getKeybindings().getKeys("tui.select.cancel")[0];
		const skip = actionButton("Skip", "cancel", cancelKey ? { keys: cancelKey } : {});
		const items: (NativeNode | null)[] = [];
		if (this.#countdown) items.push(this.#describeTimer(this.#countdown, ring));
		// The summary grows (`omp.ask.summary`), end-aligning Skip and Show.
		items.push(summary, skip, show);
		return col([actionBar(items)], { role: "omp.editor.ask.hidden", gap: "md" });
	}

	/** Question tab: the question as markdown and its answers as radio/check rows (label, description, badge). */
	#describeQuestionBody(children: NativeChild[]): void {
		const active = this.#activeQuestionState();
		if (!active) return;
		const { question, state } = active;
		const rows = this.#questionRows(question);
		state.cursorIndex = clamp(state.cursorIndex, 0, Math.max(0, rows.length - 1));
		children.push(
			node(
				"md",
				{ text: replaceTabs(sanitizeCarriageReturns(question.question)), role: "omp.ask.question" },
				undefined,
				"question",
			),
		);
		// Radios (`omp.ask.option`, `omp.ask.other`) or checks (`omp.ask.check`, `omp.ask.other.check`); a chosen
		// row is `accent`-toned (a check also carries the check glyph), apart from the highlighted row (`selected`).
		const items = rows.map(rowItem => {
			const option = rowItem.kind === "option" ? question.options[rowItem.optionIndex ?? -1] : undefined;
			const checked =
				rowItem.kind === "other"
					? state.customInput !== undefined
					: option !== undefined && state.selectedOptions.has(option.label);
			const recommended = rowItem.kind === "option" && question.recommended === rowItem.optionIndex;
			const detail =
				describeRowDetail(rowItem, question, state) ??
				(rowItem.kind === "other" ? [span("Type your own answer")] : undefined);
			const role =
				rowItem.kind === "other"
					? question.multi
						? "omp.ask.other.check"
						: "omp.ask.other"
					: question.multi
						? "omp.ask.check"
						: "omp.ask.option";
			return node(
				"item",
				{
					// The badge replaces the ANSI `(Recommended)` suffix.
					label:
						rowItem.kind === "other"
							? [span(OTHER_LABEL)]
							: optionLabelSpans(question, rowItem.optionIndex ?? -1, rowItem.label),
					role,
					...(detail ? { detail } : {}),
					...(recommended ? { value: [span("Recommended")] } : {}),
					...(checked ? { tone: "accent" as const, ...(question.multi ? { icon: "check" } : {}) } : {}),
					// Notes this row without picking it, wherever the cursor is.
					actions: { menu: ["note"] },
				},
				undefined,
				rowItem.key,
			);
		});
		// Keyed per question: a click aimed at one question's list never lands on the next after it advances.
		children.push(
			node(
				"list",
				{ selected: rows[state.cursorIndex]?.key ?? null, role: "omp.ask.options" },
				items,
				`q${this.#currentQuestionIndex()}`,
			),
		);
		const highlighted = rows[state.cursorIndex];
		const option = highlighted?.kind === "option" ? question.options[highlighted.optionIndex ?? -1] : undefined;
		if (option?.preview?.trim()) {
			children.push(
				node("md", { text: replaceTabs(option.preview), role: "omp.ask.preview" }, undefined, "preview"),
			);
		}
	}

	/** Review tab: what is still unanswered, then every answer as question/answer pairs; Submit sends them. */
	#describeSubmitBody(children: NativeChild[]): void {
		const unanswered = this.#unansweredCount();
		const notice =
			unanswered > 0
				? [
						span(`${unanswered} unanswered`, "warning"),
						span(` · Submit still sends ${unanswered === this.#questions.length ? "the questions" : "the rest"}`),
					]
				: [span("All answered · Submit sends them")];
		children.push(node("text", { spans: notice, role: "omp.ask.notice" }, undefined, "notice"));
		const answers: { k: string; v: readonly TspSpan[] }[] = [];
		for (let index = 0; index < this.#questions.length; index++) {
			const question = this.#questions[index];
			const state = this.#states[index];
			if (!question || !state) continue;
			answers.push({ k: questionTabName(question, index), v: describeAnswer(question, state) });
		}
		children.push(node("kv", { items: answers, role: "omp.ask.answers" }, undefined, "answers"));
	}

	/**
	 * The action bar, the sheet's footer: the countdown and Hide (apart from
	 * the answer actions), then Note, Skip and the primary Submit (Enter's
	 * action on this tab; `Next` while more questions follow). Buttons say
	 * what they do; their keys live in their tooltips. A draft that owns input
	 * shows its hint in place of the answer actions.
	 */
	#describeActions(blocked: boolean, ring: boolean): NativeNode {
		const cancelKey = getKeybindings().getKeys("tui.select.cancel")[0];
		const skip = actionButton("Skip", "cancel", {
			...(cancelKey ? { keys: cancelKey } : {}),
			title: `Skip without answering${cancelKey ? `  ${formatTooltipKey(cancelKey)}` : ""}`,
		});
		const hideKey = getKeybindings().getKeys("app.ask.hide")[0];
		const hide = actionButton("Hide", "hide", {
			...(hideKey ? { keys: hideKey } : {}),
			title: `Hide until you are ready to answer${hideKey ? `  ${formatTooltipKey(hideKey)}` : ""}`,
		});
		const lead: NativeNode[] = this.#countdown ? [this.#describeTimer(this.#countdown, ring), hide] : [hide];
		const inputGuard = this.options.inputGuard;
		if (blocked && inputGuard) {
			return actionBar([
				...lead,
				text([span(plainText(this.#guardHint(inputGuard)), "muted")], { truncate: "end", role: "omp.ask.summary" }),
				skip,
			]);
		}
		if (this.#isSubmitTab()) {
			const submit = actionButton("Submit", "submit", {
				keys: "enter",
				tone: "accent",
				title: "Submit answers  enter",
			});
			return actionBar([...lead, null, skip, submit]);
		}
		const question = this.#questions[this.#currentQuestionIndex()];
		const last = this.#questions.length === 1;
		const enterLabel = last ? "Submit" : "Next";
		// A multi-select toggles on Space; Enter moves on.
		const submit = actionButton(enterLabel, "submit", {
			keys: "enter",
			tone: "accent",
			title: question?.multi ? `${enterLabel}  enter · Toggle  space` : `${enterLabel}  enter`,
		});
		const note = actionButton("Note", "note", {
			keys: "n",
			title: "Add a note to the highlighted answer  n",
		});
		return actionBar([...lead, null, note, skip, submit]);
	}

	/**
	 * Pointer actions: a tab click switches to it; a click on an answer row is
	 * Enter on it (Space for a multi-select option, so it toggles; its
	 * double-click `activate` is Enter); the action bar's Submit, Note and Skip
	 * run what Enter (see {@link #pressEnter} for Other), `n` and Esc run on the highlighted row, and a
	 * row's menu Note highlights that row and notes it; Hide/Show collapse and restore the dialog.
	 */
	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#closed || this.#promptActive) return;
		if (event.type === "action") {
			if (event.act === "cancel") {
				this.#finishCancel();
				return;
			}
			if (event.act === "hide" || event.act === "show") {
				this.#setHidden(event.act === "hide");
				return;
			}
			if (this.#hidden) return;
			// A pointer action on the dialog is an explicit hand-off from the draft.
			this.#releaseGuardForPointer();
			if (event.act === "submit") this.#pressEnter();
			else if (event.act === "note") this.#noteFromPointer(event.key);
			return;
		}
		if (event.type !== "select" && event.type !== "activate") return;
		if (this.#hidden) return;
		this.#releaseGuardForPointer();
		const key = leafKey(event.key);
		if (key === "tabs") {
			if (!this.#hasSubmitTab()) return;
			const index = event.item === "submit" ? this.#submitTabIndex() : Number(event.item);
			if (!Number.isInteger(index) || index < 0 || index > this.#submitTabIndex()) return;
			this.#countdown?.reset();
			if (index !== this.#activeTabIndex) this.#recordTabVisit(this.#activeTabIndex);
			this.#activeTabIndex = index;
			this.#submitScrollOffset = 0;
			this.#requestRender();
			return;
		}
		if (this.#isSubmitTab() || key !== `q${this.#currentQuestionIndex()}`) return;
		const active = this.#activeQuestionState();
		if (!active) return;
		const { question, state } = active;
		const rows = this.#questionRows(question);
		const index = rows.findIndex(rowItem => rowItem.key === event.item);
		const rowItem = rows[index];
		if (!rowItem) return;
		this.#countdown?.reset();
		state.cursorIndex = index;
		state.manualScroll = false;
		const toggles = event.type === "select" && question.multi === true && rowItem.kind === "option";
		this.#commitRow(question, state, rowItem, !toggles);
		this.#requestRender();
	}

	/**
	 * The action bar's Submit/Next: submit on the Review tab, else commit the highlighted row —
	 * except Other, whose row (click or Enter) already opens the editor. Reopening it here trapped a
	 * cancelled Other: Next kept bringing the editor back instead of moving on. With a Review tab to
	 * land on, Next keeps any custom answer and moves on; a lone single-select question has nowhere
	 * to go but submitting nothing, so it still asks.
	 */
	#pressEnter(): void {
		this.#countdown?.reset();
		if (this.#isSubmitTab()) {
			this.#finishSubmit();
			return;
		}
		const active = this.#activeQuestionState();
		const rowItem = active ? this.#questionRows(active.question)[active.state.cursorIndex] : undefined;
		if (!active || !rowItem) return;
		if (rowItem.kind === "other" && this.#hasSubmitTab()) {
			this.#advanceAfterQuestion();
			return;
		}
		this.#commitRow(active.question, active.state, rowItem, true);
		this.#requestRender();
	}

	/** `n`: a note on the highlighted row of the question shown (questions only). */
	#pressNote(): void {
		if (this.#isSubmitTab()) return;
		this.#countdown?.reset();
		const active = this.#activeQuestionState();
		const rowItem = active ? this.#questionRows(active.question)[active.state.cursorIndex] : undefined;
		if (active && rowItem) void this.#promptForNote(active.question, active.state, rowItem);
	}

	/**
	 * Note from the action bar (keypath `…/note`: the highlighted row) or from a row's menu (keypath
	 * `…/q<i>/<row>`: that row, highlighted first). A menu on a list the dialog has moved past does nothing.
	 */
	#noteFromPointer(keypath: string): void {
		const [listKey, rowKey] = keypath.split("/").slice(-2);
		if (listKey && /^q\d+$/.test(listKey)) {
			const active = this.#activeQuestionState();
			if (!active || this.#isSubmitTab() || listKey !== `q${this.#currentQuestionIndex()}`) return;
			const index = this.#questionRows(active.question).findIndex(row => row.key === rowKey);
			if (index < 0) return;
			active.state.cursorIndex = index;
			active.state.manualScroll = false;
			this.#requestRender();
		}
		this.#pressNote();
	}

	/** Re-describe once a second while a countdown ring is shown (the ring's value is data, not a terminal clock). */
	#startElapsedTick(): void {
		if (this.#elapsedTimer || this.#closed) return;
		this.#elapsedTimer = setInterval(() => {
			if (this.#closed) {
				this.#stopElapsedTick();
				return;
			}
			this.#requestRender();
		}, 1000);
		this.#elapsedTimer.unref?.();
	}

	#stopElapsedTick(): void {
		if (!this.#elapsedTimer) return;
		clearInterval(this.#elapsedTimer);
		this.#elapsedTimer = undefined;
	}

	/** Re-describe once a second while a countdown ring is shown (no-op when `#elapsedTimer` already ticks). */
	#startRingTick(): void {
		if (this.#ringTick || this.#elapsedTimer || this.#closed) return;
		this.#ringTick = setInterval(() => {
			if (this.#closed) {
				this.#stopRingTick();
				return;
			}
			this.#requestRender();
		}, 1000);
		this.#ringTick.unref?.();
	}

	#stopRingTick(): void {
		if (!this.#ringTick) return;
		clearInterval(this.#ringTick);
		this.#ringTick = undefined;
	}

	#dialogHeight(width: number, termRows: number, footerRows: number): number {
		const key = `${width}:${termRows}:${footerRows}:${this.#expanded ? 1 : 0}`;
		if (this.#stableHeight?.key === key) return this.#stableHeight.total;
		const total = this.#measureHeight(width, termRows, footerRows);
		this.#stableHeight = { key, total };
		return total;
	}

	/** Measure the tallest tab's natural content height, clamped to
	 *  DIALOG_HEIGHT_RATIO of the terminal and never taller than the terminal
	 *  itself: MIN_DIALOG_ROWS is a preference, a short split pane is a limit.
	 *  Derived from questions, viewport and footer rows only — never from
	 *  cursor, tab, or answer state — so the box size is stable for the
	 *  dialog's lifetime at a given terminal size. */
	#measureHeight(width: number, termRows: number, footerRows: number): number {
		const safeRows = Math.max(6, termRows);
		const maxHeight = Math.min(safeRows, Math.max(MIN_DIALOG_ROWS, Math.floor(safeRows * DIALOG_HEIGHT_RATIO)));
		const chrome = 4 + footerRows; // topBorder + divider + divider + footer + bottomBorder
		const tabBarRows = this.#hasSubmitTab() ? 1 : 0;
		const mdTheme = getMarkdownTheme();
		let needed = MIN_DIALOG_ROWS;
		for (let index = 0; index < this.#questions.length; index++) {
			const question = this.#questions[index];
			const state = this.#states[index];
			if (!question || !state) continue;
			const titleRows = this.#expanded ? Number.POSITIVE_INFINITY : MAX_HEADER_ROWS;
			const headerRows = tabBarRows + renderQuestionTitle(question, width, titleRows).length;
			const rowItems = this.#questionRows(question);
			const listRows = (listWidth: number): number => {
				let total = 0;
				for (const rowItem of rowItems) {
					total += renderRowLabel(
						rowItem,
						question,
						state,
						false,
						mdTheme,
						this.#previewCache,
						listWidth,
						this.#expanded,
						"",
						{ inlineOtherEnabled: this.options.autoInlineOther !== false, measureOnly: true },
					).length;
				}
				return total;
			};
			const body = listRows(width);
			needed = Math.max(needed, chrome + headerRows + Math.max(MIN_BODY_ROWS, body));
		}
		if (this.#hasSubmitTab()) {
			// Warning line + blank, one summary line per question, blank, and
			// the Submit row; note lines added later scroll within the body.
			const body = 2 + this.#questions.length + 2;
			needed = Math.max(needed, chrome + tabBarRows + 1 + Math.max(MIN_BODY_ROWS, body));
		}
		return Math.min(needed, maxHeight);
	}

	#titleText(): string {
		return this.#remainingSeconds === undefined ? "Ask" : `Ask (${this.#remainingSeconds}s)`;
	}

	#questionChipLabel(question: ExtensionAskDialogQuestion, index: number): string {
		const base = questionTabLabel(question, index);
		return this.#deferredTabs.has(index) ? `⏸ ${base}` : base;
	}

	#renderTopBorderWithStatus(width: number, title: string): string | undefined {
		if (width < 44) return undefined;
		const operatorSec = Math.floor(this.getOperatorElapsedMs() / 1000);
		const stageSec = Math.floor(Math.max(0, this.#now() - this.#stageStartedAtMs) / 1000);
		const opClock = formatElapsedClock(operatorSec);
		const stageClock = formatElapsedClock(stageSec);
		const timerPart = width >= 64 ? `⏱ твоё ${opClock} · этап ${stageClock}` : `⏱ ${opClock}/${stageClock}`;
		const deferredCount = this.options.deferredCount ?? 0;
		const candidates: string[] = [];
		if (deferredCount > 0) {
			candidates.push(`отложено: ${deferredCount} · ${timerPart}`);
			candidates.push(`отл:${deferredCount} · ${timerPart}`);
		}
		candidates.push(timerPart);

		const box = theme.boxRound;
		const inner = Math.max(0, width - 2);
		const shownTitle = title ? truncateToWidth(` ${title} `, Math.max(0, inner - 2)) : "";
		const titleCols = visibleWidth(shownTitle);
		for (const candidate of candidates) {
			const paddedBadge = ` ${candidate} `;
			const badgeCols = visibleWidth(paddedBadge);
			const fillWidth = inner - 2 - titleCols - badgeCols;
			if (fillWidth >= 1) {
				return (
					theme.fg("border", box.topLeft + box.horizontal) +
					(shownTitle ? theme.bold(theme.fg("accent", shownTitle)) : "") +
					theme.fg("border", box.horizontal.repeat(fillWidth)) +
					theme.fg("muted", paddedBadge) +
					theme.fg("border", box.horizontal + box.topRight)
				);
			}
		}
		return undefined;
	}

	#setHidden(hidden: boolean): void {
		if (this.#hidden === hidden) return;
		this.#hidden = hidden;
		this.#countdown?.reset();
		this.#requestRender();
	}

	/** True while a draft that predates the dialog still owns typing. */
	#guardBlocks(): boolean {
		return !this.#guardReleased && (this.options.inputGuard?.isBlocked() ?? false);
	}

	/** Up/down hand the keyboard to the dialog for good; the draft stays untouched beneath it. */
	#releaseGuard(): void {
		this.#armed = true;
		this.#guardReleased = true;
		this.#native = undefined;
		this.#hidden = false;
		this.#requestRender();
	}

	#releaseGuardForPointer(): void {
		this.#armed = true;
		if (!this.#guardBlocks()) return;
		this.#guardReleased = true;
		this.#native = undefined;
	}

	#isNavigationArmKey(keyData: string): boolean {
		if (matchesSelectUp(keyData) || matchesSelectDown(keyData)) return true;
		return (
			matchesKey(keyData, "up") ||
			matchesKey(keyData, "down") ||
			matchesKey(keyData, "left") ||
			matchesKey(keyData, "right") ||
			matchesKey(keyData, "shift+up") ||
			matchesKey(keyData, "shift+down") ||
			matchesKey(keyData, "tab") ||
			matchesKey(keyData, "shift+tab")
		);
	}

	#isArmingEnterKey(keyData: string): boolean {
		return (
			matchesKey(keyData, "enter") ||
			matchesKey(keyData, "return") ||
			keyData === "\n" ||
			keyData === "\r" ||
			matchesKey(keyData, "shift+enter") ||
			matchesKey(keyData, "shift+return") ||
			keyData === "\x1b[13;2u" ||
			keyData === "\x1b[27;2;13~"
		);
	}

	#isArmingGuardedInput(keyData: string): boolean {
		if (matchesKey(keyData, "space") || keyData === " ") return true;
		if (extractPrintableText(keyData) !== undefined) return true;
		return (
			!keyData.startsWith("\x1b") &&
			keyData.length >= 1 &&
			(keyData.charCodeAt(0) >= 32 || (keyData.length > 1 && keyData.includes("\n"))) &&
			keyData !== "\x7f"
		);
	}

	#guardHint(inputGuard: AskDialogInputGuard): string {
		return `${editorKeys("tui.select.up", "tui.select.down")} answer · ${inputGuard.hint}`;
	}

	/** Hidden: one line in the composer's place — title (with countdown), the question clipped to fit, and how to bring it back. */
	#renderHidden(width: number): readonly string[] {
		const hideKey = editorKey("app.ask.hide");
		const enter = formatKeyHint("enter");
		const inputGuard = this.options.inputGuard;
		const blocked = this.#guardBlocks();
		// While a draft owns input, Enter goes to the draft, so only the hide key restores.
		const show = blocked ? hideKey : hideKey ? `${hideKey}/${enter}` : enter;
		const hints: string[] = [];
		if (blocked && inputGuard) hints.push(this.#guardHint(inputGuard));
		if (show) hints.push(`${show} show`);
		hints.push(`${editorKey("tui.select.cancel")} cancel`);
		const hint = theme.fg("dim", ` · ${hints.join(" · ")}`);
		const label = theme.fg("accent", `${this.#titleText()} hidden:`);
		const question = this.#questions[this.#currentQuestionIndex()];
		const more = this.#questions.length > 1 ? theme.fg("dim", ` (+${this.#questions.length - 1} more)`) : "";
		const summary = normalizedInlineInput(sanitizeCarriageReturns(question?.question ?? ""));
		const summaryWidth = Math.max(1, width - visibleWidth(label) - visibleWidth(more) - visibleWidth(hint) - 1);
		const clipped = truncateToWidth(summary, summaryWidth, Ellipsis.Unicode);
		return [truncateToWidth(`${label} ${theme.fg("muted", clipped)}${more}${hint}`, width, Ellipsis.Unicode)];
	}

	#hasSubmitTab(): boolean {
		// Multi questions confirm on the Submit tab (Enter toggles, never
		// submits), so any multi question forces the tab even when there is
		// only one question.
		return this.#questions.length > 1 || this.#questions.some(question => question.multi);
	}

	#submitTabIndex(): number {
		return this.#questions.length;
	}

	#isSubmitTab(): boolean {
		return this.#hasSubmitTab() && this.#activeTabIndex === this.#submitTabIndex();
	}

	#currentQuestionIndex(): number {
		return clamp(this.#activeTabIndex, 0, Math.max(0, this.#questions.length - 1));
	}

	#requestRender(): void {
		this.#native = undefined;
		this.options.tui?.requestRender();
	}

	#renderHeader(width: number, maxTitleRows: number): string[] {
		const lines: string[] = [];
		if (this.#hasSubmitTab()) {
			const tabs: Tab[] = [
				...this.#questions.map((question, index) => ({
					id: String(index),
					label: this.#questionChipLabel(question, index),
				})),
				{ id: "submit", label: "Submit" },
			];
			this.#tabBar = new TabBar("", tabs, getTabBarTheme(), this.#activeTabIndex);
			this.#tabBar.showHint = false;
			lines.push(...this.#tabBar.render(width));
		}
		if (this.#isSubmitTab()) {
			this.#headerExpandable = false;
			this.#descExpandable = false;
			lines.push(theme.bold(theme.fg("accent", "Review answers")));
			return lines;
		}
		const questionIndex = this.#currentQuestionIndex();
		const question = this.#questions[questionIndex];
		if (!question) {
			this.#headerExpandable = false;
			this.#descExpandable = false;
			return lines;
		}
		const wrapped = wrapQuestionTitle(question, width);
		this.#headerExpandable = wrapped.length > MAX_HEADER_ROWS;
		this.#descExpandable = questionDescriptionsOverflow(question, width);
		const maxRows = this.#expanded ? maxTitleRows : Math.min(MAX_HEADER_ROWS, maxTitleRows);
		lines.push(...renderQuestionTitle(question, width, maxRows));
		return lines;
	}

	#expandHint(): string {
		if (!this.#headerExpandable && !this.#descExpandable) return "";
		return ` · ${expandKeyHint()} ${this.#expanded ? "collapse" : "expand"}`;
	}

	#footerHintText(indicator: string): string {
		// Hide rides along with cancel: both leave the question view without answering.
		const hideKey = editorKey("app.ask.hide");
		const cancel = `${editorKey("tui.select.cancel")} cancel${hideKey ? ` · ${hideKey} hide` : ""}`;
		const enter = formatKeyHint("enter");
		const upDown = editorKeys("tui.select.up", "tui.select.down");
		const inputGuard = this.options.inputGuard;
		if (inputGuard && this.#guardBlocks()) return `${this.#guardHint(inputGuard)}${this.#expandHint()} · ${cancel}`;
		if (this.#isSubmitTab()) {
			const scroll = indicator ? ` ${indicator} scroll ·` : "";
			return `${enter} submit · ${upDown} scroll ·${scroll} ${cancel}`;
		}
		const question = this.#questions[this.#currentQuestionIndex()];
		if (
			this.options.tripleEnterConfirm &&
			!question?.multi &&
			this.#confirmTapCount > 0 &&
			this.#confirmTapCount < 3
		) {
			const dots = this.#formatConfirmDots();
			const remaining = 3 - this.#confirmTapCount;
			return `Подтверждение: ${dots} (нажми Enter ещё ${remaining} раз) · ${upDown} move · ${cancel}`;
		}
		// Enter advances in multi-question dialogs and submits single-question ones.
		const enterAction = this.#questions.length > 1 ? "next" : "submit";
		const action = question?.multi
			? `${formatKeyHint("space")} toggle · ${enter} ${enterAction}`
			: `${enter} select · ${formatKeyHint("n")} note`;
		const tabs = this.#hasSubmitTab() ? ` · ${formatKeyHints(["tab", "left", "right"])} question` : "";
		const expand = this.#expandHint();
		if (this.#questionCanPage && indicator) {
			const pageKeys = editorKeys("tui.select.pageUp", "tui.select.pageDown");
			return `${action} · ${upDown}${tabs} · ${cancel}${expand} · ${pageKeys} ${indicator}`;
		}
		const scroll = indicator ? ` ${indicator} scroll ·` : "";
		const navHint = this.#navigationHintSegment();
		if (!this.#hasSubmitTab() && !indicator && !question?.multi) {
			const cancelOnly = `${editorKey("tui.select.cancel")} cancel`;
			if (navHint) {
				if (this.#dialogWidth >= 96) {
					const wide = `${action} · ${navHint} · ${cancel}${expand}`;
					if (visibleWidth(wide) <= this.#contentWidth) return wide;
				}
				if (this.#dialogWidth >= 72) {
					const full = `${action} · ${navHint} · ${cancelOnly}${expand}`;
					if (visibleWidth(full) <= this.#contentWidth) return full;
					return `${enter} select · ${navHint} · ${cancelOnly}`;
				}
				const mid = `${enter} select · ${navHint} · ${cancelOnly}`;
				if (visibleWidth(mid) <= this.#contentWidth) return mid;
				const compact = `${enter} · ${navHint} · ${editorKey("tui.select.cancel")}`;
				if (visibleWidth(compact) <= this.#contentWidth) return compact;
				return navHint;
			}
			if (this.#contentWidth >= 96) {
				return `${action} · Shift+↑/↓ вопросы · ${cancel}${expand}`;
			}
			const std = `${enter} select · Shift+↑/↓ вопросы · ${cancelOnly}${expand}`;
			if (visibleWidth(std) <= this.#contentWidth) return std;
			return `${enter} select · ${cancelOnly}`;
		}
		if (navHint && this.#dialogWidth >= 96) {
			const wideMulti = `${action} · ${upDown} move${tabs} · ${navHint} ·${scroll} ${cancel}${expand}`;
			if (visibleWidth(wideMulti) <= this.#contentWidth) return wideMulti;
		}
		return `${action} · ${upDown} move${tabs} ·${scroll} ${cancel}${expand}`;
	}

	#navigationHintSegment(): string {
		if (this.#dialogWidth < 48) return "";
		const showBack = this.#visitHistory.length > 0 || Boolean(this.options.canGoBack);
		const showDefer = !this.#isSubmitTab() && (this.options.allowDefer ?? this.#questions.length > 1);
		if (!showBack && !showDefer) return "";
		const parts: string[] = [];
		if (this.#dialogWidth >= 72) {
			if (showBack) {
				const rawPrev = this.#visitHistory.length === 0 ? this.options.previousStepLabel?.trim() : undefined;
				const prevSuffix =
					rawPrev && this.#dialogWidth >= 96
						? ` (${truncateToWidth(sanitizeCarriageReturns(rawPrev), 14, Ellipsis.Unicode)})`
						: "";
				parts.push(`Alt+← Назад${prevSuffix}`);
			}
			if (showDefer) parts.push("Alt+D Отложить");
		} else {
			if (showBack) parts.push("Alt+← назад");
			if (showDefer) parts.push("Alt+D отл.");
		}
		return parts.join(" · ");
	}

	#formatConfirmDots(): string {
		if (this.#confirmTapCount <= 0) return "○ ○ ○";
		if (this.#confirmTapCount === 1) return "● ○ ○";
		if (this.#confirmTapCount === 2) return "● ● ○";
		return "● ● ●";
	}

	#clearConfirmDecayTimer(): void {
		if (!this.#confirmDecayTimer) return;
		clearTimeout(this.#confirmDecayTimer);
		this.#confirmDecayTimer = undefined;
	}

	#scheduleConfirmDecay(): void {
		this.#clearConfirmDecayTimer();
		const decayMs = this.options.confirmDecayMs ?? 1200;
		this.#confirmDecayTimer = setTimeout(() => {
			this.#confirmDecayTimer = undefined;
			if (this.#closed || this.#confirmTapCount <= 0) return;
			this.#confirmTapCount = Math.max(0, this.#confirmTapCount - 1);
			this.#requestRender();
			if (this.#confirmTapCount > 0) {
				this.#scheduleConfirmDecay();
			}
		}, decayMs);
		this.#confirmDecayTimer.unref?.();
	}

	#clearUndoTimer(): void {
		if (!this.#undoTimer) return;
		clearInterval(this.#undoTimer);
		this.#undoTimer = undefined;
	}

	#renderUndoFooterLines(innerWidth: number): string[] {
		const totalSec = Math.max(1, Math.ceil((this.options.undoCountdownMs ?? 10_000) / 1000));
		const remSec = Math.max(0, Math.ceil(this.#undoRemainingMs / 1000));
		const filledBars = clamp(Math.round((remSec / totalSec) * 10), 0, 10);
		const bar = `${"█".repeat(filledBars)}${"░".repeat(10 - filledBars)}`;
		const fullBanner = `⏱ ОТПРАВКА ЧЕРЕЗ ${remSec}с [${bar}] · Esc / Backspace — ОТМЕНИТЬ и вернуться к выбору · Enter — отправить сейчас`;
		if (innerWidth >= visibleWidth(fullBanner)) {
			return [theme.bold(theme.fg("warning", fullBanner))];
		}
		const line1 = `⏱ ОТПРАВКА ЧЕРЕЗ ${remSec}с [${bar}] · Esc / Backspace — ОТМЕНИТЬ`;
		const line2 = `Esc / Backspace — ОТМЕНИТЬ и вернуться к выбору · Enter — отправить сейчас`;
		return [theme.bold(theme.fg("warning", line1)), theme.bold(theme.fg("warning", line2))];
	}

	#questionRows(question: ExtensionAskDialogQuestion): QuestionRow[] {
		const display = displayOptionLabels(question);
		const rows: QuestionRow[] = question.options.map((option, index) => ({
			kind: "option",
			key: `option:${index}`,
			label: display[index] ?? sanitizeCarriageReturns(option.label),
			optionIndex: index,
		}));
		rows.push({ kind: "other", key: "other", label: OTHER_OPTION, optionIndex: undefined });
		return rows;
	}

	#activeQuestionState(): { question: ExtensionAskDialogQuestion; state: QuestionState } | undefined {
		const question = this.#questions[this.#currentQuestionIndex()];
		const state = this.#states[this.#currentQuestionIndex()];
		if (!question || !state) return undefined;
		return { question, state };
	}

	#handleQuestionInput(keyData: string): void {
		const active = this.#activeQuestionState();
		if (!active) return;
		const { question, state } = active;
		const rows = this.#questionRows(question);
		const rowItem = rows[state.cursorIndex];
		const onInlineOther = rowItem?.kind === "other" && this.options.autoInlineOther !== false;
		if (matchesSelectPageUp(keyData)) {
			state.scrollOffset = Math.max(0, state.scrollOffset - Math.max(1, this.#bodyRows - 1));
			state.manualScroll = true;
			this.#requestRender();
			return;
		}
		if (matchesSelectPageDown(keyData)) {
			state.scrollOffset += Math.max(1, this.#bodyRows - 1);
			state.manualScroll = true;
			this.#requestRender();
			return;
		}
		if (matchesSelectUp(keyData)) {
			if (onInlineOther && state.inlineEditor.getCursor().line > 0) {
				state.inlineEditor.handleInput(keyData);
				this.#requestRender();
				return;
			}
			this.#confirmTapCount = 0;
			this.#clearConfirmDecayTimer();
			state.cursorIndex = clamp(state.cursorIndex - 1, 0, Math.max(0, rows.length - 1));
			state.manualScroll = false;
			this.#requestRender();
			return;
		}
		if (matchesSelectDown(keyData)) {
			if (onInlineOther && state.inlineEditor.getCursor().line < state.inlineEditor.getLines().length - 1) {
				state.inlineEditor.handleInput(keyData);
				this.#requestRender();
				return;
			}
			this.#confirmTapCount = 0;
			this.#clearConfirmDecayTimer();
			state.cursorIndex = clamp(state.cursorIndex + 1, 0, Math.max(0, rows.length - 1));
			state.manualScroll = false;
			this.#requestRender();
			return;
		}
		if (!rowItem) return;
		const isShiftEnter =
			matchesKey(keyData, "shift+enter") ||
			matchesKey(keyData, "shift+return") ||
			keyData === "\x1b[13;2u" ||
			keyData === "\x1b[13;2~" ||
			keyData === "\x1b[27;2;13~";
		const isEnter =
			!isShiftEnter && (matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n");
		const isSpace = matchesKey(keyData, "space") || keyData === " ";
		if (onInlineOther) {
			if (matchesAppFollowUp(keyData)) {
				if (
					(state.customInput && state.customInput.trim().length > 0) ||
					(state.customInputImages && state.customInputImages.length > 0)
				) {
					this.#submitInlineOtherAnswer(question, state, rowItem);
				}
				return;
			}
			if (matchesAppExternalEditor(keyData) && this.options.externalEditor) {
				void this.#openInlineExternalEditor(this.#currentQuestionIndex());
				return;
			}
			if (isEnter) {
				if (this.#pendingPastes.length > 0) {
					this.#inlineSubmitQueuedQuestionIndex = this.#currentQuestionIndex();
					return;
				}
				const hasAnswer =
					Boolean(state.customInput && state.customInput.trim().length > 0) ||
					Boolean(state.customInputImages && state.customInputImages.length > 0);
				if ((state.inlineCustomDirty || this.options.autoInlineOther) && hasAnswer) {
					this.#submitInlineOtherAnswer(question, state, rowItem);
					return;
				}
				if (this.options.autoInlineOther) {
					state.inlineCustomDirty = true;
					this.#requestRender();
					return;
				}
				this.#commitRow(question, state, rowItem, true);
				return;
			}
			const isNoteShortcutOnEmptyOther =
				(keyData === "n" || keyData === "N") &&
				state.customInput === undefined &&
				!state.inlineCustomDirty &&
				!this.options.autoInlineOther;
			if (!isNoteShortcutOnEmptyOther) {
				this.#confirmTapCount = 0;
				this.#clearConfirmDecayTimer();
				if (isShiftEnter) {
					state.inlineCustomDirty = true;
					state.inlineEditor.handleInput("\x1b[13;2u");
				} else if (!keyData.startsWith("\x1b") && keyData.length > 1 && keyData.includes("\n")) {
					state.inlineCustomDirty = true;
					state.inlineEditor.pasteText(keyData.replace(/\r\n/g, "\n"));
				} else {
					state.inlineEditor.handleInput(keyData);
				}
				this.#syncQuestionFromInlineEditor(this.#currentQuestionIndex());
				this.#requestRender();
				return;
			}
		}
		if (keyData === "n" || keyData === "N") {
			this.#pressNote();
			return;
		}
		if (!question.multi && rowItem.kind === "option" && this.options.inputGuard?.matchesPushToTalk?.(keyData)) {
			if (this.options.onDraftInput) this.options.onDraftInput(keyData);
			else this.options.inputGuard.handleInput(keyData);
			this.#requestRender();
			return;
		}
		if (!isEnter && !(question.multi && isSpace)) return;
		this.#commitRow(question, state, rowItem, isEnter);
	}

	/** Enter (`isEnter`) or multi-select Space on a row: toggle, select, or prompt for its answer. */
	#commitRow(
		question: ExtensionAskDialogQuestion,
		state: QuestionState,
		rowItem: QuestionRow,
		isEnter: boolean,
	): void {
		if (rowItem.kind === "other") {
			void this.#promptForCustomInput(question, state, rowItem);
			return;
		}
		const option = question.options[rowItem.optionIndex ?? -1];
		if (!option) return;
		if (question.multi) {
			if (isEnter) {
				// Enter confirms the current selection without toggling the
				// focused option; Space toggles. Advances to the next question
				// (submitting only for a single-question dialog), matching
				// single-select Enter (#8252).
				this.#advanceAfterQuestion();
				return;
			}
			if (state.selectedOptions.has(option.label)) {
				state.selectedOptions.delete(option.label);
				clearNoteIfRow(state, rowItem.key);
			} else {
				state.selectedOptions.add(option.label);
			}
			this.#requestRender();
			return;
		}
		if (this.options.tripleEnterConfirm && isEnter) {
			this.#confirmTapCount = Math.min(3, this.#confirmTapCount + 1);
			if (this.#confirmTapCount < 3) {
				this.#scheduleConfirmDecay();
				this.#requestRender();
				return;
			}
			this.#clearConfirmDecayTimer();
		}
		state.selectedOptions = new Set([option.label]);
		state.customInput = undefined;
		state.customInputImages = undefined;
		state.rawImages = [];
		state.inlineCustomDirty = false;
		this.#setInlineEditorText(state, "");
		clearNoteUnlessRow(state, rowItem.key);
		this.#advanceAfterQuestion();
	}

	#handleSubmitTabInput(keyData: string): void {
		if (matchesSelectUp(keyData)) {
			this.#submitScrollOffset = Math.max(0, this.#submitScrollOffset - 1);
			this.#requestRender();
			return;
		}
		if (matchesSelectDown(keyData)) {
			// Clamped against the rendered line count in #renderSubmitBody.
			this.#submitScrollOffset += 1;
			this.#requestRender();
			return;
		}
		const isEnter = matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n";
		if (isEnter) this.#finishSubmit();
	}

	#recordTabVisit(tabIndex: number): void {
		if (this.#visitHistory.at(-1) === tabIndex) return;
		this.#visitHistory.push(tabIndex);
		if (this.#visitHistory.length > 64) {
			this.#visitHistory.splice(0, this.#visitHistory.length - 64);
		}
	}

	#createInlineEditor(questionIndex: number): Editor {
		const editor = new Editor(getEditorTheme());
		editor.setBorderVisible(false);
		editor.setPromptGutter("> ");
		editor.disableSubmit = true;
		editor.setMaxHeight(6);
		editor.setScrollbarVisible(true);
		editor.atomicTokenPattern = PLACEHOLDER_REGEX;
		editor.decorateText = text =>
			renderPlaceholders(
				text,
				{
					renderText: value => value,
					renderReference: value => theme.bold(theme.fg("accent", value)),
					renderSkill: label => label,
					renderMention: label => label,
				},
				PLACEHOLDER_REGEX,
			);
		if (this.#autocompleteProvider) {
			editor.setAutocompleteProvider(this.#autocompleteProvider);
		}
		editor.onAutocompleteUpdate = () => {
			this.#native = undefined;
			this.#requestRender();
		};
		editor.onChange = () => {
			this.#syncQuestionFromInlineEditor(questionIndex);
		};
		return editor;
	}

	#setInlineEditorText(state: QuestionState, text: string): void {
		this.#syncingInlineEditor = true;
		try {
			state.inlineEditor.setText(text);
		} finally {
			this.#syncingInlineEditor = false;
		}
	}

	#syncQuestionFromInlineEditor(questionIndex: number): void {
		if (this.#syncingInlineEditor) return;
		const question = this.#questions[questionIndex];
		const state = this.#states[questionIndex];
		if (!question || !state) return;
		const rawText = state.inlineEditor.getExpandedText();
		let keptImages: ImageContent[] | undefined;
		if (state.rawImages.length > 0) {
			const compacted = compactImageMarkers(rawText, state.rawImages.length, { byAppearance: true });
			if (compacted === null) {
				keptImages = [...state.rawImages];
			} else if (compacted.keep.length > 0) {
				keptImages = compacted.keep
					.map(i => state.rawImages[i])
					.filter((img): img is ImageContent => img !== undefined);
			} else {
				state.rawImages = [];
				keptImages = undefined;
			}
		}
		if (rawText.length > 0 || (keptImages && keptImages.length > 0)) {
			state.customInput = rawText;
			state.customInputImages = keptImages;
			state.inlineCustomDirty = true;
			if (!question.multi) {
				state.selectedOptions.clear();
				clearNoteUnlessRow(state, "other");
			}
		} else {
			state.customInput = undefined;
			state.customInputImages = undefined;
			state.inlineCustomDirty = false;
			clearNoteIfRow(state, "other");
		}
	}

	#submitInlineOtherAnswer(question: ExtensionAskDialogQuestion, state: QuestionState, rowItem: QuestionRow): void {
		state.inlineCustomDirty = false;
		if (!question.multi) {
			state.selectedOptions.clear();
			clearNoteUnlessRow(state, rowItem.key);
		}
		if (this.options.tripleEnterConfirm && !question.multi) {
			this.#confirmTapCount = Math.min(3, this.#confirmTapCount + 1);
			if (this.#confirmTapCount < 3) {
				this.#scheduleConfirmDecay();
				this.#requestRender();
				return;
			}
			this.#clearConfirmDecayTimer();
		}
		if (question.multi && this.#questions.length === 1) {
			this.#deferredTabs.delete(this.#currentQuestionIndex());
			if (this.#activeTabIndex !== this.#submitTabIndex()) this.#recordTabVisit(this.#activeTabIndex);
			this.#activeTabIndex = this.#submitTabIndex();
			this.#submitScrollOffset = 0;
			this.#requestRender();
		} else {
			this.#advanceAfterQuestion();
		}
	}

	async #openInlineExternalEditor(questionIndex: number): Promise<void> {
		const externalEditor = this.options.externalEditor;
		const state = this.#states[questionIndex];
		if (!externalEditor || !state) return;
		this.#promptActive = true;
		try {
			const result = await externalEditor(state.inlineEditor.getExpandedText());
			if (!this.#closed && result !== null) {
				this.#setInlineEditorText(state, result);
				this.#syncQuestionFromInlineEditor(questionIndex);
			}
		} finally {
			this.#promptActive = false;
			this.#runDeferredTimeout();
			this.#requestRender();
		}
	}

	#handleInlineAutocompleteInput(keyData: string): boolean {
		if (this.#isSubmitTab() || this.options.autoInlineOther === false) return false;
		const active = this.#activeQuestionState();
		if (!active) return false;
		const rowItem = this.#questionRows(active.question)[active.state.cursorIndex];
		if (rowItem?.kind !== "other" || !active.state.inlineEditor.isShowingAutocomplete()) return false;
		if (matchesSelectCancel(keyData) || matchesKey(keyData, "escape") || matchesKey(keyData, "esc")) {
			const primaryCancel = getKeybindings().getKeys("tui.select.cancel")[0];
			const cancelKey = matchesSelectCancel(keyData)
				? keyData
				: primaryCancel === "ctrl+g"
					? "\x07"
					: primaryCancel === "ctrl+c"
						? "\x03"
						: "\x1b";
			active.state.inlineEditor.handleInput(cancelKey);
			return true;
		}
		if (
			matchesKey(keyData, "up") ||
			matchesKey(keyData, "down") ||
			matchesKey(keyData, "pageUp") ||
			matchesKey(keyData, "pageDown") ||
			matchesKey(keyData, "right")
		) {
			active.state.inlineEditor.handleInput(keyData);
			return true;
		}
		if (
			matchesKey(keyData, "tab") ||
			keyData === "\t" ||
			matchesKey(keyData, "enter") ||
			matchesKey(keyData, "return") ||
			keyData === "\r" ||
			keyData === "\n"
		) {
			active.state.inlineEditor.handleInput("\t");
			this.#syncQuestionFromInlineEditor(this.#currentQuestionIndex());
			return true;
		}
		return false;
	}

	#isInlineEditorFocused(): boolean {
		if (this.#isSubmitTab() || this.options.autoInlineOther === false) return false;
		const active = this.#activeQuestionState();
		if (!active) return false;
		const rowItem = this.#questionRows(active.question)[active.state.cursorIndex];
		if (rowItem?.kind !== "other") return false;
		return Boolean(
			this.options.autoInlineOther ||
			active.state.inlineCustomDirty ||
			(active.state.customInput && active.state.customInput.length > 0) ||
			(active.state.customInputImages && active.state.customInputImages.length > 0) ||
			active.state.inlineEditor.isShowingAutocomplete(),
		);
	}

	#isBackShortcut(keyData: string, inlineTyping: boolean): boolean {
		if (inlineTyping) return false;
		if (matchesKey(keyData, "alt+left") || keyData === "\x1b\x1b[D" || keyData === "\x1b\x1bOD") return true;
		return matchesKey(keyData, "ctrl+b") || keyData === "\x02";
	}

	#isDeferShortcut(keyData: string, inlineTyping: boolean): boolean {
		if (matchesKey(keyData, "alt+d") || keyData === "\x1bd" || keyData === "\x1bD") return true;
		return !inlineTyping && (matchesKey(keyData, "ctrl+d") || keyData === "\x04");
	}

	#handleBackNavigation(): void {
		this.#confirmTapCount = 0;
		this.#clearConfirmDecayTimer();
		if (this.#visitHistory.length > 0) {
			const prevTab = this.#visitHistory.pop()!;
			this.#activeTabIndex = prevTab;
			this.#submitScrollOffset = 0;
			this.#requestRender();
			return;
		}
		if (this.options.canGoBack) {
			const draft = this.#buildDraftItem(this.#currentQuestionIndex());
			this.#finishNavigate({
				kind: "back",
				draft,
				operatorElapsedMs: this.#dialogElapsedMs(),
				results: [],
			});
		}
	}

	#handleDeferNavigation(): void {
		if (!(this.options.allowDefer ?? this.#questions.length > 1)) return;
		this.#confirmTapCount = 0;
		this.#clearConfirmDecayTimer();
		if (this.#questions.length === 1) {
			const question = this.#questions[0];
			if (!question) return;
			const draft = this.#buildDraftItem(0);
			this.#finishNavigate({
				kind: "defer",
				questionId: question.id,
				draft,
				operatorElapsedMs: this.#dialogElapsedMs(),
				results: [],
			});
			return;
		}
		if (this.#isSubmitTab()) {
			if (this.#deferredTabs.size > 0) {
				const firstDeferred = Math.min(...this.#deferredTabs);
				this.#recordTabVisit(this.#activeTabIndex);
				this.#activeTabIndex = firstDeferred;
				this.#submitScrollOffset = 0;
				this.#requestRender();
			}
			return;
		}
		const current = this.#currentQuestionIndex();
		this.#deferredTabs.add(current);
		const count = this.#questions.length;
		let nextTab: number | undefined;
		for (let offset = 1; offset < count; offset++) {
			const idx = (current + offset) % count;
			const state = this.#states[idx];
			if (state && !this.#deferredTabs.has(idx) && !isAnswered(state)) {
				nextTab = idx;
				break;
			}
		}
		if (nextTab === undefined) {
			for (let offset = 1; offset < count; offset++) {
				const idx = (current + offset) % count;
				if (this.#deferredTabs.has(idx)) {
					nextTab = idx;
					break;
				}
			}
		}
		if (nextTab !== undefined && nextTab !== this.#activeTabIndex) {
			this.#recordTabVisit(this.#activeTabIndex);
			this.#activeTabIndex = nextTab;
			this.#submitScrollOffset = 0;
		}
		this.#requestRender();
	}

	#switchTab(direction: 1 | -1): void {
		const prev = this.#activeTabIndex;
		const tabCount = this.#questions.length + 1;
		const next = (this.#activeTabIndex + direction + tabCount) % tabCount;
		if (next !== prev) this.#recordTabVisit(prev);
		this.#activeTabIndex = next;
		this.#submitScrollOffset = 0;
	}

	/** Move past the current question (submits a single-question dialog). */
	#advanceAfterQuestion(): void {
		const current = this.#currentQuestionIndex();
		const wasDeferred = this.#deferredTabs.delete(current);
		if (this.#questions.length === 1) {
			this.#finishSubmit();
			return;
		}
		let nextTab: number;
		if (wasDeferred || this.#deferredTabs.size > 0) {
			const count = this.#questions.length;
			let nextNonDeferredUnanswered: number | undefined;
			for (let offset = 1; offset < count; offset++) {
				const idx = (current + offset) % count;
				const state = this.#states[idx];
				if (state && !this.#deferredTabs.has(idx) && !isAnswered(state)) {
					nextNonDeferredUnanswered = idx;
					break;
				}
			}
			if (nextNonDeferredUnanswered !== undefined) {
				nextTab = nextNonDeferredUnanswered;
			} else if (this.#deferredTabs.size > 0) {
				nextTab = Math.min(...this.#deferredTabs);
			} else {
				nextTab = this.#submitTabIndex();
			}
		} else {
			nextTab = current + 1 < this.#questions.length ? current + 1 : this.#submitTabIndex();
		}
		if (nextTab !== this.#activeTabIndex) this.#recordTabVisit(this.#activeTabIndex);
		this.#activeTabIndex = nextTab;
		this.#submitScrollOffset = 0;
		this.#requestRender();
	}

	/**
	 * Open the host prompt, image-capable when available. Returns the callback's promise so each
	 * caller keeps one `await` before clearing `#promptActive`, which the host's restore relies on.
	 */
	#openPrompt(
		prompt: AskDialogPrompt,
		prefill: AskDialogPromptValue | undefined,
	): Promise<string | AskDialogPromptValue | AskDialogPromptDraft | undefined> {
		return this.callbacks.onImagePrompt
			? this.callbacks.onImagePrompt(prompt, prefill)
			: this.callbacks.onPrompt(prompt, prefill?.text);
	}

	async #promptForCustomInput(
		question: ExtensionAskDialogQuestion,
		state: QuestionState,
		rowItem: QuestionRow,
	): Promise<void> {
		this.#promptActive = true;
		try {
			// A cancelled edit's draft wins over the submitted answer it was revising.
			const prefill =
				state.customDraft ??
				(state.customInput === undefined
					? undefined
					: { text: state.customInput, images: state.customInputImages });
			const result = await this.#openPrompt({ title: "Custom answer", question: question.question }, prefill);
			if (this.#closed) return;
			const input = promptOutcome(result);
			if (!input.submitted) {
				const draft = input.draft;
				state.customDraft = draft && (draft.text.trim() !== "" || draft.images?.length) ? draft : undefined;
				return;
			}
			state.customDraft = undefined;
			if (input.text.trim() === "") {
				// Submitting an empty value unselects the custom answer.
				state.customInput = undefined;
				state.customInputImages = undefined;
				state.rawImages = [];
				state.inlineCustomDirty = false;
				this.#setInlineEditorText(state, "");
				clearNoteIfRow(state, rowItem.key);
				return;
			}
			state.customInput = input.text;
			state.customInputImages = input.images;
			state.rawImages = input.images ? [...input.images] : [];
			state.inlineCustomDirty = false;
			this.#setInlineEditorText(state, input.text);
			if (!question.multi) {
				state.selectedOptions.clear();
				clearNoteUnlessRow(state, rowItem.key);
			}
			if (question.multi && this.#questions.length === 1) {
				this.#deferredTabs.delete(this.#currentQuestionIndex());
				if (this.#activeTabIndex !== this.#submitTabIndex()) this.#recordTabVisit(this.#activeTabIndex);
				this.#activeTabIndex = this.#submitTabIndex();
				this.#submitScrollOffset = 0;
			} else {
				this.#advanceAfterQuestion();
			}
		} finally {
			this.#promptActive = false;
			this.#runDeferredTimeout();
			this.#requestRender();
		}
	}

	async #promptForNote(
		question: ExtensionAskDialogQuestion,
		state: QuestionState,
		rowItem: QuestionRow,
	): Promise<void> {
		this.#promptActive = true;
		try {
			const isReedit = state.noteRowKey === rowItem.key;
			const prefill =
				isReedit && state.note !== undefined ? { text: state.note, images: state.noteImages } : undefined;
			const result = await this.#openPrompt(
				{ title: `Note for ${rowItem.label}`, question: question.question },
				prefill,
			);
			if (this.#closed) return;
			const note = promptOutcome(result);
			if (!note.submitted) return;
			state.note = note.text;
			state.noteImages = note.images;
			state.noteRowKey = rowItem.key;
		} finally {
			this.#promptActive = false;
			this.#runDeferredTimeout();
			this.#requestRender();
		}
	}

	#renderQuestionBody(width: number, maxRows: number): RenderedList {
		const active = this.#activeQuestionState();
		if (!active) return { lines: [], scrollOffset: 0, indicator: "" };
		const { question, state } = active;
		const rowItems = this.#questionRows(question);
		state.cursorIndex = clamp(state.cursorIndex, 0, Math.max(0, rowItems.length - 1));
		return this.#renderQuestionList(question, state, rowItems, width, maxRows);
	}

	#renderQuestionList(
		question: ExtensionAskDialogQuestion,
		state: QuestionState,
		rowItems: QuestionRow[],
		width: number,
		rows: number,
	): RenderedList {
		const mdTheme = getMarkdownTheme();
		const renderRows = (contentWidth: number): { allLines: string[]; lineStartByRow: number[] } => {
			const allLines: string[] = [];
			const lineStartByRow: number[] = [];
			for (let index = 0; index < rowItems.length; index++) {
				lineStartByRow.push(allLines.length);
				const rowItem = rowItems[index];
				if (!rowItem) continue;
				allLines.push(
					...renderRowLabel(
						rowItem,
						question,
						state,
						index === state.cursorIndex,
						mdTheme,
						this.#previewCache,
						contentWidth,
						this.#expanded,
						this.options.tripleEnterConfirm && !question.multi ? this.#formatConfirmDots() : "",
						{
							inlineOtherEnabled: this.options.autoInlineOther !== false,
							inlineEditorFocused: !this.#guardBlocks() && !this.#promptActive && !this.#hidden,
						},
					),
				);
			}
			return { allLines, lineStartByRow };
		};
		const layoutKey = `${width}:${rows}:${state.inlineEditor.getLines().length}:${state.inlineEditor.isShowingAutocomplete() ? 1 : 0}:${state.customInput?.length ?? 0}:${state.customInputImages?.length ?? 0}`;
		let overflowLayouts = this.#overflowLayouts.get(question);
		const knownOverflow = overflowLayouts?.has(layoutKey) ?? false;
		let renderedRows = renderRows(knownOverflow && width > 1 ? width - 1 : width);
		if (!knownOverflow && width > 1 && renderedRows.allLines.length > rows) {
			if (!overflowLayouts) {
				overflowLayouts = new Set();
				this.#overflowLayouts.set(question, overflowLayouts);
			}
			overflowLayouts.add(layoutKey);
			renderedRows = renderRows(width - 1);
		}
		const { allLines, lineStartByRow } = renderedRows;
		this.#lastLineStartByRow = lineStartByRow;
		const cursorStart = lineStartByRow[state.cursorIndex] ?? 0;
		const cursorEnd = lineStartByRow[state.cursorIndex + 1] ?? allLines.length;
		this.#questionCanPage = cursorEnd - cursorStart > rows;
		state.scrollOffset = this.#scrollOffsetForCursor(
			state.scrollOffset,
			cursorStart,
			cursorEnd,
			rows,
			allLines.length,
			state.manualScroll,
		);
		const scrollView = new ScrollView(allLines, {
			height: rows,
			scrollbar: "auto",
			theme: { track: t => theme.fg("muted", t), thumb: t => theme.fg("accent", t) },
		});
		scrollView.setScrollOffset(state.scrollOffset);
		const lines = [...scrollView.render(width)];
		while (lines.length < rows) lines.push("");
		return {
			lines: lines.slice(0, rows),
			scrollOffset: state.scrollOffset,
			indicator: this.#clipIndicator(state.scrollOffset, rows, allLines.length),
		};
	}

	#renderSubmitBody(width: number, rows: number): RenderedList {
		const allLines: string[] = [];
		const unanswered = this.#unansweredCount();
		if (unanswered > 0) {
			allLines.push(
				theme.fg(
					"warning",
					`${unanswered} unanswered question${unanswered === 1 ? "" : "s"}; ${formatKeyHint("enter")} still submits.`,
				),
			);
			allLines.push("");
		}
		for (let index = 0; index < this.#questions.length; index++) {
			const question = this.#questions[index];
			const state = this.#states[index];
			if (!question || !state) continue;
			const label = questionTabLabel(question, index);
			const answer = renderAnswerSummary(question, state);
			allLines.push(`${theme.fg("dim", `${index + 1}. ${label}:`)} ${answer}`);
			const submittedNote = noteForSubmittedAnswer(question, state)?.text;
			if (submittedNote?.trim()) {
				const note = normalizedInlineInput(submittedNote);
				allLines.push(
					theme.fg("muted", `   Note: ${truncateToWidth(note, Math.max(1, width - 9), Ellipsis.Unicode)}`),
				);
			}
		}
		allLines.push("");
		allLines.push(theme.fg("accent", `${theme.nav.cursor} ${SUBMIT_OPTION}`));
		this.#submitScrollOffset = clamp(this.#submitScrollOffset, 0, Math.max(0, allLines.length - rows));
		const scrollView = new ScrollView(allLines, {
			height: rows,
			scrollbar: "auto",
			theme: { track: t => theme.fg("muted", t), thumb: t => theme.fg("accent", t) },
		});
		scrollView.setScrollOffset(this.#submitScrollOffset);
		const rendered = scrollView.render(width);
		const lines = [...rendered];
		while (lines.length < rows) lines.push("");
		return {
			lines: lines.slice(0, rows),
			scrollOffset: this.#submitScrollOffset,
			indicator: this.#clipIndicator(this.#submitScrollOffset, rows, allLines.length),
		};
	}

	#scrollOffsetForCursor(
		currentOffset: number,
		cursorStart: number,
		cursorEnd: number,
		rows: number,
		totalRows: number,
		manualScroll: boolean,
	): number {
		const maxOffset = Math.max(0, totalRows - rows);
		if (maxOffset === 0) return 0;
		let nextOffset = clamp(currentOffset, 0, maxOffset);
		const cursorRows = cursorEnd - cursorStart;
		if (manualScroll && cursorRows > rows) {
			// A page must not expose another option while Enter still targets this one.
			nextOffset = clamp(nextOffset, cursorStart, cursorEnd - rows);
		} else if (cursorStart < nextOffset || cursorEnd > nextOffset + rows) {
			nextOffset = cursorRows <= rows ? cursorEnd - rows : cursorStart;
		}
		return clamp(nextOffset, 0, maxOffset);
	}

	#clipIndicator(offset: number, rows: number, totalRows: number): string {
		const above = offset > 0;
		const below = offset + rows < totalRows;
		if (above && below) return "↕";
		if (above) return "↑";
		if (below) return "↓";
		return "";
	}

	#unansweredCount(): number {
		let count = 0;
		for (let index = 0; index < this.#questions.length; index++) {
			const question = this.#questions[index];
			const state = this.#states[index];
			if (!question || !state) continue;
			if (state.selectedOptions.size === 0 && state.customInput === undefined) count += 1;
		}
		return count;
	}

	#handleTimeout(): void {
		if (this.#closed) return;
		if (this.#promptActive) {
			this.#timeoutExpired = true;
			return;
		}
		this.options.onTimeout?.();
		for (let index = 0; index < this.#questions.length; index++) {
			const question = this.#questions[index];
			const state = this.#states[index];
			if (!question || !state) continue;
			if (state.selectedOptions.size === 0 && state.customInput === undefined) {
				const noteMatch = /^option:(\d+)$/.exec(state.noteRowKey ?? "");
				const notedIndex = noteMatch ? Number.parseInt(noteMatch[1], 10) : Number.NaN;
				const fallbackIndex =
					Number.isInteger(notedIndex) && question.options[notedIndex]
						? notedIndex
						: clamp(question.recommended ?? 0, 0, Math.max(0, question.options.length - 1));
				const fallback = question.options[fallbackIndex];
				if (fallback) state.selectedOptions.add(fallback.label);
				state.timedOut = true;
			}
		}
		this.#finishSubmit();
	}

	#runDeferredTimeout(): void {
		if (!this.#timeoutExpired) return;
		this.#timeoutExpired = false;
		this.#handleTimeout();
	}

	#finishSubmit(): void {
		if (this.#closed) return;
		if (
			this.options.undoCountdownMs &&
			this.options.undoCountdownMs > 0 &&
			!this.#undoActive &&
			!this.#timeoutExpired
		) {
			this.#savedUndoTabIndex = this.#activeTabIndex;
			const active = this.#activeQuestionState();
			if (active) this.#savedUndoCursorIndex = active.state.cursorIndex;
			this.#undoActive = true;
			this.#undoRemainingMs = this.options.undoCountdownMs;
			this.#clearUndoTimer();
			this.#undoTimer = setInterval(() => {
				if (this.#closed) {
					this.#clearUndoTimer();
					return;
				}
				this.#undoRemainingMs = Math.max(0, this.#undoRemainingMs - 1000);
				if (this.#undoRemainingMs <= 0) {
					this.#clearUndoTimer();
					this.#undoActive = false;
					this.#commitFinalSubmit();
					return;
				}
				this.#requestRender();
			}, 1000);
			this.#undoTimer.unref?.();
			this.#requestRender();
			return;
		}
		this.#commitFinalSubmit();
	}

	#commitFinalSubmit(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#countdown?.dispose();
		this.#stopElapsedTick();
		this.#stopRingTick();
		this.#clearConfirmDecayTimer();
		this.#clearUndoTimer();
		this.callbacks.onSubmit({
			kind: "submit",
			results: this.#buildResults(),
			...(this.#tracksOperatorElapsed ? { operatorElapsedMs: this.#dialogElapsedMs() } : {}),
		});
	}

	#finishNavigate(result: ExtensionAskDialogBackResult | ExtensionAskDialogDeferResult): void {
		if (this.#closed || !this.callbacks.onNavigate) return;
		this.#closed = true;
		this.#countdown?.dispose();
		this.#stopElapsedTick();
		this.#stopRingTick();
		this.#clearConfirmDecayTimer();
		this.#clearUndoTimer();
		this.callbacks.onNavigate(result);
	}

	#finishCancel(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#countdown?.dispose();
		this.#stopElapsedTick();
		this.#stopRingTick();
		this.#clearConfirmDecayTimer();
		this.#clearUndoTimer();
		this.callbacks.onCancel();
	}

	#buildDraftItem(questionIndex: number): ExtensionAskDialogResultItem | undefined {
		const question = this.#questions[questionIndex];
		const state = this.#states[questionIndex];
		if (!question || !state) return undefined;
		if (
			state.selectedOptions.size === 0 &&
			state.customInput === undefined &&
			(state.customInputImages?.length ?? 0) === 0 &&
			state.note === undefined
		) {
			return undefined;
		}
		const selectedOptions = question.options
			.map(option => option.label)
			.filter(label => state.selectedOptions.has(label));
		const note = noteForDraftAnswer(question, state);
		const resolvedCustom = this.#resolveSubmittedCustomAnswer(state);
		return {
			id: question.id,
			question: question.question,
			options: question.options.map(option => option.label),
			multi: question.multi ?? false,
			selectedOptions,
			customInput: resolvedCustom.customInput,
			customInputImages: resolvedCustom.customInputImages,
			note: note?.text,
			noteImages: note === undefined ? undefined : state.noteImages,
			noteOption: note?.option,
		};
	}

	#resolveSubmittedCustomAnswer(state: QuestionState): {
		customInput: string | undefined;
		customInputImages: ImageContent[] | undefined;
	} {
		let customText = state.customInput;
		let customImages = state.customInputImages;
		if (customText !== undefined && state.rawImages.length > 0) {
			const compacted = compactImageMarkers(customText, state.rawImages.length, { byAppearance: true });
			if (compacted === null) {
				customImages = [...state.rawImages];
			} else if (compacted.keep.length > 0) {
				customText = compacted.text;
				customImages = compacted.keep
					.map(i => state.rawImages[i])
					.filter((img): img is ImageContent => img !== undefined);
			} else {
				customImages = undefined;
			}
		}
		return {
			customInput: resolveAskInlineTranslate(customText)?.formattedCustomInput ?? customText,
			customInputImages: customImages && customImages.length > 0 ? customImages : undefined,
		};
	}

	#buildResults(): ExtensionAskDialogResultItem[] {
		const results: ExtensionAskDialogResultItem[] = [];
		for (let index = 0; index < this.#questions.length; index++) {
			const question = this.#questions[index];
			const state = this.#states[index];
			if (!question || !state) continue;
			const selectedOptions = question.options
				.map(option => option.label)
				.filter(label => state.selectedOptions.has(label));
			const note = noteForSubmittedAnswer(question, state);
			const resolvedCustom = this.#resolveSubmittedCustomAnswer(state);
			results.push({
				id: question.id,
				question: question.question,
				options: question.options.map(option => option.label),
				multi: question.multi ?? false,
				selectedOptions,
				customInput: resolvedCustom.customInput,
				customInputImages: resolvedCustom.customInputImages,
				note: note?.text,
				noteImages: note === undefined ? undefined : state.noteImages,
				noteOption: note?.option,
				timedOut: state.timedOut || undefined,
			});
		}
		return results;
	}
}
