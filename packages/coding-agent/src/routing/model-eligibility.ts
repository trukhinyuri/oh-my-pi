import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts, resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { MODEL_KINDS, modelKind, type Model, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";

export type ModelEligibilityEffort = Effort | "off";
const EFFORTS: readonly ModelEligibilityEffort[] = ["off", ...THINKING_EFFORTS];
const EMPTY_EFFORTS: readonly ModelEligibilityEffort[] = Object.freeze([]);

/** Receipt for the complete AA source from which this immutable policy was generated. */
export interface AaSnapshotProvenance {
	id: string;
	fetchedAt: number;
	sourceUrl: string;
	rawSha256: string;
	rawArtifact: string;
	methodology: string;
	/** A reference score does not certify the subscription route's serving profile. */
	referenceLabel: string;
	/** Disclosed mismatch, not a rejection: the operator may use AA as a reference. */
	configurationMismatchLabel?: string;
}
export interface ModelPresetEffortMetrics {
	intelligenceIndex: number;
	outputTokensPerSecond?: number;
	timeToFirstTokenSeconds?: number;
	intelligenceIndexTimePerTaskSeconds?: number;
	/** Measured AA API reference cost per task, not a subscription charge. */
	intelligenceIndexCostPerTaskUsd?: number;
	inputUsdPerMillion?: number;
	outputUsdPerMillion?: number;
	aaSlug: string;
	referenceLabel?: string;
	configurationMismatch?: string;
}
export interface AaEffortBinding extends ModelPresetEffortMetrics {
	aaModelId: string;
	aaEffort: ModelEligibilityEffort | "fixed";
	/** Expected normalized request identity. Omit only when catalog routing is authoritative. */
	wireModelId?: string;
	wireEffort?: string;
	thinkingBudget?: number;
}
export interface ModelEligibilitySpecialist {
	selector: string;
	kind: Exclude<ModelKind, "chat">;
	roles: readonly string[];
}
/** User-approved unscored cyber route; access must be observed before publishing the policy. */
export interface ModelEligibilityCyberException {
	selector: string;
	role: "cyber";
	kind: "chat";
	efforts: readonly Effort[];
	approvalSource: string;
	accessSource: string;
	accessVerifiedAt: number;
}
/** Scores are evidence, not overrides. Unknown models and efforts are excluded. */
export interface ModelEligibilityPolicy {
	version: 1;
	minimumExclusive: 50;
	snapshot: AaSnapshotProvenance;
	models: Record<string, Partial<Record<ModelEligibilityEffort, AaEffortBinding>>>;
	specialists?: readonly ModelEligibilitySpecialist[];
	cyberException?: ModelEligibilityCyberException;
}
export interface ModelPresetRequestDescriptor {
	model: Model;
	/** Concrete local control regime AFTER mandatory/default/off normalization. */
	effort: ModelEligibilityEffort | undefined;
	role?: string;
	wireModelId?: string;
	wireEffort?: string;
	thinkingBudget?: number;
	serverSideFallback?: boolean;
}

function record(raw: unknown, label: string): Record<string, unknown> {
	if (!isRecord(raw)) throw new Error(`${label} must be a mapping`);
	return raw;
}
function keys(raw: Record<string, unknown>, allowed: readonly string[], label: string): void {
	for (const key of Object.keys(raw)) if (!allowed.includes(key)) throw new Error(`Unknown ${label}.${key}`);
}
function text(raw: unknown, label: string): string {
	if (typeof raw !== "string" || raw.trim() === "") throw new Error(`${label} must be a non-empty string`);
	return raw;
}
function selector(raw: unknown, label: string): string {
	const value = text(raw, label);
	if (!/^[\w.-]+\/[^\s*]+$/.test(value)) throw new Error(`${label} must be an exact provider/model selector`);
	return value;
}
export function parseAaSnapshotProvenance(raw: unknown): AaSnapshotProvenance {
	const value = record(raw, "AA snapshot");
	keys(
		value,
		[
			"id",
			"fetchedAt",
			"sourceUrl",
			"rawSha256",
			"rawArtifact",
			"methodology",
			"referenceLabel",
			"configurationMismatchLabel",
		],
		"AA snapshot",
	);
	if (typeof value.fetchedAt !== "number" || !Number.isSafeInteger(value.fetchedAt) || value.fetchedAt <= 0)
		throw new Error("AA snapshot.fetchedAt must be the positive acquisition timestamp");
	const hash = text(value.rawSha256, "AA snapshot.rawSha256");
	if (!/^[a-f\d]{64}$/i.test(hash)) throw new Error("AA snapshot.rawSha256 must be SHA-256");
	const sourceUrl = text(value.sourceUrl, "AA snapshot.sourceUrl");
	const url = new URL(sourceUrl);
	if (
		url.protocol !== "https:" ||
		(url.hostname !== "artificialanalysis.ai" && !url.hostname.endsWith(".artificialanalysis.ai"))
	)
		throw new Error("AA snapshot.sourceUrl must name Artificial Analysis over HTTPS");
	return Object.freeze({
		id: text(value.id, "AA snapshot.id"),
		fetchedAt: value.fetchedAt,
		sourceUrl,
		rawSha256: hash,
		rawArtifact: text(value.rawArtifact, "AA snapshot.rawArtifact"),
		methodology: text(value.methodology, "AA snapshot.methodology"),
		referenceLabel: text(value.referenceLabel, "AA snapshot.referenceLabel"),
		...(value.configurationMismatchLabel !== undefined
			? {
					configurationMismatchLabel: text(
						value.configurationMismatchLabel,
						"AA snapshot.configurationMismatchLabel",
					),
				}
			: {}),
	});
}

export function parseModelEligibilityPolicy(raw: unknown): ModelEligibilityPolicy {
	const value = record(raw, "aaIntelligence");
	keys(
		value,
		["version", "minimumExclusive", "snapshot", "models", "specialists", "cyberException"],
		"aaIntelligence",
	);
	if (value.version !== 1 || value.minimumExclusive !== 50)
		throw new Error("aaIntelligence requires version 1 and minimumExclusive 50");
	const models: ModelEligibilityPolicy["models"] = Object.create(null);
	for (const [id, rawEfforts] of Object.entries(record(value.models, "aaIntelligence.models"))) {
		selector(id, "aaIntelligence model");
		const efforts: Partial<Record<ModelEligibilityEffort, AaEffortBinding>> = Object.create(null);
		for (const [effort, rawBinding] of Object.entries(record(rawEfforts, id))) {
			if (!EFFORTS.includes(effort as ModelEligibilityEffort))
				throw new Error(`Unknown concrete effort ${id}:${effort}`);
			const binding = record(rawBinding, `${id}:${effort}`);
			keys(
				binding,
				[
					"aaModelId",
					"aaSlug",
					"aaEffort",
					"intelligenceIndex",
					"wireModelId",
					"wireEffort",
					"thinkingBudget",
					"outputTokensPerSecond",
					"timeToFirstTokenSeconds",
					"intelligenceIndexTimePerTaskSeconds",
					"intelligenceIndexCostPerTaskUsd",
					"inputUsdPerMillion",
					"outputUsdPerMillion",
				],
				`${id}:${effort}`,
			);
			if (typeof binding.intelligenceIndex !== "number" || !Number.isFinite(binding.intelligenceIndex))
				throw new Error(`Missing finite AA intelligence for ${id}:${effort}`);
			if (binding.aaEffort !== "fixed" && !EFFORTS.includes(binding.aaEffort as ModelEligibilityEffort))
				throw new Error(`Missing exact AA effort for ${id}:${effort}`);
			if (binding.aaEffort !== "fixed" && binding.aaEffort !== effort && binding.wireEffort === undefined)
				throw new Error(`AA effort alias ${id}:${effort} requires an explicit wireEffort binding`);
			const parsed: AaEffortBinding = {
				aaModelId: text(binding.aaModelId, "aaModelId"),
				aaSlug: text(binding.aaSlug, "aaSlug"),
				aaEffort: binding.aaEffort as AaEffortBinding["aaEffort"],
				intelligenceIndex: binding.intelligenceIndex,
			};
			for (const key of ["wireModelId", "wireEffort"] as const) {
				if (binding[key] !== undefined) parsed[key] = text(binding[key], key);
			}
			for (const key of [
				"thinkingBudget",
				"outputTokensPerSecond",
				"timeToFirstTokenSeconds",
				"intelligenceIndexTimePerTaskSeconds",
				"intelligenceIndexCostPerTaskUsd",
				"inputUsdPerMillion",
				"outputUsdPerMillion",
			] as const) {
				const number = binding[key];
				if (number === undefined) continue;
				if (
					typeof number !== "number" ||
					!Number.isFinite(number) ||
					number < 0 ||
					(key === "outputTokensPerSecond" && number === 0)
				)
					throw new Error(`Invalid ${key} for ${id}:${effort}`);
				parsed[key] = number;
			}
			efforts[effort as ModelEligibilityEffort] = Object.freeze(parsed);
		}
		models[id] = Object.freeze(efforts);
	}
	const specialists: ModelEligibilitySpecialist[] = [];
	if (value.specialists !== undefined) {
		if (!Array.isArray(value.specialists)) throw new Error("aaIntelligence.specialists must be an array");
		for (const rawSpecialist of value.specialists) {
			const item = record(rawSpecialist, "AA specialist");
			keys(item, ["selector", "kind", "roles"], "AA specialist");
			if (item.kind === "chat" || !MODEL_KINDS.includes(item.kind as ModelKind))
				throw new Error("AA specialist requires an explicit non-chat kind");
			if (
				!Array.isArray(item.roles) ||
				item.roles.length === 0 ||
				!item.roles.every(role => typeof role === "string" && /^[\w.-]+$/.test(role))
			)
				throw new Error("AA specialist requires exact role names");
			specialists.push(
				Object.freeze({
					selector: selector(item.selector, "AA specialist.selector"),
					kind: item.kind as ModelEligibilitySpecialist["kind"],
					roles: Object.freeze([...new Set(item.roles)]),
				}),
			);
		}
	}
	let cyberException: ModelEligibilityCyberException | undefined;
	if (value.cyberException !== undefined) {
		const item = record(value.cyberException, "AA cyber exception");
		keys(
			item,
			["selector", "role", "kind", "efforts", "approvalSource", "accessSource", "accessVerifiedAt"],
			"AA cyber exception",
		);
		if (item.role !== "cyber" || item.kind !== "chat") throw new Error("Unscored chat exception is cyber-only");
		if (
			!Array.isArray(item.efforts) ||
			item.efforts.length === 0 ||
			!item.efforts.every(effort => THINKING_EFFORTS.includes(effort as Effort))
		)
			throw new Error("AA cyber exception requires concrete supported efforts");
		if (
			typeof item.accessVerifiedAt !== "number" ||
			!Number.isSafeInteger(item.accessVerifiedAt) ||
			item.accessVerifiedAt <= 0
		)
			throw new Error("AA cyber exception requires observed access provenance");
		cyberException = Object.freeze({
			selector: selector(item.selector, "AA cyber exception.selector"),
			role: "cyber",
			kind: "chat",
			efforts: Object.freeze([...new Set(item.efforts as Effort[])]),
			approvalSource: text(item.approvalSource, "AA cyber exception.approvalSource"),
			accessSource: text(item.accessSource, "AA cyber exception.accessSource"),
			accessVerifiedAt: item.accessVerifiedAt,
		});
	}
	return Object.freeze({
		version: 1,
		minimumExclusive: 50,
		snapshot: parseAaSnapshotProvenance(value.snapshot),
		models: Object.freeze(models),
		...(specialists.length ? { specialists: Object.freeze(specialists) } : {}),
		...(cyberException ? { cyberException } : {}),
	});
}

/** Compiled once per captured policy, never changes capability metadata or provider inventory. */
export class ModelEligibilityIndex {
	readonly policy: ModelEligibilityPolicy;
	readonly #byModel = new WeakMap<Model, readonly ModelEligibilityEffort[]>();
	readonly #cyberByModel = new WeakMap<Model, readonly ModelEligibilityEffort[]>();
	readonly #metrics = new WeakMap<AaEffortBinding, AaEffortBinding>();
	readonly #ceilingRank: number;
	readonly #floorRank: number;
	constructor(policy: ModelEligibilityPolicy, ceiling?: Effort, floor?: Effort) {
		this.policy = policy;
		this.#ceilingRank = ceiling === undefined ? THINKING_EFFORTS.length : THINKING_EFFORTS.indexOf(ceiling);
		this.#floorRank = floor === undefined ? 0 : THINKING_EFFORTS.indexOf(floor);
	}
	isSpecialist(model: Model, role?: string): boolean {
		const kind = modelKind(model);
		if (kind === "chat") return false;
		const id = `${model.provider}/${model.id}`;
		return (
			this.policy.specialists?.some(
				item => item.selector === id && item.kind === kind && (role === undefined || item.roles.includes(role)),
			) ?? false
		);
	}
	isCyberException(model: Model, role?: string): boolean {
		const exception = this.policy.cyberException;
		return (
			exception !== undefined &&
			role === exception.role &&
			modelKind(model) === exception.kind &&
			`${model.provider}/${model.id}` === exception.selector
		);
	}
	efforts(model: Model, role?: string): readonly ModelEligibilityEffort[] {
		if (this.isCyberException(model, role)) {
			const cached = this.#cyberByModel.get(model);
			if (cached) return cached;
			const efforts = Object.freeze(
				this.policy.cyberException!.efforts.filter(
					effort =>
						supports(model, effort) &&
						THINKING_EFFORTS.indexOf(effort) <= this.#ceilingRank &&
						THINKING_EFFORTS.indexOf(effort) >= this.#floorRank,
				),
			);
			this.#cyberByModel.set(model, efforts);
			return efforts;
		}
		if (modelKind(model) !== "chat" && modelKind(model) !== "tiny")
			return this.isSpecialist(model, role) ? SPECIALIST_EFFORTS : EMPTY_EFFORTS;
		if (this.isSpecialist(model, role)) return SPECIALIST_EFFORTS;
		const cached = this.#byModel.get(model);
		if (cached) return cached;
		const bindings = this.policy.models[`${model.provider}/${model.id}`];
		if (!bindings) return EMPTY_EFFORTS;
		const result: ModelEligibilityEffort[] = [];
		for (const effort of EFFORTS) {
			if (
				effort !== "off" &&
				(THINKING_EFFORTS.indexOf(effort) > this.#ceilingRank || THINKING_EFFORTS.indexOf(effort) < this.#floorRank)
			)
				continue;
			const binding = bindings[effort];
			if (
				!binding ||
				!Number.isFinite(binding.intelligenceIndex) ||
				binding.intelligenceIndex <= this.policy.minimumExclusive ||
				!supports(model, effort)
			)
				continue;
			// A token budget is not evidence of equivalence to an AA named effort.
			// Budget transports need an attested upstream tier, checked again after normalization.
			if (model.thinking?.mode === "budget" && binding.wireEffort === undefined) continue;
			const expectedWireId = resolveWireModelId(model, effort === "off" ? undefined : effort);
			if (binding.wireModelId !== undefined && binding.wireModelId !== expectedWireId) continue;
			result.push(effort);
		}
		const frozen = Object.freeze(result);
		this.#byModel.set(model, frozen);
		return frozen;
	}
	metrics(model: Model, effort: ModelEligibilityEffort, role?: string): AaEffortBinding | undefined {
		if (
			this.isSpecialist(model, role) ||
			this.isCyberException(model, role) ||
			!this.efforts(model, role).includes(effort)
		)
			return undefined;
		const binding = this.policy.models[`${model.provider}/${model.id}`]?.[effort];
		if (!binding) return undefined;
		const cached = this.#metrics.get(binding);
		if (cached) return cached;
		const metrics = Object.freeze({
			...binding,
			referenceLabel: this.policy.snapshot.referenceLabel,
			...(this.policy.snapshot.configurationMismatchLabel
				? { configurationMismatch: this.policy.snapshot.configurationMismatchLabel }
				: {}),
		});
		this.#metrics.set(binding, metrics);
		return metrics;
	}
	assertEffort(model: Model, effort: ModelEligibilityEffort, role?: string): void {
		if (!this.efforts(model, role).includes(effort))
			throw new Error(
				`AA intelligence policy denies ${model.provider}/${model.id}:${effort}: exact qualifying evidence is unavailable (${this.policy.snapshot.id})`,
			);
	}
	assertRequest(target: ModelPresetRequestDescriptor): void {
		const { model, role, effort } = target;
		if (this.isSpecialist(model, role)) {
			if (role === undefined) throw new Error("AA specialist request requires its explicit role");
			return;
		}
		if (target.wireModelId === undefined)
			throw new Error("AA request guard requires the normalized wire model identity");
		if (this.isCyberException(model, role)) {
			if (effort === undefined) throw new Error("Cyber exception requires a concrete effort");
			this.assertEffort(model, effort, role);
			if (target.wireModelId !== resolveWireModelId(model, effort === "off" ? undefined : effort))
				throw new Error("Cyber exception rejects a different wire model");
			return;
		}
		if (effort === undefined)
			throw new Error(
				`AA intelligence policy requires a resolved concrete effort for ${model.provider}/${model.id}`,
			);
		this.assertEffort(model, effort, role);
		const binding = this.metrics(model, effort, role)!;
		const expectedWireId = binding.wireModelId ?? resolveWireModelId(model, effort === "off" ? undefined : effort);
		if (target.wireModelId !== expectedWireId)
			throw new Error("AA intelligence policy rejects a different wire model");
		if (binding.wireEffort !== undefined && target.wireEffort !== binding.wireEffort)
			throw new Error("AA intelligence policy rejects a different wire effort");
		if (binding.thinkingBudget !== undefined && target.thinkingBudget !== binding.thinkingBudget)
			throw new Error("AA intelligence policy rejects a different thinking budget");
	}
}
const SPECIALIST_EFFORTS: readonly ModelEligibilityEffort[] = Object.freeze(["off"]);
function supports(model: Model, effort: ModelEligibilityEffort): boolean {
	if (effort === "off") return !model.thinking?.requiresEffort || model.thinking.suppressWhenOff === true;
	if (!model.reasoning) return false;
	return getSupportedEfforts(model).includes(effort);
}
