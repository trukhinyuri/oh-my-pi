// Modular Universal Translate Sub-Package (`packages/coding-agent/src/coordinator-mode/translate.ts`)

export type TranslateTargetLang =
	| "auto"
	| "en"
	| "ru"
	| "nl"
	| "de"
	| "es"
	| "fr"
	| "it"
	| "pt"
	| "zh"
	| "ja"
	| "uk"
	| "hy";

export interface TranslateLanguageOption {
	code: TranslateTargetLang | "off";
	aliases: string[];
	label: string;
	description: string;
}

export const SUPPORTED_TRANSLATE_LANGUAGES: readonly TranslateLanguageOption[] = [
	{
		code: "auto",
		aliases: ["on", "ru-en", "en-ru", "авто"],
		label: "🌐 Auto (RU ↔ EN)",
		description: "Auto RU ↔ EN (Russian → English, English → Russian)",
	},
	{
		code: "en",
		aliases: ["english", "eng", "английский", "на английский", "в английский", "to english"],
		label: "🇬🇧 English",
		description: "🇬🇧 Translate to English",
	},
	{
		code: "ru",
		aliases: ["russian", "rus", "русский", "на русский", "в русский", "to russian"],
		label: "🇷🇺 Russian (Русский)",
		description: "🇷🇺 Translate to Russian",
	},
	{
		code: "nl",
		aliases: [
			"dutch",
			"nederlands",
			"нидерландский",
			"голландский",
			"на нидерландский",
			"на голландский",
			"to dutch",
			"to nederlands",
		],
		label: "🇳🇱 Dutch (Nederlands)",
		description: "🇳🇱 Translate to Dutch (Nederlands)",
	},
	{
		code: "de",
		aliases: ["german", "deutsch", "немецкий", "на немецкий", "to german", "to deutsch"],
		label: "🇩🇪 German (Deutsch)",
		description: "🇩🇪 Translate to German (Deutsch)",
	},
	{
		code: "es",
		aliases: ["spanish", "español", "espanol", "испанский", "на испанский", "to spanish"],
		label: "🇪🇸 Spanish (Español)",
		description: "🇪🇸 Translate to Spanish (Español)",
	},
	{
		code: "fr",
		aliases: ["french", "français", "francais", "французский", "на французский", "to french"],
		label: "🇫🇷 French (Français)",
		description: "🇫🇷 Translate to French (Français)",
	},
	{
		code: "it",
		aliases: ["italian", "italiano", "итальянский", "на итальянский", "to italian"],
		label: "🇮🇹 Italian (Italiano)",
		description: "🇮🇹 Translate to Italian (Italiano)",
	},
	{
		code: "pt",
		aliases: ["portuguese", "português", "portugues", "португальский", "на португальский", "to portuguese"],
		label: "🇵🇹 Portuguese (Português)",
		description: "🇵🇹 Translate to Portuguese (Português)",
	},
	{
		code: "zh",
		aliases: ["chinese", "中文", "китайский", "на китайский", "to chinese"],
		label: "🇨🇳 Chinese (中文)",
		description: "🇨🇳 Translate to Chinese (中文)",
	},
	{
		code: "ja",
		aliases: ["japanese", "日本語", "японский", "на японский", "to japanese"],
		label: "🇯🇵 Japanese (日本語)",
		description: "🇯🇵 Translate to Japanese (日本語)",
	},
	{
		code: "uk",
		aliases: ["ukrainian", "українська", "украинский", "на украинский", "to ukrainian"],
		label: "🇺🇦 Ukrainian (Українська)",
		description: "🇺🇦 Translate to Ukrainian (Українська)",
	},
	{
		code: "hy",
		aliases: ["armenian", "հայերեն", "армянский", "на армянский", "to armenian"],
		label: "🇦🇲 Armenian (Հայերեն)",
		description: "🇦🇲 Translate to Armenian (Հայերեն)",
	},
	{
		code: "off",
		aliases: ["disable", "stop", "выкл", "выключить", "отключить"],
		label: "⏹ Off",
		description: "Disable sticky /translate mode",
	},
];

const TARGET_LANG_NAMES: Readonly<Record<Exclude<TranslateTargetLang, "auto">, string>> = {
	en: "English",
	ru: "Russian",
	nl: "Dutch (Nederlands)",
	de: "German (Deutsch)",
	es: "Spanish (Español)",
	fr: "French (Français)",
	it: "Italian (Italiano)",
	pt: "Portuguese (Português)",
	zh: "Chinese (中文)",
	ja: "Japanese (日本語)",
	uk: "Ukrainian (Українська)",
	hy: "Armenian (Հայերեն)",
};

export interface TranslateModeState {
	enabled: boolean;
	targetLang: TranslateTargetLang;
	updatedAtIso: string;
}

export interface ParsedTranslateCommand {
	mode: "toggle_on" | "toggle_off" | "translate_text";
	targetLang: TranslateTargetLang;
	detectedSourceLang: "ru" | "en" | "other";
	resolvedTargetLang: Exclude<TranslateTargetLang, "auto">;
	sourceText: string;
	translatedText: string;
	llmPrompt: string;
	requiresHumanApproval: true;
	sendAuthorized: false;
}

let currentTranslateModeState: TranslateModeState = {
	enabled: false,
	targetLang: "auto",
	updatedAtIso: new Date(0).toISOString(),
};

let pendingTranslateGhostSuggestion: string | undefined;

export function setPendingTranslateGhostSuggestion(text: string | undefined): void {
	const cleaned = text?.trim();
	pendingTranslateGhostSuggestion = cleaned && cleaned.length > 0 ? cleaned : undefined;
}

export function getPendingTranslateGhostSuggestion(): string | undefined {
	return pendingTranslateGhostSuggestion;
}

export function consumePendingTranslateGhostSuggestion(): string | undefined {
	const val = pendingTranslateGhostSuggestion;
	pendingTranslateGhostSuggestion = undefined;
	return val;
}

export function setTranslateModeState(params: {
	enabled: boolean;
	targetLang?: TranslateTargetLang;
}): TranslateModeState {
	currentTranslateModeState = {
		enabled: Boolean(params.enabled),
		targetLang: params.targetLang ?? (params.enabled ? currentTranslateModeState.targetLang || "auto" : "auto"),
		updatedAtIso: new Date().toISOString(),
	};
	return { ...currentTranslateModeState };
}

export function getTranslateModeState(): TranslateModeState {
	return { ...currentTranslateModeState };
}

const CYRILLIC_RE = /[а-яёіїєґ]/i;

export function detectLanguageDirection(
	text: string,
	explicitTarget: TranslateTargetLang = "auto",
): {
	detectedSourceLang: "ru" | "en" | "other";
	resolvedTargetLang: Exclude<TranslateTargetLang, "auto">;
} {
	const isCyrillic = CYRILLIC_RE.test(text);
	const detectedSourceLang: "ru" | "en" | "other" = isCyrillic ? "ru" : "en";
	if (explicitTarget !== "auto") {
		return {
			detectedSourceLang,
			resolvedTargetLang: explicitTarget,
		};
	}
	return {
		detectedSourceLang,
		resolvedTargetLang: isCyrillic ? "en" : "ru",
	};
}

function matchLanguageOptionExact(rawToken: string): TranslateLanguageOption | undefined {
	const norm = rawToken
		.trim()
		.toLowerCase()
		.replace(/[:—-]+$/, "")
		.trim();
	if (!norm) return undefined;
	for (const opt of SUPPORTED_TRANSLATE_LANGUAGES) {
		if (opt.code === norm || opt.aliases.some(a => a.toLowerCase() === norm)) {
			return opt;
		}
	}
	return undefined;
}

const MULTI_WORD_LANG_PREFIXES: ReadonlyArray<{ pattern: RegExp; lang: TranslateTargetLang }> = [
	{
		pattern: /^(?:на\s+английский|в\s+английский|to\s+english|into\s+english)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i,
		lang: "en",
	},
	{ pattern: /^(?:на\s+русский|в\s+русский|to\s+russian|into\s+russian)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i, lang: "ru" },
	{
		pattern:
			/^(?:на\s+(?:нидерландский|голландский)|в\s+(?:нидерландский|голландский)|to\s+(?:dutch|nederlands)|into\s+(?:dutch|nederlands))(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i,
		lang: "nl",
	},
	{
		pattern:
			/^(?:на\s+немецкий|в\s+немецкий|to\s+(?:german|deutsch)|into\s+(?:german|deutsch))(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i,
		lang: "de",
	},
	{
		pattern:
			/^(?:на\s+испанский|в\s+испанский|to\s+(?:spanish|español|espanol)|into\s+spanish)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i,
		lang: "es",
	},
	{
		pattern:
			/^(?:на\s+французский|в\s+французский|to\s+(?:french|français|francais)|into\s+french)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i,
		lang: "fr",
	},
	{ pattern: /^(?:на\s+итальянский|to\s+italian|into\s+italian)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i, lang: "it" },
	{ pattern: /^(?:на\s+португальский|to\s+portuguese|into\s+portuguese)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i, lang: "pt" },
	{ pattern: /^(?:на\s+китайский|to\s+chinese|into\s+chinese)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i, lang: "zh" },
	{ pattern: /^(?:на\s+японский|to\s+japanese|into\s+japanese)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i, lang: "ja" },
	{ pattern: /^(?:на\s+украинский|to\s+ukrainian|into\s+ukrainian)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i, lang: "uk" },
	{ pattern: /^(?:на\s+армянский|to\s+armenian|into\s+armenian)(?:\s*[:—-]\s*|\s+)([\s\S]+)$/i, lang: "hy" },
];

const FAST_PHRASE_TRANSLATIONS: Readonly<
	Record<string, Readonly<Partial<Record<Exclude<TranslateTargetLang, "auto">, string>>>>
> = {
	привет: {
		en: "Hello",
		nl: "Hallo",
		de: "Hallo",
		es: "Hola",
		fr: "Bonjour",
		it: "Ciao",
		pt: "Olá",
		zh: "你好",
		ja: "こんにちは",
		uk: "Привіт",
		hy: "Բարև",
	},
	"привет, как дела?": {
		en: "Hello, how are you?",
		nl: "Hallo, hoe gaat het?",
		de: "Hallo, wie geht es dir?",
		es: "Hola, ¿cómo estás?",
		fr: "Bonjour, comment ça va ?",
	},
	"привет, проверь статус кластера": {
		en: "Hello, check the cluster status",
		nl: "Hallo, controleer de clusterstatus",
		de: "Hallo, überprüfe den Cluster-Status",
	},
	hello: {
		ru: "Привет",
		nl: "Hallo",
		de: "Hallo",
		es: "Hola",
		fr: "Bonjour",
		it: "Ciao",
		pt: "Olá",
		zh: "你好",
		ja: "こんにちは",
		uk: "Привіт",
		hy: "Բարև",
	},
	"hello, check the cluster status": {
		ru: "Привет, проверь статус кластера",
		nl: "Hallo, controleer de clusterstatus",
		de: "Hallo, überprüfe den Cluster-Status",
	},
};

function synthesizeDeterministicPreviewTranslation(
	sourceText: string,
	detectedSourceLang: "ru" | "en" | "other",
	resolvedTargetLang: Exclude<TranslateTargetLang, "auto">,
): string {
	const key = sourceText
		.trim()
		.toLowerCase()
		.replace(/[.!]+$/, "");
	const exact =
		FAST_PHRASE_TRANSLATIONS[key]?.[resolvedTargetLang] ??
		FAST_PHRASE_TRANSLATIONS[sourceText.trim().toLowerCase()]?.[resolvedTargetLang];
	if (exact) return exact;
	return `[${detectedSourceLang.toUpperCase()} → ${resolvedTargetLang.toUpperCase()}] ${sourceText.trim()}`;
}

function buildFaithfulTranslateLlmPrompt(
	sourceText: string,
	detectedSourceLang: "ru" | "en" | "other",
	resolvedTargetLang: Exclude<TranslateTargetLang, "auto">,
): string {
	const targetName = TARGET_LANG_NAMES[resolvedTargetLang] ?? resolvedTargetLang.toUpperCase();
	return [
		`[TRANSLATE · ${detectedSourceLang.toUpperCase()} → ${resolvedTargetLang.toUpperCase()} (${targetName})]`,
		`Translate the following text into ${targetName} (${resolvedTargetLang}) faithfully and completely.`,
		`Rules: Do NOT summarize, do NOT omit details, preserve tone and formatting, and output ONLY the translated text without introductory commentary:`,
		"",
		sourceText.trim(),
	].join("\n");
}

export function parseAndExecuteTranslateCommand(
	rawArgs: string,
	defaultTargetLang: TranslateTargetLang = "auto",
): ParsedTranslateCommand {
	const stripped = (rawArgs ?? "")
		.trim()
		.replace(/^\s*\/(?:coord(?:inator)?\s+)?(?:translate|transtate|traslate|tr|перевод)\b\s*/i, "")
		.trim();

	if (!stripped) {
		setTranslateModeState({ enabled: true, targetLang: "auto" });
		return {
			mode: "toggle_on",
			targetLang: "auto",
			detectedSourceLang: "ru",
			resolvedTargetLang: "en",
			sourceText: "",
			translatedText: "",
			llmPrompt: "",
			requiresHumanApproval: true,
			sendAuthorized: false,
		};
	}

	const exactOpt = matchLanguageOptionExact(stripped);
	if (exactOpt) {
		if (exactOpt.code === "off") {
			setTranslateModeState({ enabled: false, targetLang: "auto" });
			return {
				mode: "toggle_off",
				targetLang: "auto",
				detectedSourceLang: "en",
				resolvedTargetLang: "ru",
				sourceText: "",
				translatedText: "",
				llmPrompt: "",
				requiresHumanApproval: true,
				sendAuthorized: false,
			};
		}
		const targetLang = exactOpt.code;
		setTranslateModeState({ enabled: true, targetLang });
		return {
			mode: "toggle_on",
			targetLang,
			detectedSourceLang: targetLang === "ru" ? "en" : "ru",
			resolvedTargetLang: targetLang === "auto" ? "en" : targetLang,
			sourceText: "",
			translatedText: "",
			llmPrompt: "",
			requiresHumanApproval: true,
			sendAuthorized: false,
		};
	}

	let targetLang: TranslateTargetLang = defaultTargetLang;
	let sourceText = stripped;
	let matchedExplicitPrefix = false;

	for (const entry of MULTI_WORD_LANG_PREFIXES) {
		const m = entry.pattern.exec(stripped);
		if (m?.[1]?.trim()) {
			targetLang = entry.lang;
			sourceText = m[1].trim();
			matchedExplicitPrefix = true;
			break;
		}
	}

	if (!matchedExplicitPrefix) {
		const firstSpaceIdx = stripped.search(/\s/);
		if (firstSpaceIdx > 0) {
			const firstTokenRaw = stripped.slice(0, firstSpaceIdx).trim();
			const restText = stripped.slice(firstSpaceIdx).trim();
			const tokenOpt = matchLanguageOptionExact(firstTokenRaw);
			if (tokenOpt && tokenOpt.code !== "off" && restText.length > 0) {
				targetLang = tokenOpt.code;
				sourceText = restText;
			}
		}
	}

	const { detectedSourceLang, resolvedTargetLang } = detectLanguageDirection(sourceText, targetLang);
	const translatedText = synthesizeDeterministicPreviewTranslation(sourceText, detectedSourceLang, resolvedTargetLang);
	const llmPrompt = buildFaithfulTranslateLlmPrompt(sourceText, detectedSourceLang, resolvedTargetLang);

	return {
		mode: "translate_text",
		targetLang,
		detectedSourceLang,
		resolvedTargetLang,
		sourceText,
		translatedText,
		llmPrompt,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

export async function fastTranslateInstant(
	rawArgs: string,
	defaultTargetLang: TranslateTargetLang = "auto",
): Promise<ParsedTranslateCommand> {
	const parsed = parseAndExecuteTranslateCommand(rawArgs, defaultTargetLang);
	if (parsed.mode !== "translate_text" || !parsed.sourceText.trim()) {
		return parsed;
	}
	const key = parsed.sourceText
		.trim()
		.toLowerCase()
		.replace(/[.!]+$/, "");
	const hasExactOfflineMatch = Boolean(
		FAST_PHRASE_TRANSLATIONS[key]?.[parsed.resolvedTargetLang] ??
		FAST_PHRASE_TRANSLATIONS[parsed.sourceText.trim().toLowerCase()]?.[parsed.resolvedTargetLang],
	);
	if (hasExactOfflineMatch) {
		setPendingTranslateGhostSuggestion(parsed.translatedText);
		return parsed;
	}
	try {
		const localUrl = process.env.OMP_LOCAL_MT_URL || "http://127.0.0.1:18421/translate";
		const resp = await fetch(localUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: parsed.sourceText,
				targetLang: parsed.resolvedTargetLang,
			}),
			signal: AbortSignal.timeout(800),
		});
		if (resp.ok) {
			const data = (await resp.json()) as { ok?: boolean; translatedText?: string };
			const localTranslated = typeof data?.translatedText === "string" ? data.translatedText.trim() : "";
			if (localTranslated.length > 0) {
				const updated: ParsedTranslateCommand = {
					...parsed,
					translatedText: localTranslated,
				};
				setPendingTranslateGhostSuggestion(localTranslated);
				return updated;
			}
		}
	} catch {
		// Deterministic offline fallback when local CTranslate2 daemon is not running
	}
	setPendingTranslateGhostSuggestion(parsed.translatedText);
	return parsed;
}

export function transformInputIfTranslateModeActive(rawInput: string): {
	transformed: boolean;
	promptToSend: string;
	previewText: string;
	resolvedTargetLang?: string;
} {
	const trimmed = (rawInput ?? "").trim();
	if (!trimmed) {
		return {
			transformed: false,
			promptToSend: rawInput,
			previewText: rawInput,
		};
	}
	if (/^\/(?:translate|transtate|traslate|tr|перевод)\s+(?:off|выкл|disable|stop)\s*$/i.test(trimmed)) {
		setTranslateModeState({ enabled: false, targetLang: "auto" });
		return {
			transformed: false,
			promptToSend: rawInput,
			previewText: rawInput,
		};
	}
	if (trimmed.startsWith("/")) {
		return {
			transformed: false,
			promptToSend: rawInput,
			previewText: rawInput,
		};
	}
	const state = getTranslateModeState();
	if (!state.enabled) {
		return {
			transformed: false,
			promptToSend: rawInput,
			previewText: rawInput,
		};
	}
	const parsed = parseAndExecuteTranslateCommand(trimmed, state.targetLang);
	setPendingTranslateGhostSuggestion(parsed.translatedText);
	return {
		transformed: true,
		promptToSend: parsed.translatedText,
		previewText: `🌐 [${parsed.detectedSourceLang.toUpperCase()} → ${parsed.resolvedTargetLang.toUpperCase()}] ${parsed.translatedText}`,
		resolvedTargetLang: parsed.resolvedTargetLang,
	};
}

export interface TeleprompterUtteranceEntry {
	id: string;
	timestampIso: string;
	spokenLang: "ru" | "en" | "other";
	targetLang: Exclude<TranslateTargetLang, "auto">;
	originalText: string;
	translatedText: string;
}

export interface TeleprompterState {
	enabled: boolean;
	entries: TeleprompterUtteranceEntry[];
	updatedAtIso: string;
}

const MAX_TELEPROMPTER_UTTERANCES = 5;

let currentTeleprompterState: TeleprompterState = {
	enabled: false,
	entries: [],
	updatedAtIso: new Date(0).toISOString(),
};

export function getTeleprompterState(): TeleprompterState {
	return {
		enabled: currentTeleprompterState.enabled,
		entries: [...currentTeleprompterState.entries],
		updatedAtIso: currentTeleprompterState.updatedAtIso,
	};
}

export function setTeleprompterState(params: { enabled: boolean; clear?: boolean }): TeleprompterState {
	currentTeleprompterState = {
		enabled: Boolean(params.enabled),
		entries: params.clear ? [] : currentTeleprompterState.entries,
		updatedAtIso: new Date().toISOString(),
	};
	return getTeleprompterState();
}

export async function appendTeleprompterUtterance(
	rawSpeechText: string,
	explicitTarget: TranslateTargetLang = "auto",
): Promise<TeleprompterUtteranceEntry> {
	const parsed = await fastTranslateInstant(rawSpeechText, explicitTarget);
	const entry: TeleprompterUtteranceEntry = {
		id: `utt-${Date.now()}-${currentTeleprompterState.entries.length + 1}`,
		timestampIso: new Date().toISOString(),
		spokenLang: parsed.detectedSourceLang,
		targetLang: parsed.resolvedTargetLang,
		originalText: parsed.sourceText || rawSpeechText.trim(),
		translatedText: parsed.translatedText || rawSpeechText.trim(),
	};
	const nextEntries = [...currentTeleprompterState.entries, entry].slice(-MAX_TELEPROMPTER_UTTERANCES);
	currentTeleprompterState = {
		enabled: true,
		entries: nextEntries,
		updatedAtIso: entry.timestampIso,
	};
	return entry;
}

export function formatTeleprompterWidgetLines(
	entries: readonly TeleprompterUtteranceEntry[] = currentTeleprompterState.entries,
	width = 96,
): string[] {
	const visibleEntries = entries.slice(-MAX_TELEPROMPTER_UTTERANCES);
	const header = `\x1b[1;38;2;245;158;11m🎙️ СУФЛЁР / TELEPROMPTER (RU ↔ EN · буфер ${visibleEntries.length}/${MAX_TELEPROMPTER_UTTERANCES} реплик · /transcribe off выключить)\x1b[0m`;
	if (visibleEntries.length === 0) {
		return [
			header,
			`\x1b[48;2;245;158;11m\x1b[1;38;2;10;10;12m  Ожидание речи / Введите "/transcribe <текст реплики>" для перевода на лету  \x1b[0m`,
			`\x1b[38;2;142;150;164m  ↳ Waiting for live utterance (EN → RU bold black on orange-yellow, RU → EN)\x1b[0m`,
		];
	}
	const maxLineChars = Math.max(32, width - 6);
	const lines: string[] = [header];
	for (const item of visibleEntries) {
		const dirTag = `[${item.spokenLang.toUpperCase()}→${item.targetLang.toUpperCase()}]`;
		const primaryText = `${dirTag} ${item.translatedText}`.slice(0, maxLineChars);
		const secondaryText = `↳ ${item.originalText}`.slice(0, maxLineChars);
		lines.push(`\x1b[48;2;245;158;11m\x1b[1;38;2;10;10;12m  ${primaryText}  \x1b[0m`);
		lines.push(`\x1b[38;2;142;150;164m  ${secondaryText}\x1b[0m`);
	}
	return lines;
}
