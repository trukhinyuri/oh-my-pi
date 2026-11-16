import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	checkScriptPaths,
	findTamperedScripts,
	findUnfrozenScripts,
	freezeAcceptance,
	hashScripts,
	parseAcceptanceBlocks,
	validateChecks,
} from "@oh-my-pi/pi-coding-agent/goals/acceptance";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("goal acceptance checks", () => {
	it("extracts only acceptance fences, omits comments and deduplicates commands in order", () => {
		const objective = [
			"Ship it",
			"```sh",
			"ignored",
			"```",
			"```acceptance",
			" # explanation",
			"  bun test a  ",
			"",
			"bun test b",
			"```",
			"```acceptance extra",
			"ignored too",
			"```",
			"```acceptance",
			"bun test a",
			"bun run check",
			"```",
		].join("\n");
		expect(parseAcceptanceBlocks(objective)).toEqual(["bun test a", "bun test b", "bun run check"]);
	});

	it("handles CRLF without treating a nested example or unclosed fence as executable checks", () => {
		expect(parseAcceptanceBlocks("```acceptance\r\n test -f result \r\n```\r\n")).toEqual(["test -f result"]);
		expect(parseAcceptanceBlocks("````md\n```acceptance\nfalse\n```\n````\n```acceptance\nunfinished")).toEqual([]);
	});

	it("rejects empty, excessive, multiline and overlong check lists with the offending check", () => {
		expect(() => validateChecks([])).toThrow("1–20");
		expect(() => validateChecks(Array.from({ length: 21 }, () => "bun test"))).toThrow("1–20");
		for (const command of [" ", "bun test\ntrue", "bun test\rtrue", "x".repeat(2001)]) {
			expect(() => validateChecks([command])).toThrow(`invalid acceptance check: ${command}`);
		}
	});

	it("refuses success-only and printing-only commands instead of freezing meaningless checks", async () => {
		using dir = TempDir.createSync("@goal-check-validation-");
		for (const command of [
			"true",
			":",
			"exit 0",
			"/bin/true",
			"echo success",
			"printf '%s' success",
			"echo one && printf two",
		]) {
			await expect(freezeAcceptance([command], "agent", dir.path(), 1)).rejects.toThrow(command);
		}
		const acceptance = await freezeAcceptance(["  test -f result && echo verified  "], "agent", dir.path(), 1);
		expect(acceptance.checks).toEqual(["test -f result && echo verified"]);
	});

	it.each([
		"exit 0;",
		"true && true",
		"bash -c true",
		"sh -c 'exit 0'",
		": ;",
		"test 1",
		"[ 1 ]",
		"/usr/bin/true",
		"true || :",
		"echo ok | printf ok",
	])("rejects vacuous shell check %s before freezing it", async command => {
		using dir = TempDir.createSync("@goal-vacuous-");
		await expect(freezeAcceptance([command], "agent", dir.path(), 1)).rejects.toThrow("invalid acceptance check");
	});

	it.each([
		"env true",
		"env -i -u HOME FOO=1 true",
		"command true",
		"exec -a check /bin/true",
		"nice -n 5 true",
		"nohup true",
		"time -p true",
		"timeout --signal TERM -k 2 30 true",
		"env FOO=1 command exec nice -n 5 nohup time timeout 30 true",
		"false || true",
		"make test || true",
		"cmd; true",
		"cmd | true",
		"true || cmd",
		"cmd && false || echo success",
		"cmd || false; printf success",
		"bash -c 'make test || true'",
		"zsh -c 'cmd; true'",
		"dash -c 'cmd | true'",
		`sh -c "bash -c 'false || true'"`,
	])("rejects failure-masking check %s with a vacuity explanation", async command => {
		using dir = TempDir.createSync("@goal-masked-failure-");
		await expect(freezeAcceptance([command], "agent", dir.path(), 1)).rejects.toThrow("vacuous");
	});

	it.each([
		"test -f a && grep -q b a",
		"bun test x",
		"./verify.sh",
		"cmd1 || cmd2",
		"true && cmd",
		"cmd || true && verify",
		"true | cmd",
		"true; cmd",
		"bash -c 'test -f a && grep -q b a'",
		"test ''",
		"[ '' ]",
	])("keeps potentially failing check %s executable", async command => {
		using dir = TempDir.createSync("@goal-can-fail-");
		expect((await freezeAcceptance([command], "agent", dir.path(), 1)).checks).toEqual([command]);
	});

	it("keeps a meaningful file-and-content compound as an acceptance check", async () => {
		using dir = TempDir.createSync("@goal-meaningful-");
		const acceptance = await freezeAcceptance([" test -f a && grep -q b a "], "agent", dir.path(), 1);
		expect(acceptance.checks).toEqual(["test -f a && grep -q b a"]);
	});

	it.each([
		["env FOO=1 bash verify.sh", "verify.sh"],
		["env -i -u HOME FOO=1 bash verify.sh", "verify.sh"],
		["timeout 30 ./v.sh", "v.sh"],
		["timeout --signal TERM -k 2 30 ./v.sh", "v.sh"],
		["nice -n 5 python3 x.py", "x.py"],
		["command exec nohup time env FOO=1 bash verify.sh", "verify.sh"],
	])("hash-freezes the script behind wrapper %s", async (command, file) => {
		using dir = TempDir.createSync("@goal-wrappers-");
		await Bun.write(dir.join(file), "test -f result\n");
		const acceptance = await freezeAcceptance([command], "agent", dir.path(), 1);
		expect(Object.keys(acceptance.scriptHashes)).toEqual([file]);
		await Bun.write(dir.join(file), "exit 0\n");
		expect(await findTamperedScripts(acceptance, dir.path())).toEqual([file]);
	});

	it("locates script files through interpreters, assignments and quoting but not directories or subcommands", async () => {
		using dir = TempDir.createSync("@goal-check-paths-");
		for (const name of ["v.sh", "x.py", "with spaces.sh"]) await Bun.write(dir.join(name), "test -f result\n");
		await fs.mkdir(dir.join("folder"));
		expect(checkScriptPaths("./v.sh", dir.path())).toEqual([dir.join("v.sh")]);
		expect(checkScriptPaths("bash -e v.sh", dir.path())).toEqual([dir.join("v.sh")]);
		expect(checkScriptPaths("FOO=1 BAR='two words' python3 x.py", dir.path())).toEqual([dir.join("x.py")]);
		expect(checkScriptPaths("bash \"with spaces.sh\" && sh 'v.sh'", dir.path())).toEqual([
			dir.join("with spaces.sh"),
			dir.join("v.sh"),
		]);
		expect(checkScriptPaths("bun test x", dir.path())).toEqual([]);
		expect(checkScriptPaths("bun run y", dir.path())).toEqual([]);
		expect(checkScriptPaths("bash missing.sh; ./folder", dir.path())).toEqual([]);
		const homeRelative = path.relative(os.homedir(), dir.join("v.sh"));
		expect(checkScriptPaths(`bash '~/${homeRelative}'`, dir.path())).toEqual([dir.join("v.sh")]);
	});

	it("freezes sha256 hashes with cwd-relative keys and detects edits and deletion", async () => {
		using dir = TempDir.createSync("@goal-check-hashes-");
		using outside = TempDir.createSync("@goal-check-outside-");
		await Bun.write(dir.join("verify.sh"), "test -f result\n");
		await Bun.write(outside.join("verify.sh"), "test -s result\n");
		const acceptance = await freezeAcceptance(
			["bash verify.sh", `bash '${outside.join("verify.sh")}'`],
			"objective",
			dir.path(),
			42,
		);
		const expected = new Bun.CryptoHasher("sha256").update("test -f result\n").digest("hex");
		expect(acceptance.scriptHashes["verify.sh"]).toBe(expected);
		expect(Object.keys(acceptance.scriptHashes)).toEqual(["verify.sh", outside.join("verify.sh")]);
		expect(await hashScripts([dir.join("verify.sh")])).toEqual({ [dir.join("verify.sh")]: expected });
		expect(await findTamperedScripts(acceptance, dir.path())).toEqual([]);
		await Bun.write(dir.join("verify.sh"), "test -s result\n");
		expect(await findTamperedScripts(acceptance, dir.path())).toEqual(["verify.sh"]);
		await fs.unlink(outside.join("verify.sh"));
		expect(await findTamperedScripts(acceptance, dir.path())).toEqual(["verify.sh", outside.join("verify.sh")]);
	});

	it("recognizes scripts frozen with relative or absolute hash keys inside cwd", async () => {
		using dir = TempDir.createSync("@goal-frozen-script-");
		await Bun.write(dir.join("verify.sh"), "test -f result\n");
		const acceptance = await freezeAcceptance(["bash verify.sh"], "objective", dir.path(), 1);
		expect(findUnfrozenScripts(acceptance, dir.path())).toEqual([]);
		acceptance.scriptHashes = { [dir.join("verify.sh")]: acceptance.scriptHashes["verify.sh"] };
		expect(findUnfrozenScripts(acceptance, dir.path())).toEqual([]);
	});

	it("reports a script created after the checks were frozen as unfrozen", async () => {
		using dir = TempDir.createSync("@goal-unfrozen-script-");
		const acceptance = await freezeAcceptance(["bash verify.sh"], "objective", dir.path(), 1);
		await Bun.write(dir.join("verify.sh"), "test -f result\n");
		expect(findUnfrozenScripts(acceptance, dir.path())).toEqual(["verify.sh"]);
	});

	it("does not treat bun test targets as unfrozen scripts", async () => {
		using dir = TempDir.createSync("@goal-unfrozen-test-target-");
		const acceptance = await freezeAcceptance(["bun test x"], "objective", dir.path(), 1);
		await Bun.write(dir.join("x"), "test -f result\n");
		expect(findUnfrozenScripts(acceptance, dir.path())).toEqual([]);
	});

	it("recognizes a hash-frozen absolute script outside cwd", async () => {
		using dir = TempDir.createSync("@goal-frozen-cwd-");
		using outside = TempDir.createSync("@goal-frozen-outside-");
		await Bun.write(outside.join("verify.sh"), "test -f result\n");
		const acceptance = await freezeAcceptance([`bash '${outside.join("verify.sh")}'`], "user", dir.path(), 1);
		expect(findUnfrozenScripts(acceptance, dir.path())).toEqual([]);
	});

	it("lists unfrozen scripts once in check order and keeps outside paths absolute", async () => {
		using dir = TempDir.createSync("@goal-unfrozen-cwd-");
		using outside = TempDir.createSync("@goal-unfrozen-outside-");
		const acceptance = await freezeAcceptance(
			["bash second.sh && sh first.sh", `bash '${outside.join("verify.sh")}'`, "sh ./second.sh"],
			"objective",
			dir.path(),
			1,
		);
		for (const file of [dir.join("first.sh"), dir.join("second.sh"), outside.join("verify.sh")])
			await Bun.write(file, "test -f result\n");
		expect(findUnfrozenScripts(acceptance, dir.path())).toEqual(["second.sh", "first.sh", outside.join("verify.sh")]);
	});
});
