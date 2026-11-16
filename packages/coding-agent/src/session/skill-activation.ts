/**
 * Skill activation: which skills the current context already carries, and the
 * hints that point the model at an unread skill when the user's text matches its
 * frontmatter `triggers` or a tool call matches its `wraps`.
 *
 * {@link SkillUsageLedger} is derived only from the agent's message array, so a
 * compaction or any other history rewrite resets it with the context it describes.
 */
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import { type Skill, skillActivationMatcher } from "../extensibility/skills";
import triggerHintTemplate from "../prompts/skills/trigger-hint.md" with { type: "text" };
import wrapNudgeTemplate from "../prompts/skills/wrap-nudge.md" with { type: "text" };
import { expandTilde } from "../tools/path-utils";
import { SKILL_PROMPT_MESSAGE_TYPE } from "./messages";

/** Custom message type of the hidden hint listing skills whose `triggers` matched. */
export const SKILL_TRIGGER_HINT_MESSAGE_TYPE = "skill-trigger-hint";

/** Characters of user text or tool input that activation patterns are matched against. */
export const SKILL_ACTIVATION_INPUT_LIMIT = 2000;

/** Most skills one trigger hint (or `attach` delivery) names. */
export const MAX_TRIGGERED_SKILLS = 3;

/** Marker the wrap nudge template opens with; the ledger finds delivered nudges by it. */
const NUDGE_MARKER_RE = /<skill-nudge skill="([^"]+)">/g;

/** Read-tool selector suffixes (`:50-80`, `:raw`, `:2-4:raw`, `:-60`, `:5-16,960-973`). */
const READ_SELECTOR_SUFFIX_RE = /:(?:raw|img|conflicts|[-+,\d]+)$/;

type SkillRef = Pick<Skill, "name" | "filePath">;

/**
 * Which skills the context already holds, derived from the agent's messages:
 * - a `read` of `skill://<name>`, `skill://<name>/SKILL.md` or the skill's
 *   `SKILL.md` path (selectors ignored) whose tool result is not an error;
 * - a skill prompt message (`/skill:` invocation, subagent autoload, trigger `attach`).
 *
 * Mentions elsewhere (a shell command naming the path, a failed read) do not
 * count. The ledger also records which skills a trigger hint or a wrap nudge
 * already named. Scanning is incremental by message index; a new array, a
 * shorter array, or a changed skill list rescans from the start, which resets
 * all three records with the context.
 */
export class SkillUsageLedger {
	#messages: readonly AgentMessage[] | undefined;
	#skills: readonly SkillRef[] | undefined;
	#cwd: string | undefined;
	#scanned = 0;
	#byFilePath = new Map<string, string[]>();
	#home = os.homedir();
	/** Skill names of `read` calls still waiting for their tool result, by tool call id. */
	readonly #pendingReads = new Map<string, string[]>();
	readonly #read = new Set<string>();
	readonly #hinted = new Set<string>();
	readonly #nudged = new Set<string>();

	/** Bring the ledger up to date with `messages`; returns `this` for chaining. */
	sync(messages: readonly AgentMessage[], skills: readonly SkillRef[], cwd?: string): this {
		if (
			messages !== this.#messages ||
			messages.length < this.#scanned ||
			skills !== this.#skills ||
			cwd !== this.#cwd
		) {
			this.#messages = messages;
			this.#scanned = 0;
			this.#pendingReads.clear();
			this.#read.clear();
			this.#hinted.clear();
			this.#nudged.clear();
			if (skills !== this.#skills) {
				this.#skills = skills;
				this.#byFilePath = new Map();
				for (const skill of skills) {
					const names = this.#byFilePath.get(skill.filePath);
					if (names) names.push(skill.name);
					else this.#byFilePath.set(skill.filePath, [skill.name]);
				}
			}
			this.#cwd = cwd;
		}
		for (let index = this.#scanned; index < messages.length; index++) this.#record(messages[index]);
		this.#scanned = messages.length;
		return this;
	}

	/** Whether the context already carries this skill's instructions. */
	isRead(name: string): boolean {
		return this.#read.has(name);
	}

	/** Whether a trigger hint already named this skill in the current context. */
	wasHinted(name: string): boolean {
		return this.#hinted.has(name);
	}

	/** Whether a wrap nudge already named this skill in the current context. */
	wasNudged(name: string): boolean {
		return this.#nudged.has(name);
	}

	/** Record a nudge handed to the loop but not yet visible in the messages. */
	markNudged(name: string): void {
		this.#nudged.add(name);
	}

	#record(message: AgentMessage): void {
		switch (message.role) {
			case "assistant":
				for (const part of message.content) {
					if (part.type !== "toolCall" || part.name !== "read") continue;
					const target = part.arguments?.path;
					const names = typeof target === "string" ? this.#readTargetNames(target) : [];
					if (names.length > 0) this.#pendingReads.set(part.id, names);
				}
				return;
			case "toolResult": {
				const names = this.#pendingReads.get(message.toolCallId);
				if (!names) return;
				this.#pendingReads.delete(message.toolCallId);
				if (!message.isError) for (const name of names) this.#read.add(name);
				return;
			}
			case "custom":
				if (message.customType === SKILL_PROMPT_MESSAGE_TYPE) {
					for (const name of skillPromptNames(message.details)) this.#read.add(name);
				} else if (message.customType === SKILL_TRIGGER_HINT_MESSAGE_TYPE) {
					const details = message.details;
					if (details && typeof details === "object" && "skills" in details && Array.isArray(details.skills)) {
						for (const name of details.skills) if (typeof name === "string") this.#hinted.add(name);
					}
				}
				return;
			case "developer": {
				const content = message.content;
				const text =
					typeof content === "string"
						? content
						: content.map(part => (part.type === "text" ? part.text : "")).join("\n");
				if (!text.includes("<skill-nudge ")) return;
				for (const match of text.matchAll(NUDGE_MARKER_RE)) this.#nudged.add(match[1]);
				return;
			}
			default:
				return;
		}
	}

	/** Skill names a `read` of `raw` would load: the skill's own `skill://` URL or `SKILL.md` path. */
	#readTargetNames(raw: string): string[] {
		let target = raw.trim();
		if (target.startsWith("skill://")) {
			// Skill names never contain `:` or `?`: what follows is a read selector or query.
			let ref = target.slice("skill://".length).split(/[:?#]/, 1)[0].replace(/\/+$/, "");
			if (ref.endsWith("/SKILL.md")) ref = ref.slice(0, -"/SKILL.md".length);
			return ref ? [ref] : [];
		}
		while (READ_SELECTOR_SUFFIX_RE.test(target)) target = target.replace(READ_SELECTOR_SUFFIX_RE, "");
		target = expandTilde(target, this.#home);
		if (!path.isAbsolute(target)) {
			if (this.#cwd === undefined) return [];
			target = path.resolve(this.#cwd, target);
		}
		return this.#byFilePath.get(path.normalize(target)) ?? [];
	}
}

/** Skill names a skill prompt message carries: `details.name` plus any `details.additional[].name`. */
export function skillPromptNames(details: unknown): string[] {
	if (!details || typeof details !== "object") return [];
	const names: string[] = [];
	if ("name" in details && typeof details.name === "string") names.push(details.name);
	if ("additional" in details && Array.isArray(details.additional)) {
		for (const entry of details.additional) {
			if (entry && typeof entry === "object" && "name" in entry && typeof entry.name === "string") {
				names.push(entry.name);
			}
		}
	}
	return names;
}

/** Whether any pattern matches some line of `input` (native linear-time engine, cached per pattern). */
function anyPatternMatches(patterns: readonly string[], input: string, ignoreCase: boolean): boolean {
	for (const source of patterns) {
		if (skillActivationMatcher(source, ignoreCase).matchLines(input).rules.length > 0) return true;
	}
	return false;
}

/**
 * Visible skills whose `triggers` match `text` (its first
 * {@link SKILL_ACTIVATION_INPUT_LIMIT} characters, line by line,
 * case-insensitively), skipping those `skip` rejects, in skill order, at most
 * {@link MAX_TRIGGERED_SKILLS}.
 */
export function matchSkillTriggers(skills: readonly Skill[], text: string, skip: (skill: Skill) => boolean): Skill[] {
	const input = text.slice(0, SKILL_ACTIVATION_INPUT_LIMIT);
	if (input.trim().length === 0) return [];
	const matched: Skill[] = [];
	for (const skill of skills) {
		if (!skill.triggers || skill.hide || skip(skill)) continue;
		if (!anyPatternMatches(skill.triggers, input, true)) continue;
		matched.push(skill);
		if (matched.length >= MAX_TRIGGERED_SKILLS) break;
	}
	return matched;
}

/**
 * The text a tool call's `wraps` patterns are matched against: `bash` → `command`,
 * `eval` → `code`, any other tool → its string arguments joined by newlines; at
 * most {@link SKILL_ACTIVATION_INPUT_LIMIT} characters.
 */
export function skillWrapInput(toolName: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const record = args as Record<string, unknown>;
	let text: string | undefined;
	if (toolName === "bash") text = typeof record.command === "string" ? record.command : undefined;
	else if (toolName === "eval") text = typeof record.code === "string" ? record.code : undefined;
	else {
		const parts = Object.values(record).filter((value): value is string => typeof value === "string");
		text = parts.length > 0 ? parts.join("\n") : undefined;
	}
	return text?.slice(0, SKILL_ACTIVATION_INPUT_LIMIT);
}

/** Visible skills whose `wraps` for `toolName` match `input` line by line, skipping those `skip` rejects. */
export function matchSkillWraps(
	skills: readonly Skill[],
	toolName: string,
	input: string,
	skip: (skill: Skill) => boolean,
): Skill[] {
	const matched: Skill[] = [];
	for (const skill of skills) {
		const patterns = skill.wraps?.get(toolName);
		if (!patterns || skill.hide || skip(skill)) continue;
		if (anyPatternMatches(patterns, input, false)) matched.push(skill);
	}
	return matched;
}

/** Hidden hint naming skills whose `triggers` matched the user's text. */
export function renderSkillTriggerHint(names: readonly string[]): string {
	return prompt.render(triggerHintTemplate, { skills: names }).trim();
}

/** Passive tool context pointing at one unread skill whose `wraps` matched the call. */
export function renderSkillWrapNudge(name: string, toolName: string): string {
	return prompt.render(wrapNudgeTemplate, { name, tool: toolName }).trim();
}
