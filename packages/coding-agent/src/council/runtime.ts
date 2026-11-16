/**
 * `createCouncilRuntime` — wires paths, persona registry, consent, keys, memory (daemon-owned
 * Basic Memory child), the verdict engine and the brain for one install.
 */
import * as os from "node:os";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { discoverAuthStorage } from "../sdk";
import { runSearchQuery } from "../web/search";
import { CouncilBrainImpl } from "./brain";
import { FileConsentStore } from "./consent";
import type { CouncilRuntime, CouncilRuntimeOptions, CreateCouncilRuntime } from "./contracts";
import { CouncilKeyStore, SecretToolKekProvider } from "./crypto";
import { runSandboxedPython } from "./deliberation/compute";
import { CouncilVerdictEngine } from "./deliberation/engine";
import { type EvidenceSource, kbEvidenceSource, webEvidenceSource } from "./deliberation/evidence";
import { LeakCache } from "./deliberation/leak";
import { PositionsLedger } from "./deliberation/ledger";
import { sessionOrderingRunner, type VerdictSessionOptions, VerdictSessionPool } from "./deliberation/verdict";
import { MemoryGit } from "./memory/git";
import { kbRecall } from "./memory/kb";
import { CouncilMemoryStore } from "./memory/store";
import {
	type CouncilLlm,
	councilRouteFailure,
	markCouncilRouteFailed,
	RegistryCouncilLlm,
	resolveStageModel,
	type StageCandidate,
	stageCandidates,
} from "./models";
import { councilPath, resolveCouncilPaths } from "./paths";
import { openCouncilBm } from "./sandbox-isolation";
import { FilePersonaRegistry } from "./registry";
import { createSecretScanner } from "./secrets";
import {
	cfgCouncilBmCommand,
	cfgCouncilBmConfigDir,
	cfgCouncilBmProject,
	cfgCouncilBmTimeoutMs,
	cfgCouncilComputeTimeoutMs,
	cfgCouncilEvidenceHardMs,
	cfgCouncilEvidenceQueryTimeoutMs,
	cfgCouncilEvidenceSoftMs,
	cfgCouncilVerdictCacheHours,
	cfgCouncilEvidenceQueriesPerOption,
	cfgCouncilEvidenceResultsPerQuery,
	cfgCouncilKbCommand,
	cfgCouncilMemoryRoot,
} from "./settings";
import type { Install, Persona } from "./types";

function sameFamily(a: Model<Api>, b: Model<Api>): boolean {
	const familyA = a.identity?.family ?? a.provider;
	const familyB = b.identity?.family ?? b.provider;
	return familyA === familyB;
}

/** Evidence sources a persona's tool caps allow (`kb`, `web_search`). */
export function evidenceSourcesFor(
	persona: Pick<Persona, "toolCaps">,
	deps: { kbCommand: string; env?: Record<string, string>; modelRegistry: ModelRegistry },
): EvidenceSource[] {
	const sources: EvidenceSource[] = [];
	if (persona.toolCaps.includes("kb")) {
		sources.push(
			kbEvidenceSource((query, limit, signal) =>
				kbRecall(query, { command: deps.kbCommand, limit, env: deps.env, signal }),
			),
		);
	}
	if (persona.toolCaps.includes("web_search")) {
		sources.push(
			webEvidenceSource(async (query, limit, signal) => {
				const result = await runSearchQuery({ query, limit }, { modelRegistry: deps.modelRegistry, signal });
				if (result.details.error) throw new Error(result.details.error);
				return result.details.response.sources;
			}),
		);
	}
	return sources;
}

export const createCouncilRuntime: CreateCouncilRuntime = async (
	opts: CouncilRuntimeOptions,
): Promise<CouncilRuntime> => {
	const settings = await Settings.init({ cwd: os.homedir() });
	const paths = resolveCouncilPaths({ memoryRoot: cfgCouncilMemoryRoot.get(settings), ...opts.paths });
	// A sandbox's env names its own BM config and project; a runtime on a given root (eval sandbox,
	// `chat --root`) writes only under it - the guard refuses before anything starts.
	const bm = await openCouncilBm({
		paths,
		env: opts.env,
		configured: { configDir: cfgCouncilBmConfigDir.get(settings), project: cfgCouncilBmProject.get(settings) },
		sandboxed: opts.paths?.root !== undefined,
		command: cfgCouncilBmCommand.get(settings),
		timeoutMs: cfgCouncilBmTimeoutMs.get(settings),
	});
	const authStorage = await discoverAuthStorage(undefined, { settings });
	try {
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		await modelRegistry.hydrateCredentialScopedModelCaches();
		const keys = new CouncilKeyStore(paths, new SecretToolKekProvider());
		const consent = new FileConsentStore(paths, keys);
		const personas = new FilePersonaRegistry(paths, { assertAllowed: persona => consent.assertAllowed(persona) });
		const git = new MemoryGit(paths.memoryRoot);
		await git.ensureRepo();
		const memory = new CouncilMemoryStore({ paths, bm, git, crypto: keys, signingKey: await keys.signingKey() });
		const ledger = new PositionsLedger(paths);
		const secrets = createSecretScanner();
		const computeTimeoutMs = cfgCouncilComputeTimeoutMs.get(settings);
		const kbCommand = cfgCouncilKbCommand.get(settings);

		const llms = new Map<string, CouncilLlm>();
		const llmFor = (
			persona: Pick<Persona, "id" | "models"> & Partial<Pick<Persona, "version" | "adapter">>,
			install: Install,
		): CouncilLlm => {
			const key = `${install}\u0000${persona.id}\u0000${persona.version ?? 0}\u0000${JSON.stringify(persona.models)}\u0000${persona.adapter?.sha256 ?? ""}`;
			let llm = llms.get(key);
			if (!llm) {
				llm = new RegistryCouncilLlm(persona, install, settings, modelRegistry, { councilRoot: paths.root });
				llms.set(key, llm);
			}
			return llm;
		};

		const pool = new VerdictSessionPool();
		/**
		 * Verdict sessions in attempt order: the stage's fallback chain with recently failed routes last. verdict2 keeps
		 * only models of another family than the primary verdict model (an independent second opinion) and is off under
		 * local, where every model is the local family.
		 */
		const sessionCandidates = (
			persona: Pick<Persona, "id" | "models">,
			install: Install,
			stage: "verdict" | "verdict2",
		): VerdictSessionOptions[] => {
			if (stage === "verdict2" && install === "local") return [];
			let candidates = stageCandidates(persona, install, stage, settings, modelRegistry);
			if (stage === "verdict2") {
				const primary = resolveStageModel(persona, install, "verdict", settings, modelRegistry);
				if (primary) candidates = candidates.filter(c => !sameFamily(primary.model, c.model));
			}
			const failed = (c: StageCandidate) => councilRouteFailure(`${c.model.provider}/${c.model.id}`) !== undefined;
			return [...candidates.filter(c => !failed(c)), ...candidates.filter(failed)].map(c => ({
				model: c.model,
				modelRegistry,
				cwd: councilPath.verdictCwd(paths),
				computeTimeoutMs,
				thinkingLevel: c.thinkingLevel,
			}));
		};
		const engine = new CouncilVerdictEngine({
			paths,
			memory,
			ledger,
			llmFor,
			orderingRunnerFor: (persona, install, stage, input, trace) => {
				const options = sessionCandidates(persona, install, stage);
				if (options.length === 0) return undefined;
				const runners = options.map(o => ({
					id: `${o.model.provider}/${o.model.id}`,
					run: sessionOrderingRunner(input, o, trace, pool),
				}));
				return async (prompt, ordering, signal) => {
					const failures: string[] = [];
					for (const { id, run } of runners) {
						try {
							return await run(prompt, ordering, signal);
						} catch (error) {
							if (signal.aborted) throw error;
							const message = error instanceof Error ? error.message : String(error);
							markCouncilRouteFailed(id, message);
							failures.push(`${id} failed (${message})`);
						}
					}
					throw new Error(`council ${stage}: every model route failed: ${failures.join("; ")}`);
				};
			},
			// verdict2 starts only after the reply; its sessions are made then, not during the turn.
			prewarm: (persona, install, count) => {
				const options = sessionCandidates(persona, install, "verdict")[0];
				if (options) pool.prewarm(options, count);
			},
			leakCache: new LeakCache(),
			sourcesFor: persona => evidenceSourcesFor(persona, { kbCommand, env: opts.env, modelRegistry }),
			compute: (code, signal) => runSandboxedPython(code, computeTimeoutMs, signal),
			queriesPerOption: cfgCouncilEvidenceQueriesPerOption.get(settings),
			resultsPerQuery: cfgCouncilEvidenceResultsPerQuery.get(settings),
			evidenceBudget: {
				softMs: cfgCouncilEvidenceSoftMs.get(settings),
				hardMs: cfgCouncilEvidenceHardMs.get(settings),
				perQueryMs: cfgCouncilEvidenceQueryTimeoutMs.get(settings),
			},
			verdictCacheMs: cfgCouncilVerdictCacheHours.get(settings) * 3_600_000,
		});
		const brain = new CouncilBrainImpl({ paths, engine, memory, consent, secrets, llmFor });
		// Basic Memory needs seconds to start; begin now so the first turn does not wait for it.
		bm.warm();

		return {
			install: opts.install,
			paths,
			personas,
			consent,
			memory,
			brain,
			verdict: engine,
			crypto: keys,
			secrets,
			llmFor,
			bm: {
				listTools: () => bm.listTools(),
				async call(name, args) {
					const result = await bm.call(name, args);
					return {
						content: result.content.map(c => ({
							type: c.type,
							...("text" in c && typeof c.text === "string" ? { text: c.text } : {}),
						})),
						...(result.isError ? { isError: true } : {}),
					};
				},
			},
			async dispose() {
				// Memory writes of finished turns get the longest grace; sessions and the BM child must just stop.
				await settleWithin("finishing memory writes", brain.flush(), 60_000);
				await settleWithin("closing verdict sessions", pool.dispose(), 15_000);
				await settleWithin("stopping Basic Memory", bm.close(), 10_000);
				authStorage.close();
			},
		};
	} catch (err) {
		await bm.close();
		authStorage.close();
		throw err;
	}
};

/**
 * One disposal stage, bounded: a stage that does not settle in time is named on stderr (the journal, for the daemon)
 * and left behind, so shutdown and the CLI's exit never wait on it indefinitely.
 */
async function settleWithin(stage: string, work: Promise<unknown>, ms: number): Promise<void> {
	const { promise: late, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(true), ms);
	const timedOut = await Promise.race([
		work.then(
			() => false,
			() => false,
		),
		late,
	]);
	clearTimeout(timer);
	if (timedOut) process.stderr.write(`council: ${stage} did not finish within ${ms / 1000} s; continuing shutdown\n`);
}
