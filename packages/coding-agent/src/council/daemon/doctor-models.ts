/**
 * Model and key health for `omp council doctor`: every council stage is resolved through its fallback chain
 * (explicit selector, then the active preset's role chain) and, with `probe`, answered by a one-word live call, so a
 * provider that refuses (403, revoked credential, quota) shows up here instead of as a dead council.
 */
import * as os from "node:os";
import probePrompt from "../../prompts/council/doctor-probe.md" with { type: "text" };
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import { discoverAuthStorage } from "../../sdk";
import { SecretToolKekProvider, verifyCouncilKeys } from "../crypto";
import { readDecisionDataset } from "../eval/dataset";
import { RegistryCouncilLlm } from "../models";
import type { Install, ModelStage } from "../types";
import type { DoctorCheck } from "./doctor";

/** Stages a verdict cannot run without; the others degrade the council but do not stop it. */
const CRITICAL_STAGES: Partial<Record<ModelStage, true>> = { extract: true, verdict: true, render: true };
const STAGES: readonly ModelStage[] = [
	"extract",
	"leak",
	"verdict",
	"verdict2",
	"render",
	"chat",
	"edd",
	"salience",
	"perception",
];
const PROBE_TIMEOUT_MS = 60_000;

export async function collectModelChecks(install: Install, opts: { probe: boolean }): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const settings = await Settings.init({ cwd: os.homedir() });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	try {
		const registry = new ModelRegistry(authStorage, undefined, { settings });
		await registry.hydrateCredentialScopedModelCaches();
		const llm = new RegistryCouncilLlm({ id: "doctor", models: {} }, install, settings, registry);
		for (const stage of STAGES) {
			const critical = CRITICAL_STAGES[stage] === true;
			const name = `model ${stage}`;
			let chain: string[];
			try {
				chain = llm.candidates(stage).map(c => `${c.model.provider}/${c.model.id}`);
				if (chain.length === 0) llm.resolve(stage);
			} catch (error) {
				checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error), critical });
				continue;
			}
			if (chain.length === 0) {
				const optional = stage === "verdict2" || stage === "salience" || stage === "perception";
				checks.push({
					name,
					ok: optional,
					detail: optional
						? "not configured (optional)"
						: "no model resolves (no explicit selector, no preset role model)",
					critical,
				});
				continue;
			}
			if (!opts.probe) {
				checks.push({ name, ok: true, detail: `chain ${chain.join(" → ")} (not probed)`, critical });
				continue;
			}
			try {
				const out = await llm.complete(stage, {
					system: probePrompt,
					user: "OK",
					maxTokens: 16,
					fast: true,
					signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
				});
				const fallback = (await llm.degraded())?.split("; ").find(r => r.startsWith(`${stage}:`));
				checks.push({
					name,
					ok: true,
					detail: `${out.modelId} answered${fallback ? ` after fallback (${fallback})` : ""}; chain ${chain.join(" → ")}`,
					critical,
				});
			} catch (error) {
				checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error), critical });
			}
		}
	} finally {
		authStorage.close();
	}
	return checks;
}

export async function collectKeyAndDataChecks(keysDir: string): Promise<DoctorCheck[]> {
	const keys = await verifyCouncilKeys(keysDir, new SecretToolKekProvider());
	const checks: DoctorCheck[] = [{ name: "key store", ok: keys.ok, detail: keys.detail, critical: true }];
	try {
		const data = readDecisionDataset();
		checks.push({
			name: "eval dataset",
			ok: data.source === "user",
			detail:
				data.source === "user"
					? `${data.items.length} decisions from ${data.dir}`
					: `no decision dataset in ${data.dir}; eval runs on the bundled synthetic fixture (${data.items.length} items)`,
			critical: false,
		});
	} catch (error) {
		checks.push({
			name: "eval dataset",
			ok: false,
			detail: error instanceof Error ? error.message : String(error),
			critical: false,
		});
	}
	return checks;
}
