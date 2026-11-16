import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { type Extension, extensionCapability } from "@oh-my-pi/pi-coding-agent/capability/extension";
import { type ExtensionModule, extensionModuleCapability } from "@oh-my-pi/pi-coding-agent/capability/extension-module";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { type Hook, hookCapability } from "@oh-my-pi/pi-coding-agent/capability/hook";
import { type MCPServer, mcpCapability } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import { type Settings as DiscoveredSettings, settingsCapability } from "@oh-my-pi/pi-coding-agent/capability/settings";
import { type Skill, skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { type SlashCommand, slashCommandCapability } from "@oh-my-pi/pi-coding-agent/capability/slash-command";
import { type SystemPrompt, systemPromptCapability } from "@oh-my-pi/pi-coding-agent/capability/system-prompt";
import { type CustomTool, toolCapability } from "@oh-my-pi/pi-coding-agent/capability/tool";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { enableUserSource, initializeWithSettings, loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { getConfigRootDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

async function writeFile(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

/**
 * Keep only Claude/Gemini rows. Discovery runs without a `providers` filter on purpose: an
 * explicit `providers` list opts foreign `~/` sources in (`isUserSourceEnabled` honors
 * `ctx.explicitProviders`), which would mask exactly the opt-out these tests guard.
 */
function foreign<T extends { _source: { provider: string } }>(items: readonly T[]): T[] {
	return items.filter(item => item._source.provider === "claude" || item._source.provider === "gemini");
}

describe("foreign context keeps the home directory in user scope", () => {
	let root: string;
	let home: string;
	let homeAlias: string;
	let claudeFile: string;
	let originalHome: string | undefined;
	let originalClaudeConfigDir: string | undefined;
	let releaseSettings: (() => void) | undefined;

	/**
	 * Fresh in-memory global settings (read by the per-capability `~/.claude` toggles), bound as the
	 * newest discovery hold so provider switches and `disabledExtensions` come from this test alone.
	 */
	async function bindSettings(overrides: Record<string, unknown>): Promise<void> {
		releaseSettings?.();
		resetSettingsForTest();
		releaseSettings = initializeWithSettings(await Settings.init({ inMemory: true, cwd: root, overrides }));
	}

	beforeEach(async () => {
		clearFsCache();
		resetSettingsForTest();
		originalHome = process.env.HOME;
		originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-claude-home-context-"));
		home = path.join(root, "home");
		homeAlias = path.join(root, "home-alias");
		await fs.mkdir(home, { recursive: true });
		await fs.symlink(home, homeAlias, "dir");
		claudeFile = path.join(home, ".claude", "CLAUDE.md");
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(root, "agent"));
		// Default contract: no foreign `~/` opt-in, no disabled extensions, project commands on.
		await bindSettings({});
		await writeFile(claudeFile, "Foreign user instructions\n");
		clearFsCache();
	});

	afterEach(async () => {
		releaseSettings?.();
		releaseSettings = undefined;
		clearFsCache();
		resetSettingsForTest();
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir ?? fallbackAgentDir);
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
		await removeWithRetries(root);
	});

	test("launching from home does not bypass foreign user opt-in", async () => {
		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: home });
		expect(result.items.some(item => item.path === claudeFile)).toBe(false);
	});

	test("explicit opt-in loads the home instructions once as user context", async () => {
		const result = await loadCapability<ContextFile>(contextFileCapability.id, {
			cwd: home,
			providers: ["claude"],
		});
		expect(result.items.map(item => ({ path: item.path, level: item.level }))).toEqual([
			{ path: claudeFile, level: "user" },
		]);
	});

	test("a nested project still loads its own Claude instructions without user opt-in", async () => {
		const project = path.join(home, "project");
		const projectFile = path.join(project, ".claude", "CLAUDE.md");
		await writeFile(projectFile, "Project instructions\n");
		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: project });
		expect(result.items.some(item => item.path === claudeFile)).toBe(false);
		expect(result.items.find(item => item.path === projectFile)?.level).toBe("project");
	});

	test("launching from home does not load Gemini user instructions as project context", async () => {
		const geminiFile = path.join(home, ".gemini", "GEMINI.md");
		await writeFile(geminiFile, "Foreign Gemini instructions\n");
		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: home });
		expect(result.items.some(item => item.path === geminiFile)).toBe(false);
	});

	test("Gemini opt-in loads home instructions once as user context", async () => {
		const geminiFile = path.join(home, ".gemini", "GEMINI.md");
		await writeFile(geminiFile, "Foreign Gemini instructions\n");
		const result = await loadCapability<ContextFile>(contextFileCapability.id, {
			cwd: home,
			providers: ["gemini"],
		});
		expect(result.items.map(item => ({ path: item.path, level: item.level }))).toEqual([
			{ path: geminiFile, level: "user" },
		]);
	});

	test("nested Gemini project instructions remain available without user opt-in", async () => {
		const project = path.join(home, "project");
		const projectFile = path.join(project, ".gemini", "GEMINI.md");
		await writeFile(projectFile, "Project Gemini instructions\n");
		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: project });
		expect(result.items.find(item => item.path === projectFile)?.level).toBe("project");
	});

	test("a relocated user source does not also load the legacy home file as project context", async () => {
		const relocated = path.join(root, "relocated-claude");
		process.env.CLAUDE_CONFIG_DIR = relocated;
		const activeFile = path.join(relocated, "CLAUDE.md");
		await writeFile(activeFile, "Active user instructions\n");
		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: home });
		expect(result.items.some(item => item.path === claudeFile)).toBe(false);
		expect(result.items.find(item => item.path === activeFile)?.level).toBe("user");
	});

	test("launching from a symlink to home does not reclassify disabled ~/.claude or ~/.gemini context files as project context", async () => {
		const geminiFile = path.join(home, ".gemini", "GEMINI.md");
		await writeFile(geminiFile, "Foreign Gemini instructions\n");
		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: homeAlias });
		expect(
			result.items.filter(item => item._source.provider === "claude" || item._source.provider === "gemini"),
		).toEqual([]);
	});

	test("disabled user-source MCP, settings, hooks, commands, skills, tools, extensions, and system prompts do not leak as project when cwd is home or a home symlink", async () => {
		await writeFile(
			path.join(home, ".claude.json"),
			JSON.stringify({ mcpServers: { "claude-root-mcp": { command: "echo", args: ["root"] } } }),
		);
		await writeFile(
			path.join(home, ".claude", ".mcp.json"),
			JSON.stringify({ mcpServers: { "claude-dir-mcp": { command: "echo", args: ["dir"] } } }),
		);
		await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-user-model" }));
		await writeFile(path.join(home, ".claude", "hooks", "pre", "Bash.sh"), "#!/bin/sh\nexit 0\n");
		await writeFile(path.join(home, ".claude", "hooks", "post", "Edit.sh"), "#!/bin/sh\nexit 0\n");
		await writeFile(path.join(home, ".claude", "commands", "deploy.md"), "User deploy command\n");
		await writeFile(
			path.join(home, ".claude", "skills", "user-skill", "SKILL.md"),
			"---\nname: user-skill\ndescription: User skill\n---\nUser skill body\n",
		);
		await writeFile(path.join(home, ".claude", "tools", "user-tool.ts"), "export default {};\n");
		await writeFile(path.join(home, ".claude", "extensions", "user-ext.ts"), "export default function () {}\n");
		await writeFile(path.join(home, ".claude", "SYSTEM.md"), "Claude user system prompt\n");
		await writeFile(path.join(home, ".claude", "SYSTEM_TEMPLATE.md"), "Claude user template\n");

		await writeFile(
			path.join(home, ".gemini", "settings.json"),
			JSON.stringify({
				theme: "dark",
				mcpServers: { "gemini-user-mcp": { command: "echo", args: ["gemini"] } },
			}),
		);
		await writeFile(
			path.join(home, ".gemini", "extensions", "gem-ext", "gemini-extension.json"),
			JSON.stringify({ name: "gem-ext", description: "Gemini user extension" }),
		);
		await writeFile(
			path.join(home, ".gemini", "extensions", "gem-ext", "index.ts"),
			"export default function () {}\n",
		);
		await writeFile(path.join(home, ".gemini", "system.md"), "Gemini user system prompt\n");
		await writeFile(path.join(home, ".gemini", "SYSTEM_TEMPLATE.md"), "Gemini user template\n");
		await writeFile(path.join(home, ".gemini", "GEMINI.md"), "Gemini user instructions\n");

		for (const cwd of [home, homeAlias]) {
			clearFsCache();
			const [mcps, discoveredSettings, hooks, commands, skills, tools, extModules, extensions, prompts, contexts] =
				await Promise.all([
					loadCapability<MCPServer>(mcpCapability.id, { cwd }),
					loadCapability<DiscoveredSettings>(settingsCapability.id, { cwd }),
					loadCapability<Hook>(hookCapability.id, { cwd }),
					loadCapability<SlashCommand>(slashCommandCapability.id, { cwd }),
					loadCapability<Skill>(skillCapability.id, { cwd }),
					loadCapability<CustomTool>(toolCapability.id, { cwd }),
					loadCapability<ExtensionModule>(extensionModuleCapability.id, { cwd }),
					loadCapability<Extension>(extensionCapability.id, { cwd }),
					loadCapability<SystemPrompt>(systemPromptCapability.id, { cwd }),
					loadCapability<ContextFile>(contextFileCapability.id, { cwd }),
				]);

			expect(foreign(mcps.all)).toEqual([]);
			expect(foreign(discoveredSettings.all)).toEqual([]);
			expect(foreign(hooks.all)).toEqual([]);
			expect(foreign(commands.all)).toEqual([]);
			expect(foreign(skills.all)).toEqual([]);
			expect(foreign(tools.all)).toEqual([]);
			expect(foreign(extModules.all)).toEqual([]);
			expect(foreign(extensions.all)).toEqual([]);
			expect(foreign(prompts.all)).toEqual([]);
			expect(foreign(contexts.all)).toEqual([]);
		}

		// Also verify the reverse symlink direction: os.homedir() returns the symlink while cwd is the real home path.
		vi.spyOn(os, "homedir").mockReturnValue(homeAlias);
		clearFsCache();
		const [mcps, discoveredSettings, hooks, commands, skills] = await Promise.all([
			loadCapability<MCPServer>(mcpCapability.id, { cwd: home }),
			loadCapability<DiscoveredSettings>(settingsCapability.id, { cwd: home }),
			loadCapability<Hook>(hookCapability.id, { cwd: home }),
			loadCapability<SlashCommand>(slashCommandCapability.id, { cwd: home }),
			loadCapability<Skill>(skillCapability.id, { cwd: home }),
		]);
		expect(foreign(mcps.all)).toEqual([]);
		expect(foreign(discoveredSettings.all)).toEqual([]);
		expect(foreign(hooks.all)).toEqual([]);
		expect(foreign(commands.all)).toEqual([]);
		expect(foreign(skills.all)).toEqual([]);
	});

	test("enabled user sources load each capability exactly once as user level when cwd is home or a home symlink", async () => {
		await writeFile(
			path.join(home, ".claude", ".mcp.json"),
			JSON.stringify({ mcpServers: { "claude-dir-mcp": { command: "echo", args: ["dir"] } } }),
		);
		await writeFile(
			path.join(home, ".claude", "mcp.json"),
			JSON.stringify({ mcpServers: { "claude-mcp": { command: "echo", args: ["mcp"] } } }),
		);
		await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-user-model" }));
		await writeFile(path.join(home, ".claude", "hooks", "pre", "Bash.sh"), "#!/bin/sh\nexit 0\n");
		await writeFile(path.join(home, ".claude", "commands", "deploy.md"), "User deploy command\n");
		await writeFile(
			path.join(home, ".claude", "skills", "user-skill", "SKILL.md"),
			"---\nname: user-skill\ndescription: User skill\n---\nUser skill body\n",
		);
		await writeFile(path.join(home, ".claude", "tools", "user-tool.ts"), "export default {};\n");
		await writeFile(path.join(home, ".claude", "extensions", "user-ext.ts"), "export default function () {}\n");
		await writeFile(path.join(home, ".claude", "SYSTEM.md"), "Claude user system prompt\n");

		await writeFile(
			path.join(home, ".gemini", "settings.json"),
			JSON.stringify({
				theme: "dark",
				mcpServers: { "gemini-user-mcp": { command: "echo", args: ["gemini"] } },
			}),
		);
		await writeFile(
			path.join(home, ".gemini", "extensions", "gem-ext", "gemini-extension.json"),
			JSON.stringify({ name: "gem-ext", description: "Gemini user extension" }),
		);
		await writeFile(
			path.join(home, ".gemini", "extensions", "gem-ext", "index.ts"),
			"export default function () {}\n",
		);
		await writeFile(path.join(home, ".gemini", "system.md"), "Gemini user system prompt\n");
		await writeFile(path.join(home, ".gemini", "GEMINI.md"), "Gemini user instructions\n");

		enableUserSource("claude");
		enableUserSource("gemini");

		for (const cwd of [home, homeAlias]) {
			clearFsCache();
			const [mcps, discoveredSettings, hooks, commands, skills, tools, extModules, extensions, prompts, contexts] =
				await Promise.all([
					loadCapability<MCPServer>(mcpCapability.id, { cwd }),
					loadCapability<DiscoveredSettings>(settingsCapability.id, { cwd }),
					loadCapability<Hook>(hookCapability.id, { cwd }),
					loadCapability<SlashCommand>(slashCommandCapability.id, { cwd }),
					loadCapability<Skill>(skillCapability.id, { cwd }),
					loadCapability<CustomTool>(toolCapability.id, { cwd }),
					loadCapability<ExtensionModule>(extensionModuleCapability.id, { cwd }),
					loadCapability<Extension>(extensionCapability.id, { cwd }),
					loadCapability<SystemPrompt>(systemPromptCapability.id, { cwd }),
					loadCapability<ContextFile>(contextFileCapability.id, { cwd }),
				]);

			// ~/.claude/.mcp.json is project-only Claude syntax: the user source reads ~/.claude.json
			// and ~/.claude/mcp.json, so claude-dir-mcp must not appear at either level.
			expect(foreign(mcps.all).map(item => ({ name: item.name, level: item._source.level }))).toEqual([
				{ name: "claude-mcp", level: "user" },
				{ name: "gemini-user-mcp", level: "user" },
			]);
			expect(foreign(mcps.items)).toHaveLength(2);

			expect(
				foreign(discoveredSettings.all).map(item => ({ provider: item._source.provider, level: item.level })),
			).toEqual([
				{ provider: "claude", level: "user" },
				{ provider: "gemini", level: "user" },
			]);
			expect(foreign(discoveredSettings.items)).toHaveLength(2);

			expect(foreign(hooks.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "Bash.sh", level: "user" },
			]);
			expect(foreign(commands.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "deploy", level: "user" },
			]);
			expect(foreign(skills.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "user-skill", level: "user" },
			]);
			expect(foreign(tools.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "user-tool", level: "user" },
			]);
			// getExtensionNameFromPath strips the file extension; an index.ts takes its directory name.
			expect(foreign(extModules.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "user-ext", level: "user" },
				{ name: "gem-ext", level: "user" },
			]);
			expect(foreign(extensions.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "gem-ext", level: "user" },
			]);
			expect(foreign(prompts.all).map(item => ({ provider: item._source.provider, level: item.level }))).toEqual([
				{ provider: "claude", level: "user" },
				{ provider: "gemini", level: "user" },
			]);
			expect(foreign(contexts.all).map(item => ({ provider: item._source.provider, level: item.level }))).toEqual([
				{ provider: "claude", level: "user" },
				{ provider: "gemini", level: "user" },
			]);
		}
	});

	test("preserves named user capability toggles without exposing disabled user capabilities as project when cwd is home or a symlink", async () => {
		await writeFile(path.join(home, ".claude", "commands", "user-cmd.md"), "User command body\n");
		await writeFile(
			path.join(home, ".claude", "skills", "user-skill", "SKILL.md"),
			"---\nname: user-skill\ndescription: User skill\n---\nUser skill body\n",
		);
		await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-user-model" }));

		// 1. Only skills.enableClaudeUser; commands.enableClaudeUser off while project commands stay on.
		await bindSettings({
			"skills.enableClaudeUser": true,
			"commands.enableClaudeUser": false,
			"commands.enableClaudeProject": true,
		});

		for (const cwd of [home, homeAlias]) {
			clearFsCache();
			const [skills, commands, discoveredSettings] = await Promise.all([
				loadCapability<Skill>(skillCapability.id, { cwd }),
				loadCapability<SlashCommand>(slashCommandCapability.id, { cwd }),
				loadCapability<DiscoveredSettings>(settingsCapability.id, { cwd }),
			]);
			expect(foreign(skills.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "user-skill", level: "user" },
			]);
			expect(foreign(commands.all)).toEqual([]);
			expect(foreign(discoveredSettings.all)).toEqual([]);
		}

		// 2. Only commands.enableClaudeUser; skills.enableClaudeUser off.
		await bindSettings({
			"skills.enableClaudeUser": false,
			"commands.enableClaudeUser": true,
			"commands.enableClaudeProject": true,
		});

		for (const cwd of [home, homeAlias]) {
			clearFsCache();
			const [skills, commands, discoveredSettings] = await Promise.all([
				loadCapability<Skill>(skillCapability.id, { cwd }),
				loadCapability<SlashCommand>(slashCommandCapability.id, { cwd }),
				loadCapability<DiscoveredSettings>(settingsCapability.id, { cwd }),
			]);
			expect(foreign(skills.all)).toEqual([]);
			expect(foreign(commands.all).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "user-cmd", level: "user" },
			]);
			expect(foreign(discoveredSettings.all)).toEqual([]);
		}
	});

	test("nested projects preserve project commands, settings, MCP, hooks, context, and skill ancestor walks across symlinks", async () => {
		// Populate home user configs (should stay excluded when user source is disabled)
		await writeFile(
			path.join(home, ".claude", ".mcp.json"),
			JSON.stringify({ mcpServers: { "home-claude-mcp": { command: "echo", args: ["home"] } } }),
		);
		await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "home-model" }));
		await writeFile(path.join(home, ".claude", "hooks", "pre", "HomeHook.sh"), "#!/bin/sh\nexit 0\n");
		await writeFile(path.join(home, ".claude", "commands", "home-cmd.md"), "Home command\n");
		await writeFile(
			path.join(home, ".claude", "skills", "home-skill", "SKILL.md"),
			"---\nname: home-skill\ndescription: Home skill\n---\nHome skill\n",
		);
		await writeFile(
			path.join(home, ".gemini", "settings.json"),
			JSON.stringify({
				theme: "home-theme",
				mcpServers: { "home-gemini-mcp": { command: "echo", args: ["home-gemini"] } },
			}),
		);

		// Create a workspace -> project -> subdir hierarchy inside home
		const workspace = path.join(home, "workspace");
		const project = path.join(workspace, "project");
		const subdir = path.join(project, "packages", "pkg-a");
		await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
		await fs.mkdir(subdir, { recursive: true });

		await writeFile(
			path.join(workspace, ".claude", "skills", "workspace-skill", "SKILL.md"),
			"---\nname: workspace-skill\ndescription: Workspace ancestor skill\n---\nWorkspace skill\n",
		);
		await writeFile(
			path.join(project, ".claude", "skills", "project-skill", "SKILL.md"),
			"---\nname: project-skill\ndescription: Project skill\n---\nProject skill\n",
		);
		await writeFile(path.join(project, ".claude", "CLAUDE.md"), "Project Claude context\n");
		await writeFile(
			path.join(project, ".claude", ".mcp.json"),
			JSON.stringify({ mcpServers: { "project-claude-mcp": { command: "echo", args: ["project"] } } }),
		);
		await writeFile(path.join(project, ".claude", "settings.json"), JSON.stringify({ model: "project-model" }));
		await writeFile(path.join(project, ".claude", "hooks", "pre", "ProjectHook.sh"), "#!/bin/sh\nexit 0\n");
		await writeFile(path.join(project, ".claude", "commands", "project-cmd.md"), "Project command\n");

		await writeFile(path.join(project, ".gemini", "GEMINI.md"), "Project Gemini context\n");
		await writeFile(
			path.join(project, ".gemini", "settings.json"),
			JSON.stringify({
				theme: "project-theme",
				mcpServers: { "project-gemini-mcp": { command: "echo", args: ["project-gemini"] } },
			}),
		);

		const aliasProject = path.join(homeAlias, "workspace", "project");
		const aliasSubdir = path.join(aliasProject, "packages", "pkg-a");

		for (const projectCwd of [project, aliasProject]) {
			clearFsCache();
			const [mcps, discoveredSettings, hooks, commands, contexts] = await Promise.all([
				loadCapability<MCPServer>(mcpCapability.id, { cwd: projectCwd }),
				loadCapability<DiscoveredSettings>(settingsCapability.id, { cwd: projectCwd }),
				loadCapability<Hook>(hookCapability.id, { cwd: projectCwd }),
				loadCapability<SlashCommand>(slashCommandCapability.id, { cwd: projectCwd }),
				loadCapability<ContextFile>(contextFileCapability.id, { cwd: projectCwd }),
			]);

			expect(foreign(mcps.items).map(item => ({ name: item.name, level: item._source.level }))).toEqual([
				{ name: "project-claude-mcp", level: "project" },
				{ name: "project-gemini-mcp", level: "project" },
			]);
			expect(
				foreign(discoveredSettings.items).map(item => ({ provider: item._source.provider, level: item.level })),
			).toEqual([
				{ provider: "claude", level: "project" },
				{ provider: "gemini", level: "project" },
			]);
			expect(foreign(hooks.items).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "ProjectHook.sh", level: "project" },
			]);
			expect(foreign(commands.items).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "project-cmd", level: "project" },
			]);
			// Both project context files are discovered at project level; the capability keeps one
			// project file per depth, so the higher-priority Claude file (80) shadows Gemini (60).
			expect(foreign(contexts.all).map(item => ({ provider: item._source.provider, level: item.level }))).toEqual([
				{ provider: "claude", level: "project" },
				{ provider: "gemini", level: "project" },
			]);
			expect(foreign(contexts.items).map(item => ({ provider: item._source.provider, level: item.level }))).toEqual([
				{ provider: "claude", level: "project" },
			]);
		}

		// Inside a repository the skill ancestor walk stops at the repo root (workspace/.git).
		for (const nestedCwd of [subdir, aliasSubdir]) {
			clearFsCache();
			const skills = await loadCapability<Skill>(skillCapability.id, { cwd: nestedCwd });
			expect(foreign(skills.items).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "project-skill", level: "project" },
				{ name: "workspace-skill", level: "project" },
			]);
		}

		// Outside any repository the walk reaches home and must skip ~/.claude/skills (home-skill).
		const loose = path.join(home, "loose");
		await writeFile(
			path.join(loose, ".claude", "skills", "loose-skill", "SKILL.md"),
			"---\nname: loose-skill\ndescription: Loose ancestor skill\n---\nLoose skill\n",
		);
		await fs.mkdir(path.join(loose, "nested"), { recursive: true });
		for (const looseCwd of [path.join(loose, "nested"), path.join(homeAlias, "loose", "nested")]) {
			clearFsCache();
			const skills = await loadCapability<Skill>(skillCapability.id, { cwd: looseCwd });
			expect(foreign(skills.items).map(item => ({ name: item.name, level: item.level }))).toEqual([
				{ name: "loose-skill", level: "project" },
			]);
		}
	});
});
