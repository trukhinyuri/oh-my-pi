import { describe, expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../src/session/messages";

// The builtin registry spreads every member's spec array while it evaluates, so a member that
// eagerly reaches the registry back (builtin-modes -> skill-command -> builtin-registry) throws
// "Cannot access 'BUILTIN_MODE_SLASH_COMMANDS' before initialization" whenever it loads first.
// `bun test` shares one module graph across files, so only a fresh process per entry module
// decides the import order; each child loads its entry before anything else.
const ENTRIES = [
	"../src/slash-commands/builtin-modes.ts",
	"../src/slash-commands/builtin-collaboration.ts",
	"../src/slash-commands/builtin-session.ts",
	"../src/modes/skill-command.ts",
	"../src/slash-commands/builtin-registry.ts",
	"../src/slash-commands/acp-builtins.ts",
];

const RESULT_PREFIX = "IMPORT_ORDER_RESULT:";

describe("builtin slash registry import order", () => {
	test.each(ENTRIES)(
		"%s first: the registry loads and /прогноз still reaches skill://forecast",
		async entry => {
			using tempDir = TempDir.createSync("@omp-slash-import-order-");
			const skillDir = tempDir.join("forecast");
			const skillPath = tempDir.join("forecast", "SKILL.md");
			await Bun.write(
				skillPath,
				"---\nname: forecast\ndescription: Decision forecast\n---\n\nRun the forecast engine on the situation.\n",
			);
			const probePath = tempDir.join("probe.ts");
			// Dynamic imports keep the order explicit: static imports would hoist past the entry.
			await Bun.write(
				probePath,
				[
					`await import(${JSON.stringify(import.meta.resolve(entry))});`,
					`const registry = await import(${JSON.stringify(import.meta.resolve("../src/slash-commands/builtin-registry.ts"))});`,
					`const { executeAcpBuiltinSlashCommand } = await import(${JSON.stringify(import.meta.resolve("../src/slash-commands/acp-builtins.ts"))});`,
					`const skills = await import(${JSON.stringify(import.meta.resolve("../src/extensibility/skills.ts"))});`,
					"let message;",
					"let keptOpen = 0;",
					"const runtime = {",
					"	session: {",
					"		buildUserSkillPrompt: skills.buildSkillPromptMessage,",
					"		renderUserSkillPrompt: skills.renderSkillPromptMessage,",
					"		skillsSettings: { enableSkillCommands: true },",
					`		skills: [{ name: "forecast", description: "Decision forecast", filePath: ${JSON.stringify(skillPath)}, baseDir: ${JSON.stringify(skillDir)}, source: "user" }],`,
					"		async promptCustomMessage(next) { message = next; return true; },",
					"	},",
					"	sessionManager: {},",
					"	settings: {},",
					`	cwd: ${JSON.stringify(skillDir)},`,
					"	output: () => {},",
					"	refreshCommands: () => {},",
					"	reloadPlugins: async () => {},",
					"	keepTurnOpenUntilIdle: async () => { keptOpen += 1; },",
					"};",
					'const result = await executeAcpBuiltinSlashCommand("/прогноз order the Kafka node now?", runtime);',
					`console.log(${JSON.stringify(RESULT_PREFIX)} + JSON.stringify({`,
					'	lookup: registry.lookupBuiltinSlashCommand("прогноз")?.name,',
					'	reserved: registry.BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has("forecast"),',
					"	result,",
					"	customType: message?.customType,",
					'	skillBody: message?.content?.includes("Run the forecast engine on the situation.") ?? false,',
					'	situation: message?.content?.includes("order the Kafka node now?") ?? false,',
					"	keptOpen,",
					"}));",
				].join("\n"),
			);

			const child = Bun.spawn([process.execPath, probePath], { stdout: "pipe", stderr: "pipe" });
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(stderr).not.toContain("before initialization");
			expect(exitCode, stderr).toBe(0);
			const line = stdout.split("\n").find(row => row.startsWith(RESULT_PREFIX));
			expect(line, stdout).toBeDefined();
			expect(JSON.parse(line!.slice(RESULT_PREFIX.length))).toEqual({
				lookup: "forecast",
				reserved: true,
				result: { consumed: true, agentInvoked: true },
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				skillBody: true,
				situation: true,
				keptOpen: 1,
			});
		},
		30_000,
	);
});
