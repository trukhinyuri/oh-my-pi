/**
 * Isolated persona runs (spec §6): every scheduled run is a fresh `omp --mode rpc`
 * session (missions keep one session per mission so their goal can resume) in its
 * own `systemd-run --user --scope` unit with a hard `RuntimeMaxSec` deadline and
 * cgroup accounting. The persona's soul is appended to the system prompt; the
 * run never sees other personas' state.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { RpcClient } from "../../modes/rpc/rpc-client";
import { resolveCliEntryCmd } from "../../subprocess/worker-client";
import { BUILTIN_TOOL_NAMES } from "../../tools/builtin-names";
import type { Install, Persona } from "../types";

export type RunKind = "routine" | "mission" | "checkin" | "dream" | "inbox" | "handoff" | "test";

export interface RunRequest {
	runId: string;
	persona: Persona;
	install: Install;
	kind: RunKind;
	prompt: string;
	deadlineMs: number;
	/** Mission runs: create (fresh) or resume the session's goal. */
	goal?: { objective: string; tokenBudget: number; fresh: boolean; sessionDir: string };
}

export interface RunResult {
	ok: boolean;
	text: string;
	tokens: number;
	costUsd: number;
	error?: string;
	timedOut?: boolean;
	goal?: { status: string; tokensUsed: number } | null;
	toolCalls: number;
}

export interface RunBackend {
	run(req: RunRequest, signal: AbortSignal): Promise<RunResult>;
}

export interface RpcRunBackendOptions {
	sessionsDir: string;
	/** Overlay config enabling goal continuation over RPC. */
	overlayConfig: string;
	appendPrompt: (persona: Persona, kind: RunKind) => string;
	/** Run outside systemd (tests, hosts without a user manager). */
	noScope?: boolean;
	env?: Record<string, string>;
}

const RUN_OVERLAY = "goal:\n  continuationModes:\n    - interactive\n    - rpc\n";

export function ensureRunOverlay(file: string): string {
	if (!fs.existsSync(file)) {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.writeFileSync(file, RUN_OVERLAY, { mode: 0o600 });
	}
	return file;
}

/** Unit names are DNS-label-like; run ids are UUIDs so this stays unique. */
export function scopeUnitName(req: Pick<RunRequest, "runId" | "kind">): string {
	return `omp-council-${req.kind}-${req.runId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;
}

export function scopeCommand(req: Pick<RunRequest, "runId" | "kind" | "deadlineMs">, argv: string[]): string[] {
	const seconds = Math.max(30, Math.ceil(req.deadlineMs / 1000));
	return [
		"systemd-run",
		"--user",
		"--scope",
		"--quiet",
		"--collect",
		`--unit=${scopeUnitName(req)}`,
		"-p",
		`RuntimeMaxSec=${seconds}`,
		"-p",
		"MemoryAccounting=yes",
		"-p",
		"CPUAccounting=yes",
		...argv,
	];
}

/**
 * Persona tool caps are council capabilities (`compute`, `kb`, `memory`, `web_search`), not omp tool
 * names; `--tools` rejects any name it does not know and the run dies before its first turn. Each cap
 * maps to the built-in tools that provide it in a background run; a cap that already is a built-in
 * tool name passes through; anything else grants nothing.
 */
const CAP_TOOLS: Record<string, readonly string[]> = {
	compute: ["eval"],
	kb: ["read", "grep", "glob"],
	memory: ["read", "grep", "glob"],
	web_search: ["web_search"],
};

const BUILTIN_TOOLS = new Set<string>(BUILTIN_TOOL_NAMES);

/** The tool flags of a run for a persona's caps: none (every tool) only when the persona names no caps. */
export function runToolArgs(toolCaps: readonly string[]): string[] {
	if (toolCaps.length === 0) return [];
	const tools = new Set<string>();
	const dropped: string[] = [];
	for (const cap of toolCaps) {
		const mapped = Object.hasOwn(CAP_TOOLS, cap) ? CAP_TOOLS[cap] : BUILTIN_TOOLS.has(cap) ? [cap] : [];
		if (mapped.length === 0) dropped.push(cap);
		for (const tool of mapped) tools.add(tool);
	}
	if (dropped.length > 0) logger.warn("council run: tool caps without a tool", { dropped });
	return tools.size > 0 ? ["--tools", [...tools].join(",")] : ["--no-tools"];
}

export class RpcRunBackend implements RunBackend {
	readonly #o: RpcRunBackendOptions;

	constructor(opts: RpcRunBackendOptions) {
		this.#o = opts;
	}

	async run(req: RunRequest, signal: AbortSignal): Promise<RunResult> {
		const sessionDir = req.goal?.sessionDir ?? path.join(this.#o.sessionsDir, req.persona.id, req.kind, req.runId);
		fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
		const model = req.persona.models[req.install]?.render;
		const args = [
			"--config",
			this.#o.overlayConfig,
			"--append-system-prompt",
			this.#o.appendPrompt(req.persona, req.kind),
		];
		if (req.goal && !req.goal.fresh) args.push("--continue");
		args.push(...runToolArgs(req.persona.toolCaps));
		const entry = resolveCliEntryCmd();
		const client = new RpcClient({
			command: rpcArgs => (this.#o.noScope ? [...entry, ...rpcArgs] : scopeCommand(req, [...entry, ...rpcArgs])),
			cwd: sessionDir,
			sessionDir,
			...(model ? { model } : {}),
			args,
			env: {
				...this.#o.env,
				OMP_COUNCIL_PERSONA: req.persona.id,
				OMP_COUNCIL_RUN_ID: req.runId,
				OMP_COUNCIL_RUN_KIND: req.kind,
				// The reply is relayed to other personas and to chat: it stays in the
				// stored form, redaction placeholders included.
				OMP_RPC_KEEP_PLACEHOLDERS: "1",
			},
		});
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(req.deadlineMs)]);
		const onAbort = () => void client.abort().catch(() => {});
		deadline.addEventListener("abort", onAbort, { once: true });
		let toolCalls = 0;
		try {
			await client.start();
			client.onEvent(event => {
				if (event.type === "tool_execution_start") toolCalls++;
			});
			let goal: RunResult["goal"] = null;
			if (req.goal) {
				if (req.goal.fresh) {
					await client.goal("drop");
					await client.goal("create", { objective: req.goal.objective, tokenBudget: req.goal.tokenBudget });
				} else {
					await client.goal("resume");
				}
				await client.waitForSettled(req.deadlineMs);
				const state = await client.goal("get");
				goal = state.goal ? { status: state.goal.status, tokensUsed: state.goal.tokensUsed } : null;
			} else {
				await client.promptAndWait(req.prompt, undefined, req.deadlineMs);
				await client.waitForSettled(req.deadlineMs);
			}
			const [text, stats] = await Promise.all([client.getLastAssistantText(), client.getSessionStats()]);
			return { ok: true, text: text ?? "", tokens: stats.tokens.total, costUsd: stats.cost, goal, toolCalls };
		} catch (error) {
			const timedOut = deadline.aborted && !signal.aborted;
			return {
				ok: false,
				text: "",
				tokens: 0,
				costUsd: 0,
				error: timedOut ? `run exceeded its ${Math.round(req.deadlineMs / 1000)} s deadline` : String(error),
				timedOut,
				toolCalls,
			};
		} finally {
			deadline.removeEventListener("abort", onAbort);
			await client.stop().catch(() => {});
		}
	}
}
