import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { disableUserSource, enableUserSource } from "@oh-my-pi/pi-coding-agent/capability";
import { type Skill as CapabilitySkill, skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { getCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { getWslWindowsHomeCandidate, runHostProbe } from "@oh-my-pi/pi-coding-agent/discovery/agents";
import {
	allowsSkillTokens,
	type LoadSkillsResult,
	loadSkills,
	loadSkillsFromDir,
	parseSkillInvocations,
	type SkillInvocationResolver,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-tui/autocomplete";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";
import { skillActivationMatcher } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
const fixturesDir = path.resolve(import.meta.dirname, "fixtures/skills");
const collisionFixturesDir = path.resolve(import.meta.dirname, "fixtures/skills-collision");

const longSkillName = "this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard";
const expectedFixtureSkillOrder: string[] = [
	"bad--name",
	"different-name",
	"Invalid_Name",
	longSkillName,
	"unknown-field",
	"valid-skill",
];

/**
 * Disable every named built-in skill source. Used by `loadSkills` option tests
 * that need to isolate a custom directory or assert "no built-in leakage".
 * Plugin providers (`omp-plugins`, `claude-plugins`, `agent-plugins`) have no
 * toggle; the file-wide isolated home below keeps the developer's real plugin
 * installs out of every assertion.
 */
const DISABLE_ALL_BUILTIN_SKILLS = {
	enableCodexUser: false,
	enableClaudeUser: false,
	enableClaudeProject: false,
	enablePiUser: false,
	enablePiProject: false,
	enableAgentsUser: false,
	enableAgentsProject: false,
};

// Every provider resolves user-level roots from `os.homedir()` (HOME on POSIX,
// USERPROFILE on Windows) and the agent dir; point both at an empty temp home
// so real `~/.omp/plugins`, `~/.claude/plugins`, and `~/.agents/skills`
// installs never leak into these tests. On POSIX, Bun fixes `os.homedir()` at
// process start, so setting HOME alone is not enough; spy on it as well.
const isolatedEnvKeys = [
	"HOME",
	"USERPROFILE",
	"CLAUDE_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"OMP_PROFILE",
	"PI_PROFILE",
] as const;
const originalEnv: Record<string, string | undefined> = Object.fromEntries(
	isolatedEnvKeys.map(key => [key, process.env[key]]),
);
let isolatedHome = "";
// Re-armed before every test: an inner test's `mockRestore()` on its own
// `os.homedir` spy restores the real function, not this one.
const isolateHomedir = () => spyOn(os, "homedir").mockReturnValue(isolatedHome);

beforeAll(async () => {
	isolatedHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-skills-home-")));
	isolateHomedir();
	for (const key of ["HOME", "USERPROFILE"] as const) {
		process.env[key] = isolatedHome;
		Bun.env[key] = isolatedHome;
	}
	delete process.env.CLAUDE_CONFIG_DIR;
	delete Bun.env.CLAUDE_CONFIG_DIR;
	setAgentDir(path.join(isolatedHome, ".omp", "agent"));
});

beforeEach(() => {
	isolateHomedir();
});

afterAll(async () => {
	for (const key of isolatedEnvKeys) restoreEnvValue(key, originalEnv[key]);
	isolateHomedir().mockRestore();
	__resetDirsFromEnvForTests();
	await removeWithRetries(isolatedHome);
});

describe("skills", () => {
	describe("loadSkillsFromDir", () => {
		let fixtureRoot: LoadSkillsResult;

		beforeAll(async () => {
			fixtureRoot = await loadSkillsFromDir({ dir: fixturesDir, source: "test" });
		});

		const loadFixtureRoot = async () => fixtureRoot;
		it("should load a valid skill from a skills root", async () => {
			const { skills, warnings } = await loadFixtureRoot();
			const validSkill = skills.find(skill => skill.name === "valid-skill");

			expect(validSkill).toBeDefined();
			expect(validSkill?.description).toBe("A valid skill for testing purposes.");
			expect(validSkill?.source).toBe("test");
			expect(warnings).toHaveLength(0);
		});

		it("should return skills sorted by name (case-insensitive)", async () => {
			const { skills } = await loadFixtureRoot();
			const names = skills.map(skill => skill.name);

			expect(names).toEqual(expectedFixtureSkillOrder);
		});

		it("should return empty for non-existent directory", async () => {
			const { skills, warnings } = await loadSkillsFromDir({
				dir: "/non/existent/path",
				source: "test",
			});
			expect(skills).toHaveLength(0);
			expect(warnings).toHaveLength(0);
		});

		it("should return empty when scanning a single skill directory directly", async () => {
			const { skills } = await loadSkillsFromDir({
				dir: path.join(fixturesDir, "valid-skill"),
				source: "test",
			});

			expect(skills).toHaveLength(0);
		});
	});

	describe("loadSkills with options", () => {
		let customDirectorySkills: LoadSkillsResult;

		beforeAll(async () => {
			customDirectorySkills = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [fixturesDir],
			});
		});
		it("should load from customDirectories only when built-ins disabled", async () => {
			const { skills } = customDirectorySkills;
			expect(skills.length).toBeGreaterThan(0);
			// Custom directory skills have source "custom:user"
			expect(skills.every(s => s.source.startsWith("custom"))).toBe(true);
		});

		it("should return customDirectory skills sorted by name (case-insensitive)", async () => {
			const { skills } = customDirectorySkills;

			expect(skills.map(s => s.name)).toEqual(expectedFixtureSkillOrder);
		});

		it("should keep user Claude skills when project .claude/skills is missing", async () => {
			const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
			delete process.env.CLAUDE_CONFIG_DIR;
			delete Bun.env.CLAUDE_CONFIG_DIR;
			const tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-home-"));
			const tempProjectDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-project-"));
			enableUserSource("claude");

			try {
				const userSkillDir = path.join(tempHomeDir, ".claude", "skills", "user-only-skill");
				await fs.mkdir(userSkillDir, { recursive: true });
				await fs.writeFile(
					path.join(userSkillDir, "SKILL.md"),
					[
						"---",
						"name: user-only-skill",
						"description: User-only Claude skill",
						"---",
						"",
						"# User-only skill",
					].join("\n"),
				);

				const capability = getCapability<CapabilitySkill>(skillCapability.id);
				expect(capability).toBeDefined();
				const claudeProvider = capability?.providers.find(provider => provider.id === "claude");
				expect(claudeProvider).toBeDefined();

				const result = await claudeProvider!.load({ cwd: tempProjectDir, home: tempHomeDir, repoRoot: null });
				expect(result.items.some(skill => skill.name === "user-only-skill" && skill.level === "user")).toBe(true);
			} finally {
				disableUserSource("claude");
				restoreEnvValue("CLAUDE_CONFIG_DIR", originalClaudeConfigDir);
				await removeWithRetries(tempProjectDir);
				await removeWithRetries(tempHomeDir);
			}
		});

		// Regression for issue #2401: a user who disables the named third-party
		// CLI toggles (codex/claude/native) MUST still see skills from the
		// canonical OMP-native `~/.agent[s]/skills` (the `agents` provider).
		// Pre-fix `loadSkills` gated `agents` on `anyBuiltInSkillSourceEnabled`,
		// so flipping the five third-party toggles off silently disabled it.
		it("should still load ~/.agents/skills when codex/claude/native toggles are off (#2401)", async () => {
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agents-home-"));
			const tempCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agents-cwd-"));
			const skillDir = path.join(tempHome, ".agents", "skills", "user-agents-skill");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				path.join(skillDir, "SKILL.md"),
				["---", "description: Loaded from ~/.agents/skills", "---", "", "# user-agents-skill"].join("\n"),
			);
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(tempHome);
			try {
				const { skills } = await loadSkills({
					enableCodexUser: false,
					enableClaudeUser: false,
					enableClaudeProject: false,
					enablePiUser: false,
					enablePiProject: false,
					// enableAgentsUser/enableAgentsProject left at their default-true value
					cwd: tempCwd,
				});
				expect(skills.some(s => s.name === "user-agents-skill" && s.source === "agents:user")).toBe(true);
			} finally {
				homedirSpy.mockRestore();
				await removeWithRetries(tempHome);
				await removeWithRetries(tempCwd);
			}
		});

		// The WSL candidate maps USERPROFILE to `/mnt/<drive>/...`, which a Windows
		// host cannot resolve; the pure mapping is covered by the tests below.
		it.skipIf(process.platform === "win32")(
			"should load Windows host ~/.agents/skills when running under WSL (#3779)",
			async () => {
				const tempHostHome = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agents-wsl-host-"));
				const tempCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agents-wsl-cwd-"));
				const skillDir = path.join(tempHostHome, ".agents", "skills", "wsl-host-skill");
				await fs.mkdir(skillDir, { recursive: true });
				await fs.writeFile(
					path.join(skillDir, "SKILL.md"),
					["---", "description: Loaded from WSL host USERPROFILE", "---", "", "# wsl-host-skill"].join("\n"),
				);
				const previousWslDistroName = process.env.WSL_DISTRO_NAME;
				const previousWslInterop = process.env.WSL_INTEROP;
				const previousUserProfile = process.env.USERPROFILE;
				const previousPlatform = process.platform;
				Object.defineProperty(process, "platform", { value: "linux" });
				process.env.WSL_DISTRO_NAME = "Ubuntu";
				delete process.env.WSL_INTEROP;
				process.env.USERPROFILE = tempHostHome;
				try {
					const { skills } = await loadSkills({
						enableCodexUser: false,
						enableClaudeUser: false,
						enableClaudeProject: false,
						enablePiUser: false,
						enablePiProject: false,
						cwd: tempCwd,
					});
					const skill = skills.find(s => s.name === "wsl-host-skill");
					expect(skill?.source).toBe("agents:user");
					expect(skill?.filePath).toBe(path.join(skillDir, "SKILL.md"));
				} finally {
					if (previousWslDistroName === undefined) delete process.env.WSL_DISTRO_NAME;
					else process.env.WSL_DISTRO_NAME = previousWslDistroName;
					if (previousWslInterop === undefined) delete process.env.WSL_INTEROP;
					else process.env.WSL_INTEROP = previousWslInterop;
					if (previousUserProfile === undefined) delete process.env.USERPROFILE;
					else process.env.USERPROFILE = previousUserProfile;
					Object.defineProperty(process, "platform", { value: previousPlatform });
					await removeWithRetries(tempHostHome);
					await removeWithRetries(tempCwd);
				}
			},
		);

		it("converts Windows USERPROFILE paths to the default WSL mount (#3779)", () => {
			const resolved = getWslWindowsHomeCandidate({
				platform: "linux",
				env: { WSL_DISTRO_NAME: "Ubuntu", USERPROFILE: "C:\\Users\\alice" },
				wslPath: () => undefined,
			});

			expect(resolved).toBe("/mnt/c/Users/alice");
		});

		it("resolves the Windows profile through interop when USERPROFILE is not exported (#3779)", () => {
			const resolved = getWslWindowsHomeCandidate({
				platform: "linux",
				env: { WSL_DISTRO_NAME: "Ubuntu" },
				windowsUserProfile: () => "C:\\Users\\alice",
				wslPath: () => "/mnt/c/Users/alice",
			});

			expect(resolved).toBe("/mnt/c/Users/alice");
		});

		it("kills a host probe that never exits instead of blocking startup (#8402)", () => {
			// Integration test against real OS timer behavior: the contract is that
			// runHostProbe's spawnSync `timeout` actually kills a genuinely blocked
			// child. Injecting a short deadline preserves that native lifecycle
			// coverage without paying the production discovery budget.
			const start = performance.now();
			const result = runHostProbe([process.execPath, "-e", "await Bun.sleep(60_000)"], 25);
			const elapsed = performance.now() - start;
			expect(result).toBeUndefined();
			// Loose bound proves the probe returned via its timeout, not the child.
			expect(elapsed).toBeLessThan(1_000);
		});

		it("returns trimmed stdout for a host probe that succeeds (#8402)", () => {
			const result = runHostProbe([process.execPath, "-e", "process.stdout.write('  host-home  ')"]);
			expect(result).toBe("host-home");
		});

		it("respects an explicit enableAgentsUser: false (#2401)", async () => {
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agents-home-off-"));
			const tempCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agents-cwd-off-"));
			const skillDir = path.join(tempHome, ".agents", "skills", "opted-out");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				path.join(skillDir, "SKILL.md"),
				["---", "description: Should be filtered out", "---", "", "# opted-out"].join("\n"),
			);
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(tempHome);
			try {
				const { skills } = await loadSkills({
					...DISABLE_ALL_BUILTIN_SKILLS,
					enableAgentsUser: false,
					cwd: tempCwd,
				});
				expect(skills.some(s => s.name === "opted-out")).toBe(false);
			} finally {
				homedirSpy.mockRestore();
				await removeWithRetries(tempHome);
				await removeWithRetries(tempCwd);
			}
		});

		// Regression for PR #2405 review: the fall-through gate used by
		// unknown third-party providers (opencode/github/claude-plugins/...)
		// MUST NOT consider the OMP-native `enableAgentsUser`/`...Project`
		// toggles. Otherwise a user who disables Codex/Claude/Pi to silence
		// third-party CLI noise but keeps the default agents toggles on still
		// sees opencode skills resurface via the fallback branch.
		it("does not re-enable third-party providers via the agents toggles (PR #2405)", async () => {
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "pi-opencode-home-"));
			const tempCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-opencode-cwd-"));
			const opencodeSkillDir = path.join(tempHome, ".config", "opencode", "skills", "leaked-opencode");
			await fs.mkdir(opencodeSkillDir, { recursive: true });
			await fs.writeFile(
				path.join(opencodeSkillDir, "SKILL.md"),
				["---", "description: Should be filtered by third-party gate", "---", "", "# leaked-opencode"].join("\n"),
			);
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(tempHome);
			try {
				const { skills } = await loadSkills({
					enableCodexUser: false,
					enableClaudeUser: false,
					enableClaudeProject: false,
					enablePiUser: false,
					enablePiProject: false,
					// enableAgentsUser / enableAgentsProject default true
					cwd: tempCwd,
				});
				expect(skills.some(s => s.name === "leaked-opencode")).toBe(false);
			} finally {
				homedirSpy.mockRestore();
				await removeWithRetries(tempHome);
				await removeWithRetries(tempCwd);
			}
		});

		it("should filter out ignoredSkills", async () => {
			const { skills } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [fixturesDir],
				ignoredSkills: ["valid-skill"],
			});
			expect(skills.some(s => s.name === "valid-skill")).toBe(false);
		});

		it("should support glob patterns in ignoredSkills", async () => {
			const { skills } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [fixturesDir],
				ignoredSkills: ["valid-*"],
			});
			expect(skills.every(s => !s.name.startsWith("valid-"))).toBe(true);
		});

		it("should skip skills disabled via frontmatter", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-disabled-skill-"));
			const skillDir = path.join(tempDir, "disabled-skill");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				path.join(skillDir, "SKILL.md"),
				`---
name: disabled-skill
description: Should not be discovered.
enabled: false
---

# Disabled Skill
`,
			);

			try {
				const { skills } = await loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories: [tempDir] });
				expect(skills.some(s => s.name === "disabled-skill")).toBe(false);
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("should hide skills with disable-model-invocation frontmatter (Agent Skills spec)", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-dmi-skill-"));
			const skillDir = path.join(tempDir, "hidden-by-spec");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				path.join(skillDir, "SKILL.md"),
				`---\nname: hidden-by-spec\ndescription: Should be hidden via Agent Skills standard field.\ndisable-model-invocation: true\n---\n\n# Hidden Skill\n`,
			);

			try {
				const { skills } = await loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories: [tempDir] });
				const skill = skills.find(s => s.name === "hidden-by-spec");
				expect(skill).toBeDefined();
				expect(skill!.hide).toBe(true);
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("validates frontmatter triggers and wraps into activation patterns", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-activation-skill-"));
			const skillDir = path.join(tempDir, "activation-skill");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				path.join(skillDir, "SKILL.md"),
				[
					"---",
					"name: activation-skill",
					"description: Declares triggers and wraps.",
					"triggers:",
					"  - '^\\s*(исследуй|investigate)\\b'",
					"  - 'доведи до конца'",
					"wraps:",
					"  bash: ['(^|[;&|]\\s*)bwp\\s']",
					"  eval: '\\bbrowser\\.open\\('",
					"  my-tool: 'deploy'",
					"---",
					"",
					"# Activation",
					"",
				].join("\n"),
			);
			const matches = (source: string | undefined, input: string, ignoreCase: boolean) =>
				skillActivationMatcher(source ?? "", ignoreCase).matchLines(input).rules.length > 0;

			try {
				const { skills, warnings } = await loadSkills({
					...DISABLE_ALL_BUILTIN_SKILLS,
					customDirectories: [tempDir],
				});
				const skill = skills.find(s => s.name === "activation-skill");
				expect(warnings.filter(w => w.skillPath.startsWith(tempDir))).toEqual([]);
				expect(skill?.triggers).toEqual(["^\\s*(исследуй|investigate)\\b", "доведи до конца"]);
				// Unicode-aware `\b` and case folding: the trigger matches a capitalized Cyrillic verb.
				expect(matches(skill?.triggers?.[0], "  Исследуй рынок", true)).toBe(true);
				expect(matches(skill?.triggers?.[0], "не исследуй", true)).toBe(false);
				expect(matches(skill?.triggers?.[1], "ДОВЕДИ ДО КОНЦА задачу", true)).toBe(true);
				// Tool names keep their exact frontmatter spelling (no kebab-to-camel normalization).
				expect([...(skill?.wraps?.keys() ?? [])]).toEqual(["bash", "eval", "my-tool"]);
				expect(matches(skill?.wraps?.get("bash")?.[0], "cd /tmp && bwp list items --search x", false)).toBe(true);
				expect(matches(skill?.wraps?.get("bash")?.[0], "echo bwpx", false)).toBe(false);
				expect(matches(skill?.wraps?.get("eval")?.[0], "await browser.open({ url })", false)).toBe(true);
				expect(skill?.wraps?.get("my-tool")).toEqual(["deploy"]);
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("loads a skill with malformed activation frontmatter, warning and keeping the valid patterns", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-activation-invalid-"));
			const skillDir = path.join(tempDir, "broken-activation");
			const skillFile = path.join(skillDir, "SKILL.md");
			await fs.mkdir(skillDir, { recursive: true });
			const tooMany = Array.from({ length: 17 }, (_, index) => `'p${index}'`).join(", ");
			await fs.writeFile(
				skillFile,
				[
					"---",
					"name: broken-activation",
					"description: Declares unusable triggers and wraps.",
					`triggers: ['(unclosed', 'fine', 42, 'a(?=b)', '${"x".repeat(257)}']`,
					`wraps: { bash: [${tooMany}], eval: 7 }`,
					"---",
					"",
					"# Broken",
					"",
				].join("\n"),
			);

			try {
				for (const { skills, warnings } of [
					await loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories: [tempDir] }),
					await loadSkillsFromDir({ dir: tempDir, source: "custom:user" }),
				]) {
					const skill = skills.find(s => s.name === "broken-activation");
					expect(skill).toBeDefined();
					expect(skill?.triggers).toEqual(["fine"]);
					expect(skill?.wraps?.get("bash")).toHaveLength(16);
					expect(skill?.wraps?.has("eval")).toBe(false);
					const messages = warnings.filter(w => w.skillPath === skillFile).map(w => w.message);
					expect(messages).toHaveLength(6);
					expect(messages[0]).toStartWith('"triggers" skips invalid pattern "(unclosed"');
					expect(messages[1]).toBe('"triggers" skips a pattern that is not a non-empty string');
					// Look-around has no linear-time implementation and is refused.
					expect(messages[2]).toStartWith('"triggers" skips invalid pattern "a(?=b)"');
					expect(messages[3]).toBe('"triggers" skips a pattern longer than 256 characters');
					expect(messages[4]).toBe('"wraps.bash" keeps the first 16 of 17 patterns');
					expect(messages[5]).toBe('"wraps.eval" must be a pattern string or a list of pattern strings');
				}
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("rejects a non-map wraps value", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-activation-wraps-"));
			const skillFile = path.join(tempDir, "scalar-wraps", "SKILL.md");
			await fs.mkdir(path.dirname(skillFile), { recursive: true });
			await fs.writeFile(
				skillFile,
				"---\nname: scalar-wraps\ndescription: Bad wraps.\nwraps: 'bash'\n---\n\n# Bad\n",
			);
			try {
				const { skills, warnings } = await loadSkillsFromDir({ dir: tempDir, source: "custom:user" });
				expect(skills.find(s => s.name === "scalar-wraps")?.wraps).toBeUndefined();
				expect(warnings.filter(w => w.skillPath === skillFile).map(w => w.message)).toEqual([
					'"wraps" must map tool names to patterns',
				]);
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("adds no activation fields to skills that declare neither key", async () => {
			const { skills } = await loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories: [fixturesDir] });
			expect(skills.length).toBeGreaterThan(0);
			for (const skill of skills) {
				expect("triggers" in skill).toBe(false);
				expect("wraps" in skill).toBe(false);
			}
		});

		it("should let ignoredSkills override includeSkills", async () => {
			const { skills } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [fixturesDir],
				includeSkills: ["valid-*"],
				ignoredSkills: ["valid-skill"],
			});
			expect(skills.every(s => s.name !== "valid-skill")).toBe(true);
		});
	});

	it("should expand ~ in customDirectories", async () => {
		const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "pi-skills-home-"));
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(fakeHome);
		const tempHomeSkillsDir = await fs.mkdtemp(path.join(fakeHome, ".pi-skills-test-"));
		const relativeToHome = path.relative(fakeHome, tempHomeSkillsDir);
		const tildeDir = `~/${relativeToHome.split(path.sep).join("/")}`;
		const skillDir = path.join(tempHomeSkillsDir, "tilde-skill");
		const skillPath = path.join(skillDir, "SKILL.md");
		await fs.mkdir(skillDir, { recursive: true });
		await fs.writeFile(
			skillPath,
			`---
name: tilde-skill
description: Skill loaded from a tilde-expanded custom directory.
---

# Tilde Skill
`,
		);

		try {
			const { skills: withTilde } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [tildeDir],
			});
			const { skills: withoutTilde } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [tempHomeSkillsDir],
			});
			expect(withTilde.length).toBe(withoutTilde.length);
			expect(withTilde.some(skill => skill.name === "tilde-skill")).toBe(true);
		} finally {
			homedirSpy.mockRestore();
			await removeWithRetries(fakeHome);
		}
	});

	it("should return empty when all sources disabled and no custom dirs", async () => {
		const { skills } = await loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS });
		expect(skills).toHaveLength(0);
	});

	it("should filter skills with includeSkills glob patterns", async () => {
		// Load all skills from fixtures
		const { skills: allSkills } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [fixturesDir],
		});
		expect(allSkills.length).toBeGreaterThan(0);

		// Filter to only include "valid-skill"
		const { skills: filtered } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [fixturesDir],
			includeSkills: ["valid-skill"],
		});
		expect(filtered).toHaveLength(1);
		expect(filtered[0].name).toBe("valid-skill");
	});

	it("should support glob patterns in includeSkills", async () => {
		const { skills } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [fixturesDir],
			includeSkills: ["valid-*"],
		});
		expect(skills.length).toBeGreaterThan(0);
		expect(skills.every(s => s.name.startsWith("valid-"))).toBe(true);
	});

	it("should return all skills when includeSkills is empty", async () => {
		const { skills: withEmpty } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [fixturesDir],
			includeSkills: [],
		});
		const { skills: withoutOption } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [fixturesDir],
		});
		expect(withEmpty.length).toBe(withoutOption.length);
	});
});

describe("manual skill visibility", () => {
	const first = path.join(collisionFixturesDir, "first");
	const second = path.join(collisionFixturesDir, "second");

	it("hides exact matches without removing them, while ignored matches are removed", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "manual-skills-"));
		try {
			for (const [name, description] of [
				["valid-skill", "Valid"],
				["other-skill", "Other"],
			]) {
				const dir = path.join(root, name);
				await fs.mkdir(dir, { recursive: true });
				await Bun.write(
					path.join(dir, "SKILL.md"),
					`---\nname: ${name}\ndescription: ${description}\n---\nContent\n`,
				);
			}
			const { skills } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [root],
				manualSkills: ["valid-skill"],
			});
			expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
				["other-skill", false],
				["valid-skill", true],
			]);
			const ignored = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [root],
				manualSkills: ["valid-skill"],
				ignoredSkills: ["valid-skill"],
			});
			expect(ignored.skills.map(skill => skill.name)).toEqual(["other-skill"]);
		} finally {
			await removeWithRetries(root);
		}
	});

	it("only adds hiding on top of frontmatter visibility", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "manual-skills-frontmatter-"));
		try {
			for (const [name, fields] of [
				["hidden", "description: Hidden\nhide: true"],
				["explicit-false", "description: Explicitly visible\nhide: false"],
			]) {
				const dir = path.join(root, name);
				await fs.mkdir(dir, { recursive: true });
				await Bun.write(path.join(dir, "SKILL.md"), `---\nname: ${name}\n${fields}\n---\nContent\n`);
			}
			const { skills } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [root],
				manualSkills: ["explicit-false"],
			});
			expect(skills.map(skill => [skill.name, skill.hide])).toEqual([
				["explicit-false", true],
				["hidden", true],
			]);
		} finally {
			await removeWithRetries(root);
		}
	});

	it("matches raw names through namespaces and collision suffixes", async () => {
		const pair = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
			manualSkills: ["calendar"],
		});
		expect(pair.skills).toHaveLength(2);
		expect(pair.skills.every(skill => skill.hide === true)).toBe(true);
		const nested = path.join(collisionFixturesDir, "nested", "second");
		const triple = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second, nested],
			manualSkills: ["calend*"],
		});
		expect(triple.skills.map(skill => skill.name).sort()).toEqual([
			"calendar",
			"second/calendar",
			"second/calendar~2",
		]);
		expect(triple.skills.every(skill => skill.hide === true)).toBe(true);
	});

	it("matches namespaced final names and drops matches from the system prompt", async () => {
		const { skills } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
			manualSkills: ["second/*"],
		});
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["calendar", false],
			["second/calendar", true],
		]);
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "manual-skills-prompt-"));
		try {
			const prompt = await buildSystemPrompt({
				cwd: project,
				contextFiles: [],
				rules: [],
				toolNames: ["read"],
				skills,
			});
			const text = prompt.systemPrompt.join("\n");
			expect(text).toContain("First calendar skill.");
			expect(text).not.toContain("Second calendar skill.");
		} finally {
			await removeWithRetries(project);
		}
	});

	it("matches the final name of a displaced provider skill", async () => {
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "skills-displaced-manual-"));
		try {
			const providerDir = path.join(project, ".claude", "skills", "calendar");
			const claudeRoot = path.join(project, "x", "claude");
			await fs.mkdir(providerDir, { recursive: true });
			await fs.mkdir(path.join(claudeRoot, "calendar"), { recursive: true });
			await fs.copyFile(path.join(first, "calendar", "SKILL.md"), path.join(providerDir, "SKILL.md"));
			await fs.copyFile(
				path.join(collisionFixturesDir, "nested", "second", "calendar", "SKILL.md"),
				path.join(claudeRoot, "calendar", "SKILL.md"),
			);
			const { skills } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				enableClaudeProject: true,
				cwd: project,
				customDirectories: [second, claudeRoot],
				manualSkills: ["claude/calendar"],
			});
			const byName = new Map(skills.map(skill => [skill.name, skill]));
			expect(byName.get("calendar")?.hide).not.toBe(true);
			expect(byName.get("claude/calendar")?.hide).toBe(true);
			expect(byName.get("claude/calendar~2")?.hide).not.toBe(true);
		} finally {
			await removeWithRetries(project);
		}
	});
});

describe("collision handling", () => {
	const first = path.join(collisionFixturesDir, "first");
	const second = path.join(collisionFixturesDir, "second");
	const mirror = path.join(collisionFixturesDir, "mirror");

	it("keeps the first-admitted skill on its bare name and namespaces the later collision", async () => {
		const { skills, warnings } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
		});
		const names = skills.map(skill => skill.name).sort();
		expect(names).toEqual(["calendar", "second/calendar"]);
		expect(skills.find(skill => skill.name === "calendar")?.filePath).toBe(path.join(first, "calendar", "SKILL.md"));
		expect(skills.find(skill => skill.name === "second/calendar")?.filePath).toBe(
			path.join(second, "calendar", "SKILL.md"),
		);
		const collision = warnings.filter(warning => warning.message.includes("name collision"));
		expect(collision).toHaveLength(1);
		expect(collision.some(w => w.message.includes('available as "second/calendar"'))).toBe(true);
	});

	it("silently collapses an identical same-name skill from another location", async () => {
		const { skills, warnings } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, mirror],
		});
		expect(skills.map(skill => skill.name)).toEqual(["calendar"]);
		expect(skills[0].filePath).toBe(path.join(first, "calendar", "SKILL.md"));
		expect(warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);
	});

	it("silently collapses identical bodies across different namespaces", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skills-mirror-"));
		const thirdDir = path.join(tempDir, "third", "calendar");
		await fs.mkdir(thirdDir, { recursive: true });
		await fs.copyFile(path.join(second, "calendar", "SKILL.md"), path.join(thirdDir, "SKILL.md"));

		try {
			const { skills, warnings } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [first, second, path.join(tempDir, "third")],
			});
			const names = skills.map(skill => skill.name).sort();
			expect(names).toEqual(["calendar", "second/calendar"]);
			const collision = warnings.filter(warning => warning.message.includes("name collision"));
			expect(collision).toHaveLength(1);
			expect(collision.some(w => w.message.includes('available as "second/calendar"'))).toBe(true);
		} finally {
			await removeWithRetries(tempDir);
		}
	});

	it("resolves the bare name to the winner and the collision to its namespaced form", async () => {
		const { skills } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
		});
		const handler = new SkillProtocolHandler();
		const bareSkill = await handler.resolve(parseInternalUrl("skill://calendar")!, { skills });
		expect(bareSkill.content).toContain("Calendar (First)");
		const namespaced = await handler.resolve(parseInternalUrl("skill://second/calendar")!, { skills });
		expect(namespaced.content).toContain("Calendar (Second)");
		const nested = await handler.resolve(parseInternalUrl("skill://second/calendar/SKILL.md")!, { skills });
		expect(nested.content).toContain("Calendar (Second)");
	});

	/** Project with `.claude/skills/calendar` (priority 80) and `.agents/skills/calendar` (priority 70) copied from fixtures. */
	async function projectWithProviderCopies(claudeFrom: string, agentsFrom: string | undefined) {
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "skills-provider-copies-"));
		const claudeFile = path.join(project, ".claude", "skills", "calendar", "SKILL.md");
		await fs.mkdir(path.dirname(claudeFile), { recursive: true });
		await fs.copyFile(claudeFrom, claudeFile);
		let agentsFile: string | undefined;
		if (agentsFrom) {
			agentsFile = path.join(project, ".agents", "skills", "calendar", "SKILL.md");
			await fs.mkdir(path.dirname(agentsFile), { recursive: true });
			await fs.copyFile(agentsFrom, agentsFile);
		}
		return { project, claudeFile, agentsFile };
	}
	const providerOptions = { ...DISABLE_ALL_BUILTIN_SKILLS, enableClaudeProject: true, enableAgentsProject: true };

	it("lets a custom override that matches a namespaced provider alias take the bare name", async () => {
		// .claude (A) holds the bare name, .agents (B) is namespaced, and the custom
		// override is byte-identical to B: it must still override A (#7190), and B's
		// alias is redundant once the override carries the same content.
		const { project, claudeFile } = await projectWithProviderCopies(
			path.join(first, "calendar", "SKILL.md"),
			path.join(second, "calendar", "SKILL.md"),
		);
		try {
			const { skills, warnings } = await loadSkills({
				...providerOptions,
				cwd: project,
				customDirectories: [second],
			});
			expect(skills.map(skill => skill.name).sort()).toEqual(["calendar", "claude/calendar"]);
			expect(skills.find(skill => skill.name === "calendar")?.filePath).toBe(
				path.join(second, "calendar", "SKILL.md"),
			);
			expect(skills.find(skill => skill.name === "claude/calendar")?.filePath).toBe(claudeFile);
			// Only the displacement is reported; the dropped alias's own warning is retracted.
			const collision = warnings.filter(warning => warning.message.includes("name collision"));
			expect(collision).toHaveLength(1);
			expect(collision[0].message).toContain('available as "claude/calendar"');
		} finally {
			await removeWithRetries(project);
		}
	});

	it("drops a provider skill identical to a custom override instead of re-admitting it", async () => {
		const { project } = await projectWithProviderCopies(path.join(first, "calendar", "SKILL.md"), undefined);
		try {
			const { skills, warnings } = await loadSkills({
				...providerOptions,
				cwd: project,
				customDirectories: [mirror],
			});
			expect(skills.map(skill => skill.name)).toEqual(["calendar"]);
			expect(skills[0].filePath).toBe(path.join(mirror, "calendar", "SKILL.md"));
			expect(warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);
		} finally {
			await removeWithRetries(project);
		}
	});

	it("does not silently collapse identical bodies with differing frontmatter", async () => {
		// Same markdown body, different `description` frontmatter: the two
		// skills read differently to the model (and any other frontmatter
		// field, e.g. allowed-tools, could differ too), so a body-only equality
		// check must not treat them as the same skill.
		const dirA = await fs.mkdtemp(path.join(os.tmpdir(), "skills-fm-a-"));
		const dirB = await fs.mkdtemp(path.join(os.tmpdir(), "skills-fm-b-"));
		try {
			const body = "# Calendar\n\nSame body text for both skills.\n";
			await fs.mkdir(path.join(dirA, "calendar"), { recursive: true });
			await Bun.write(
				path.join(dirA, "calendar", "SKILL.md"),
				`---\nname: calendar\ndescription: Description A.\n---\n\n${body}`,
			);
			await fs.mkdir(path.join(dirB, "calendar"), { recursive: true });
			await Bun.write(
				path.join(dirB, "calendar", "SKILL.md"),
				`---\nname: calendar\ndescription: Description B.\n---\n\n${body}`,
			);

			const { skills, warnings } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				customDirectories: [dirA, dirB],
			});
			const nsB = path.basename(dirB);
			const bareEntry = skills.find(skill => skill.name === "calendar");
			const namespacedEntry = skills.find(skill => skill.name === `${nsB}/calendar`);
			expect(bareEntry).toBeDefined();
			expect(namespacedEntry).toBeDefined();
			expect(bareEntry!.filePath).toBe(path.join(dirA, "calendar", "SKILL.md"));
			expect(namespacedEntry!.filePath).toBe(path.join(dirB, "calendar", "SKILL.md"));
			expect(bareEntry!.description).toBe("Description A.");
			expect(namespacedEntry!.description).toBe("Description B.");
			expect(warnings.some(warning => warning.message.includes("name collision"))).toBe(true);
		} finally {
			await removeWithRetries(dirA);
			await removeWithRetries(dirB);
		}
	});

	it("normalizes derived namespaces to a token-safe form", async () => {
		const spaced = await fs.mkdtemp(path.join(os.tmpdir(), "My Skills-"));
		try {
			await fs.mkdir(path.join(spaced, "calendar"), { recursive: true });
			await fs.copyFile(path.join(second, "calendar", "SKILL.md"), path.join(spaced, "calendar", "SKILL.md"));
			const { skills } = await loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories: [first, spaced] });
			const alias = skills.find(skill => skill.filePath.includes("My Skills"));
			// The temp root is "My Skills-<suffix>" → sanitized to "My-Skills-<suffix>".
			expect(alias?.name).toMatch(/^My-Skills-[^/]+\/calendar$/);
			expect(alias?.name).not.toContain(" ");
			const handler = new SkillProtocolHandler();
			const resolved = await handler.resolve(parseInternalUrl(`skill://${alias!.name}`)!, { skills });
			expect(resolved.content).toContain("Calendar (Second)");
			expect(parseSkillInvocations(`/skill:${alias!.name}`, { isSkill: () => true })?.names).toEqual([alias!.name]);
		} finally {
			await removeWithRetries(spaced);
		}
	});

	it("prefers an exact namespaced skill over a bare skill sharing the namespace", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skills-selfnamed-"));
		try {
			// A skills root literally named "calendar" holding a differing "calendar"
			// skill produces the alias "calendar/calendar", distinct from the bare
			// "calendar" winner (`first`, admitted first).
			const selfNamed = path.join(root, "calendar");
			await fs.mkdir(path.join(selfNamed, "calendar"), { recursive: true });
			await fs.copyFile(path.join(second, "calendar", "SKILL.md"), path.join(selfNamed, "calendar", "SKILL.md"));
			const { skills } = await loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories: [first, selfNamed] });
			expect(skills.map(skill => skill.name).sort()).toEqual(["calendar", "calendar/calendar"]);
			const handler = new SkillProtocolHandler();
			const bareSkill = await handler.resolve(parseInternalUrl("skill://calendar")!, { skills });
			expect(bareSkill.content).toContain("Calendar (First)");
			const resolved = await handler.resolve(parseInternalUrl("skill://calendar/calendar")!, { skills });
			expect(resolved.content).toContain("Calendar (Second)");
		} finally {
			await removeWithRetries(root);
		}
	});

	it("keeps every differing skill when two of them share a namespace", async () => {
		const nested = path.join(collisionFixturesDir, "nested", "second");
		const { skills, warnings } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second, nested],
		});
		expect(skills.map(skill => skill.name).sort()).toEqual(["calendar", "second/calendar", "second/calendar~2"]);
		expect(skills.find(skill => skill.name === "calendar")?.filePath).toBe(path.join(first, "calendar", "SKILL.md"));
		expect(skills.find(skill => skill.name === "second/calendar~2")?.filePath).toBe(
			path.join(nested, "calendar", "SKILL.md"),
		);
		expect(warnings.filter(warning => warning.message.includes("name collision"))).toHaveLength(2);
	});

	it("keeps a differing skill whose body matches a genuine ~N raw name", async () => {
		// A legal raw name ending in `~N` must not be read as a generated
		// collision suffix: `tilde-third/foo` differs from both `foo` (bare,
		// tilde-main) and `tilde-second/foo`, so it keeps its own namespace
		// rather than being folded into `tilde-second/foo~2`, whose raw name is
		// `foo~2`, not `foo`.
		const tildeMain = path.join(collisionFixturesDir, "tilde-main");
		const tildeSecond = path.join(collisionFixturesDir, "tilde-second");
		const tildeThird = path.join(collisionFixturesDir, "tilde-third");
		const { skills, warnings } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [tildeMain, tildeSecond, tildeThird],
		});
		expect(skills.map(skill => skill.name).sort()).toEqual([
			"foo",
			"foo~2",
			"tilde-second/foo",
			"tilde-second/foo~2",
			"tilde-third/foo",
		]);
		expect(skills.find(skill => skill.name === "foo")?.filePath).toBe(path.join(tildeMain, "foo", "SKILL.md"));
		expect(skills.find(skill => skill.name === "foo~2")?.filePath).toBe(path.join(tildeMain, "foo-raw", "SKILL.md"));
		expect(skills.find(skill => skill.name === "tilde-second/foo~2")?.filePath).toBe(
			path.join(tildeSecond, "foo-raw", "SKILL.md"),
		);
		expect(skills.find(skill => skill.name === "tilde-third/foo")?.filePath).toBe(
			path.join(tildeThird, "foo", "SKILL.md"),
		);
		expect(warnings.filter(warning => warning.message.includes("name collision"))).toHaveLength(3);
	});

	it("refuses a raw skill name that claims a namespaced address", async () => {
		const squatter = path.join(collisionFixturesDir, "squatter");
		const { skills, warnings } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [squatter, first, second],
		});
		expect(skills.map(skill => skill.name).sort()).toEqual(["calendar", "second/calendar"]);
		expect(skills.find(skill => skill.name === "second/calendar")?.filePath).toBe(
			path.join(second, "calendar", "SKILL.md"),
		);
		expect(warnings.some(warning => warning.message.includes("path separator"))).toBe(true);
	});

	it("rejects reserved names through the direct directory loader", async () => {
		const { skills } = await loadSkillsFromDir({
			dir: path.join(collisionFixturesDir, "squatter"),
			source: "custom:project",
		});
		expect(skills).toEqual([]);
	});

	it("disables a namespaced skill by its own extension id without touching the bare one", async () => {
		const { skills } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
			disabledExtensions: ["skill:second/calendar"],
		});
		expect(skills.map(skill => skill.name)).toEqual(["calendar"]);
	});

	it("matches include patterns against the namespaced name", async () => {
		const { skills } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
			includeSkills: ["second/*"],
		});
		// The bare winner ("calendar") does not match a namespace-only pattern,
		// so only the namespaced loser is included.
		expect(skills.map(skill => skill.name)).toEqual(["second/calendar"]);
		const excluded = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
			ignoredSkills: ["second/*"],
		});
		expect(excluded.skills.map(skill => skill.name)).toEqual(["calendar"]);
	});

	it("keeps the bare winner when includeSkills names it directly", async () => {
		// Regression: on a differing collision, an include pattern matching the
		// bare name must keep the winner instead of dropping it (both sides used
		// to be namespaced, so a bare `include: ["calendar"]` matched neither).
		const { skills } = await loadSkills({
			...DISABLE_ALL_BUILTIN_SKILLS,
			customDirectories: [first, second],
			includeSkills: ["calendar"],
		});
		expect(skills.map(skill => skill.name)).toEqual(["calendar"]);
		expect(skills[0].filePath).toBe(path.join(first, "calendar", "SKILL.md"));
	});

	it("lets a custom-directory skill override a provider skill and keeps a taken namespaced slot suffixed", async () => {
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "skills-displaced-"));
		try {
			// Project-level .claude/skills/calendar (provider "claude"; the dotted
			// home makes its namespace fall back to the provider id) versus a custom
			// root literally named "claude" that derives the same namespace.
			const providerDir = path.join(project, ".claude", "skills", "calendar");
			const claudeRoot = path.join(project, "x", "claude");
			await fs.mkdir(providerDir, { recursive: true });
			await fs.mkdir(path.join(claudeRoot, "calendar"), { recursive: true });
			await fs.copyFile(path.join(first, "calendar", "SKILL.md"), path.join(providerDir, "SKILL.md"));
			await fs.copyFile(
				path.join(collisionFixturesDir, "nested", "second", "calendar", "SKILL.md"),
				path.join(claudeRoot, "calendar", "SKILL.md"),
			);
			const { skills } = await loadSkills({
				...DISABLE_ALL_BUILTIN_SKILLS,
				enableClaudeProject: true,
				cwd: project,
				customDirectories: [second, claudeRoot],
			});
			const byName = new Map(skills.map(skill => [skill.name, skill]));
			// `second` (custom) is admitted first and overrides the provider skill
			// onto "claude/calendar" (#7190). `claudeRoot` (also custom, its own
			// namespace happens to be "claude" too) then collides with that taken
			// slot and falls back to the `~2` suffix.
			expect(byName.get("calendar")?.filePath).toBe(path.join(second, "calendar", "SKILL.md"));
			expect(byName.get("claude/calendar")?.filePath).toBe(path.join(providerDir, "SKILL.md"));
			expect(byName.get("claude/calendar~2")?.filePath).toBe(path.join(claudeRoot, "calendar", "SKILL.md"));
			expect(skills).toHaveLength(3);
		} finally {
			await removeWithRetries(project);
		}
	});
});

describe("parseSkillInvocations", () => {
	const everySkill: SkillInvocationResolver = { isSkill: () => true };
	const parse = (text: string) => parseSkillInvocations(text, everySkill);
	const invocation = (names: string[], args: string, prompt: string, extra?: { unknown?: string[] }) => ({
		names,
		args,
		prompt,
		unknown: extra?.unknown ?? [],
	});

	describe("leading `/skill:<name>` form", () => {
		it("parses a bare leading command", () => {
			expect(parse("/skill:foo")).toEqual(invocation(["foo"], "", "/skill:foo"));
		});

		it("captures everything after the first space as args", () => {
			expect(parse("/skill:foo focus on auth")).toEqual(
				invocation(["foo"], "focus on auth", "/skill:foo focus on auth"),
			);
		});

		it("terminates the name at a newline so a multi-line draft still invokes the skill", () => {
			expect(parse("/skill:foo\nfocus on auth")).toEqual(
				invocation(["foo"], "focus on auth", "/skill:foo\nfocus on auth"),
			);
		});

		it("allows leading whitespace before the `/skill:<name>` command", () => {
			expect(parse("  /skill:foo focus on auth")).toEqual(
				invocation(["foo"], "focus on auth", "/skill:foo focus on auth"),
			);
		});

		it("returns undefined for the bare `/skill:` prefix", () => {
			expect(parse("/skill:")).toBeUndefined();
		});
	});

	describe("mid-prompt `/skill:<name>` form (issue #3913)", () => {
		it("threads surrounding prose through as args when the skill token appears after typed text", () => {
			expect(parse("fix the auth bug /skill:security-scan ")).toEqual(
				invocation(["security-scan"], "fix the auth bug", "fix the auth bug /skill:security-scan"),
			);
		});

		it("collapses prose on both sides of the skill token into a single args string", () => {
			expect(parse("leading /skill:foo trailing")).toEqual(
				invocation(["foo"], "leading trailing", "leading /skill:foo trailing"),
			);
		});

		it("preserves embedded newlines in args when the skill token spans a line break", () => {
			expect(parse("explain this\nthen use /skill:security-scan ")).toEqual(
				invocation(["security-scan"], "explain this\nthen use", "explain this\nthen use /skill:security-scan"),
			);
		});

		it("does not hijack another slash command whose args mention a skill", () => {
			expect(parse("/compact /skill:security-scan")).toBeUndefined();
			expect(parse("/goal set /skill:foo focus on auth")).toBeUndefined();
		});

		it("does not hijack the bash tool (`!cmd`) when the body mentions a skill", () => {
			expect(parse("!echo /skill:reviewer")).toBeUndefined();
			expect(parse("!!echo /skill:reviewer")).toBeUndefined();
			expect(parse("   !echo /skill:reviewer")).toBeUndefined();
		});

		it("does not hijack the python tool (`$ code`) when the body mentions a skill", () => {
			expect(parse("$ run.py /skill:foo")).toBeUndefined();
			expect(parse("$$ run.py /skill:foo")).toBeUndefined();
			expect(parse("$\trun /skill:foo")).toBeUndefined();
		});

		it("still matches when `$` is followed by prose, not a python whitespace sigil", () => {
			// `$echo`, `${HOME}`, and `$200` are not python commands — `pythonCommandPrefixLength`
			// returns 0 for them — so the mid-prompt parser must still see the embedded skill.
			expect(parse("$echo /skill:reviewer")).toEqual(invocation(["reviewer"], "$echo", "$echo /skill:reviewer"));
			// oxlint-disable-next-line no-template-curly-in-string -- testing literal string containing shell variable
			expect(parse("${HOME}/bin /skill:foo")).toEqual(
				// oxlint-disable-next-line no-template-curly-in-string -- testing literal string containing shell variable
				invocation(["foo"], "${HOME}/bin", "${HOME}/bin /skill:foo"),
			);
		});

		it("returns undefined when no `/skill:<name>` token is present", () => {
			expect(parse("no skill token here")).toBeUndefined();
		});

		it("does not match when the slash is glued to a preceding non-whitespace character", () => {
			expect(parse("https://example.com/skill:foo")).toBeUndefined();
		});

		it("parses a collision-namespaced skill mid-prompt", () => {
			// `<namespace>/<name>` is the address a differing same-name skill gets,
			// and mid-prompt completion inserts it, so the token must invoke it.
			expect(parse("fix the bug /skill:superpowers/tdd focus on auth")).toEqual(
				invocation(
					["superpowers/tdd"],
					"fix the bug focus on auth",
					"fix the bug /skill:superpowers/tdd focus on auth",
				),
			);
		});

		it("invokes every skill that mid-prompt completion suggests, namespaced ones included", async () => {
			const provider = new CombinedAutocompleteProvider(
				[
					{ name: "skill:tdd", description: "Local test-driven development" },
					{ name: "skill:superpowers/tdd", description: "Plugin test-driven development" },
				],
				os.tmpdir(),
			);
			const before = "fix the bug /skill:";
			const lines = [`${before} focus on auth`];
			const suggestions = await provider.getSuggestions(lines, 0, before.length);
			const values = suggestions?.items.map(item => item.value) ?? [];
			expect(values).toEqual(expect.arrayContaining(["skill:tdd", "skill:superpowers/tdd"]));

			for (const item of suggestions?.items ?? []) {
				const accepted = provider.applyCompletion(lines, 0, before.length, item, suggestions?.prefix ?? "");
				expect(parse(accepted.lines[0])?.names).toEqual([item.value.slice("skill:".length)]);
			}
		});

		it("rejects mid-prompt skill tokens with more than one namespace segment", () => {
			// Only one `/` is a namespaced name; deeper tokens read as paths.
			expect(parse("see /skill:foo/bar/baz")).toBeUndefined();
			expect(parse("see /skill:foo/")).toBeUndefined();
		});
	});

	describe("leading run of `/skill:<name>` tokens", () => {
		const registered = new Set(["a", "b", "c", "d", "e", "f", "g", "alpha", "beta", "think", "ns/tdd"]);
		const known: SkillInvocationResolver = { isSkill: name => registered.has(name) };
		const withAliases: SkillInvocationResolver = { isSkill: name => registered.has(name), isCommand: () => false };

		it("expands every stacked leading token and keeps only the prose as args", () => {
			expect(parseSkillInvocations("/skill:a /skill:b /skill:c fix the parser", known)).toEqual(
				invocation(["a", "b", "c"], "fix the parser", "/skill:a /skill:b /skill:c fix the parser"),
			);
			expect(parseSkillInvocations("/skill:a\n/skill:ns/tdd\n\ndo it", known)).toEqual(
				invocation(["a", "ns/tdd"], "do it", "/skill:a\n/skill:ns/tdd\n\ndo it"),
			);
		});

		it("expands only the first token of a mid-prompt draft, as before", () => {
			expect(parseSkillInvocations("first /skill:a then\n/skill:ns/tdd and done", known)).toEqual(
				invocation(["a"], "first then\n/skill:ns/tdd and done", "first /skill:a then\n/skill:ns/tdd and done"),
			);
		});

		it("ends the run at an unknown skill, which stays in the args and is reported", () => {
			expect(parseSkillInvocations("/skill:a /skill:b /skill:nope go", known)).toEqual(
				invocation(["a", "b"], "/skill:nope go", "/skill:a /skill:b /skill:nope go", { unknown: ["nope"] }),
			);
			expect(parseSkillInvocations("/skill:a /skill:nope /skill:b go", known)).toEqual(
				invocation(["a"], "/skill:nope /skill:b go", "/skill:a /skill:nope /skill:b go", { unknown: ["nope"] }),
			);
		});

		it("returns undefined when the leading token is unknown", () => {
			expect(parseSkillInvocations("/skill:nope /skill:a go", known)).toBeUndefined();
		});

		it("loads a repeated leading skill once", () => {
			expect(parseSkillInvocations("/skill:a /skill:a /skill:b go", known)).toEqual(
				invocation(["a", "b"], "go", "/skill:a /skill:a /skill:b go"),
			);
		});

		it("loads every distinct skill of a long leading run, with no cap", () => {
			const text = "/skill:a /skill:b /skill:c /skill:d /skill:e /skill:f /think /skill:g go";
			expect(parseSkillInvocations(text, withAliases)).toEqual(
				invocation(
					["a", "b", "c", "d", "e", "f", "think", "g"],
					"go",
					"/skill:a /skill:b /skill:c /skill:d /skill:e /skill:f /skill:think /skill:g go",
				),
			);
		});

		it("keeps skill tokens after the run byte for byte: code fences, quotes and inline code", () => {
			const fenced = "/skill:alpha explain\n```\n/skill:beta\n```";
			expect(parseSkillInvocations(fenced, known)).toEqual(
				invocation(["alpha"], "explain\n```\n/skill:beta\n```", fenced),
			);
			const quoted = '/skill:alpha explain " /skill:beta "';
			expect(parseSkillInvocations(quoted, known)).toEqual(invocation(["alpha"], 'explain " /skill:beta "', quoted));
			const inline = "/skill:alpha explain ` /think `";
			expect(parseSkillInvocations(inline, withAliases)).toEqual(
				invocation(["alpha"], "explain ` /think `", inline),
			);
		});

		it("parses every draft without a leading stack exactly as the single-token parser did", () => {
			// Reference: the single-token parser this one replaced, verbatim.
			const baseParse = (text: string): { name: string; args: string; prompt: string } | undefined => {
				const trimmedStart = text.trimStart();
				const prompt = trimmedStart.trimEnd();
				if (trimmedStart.startsWith("/skill:")) {
					const spaceIndex = trimmedStart.search(/\s/);
					const name =
						spaceIndex === -1
							? trimmedStart.slice("/skill:".length)
							: trimmedStart.slice("/skill:".length, spaceIndex);
					if (!name) return undefined;
					const args = spaceIndex === -1 ? "" : trimmedStart.slice(spaceIndex + 1).trim();
					return { name, args, prompt };
				}
				if (!allowsSkillTokens(trimmedStart)) return undefined;
				const re = /(^|\s)\/skill:([^\s/]+(?:\/[^\s/]+)?)(?=\s|$)/g;
				const match = re.exec(text);
				if (!match) return undefined;
				const before = text.slice(0, match.index + match[1].length).trimEnd();
				const after = text.slice(match.index + match[0].length).trimStart();
				return {
					name: match[2],
					args: [before, after]
						.filter(part => part.length > 0)
						.join(" ")
						.trim(),
					prompt,
				};
			};
			const pieces = [
				"fix",
				"the bug",
				"/skill:a",
				"/skill:b",
				"/skill:nope",
				"/skill:ns/tdd",
				"/skill:",
				"/skill:a/b/c",
				"/a",
				"/think",
				"/tmp/a",
				"```",
				"`",
				'"',
				"'",
				"!",
				"!!",
				"$",
				"$ ",
				"/compact",
				"https://x/skill:a",
				// oxlint-disable-next-line no-template-curly-in-string -- literal shell variable as prose
				"${HOME}",
			];
			const separators = [" ", "  ", "\n", "\t", "", " \n "];
			let seed = 0x5eed;
			const random = (n: number): number => {
				seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0;
				return ((seed >>> 0) % 1_000_003) % n;
			};
			let compared = 0;
			for (let i = 0; i < 6000; i++) {
				let text = random(3) === 0 ? " " : "";
				const count = 1 + random(7);
				for (let k = 0; k < count; k++) {
					text += pieces[random(pieces.length)]!;
					if (k < count - 1) text += separators[random(separators.length)]!;
				}
				const tokens = text.trim().split(/\s+/);
				const leadingSkill = (token: string | undefined) =>
					token !== undefined &&
					((token.startsWith("/skill:") && registered.has(token.slice(7))) || registered.has(token.slice(1)));
				// A leading stack (or a leading bare alias) is the new behavior; everything else must not change.
				if (leadingSkill(tokens[0]) && (leadingSkill(tokens[1]) || !tokens[0]!.startsWith("/skill:"))) continue;
				const base = baseParse(text);
				const expected =
					base && registered.has(base.name)
						? { names: [base.name], args: base.args, prompt: base.prompt }
						: undefined;
				for (const resolver of [known, withAliases]) {
					const parsed = parseSkillInvocations(text, resolver);
					const actual = parsed && { names: parsed.names, args: parsed.args, prompt: parsed.prompt };
					expect({ text, actual }).toEqual({ text, actual: expected });
				}
				compared++;
			}
			expect(compared).toBeGreaterThan(3000);
		});
	});

	describe("bare `/<name>` alias", () => {
		const registered = new Set(["think", "model", "review", "ext-cmd"]);
		const commands = new Set(["model", "ext-cmd", "compact", "goal"]);
		const aliases: SkillInvocationResolver = {
			isSkill: name => registered.has(name),
			isCommand: name => commands.has(name),
		};

		it("expands a leading alias and writes it as `/skill:<name>` in the transcript prompt", () => {
			expect(parseSkillInvocations("/think focus on auth", aliases)).toEqual(
				invocation(["think"], "focus on auth", "/skill:think focus on auth"),
			);
		});

		it("reads aliases only in the leading run, never mid-prompt", () => {
			expect(parseSkillInvocations("fix the bug /review please", aliases)).toBeUndefined();
			expect(parseSkillInvocations("/think explain /review", aliases)).toEqual(
				invocation(["think"], "explain /review", "/skill:think explain /review"),
			);
		});

		it("stacks aliases with `/skill:` tokens", () => {
			expect(parseSkillInvocations("/think /skill:review go", aliases)).toEqual(
				invocation(["think", "review"], "go", "/skill:think /skill:review go"),
			);
		});

		it("keeps a builtin command even when a skill shares its name", () => {
			expect(parseSkillInvocations("/model x", aliases)).toBeUndefined();
			expect(parseSkillInvocations("use /model now", aliases)).toBeUndefined();
		});

		it("keeps an extension command named like a skill", () => {
			expect(parseSkillInvocations("/ext-cmd arg", aliases)).toBeUndefined();
		});

		it("does not read paths as aliases", () => {
			expect(parseSkillInvocations("/tmp/think", aliases)).toBeUndefined();
			expect(parseSkillInvocations("look in /tmp/think and /think/x", aliases)).toBeUndefined();
		});

		it("leaves unregistered names and other leading commands alone", () => {
			expect(parseSkillInvocations("/unknown /think", aliases)).toBeUndefined();
			expect(parseSkillInvocations("/goal set /think", aliases)).toBeUndefined();
			expect(parseSkillInvocations("cd /etc", aliases)).toBeUndefined();
		});

		it("stays literal when aliases are disabled", () => {
			const noAliases: SkillInvocationResolver = { isSkill: name => registered.has(name) };
			expect(parseSkillInvocations("/think focus", noAliases)).toBeUndefined();
			expect(parseSkillInvocations("fix /think now", noAliases)).toBeUndefined();
		});
	});
});
