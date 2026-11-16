import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildSkillPromptMessage, renderSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { type CustomMessage, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { executeAcpBuiltinSlashCommand } from "../src/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { BUILTIN_MODE_SLASH_COMMANDS, forecastSkillPrompt } from "../src/slash-commands/builtin-modes";
import type { SlashCommandRuntime } from "../src/slash-commands/types";

const FORECAST_COMMANDS = ["/forecast", "/simulate", "/прогноз", "/исходы"] as const;

/** A text-mode runtime whose session has no skills: the router must hand the `/skill:` prompt back. */
function skillLessRuntime(outputs: string[]): SlashCommandRuntime {
	return {
		session: { skills: [], skillsSettings: { enableSkillCommands: true } },
		sessionManager: {},
		settings: {},
		cwd: "/tmp",
		output: (text: string) => {
			outputs.push(text);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	} as unknown as SlashCommandRuntime;
}

describe("/forecast routes to skill://forecast", () => {
	test("forecastSkillPrompt builds the skill invocation; no situation leaves stage 0 to the skill", () => {
		expect(forecastSkillPrompt("Approve the Kafka order as asked")).toBe(
			"/skill:forecast Approve the Kafka order as asked",
		);
		expect(forecastSkillPrompt("  padded  ")).toBe("/skill:forecast padded");
		expect(forecastSkillPrompt("")).toBe("/skill:forecast");
		expect(forecastSkillPrompt("   ")).toBe("/skill:forecast");
	});

	test("the spec keeps the aliases, drops the style subcommands and names the skill", () => {
		const spec = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "forecast");
		expect(spec?.aliases).toEqual(["simulate", "прогноз", "исходы"]);
		expect(spec?.subcommands).toBeUndefined();
		expect(spec?.description).toContain("skill://forecast");
		expect(spec?.acpDescription).toContain("skill://forecast");
		expect(spec?.allowArgs).toBe(true);
	});

	test("ACP path without a resolvable skill returns the /skill:forecast prompt for every alias", async () => {
		const outputs: string[] = [];
		const runtime = skillLessRuntime(outputs);
		for (const command of FORECAST_COMMANDS) {
			const result = await executeAcpBuiltinSlashCommand(`${command} Approve the order as asked`, runtime);
			expect(result).toEqual({ prompt: "/skill:forecast Approve the order as asked" });
		}
		expect(outputs).toEqual([]);
	});

	test("ACP path with empty args invokes the bare skill, never a usage stub", async () => {
		const outputs: string[] = [];
		const runtime = skillLessRuntime(outputs);
		for (const command of FORECAST_COMMANDS) {
			const result = await executeAcpBuiltinSlashCommand(command, runtime);
			expect(result).toEqual({ prompt: "/skill:forecast" });
		}
		expect(outputs).toEqual([]);
	});

	test("ACP path with the forecast skill registered sends the skill body as the turn's user message", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-forecast-route-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: forecast\ndescription: Decision forecast\n---\n\nRun the forecast engine on the situation.\n",
		);
		let message: Pick<CustomMessage, "attribution" | "content" | "customType" | "details" | "display"> | undefined;
		let options: { streamingBehavior?: string; queueChipText?: string } | undefined;
		let keptOpen = 0;
		const outputs: string[] = [];
		const runtime = {
			session: {
				buildUserSkillPrompt: buildSkillPromptMessage,
				renderUserSkillPrompt: renderSkillPromptMessage,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{
						name: "forecast",
						description: "Decision forecast",
						filePath: skillPath,
						baseDir: dir,
						source: "user",
					},
				],
				async promptCustomMessage(nextMessage: typeof message, nextOptions?: typeof options) {
					message = nextMessage;
					options = nextOptions;
					return true;
				},
			},
			sessionManager: {},
			settings: {},
			cwd: dir,
			output: (text: string) => {
				outputs.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
			keepTurnOpenUntilIdle: async () => {
				keptOpen += 1;
			},
		} as unknown as SlashCommandRuntime;
		try {
			const result = await executeAcpBuiltinSlashCommand("/forecast OPS-12355: order the Kafka node now?", runtime);
			expect(result).toEqual({ consumed: true, agentInvoked: true });
			expect(message?.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
			expect(message?.attribution).toBe("user");
			expect(message?.display).toBe(true);
			expect(message?.content).toContain("Run the forecast engine on the situation.");
			expect(message?.content).toContain(`[Skill directory: ${dir}]`);
			expect(message?.content).toContain("OPS-12355: order the Kafka node now?");
			expect(message?.content).not.toMatch(/^\/skill:forecast/);
			expect(options).toEqual({
				streamingBehavior: "steer",
				queueChipText: "/skill:forecast OPS-12355: order the Kafka node now?",
			});
			expect(keptOpen).toBe(1);
			expect(outputs).toEqual([]);
		} finally {
			await removeWithRetries(dir);
		}
	});

	test("TUI path returns the /skill:forecast prompt string for every alias, with or without a situation", async () => {
		const warnings: string[] = [];
		const statuses: string[] = [];
		let cleared = 0;
		const ctx = {
			editor: {
				setText: () => {
					cleared += 1;
				},
			},
			statusLine: { invalidate: () => {} },
			ui: { requestRender: () => {} },
			showStatus: (msg: string) => statuses.push(msg),
			showWarning: (msg: string) => warnings.push(msg),
		};
		const runtime = { ctx } as unknown as Parameters<typeof executeBuiltinSlashCommand>[1];
		for (const command of FORECAST_COMMANDS) {
			const result = await executeBuiltinSlashCommand(`${command} Approve the order as asked`, runtime);
			expect(result).toBe("/skill:forecast Approve the order as asked");
		}
		expect(warnings).toEqual([]);
		for (const command of FORECAST_COMMANDS) {
			const result = await executeBuiltinSlashCommand(command, runtime);
			expect(result).toBe("/skill:forecast");
		}
		expect(warnings).toEqual([]);
		expect(statuses).toEqual([]);
		expect(cleared).toBe(FORECAST_COMMANDS.length * 2);
	});
});
