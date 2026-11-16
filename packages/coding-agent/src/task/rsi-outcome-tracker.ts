/**
 * Measures the outcome of one agent run for the RSI archive: a run is verified when at least one
 * verification command (tests, type checks, linters, `eval`) succeeded and no tool failure is left
 * unresolved; it is unmeasured when the run executed no verification and had no failures.
 */

const VERIFIABLE_COMMAND_RE =
	/\b(?:pytest|bun\s+(?:test|check)|npm\s+(?:test|run\s+check)|cargo\s+(?:test|check|nextest)|go\s+(?:test|vet)|node\s+--test|python3?\b.*(?:-m\s+(?:pytest|unittest|py_compile)|check|test|gate)|tsc|biome|oxlint|ruff|mypy|shellcheck|bash\s+-n|sh\s+-n)\b/i;

export interface RsiRunOutcome {
	/** `false` when the run produced no evidence either way; such runs must not be credited. */
	observed: boolean;
	verified: boolean;
	verificationPasses: number;
	unresolvedFailures: number;
}

export class RsiTurnOutcomeTracker {
	#verificationPasses = 0;
	readonly #failedTools = new Set<string>();
	readonly #failedChecks = new Set<string>();
	readonly #commands = new Map<string, string>();

	observeToolStart(toolCallId: string, toolName: string, args: unknown): void {
		if (toolName !== "bash" || !args || typeof args !== "object") return;
		const command = (args as { command?: unknown }).command;
		if (typeof command === "string") this.#commands.set(toolCallId, command);
	}

	observeToolEnd(toolCallId: string, toolName: string, isError: boolean): void {
		const command = this.#commands.get(toolCallId) ?? "";
		this.#commands.delete(toolCallId);
		const isCheck = toolName === "eval" || (toolName === "bash" && VERIFIABLE_COMMAND_RE.test(command));
		if (isError) {
			this.#failedTools.add(toolName);
			if (isCheck) this.#failedChecks.add(toolName);
			return;
		}
		if (isCheck) {
			this.#verificationPasses += 1;
			this.#failedChecks.delete(toolName);
			this.#failedTools.delete(toolName);
		} else if (!this.#failedChecks.has(toolName)) {
			this.#failedTools.delete(toolName);
		}
	}

	/** Return the run's outcome and reset for the next run. */
	settle(): RsiRunOutcome {
		const outcome: RsiRunOutcome = {
			observed: this.#verificationPasses > 0 || this.#failedTools.size > 0,
			verified: this.#verificationPasses > 0 && this.#failedTools.size === 0,
			verificationPasses: this.#verificationPasses,
			unresolvedFailures: this.#failedTools.size,
		};
		this.#verificationPasses = 0;
		this.#failedTools.clear();
		this.#failedChecks.clear();
		this.#commands.clear();
		return outcome;
	}
}
