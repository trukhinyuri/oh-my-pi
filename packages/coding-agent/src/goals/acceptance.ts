import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GoalAcceptance } from "@oh-my-pi/pi-tui/tools/goal";
import { stableStringifyJson } from "@oh-my-pi/pi-utils";
import { lexShellCommand, tokenizeShellSegments } from "../tools/shell-tokenize";

export function parseAcceptanceBlocks(objective: string): string[] {
	const checks = new Set<string>();
	const fence = /^[\t ]*(`{3,})([^\r\n]*)\r?\n([\s\S]*?)^[\t ]*\1[\t ]*\r?$/gm;
	for (const match of objective.matchAll(fence)) {
		if (match[2] !== "acceptance") continue;
		for (const line of match[3].split(/\r?\n/)) {
			const check = line.trim();
			if (check && !check.startsWith("#")) checks.add(check);
		}
	}
	return [...checks];
}

export function validateChecks(checks: string[]): void {
	if (checks.length < 1 || checks.length > 20) throw new Error("acceptance requires 1–20 checks");
	for (const check of checks) {
		const trimmed = check.trim();
		if (!trimmed || check.length > 2000 || /[\r\n]/.test(check)) {
			throw new Error(`invalid acceptance check: ${check}`);
		}
		const reason = alwaysSucceeds(trimmed);
		if (reason) throw new Error(`invalid acceptance check: ${check} (vacuous: ${reason})`);
	}
}

/** Recognize success-only shell expressions, not arbitrary shell syntax or script contents. */
function alwaysSucceeds(command: string): string | undefined {
	const parts: (string[] | string)[] = [];
	let words: string[] = [];
	for (const token of lexShellCommand(command)) {
		if (token.kind === "word") words.push(token.value);
		else {
			for (const match of token.raw.matchAll(/&&|\|\||[;|&()\n]/g)) {
				const operator = match[0];
				if (!["&&", "||", "|", ";", "\n"].includes(operator) || !words.length) return undefined;
				parts.push(words, operator === "\n" ? ";" : operator);
				words = [];
			}
		}
	}
	if (words.length) parts.push(words);
	let index = 0;
	let valid = true;
	const simple = (): string | undefined => {
		const segment = parts[index++];
		if (!Array.isArray(segment)) {
			valid = false;
			return undefined;
		}
		return successOnlyCommand(segment);
	};
	const pipeline = (): string | undefined => {
		let reason = simple();
		while (parts[index] === "|") {
			index++;
			const right = simple();
			reason = right ? `pipeline ends with ${right}; without pipefail this masks earlier failures` : undefined;
		}
		return reason;
	};
	const andOr = (): string | undefined => {
		let reason = pipeline();
		while (parts[index] === "&&" || parts[index] === "||") {
			const operator = parts[index++];
			const right = pipeline();
			reason =
				operator === "&&"
					? reason && right
						? `${reason} and ${right}`
						: undefined
					: (reason ?? (right ? `|| ${right} masks failure` : undefined));
		}
		return reason;
	};
	let reason = andOr();
	while (parts[index] === ";") {
		index++;
		if (index === parts.length) break;
		const right = andOr();
		reason = right ? `final command ${right} masks earlier failures` : undefined;
	}
	return valid && index === parts.length ? reason : undefined;
}

function successOnlyCommand(segment: string[]): string | undefined {
	const index = scriptProgramIndex(segment);
	const program = segment[index];
	if (!program) return undefined;
	const args = segment.slice(index + 1);
	if (/^(?:bash|sh|zsh|dash)$/.test(path.basename(program)) && args[0] === "-c" && args[1]) {
		const reason = alwaysSucceeds(args[1]);
		return reason ? `${program} -c payload: ${reason}` : undefined;
	}
	if (["true", "/bin/true", "/usr/bin/true", ":", "echo", "printf"].includes(program))
		return `${program} always succeeds`;
	if (program === "exit" && args.length === 1 && args[0] === "0") return "exit 0 always succeeds";
	if (
		((program === "test" && args.length === 1) || (program === "[" && args.length === 2 && args[1] === "]")) &&
		args[0].length > 0 &&
		!/[$`*?]/.test(args[0])
	)
		return `${program} with one nonempty literal always succeeds`;
	return undefined;
}

/** Skip command-launch wrappers, preserving their option arguments rather than mistaking them for scripts. */
function scriptProgramIndex(segment: string[]): number {
	let index = 0;
	while (index < segment.length) {
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[index])) {
			index++;
			continue;
		}
		const program = path.basename(segment[index]);
		if (!["env", "command", "exec", "nice", "nohup", "time", "timeout"].includes(program)) break;
		index++;
		while (segment[index]?.startsWith("-")) {
			const option = segment[index++];
			if (option === "--") break;
			if (
				(program === "env" && ["-u", "--unset", "-C", "--chdir"].includes(option)) ||
				(program === "nice" && ["-n", "--adjustment"].includes(option)) ||
				(program === "timeout" && ["-s", "--signal", "-k", "--kill-after"].includes(option)) ||
				(program === "time" && ["-f", "--format", "-o", "--output"].includes(option)) ||
				(program === "exec" && option === "-a")
			)
				index++;
		}
		if (program === "timeout") index++; // duration
	}
	return index;
}

const interpreters = new Set(["bash", "sh", "zsh", "dash", "python", "python3", "node", "bun", "deno", "ruby", "perl"]);
export function checkScriptPaths(command: string, cwd: string): string[] {
	const result = new Set<string>();
	for (const segment of tokenizeShellSegments(command)) {
		let index = scriptProgramIndex(segment);
		const program = segment[index++];
		if (!program) continue;
		const candidate = interpreters.has(path.basename(program))
			? segment.slice(index).find(token => !token.startsWith("-"))
			: program;
		if (!candidate) continue;
		const expanded = candidate.startsWith("~/") ? path.join(os.homedir(), candidate.slice(2)) : candidate;
		const resolved = path.resolve(cwd, expanded);
		try {
			if (fs.statSync(resolved).isFile()) result.add(resolved);
		} catch {
			/* absent or inaccessible */
		}
	}
	return [...result];
}

function scriptPathKey(file: string, cwd: string): string {
	const relative = path.relative(cwd, file);
	return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
		? relative
		: file;
}

export function findUnfrozenScripts(acceptance: GoalAcceptance, cwd: string): string[] {
	const frozenPaths = new Set(Object.keys(acceptance.scriptHashes).map(file => path.resolve(cwd, file)));
	const unfrozen = new Set<string>();
	for (const check of acceptance.checks) {
		for (const file of checkScriptPaths(check, cwd)) {
			if (!frozenPaths.has(file)) unfrozen.add(file);
		}
	}
	return [...unfrozen].map(file => scriptPathKey(file, cwd));
}

export async function hashScripts(paths: string[]): Promise<Record<string, string>> {
	const hashes: Record<string, string> = {};
	for (const file of paths)
		hashes[file] = new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex");
	return hashes;
}

export async function freezeAcceptance(
	checks: string[],
	source: GoalAcceptance["source"],
	cwd: string,
	now: number,
): Promise<GoalAcceptance> {
	validateChecks(checks);
	const paths = [...new Set(checks.flatMap(check => checkScriptPaths(check, cwd)))];
	const hashes = await hashScripts(paths);
	const scriptHashes: Record<string, string> = {};
	for (const [file, hash] of Object.entries(hashes)) scriptHashes[scriptPathKey(file, cwd)] = hash;
	return { checks: checks.map(check => check.trim()), source, scriptHashes, frozenAt: now };
}

export function acceptanceDigest(acceptance: GoalAcceptance | undefined): string {
	if (!acceptance) return "none";
	const { checks, source, scriptHashes, frozenAt } = acceptance;
	return new Bun.CryptoHasher("sha256")
		.update(stableStringifyJson({ checks, source, scriptHashes, frozenAt }))
		.digest("hex");
}

export async function findTamperedScripts(acceptance: GoalAcceptance, cwd: string): Promise<string[]> {
	const changed: string[] = [];
	for (const [file, expected] of Object.entries(acceptance.scriptHashes)) {
		try {
			const resolved = path.resolve(cwd, file);
			const hash = (await hashScripts([resolved]))[resolved];
			if (hash !== expected) changed.push(file);
		} catch {
			changed.push(file);
		}
	}
	return changed;
}
