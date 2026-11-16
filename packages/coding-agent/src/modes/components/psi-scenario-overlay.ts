import { type Component, matchesKey, truncateToWidth } from "@oh-my-pi/pi-tui";
import { theme } from "@oh-my-pi/pi-tui/theme";
import {
	describePsiOutcome,
	type PsiEvidenceUpdateSpec,
	type PsiForesightReport,
	type PsiInterventionSpec,
	type PsiNodeV1,
	updatePsiScenarioBeliefsSync,
} from "../../task/psi-foresight-engine";

export interface PsiScenarioOverlayCallbacks {
	/** Called after the operator changes an observation (`Space`) or an intervention (`w`). */
	onUpdateBeliefs?: (
		report: PsiForesightReport,
		updates: readonly PsiEvidenceUpdateSpec[],
		interventions?: readonly PsiInterventionSpec[],
	) => PsiForesightReport | Promise<PsiForesightReport> | void;
	/** Called when the operator presses `g` to dispatch grounding probes. */
	onGather?: (report: PsiForesightReport) => void | Promise<void>;
	/** Called when the operator presses `c` twice in a row to commit the scenario plan to Multitask execution. */
	onCommit?: (report: PsiForesightReport) => void | Promise<void>;
	/** Called when the operator presses `Escape` or `q` to close the overlay. */
	onClose?: (report: PsiForesightReport) => void;
	/** Optional repaint hook for async updates. */
	onRequestRender?: () => void;
}

function formatPct(prob: number): string {
	return `${(Math.max(0, Math.min(1, prob)) * 100).toFixed(1)}%`;
}

/**
 * Interactive TUI overlay for a Ψ scenario report.
 *
 * `Space` cycles an observation on the selected node (none → X=1 → X=0 → none; Bayes conditioning),
 * `w` cycles an intervention (none → do(X=1) → do(X=0) → none). Every change recomputes the report
 * exactly. Probabilities are shown only for fully grounded queries.
 */
export class PsiScenarioOverlay implements Component {
	#report: PsiForesightReport;
	#callbacks: PsiScenarioOverlayCallbacks;
	#selectedNodeIndex = 0;
	/** First `c` arms the commit; only a second `c` starts execution. Any other key disarms it. */
	#commitArmed = false;

	constructor(report: PsiForesightReport, callbacks: PsiScenarioOverlayCallbacks = {}) {
		this.#report = report;
		this.#callbacks = callbacks;
	}

	getReport(): PsiForesightReport {
		return this.#report;
	}

	setReport(report: PsiForesightReport): void {
		this.#report = report;
		if (this.#selectedNodeIndex >= report.scenario.nodes.length) {
			this.#selectedNodeIndex = Math.max(0, report.scenario.nodes.length - 1);
		}
	}

	getSelectedNodeIndex(): number {
		return this.#selectedNodeIndex;
	}

	getSelectedNode(): PsiNodeV1 | undefined {
		return this.#report.scenario.nodes[this.#selectedNodeIndex];
	}

	invalidate(): void {
		// Stateless line rendering; no cached layout to drop.
	}

	handleInput(data: string): void {
		const nodeCount = this.#report.scenario.nodes.length;
		// Starting execution from a forecast view is consequential: a stray Enter or a single key must not do it.
		if (data === "c" || data === "C") {
			if (this.#commitArmed) {
				this.#commitArmed = false;
				void this.#callbacks.onCommit?.(this.#report);
			} else {
				this.#commitArmed = true;
				this.#callbacks.onRequestRender?.();
			}
			return;
		}
		if (this.#commitArmed) {
			this.#commitArmed = false;
			this.#callbacks.onRequestRender?.();
		}
		if (matchesKey(data, "up") || data === "\x1b[A" || data === "k") {
			if (nodeCount > 0) {
				this.#selectedNodeIndex = (this.#selectedNodeIndex - 1 + nodeCount) % nodeCount;
				this.#callbacks.onRequestRender?.();
			}
			return;
		}
		if (matchesKey(data, "down") || data === "\x1b[B" || data === "j") {
			if (nodeCount > 0) {
				this.#selectedNodeIndex = (this.#selectedNodeIndex + 1) % nodeCount;
				this.#callbacks.onRequestRender?.();
			}
			return;
		}
		if (data === " " || matchesKey(data, "space")) {
			const node = this.getSelectedNode();
			if (!node) return;
			const current = this.#report.scenario.evidence.find(e => e.node === node.id)?.value;
			const update: PsiEvidenceUpdateSpec =
				current === undefined
					? { nodeId: node.id, updateKind: "hard_observation", observedState: 1 }
					: current === 1
						? { nodeId: node.id, updateKind: "hard_observation", observedState: 0 }
						: { nodeId: node.id, updateKind: "retract" };
			this.#applyBeliefUpdate([update], this.#interventions());
			return;
		}
		if (data === "w" || data === "W") {
			const node = this.getSelectedNode();
			if (!node) return;
			const others = this.#interventions().filter(iv => iv.nodeId !== node.id);
			const current = this.#report.scenario.interventions.find(iv => iv.node === node.id)?.value;
			const next: PsiInterventionSpec[] =
				current === undefined
					? [...others, { nodeId: node.id, doValue: 1 }]
					: current === 1
						? [...others, { nodeId: node.id, doValue: 0 }]
						: others;
			this.#applyBeliefUpdate([], next);
			return;
		}
		if (data === "g" || data === "G") {
			void this.#callbacks.onGather?.(this.#report);
			return;
		}
		if (data === "\r" || data === "\n" || matchesKey(data, "enter")) {
			return;
		}
		if (data === "\x1b" || data === "q" || data === "Q" || matchesKey(data, "escape")) {
			this.#callbacks.onClose?.(this.#report);
		}
	}

	#interventions(): PsiInterventionSpec[] {
		return this.#report.scenario.interventions.map(iv => ({ nodeId: iv.node, doValue: iv.value }));
	}

	#applyBeliefUpdate(updates: readonly PsiEvidenceUpdateSpec[], interventions: readonly PsiInterventionSpec[]): void {
		const syncUpdated = updatePsiScenarioBeliefsSync(this.#report, updates, interventions);
		this.#report = syncUpdated;
		if (this.#callbacks.onUpdateBeliefs) {
			const maybePromise = this.#callbacks.onUpdateBeliefs(syncUpdated, updates, interventions);
			if (maybePromise && typeof (maybePromise as Promise<PsiForesightReport>).then === "function") {
				void (maybePromise as Promise<PsiForesightReport>).then(resolved => {
					if (resolved) {
						this.#report = resolved;
						this.#callbacks.onRequestRender?.();
					}
				});
			} else if (maybePromise && typeof maybePromise === "object" && "scenarioId" in maybePromise) {
				this.#report = maybePromise;
			}
		}
		this.#callbacks.onRequestRender?.();
	}

	render(width: number): string[] {
		const safeWidth = Math.max(48, width);
		const innerWidth = Math.max(1, safeWidth - 4);
		const r = this.#report;
		const lines: string[] = [];

		const pushRow = (text: string) => {
			lines.push(`│ ${truncateToWidth(text, innerWidth).padEnd(innerWidth, " ")} │`);
		};
		const pushDivider = () => {
			lines.push(`├${"─".repeat(safeWidth - 2)}┤`);
		};

		const statusBadge =
			r.status === "ok"
				? theme.fg("success", "OK")
				: r.status === "insufficient_evidence"
					? theme.fg("warning", "INSUFFICIENT EVIDENCE")
					: theme.fg("error", "ERROR");
		const headerTitle = `─ Ψ PSI FORESIGHT ENGINE · Mode: ${r.queryMode.toUpperCase()} · Status: ${r.status.toUpperCase()} `;
		lines.push(`╭${truncateToWidth(headerTitle, safeWidth - 2).padEnd(safeWidth - 2, "─")}╮`);

		pushRow(`Query: ${r.queryText}`);
		pushRow(`${statusBadge} │ ${describePsiOutcome(r)}`);
		if (r.decision) {
			pushRow(
				`Best action: ${r.decision.best ? theme.bold(r.decision.best) : "none (EU ranges overlap)"} │ ${r.decision.actions
					.map(a => `${a.name}: EU ${a.eu_point.toFixed(2)} [${a.eu_lo.toFixed(2)}, ${a.eu_hi.toFixed(2)}]`)
					.join(" │ ")}`,
			);
		}

		pushDivider();
		pushRow(theme.bold("NODES (↑/↓ select, Space observe X=1/X=0/clear, w do(X=1)/do(X=0)/clear)"));
		r.scenario.nodes.forEach((node, i) => {
			const isSelected = i === this.#selectedNodeIndex;
			const cursor = isSelected ? theme.fg("accent", "▸") : " ";
			const observed = r.scenario.evidence.find(e => e.node === node.id);
			const intervened = r.scenario.interventions.find(iv => iv.node === node.id);
			const statusTag = intervened
				? theme.fg("warning", `do(${intervened.value})`)
				: observed
					? theme.fg("accent", `[observed ${observed.value}]`)
					: "";
			const marginal = r.nodeMarginals[node.id];
			const prob = marginal
				? `P=${formatPct(marginal.point)}${marginal.lo === marginal.hi ? "" : ` [${formatPct(marginal.lo)}, ${formatPct(marginal.hi)}]`}`
				: "P=unknown";
			const rowText = `${cursor} [${node.id}] ${node.label ?? node.id} (${node.kind}) · ${prob} ${statusTag}`;
			pushRow(isSelected ? theme.bold(rowText) : rowText);
		});

		if (r.topEventChains.length > 0) {
			pushDivider();
			pushRow(theme.bold("MOST PROBABLE JOINT CONFIGURATIONS (exact enumeration)"));
			for (const chain of r.topEventChains.slice(0, 3)) {
				pushRow(`  [${chain.rank}] ${chain.labels.join(" · ")} · ${formatPct(chain.probability.point)}`);
			}
		}

		if (r.sensitivity.length > 0) {
			pushDivider();
			pushRow(theme.bold("ONE-WAY SENSITIVITY (interval endpoints, exact)"));
			for (const sens of r.sensitivity.slice(0, 3)) {
				pushRow(`  ${sens.param}: ${formatPct(sens.atLo)} → ${formatPct(sens.atHi)}`);
			}
		}

		pushDivider();
		const cp = r.criticalPath;
		pushRow(theme.bold("MAKESPAN"));
		if (cp.status === "ok") {
			pushRow(
				`  MC antithetic (${cp.rolloutCount.toLocaleString()} rollouts): d50 ${cp.makespanD50.toFixed(1)}s │ P90 ${cp.makespanP90.toFixed(1)}s │ CVaR95 ${cp.makespanCVaR95.toFixed(1)}s │ critical: ${cp.criticalNodeIds.join(" → ") || "none"}`,
			);
		} else {
			pushRow(`  unknown — ${cp.reason}`);
		}

		if (r.groundingProbes.length > 0) {
			pushDivider();
			pushRow(theme.bold("GROUNDING PROBES (g to dispatch)"));
			for (const p of r.groundingProbes.slice(0, 3)) {
				pushRow(`  · ${p.target} (${p.recommendedAgent}): ${p.claimText}`);
			}
		}

		pushDivider();
		pushRow(
			theme.fg(
				"dim",
				this.#commitArmed
					? "Press c again to start Multitask execution of this plan · any other key cancels"
					: "[↑/↓/j/k] Select Node  [Space] Observe  [w] What-If do(X)  [g] Gather Probes  [c c] Commit->MT  [Esc/q] Close",
			),
		);
		lines.push(`╰${"─".repeat(safeWidth - 2)}╯`);
		return lines;
	}
}
