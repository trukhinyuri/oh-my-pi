// What each model is told about redaction placeholders. A second model that
// reviews the transcript reads the primary's answer through the secret
// boundary, so an answer the agent wrote in full reaches it as `$$…$$`; without
// these lines it reported the placeholder as the agent's defect, and the agent
// then started writing placeholders itself or apologizing for them.
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	ADVISOR_REDACTION_NOTE,
	renderAdvisorDeltaChunks,
	withAdvisorRedactionNote,
} from "@oh-my-pi/pi-coding-agent/advisor/delta-split";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { buildSystemPrompt, type BuildSystemPromptOptions } from "@oh-my-pi/pi-coding-agent/system-prompt";
import advisorSystemPrompt from "../src/prompts/advisor/system.md" with { type: "text" };

const VALUE = "file_271_fixture.txt";

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[{ type: "regex", content: "(?<=\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}", friendlyName: "EnvSecret" }],
		"test-placeholder-key",
	);
}

function chunkTexts(chunks: AgentMessage[] | null): string[] {
	return (chunks ?? []).map(chunk => ((chunk as { content: { text: string }[] }).content[0] as { text: string }).text);
}

function assistant(text: string): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	} as unknown as AgentMessage;
}

function promptOptions(cwd: string, overrides: Partial<BuildSystemPromptOptions>): BuildSystemPromptOptions {
	return {
		cwd,
		contextFiles: [],
		skills: [],
		rules: [],
		toolNames: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		...overrides,
	};
}

describe("redaction placeholder guidance", () => {
	it("tells the advisor a placeholder is never the agent's defect", () => {
		expect(advisorSystemPrompt).toContain("`$$…$$` tokens in transcript");
		expect(advisorSystemPrompt).toContain("redaction placeholders substituted in YOUR copy");
		expect(advisorSystemPrompt).toContain("NEVER report a placeholder as agent's mistake");
		expect(advisorSystemPrompt).toContain("NEVER quote one as required or expected text");
		expect(advisorSystemPrompt).toContain("NEVER tell agent to replace, expand, spell out, or fix it");
	});

	it("labels an advisor update whose text carries a placeholder, once, at its end", () => {
		const secrets = obfuscator();
		const chunks = renderAdvisorDeltaChunks(
			[
				{ role: "user", content: "Which file holds the token?", timestamp: 1 } as AgentMessage,
				assistant(`TOKENFILE=${VALUE}`),
			],
			{ wip: true, includeThinking: false, obfuscator: secrets, advisorRegexSecretValues: new Set() },
		);
		const texts = chunkTexts(chunks);
		const update = texts.join("\n");
		expect(update).not.toContain(VALUE);
		expect(update).toMatch(/TOKENFILE=\$\$ENVSECRET_[A-Z0-9]+:L\$\$/);
		expect(update.split(ADVISOR_REDACTION_NOTE).length).toBe(2);
		// After the transcript, before the in-progress marker that must stay last.
		expect(texts.at(-1)).toEndWith(`${ADVISOR_REDACTION_NOTE}\n\n---\n\n[in progress — more steps follow]`);
		expect(texts[0]).not.toContain(ADVISOR_REDACTION_NOTE);
	});

	it("labels only placeholders the obfuscator minted, not text that merely has the shape", () => {
		const secrets = obfuscator();
		const minted = secrets.obfuscate(`TOKENFILE=${VALUE}`);
		expect(minted).not.toContain(VALUE);
		expect(withAdvisorRedactionNote(secrets, minted)).toBe(`${minted}\n\n${ADVISOR_REDACTION_NOTE}`);

		// The agent's own text: a template token, display math, a token another install minted.
		for (const own of [
			"The file is listed in the manifest.",
			"Replace $$VERSION$$ and $$BUILD_ID$$ in the template.",
			"plain $$ math $$ text",
			"TOKENFILE=$$ENVSECRET_AB12CD34:L$$",
		]) {
			expect(withAdvisorRedactionNote(secrets, own)).toBe(own);
			const chunks = renderAdvisorDeltaChunks([assistant(own)], {
				wip: false,
				includeThinking: false,
				obfuscator: secrets,
				advisorRegexSecretValues: new Set(),
			});
			expect(chunkTexts(chunks).join("\n")).toContain(own);
			expect(chunkTexts(chunks).join("\n")).not.toContain(ADVISOR_REDACTION_NOTE);
		}
	});

	it("tells the main agent to keep a placeholder verbatim, in both system prompts", async () => {
		using dir = TempDir.createSync("@secret-placeholder-guidance-");
		const builtIn = (await buildSystemPrompt(promptOptions(dir.path(), { secretsEnabled: true }))).systemPrompt.join(
			"\n",
		);
		expect(builtIn).toContain("write its placeholder verbatim");
		expect(builtIn).toContain("Placeholder in your earlier reply: user saw real value");
		expect(builtIn).toContain("NEVER decode, spell out, apologize for, or report");

		const custom = (
			await buildSystemPrompt(promptOptions(dir.path(), { secretsEnabled: true, customPrompt: "Custom base." }))
		).systemPrompt.join("\n");
		expect(custom).toContain("write its placeholder verbatim");
		expect(custom).toContain("A placeholder in your own earlier reply means the user saw the real value there");
		expect(custom).toContain("NEVER attempt to decode, spell out, fix, apologize for, or report them as problems");

		const off = (await buildSystemPrompt(promptOptions(dir.path(), { secretsEnabled: false }))).systemPrompt.join(
			"\n",
		);
		expect(off).not.toContain("placeholder verbatim");
	});
});
