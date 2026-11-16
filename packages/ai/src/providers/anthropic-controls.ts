/**
 * Anthropic request-control planning: the mid-conversation tool and effort
 * controls earlier requests recorded, and the snapshot native compaction
 * freezes from them. Pure data planning with no transport, so compaction
 * policy loads it without initializing the provider.
 */
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { mapEffortToAnthropicAdaptiveEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import type {
	AnthropicCompactionPayload,
	AnthropicOutputEffort,
	AnthropicRequestControls,
	AnthropicRetainedControls,
	AnthropicToolChange,
	Context,
	DeveloperMessage,
	Message,
	Model,
	ProviderPayload,
	Tool,
} from "../types";

/**
 * Whether a persisted compaction summary replays as a native `compaction`
 * block: only the provider that produced it may replay it, and only on a
 * request whose endpoint supports compaction (the caller decides that with
 * `supportsAnthropicCompaction`); every other model reads the text.
 */
export function isReplayableAnthropicCompaction(
	payload: ProviderPayload | undefined,
	model: Model<"anthropic-messages">,
): payload is AnthropicCompactionPayload {
	return payload?.type === "anthropicCompaction" && payload.provider === model.provider && payload.content.length > 0;
}

/** Which persisted compaction summaries a request replays as native blocks. */
export interface AnthropicCompactionReplay {
	model: Model<"anthropic-messages">;
	/** Replay persisted legacy threshold blocks (encrypted content) too. */
	legacy: boolean;
}

/**
 * Whether `payload` goes on the wire as a `compaction` block under `replay`:
 * replayable for the model, and carrying a signature or (when legacy replay is
 * on) the legacy ciphertext. Anything else is sent as the summary's text.
 */
export function replaysAnthropicCompactionBlock(
	payload: ProviderPayload | undefined,
	replay: AnthropicCompactionReplay,
): payload is AnthropicCompactionPayload {
	return (
		isReplayableAnthropicCompaction(payload, replay.model) &&
		(payload.signature !== undefined || (replay.legacy && payload.encryptedContent !== undefined))
	);
}

/**
 * Marks a developer message synthesized from {@link AnthropicRequestControls}
 * records. `convertAnthropicMessages` renders it as a bare
 * mid-conversation `role: "system"` control. Object spread copies symbol keys,
 * so the marker survives `transformMessages`.
 */
const ANTHROPIC_CONTROL = Symbol("anthropicControl");

/** One control message: tool changes (removals first) and an optional per-message effort. */
export type AnthropicControlSpec = { toolChanges: AnthropicToolChange[]; effort?: AnthropicOutputEffort };

type AnthropicControlCarrier = object & { [ANTHROPIC_CONTROL]?: AnthropicControlSpec };

/**
 * An assistant message in `context.messages` whose request declared controls.
 * `live` when it still sits at the index it was written at: the history before
 * it is the one its request sent.
 */
export type AnthropicControlRecord = { index: number; live: boolean; controls: AnthropicRequestControls };

/** A control to splice in before `context.messages[index]`. */
type AnthropicControlInsert = { index: number; spec: AnthropicControlSpec };

type AnthropicToolControls = NonNullable<AnthropicRequestControls["tools"]>;
type AnthropicEffortControls = NonNullable<AnthropicRequestControls["effort"]>;

/** Runtime-only plan for a native compaction snapshot; Context spreads retain it across folds. */
export const ANTHROPIC_COMPACTION_CONTROLS = Symbol("anthropicCompactionControls");
export interface AnthropicCompactionControls {
	readonly tools: Tool[] | undefined;
	readonly toolRecord: AnthropicToolControls | undefined;
	readonly topLevelEffort: AnthropicOutputEffort | undefined;
	readonly hasEffortHistory: boolean;
	/** Controls live requests sent inside the retained tail, persisted with the summary. */
	readonly retained: AnthropicRetainedControls | undefined;
}
export type AnthropicCompactionContext = Context & {
	[ANTHROPIC_COMPACTION_CONTROLS]?: AnthropicCompactionControls;
};

/** Compacted effort controls are gone; only markers in this exact remaining prefix change its head effort. */
export function preparedCompactionEffort(
	context: Context,
	controls: AnthropicCompactionControls,
): AnthropicOutputEffort | undefined {
	let effort = controls.topLevelEffort;
	for (const message of context.messages) {
		effort = anthropicControlOf(message)?.effort ?? effort;
	}
	return effort;
}

/** The control a synthesized control marker carries; `undefined` for every other message. */
export function anthropicControlOf(message: { readonly role: string }): AnthropicControlSpec | undefined {
	const carrier: AnthropicControlCarrier = message;
	return message.role === "developer" ? carrier[ANTHROPIC_CONTROL] : undefined;
}

/**
 * The latest natively replayed summary carrying its retained tail's controls.
 * Text replay carries neither the signed roster nor its retained-control plan.
 */
function retainedControlsIn(
	messages: readonly Message[],
	replay: AnthropicCompactionReplay | undefined,
): { start: number; controls: AnthropicRetainedControls } | undefined {
	if (!replay) return undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "user") continue;
		const payload = message.providerPayload;
		if (replaysAnthropicCompactionBlock(payload, replay) && payload.retainedControls) {
			return { start: index + 1, controls: payload.retainedControls };
		}
	}
	return undefined;
}

/** Collect recorded request controls; each planner applies its native-replay gate. */
export function collectAnthropicControlRecords(messages: readonly Message[]): AnthropicControlRecord[] {
	const records: AnthropicControlRecord[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role === "assistant" && message.requestControls) {
			records.push({
				index,
				live: message.requestControls.messageIndex === index,
				controls: message.requestControls,
			});
		}
	}
	return records;
}

/**
 * Slot for an effort control of the request whose response lands at `end`:
 * before the turn's user message, where Anthropic applies it to that
 * response, or at `end` when the request continues a tool loop. It never
 * lands between a `tool_use` and its `tool_result`, where `transformMessages`
 * would flush synthetic aborted results; a mid-turn change therefore takes
 * effect from the next step.
 *
 * A summary replayed as a `compaction` block is never a slot: the block must
 * open the request, so nothing may precede it. A response opened by the block
 * (no real user turn between them) takes the change from its next step. A
 * summary sent as text is an ordinary user turn.
 */
function anthropicEffortInsertIndex(
	messages: readonly Message[],
	end: number,
	compactionReplay: AnthropicCompactionReplay | undefined,
): number {
	for (let i = end - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") return end;
		if (message?.role !== "user") continue;
		if (!compactionReplay || !replaysAnthropicCompactionBlock(message.providerPayload, compactionReplay)) return i;
		let next = end;
		if (messages[next]?.role === "assistant") next++;
		while (messages[next]?.role === "toolResult") next++;
		return next;
	}
	return end;
}

/** `tool_removal`s (in `previous` order) then `tool_addition`s (in `next` order), limited to `declared`. */
function diffAnthropicActiveTools(
	previous: readonly string[],
	next: readonly string[],
	declared: ReadonlySet<string>,
): AnthropicToolChange[] {
	const previousSet = new Set(previous);
	const nextSet = new Set(next);
	const changes: AnthropicToolChange[] = [];
	for (const name of previous) {
		if (!nextSet.has(name) && declared.has(name)) changes.push({ type: "tool_removal", name });
	}
	for (const name of next) {
		if (!previousSet.has(name) && declared.has(name)) changes.push({ type: "tool_addition", name });
	}
	return changes;
}

/**
 * Keep top-level `tools` byte-stable across a conversation. The declared list
 * is the latest record's, minus names with no definition in `tools` or
 * `inactiveTools`, plus newly active tools appended with `defer_loading`.
 * Every recorded active-set change is replayed as a control before the
 * response of the request that made it; the change this request makes goes
 * at the tail. Records at a different index than they were written at are
 * rewritten history: they keep the declaration but emit no controls, so the
 * net change from the declared baseline lands at the first live position.
 * A compaction summary's retained tail replays the controls live requests
 * sent there; the chain continues from the tools active after it, which the
 * block's `tool_changes` and those controls restore. `inForce` is the active
 * set before this request's own change.
 * Without `ownChange` (an on-demand compaction request, which ends inside the
 * conversation) the tail control is left out: there it would sit between the
 * summarized prefix and the retained turns, where live requests never sent
 * it, and invalidate their signed thinking. The next live turn sends it.
 */
export function planAnthropicToolControls(
	context: Context,
	records: readonly AnthropicControlRecord[],
	enabled: boolean,
	ownChange: boolean,
	compactionReplay: AnthropicCompactionReplay | undefined,
): {
	tools: Tool[] | undefined;
	inserts: AnthropicControlInsert[];
	record: AnthropicToolControls | undefined;
	inForce: string[] | undefined;
} {
	if (!enabled || !context.tools) return { tools: context.tools, inserts: [], record: undefined, inForce: undefined };
	const definitions = new Map<string, Tool>();
	for (const tool of context.tools) definitions.set(tool.name, tool);
	for (const tool of context.inactiveTools ?? []) {
		if (!definitions.has(tool.name)) definitions.set(tool.name, tool);
	}
	const activeNames = context.tools.map(tool => tool.name);

	const toolRecords: { index: number; live: boolean; tools: AnthropicToolControls }[] = [];
	for (const record of records) {
		if (record.controls.tools) {
			toolRecords.push({ index: record.index, live: record.live, tools: record.controls.tools });
		}
	}
	const inserts: AnthropicControlInsert[] = [];
	let inForce: string[] | undefined;
	let declared = activeNames;
	const deferred = new Set<string>();
	const latest = toolRecords.at(-1);
	if (latest) {
		// A declared name without a definition cannot be re-sent: accepted cache miss (e.g. after a resume).
		declared = latest.tools.declared.filter(name => definitions.has(name));
		const declaredSet = new Set(declared);
		for (const name of latest.tools.deferred) {
			if (declaredSet.has(name)) deferred.add(name);
		}
		for (const name of activeNames) {
			if (declaredSet.has(name)) continue;
			declared.push(name);
			declaredSet.add(name);
			deferred.add(name);
		}
		// The API rejects a declaration whose tools are all deferred (a tool-less
		// conversation gaining tools, or a resume that kept none of the loaded
		// ones), so load them all and let the controls below replay availability.
		if (declared.every(name => deferred.has(name))) deferred.clear();
		// The chain starts from what the top-level declaration makes active, so a
		// rewritten history converges on the current roster instead of trusting a
		// record whose earlier controls were summarized away.
		let previous = declared.filter(name => !deferred.has(name));
		const retained = retainedControlsIn(context.messages, compactionReplay);
		if (retained) {
			for (const { offset, toolChanges } of retained.controls.inserts) {
				if (toolChanges.length > 0) inserts.push({ index: retained.start + offset, spec: { toolChanges } });
			}
			previous = retained.controls.active ?? previous;
		}
		const retainedEnd = retained ? retained.start + retained.controls.length : -1;
		for (const record of toolRecords) {
			if (!record.live) continue;
			// Native tail controls were already replayed above, even if replacing
			// one message by one summary happened to leave recorded indices equal.
			if (retained && record.index >= retained.start && record.index < retainedEnd) continue;
			const toolChanges = diffAnthropicActiveTools(previous, record.tools.active, declaredSet);
			if (toolChanges.length > 0) inserts.push({ index: record.index, spec: { toolChanges } });
			previous = record.tools.active;
		}
		inForce = previous;
		const toolChanges = ownChange ? diffAnthropicActiveTools(previous, activeNames, declaredSet) : [];
		if (toolChanges.length > 0) inserts.push({ index: context.messages.length, spec: { toolChanges } });
	}

	const tools: Tool[] = [];
	for (const name of declared) {
		const tool = definitions.get(name);
		if (tool) tools.push(deferred.has(name) ? { ...tool, deferLoading: true } : tool);
	}
	return {
		tools,
		inserts,
		record: {
			declared: tools.map(tool => tool.name),
			deferred: tools.filter(tool => tool.deferLoading === true).map(tool => tool.name),
			active: activeNames,
		},
		inForce,
	};
}

/**
 * Keep top-level `output_config.effort` byte-stable across a conversation and
 * replay every recorded change as a per-message effort control. An omitted
 * effort means the API's per-model default, which a per-message control cannot
 * restore, so a request without an explicit effort keeps the level in force.
 * Records at a different index than they were written at are rewritten history:
 * they keep the top-level effort but emit no controls, so the net change lands
 * at the first live position. A compaction summary's retained tail replays
 * the effort controls live requests sent there; turns after the summary run
 * at the top-level effort until one of them sets a level. Without `ownChange`
 * (an on-demand compaction request) `current` is not applied: the request
 * runs at the effort in force.
 */
export function planAnthropicEffortControls(
	current: AnthropicOutputEffort | undefined,
	messages: readonly Message[],
	records: readonly AnthropicControlRecord[],
	enabled: boolean,
	compactionReplay: AnthropicCompactionReplay | undefined,
	ownChange: boolean,
): {
	topLevel: AnthropicOutputEffort | undefined;
	inserts: AnthropicControlInsert[];
	record: AnthropicEffortControls | undefined;
} {
	if (!enabled) return { topLevel: current, inserts: [], record: undefined };
	const effortRecords: { index: number; live: boolean; effort: AnthropicEffortControls }[] = [];
	for (const record of records) {
		if (record.controls.effort) {
			effortRecords.push({ index: record.index, live: record.live, effort: record.controls.effort });
		}
	}
	const latest = effortRecords.at(-1);
	if (!latest) {
		return { topLevel: current, inserts: [], record: { topLevel: current ?? null, tail: current ?? null } };
	}
	const topLevel = latest.effort.topLevel ?? undefined;
	const inserts: AnthropicControlInsert[] = [];
	let tail = topLevel;
	const retained = retainedControlsIn(messages, compactionReplay);
	if (retained) {
		for (const { offset, effort } of retained.controls.inserts) {
			if (effort === undefined) continue;
			inserts.push({ index: retained.start + offset, spec: { toolChanges: [], effort } });
			tail = effort;
		}
	}
	const retainedEnd = retained ? retained.start + retained.controls.length : -1;
	for (const record of effortRecords) {
		if (!record.live) continue;
		if (retained && record.index >= retained.start && record.index < retainedEnd) continue;
		const recorded = record.effort.tail;
		if (recorded !== null && recorded !== tail) {
			inserts.push({
				index: anthropicEffortInsertIndex(messages, record.index, compactionReplay),
				spec: { toolChanges: [], effort: recorded },
			});
		}
		tail = recorded ?? tail;
	}
	if (ownChange && current !== undefined && current !== tail) {
		inserts.push({
			index: anthropicEffortInsertIndex(messages, messages.length, compactionReplay),
			spec: { toolChanges: [], effort: current },
		});
		tail = current;
	}
	return { topLevel, inserts, record: { topLevel: topLevel ?? null, tail: tail ?? null } };
}

/**
 * The effort whose thinking allowance an on-demand compaction request over
 * `messages` gets. It sends no effort change of its own, so once an earlier
 * request recorded an effort, the one it left in force applies, even when
 * `requested` differs or is off. When that request named none, the API's
 * per-model default applies, which is not known here: the request gets the
 * largest effort's allowance (`max_tokens` is a cap, not spend). Without a
 * recorded effort the request sets its own.
 */
export function resolveAnthropicCompactionEffort(
	model: Model<"anthropic-messages">,
	context: Context,
	requested: Effort | undefined,
): Effort | undefined {
	if (model.compat.supportsPerMessageEffort !== true) return requested;
	const { messages } = context;
	const prepared = (context as AnthropicCompactionContext)[ANTHROPIC_COMPACTION_CONTROLS];
	const records = prepared ? undefined : collectAnthropicControlRecords(messages);
	if (!(prepared ? prepared.hasEffortHistory : records?.some(record => record.controls.effort))) return requested;
	const inForce = prepared
		? preparedCompactionEffort(context, prepared)
		: planAnthropicEffortControls(undefined, messages, records!, true, { model, legacy: false }, false).record?.tail;
	if (!inForce) return requested && (model.thinking?.efforts.at(-1) ?? requested);
	if (requested && mapEffortToAnthropicAdaptiveEffort(model, requested) === inForce) return requested;
	return (
		model.thinking?.efforts?.findLast(effort => mapEffortToAnthropicAdaptiveEffort(model, effort) === inForce) ??
		requested
	);
}

/**
 * Whether effort controls earlier requests left in `messages` rule out
 * `thinking: {type: "disabled"}`: Anthropic rejects a per-message effort
 * control with thinking off, and `disabled` above `high` effort. Both stay in
 * force across a thinking toggle, so such a request falls back to the
 * adaptive-only off path (lowest effort) instead of a 400. A prepared
 * compaction snapshot already carries its controls as markers, and its
 * records no longer sit at their recorded indices.
 */
export function effortControlsBlockDisabledThinking(
	model: Model<"anthropic-messages">,
	messages: readonly Message[],
	records: readonly AnthropicControlRecord[],
	prepared: AnthropicCompactionControls | undefined,
	compactionReplay: AnthropicCompactionReplay | undefined,
): boolean {
	if (model.compat.supportsPerMessageEffort !== true) return false;
	if (prepared) {
		return (
			prepared.hasEffortHistory &&
			(prepared.topLevelEffort === "xhigh" ||
				prepared.topLevelEffort === "max" ||
				messages.some(message => anthropicControlOf(message)?.effort !== undefined))
		);
	}
	const plan = planAnthropicEffortControls(undefined, messages, records, true, compactionReplay, false);
	return plan.inserts.length > 0 || plan.topLevel === "xhigh" || plan.topLevel === "max";
}

/**
 * Splice control markers into `messages`. Inserts sharing an index come from
 * one request and merge into one control: tool changes first, then the effort.
 */
export function insertAnthropicControlMarkers(
	messages: Message[],
	inserts: readonly AnthropicControlInsert[],
): Message[] {
	if (inserts.length === 0) return messages;
	const merged = new Map<number, AnthropicControlSpec>();
	for (const { index, spec } of inserts) {
		const existing = merged.get(index);
		if (!existing) {
			merged.set(index, { ...spec, toolChanges: [...spec.toolChanges] });
			continue;
		}
		existing.toolChanges.push(...spec.toolChanges);
		if (spec.effort !== undefined) existing.effort = spec.effort;
	}
	const result = messages.slice();
	for (const [index, spec] of [...merged].sort((a, b) => b[0] - a[0])) {
		const marker: DeveloperMessage & AnthropicControlCarrier = {
			role: "developer",
			content: [],
			attribution: "agent",
			timestamp: messages[index - 1]?.timestamp ?? 0,
		};
		marker[ANTHROPIC_CONTROL] = spec;
		result.splice(index, 0, marker);
	}
	return result;
}

/**
 * Freeze the live prefix's tool declaration and effort head, and materialize
 * historical controls before compaction slices it. Replanning a later fold
 * from shifted assistant indices loses those controls; a user-only final fold
 * has no assistant record at all. The returned Context is for native
 * compaction only and must be spread, not reconstructed, when replacing messages.
 *
 * `retained` is the converted tail the request leaves out. Its records fix
 * the declaration and effort head live requests sent, and a control that a
 * kept turn's request placed at or before the cut (before its user turn, or
 * before the kept head itself) ends the summarized prefix, as the live request
 * sent it. Omitting it would skip a message between the summary and the kept
 * turns and invalidate their thinking. Controls inside the tail stay there:
 * the snapshot's `retained` controls carry them, with the tools active after
 * the tail, for the summary to replay on later requests.
 */
export function prepareAnthropicCompactionContext(
	model: Model<"anthropic-messages">,
	context: Context,
	requested: Effort | undefined,
	retained: readonly Message[],
): Context {
	const end = context.messages.length;
	const snapshot = retained.length > 0 ? { ...context, messages: [...context.messages, ...retained] } : context;
	const records = collectAnthropicControlRecords(snapshot.messages);
	const toolPlan = planAnthropicToolControls(
		snapshot,
		records,
		model.compat.supportsMidConversationToolChanges === true,
		false,
		{ model, legacy: false },
	);
	const requestedEffort = requested ? mapEffortToAnthropicAdaptiveEffort(model, requested) : undefined;
	const effortPlan = planAnthropicEffortControls(
		requestedEffort === "adaptive" ? undefined : requestedEffort,
		snapshot.messages,
		records,
		model.compat.supportsPerMessageEffort === true,
		{ model, legacy: false },
		false,
	);
	const inserts = [...toolPlan.inserts, ...effortPlan.inserts];
	const prefixInserts = inserts.filter(insert => insert.index <= end);
	const retainedInserts = inserts
		.filter(insert => insert.index > end)
		.map(({ index, spec }) => ({ offset: index - end, ...spec }));
	const prepared: AnthropicCompactionContext = {
		...context,
		messages: insertAnthropicControlMarkers(context.messages, prefixInserts),
		[ANTHROPIC_COMPACTION_CONTROLS]: {
			tools: toolPlan.tools,
			toolRecord: toolPlan.record,
			topLevelEffort: effortPlan.topLevel,
			hasEffortHistory:
				model.compat.supportsPerMessageEffort === true && records.some(record => record.controls.effort),
			// Even an effort-only tail with no inserts must not re-plan a
			// summarized effort when replacing one message leaves indices equal.
			retained:
				retained.length > 0 &&
				(retainedInserts.length > 0 ||
					toolPlan.inForce ||
					(model.compat.supportsPerMessageEffort === true && records.some(record => record.controls.effort)))
					? {
							length: retained.length,
							inserts: retainedInserts,
							...(toolPlan.inForce ? { active: toolPlan.inForce } : {}),
						}
					: undefined,
		},
	};
	return prepared;
}
