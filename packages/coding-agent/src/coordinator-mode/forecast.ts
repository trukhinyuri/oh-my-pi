// Modular Forecast, Concern & Outcome Probabilities Sub-Package (`packages/coding-agent/src/coordinator-mode/forecast.ts`)

import {
	type AntiSlopGateId,
	normalizeRecipientKey,
	type OmpAntiSlopVerification,
	repairOutwardDraft,
	type VerifyOutwardTextInput,
	verifyOutwardText6Gate,
} from "./coordinator-engine";
import { computeCoordinatorCalibration, MIN_CALIBRATION_OUTCOMES } from "./outcome-calibration";
import { loadCoordinatorProfile } from "./profile";
import { getTelemetryDb, resolveTelemetryDbPath } from "./telemetry";

export interface DraftOutcomeProbabilities {
	pAccept: number;
	pFollowup: number;
	pPushback: number;
	pIgnore: number;
	evScore: number;
	brierScore: number | null;
	/** In-sample Brier on the profile's labelled corpus; null without a corpus. */
	corpusBrierScore: number | null;
	predictionId: number | null;
	gatesPassedCount: number;
	gateRatio: number;
	loggedOutcomesCount: number;
	/** Recipient's observed acceptance frequency, not confidence in this draft's forecast. */
	confidenceInterval95: [number, number] | null;
	compactBadge: string;
	barChart: string;
	topRiskReason: string;
	bestSuggestedText: string;
	bestSuggestedPaccept: number;
	deltaPaccept: number;
	grayGhostLine: string;
}

export interface SimulatedVariantOutcome {
	optionId: string;
	label: string;
	draftText: string;
	pAccept: number;
	pFollowup: number;
	pPushback: number;
	pIgnore: number;
	evScore: number;
	visualBar: string;
	causalConsequence: string;
	isOptimal: boolean;
}

export interface ReplyVariantsForecastReport {
	recipient: string;
	/** Always 1: the score is a deterministic style heuristic; there is no sampling. */
	rolloutsPerVariant: number;
	executionTimeMs: number;
	brierScore: number | null;
	corpusBrierScore: number | null;
	/** Row id of the logged score (the optimal variant), linked to `itemId` when given; null when nothing was logged. */
	predictionId: number | null;
	/** Observed-outcome calibration state; numbers stay a heuristic until `calibrated`. */
	calibration: { outcomes: number; pending: number; calibrated: boolean; label: string };
	variants: SimulatedVariantOutcome[];
	/** The single variant with a strictly highest style score, or null when the top score is tied. */
	optimalVariant: SimulatedVariantOutcome | null;
	markdownTable: string;
}

export interface ConcernDimensionAnalysis {
	dimension: string;
	score: number;
	critique: string;
	fix: string;
}

export interface ConcernEvaluationReport {
	originalText: string;
	recipient: string;
	pAcceptBefore: number;
	pAcceptAfter: number;
	deltaPaccept: number;
	dimensions: ConcernDimensionAnalysis[];
	upgradedText: string;
	markdownSummary: string;
}

function roundProb4(val: number): number {
	return Math.round(Math.max(0, Math.min(1, val)) * 10000) / 10000;
}

export function computeWilsonScoreInterval95(successes: number, trials: number): [number, number] {
	const n = Math.max(1, Math.floor(trials));
	const k = Math.max(0, Math.min(n, successes));
	const pHat = k / n;
	const z = 1.959963984540054;
	const z2 = z * z;
	const denom = 1 + z2 / n;
	const center = (pHat + z2 / (2 * n)) / denom;
	const halfWidth = (z * Math.sqrt((pHat * (1 - pHat) + z2 / (4 * n)) / n)) / denom;
	return [roundProb4(Math.max(0, center - halfWidth)), roundProb4(Math.min(1, center + halfWidth))];
}

function normalizeFourProbabilities(
	rawAccept: number,
	rawFollowup: number,
	rawPushback: number,
	rawIgnore: number,
): { pAccept: number; pFollowup: number; pPushback: number; pIgnore: number } {
	const a = Math.max(0.005, rawAccept);
	const f = Math.max(0.005, rawFollowup);
	const p = Math.max(0.002, rawPushback);
	const i = Math.max(0.002, rawIgnore);
	const sum = a + f + p + i;
	const pFollowup = roundProb4(f / sum);
	const pPushback = roundProb4(p / sum);
	const pIgnore = roundProb4(i / sum);
	const pAccept = roundProb4(Math.max(0, 1 - pFollowup - pPushback - pIgnore));
	return { pAccept, pFollowup, pPushback, pIgnore };
}

function computeRawDistributionForText(
	text: string,
	recipientKey: string,
	channel: string,
	sourceAgeMinutes?: number,
): {
	pAccept: number;
	pFollowup: number;
	pPushback: number;
	pIgnore: number;
	evScore: number;
	gatesPassedCount: number;
	gateRatio: number;
	verification: OmpAntiSlopVerification;
} {
	const trimmed = text.trim();
	const verification = verifyOutwardText6Gate({
		text: trimmed,
		recipient: recipientKey,
		channel,
		sourceAgeMinutes,
	});
	const totalGates = verification.gateList.length || 6;
	const gatesPassedCount = Math.max(0, totalGates - verification.failedGates.length);
	const gateRatio = roundProb4(gatesPassedCount / totalGates);

	if (!trimmed) {
		const norm = normalizeFourProbabilities(0.18, 0.42, 0.12, 0.28);
		const evScore =
			Math.round(
				Math.max(
					0,
					Math.min(100, 100 * (norm.pAccept + 0.4 * norm.pFollowup - 0.5 * norm.pPushback - 0.3 * norm.pIgnore)),
				) * 10,
			) / 10;
		return { ...norm, evScore, gatesPassedCount, gateRatio, verification };
	}

	let wAccept = 0.24 + 0.48 * gateRatio;
	let wFollowup = 0.16;
	let wPushback = 0.06;
	let wIgnore = 0.06;

	// Gate impacts
	if (!verification.gates.G1_ANSWER_FIRST.passed) {
		wAccept -= 0.16;
		wFollowup += 0.14;
		wPushback += 0.1;
	}
	if (!verification.gates.G2_RECIPIENT_LENGTH_CEILING.passed) {
		wAccept -= 0.14;
		wIgnore += 0.16;
		wPushback += 0.08;
	}
	if (!verification.gates.G3_LIVE_PROVENANCE_60M.passed) {
		wAccept -= 0.18;
		wPushback += 0.18;
		wFollowup += 0.1;
	}
	if (!verification.gates.G4_ZERO_AI_OR_JARGON_LEAK.passed) {
		wAccept -= 0.28;
		wPushback += 0.34;
		wIgnore += 0.08;
	}
	if (!verification.gates.G5_ZERO_HEDGE_CONTRAST.passed) {
		wAccept -= 0.12;
		wPushback += 0.12;
		wIgnore += 0.06;
	}
	if (!verification.gates.G6_LEAD_HIERARCHY_INVARIANT.passed) {
		wAccept -= 0.2;
		wPushback += 0.24;
		wFollowup += 0.08;
	}

	// Positive pragmatic signals
	const hasConcreteEvidence =
		/\d+(?:\.\d+)?%|\$\d+|\b(?:IDO|GSR|INFRAIAAS)-\d+\b|\b\d+\/\d+\b|\b\d+(?:h|m|s|ms|gb|tb)\b/i.test(trimmed);
	const hasDirectActionHook =
		/\b(?:on it|checking|verified|recommend|confirm|deploy|yes|done|running|assigned|сверяю|принято|подтверждаю|проверяю|готово|в работе|на контроле)\b/i.test(
			trimmed,
		);
	const optimalLengthRatio =
		verification.charCount >= 12 && verification.charCount <= Math.floor(verification.ceilingChars * 0.9);

	if (verification.passed) {
		wAccept += 0.12;
		wFollowup -= 0.05;
		wPushback -= 0.035;
		wIgnore -= 0.035;
	}
	if (hasConcreteEvidence) {
		wAccept += 0.06;
		wFollowup -= 0.04;
		wPushback -= 0.01;
	}
	if (hasDirectActionHook) {
		wAccept += 0.05;
		wFollowup -= 0.03;
		wIgnore -= 0.015;
	}
	if (optimalLengthRatio) {
		wAccept += 0.03;
		wIgnore -= 0.015;
	}

	const norm = normalizeFourProbabilities(wAccept, wFollowup, wPushback, wIgnore);
	const rawEv = 100 * (1.0 * norm.pAccept + 0.45 * norm.pFollowup - 0.55 * norm.pPushback - 0.35 * norm.pIgnore);
	const evScore = Math.round(Math.max(0, Math.min(100, rawEv)) * 10) / 10;
	return { ...norm, evScore, gatesPassedCount, gateRatio, verification };
}

/**
 * In-sample Brier of the style score on the user's own labelled corpus (profile `slopCorpus` = 0,
 * `praisedCorpus` = 1). Null when the profile has no corpus: there is nothing to score against.
 */
function computeCorpusCalibratedBrierScore(agentDir?: string): number | null {
	const profile = loadCoordinatorProfile(agentDir);
	const labelled = [
		...profile.slopCorpus.map(entry => ({ entry, label: 0 })),
		...profile.praisedCorpus.map(entry => ({ entry, label: 1 })),
	];
	if (labelled.length === 0) return null;
	let lossSum = 0;
	for (const { entry, label } of labelled) {
		const dist = computeRawDistributionForText(
			entry.input.text,
			entry.input.recipient ? normalizeRecipientKey(entry.input.recipient) : "general",
			entry.input.channel ?? "slack",
			entry.input.sourceAgeMinutes,
		);
		lossSum += (dist.pAccept - label) ** 2;
	}
	return roundProb4(lossSum / labelled.length);
}

function queryLoggedDraftOutcomesSummary(
	recipient: string,
	agentDir?: string,
): {
	loggedOutcomesCount: number;
	observedSuccesses: number;
	brierScore: number | null;
} {
	const unknown = { loggedOutcomesCount: 0, observedSuccesses: 0, brierScore: null };
	// Writes default to the user's agent dir, so reads must too (an undefined dir used to read nothing).
	const db = getTelemetryDb(resolveTelemetryDbPath(agentDir));
	if (!db) return unknown;
	try {
		const row = db
			.query(`
			SELECT COUNT(*) AS cnt, SUM(o.outcome) AS succ,
				AVG((p.p_accept - o.outcome) * (p.p_accept - o.outcome)) AS brier
			FROM coordinator_observed_outcomes o
			JOIN coordinator_draft_outcomes p ON p.id = o.prediction_id
			WHERE p.recipient = ? AND length(trim(o.source_reference)) > 0
				AND o.observed_at_ms >= p.created_at_ms
		`)
			.get(recipient) as { cnt: number; succ: number | null; brier: number | null };
		return { loggedOutcomesCount: row.cnt, observedSuccesses: row.succ ?? 0, brierScore: row.brier };
	} catch {
		return unknown;
	}
}

/** Record an explicit observed human outcome with its source. Never called by lint or simulation. */
export function recordDraftOutcomeObservation(input: {
	predictionId: number;
	outcome: "accepted" | "not_accepted";
	sourceReference: string;
	observedAtMs: number;
	agentDir: string;
}): boolean {
	if (
		!Number.isSafeInteger(input.predictionId) ||
		input.predictionId <= 0 ||
		!input.sourceReference.trim() ||
		!Number.isFinite(input.observedAtMs) ||
		input.observedAtMs > Date.now() ||
		(input.outcome !== "accepted" && input.outcome !== "not_accepted")
	)
		return false;
	const db = getTelemetryDb(resolveTelemetryDbPath(input.agentDir));
	if (!db) return false;
	db.exec(`CREATE TABLE IF NOT EXISTS coordinator_observed_outcomes (
		prediction_id TEXT PRIMARY KEY, outcome INTEGER NOT NULL, source_reference TEXT NOT NULL, observed_at_ms INTEGER NOT NULL
	)`);
	const prediction = db
		.query("SELECT created_at_ms FROM coordinator_draft_outcomes WHERE id = ?")
		.get(input.predictionId) as { created_at_ms: number } | null;
	if (!prediction || input.observedAtMs < prediction.created_at_ms) return false;
	const result = db
		.query(`INSERT OR IGNORE INTO coordinator_observed_outcomes
		(prediction_id, outcome, source_reference, observed_at_ms) VALUES (?, ?, ?, ?)`)
		.run(input.predictionId, input.outcome === "accepted" ? 1 : 0, input.sourceReference, input.observedAtMs);
	return result.changes === 1;
}

function logDraftOutcomeToSqlite(params: {
	recipient: string;
	draftText: string;
	pAccept: number;
	pFollowup: number;
	pPushback: number;
	pIgnore: number;
	evScore: number;
	brierScore: number | null;
	itemId?: string;
	agentDir?: string;
}): number | null {
	const dbPath = resolveTelemetryDbPath(params.agentDir);
	const db = getTelemetryDb(dbPath);
	if (!db) return null;
	try {
		const result = db
			.query(
				`INSERT INTO coordinator_draft_outcomes (recipient, draft_text, p_accept, p_followup, p_pushback, p_ignore, ev_score, brier_score, observed_outcome, created_at_ms, item_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				params.recipient,
				params.draftText,
				params.pAccept,
				params.pFollowup,
				params.pPushback,
				params.pIgnore,
				params.evScore,
				// Legacy NOT NULL column: the corpus Brier when a corpus exists, else -1 (none).
				params.brierScore ?? -1,
				null,
				Date.now(),
				params.itemId?.trim() || null,
			);
		return Number(result.lastInsertRowid);
	} catch {
		return null;
	}
}

function resolveRecipientOrGeneral(rawRecipient?: string): string {
	const trimmed = rawRecipient?.trim();
	if (!trimmed || trimmed.toLowerCase() === "general" || trimmed.toLowerCase() === "default") {
		return "general";
	}
	return normalizeRecipientKey(trimmed);
}

function synthesizeOptimalStakeholderSuggestion(rawText: string, recipientKey: string, channel: string): string {
	return repairOutwardDraft({
		text: rawText,
		recipient: recipientKey === "general" ? undefined : recipientKey,
		channel,
	}).repairedText;
}

export function computeRealtimeDraftOutcomeProbabilities(input: {
	text: string;
	recipient?: string;
	channel?: string;
	sourceAgeMinutes?: number;
	logToSqlite?: boolean;
	agentDir?: string;
}): DraftOutcomeProbabilities {
	const recipient = resolveRecipientOrGeneral(input.recipient);
	const channel = input.channel ?? "slack";
	const current = computeRawDistributionForText(input.text ?? "", recipient, channel, input.sourceAgeMinutes);
	const corpusBrierScore = computeCorpusCalibratedBrierScore(input.agentDir);

	const bestSuggestedText = synthesizeOptimalStakeholderSuggestion(input.text ?? "", recipient, channel);
	const bestSuggestedPaccept = current.pAccept;
	const deltaPaccept = 0;

	const predictionId = input.logToSqlite
		? logDraftOutcomeToSqlite({
				recipient,
				draftText: input.text ?? "",
				pAccept: current.pAccept,
				pFollowup: current.pFollowup,
				pPushback: current.pPushback,
				pIgnore: current.pIgnore,
				evScore: current.evScore,
				brierScore: corpusBrierScore,
				agentDir: input.agentDir,
			})
		: null;

	const { loggedOutcomesCount, observedSuccesses, brierScore } = queryLoggedDraftOutcomesSummary(
		recipient,
		input.agentDir,
	);
	const confidenceInterval95 =
		loggedOutcomesCount > 0 ? computeWilsonScoreInterval95(observedSuccesses, loggedOutcomesCount) : null;

	const filledBars = Math.max(0, Math.min(10, Math.round(current.pAccept * 10)));
	const barChart = `${"█".repeat(filledBars)}${"░".repeat(10 - filledBars)}`;

	const riskTierLabel =
		current.gatesPassedCount === 6 ? "низкий риск" : current.gatesPassedCount >= 4 ? "средний риск" : "высокий риск";

	const topRiskReason =
		current.verification.failedGates.length > 0
			? (current.verification.reasons[0] ?? "Failed Anti-Slop gate")
			: !(input.text ?? "").trim()
				? "Черновик пуст"
				: "Style checks passed; semantic verification not_checked.";

	const compactBadge = `🧹 Оценка стиля (эвристика, не прогноз исхода · ${current.gatesPassedCount}/6 проверок · ${riskTierLabel}): ${Math.round(current.pAccept * 100)}/100 [${barChart}] · ${topRiskReason}`;
	const deltaPct = Math.round(deltaPaccept * 100);
	const bestPct = Math.round(bestSuggestedPaccept * 100);
	// The style repair returns the draft unchanged, so there is nothing better to offer for Tab.
	const grayGhostLine =
		bestSuggestedText !== (input.text ?? "")
			? `💡 Стилевая правка (+${deltaPct} → ${bestPct}/100 · Tab вставить): ${bestSuggestedText}`
			: "";

	return {
		pAccept: current.pAccept,
		pFollowup: current.pFollowup,
		pPushback: current.pPushback,
		pIgnore: current.pIgnore,
		evScore: current.evScore,
		brierScore,
		corpusBrierScore,
		predictionId,
		gatesPassedCount: current.gatesPassedCount,
		gateRatio: current.gateRatio,
		loggedOutcomesCount,
		confidenceInterval95,
		compactBadge,
		barChart,
		topRiskReason,
		bestSuggestedText,
		bestSuggestedPaccept,
		deltaPaccept,
		grayGhostLine,
	};
}

export function simulateReplyVariantsOutcomeForecast(input: {
	variants?: Array<{ optionId: string; label: string; draftText: string }>;
	customText?: string;
	recipient?: string;
	/** Coordinator item the variants answer; its later resolution becomes the observed outcome. */
	itemId?: string;
	/** Ignored: the style score is deterministic. Kept for callers that still pass it. */
	rollouts?: number;
	agentDir?: string;
}): ReplyVariantsForecastReport {
	const t0 = performance.now();
	const recipient = resolveRecipientOrGeneral(input.recipient);
	const corpusBrierScore = computeCorpusCalibratedBrierScore(input.agentDir);
	const calibrationReport = computeCoordinatorCalibration({ agentDir: input.agentDir });
	const calibration = {
		outcomes: calibrationReport.outcomes,
		pending: calibrationReport.pending,
		calibrated: calibrationReport.calibrated,
		label: calibrationReport.label,
	};
	const brierScore = calibrationReport.brier;

	const baseVariants = (input.variants ?? []).filter(v => v.draftText.trim().length > 0);

	if (input.customText && input.customText.trim().length > 0) {
		baseVariants.push({
			optionId: "CUSTOM",
			label: "Ваш черновик (Custom Draft)",
			draftText: input.customText.trim(),
		});
	}
	if (baseVariants.length === 0) throw new Error("Forecast requires an actual draft or nonempty variants.");

	const scored: SimulatedVariantOutcome[] = baseVariants.map(variant => {
		const probs = computeRealtimeDraftOutcomeProbabilities({
			text: variant.draftText,
			recipient,
			sourceAgeMinutes: 0,
		});
		return {
			optionId: variant.optionId,
			label: variant.label,
			draftText: variant.draftText,
			pAccept: probs.pAccept,
			pFollowup: probs.pFollowup,
			pPushback: probs.pPushback,
			pIgnore: probs.pIgnore,
			evScore: probs.evScore,
			visualBar: probs.barChart,
			causalConsequence: `Стиль: ${probs.topRiskReason} Факты и реакция адресата не подтверждены.`,
			isOptimal: false,
		};
	});

	const topScore = Math.max(...scored.map(v => v.evScore));
	const leaders = scored.filter(v => v.evScore === topScore);
	const optimalVariant = leaders.length === 1 && scored.length > 1 ? leaders[0]! : null;
	if (optimalVariant) optimalVariant.isOptimal = true;
	const executionTimeMs = Math.round(Math.max(0.05, performance.now() - t0) * 1000) / 1000;

	// Log the crowned variant; for an item-linked score with tied variants log the first leader, so the
	// item's resolution still has a score to be compared with.
	const logged = optimalVariant ?? (input.itemId?.trim() ? (leaders[0] ?? null) : null);
	const predictionId = logged
		? logDraftOutcomeToSqlite({
				recipient,
				draftText: logged.draftText,
				pAccept: logged.pAccept,
				pFollowup: logged.pFollowup,
				pPushback: logged.pPushback,
				pIgnore: logged.pIgnore,
				evScore: logged.evScore,
				brierScore: corpusBrierScore,
				itemId: input.itemId,
				agentDir: input.agentDir,
			})
		: null;

	const tableRows = [
		`### 🧹 Оценка стиля вариантов (/coord style · ${calibration.label} · адресат: \`${recipient}\`)`,
		"",
		"| Вариант | Оценка стиля (0–100) | Шкала | Главное замечание |",
		"| :--- | :---: | :---: | :--- |",
		...scored.map(v => {
			const mark = v.isOptimal ? " ✅ **лучше по стилю**" : "";
			return `| **[${v.optionId}]** ${v.label}${mark} | **${Math.round(v.pAccept * 100)}** | \`${v.visualBar}\` | ${v.causalConsequence} |`;
		}),
		"",
		optimalVariant
			? calibration.calibrated
				? `- Лучше по стилю: \`${optimalVariant.optionId}\`. Оценка сверена с ${calibration.outcomes} реальными исходами пунктов (/coord calibration).`
				: `- Лучше по стилю: \`${optimalVariant.optionId}\`. Это не вероятность ответа адресата: исходов для калибровки ${calibration.outcomes}/${MIN_CALIBRATION_OUTCOMES}.`
			: "- Варианты не различаются по стилю; выбирайте по существу.",
	];

	return {
		recipient,
		rolloutsPerVariant: 1,
		executionTimeMs,
		brierScore,
		corpusBrierScore,
		predictionId,
		calibration,
		variants: scored,
		optimalVariant,
		markdownTable: tableRows.join("\n"),
	};
}

export function evaluateDraftConcernAllSides(input: {
	text: string;
	userConcernNote?: string;
	recipient?: string;
	channel?: string;
}): ConcernEvaluationReport {
	const originalText = input.text ?? "";
	const recipient = resolveRecipientOrGeneral(input.recipient);
	const channel = input.channel ?? "slack";

	const beforeProbs = computeRealtimeDraftOutcomeProbabilities({
		text: originalText,
		recipient,
		channel,
	});
	const verBefore = verifyOutwardText6Gate({
		text: originalText,
		recipient,
		channel,
	});

	const baseUpgraded = synthesizeOptimalStakeholderSuggestion(originalText, recipient, channel);
	const afterProbs = computeRealtimeDraftOutcomeProbabilities({
		text: baseUpgraded,
		recipient,
		channel,
		sourceAgeMinutes: undefined,
	});
	const pAcceptBefore = beforeProbs.pAccept;
	const pAcceptAfter = roundProb4(Math.max(pAcceptBefore, afterProbs.pAccept));
	const deltaPaccept = roundProb4(Math.max(0, pAcceptAfter - pAcceptBefore));

	const d1Pass = verBefore.gates.G1_ANSWER_FIRST.passed && verBefore.gates.G4_ZERO_AI_OR_JARGON_LEAK.passed;
	const d2Pass = verBefore.gates.G3_LIVE_PROVENANCE_60M.passed && /\d/.test(originalText);
	const d3Pass = originalText.length > 0 && verBefore.passed;
	const d4Pass = verBefore.gates.G6_LEAD_HIERARCHY_INVARIANT.passed && !/\bby\s+\d{1,2}:\d{2}\b/i.test(originalText);
	const d5Pass = verBefore.gates.G2_RECIPIENT_LENGTH_CEILING.passed && verBefore.gates.G5_ZERO_HEDGE_CONTRAST.passed;

	const profile = loadCoordinatorProfile();
	const user = profile.userName;
	const leaderNames = profile.leadership.map(l => l.label).join(" / ") || "Leadership";
	const concernNoteContext = input.userConcernNote?.trim()
		? ` (Учтено сомнение ${user.genitive}: «${input.userConcernNote.trim()}»)`
		: "";

	const dimensions: ConcernDimensionAnalysis[] = [
		{
			dimension: `1. Stakeholder & CEO Psychology (${leaderNames} Reaction)`,
			score: d1Pass ? 95 : 58,
			critique: d1Pass
				? `Первая строка сразу даёт суть для \`${recipient}\` без AI-штампов и канцелярита.${concernNoteContext}`
				: `Риск отторжения у \`${recipient}\`: ${verBefore.gates.G1_ANSWER_FIRST.reason} / ${verBefore.gates.G4_ZERO_AI_OR_JARGON_LEAK.reason}.${concernNoteContext}`,
			fix: "Начать с прямого решения/факта в первой строке, убрать любые вводные ярлыки и AI-оговорки.",
		},
		{
			dimension: "2. Fact & Denominator Rigor",
			score: d2Pass ? 94 : 64,
			critique: d2Pass
				? "В тексте есть числа; соответствие источнику эта проверка не устанавливает."
				: "Нет проверяемой метрики со знаменателем; свежесть источника эта проверка не видит.",
			fix: "Указать показатель из системы-источника (Jira / Mimir / Slack) и проверить его перед отправкой.",
		},
		{
			dimension: "3. Goal Alignment (W1 / W2 / W3 / K1 / P5)",
			score: d3Pass ? 96 : 70,
			critique: d3Pass
				? "Стилевых замечаний нет; связь шага с целями W1/W2/P5 эта проверка не оценивает."
				: "Есть стилевые замечания; связь шага с целями эта проверка не оценивает.",
			fix: "Явно зафиксировать владельца в Jira и текущее состояние критического пути.",
		},
		{
			dimension: "4. Second-Order Consequence & Commitment Risk",
			score: d4Pass ? 93 : 62,
			critique: d4Pass
				? "Явных сроков вида «by HH:MM» и обхода лида по словарю не найдено; это проверка слов, не фактов."
				: "Риск 2-го порядка: обещание несверенного ETA или постановка задачи в обход лида команды.",
			fix: "Маршрутизировать задачи только через лида команды-владельца и называть прогноз прогнозом.",
		},
		{
			dimension: "5. Voice & Brevity Ceiling (Own-Hand Typography)",
			score: d5Pass ? 96 : 60,
			critique: d5Pass
				? `Длина ${verBefore.charCount}/${verBefore.ceilingChars} симв. и типографика (« - » вместо «—») полностью в руке ${user.genitive}.`
				: `Нарушен потолок длины (${verBefore.charCount}/${verBefore.ceilingChars} симв.) или есть конструкции «не просто X, а Y».`,
			fix: `Сжать до <= ${verBefore.ceilingChars} символов с дефисом « - » и естественным тоном ${user.genitive}.`,
		},
	];

	const summaryLines = [
		`### 🤔 Критический разбор со всех сторон (/concern · адресат: \`${recipient}\`)`,
		`- **Исходный черновик**: \`${originalText || "(пусто)"}\` (${beforeProbs.gatesPassedCount}/6 гейтов · эвристика)`,
		...(input.userConcernNote ? [`- **Сомнение / фокус проверки**: ${input.userConcernNote}`] : []),
		`- **Оценка стиля (эвристика, не прогноз исхода)**: \`${Math.round(pAcceptBefore * 100)}/100\``,
		"",
		"#### 5 ортогональных измерений проверки:",
		...dimensions.map(d => `- **${d.dimension}** [\`${d.score}/100\`]: ${d.critique}\n  - *Улучшение*: ${d.fix}`),
		"",
		...(baseUpgraded !== originalText
			? [`#### 💡 Стилевая правка (\`Tab\` вставить):`, `\`${baseUpgraded}\``]
			: ["- Стилевая правка текст не меняет; решение о сути — за автором."]),
	];

	return {
		originalText,
		recipient,
		pAcceptBefore,
		pAcceptAfter,
		deltaPaccept,
		dimensions,
		upgradedText: baseUpgraded,
		markdownSummary: summaryLines.join("\n"),
	};
}
