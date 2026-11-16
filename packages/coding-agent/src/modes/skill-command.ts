import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import {
	buildUserSkillInvocationPrompt,
	getSkillSlashCommandName,
	type ParsedSkillInvocation,
	parseSkillInvocations,
	type Skill,
	type SkillInvocationResolver,
	type UserSkillPromptBuilder,
} from "../extensibility/skills";
import type { PromptTemplate } from "../config/prompt-templates";
import type { SkillsSettings } from "../extensibility/settings";
import type { ExtensionRunner } from "../extensibility/extensions";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { FileSlashCommand } from "../extensibility/slash-commands";
import { type CustomMessage, SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "../session/messages";
import { lookupBuiltinSlashCommand } from "../slash-commands/builtin-registry";
import type { InteractiveModeContext } from "./types";

type SkillCommandHost = Pick<
	InteractiveModeContext,
	| "skillCommands"
	| "showError"
	| "showWarning"
	| "isKnownSlashCommand"
	| "renderOptimisticSkillMessage"
	| "clearOptimisticSkillMessage"
	| "optimisticSkillMessagePending"
	| "restoreDroppedPrompt"
> & {
	session: Pick<InteractiveModeContext["session"], "promptCustomMessage" | "isStreaming"> &
		Partial<Pick<InteractiveModeContext["session"], "skillsSettings" | "promptTemplates">> &
		UserSkillPromptBuilder;
};

type SkillPromptMessage = Pick<
	CustomMessage<SkillPromptDetails>,
	"customType" | "content" | "display" | "details" | "attribution"
> & {
	customType: typeof SKILL_PROMPT_MESSAGE_TYPE;
	content: string | (TextContent | ImageContent)[];
	display: true;
	details: SkillPromptDetails;
	attribution: "user";
};

type SkillPromptOptions = {
	streamingBehavior: "steer" | "followUp";
	queueChipText: string;
};

interface InvokeSkillCommandOptions {
	propagateErrors?: boolean;
	queueOnly?: boolean;
	images?: ImageContent[];
	imageLinks?: (string | undefined)[];
	/**
	 * Paint the built row before the awaited dispatch so a slow preflight (memory
	 * recall, `before_agent_start` hooks, auto-thinking, pre-prompt compaction)
	 * does not leave the submission invisible (issue #8895).
	 */
	optimistic?: boolean;
	/** With `queueOnly`: called with the messages the skill prompt pushed onto a queue (see `PromptOptions.onPromptQueued`). */
	onPromptQueued?: (queued: readonly AgentMessage[]) => void;
	/**
	 * Without `queueOnly`: prompts that must run after the skill, in order (see `PromptOptions.followUps`).
	 * If the skill fails before reaching the session, it goes back to the editor with them as one list.
	 */
	followUps?: string[];
}

/** Built custom-message payload and delivery options for a `/skill:` command. */
export interface BuiltSkillCommandPrompt {
	message: SkillPromptMessage;
	options: SkillPromptOptions;
	/** `/skill:<name>` tokens that named no registered skill and stayed in the text. */
	unknown: string[];
}

/**
 * Interactive registry lookups: registered `/skill:` commands, and bare aliases unless a slash
 * command or prompt template owns the name.
 */
function interactiveSkillResolver(ctx: SkillCommandHost): SkillInvocationResolver {
	return {
		isSkill: name => ctx.skillCommands.has(getSkillSlashCommandName({ name })),
		isCommand:
			ctx.session.skillsSettings?.bareSlashAlias === false
				? undefined
				: name =>
						ctx.isKnownSlashCommand(`/${name}`) ||
						(ctx.session.promptTemplates?.some(template => template.name === name) ?? false),
	};
}

/** Return true when `text` invokes at least one registered skill (`/skill:<name>` or a bare alias). */
export function isKnownSkillCommand(ctx: SkillCommandHost, text: string): boolean {
	return parseSkillInvocations(text, interactiveSkillResolver(ctx)) !== undefined;
}

/** Build one user-attributed custom message loading every registered skill `text` invokes. */
export async function buildSkillCommandPrompt(
	ctx: SkillCommandHost,
	text: string,
	streamingBehavior: "steer" | "followUp",
	images?: ImageContent[],
): Promise<BuiltSkillCommandPrompt | undefined> {
	const parsed = parseSkillInvocations(text, interactiveSkillResolver(ctx));
	if (!parsed) return undefined;
	const skills = parsed.names.map(name => ctx.skillCommands.get(getSkillSlashCommandName({ name }))!);

	const built = await buildUserSkillInvocationPrompt(ctx.session, skills, parsed);
	const textBlock: TextContent = { type: "text", text: built.message };
	const promptContent = images && images.length > 0 ? [textBlock, ...images] : built.message;

	return {
		message: {
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: promptContent,
			display: true,
			details: built.details,
			attribution: "user",
		},
		options: { streamingBehavior, queueChipText: text },
		unknown: parsed.unknown,
	};
}

/** Warning for skill tokens a dispatched invocation left in the text, or undefined when none. */
export function skillInvocationWarning(parsed: Pick<ParsedSkillInvocation, "unknown">): string | undefined {
	if (parsed.unknown.length === 0) return undefined;
	return `Unknown skill${parsed.unknown.length === 1 ? "" : "s"}: ${parsed.unknown.join(", ")}`;
}

/** Invoke every registered skill `text` names as one user-attributed custom message. */
export async function invokeSkillCommandFromText(
	ctx: SkillCommandHost,
	text: string,
	streamingBehavior: "steer" | "followUp",
	options?: InvokeSkillCommandOptions,
): Promise<boolean> {
	let optimistic = false;
	let reachedSession = false;
	try {
		const built = await buildSkillCommandPrompt(ctx, text, streamingBehavior, options?.images);
		if (!built) {
			restoreUndeliveredList(ctx, text, options);
			return false;
		}
		const warning = skillInvocationWarning(built);
		if (warning) ctx.showWarning(warning);
		const promptOptions = options?.queueOnly
			? { ...built.options, queueOnly: true, onPromptQueued: options.onPromptQueued }
			: { ...built.options, followUps: options?.followUps };
		optimistic = options?.optimistic === true && !options?.queueOnly && !ctx.session.isStreaming;
		if (optimistic) {
			ctx.renderOptimisticSkillMessage(
				{ role: "custom", ...built.message, timestamp: Date.now() },
				{ imageLinks: options?.imageLinks },
			);
		}
		reachedSession = true;
		await ctx.session.promptCustomMessage(built.message, promptOptions);
		return true;
	} catch (err) {
		if (optimistic) ctx.clearOptimisticSkillMessage();
		if (!reachedSession) restoreUndeliveredList(ctx, text, options);
		if (options?.propagateErrors) {
			throw err;
		}
		ctx.showError(`Failed to load skill: ${err instanceof Error ? err.message : String(err)}`);
		return true;
	} finally {
		if (optimistic && ctx.optimisticSkillMessagePending) {
			// Dispatch resolved without a canonical skill message_start (aborted
			// preflight, or a streaming-race requeue): drop the pending row.
			ctx.clearOptimisticSkillMessage();
		}
	}
}

/** Session surfaces (RPC, ACP) that resolve skill invocations without the interactive registry. */
export interface SessionSkillCommandSource {
	readonly skills: readonly Skill[];
	readonly skillsSettings?: SkillsSettings;
	readonly extensionRunner?: Pick<ExtensionRunner, "getCommand">;
	readonly customCommands?: ReadonlyArray<Pick<LoadedCustomCommand, "command">>;
	readonly slashCommands?: ReadonlyArray<Pick<FileSlashCommand, "name">>;
	readonly promptTemplates?: ReadonlyArray<Pick<PromptTemplate, "name">>;
}

/** A session-level skill invocation: the skills to load, in order, and the parsed draft. */
export interface SessionSkillInvocation {
	skills: Skill[];
	parsed: ParsedSkillInvocation;
}

/**
 * Resolve the skills `text` invokes against a session's skills, gated by
 * `skills.enableSkillCommands`. A bare `/<name>` alias (`skills.bareSlashAlias`)
 * never shadows a builtin, extension, custom or file command or a prompt template. No I/O.
 */
export function resolveSessionSkillInvocation(
	session: SessionSkillCommandSource,
	text: string,
): SessionSkillInvocation | undefined {
	if (!session.skillsSettings?.enableSkillCommands) return undefined;
	const byName = new Map(session.skills.map(skill => [skill.name, skill]));
	const parsed = parseSkillInvocations(text, {
		isSkill: name => byName.has(name),
		isCommand:
			session.skillsSettings.bareSlashAlias === false
				? undefined
				: name =>
						lookupBuiltinSlashCommand(name) !== undefined ||
						session.extensionRunner?.getCommand(name) !== undefined ||
						(session.customCommands?.some(loaded => loaded.command.name === name) ?? false) ||
						(session.slashCommands?.some(command => command.name === name) ?? false) ||
						(session.promptTemplates?.some(template => template.name === name) ?? false),
	});
	if (!parsed) return undefined;
	return { skills: parsed.names.map(name => byName.get(name)!), parsed };
}

/** The session owns follow-ups it received; a list that never reached it goes back to the editor here. */
function restoreUndeliveredList(
	ctx: SkillCommandHost,
	text: string,
	options: InvokeSkillCommandOptions | undefined,
): void {
	if (!options?.followUps?.length) return;
	ctx.restoreDroppedPrompt({ text, images: options.images, followUps: options.followUps });
}
