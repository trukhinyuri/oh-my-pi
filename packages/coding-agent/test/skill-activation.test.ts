import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type Skill,
	type SkillWarning,
	skillActivationFromFrontmatter,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	matchSkillTriggers,
	matchSkillWraps,
	renderSkillWrapNudge,
	SKILL_ACTIVATION_INPUT_LIMIT,
	SKILL_TRIGGER_HINT_MESSAGE_TYPE,
	SkillUsageLedger,
	skillWrapInput,
} from "@oh-my-pi/pi-coding-agent/session/skill-activation";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const home = os.homedir();
const browserFile = path.join(home, ".omp", "agent", "skills", "browser", "SKILL.md");
const skills: Skill[] = [
	{
		name: "browser",
		description: "Drive Chrome",
		filePath: browserFile,
		baseDir: path.dirname(browserFile),
		source: "test",
	},
	{
		name: "tools/bitwarden",
		description: "Vault",
		filePath: "/opt/skills/bitwarden/SKILL.md",
		baseDir: "/opt/skills/bitwarden",
		source: "test",
	},
	{
		name: "think",
		description: "Think",
		filePath: "/opt/skills/think/SKILL.md",
		baseDir: "/opt/skills/think",
		source: "test",
	},
];

let callCounter = 0;

/** An assistant tool call followed by its tool result (`isError` as given). */
function toolRound(name: string, args: Record<string, unknown>, isError = false): AgentMessage[] {
	const id = `call-${name}-${++callCounter}`;
	const call = createAssistantMessage("");
	call.content = [{ type: "toolCall", id, name, arguments: args }];
	return [
		call,
		{
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: isError ? "failed" : "ok" }],
			isError,
			timestamp: Date.now(),
		},
	];
}

function skillPrompt(details: Record<string, unknown>): AgentMessage {
	return {
		role: "custom",
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: "body",
		display: false,
		details,
		attribution: "user",
		timestamp: Date.now(),
	};
}

function readNames(messages: readonly AgentMessage[], cwd?: string): string[] {
	const ledger = new SkillUsageLedger().sync(messages, skills, cwd);
	return skills.map(skill => skill.name).filter(name => ledger.isRead(name));
}

describe("SkillUsageLedger", () => {
	it("starts empty", () => {
		expect(readNames([])).toEqual([]);
	});

	it("counts a successful read of skill://<name> and skill://<name>/SKILL.md, ignoring selectors", () => {
		expect(readNames(toolRound("read", { path: "skill://browser:1-80" }))).toEqual(["browser"]);
		expect(readNames(toolRound("read", { path: "skill://tools/bitwarden/SKILL.md:raw" }))).toEqual([
			"tools/bitwarden",
		]);
	});

	it("does not count a failed read or a read still waiting for its result", () => {
		expect(readNames(toolRound("read", { path: "skill://browser" }, true))).toEqual([]);
		expect(readNames(toolRound("read", { path: "skill://browser" }).slice(0, 1))).toEqual([]);
	});

	it("does not count reading another file of the skill", () => {
		expect(readNames(toolRound("read", { path: "skill://browser/references/tabs.md" }))).toEqual([]);
	});

	it("counts a successful read of the skill file path: absolute, tilde, and cwd-relative", () => {
		expect(readNames(toolRound("read", { path: `${browserFile}:10-20` }))).toEqual(["browser"]);
		expect(readNames(toolRound("read", { path: "~/.omp/agent/skills/browser/SKILL.md" }))).toEqual(["browser"]);
		expect(readNames(toolRound("read", { path: "bitwarden/SKILL.md" }), "/opt/skills")).toEqual(["tools/bitwarden"]);
		expect(readNames(toolRound("read", { path: "bitwarden/SKILL.md" }))).toEqual([]);
	});

	it("never counts shell mentions of a skill", () => {
		expect(readNames(toolRound("bash", { command: "echo skill://browser" }))).toEqual([]);
		expect(readNames(toolRound("bash", { command: "cat /opt/skills/think/SKILL.md" }))).toEqual([]);
	});

	it("counts skill prompt messages, including additional invoked skills and autoloads", () => {
		expect(
			readNames([
				skillPrompt({
					name: "browser",
					path: browserFile,
					additional: [{ name: "think", path: "x", lineCount: 1 }],
				}),
			]),
		).toEqual(["browser", "think"]);
		expect(readNames([skillPrompt({ name: "tools/bitwarden", path: "/opt/skills/bitwarden/SKILL.md" })])).toEqual([
			"tools/bitwarden",
		]);
	});

	it("records trigger hints without counting them as reads", () => {
		const hint: AgentMessage = {
			role: "custom",
			customType: SKILL_TRIGGER_HINT_MESSAGE_TYPE,
			content: "skill://browser",
			display: false,
			details: { skills: ["browser"] },
			attribution: "agent",
			timestamp: Date.now(),
		};
		const ledger = new SkillUsageLedger().sync([hint, ...toolRound("grep", { path: "skill://think" })], skills);
		expect(ledger.wasHinted("browser")).toBe(true);
		expect(ledger.isRead("browser")).toBe(false);
		expect(ledger.isRead("think")).toBe(false);
	});

	it("finds delivered wrap nudges in developer context", () => {
		const developer: AgentMessage = {
			role: "developer",
			content: [{ type: "text", text: `earlier context\n\n${renderSkillWrapNudge("tools/bitwarden", "bash")}` }],
			timestamp: Date.now(),
		};
		const ledger = new SkillUsageLedger().sync([developer], skills);
		expect(ledger.wasNudged("tools/bitwarden")).toBe(true);
		expect(ledger.wasNudged("browser")).toBe(false);
	});

	it("scans incrementally, pairing results that arrive later, and resets after replaceMessages", () => {
		const agent = new Agent({ initialState: { messages: [] } });
		const ledger = new SkillUsageLedger();
		const [call, result] = toolRound("read", { path: "skill://browser" });
		agent.appendMessage(call);
		ledger.sync(agent.state.messages, skills);
		expect(ledger.isRead("browser")).toBe(false);
		agent.appendMessage(result);
		ledger.sync(agent.state.messages, skills);
		expect(ledger.isRead("browser")).toBe(true);
		ledger.markNudged("think");

		agent.appendMessage(skillPrompt({ name: "think", path: "/opt/skills/think/SKILL.md" }));
		ledger.sync(agent.state.messages, skills);
		expect(ledger.isRead("think")).toBe(true);
		expect(ledger.wasNudged("think")).toBe(true);

		// Compaction and every other history rewrite replace the array.
		agent.replaceMessages([createAssistantMessage("summary")]);
		ledger.sync(agent.state.messages, skills);
		expect(ledger.isRead("browser")).toBe(false);
		expect(ledger.isRead("think")).toBe(false);
		expect(ledger.wasNudged("think")).toBe(false);
	});
});

describe("skill activation matching", () => {
	const triggered: Skill = {
		...skills[0],
		triggers: ["^\\s*open the browser"],
		wraps: new Map([["eval", ["\\bbrowser\\.open\\("]]]),
	};
	const hidden: Skill = { ...skills[2], hide: true, triggers: ["open"], wraps: new Map([["eval", ["browser"]]]) };

	it("matches triggers case-insensitively on the first input characters only, skipping hidden and skipped skills", () => {
		expect(matchSkillTriggers([triggered, hidden], "Open the browser please", () => false)).toEqual([triggered]);
		expect(matchSkillTriggers([triggered], "Open the browser", skill => skill.name === "browser")).toEqual([]);
		const late = `${"x".repeat(SKILL_ACTIVATION_INPUT_LIMIT)} open the browser`;
		expect(matchSkillTriggers([{ ...triggered, triggers: ["open the browser"] }], late, () => false)).toEqual([]);
	});

	it("matches line by line", () => {
		expect(matchSkillTriggers([triggered], "first line\n  open the browser", () => false)).toEqual([triggered]);
	});

	it("caps trigger matches at three skills", () => {
		const many = Array.from({ length: 5 }, (_, index) => ({ ...triggered, name: `s${index}` }));
		expect(matchSkillTriggers(many, "open the browser", () => false).map(skill => skill.name)).toEqual([
			"s0",
			"s1",
			"s2",
		]);
	});

	it("derives wrap input per tool", () => {
		expect(skillWrapInput("bash", { command: "bwp list", timeout: 5 })).toBe("bwp list");
		expect(skillWrapInput("eval", { language: "js", code: "browser.open(x)" })).toBe("browser.open(x)");
		expect(skillWrapInput("write", { path: "/a", content: "b", mode: 1 })).toBe("/a\nb");
		expect(skillWrapInput("bash", "bwp")).toBeUndefined();
	});

	it("matches wraps for the named tool only, case-sensitively", () => {
		expect(matchSkillWraps([triggered, hidden], "eval", "await browser.open(u)", () => false)).toEqual([triggered]);
		expect(matchSkillWraps([triggered], "eval", "await Browser.Open(u)", () => false)).toEqual([]);
		expect(matchSkillWraps([triggered], "bash", "browser.open(u)", () => false)).toEqual([]);
	});

	it("bounds hostile patterns: 250 skills with nested quantifiers match in linear time", () => {
		const warnings: SkillWarning[] = [];
		const hostile: Skill[] = Array.from({ length: 250 }, (_, index) => ({
			name: `hostile-${index}`,
			description: "ReDoS probe",
			filePath: `/opt/hostile/${index}/SKILL.md`,
			baseDir: `/opt/hostile/${index}`,
			source: "test",
			...skillActivationFromFrontmatter(
				{ triggers: ["(a+)+$", "(a|aa)+$", "(a*)*b"], wraps: { bash: ["(a+)+$", "([a-z]+)*!"] } },
				`/opt/hostile/${index}/SKILL.md`,
				warnings,
			),
		}));
		expect(warnings).toEqual([]);
		const input = `${"a".repeat(SKILL_ACTIVATION_INPUT_LIMIT - 1)}!`;
		const started = performance.now();
		const triggeredSkills = matchSkillTriggers(hostile, input, () => false);
		const wrapped = matchSkillWraps(hostile, "bash", input, () => false);
		const elapsed = performance.now() - started;
		expect(triggeredSkills).toEqual([]);
		// `([a-z]+)*!` matches the trailing `!`: every skill is reported, after linear work per pattern.
		expect(wrapped).toHaveLength(250);
		// A backtracking engine needs seconds per pattern on this input (2^n paths).
		expect(elapsed).toBeLessThan(20);
	});
});
