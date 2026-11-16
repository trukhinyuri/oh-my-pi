/** Memory viewer/editor: items with provenance (I7) per partition (I6), search, forget, supersede, re-sign (A9),
 * add Yuri's own statements, export/import. */
import type { MemoryItem, ProvenanceKind } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { useCallback, useEffect, useState } from "react";
import { errorText, personaById, useCouncilState, useUi } from "./context";
import { type StringKey, useI18n } from "./i18n";
import { IconSearch, IconTrash } from "./icons";
import { ExportDialog, ImportDialog } from "./ArchiveDialogs";
import { Avatar, StateView, useAction } from "./parts";

const EVIDENCE: ProvenanceKind[] = ["tool_result", "ingested"];
const TESTIMONY: ProvenanceKind[] = ["yuri_said", "testimony", "yuri_edited"];

function trustOf(kind: ProvenanceKind): "evidence" | "testimony" | "untrusted" | "neutral" {
	if (EVIDENCE.includes(kind)) return "evidence";
	if (TESTIMONY.includes(kind)) return "testimony";
	if (kind === "external_unsigned" || kind === "agent_inferred") return "untrusted";
	return "neutral";
}

export function MemoryPage({ personaId }: { personaId?: string }): React.JSX.Element {
	const { store, client } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const personas = useCouncilState(s => s.personas);
	const connection = useCouncilState(s => s.connection.status);
	const selected = personaById(personas, personaId) ?? personas.find(p => !p.hidden);
	const [partition, setPartition] = useState<MemoryItem["partition"]>("knowledge");
	const [query, setQuery] = useState("");
	const [items, setItems] = useState<MemoryItem[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirm, setConfirm] = useState<string | null>(null);
	const [adding, setAdding] = useState<{ text: string; kind: "yuri_said" | "testimony" } | null>(null);
	const [archive, setArchive] = useState<"export" | "import" | null>(null);

	const load = useCallback(() => {
		if (!selected || connection !== "online") return;
		setError(null);
		client
			.call("council.memory.query", { personaId: selected.id, query: query.trim(), partition })
			.then(setItems)
			.catch(err => {
				setItems(null);
				setError(errorText(err, t));
			});
	}, [client, selected, query, partition, connection, t]);

	useEffect(() => {
		const timer = setTimeout(load, 180);
		return () => clearTimeout(timer);
	}, [load]);

	if (connection !== "online") {
		return (
			<div className="c-page">
				<StateView kind="offline" title={t("state.offline.title")} body={t("state.offline.body")} />
			</div>
		);
	}
	if (!selected) {
		return (
			<div className="c-page">
				<StateView kind="empty" title={t("list.empty.title")} body={t("list.empty.body")} />
			</div>
		);
	}

	const fmt = (iso: string) =>
		new Date(iso).toLocaleString(locale === "ru" ? "ru-RU" : "en-GB", { dateStyle: "short", timeStyle: "short" });
	return (
		<div className="c-page">
			<div className="c-page-inner" style={{ maxWidth: 1120 }} data-testid="memory-page">
				<h2>{t("memory.title")}</h2>
				<p className="c-page-lead">{t("memory.lead")}</p>
				<div className="c-row" style={{ flexWrap: "wrap", marginBottom: 16 }}>
					<label className="c-label" htmlFor="c-mem-persona">
						{t("memory.persona")}
					</label>
					<select
						id="c-mem-persona"
						className="c-select"
						style={{ width: 200 }}
						value={selected.id}
						onChange={e => store.navigate({ name: "memory", personaId: e.target.value })}
					>
						{personas.map(p => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</select>
					<div className="c-segmented" role="tablist">
						{(["knowledge", "relationship"] as const).map(p => (
							<button
								key={p}
								type="button"
								role="tab"
								aria-selected={partition === p}
								onClick={() => setPartition(p)}
							>
								{t(`memory.partition.${p}`)}
							</button>
						))}
					</div>
					<div className="c-search" style={{ margin: 0, flex: 1, minWidth: 200 }}>
						<IconSearch size={16} />
						<input
							className="c-input"
							type="search"
							value={query}
							onChange={e => setQuery(e.target.value)}
							placeholder={t("memory.search")}
							aria-label={t("memory.search")}
						/>
					</div>
					<button
						type="button"
						className="c-btn c-btn-sm"
						onClick={() => setAdding({ text: "", kind: "yuri_said" })}
					>
						{t("memory.add")}
					</button>
					{client.presenceWithFile && (
						<>
							<button
								type="button"
								className="c-btn c-btn-sm"
								onClick={() => setArchive("export")}
								data-testid="memory-export"
							>
								{t("memory.export")}
							</button>
							<button
								type="button"
								className="c-btn c-btn-sm"
								onClick={() => setArchive("import")}
								data-testid="memory-import"
							>
								{t("memory.import")}
							</button>
						</>
					)}
				</div>
				{archive === "export" && <ExportDialog onClose={() => setArchive(null)} />}
				{archive === "import" && <ImportDialog onClose={() => setArchive(null)} onImported={load} />}
				{client.presenceWithFile && (
					<p className="c-hint" data-testid="memory-export-hint" style={{ marginTop: -8 }}>
						{t("memory.exportHint")}
					</p>
				)}
				{adding && (
					<form
						className="c-panel"
						onSubmit={e => {
							e.preventDefault();
							void run(async () => {
								await client.call("council.memory.write", {
									personaId: selected.id,
									partition,
									text: adding.text.trim(),
									kind: adding.kind,
								});
								setAdding(null);
								load();
							}, t("memory.added"));
						}}
					>
						<div className="c-segmented" role="radiogroup" style={{ marginBottom: 12 }}>
							{(["yuri_said", "testimony"] as const).map(k => (
								<button
									key={k}
									type="button"
									role="radio"
									aria-checked={adding.kind === k}
									onClick={() => setAdding({ ...adding, kind: k })}
								>
									{t(`memory.addKind.${k}`)}
								</button>
							))}
						</div>
						<textarea
							className="c-textarea"
							value={adding.text}
							autoFocus
							aria-label={t("memory.add")}
							onChange={e => setAdding({ ...adding, text: e.target.value })}
						/>
						<div className="c-row" style={{ marginTop: 12 }}>
							<span className="c-spacer" />
							<button type="button" className="c-btn" onClick={() => setAdding(null)}>
								{t("common.cancel")}
							</button>
							<button type="submit" className="c-btn c-btn-primary" disabled={!adding.text.trim()}>
								{t("common.save")}
							</button>
						</div>
					</form>
				)}
				{error ? (
					<StateView
						kind="error"
						title={t("state.error.title")}
						body={error}
						action={
							<button type="button" className="c-btn" onClick={load}>
								{t("common.retry")}
							</button>
						}
					/>
				) : items === null ? (
					<StateView kind="loading" />
				) : items.length === 0 ? (
					<StateView kind="empty" title={t("memory.empty")} icon={<Avatar persona={selected} size={48} />} />
				) : (
					<table className="c-table" data-testid="memory-table">
						<thead>
							<tr>
								<th scope="col">{t("memory.col.text")}</th>
								<th scope="col">{t("memory.col.kind")}</th>
								<th scope="col">{t("memory.col.source")}</th>
								<th scope="col">{t("memory.col.when")}</th>
								<th scope="col">
									<span className="c-sr-only">{t("common.edit")}</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{items.map(item => (
								<tr
									key={item.id}
									data-testid={`memory-${item.id}`}
									style={item.validTo ? { opacity: 0.6 } : undefined}
								>
									<td>
										{item.text}
										{item.validTo && (
											<div className="c-hint">{t("memory.validTo", { when: fmt(item.validTo) })}</div>
										)}
									</td>
									<td>
										<span
											className="c-kind"
											data-trust={trustOf(item.kind)}
											title={item.kind === "external_unsigned" ? t("memory.unsigned") : item.legalBasis}
										>
											{t(`kind.${item.kind}` as StringKey)}
										</span>
									</td>
									<td style={{ wordBreak: "break-all", maxWidth: 220 }}>{item.source}</td>
									<td style={{ whiteSpace: "nowrap" }}>{fmt(item.recordedAt)}</td>
									<td>
										<div className="c-row" style={{ justifyContent: "flex-end" }}>
											{(item.kind === "external_unsigned" || item.kind === "yuri_edited") &&
												item.partition === "knowledge" && (
													<button
														type="button"
														className="c-btn c-btn-sm"
														onClick={() =>
															void run(
																async () => (
																	await client.presence("council.memory.resign", {
																		personaId: selected.id,
																		itemId: item.id,
																	}),
																	load()
																),
															)
														}
													>
														{t("memory.resign")}
													</button>
												)}
											{!item.validTo && (
												<button
													type="button"
													className="c-btn c-btn-sm"
													onClick={() => {
														const reason = window.prompt(t("memory.supersedeReason"));
														if (reason?.trim()) {
															void run(
																async () => (
																	await client.call("council.memory.supersede", {
																		personaId: selected.id,
																		itemId: item.id,
																		reason: reason.trim(),
																	}),
																	load()
																),
															);
														}
													}}
												>
													{t("memory.supersede")}
												</button>
											)}
											{confirm === item.id ? (
												<>
													<span className="c-hint">{t("memory.forgetConfirm")}</span>
													<button
														type="button"
														className="c-btn c-btn-sm c-btn-danger"
														data-testid={`memory-forget-confirm-${item.id}`}
														onClick={() =>
															void run(async () => {
																await client.call("council.memory.forget", {
																	personaId: selected.id,
																	itemId: item.id,
																});
																setConfirm(null);
																setItems(list => (list ?? []).filter(x => x.id !== item.id));
															}, t("memory.forgotten"))
														}
													>
														{t("memory.forget")}
													</button>
													<button
														type="button"
														className="c-btn c-btn-sm"
														onClick={() => setConfirm(null)}
													>
														{t("common.cancel")}
													</button>
												</>
											) : (
												<button
													type="button"
													className="c-icon-btn"
													aria-label={`${t("memory.forget")}: ${item.text}`}
													title={t("memory.forget")}
													data-testid={`memory-forget-${item.id}`}
													onClick={() => setConfirm(item.id)}
												>
													<IconTrash size={16} />
												</button>
											)}
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>
		</div>
	);
}
