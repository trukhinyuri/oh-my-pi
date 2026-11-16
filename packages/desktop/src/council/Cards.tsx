/** Message cards: approval / draft / question with own answer / evidence chips / position change / routine / artifact. */
import type { ChatCard, ChatMessage, EvidenceItem } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { useState } from "react";
import { useUi } from "./context";
import { type StringKey, useI18n } from "./i18n";
import { IconCheck, IconClose, IconFile, IconRoutine, IconShield, IconSparkle } from "./icons";
import { useAction } from "./parts";

export function EvidenceChips({ items }: { items: EvidenceItem[] }): React.JSX.Element {
	const { t } = useI18n();
	return (
		<div className="c-evidence">
			{items.map(item => (
				<span
					key={item.id}
					className="c-ev-chip"
					title={`${t(`ev.${item.tag}` as StringKey)} · ${item.source}\n${item.text}`}
					data-testid={`evidence-${item.tag}`}
				>
					<span className="c-ev-tag" data-tag={item.tag} aria-label={t(`ev.${item.tag}` as StringKey)}>
						{item.tag}
					</span>
					<span>{item.text}</span>
				</span>
			))}
		</div>
	);
}

function Decision({ state }: { state: "pending" | "approved" | "rejected" }): React.JSX.Element | null {
	const { t } = useI18n();
	if (state === "pending") return null;
	return (
		<span className="c-card-state" data-state={state}>
			{state === "approved" ? t("card.approved") : t("card.rejected")}
		</span>
	);
}

export function CardView({ card }: { card: ChatCard }): React.JSX.Element | null {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const [own, setOwn] = useState("");
	const [ownOpen, setOwnOpen] = useState(false);
	const [busy, setBusy] = useState(false);

	const resolve = (decision: "approve" | "reject" | "answer", answer?: string) => {
		setBusy(true);
		void run(() => client.presence("council.card.resolve", { cardId: card.id, decision, answer })).finally(() =>
			setBusy(false),
		);
	};

	switch (card.type) {
		case "approval":
			return (
				<div className="c-card" data-testid={`card-${card.id}`}>
					<div className="c-card-title">
						<IconShield size={14} /> {t("card.approval")}
					</div>
					<strong>{card.action}</strong>
					<pre>{JSON.stringify(card.payload, null, 2)}</pre>
					{card.state === "pending" ? (
						<div className="c-row">
							<button
								type="button"
								className="c-btn c-btn-primary c-btn-sm"
								disabled={busy}
								onClick={() => resolve("approve")}
							>
								<IconCheck size={14} /> {t("card.approve")}
							</button>
							<button type="button" className="c-btn c-btn-sm" disabled={busy} onClick={() => resolve("reject")}>
								<IconClose size={14} /> {t("card.reject")}
							</button>
						</div>
					) : (
						<Decision state={card.state} />
					)}
				</div>
			);
		case "draft":
			return (
				<div className="c-card" data-testid={`card-${card.id}`}>
					<div className="c-card-title">{t("card.draft", { target: card.target })}</div>
					<div style={{ whiteSpace: "pre-wrap" }}>{card.text}</div>
					{card.state === "pending" ? (
						<>
							<span className="c-hint">{t("card.draftNotice")}</span>
							<div className="c-row">
								<button
									type="button"
									className="c-btn c-btn-primary c-btn-sm"
									disabled={busy}
									onClick={() => resolve("approve")}
								>
									{t("card.approve")}
								</button>
								<button
									type="button"
									className="c-btn c-btn-sm"
									disabled={busy}
									onClick={() => resolve("reject")}
								>
									{t("card.reject")}
								</button>
							</div>
						</>
					) : (
						<Decision state={card.state} />
					)}
				</div>
			);
		case "question":
			return (
				<div className="c-card" data-testid={`card-${card.id}`}>
					<div className="c-card-title">{t("card.question")}</div>
					<strong>{card.prompt}</strong>
					{card.answer ? (
						<span className="c-card-state" data-state="approved">
							{t("card.answered", { answer: card.answer })}
						</span>
					) : (
						<>
							<div className="c-row" style={{ flexWrap: "wrap" }}>
								{card.options.map(option => (
									<button
										key={option}
										type="button"
										className="c-btn c-btn-sm"
										disabled={busy}
										onClick={() => resolve("answer", option)}
									>
										{option}
									</button>
								))}
								{card.allowOwnAnswer && (
									<button
										type="button"
										className="c-btn c-btn-sm c-btn-ghost"
										aria-expanded={ownOpen}
										onClick={() => setOwnOpen(v => !v)}
									>
										{t("card.ownAnswer")}
									</button>
								)}
							</div>
							{ownOpen && (
								<form
									className="c-row"
									onSubmit={e => {
										e.preventDefault();
										if (own.trim()) resolve("answer", own.trim());
									}}
								>
									<input
										className="c-input"
										value={own}
										onChange={e => setOwn(e.target.value)}
										placeholder={t("card.ownAnswerPlaceholder")}
										aria-label={t("card.ownAnswerPlaceholder")}
									/>
									<button
										type="submit"
										className="c-btn c-btn-primary c-btn-sm"
										disabled={busy || !own.trim()}
									>
										{t("card.sendAnswer")}
									</button>
								</form>
							)}
						</>
					)}
				</div>
			);
		case "evidence":
			return (
				<div className="c-card" data-testid={`card-${card.id}`}>
					<div className="c-card-title">{t("card.evidence")}</div>
					<EvidenceChips items={card.items} />
				</div>
			);
		case "artifact":
			return (
				<div className="c-card" data-testid={`card-${card.id}`}>
					<div className="c-card-title">
						<IconSparkle size={14} /> {t("card.artifact")}
					</div>
					<button
						type="button"
						className="c-attachment"
						onClick={() => void run(async () => client.platform.openPath?.(card.path))}
						disabled={!client.platform.openPath}
					>
						<IconFile size={18} />
						<span>
							<strong>{card.title}</strong>
							<br />
							<span className="c-hint">{card.path}</span>
						</span>
					</button>
				</div>
			);
		case "routine_event":
		case "position_change":
			return null;
	}
}

/**
 * The daemon's explanation restates the delta type (`позиция изменилась (initial)`, `Position changed on argument: …`)
 * in the persona's language; the row says that itself in the UI language, so only the substance after it is kept.
 */
const GENERATED_EXPLANATION =
	/^(?:позиция изменилась \([a-z_]+\)|позиция изменилась из-за [a-z_]+:|position changed on [a-z_]+:)\s*/i;

/** System rows rendered between bubbles: position-change markers (I4) and routine events. */
export function SystemCardRow({
	card,
	chip,
}: {
	card: ChatCard;
	/** The message's verdict chip: names the position a first assessment took. */
	chip?: ChatMessage["verdictChip"];
}): React.JSX.Element | null {
	const { t, locale } = useI18n();
	if (card.type === "routine_event") {
		return (
			<div className="c-system-row" data-testid={`card-${card.id}`}>
				<IconRoutine size={14} /> {t("card.routine")}: {card.summary}
			</div>
		);
	}
	if (card.type !== "position_change") return null;
	const { change } = card;
	const explanation = card.explanation.trim();
	const generated = GENERATED_EXPLANATION.exec(explanation);
	const detail = generated ? explanation.slice(generated[0].length).trim() : explanation;
	let line: string;
	if (change.deltaType === "initial" || change.from === null) {
		const verdict = chip && chip.issueId === change.issueId && chip.choice === change.to ? chip.label : "";
		line = verdict ? t("position.initial", { verdict }) : t("position.initialBare");
	} else {
		const delta = t(`position.delta.${change.deltaType}` as StringKey);
		line =
			change.from !== change.to
				? t("position.changed", { why: detail ? `${delta}: ${detail}` : delta })
				: t("position.held", { why: detail || delta });
	}
	// Verdict-run ids (vrun_…) identify the deliberation itself, not a piece of evidence.
	const evidence = change.causeEvidenceIds.filter(id => !id.startsWith("vrun_"));
	const basis = `position.basis.${new Intl.PluralRules(locale).select(evidence.length)}` as StringKey;
	return (
		<div className="c-system-row" data-kind="position" data-delta={change.deltaType} data-testid={`card-${card.id}`}>
			<span>
				{line}
				{evidence.length > 0 && (
					<>
						{" · "}
						<span className="c-hint" title={change.causeEvidenceIds.join(", ")}>
							{t(basis, { n: evidence.length })}
						</span>
					</>
				)}
			</span>
		</div>
	);
}
