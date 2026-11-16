/** Council management pages: watch rules, routines, missions, joined sessions, controls, privacy dashboard,
 * settings (audio devices, hotkeys, models per role, retention, phone pairing, cost meter). */
import type {
	CouncilSettings,
	GatewayStatus,
	JoinableSession,
	MissionInfo,
	RoutineInfo,
} from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { ConsentRecord, Controls, Install, ModelStage, WatchRule } from "@oh-my-pi/pi-coding-agent/council/types";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { CouncilError } from "./client";
import { errorText, personaById, type ThemePref, useCouncilState, useUi } from "./context";
import { type StringKey, useI18n } from "./i18n";
import { IconEye, IconMic, IconPlay, IconScreenOff, IconSmartphone, IconStop, IconTimer, IconVolumeOff } from "./icons";
import { Avatar, LocaleSwitch, StateView, Switch, useAction } from "./parts";

interface DaemonState<T> {
	data: T | null;
	error: string | null;
	unsupported: boolean;
	reload: () => void;
	set: (v: T) => void;
}

/** Loads daemon data; `deps` are the caller's fetch inputs. Renders designed loading/error/unsupported/offline states. */
function useDaemon<T>(fetcher: () => Promise<T>, deps: unknown[]): DaemonState<T> {
	const { t } = useI18n();
	const connection = useCouncilState(s => s.connection.status);
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [unsupported, setUnsupported] = useState(false);
	const [tick, setTick] = useState(0);
	const fetchRef = useRef(fetcher);
	fetchRef.current = fetcher;
	const depsKey = JSON.stringify(deps.map(d => (typeof d === "object" ? null : d)));
	useEffect(() => {
		if (connection !== "online") return;
		let alive = true;
		setError(null);
		fetchRef
			.current()
			.then(v => alive && setData(v))
			.catch((err: unknown) => {
				if (!alive) return;
				if (err instanceof CouncilError && err.kind === "unsupported") setUnsupported(true);
				setError(errorText(err, t));
			});
		return () => {
			alive = false;
		};
	}, [connection, tick, depsKey, t]);
	const reload = useCallback(() => setTick(x => x + 1), []);
	return { data, error, unsupported, reload, set: setData };
}

function Page({
	title,
	lead,
	children,
	testId,
}: {
	title: string;
	lead?: string;
	children: React.ReactNode;
	testId?: string;
}): React.JSX.Element {
	const { t } = useI18n();
	const connection = useCouncilState(s => s.connection.status);
	return (
		<div className="c-page">
			<div className="c-page-inner" data-testid={testId}>
				<h2>{title}</h2>
				{lead && <p className="c-page-lead">{lead}</p>}
				{connection !== "online" ? (
					<StateView kind="offline" title={t("state.offline.title")} body={t("state.offline.body")} />
				) : (
					children
				)}
			</div>
		</div>
	);
}

function Loadable<T>({
	state,
	empty,
	children,
}: {
	state: DaemonState<T>;
	empty: string;
	children: (data: T) => React.ReactNode;
}): React.JSX.Element {
	const { t } = useI18n();
	if (state.unsupported) return <StateView kind="empty" title={t("common.unsupported")} />;
	if (state.error) {
		return (
			<StateView
				kind="error"
				title={t("state.error.title")}
				body={state.error}
				action={
					<button type="button" className="c-btn" onClick={state.reload}>
						{t("common.retry")}
					</button>
				}
			/>
		);
	}
	if (state.data === null) return <StateView kind="loading" />;
	if (Array.isArray(state.data) && state.data.length === 0) return <StateView kind="empty" title={empty} />;
	return <>{children(state.data)}</>;
}

function PersonaSelect({
	value,
	onChange,
	id,
}: {
	value: string;
	onChange: (v: string) => void;
	id: string;
}): React.JSX.Element {
	const personas = useCouncilState(s => s.personas);
	return (
		<select id={id} className="c-select" value={value} onChange={e => onChange(e.target.value)}>
			{personas.map(p => (
				<option key={p.id} value={p.id}>
					{p.name}
				</option>
			))}
		</select>
	);
}

export function WatchPage(): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const personas = useCouncilState(s => s.personas);
	const state = useDaemon(() => client.call("council.watch.list", {}), [client]);
	const [personaId, setPersonaId] = useState(personas[0]?.id ?? "");
	const [text, setText] = useState("");
	const update = (rule: WatchRule) => state.set((state.data ?? []).map(r => (r.id === rule.id ? rule : r)));
	return (
		<Page title={t("watch.title")} lead={t("watch.lead")} testId="watch-page">
			<form
				className="c-panel"
				onSubmit={e => {
					e.preventDefault();
					void run(async () => {
						const rule = await client.call("council.watch.propose", { personaId, description: text.trim() });
						state.set([...(state.data ?? []), rule]);
						setText("");
					});
				}}
			>
				<div className="c-row">
					<label className="c-sr-only" htmlFor="c-watch-persona">
						{t("memory.persona")}
					</label>
					<div style={{ width: 180 }}>
						<PersonaSelect id="c-watch-persona" value={personaId} onChange={setPersonaId} />
					</div>
					<input
						className="c-input"
						value={text}
						onChange={e => setText(e.target.value)}
						placeholder={t("watch.placeholder")}
						aria-label={t("watch.new")}
					/>
					<button type="submit" className="c-btn c-btn-primary" disabled={!text.trim() || !personaId}>
						{t("watch.propose")}
					</button>
				</div>
			</form>
			<Loadable state={state} empty={t("watch.empty")}>
				{rules => (
					<table className="c-table">
						<tbody>
							{rules.map(rule => (
								<tr key={rule.id}>
									<td style={{ width: 40 }}>
										<Avatar persona={personaById(personas, rule.personaId)} size={28} />
									</td>
									<td>
										<strong>{rule.description}</strong>
										<div className="c-hint">
											{t(`watch.action.${rule.action}` as StringKey)} · {rule.trigger}
										</div>
									</td>
									<td>
										<span
											className="c-kind"
											data-trust={
												rule.status === "active"
													? "evidence"
													: rule.status === "proposed"
														? "testimony"
														: undefined
											}
										>
											{t(`watch.status.${rule.status}` as StringKey)}
										</span>
									</td>
									<td style={{ textAlign: "right" }}>
										{rule.status === "proposed" && (
											<button
												type="button"
												className="c-btn c-btn-primary c-btn-sm"
												onClick={() =>
													void run(async () =>
														update(
															await client.presence("council.watch.confirm", {
																id: rule.id,
																active: true,
															}),
														),
													)
												}
											>
												{t("watch.confirm")}
											</button>
										)}
										{rule.status === "active" && (
											<button
												type="button"
												className="c-btn c-btn-sm"
												onClick={() =>
													void run(async () =>
														update(
															await client.presence("council.watch.confirm", {
																id: rule.id,
																active: false,
															}),
														),
													)
												}
											>
												{t("watch.disable")}
											</button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</Loadable>
		</Page>
	);
}

function triggerText(r: RoutineInfo, t: (k: StringKey, v?: Record<string, string | number>) => string): string {
	if (r.trigger.type === "cron") return t("routines.trigger.cron", { expr: r.trigger.expr });
	if (r.trigger.type === "interval") return t("routines.trigger.interval", { n: r.trigger.minutes });
	return t("routines.trigger.event", { source: r.trigger.source, match: r.trigger.match });
}

export function RoutinesPage(): React.JSX.Element {
	const { client } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const personas = useCouncilState(s => s.personas);
	const state = useDaemon(() => client.call("council.routine.list", {}), [client]);
	const [testing, setTesting] = useState<Record<string, boolean>>({});
	const [draft, setDraft] = useState<RoutineInfo | null>(null);
	const { reload } = state;

	useEffect(() => {
		return client.subscribe(event => {
			if (event.topic !== "routines") return;
			if (event.state !== "started") {
				setTesting(s => ({ ...s, [event.routineId]: false }));
				reload();
			}
		});
	}, [client, reload]);

	const save = (routine: RoutineInfo) =>
		void run(async () => {
			const saved = await client.presence("council.routine.upsert", { routine });
			const list = state.data ?? [];
			state.set(
				list.some(r => r.id === saved.id) ? list.map(r => (r.id === saved.id ? saved : r)) : [...list, saved],
			);
			setDraft(null);
		}, t("common.saved"));

	return (
		<Page title={t("routines.title")} lead={t("routines.lead")} testId="routines-page">
			<div className="c-row" style={{ marginBottom: 16 }}>
				<span className="c-spacer" />
				<button
					type="button"
					className="c-btn c-btn-primary"
					onClick={() =>
						setDraft({
							id: `routine-${Date.now().toString(36)}`,
							personaId: personas[0]?.id ?? "",
							title: "",
							prompt: "",
							trigger: { type: "cron", expr: "0 9 * * 1-5" },
							enabled: true,
							lastRuns: [],
						})
					}
				>
					{t("routines.new")}
				</button>
			</div>
			{draft && (
				<form
					className="c-panel"
					onSubmit={e => {
						e.preventDefault();
						save(draft);
					}}
				>
					<div className="c-grid-2">
						<div className="c-field">
							<label htmlFor="c-r-title">{t("routines.field.title")}</label>
							<input
								id="c-r-title"
								className="c-input"
								value={draft.title}
								onChange={e => setDraft({ ...draft, title: e.target.value })}
							/>
						</div>
						<div className="c-field">
							<label htmlFor="c-r-persona">{t("memory.persona")}</label>
							<PersonaSelect
								id="c-r-persona"
								value={draft.personaId}
								onChange={v => setDraft({ ...draft, personaId: v })}
							/>
						</div>
					</div>
					<div className="c-field">
						<label htmlFor="c-r-prompt">{t("routines.field.prompt")}</label>
						<textarea
							id="c-r-prompt"
							className="c-textarea"
							value={draft.prompt}
							onChange={e => setDraft({ ...draft, prompt: e.target.value })}
						/>
					</div>
					<div className="c-grid-2">
						<div className="c-field">
							<label htmlFor="c-r-trigger">{t("routines.field.trigger")}</label>
							<select
								id="c-r-trigger"
								className="c-select"
								value={draft.trigger.type}
								onChange={e =>
									setDraft({
										...draft,
										trigger:
											e.target.value === "interval"
												? { type: "interval", minutes: 60 }
												: { type: "cron", expr: "0 9 * * 1-5" },
									})
								}
							>
								<option value="cron">cron</option>
								<option value="interval">interval</option>
							</select>
						</div>
						<div className="c-field">
							{draft.trigger.type === "cron" ? (
								<>
									<label htmlFor="c-r-cron">{t("routines.field.cron")}</label>
									<input
										id="c-r-cron"
										className="c-input"
										value={draft.trigger.expr}
										onChange={e => setDraft({ ...draft, trigger: { type: "cron", expr: e.target.value } })}
									/>
								</>
							) : draft.trigger.type === "interval" ? (
								<>
									<label htmlFor="c-r-int">{t("routines.field.interval")}</label>
									<input
										id="c-r-int"
										className="c-input"
										type="number"
										min={1}
										value={draft.trigger.minutes}
										onChange={e =>
											setDraft({ ...draft, trigger: { type: "interval", minutes: Number(e.target.value) } })
										}
									/>
								</>
							) : null}
						</div>
					</div>
					<div className="c-row">
						<span className="c-spacer" />
						<button type="button" className="c-btn" onClick={() => setDraft(null)}>
							{t("common.cancel")}
						</button>
						<button
							type="submit"
							className="c-btn c-btn-primary"
							disabled={!draft.title.trim() || !draft.prompt.trim()}
						>
							{t("common.save")}
						</button>
					</div>
				</form>
			)}
			<Loadable state={state} empty={t("routines.empty")}>
				{routines =>
					routines.map(r => (
						<div key={r.id} className="c-panel" data-testid={`routine-${r.id}`}>
							<div className="c-row">
								<Avatar persona={personaById(personas, r.personaId)} size={32} />
								<div className="c-spacer">
									<strong>{r.title}</strong>
									<div className="c-hint">{triggerText(r, t)}</div>
								</div>
								<Switch
									checked={r.enabled}
									label={t("routines.enabled")}
									onChange={enabled => save({ ...r, enabled })}
								/>
								<button
									type="button"
									className="c-btn c-btn-sm"
									disabled={testing[r.id]}
									data-testid={`routine-test-${r.id}`}
									onClick={() => {
										setTesting(s => ({ ...s, [r.id]: true }));
										void run(() => client.call("council.routine.test", { id: r.id })).then(
											res => res || setTesting(s => ({ ...s, [r.id]: false })),
										);
									}}
								>
									<IconPlay size={14} /> {testing[r.id] ? t("routines.testing") : t("routines.test")}
								</button>
							</div>
							<div className="c-card-title" style={{ marginTop: 12 }}>
								{t("routines.runs")}
							</div>
							{r.lastRuns.length === 0 ? (
								<span className="c-hint">{t("routines.noRuns")}</span>
							) : (
								<table className="c-table">
									<tbody>
										{r.lastRuns.slice(0, 20).map(run_ => (
											<tr key={run_.runId}>
												<td style={{ width: 24 }}>
													<span
														className="c-ev-tag"
														data-tag={run_.ok ? "O" : "?"}
														aria-label={run_.ok ? "ok" : "failed"}
													>
														{run_.ok ? "✓" : "!"}
													</span>
												</td>
												<td>{run_.summary}</td>
												<td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
													{new Date(run_.at).toLocaleString(locale === "ru" ? "ru-RU" : "en-GB", {
														dateStyle: "short",
														timeStyle: "short",
													})}
												</td>
											</tr>
										))}
									</tbody>
								</table>
							)}
						</div>
					))
				}
			</Loadable>
		</Page>
	);
}

export function MissionsPage(): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const personas = useCouncilState(s => s.personas);
	const state = useDaemon(() => client.call("council.mission.list", {}), [client]);
	const [draft, setDraft] = useState<{ personaId: string; goal: string; verify: string; tokenBudget: number } | null>(
		null,
	);
	return (
		<Page title={t("missions.title")} lead={t("missions.lead")} testId="missions-page">
			<div className="c-row" style={{ marginBottom: 16 }}>
				<span className="c-spacer" />
				<button
					type="button"
					className="c-btn c-btn-primary"
					onClick={() =>
						setDraft({ personaId: personas[0]?.id ?? "", goal: "", verify: "", tokenBudget: 200_000 })
					}
				>
					{t("missions.new")}
				</button>
			</div>
			{draft && (
				<form
					className="c-panel"
					onSubmit={e => {
						e.preventDefault();
						void run(async () => {
							await client.presence("council.mission.start", draft);
							setDraft(null);
							state.reload();
						});
					}}
				>
					<div className="c-field">
						<label htmlFor="c-m-persona">{t("memory.persona")}</label>
						<PersonaSelect
							id="c-m-persona"
							value={draft.personaId}
							onChange={v => setDraft({ ...draft, personaId: v })}
						/>
					</div>
					<div className="c-field">
						<label htmlFor="c-m-goal">{t("missions.goal")}</label>
						<textarea
							id="c-m-goal"
							className="c-textarea"
							value={draft.goal}
							onChange={e => setDraft({ ...draft, goal: e.target.value })}
						/>
					</div>
					<div className="c-grid-2">
						<div className="c-field">
							<label htmlFor="c-m-verify">{t("missions.verify")}</label>
							<input
								id="c-m-verify"
								className="c-input"
								style={{ fontFamily: "var(--c-font-mono)" }}
								value={draft.verify}
								onChange={e => setDraft({ ...draft, verify: e.target.value })}
							/>
						</div>
						<div className="c-field">
							<label htmlFor="c-m-budget">{t("missions.budget")}</label>
							<input
								id="c-m-budget"
								className="c-input"
								type="number"
								min={1000}
								step={1000}
								value={draft.tokenBudget}
								onChange={e => setDraft({ ...draft, tokenBudget: Number(e.target.value) })}
							/>
						</div>
					</div>
					<div className="c-row">
						<span className="c-spacer" />
						<button type="button" className="c-btn" onClick={() => setDraft(null)}>
							{t("common.cancel")}
						</button>
						<button
							type="submit"
							className="c-btn c-btn-primary"
							disabled={!draft.goal.trim() || !draft.verify.trim()}
						>
							{t("missions.start")}
						</button>
					</div>
				</form>
			)}
			<Loadable state={state} empty={t("missions.empty")}>
				{(missions: MissionInfo[]) =>
					missions.map(m => (
						<div key={m.id} className="c-panel">
							<div className="c-row">
								<Avatar persona={personaById(personas, m.personaId)} size={32} />
								<div className="c-spacer">
									<strong>{m.goal}</strong>
									<div className="c-hint" style={{ fontFamily: "var(--c-font-mono)" }}>
										{m.verify}
									</div>
								</div>
								<span
									className="c-kind"
									data-trust={
										m.state === "succeeded"
											? "evidence"
											: m.state === "failed" || m.state === "stalled"
												? "untrusted"
												: undefined
									}
								>
									{t(`missions.state.${m.state}` as StringKey)}
								</span>
								{(m.state === "running" || m.state === "stalled") && (
									<button
										type="button"
										className="c-btn c-btn-sm"
										onClick={() =>
											void run(
												async () => (
													await client.call("council.mission.stop", { missionId: m.id }),
													state.reload()
												),
											)
										}
									>
										<IconStop size={12} /> {t("missions.stop")}
									</button>
								)}
							</div>
							<div style={{ marginTop: 12 }}>
								<div
									className="c-meter"
									role="meter"
									aria-valuemin={0}
									aria-valuemax={m.tokenBudget}
									aria-valuenow={m.tokensUsed}
									aria-label={t("missions.budget")}
								>
									<div
										style={{ width: `${Math.min(100, (m.tokensUsed / Math.max(1, m.tokenBudget)) * 100)}%` }}
									/>
								</div>
								<div className="c-hint" style={{ marginTop: 4 }}>
									{m.tokensUsed.toLocaleString()} / {m.tokenBudget.toLocaleString()} ·{" "}
									{t("missions.runs", { n: m.runs })}
									{m.lastSummary && ` · ${m.lastSummary}`}
								</div>
							</div>
						</div>
					))
				}
			</Loadable>
		</Page>
	);
}

export function SessionsPage(): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const personas = useCouncilState(s => s.personas);
	const state = useDaemon(() => client.call("council.session.list", {}), [client]);
	const [personaId, setPersonaId] = useState(personas[0]?.id ?? "");
	const [joins, setJoins] = useState<
		Array<{ joinId: string; session: JoinableSession; mode: "preview" | "takeover"; personaId: string }>
	>([]);
	const [preview, setPreview] = useState<Record<string, Array<{ at: string; role: string; text: string }>>>({});

	useEffect(() => {
		if (joins.length === 0) return;
		const poll = () => {
			for (const j of joins) {
				void client
					.call("council.session.preview", { joinId: j.joinId, limit: 30 })
					.then(lines => setPreview(p => ({ ...p, [j.joinId]: lines })))
					.catch(() => {});
			}
		};
		poll();
		const timer = setInterval(poll, 2000);
		return () => clearInterval(timer);
	}, [client, joins]);

	return (
		<Page title={t("sessions.title")} lead={t("sessions.lead")} testId="sessions-page">
			<div className="c-row" style={{ marginBottom: 16 }}>
				<label className="c-label" htmlFor="c-s-persona">
					{t("sessions.persona")}
				</label>
				<div style={{ width: 200 }}>
					<PersonaSelect id="c-s-persona" value={personaId} onChange={setPersonaId} />
				</div>
			</div>
			{joins.length > 0 && (
				<>
					<h3>{t("sessions.joined")}</h3>
					{joins.map(j => (
						<div key={j.joinId} className="c-panel">
							<div className="c-row">
								<Avatar persona={personaById(personas, j.personaId)} size={28} />
								<strong className="c-spacer">{j.session.title}</strong>
								<div className="c-segmented" role="radiogroup">
									{(["preview", "takeover"] as const).map(mode => (
										<button
											key={mode}
											type="button"
											role="radio"
											aria-checked={j.mode === mode}
											onClick={() =>
												void run(async () => {
													await client.presence("council.session.takeover", { joinId: j.joinId, mode });
													setJoins(list => list.map(x => (x.joinId === j.joinId ? { ...x, mode } : x)));
												})
											}
										>
											{t(`sessions.${mode}`)}
										</button>
									))}
								</div>
								<button
									type="button"
									className="c-btn c-btn-sm"
									onClick={() =>
										void run(async () => {
											await client.call("council.session.leave", { joinId: j.joinId });
											setJoins(list => list.filter(x => x.joinId !== j.joinId));
										})
									}
								>
									{t("sessions.leave")}
								</button>
							</div>
							{j.mode === "takeover" && <p className="c-hint">{t("sessions.takeoverHint")}</p>}
							<pre
								className="c-card"
								style={{
									fontFamily: "var(--c-font-mono)",
									fontSize: 12,
									maxHeight: 240,
									overflow: "auto",
									whiteSpace: "pre-wrap",
								}}
							>
								{(preview[j.joinId] ?? []).map(l => `[${l.role}] ${l.text}`).join("\n")}
							</pre>
						</div>
					))}
				</>
			)}
			<Loadable state={state} empty={t("sessions.empty")}>
				{sessions => (
					<table className="c-table">
						<tbody>
							{sessions.map(s => (
								<tr key={s.ref}>
									<td>
										<strong>{s.title}</strong>
										<div className="c-hint">
											{s.harness}
											{s.window && ` · ${s.window.class} pid ${s.window.pid}`}
										</div>
									</td>
									<td style={{ textAlign: "right" }}>
										<div className="c-row" style={{ justifyContent: "flex-end" }}>
											{s.routes.map(route => (
												<button
													key={route}
													type="button"
													className="c-btn c-btn-sm"
													disabled={!personaId}
													onClick={() =>
														void run(async () => {
															const { joinId } = await client.presence("council.session.join", {
																personaId,
																sessionRef: s.ref,
																route,
															});
															setJoins(list => [
																...list,
																{ joinId, session: s, mode: "preview", personaId },
															]);
														})
													}
												>
													{t("sessions.join")} · {t(`sessions.route.${route}` as StringKey)}
												</button>
											))}
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</Loadable>
		</Page>
	);
}

const CONTROL_ROWS: Array<{ key: keyof Controls; icon: React.ReactNode }> = [
	{ key: "mute", icon: <IconMic size={18} /> },
	{ key: "deaf", icon: <IconVolumeOff size={18} /> },
	{ key: "blind", icon: <IconScreenOff size={18} /> },
	{ key: "dnd", icon: <IconTimer size={18} /> },
	{ key: "paused", icon: <IconStop size={14} /> },
];

export function ControlsPage(): React.JSX.Element {
	const { store, client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const controls = useCouncilState(s => s.controls);
	const personaControls = useCouncilState(s => s.personaControls);
	const personas = useCouncilState(s => s.personas);
	const install = useCouncilState(s => s.install);
	const status = useCouncilState(s => s.status);
	const [scope, setScope] = useState<"global" | string>("global");

	useEffect(() => {
		for (const p of personas) {
			if (personaControls[p.id]) continue;
			void client
				.call("council.controls.get", { personaId: p.id })
				.then(c => store.set(s => ({ personaControls: { ...s.personaControls, [p.id]: c } })))
				.catch(() => {});
		}
	}, [client, personas, personaControls, store]);

	const current = scope === "global" ? controls : (personaControls[scope] ?? controls);
	const set = (key: keyof Controls, value: boolean) =>
		void store
			.setControl(key, value, scope === "global" ? null : [scope])
			.catch(err => store.toast(errorText(err, t), "error"));

	return (
		<Page title={t("controls.title")} lead={t("controls.lead")} testId="controls-page">
			<div className="c-panel" style={{ borderColor: "var(--c-danger)" }}>
				<div className="c-row">
					<div className="c-spacer">
						<strong>{t("controls.stopAll")}</strong>
						<div className="c-hint">{t("controls.stopAllHint")}</div>
					</div>
					<button
						type="button"
						className="c-btn c-btn-danger"
						data-testid="stop-all"
						onClick={() => void run(() => client.call("council.controls.stopAll", {}))}
					>
						<IconStop size={12} /> {t("controls.stopAll")}
					</button>
				</div>
			</div>
			<div className="c-segmented" role="tablist" style={{ marginBottom: 16, flexWrap: "wrap" }}>
				<button type="button" role="tab" aria-selected={scope === "global"} onClick={() => setScope("global")}>
					{t("controls.global")}
				</button>
				{personas.map(p => (
					<button
						key={p.id}
						type="button"
						role="tab"
						aria-selected={scope === p.id}
						onClick={() => setScope(p.id)}
					>
						{p.name}
					</button>
				))}
			</div>
			<div className="c-panel">
				{CONTROL_ROWS.map(({ key, icon }) => (
					<div
						key={key}
						className="c-row"
						style={{ padding: "10px 0", borderBottom: "1px solid var(--c-border)" }}
					>
						<span aria-hidden="true">{icon}</span>
						<div className="c-spacer">
							<strong>{t(`controls.${key}` as StringKey)}</strong>
							<div className="c-hint">{t(`controls.${key}Hint` as StringKey)}</div>
						</div>
						<Switch
							checked={current[key]}
							label={t(`controls.${key}` as StringKey)}
							onChange={v => set(key, v)}
						/>
					</div>
				))}
			</div>
			<h3>{t("controls.live")}</h3>
			<div className="c-panel">
				<div className="c-row">
					<div className="c-segmented" role="radiogroup" aria-label={t("controls.live")}>
						{(["main", "local"] as Install[]).map(i => (
							<button
								key={i}
								type="button"
								role="radio"
								aria-checked={status?.live ? status.install === i : install === i}
								onClick={() => void run(() => client.presence("council.live.switch", { install: i }))}
							>
								{i === "main" ? t("conn.cloud") : t("conn.local")}
							</button>
						))}
					</div>
					<span className="c-hint">{t("controls.liveHint")}</span>
				</div>
			</div>
		</Page>
	);
}

export function PrivacyPage(): React.JSX.Element {
	const { store, client } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const captured = useDaemon(() => client.call("council.privacy.captured", {}), [client]);
	const settings = useDaemon(() => client.call("council.settings.get", {}), [client]);
	const consents = useDaemon<ConsentRecord[]>(() => client.call("council.consent.list", {}), [client]);
	const personas = useCouncilState(s => s.personas);
	const perception = useCouncilState(s => s.perception);

	const del = (source?: "screen" | "mic" | "all") =>
		void run(async () => {
			const res = await client.call("council.privacy.delete", { source });
			store.toast(t("privacy.deleted", { n: res.deleted }), "success");
			captured.reload();
		});

	return (
		<Page title={t("privacy.title")} lead={t("privacy.lead")} testId="privacy-page">
			<div className="c-panel c-row">
				<IconEye size={18} />
				<span className="c-spacer" data-testid="privacy-capture-state">
					{perception ? (
						<>
							{t("call.seesScreen")}: <b>{perception.screen ? t("common.on") : t("common.off")}</b> ·{" "}
							{t("call.hears")}: <b>{perception.mic ? t("common.on") : t("common.off")}</b>
						</>
					) : (
						t("call.captureUnknown")
					)}
				</span>
				<span className="c-hint">{t("privacy.noEmotion")}</span>
			</div>
			<h3>{t("privacy.captured")}</h3>
			<div className="c-row" style={{ marginBottom: 12, flexWrap: "wrap" }}>
				<button type="button" className="c-btn c-btn-sm" onClick={() => del("screen")}>
					{t("privacy.deleteScreen")}
				</button>
				<button type="button" className="c-btn c-btn-sm" onClick={() => del("mic")}>
					{t("privacy.deleteMic")}
				</button>
				<button
					type="button"
					className="c-btn c-btn-sm c-btn-danger"
					onClick={() => del("all")}
					data-testid="privacy-delete-all"
				>
					{t("privacy.deleteAll")}
				</button>
			</div>
			<Loadable state={captured} empty={t("privacy.empty")}>
				{rows => (
					<table className="c-table" data-testid="privacy-table">
						<thead>
							<tr>
								<th scope="col">{t("privacy.col.when")}</th>
								<th scope="col">{t("privacy.col.source")}</th>
								<th scope="col">{t("privacy.col.window")}</th>
								<th scope="col">{t("privacy.col.state")}</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((r, i) => (
								<tr key={`${r.at}-${i}`}>
									<td style={{ whiteSpace: "nowrap" }}>
										{new Date(r.at).toLocaleString(locale === "ru" ? "ru-RU" : "en-GB", {
											dateStyle: "short",
											timeStyle: "medium",
										})}
									</td>
									<td>{t(`privacy.source.${r.source}` as StringKey)}</td>
									<td>{r.window ?? "—"}</td>
									<td>
										<span className="c-kind" data-trust={r.redacted ? "testimony" : undefined}>
											{r.redacted ? t("privacy.redacted") : t("privacy.kept")}
										</span>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</Loadable>
			<h3>{t("privacy.retention")}</h3>
			<Loadable state={settings} empty="">
				{s => <RetentionEditor settings={s} onSaved={v => settings.set(v)} />}
			</Loadable>
			<h3>{t("privacy.consent")}</h3>
			<Loadable state={consents} empty={t("privacy.empty")}>
				{list => (
					<table className="c-table">
						<tbody>
							{list.map(c => (
								<tr key={c.id}>
									<td>{personaById(personas, c.personaId)?.name ?? c.personaId}</td>
									<td>
										{c.subjectName} · {c.scope}
									</td>
									<td>{c.modalities.join(", ")}</td>
									<td>{c.revokedAt ? t("watch.status.revoked") : t("watch.status.active")}</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</Loadable>
			{client.platform.clearLocalCache && (
				<>
					<h3>{t("privacy.localCache")}</h3>
					<div className="c-panel c-row">
						<span className="c-spacer c-hint">{t("privacy.localCacheHint")}</span>
						<button
							type="button"
							className="c-btn c-btn-sm"
							onClick={() =>
								void run(async () => client.platform.clearLocalCache?.(), t("privacy.cacheCleared"))
							}
						>
							{t("privacy.clearCache")}
						</button>
					</div>
				</>
			)}
		</Page>
	);
}

const RETENTION_CHOICES: Array<number | "forever"> = [7, 30, 90, 365, "forever"];

function RetentionEditor({
	settings,
	onSaved,
}: {
	settings: CouncilSettings;
	onSaved: (s: CouncilSettings) => void;
}): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const label = (v: number | "forever") => (v === "forever" ? t("common.forever") : t("common.days", { n: v }));
	const setRetention = (key: "perceptionDays" | "transcriptsDays", value: number | "forever") => {
		const retention = { ...settings.retention, [key]: value };
		const days = (v: number | "forever") => (v === "forever" ? Number.POSITIVE_INFINITY : v);
		const grows = days(value) > days(settings.retention[key]);
		const params = { settings: { retention } };
		void run(
			async () =>
				onSaved(
					grows
						? await client.presence("council.settings.set", params)
						: await client.call("council.settings.set", params),
				),
			t("common.saved"),
		);
	};
	return (
		<div className="c-panel">
			{(["perceptionDays", "transcriptsDays"] as const).map(key => (
				<div key={key} className="c-row" style={{ padding: "8px 0" }}>
					<span className="c-spacer">
						{key === "perceptionDays" ? t("privacy.retentionPerception") : t("privacy.retentionTranscripts")}
					</span>
					<div className="c-segmented" role="radiogroup" aria-label={key}>
						{RETENTION_CHOICES.map(v => (
							<button
								key={String(v)}
								type="button"
								role="radio"
								aria-checked={settings.retention[key] === v}
								onClick={() => setRetention(key, v)}
							>
								{label(v)}
							</button>
						))}
					</div>
				</div>
			))}
			<span className="c-hint">{t("privacy.retentionHint")}</span>
		</div>
	);
}

const HOTKEYS = ["pushToTalk", "stopAll", "palette", "toggleMic", "toggleScreen"] as const;
const ROLE_STAGES: ModelStage[] = [
	"extract",
	"leak",
	"verdict",
	"verdict2",
	"render",
	"chat",
	"salience",
	"perception",
	"edd",
];

function useMediaDevices(): { inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[]; permission: boolean } {
	const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
	useEffect(() => {
		if (!navigator.mediaDevices?.enumerateDevices) return;
		const refresh = () =>
			void navigator.mediaDevices
				.enumerateDevices()
				.then(setDevices)
				.catch(() => setDevices([]));
		refresh();
		navigator.mediaDevices.addEventListener("devicechange", refresh);
		return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
	}, []);
	return {
		inputs: devices.filter(d => d.kind === "audioinput"),
		outputs: devices.filter(d => d.kind === "audiooutput"),
		permission: devices.some(d => d.label !== ""),
	};
}

function PhonePairing(): React.JSX.Element {
	const { client, store } = useUi();
	const { t, locale } = useI18n();
	const run = useAction();
	const pairRequest = useCouncilState(s => s.pairRequest);
	const revision = useCouncilState(s => s.gatewayRevision);
	const status = useDaemon<GatewayStatus>(() => client.call("council.gateway.status", {}), [client]);
	const devices = useDaemon(() => client.call("council.gateway.devices", {}), [client, revision]);
	const [pairing, setPairing] = useState<{
		pairingId: string;
		qrSvg: string;
		url: string;
		fingerprint: string;
		expiresAt: string;
	} | null>(null);
	const qrUrl = pairing ? `data:image/svg+xml;utf8,${encodeURIComponent(pairing.qrSvg)}` : "";
	const fmt = (iso: string) =>
		new Date(iso).toLocaleString(locale === "ru" ? "ru-RU" : "en-GB", { dateStyle: "short", timeStyle: "short" });
	const confirm = useCallback(
		(approve: boolean) => {
			if (!pairRequest) return;
			void run(async () => {
				await client.presence("council.gateway.pair.confirm", { pairingId: pairRequest.pairingId, approve });
				store.set({ pairRequest: null });
				setPairing(null);
				devices.reload();
			});
		},
		[client, pairRequest, run, store, devices],
	);
	return (
		<div className="c-panel" data-testid="phone-pairing">
			<p className="c-hint" style={{ marginTop: 0 }}>
				{t("settings.phone.lead")}
			</p>
			{status.data && !status.data.running && <p className="c-hint">{t("settings.phone.gatewayOff")}</p>}
			{pairRequest ? (
				<div className="c-card" role="alertdialog" aria-labelledby="c-sas">
					<span id="c-sas">{t("settings.phone.sas", { device: pairRequest.deviceName })}</span>
					<strong style={{ fontSize: 28, letterSpacing: 4, fontVariantNumeric: "tabular-nums" }}>
						{pairRequest.sas}
					</strong>
					<span>{t("settings.phone.sasCheck")}</span>
					<div className="c-row">
						<button type="button" className="c-btn c-btn-primary" onClick={() => confirm(true)}>
							{t("settings.phone.approve")}
						</button>
						<button type="button" className="c-btn" onClick={() => confirm(false)}>
							{t("settings.phone.deny")}
						</button>
					</div>
				</div>
			) : pairing ? (
				<div className="c-row" style={{ alignItems: "flex-start", gap: 20 }}>
					<img
						src={qrUrl}
						alt={t("settings.phone.scan")}
						width={180}
						height={180}
						style={{ background: "#fff", borderRadius: 12, padding: 8 }}
					/>
					<div>
						<strong>{t("settings.phone.scan")}</strong>
						<p className="c-hint" style={{ wordBreak: "break-all" }}>
							{pairing.url}
						</p>
						<p className="c-hint">
							{t("settings.phone.fingerprint")}: {pairing.fingerprint}
						</p>
						<p className="c-hint">{t("settings.phone.expires", { when: fmt(pairing.expiresAt) })}</p>
					</div>
				</div>
			) : (
				<button
					type="button"
					className="c-btn c-btn-primary"
					onClick={() => void run(async () => setPairing(await client.presence("council.gateway.pair.begin", {})))}
				>
					<IconSmartphone size={16} /> {t("settings.phone.pair")}
				</button>
			)}
			<div className="c-card-title" style={{ marginTop: 16 }}>
				{t("settings.phone.devices")}
			</div>
			<Loadable state={devices} empty={t("settings.phone.none")}>
				{list => (
					<table className="c-table">
						<tbody>
							{list.map(d => (
								<tr key={d.id} style={d.revokedAt ? { opacity: 0.55 } : undefined}>
									<td>
										<IconSmartphone size={16} /> {d.name}
									</td>
									<td className="c-hint">
										{d.lastSeenAt
											? t("settings.phone.lastSeen", { when: fmt(d.lastSeenAt) })
											: fmt(d.createdAt)}
									</td>
									<td style={{ textAlign: "right" }}>
										{!d.revokedAt && (
											<button
												type="button"
												className="c-btn c-btn-sm"
												onClick={() =>
													void run(
														async () => (
															await client.call("council.gateway.revoke", { deviceId: d.id }),
															devices.reload()
														),
													)
												}
											>
												{t("settings.phone.revoke")}
											</button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</Loadable>
		</div>
	);
}

function CostMeter(): React.JSX.Element {
	const { client } = useUi();
	const { t } = useI18n();
	const personas = useCouncilState(s => s.personas);
	const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
	const usage = useDaemon(() => client.call("council.usage", { since }), [client, since]);
	return (
		<Loadable state={usage} empty={t("privacy.empty")}>
			{rows => {
				const total = rows.reduce((sum, r) => sum + r.costUsd, 0);
				const max = Math.max(...rows.map(r => r.costUsd), 0.01);
				return (
					<table className="c-table" data-testid="cost-meter">
						<thead>
							<tr>
								<th scope="col">{t("settings.cost.col.persona")}</th>
								<th scope="col">{t("settings.cost.col.runs")}</th>
								<th scope="col">{t("settings.cost.col.tokens")}</th>
								<th scope="col">{t("settings.cost.col.cost")}</th>
							</tr>
						</thead>
						<tbody>
							{rows.map(r => (
								<tr key={`${r.personaId}-${r.install}`}>
									<td>
										{personaById(personas, r.personaId)?.name ?? r.personaId}{" "}
										<span className="c-hint">
											{r.install === "local" ? t("conn.local") : t("conn.cloud")}
										</span>
									</td>
									<td>{r.runs}</td>
									<td>{r.tokens.toLocaleString()}</td>
									<td style={{ minWidth: 160 }}>
										{r.install === "local" ? (
											<span className="c-hint">{t("settings.cost.local")}</span>
										) : (
											<div className="c-row">
												<div className="c-meter" style={{ flex: 1 }}>
													<div style={{ width: `${(r.costUsd / max) * 100}%` }} />
												</div>
												<span>${r.costUsd.toFixed(2)}</span>
											</div>
										)}
									</td>
								</tr>
							))}
							<tr>
								<td colSpan={3}>
									<strong>{t("settings.cost.total")}</strong>
								</td>
								<td>
									<strong>${total.toFixed(2)}</strong>
								</td>
							</tr>
						</tbody>
					</table>
				);
			}}
		</Loadable>
	);
}

export function SettingsPage(): React.JSX.Element {
	const { store, client, themePref, setThemePref } = useUi();
	const { t } = useI18n();
	const run = useAction();
	const status = useCouncilState(s => s.status);
	const install = useCouncilState(s => s.install);
	const settings = useDaemon(() => client.call("council.settings.get", {}), [client]);
	const media = useMediaDevices();
	const save = (patch: Partial<CouncilSettings>) =>
		void run(
			async () => settings.set(await client.call("council.settings.set", { settings: patch })),
			t("common.saved"),
		);

	return (
		<div className="c-page">
			<div className="c-page-inner" data-testid="settings-page">
				<h2>{t("settings.title")}</h2>
				<h3>{t("settings.appearance")}</h3>
				<div className="c-panel">
					<div className="c-row" style={{ padding: "6px 0" }}>
						<span className="c-spacer">{t("settings.theme")}</span>
						<div className="c-segmented" role="radiogroup" aria-label={t("settings.theme")}>
							{(["system", "light", "dark"] as ThemePref[]).map(p => (
								<button
									key={p}
									type="button"
									role="radio"
									aria-checked={themePref === p}
									onClick={() => setThemePref(p)}
									data-testid={`theme-${p}`}
								>
									{t(`settings.theme.${p}`)}
								</button>
							))}
						</div>
					</div>
					<div className="c-row" style={{ padding: "6px 0" }}>
						<span className="c-spacer">{t("settings.language")}</span>
						<LocaleSwitch />
					</div>
				</div>
				<h3>{t("settings.connection")}</h3>
				<div className="c-panel">
					<div className="c-row">
						<span className="c-spacer">{t("settings.install")}</span>
						{client.platform.switchInstall && (
							<div className="c-segmented" role="radiogroup" aria-label={t("settings.install")}>
								{(["main", "local"] as Install[]).map(i => (
									<button
										key={i}
										type="button"
										role="radio"
										aria-checked={install === i}
										onClick={() =>
											void run(async () => {
												const snapshot = await client.platform.switchInstall?.(i);
												if (snapshot)
													store.set({
														install: i,
														personas: snapshot.personas,
														chats: snapshot.chats,
														messages: snapshot.messages,
														fromCache: true,
													});
											})
										}
									>
										{i === "main" ? t("conn.cloud") : t("conn.local")}
									</button>
								))}
							</div>
						)}
					</div>
					{status && (
						<>
							<p className="c-hint">
								{t("settings.version", { version: status.version, protocol: status.protocol })}
							</p>
							<div className="c-row" style={{ flexWrap: "wrap" }}>
								{status.servers.map(s => (
									<span
										key={s.name}
										className="c-kind"
										data-trust={s.ok ? "evidence" : "untrusted"}
										title={s.detail}
									>
										{s.name}: {s.ok ? "ok" : (s.detail ?? "down")}
									</span>
								))}
							</div>
						</>
					)}
				</div>
				<h3>{t("settings.audio")}</h3>
				<Loadable state={settings} empty="">
					{s => (
						<>
							<div className="c-panel">
								{!media.permission && <p className="c-hint">{t("settings.audioPermission")}</p>}
								<div className="c-grid-2">
									<div className="c-field">
										<label htmlFor="c-audio-in">{t("settings.audioIn")}</label>
										<select
											id="c-audio-in"
											className="c-select"
											value={s.audioInputId ?? ""}
											onChange={e => save({ audioInputId: e.target.value || undefined })}
										>
											<option value="">{t("settings.audioDefault")}</option>
											{media.inputs.map(d => (
												<option key={d.deviceId} value={d.deviceId}>
													{d.label || d.deviceId}
												</option>
											))}
										</select>
									</div>
									<div className="c-field">
										<label htmlFor="c-audio-out">{t("settings.audioOut")}</label>
										<select
											id="c-audio-out"
											className="c-select"
											value={s.audioOutputId ?? ""}
											onChange={e => save({ audioOutputId: e.target.value || undefined })}
										>
											<option value="">{t("settings.audioDefault")}</option>
											{media.outputs.map(d => (
												<option key={d.deviceId} value={d.deviceId}>
													{d.label || d.deviceId}
												</option>
											))}
										</select>
									</div>
									<div className="c-field">
										<label htmlFor="c-monitor">{t("settings.monitor")}</label>
										<input
											id="c-monitor"
											className="c-input"
											value={s.monitor ?? ""}
											placeholder="DP-1"
											onChange={e => settings.set({ ...s, monitor: e.target.value })}
											onBlur={e => save({ monitor: e.target.value || undefined })}
										/>
									</div>
									<div className="c-field">
										<label htmlFor="c-dnd">{t("settings.dnd")}</label>
										<input
											id="c-dnd"
											className="c-input"
											value={s.dndSchedule ?? ""}
											placeholder="22:00-08:00"
											onChange={e => settings.set({ ...s, dndSchedule: e.target.value })}
											onBlur={e => save({ dndSchedule: e.target.value || undefined })}
										/>
									</div>
								</div>
							</div>
							<h3>{t("settings.hotkeys")}</h3>
							<div className="c-panel">
								{HOTKEYS.map(key => (
									<div key={key} className="c-row" style={{ padding: "6px 0" }}>
										<label className="c-spacer" htmlFor={`c-hk-${key}`}>
											{t(`settings.hotkey.${key}` as StringKey)}
										</label>
										<input
											id={`c-hk-${key}`}
											className="c-input"
											style={{ width: 220, fontFamily: "var(--c-font-mono)" }}
											value={s.hotkeys[key]}
											onChange={e =>
												settings.set({ ...s, hotkeys: { ...s.hotkeys, [key]: e.target.value } })
											}
											onBlur={() => save({ hotkeys: s.hotkeys })}
										/>
									</div>
								))}
							</div>
							<h3>{t("settings.models")}</h3>
							<div className="c-panel">
								<table className="c-table">
									<thead>
										<tr>
											<th scope="col">role</th>
											<th scope="col">{t("settings.models.main")}</th>
											<th scope="col">{t("settings.models.local")}</th>
										</tr>
									</thead>
									<tbody>
										{ROLE_STAGES.map(stage => (
											<tr key={stage}>
												<td>{stage}</td>
												{(["main", "local"] as const).map(i => (
													<td key={i}>
														<input
															className="c-input"
															aria-label={`${stage} ${i}`}
															disabled={i === "local" && stage === "verdict2"}
															value={s.models[i]?.[stage] ?? ""}
															onChange={e =>
																settings.set({
																	...s,
																	models: {
																		...s.models,
																		[i]: { ...s.models[i], [stage]: e.target.value || undefined },
																	},
																})
															}
															onBlur={() => save({ models: s.models })}
														/>
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							</div>
							<h3>{t("settings.retention")}</h3>
							<RetentionEditor settings={s} onSaved={v => settings.set(v)} />
						</>
					)}
				</Loadable>
				<h3>{t("settings.cost")}</h3>
				<p className="c-hint">{t("settings.cost.lead")}</p>
				<div className="c-panel">
					<CostMeter />
				</div>
				<h3>{t("settings.phone")}</h3>
				<PhonePairing />
			</div>
		</div>
	);
}
