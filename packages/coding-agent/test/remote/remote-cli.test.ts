import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseAuthGatewayClients } from "@oh-my-pi/pi-ai/auth-gateway";
import { ptree } from "@oh-my-pi/pi-utils";
import type { SSHHost } from "../../src/capability/ssh";
import { isSubcommand, resolveCliArgv } from "../../src/cli-commands";
import {
	buildRemoteLaunchSshArgv,
	evaluateRemoteVersionParity,
	formatRemoteInstallCommand,
	normalizeRemotePlatformTag,
	parseOmpVersionOutput,
	probeRemoteOmp,
	type RemoteHostProbe,
	resolveRemoteCliTunnelScope,
	resolveRemoteDevHost,
	runRemoteCommand,
	stageRemoteGatewayTokenBootstrap,
	syncLocalBinaryToRemote,
} from "../../src/cli/remote-cli";
import { Settings } from "../../src/config/settings";
import { REMOTE_GATEWAY_TOKEN_ENV, REMOTE_GATEWAY_URL_ENV } from "../../src/remote/gateway-tunnel";
import * as connectionManager from "../../src/ssh/connection-manager";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

describe("cli/remote-cli and `omp remote` command", () => {
	let tmpDir: string;
	let remoteHome: string;
	let clientsPath: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-cli-test-"));
		remoteHome = path.join(tmpDir, "remote-home");
		clientsPath = path.join(tmpDir, "clients.json");
		await fs.mkdir(remoteHome, { recursive: true });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("registers `remote` as a top-level CLI subcommand", () => {
		expect(isSubcommand("remote")).toBe(true);
		expect(resolveCliArgv(["remote", "worker-1", "/work/repo", "-p", "hello"])).toEqual({
			argv: ["remote", "worker-1", "/work/repo", "-p", "hello"],
		});
	});

	it("normalizes uname output and parses omp --version output", () => {
		expect(normalizeRemotePlatformTag("Linux", "aarch64")).toBe("linux-arm64");
		expect(normalizeRemotePlatformTag("Linux", "x86_64")).toBe("linux-x64");
		expect(normalizeRemotePlatformTag("Darwin", "arm64")).toBe("darwin-arm64");
		expect(parseOmpVersionOutput("omp/18.17.0\n")).toBe("18.17.0");
		expect(parseOmpVersionOutput("18.15.0")).toBe("18.15.0");
		expect(parseOmpVersionOutput("")).toBeNull();
	});

	it("resolves hosts from ssh capability, remote.hosts settings, and raw OpenSSH specs", async () => {
		const sshHosts: SSHHost[] = [
			{
				name: "worker-1",
				host: "203.0.113.5",
				username: "dev",
				port: 2222,
				keyPath: "/home/dev/.ssh/id_ed25519",
				_source: { provider: "test", providerName: "test", path: "ssh.json", level: "user" },
			},
		];

		const fromCap = await resolveRemoteDevHost("worker-1", { sshHosts });
		expect(fromCap).toEqual({
			name: "worker-1",
			host: "203.0.113.5",
			username: "dev",
			port: 2222,
			keyPath: "/home/dev/.ssh/id_ed25519",
			compat: undefined,
		});

		const agentDir = path.join(tmpDir, "agent-cfg");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(
			path.join(agentDir, "config.yml"),
			[
				"remote:",
				"  hosts:",
				"    - name: build-box",
				"      ssh: worker-1",
				"    - name: direct-box",
				"      ssh: deploy@10.0.0.9:2200",
			].join("\n"),
			"utf8",
		);
		const settings = await Settings.loadReadOnly({ agentDir, cwd: tmpDir });
		const fromRemoteHostsCap = await resolveRemoteDevHost("build-box", { sshHosts, settings });
		expect(fromRemoteHostsCap).toEqual({
			name: "build-box",
			host: "203.0.113.5",
			username: "dev",
			port: 2222,
			keyPath: "/home/dev/.ssh/id_ed25519",
			compat: undefined,
		});

		const fromRemoteHostsRaw = await resolveRemoteDevHost("direct-box", { sshHosts, settings });
		expect(fromRemoteHostsRaw).toEqual({
			name: "direct-box",
			host: "10.0.0.9",
			username: "deploy",
			port: 2200,
		});

		const fallback = await resolveRemoteDevHost("ubuntu@203.0.113.50:22022", { sshHosts, settings });
		expect(fallback).toEqual({
			name: "ubuntu@203.0.113.50:22022",
			host: "203.0.113.50",
			username: "ubuntu",
			port: 22022,
		});
	});

	it("evaluates version-parity decisions across matching, missing, same-arch, and cross-arch hosts", () => {
		const baseProbe: RemoteHostProbe = {
			os: "Linux",
			arch: "aarch64",
			platformTag: "linux-arm64",
			systemOmpPath: "/usr/local/bin/omp",
			systemOmpVersion: "18.17.0",
			syncedOmpPath: null,
			syncedOmpVersion: null,
		};

		expect(
			evaluateRemoteVersionParity(baseProbe, {
				hostName: "arm-box",
				localVersion: "18.17.0",
				localPlatformTag: "linux-arm64",
			}),
		).toEqual({
			action: "use-remote",
			remoteOmpPath: "/usr/local/bin/omp",
			version: "18.17.0",
		});

		expect(
			evaluateRemoteVersionParity(
				{
					...baseProbe,
					systemOmpPath: null,
					systemOmpVersion: null,
					syncedOmpPath: "/home/dev/.omp/remote-work/bin/18.17.0/omp",
					syncedOmpVersion: "18.17.0",
				},
				{
					hostName: "arm-box",
					localVersion: "18.17.0",
					localPlatformTag: "linux-arm64",
				},
			),
		).toEqual({
			action: "use-synced",
			remoteOmpPath: "/home/dev/.omp/remote-work/bin/18.17.0/omp",
			version: "18.17.0",
		});

		const offer = evaluateRemoteVersionParity(
			{ ...baseProbe, systemOmpVersion: "18.15.0" },
			{
				hostName: "arm-box",
				localVersion: "18.17.0",
				localPlatformTag: "linux-arm64",
			},
		);
		expect(offer.action).toBe("offer-sync-binary");
		if (offer.action === "offer-sync-binary") {
			expect(offer.message).toContain("--sync-binary");
			expect(offer.message).toContain("~/.omp/remote-work/bin/18.17.0/");
		}

		expect(
			evaluateRemoteVersionParity(
				{ ...baseProbe, systemOmpPath: null, systemOmpVersion: null },
				{
					hostName: "arm-box",
					localVersion: "18.17.0",
					localPlatformTag: "linux-arm64",
					syncBinary: true,
				},
			),
		).toEqual({
			action: "sync-binary",
			remoteBinDir: "~/.omp/remote-work/bin/18.17.0",
			remoteOmpPath: "~/.omp/remote-work/bin/18.17.0/omp",
			version: "18.17.0",
		});

		const crossArchProbe: RemoteHostProbe = {
			os: "Linux",
			arch: "x86_64",
			platformTag: "linux-x64",
			systemOmpPath: null,
			systemOmpVersion: null,
			syncedOmpPath: null,
			syncedOmpVersion: null,
		};
		const crossDecision = evaluateRemoteVersionParity(crossArchProbe, {
			hostName: "storage0",
			localVersion: "18.17.0",
			localPlatformTag: "linux-arm64",
		});
		expect(crossDecision.action).toBe("print-install-command");
		if (crossDecision.action === "print-install-command") {
			expect(crossDecision.installCommand).toBe(formatRemoteInstallCommand("18.17.0", "linux-x64"));
			expect(crossDecision.message).toContain("@oh-my-pi/pi-natives-linux-x64@18.17.0");
		}

		const mismatch = evaluateRemoteVersionParity(crossArchProbe, {
			hostName: "storage0",
			localVersion: "18.17.0",
			localPlatformTag: "linux-arm64",
			syncBinary: true,
		});
		expect(mismatch.action).toBe("error-arch-mismatch");
	});

	it("never places OMP_REMOTE_GATEWAY_TOKEN in ssh argv or remote sh -c args, and wraps all POSIX scripts in sh -c", async () => {
		const host = { name: "worker-1", host: "203.0.113.5", username: "dev" };
		vi.spyOn(connectionManager, "buildRemoteCommand").mockImplementation(async (_target, command) => [
			"-o",
			"ControlMaster=auto",
			"dev@203.0.113.5",
			command,
		]);

		const syntheticSecret = "SYNTHETIC_GATEWAY_BEARER_DO_NOT_LEAK_IN_ARGV";
		const interactiveArgv = await buildRemoteLaunchSshArgv(host, {
			env: {
				[REMOTE_GATEWAY_URL_ENV]: "http://127.0.0.1:4000",
				[REMOTE_GATEWAY_TOKEN_ENV]: syntheticSecret,
			},
			remoteOmpPath: "/usr/local/bin/omp",
			cwd: "/home/dev/work/project",
			tokenBootstrapRelDir: ".omp/remote-work/run/tok-test-123",
		});
		expect(interactiveArgv[0]).toBe("ssh");
		expect(interactiveArgv[1]).toBe("-t");
		expect(interactiveArgv.at(-2)).toBe("dev@203.0.113.5");
		const remoteCmd = interactiveArgv.at(-1) ?? "";
		expect(remoteCmd.startsWith("sh -c '")).toBe(true);
		expect(interactiveArgv.join(" ")).not.toContain(syntheticSecret);
		expect(remoteCmd).not.toContain(`${REMOTE_GATEWAY_TOKEN_ENV}=`);
		expect(remoteCmd).toContain("http://127.0.0.1:4000");
		expect(remoteCmd).toContain('rm -f "$TOK_FILE"');
		expect(remoteCmd).toContain("export OMP_REMOTE_GATEWAY_TOKEN");
		expect(remoteCmd).toContain("exec env OMP_REMOTE_GATEWAY=");
		expect(remoteCmd).toContain("/usr/local/bin/omp");
		expect(remoteCmd).toContain("/home/dev/work/project");

		const printArgv = await buildRemoteLaunchSshArgv(host, {
			env: {
				[REMOTE_GATEWAY_URL_ENV]: "http://127.0.0.1:4000",
				[REMOTE_GATEWAY_TOKEN_ENV]: syntheticSecret,
			},
			remoteOmpPath: "$HOME/.omp/remote-work/bin/18.17.0/omp",
			cwd: "/home/dev/work/project",
			printPrompt: "reply with OK",
			tokenBootstrapRelDir: ".omp/remote-work/run/tok-test-456",
		});
		expect(printArgv[1]).toBe("-T");
		expect(printArgv.join(" ")).not.toContain(syntheticSecret);
		expect(printArgv.at(-1)?.startsWith("sh -c '")).toBe(true);
		expect(printArgv.at(-1)).toContain(".omp/remote-work/bin/18.17.0/omp");
		expect(printArgv.at(-1)).toContain("reply with OK");
	});

	it("stages token in mode-0600 file in unique mode-0700 dir over stdin, unlinks before exec, and cleans up on failure", async () => {
		const fake = fakeSshTransport(() => remoteHome);
		const spawnSpy = vi.spyOn(ptree, "spawn");
		const host = { name: "arm-box", host: "arm-box" };
		const secret = "SYNTHETIC_BOOTSTRAP_SECRET_999";

		const staged = await stageRemoteGatewayTokenBootstrap(host, secret);
		const dirPath = path.join(remoteHome, staged.relDir);
		const filePath = path.join(dirPath, "token");

		const dirStat = await fs.stat(dirPath);
		const fileStat = await fs.stat(filePath);
		if (process.platform !== "win32") {
			expect(dirStat.mode & 0o777).toBe(0o700);
			expect(fileStat.mode & 0o777).toBe(0o600);
		}
		expect((await fs.readFile(filePath, "utf8")).trim()).toBe(secret);

		// Secret must NEVER appear in any ssh command or ptree.spawn argv
		for (const cmd of fake.commands) {
			expect(cmd.command.startsWith("sh -c '")).toBe(true);
			expect(cmd.command).not.toContain(secret);
		}
		for (const call of spawnSpy.mock.calls) {
			const argv = call[0] as string[];
			expect(argv.join(" ")).not.toContain(secret);
		}

		// Cleanup removes the unique directory and token file
		await staged.cleanup();
		await expect(fs.stat(dirPath)).rejects.toThrow();
	});

	it("resolves canonical model scopes for `omp remote` with and without `--model` flags (never wildcard)", async () => {
		const defaultScope = await resolveRemoteCliTunnelScope(undefined);
		expect(defaultScope.models).toBeDefined();
		expect(defaultScope.models!.length).toBeGreaterThan(0);
		for (const grant of defaultScope.models!) {
			expect(grant).not.toBe("*");
			expect(grant).not.toContain("@");
			expect(grant.indexOf("/")).toBeGreaterThan(0);
		}

		const explicitScope = await resolveRemoteCliTunnelScope(["@smol", "anthropic/claude-sonnet-4-5:high"]);
		expect(explicitScope.models).toContain("anthropic/claude-sonnet-4-5");
		for (const grant of explicitScope.models!) {
			expect(grant).not.toMatch(/:high$/);
			expect(grant).not.toContain("@");
		}
	});

	it("copies local omp binary and native addon to ~/.omp/remote-work/bin/<version>/ under --sync-binary, unlinks bootstrap token before exec, and runs end-to-end", async () => {
		const fake = fakeSshTransport(() => remoteHome);
		const spawnSpy = vi.spyOn(ptree, "spawn");
		const fakeLocalBin = path.join(tmpDir, "fake-local-omp");
		const fakeLocalAddon = path.join(tmpDir, "pi_natives.linux-arm64.node");
		const envProofFile = path.join(tmpDir, "exec-env-proof.json");
		// Fake remote omp binary verifies that the bootstrap token file is ALREADY unlinked before exec,
		// while OMP_REMOTE_GATEWAY_TOKEN is present in its process environment.
		await fs.writeFile(
			fakeLocalBin,
			[
				"#!/bin/sh",
				'if [ "$1" = "--version" ]; then echo omp/18.17.0; exit 0; fi',
				'RUN_FILES="$(find "$HOME/.omp/remote-work/run" -name token 2>/dev/null || true)"',
				`printf '{"gateway":"%s","hasToken":%s,"remainingTokenFiles":"%s"}\\n' "$OMP_REMOTE_GATEWAY" "$( [ -n "$OMP_REMOTE_GATEWAY_TOKEN" ] && echo true || echo false )" "$RUN_FILES" > '${envProofFile}'`,
			].join("\n"),
			{ mode: 0o755 },
		);
		await fs.writeFile(fakeLocalAddon, "fake-addon-bytes", { mode: 0o644 });

		const host = { name: "arm-box", host: "arm-box" };
		const probe = await probeRemoteOmp(host, "18.17.0");
		expect(probe.platformTag).toBe(normalizeRemotePlatformTag(probe.os, probe.arch));

		const synced = await syncLocalBinaryToRemote(host, {
			localBinaryPath: fakeLocalBin,
			localAddonPath: fakeLocalAddon,
			version: "18.17.0",
			platformTag: "linux-arm64",
		});
		expect(synced.remoteOmpPath).toBe("$HOME/.omp/remote-work/bin/18.17.0/omp");

		const remoteBinFile = path.join(remoteHome, ".omp", "remote-work", "bin", "18.17.0", "omp");
		const remoteAddonFile = path.join(
			remoteHome,
			".omp",
			"remote-work",
			"bin",
			"18.17.0",
			"pi_natives.linux-arm64.node",
		);
		expect(await fs.readFile(remoteBinFile, "utf8")).toContain("echo omp/18.17.0");
		expect(await fs.readFile(remoteAddonFile, "utf8")).toBe("fake-addon-bytes");

		const workRepo = path.join(tmpDir, "work-repo");
		await fs.mkdir(workRepo, { recursive: true });

		// Run end-to-end through `--fixture` execution so the remote launch script actually runs
		const exitCode = await runRemoteCommand(
			{
				host: "arm-box",
				path: workRepo,
				flags: {
					print: "status check",
					model: ["anthropic/claude-sonnet-4-5:high"],
				},
			},
			{
				localVersion: "18.17.0",
				localPlatformTag: "linux-arm64",
				tunnelOptions: {
					gatewayUrl: "http://127.0.0.1:4310",
					remotePort: 4310,
					clientsPath,
					skipLocalDaemons: true,
				},
			},
		);

		expect(exitCode).toBe(0);
		const proof = JSON.parse(await fs.readFile(envProofFile, "utf8")) as {
			gateway: string;
			hasToken: boolean;
			remainingTokenFiles: string;
		};
		expect(proof).toEqual({
			gateway: "http://127.0.0.1:4310",
			hasToken: true,
			remainingTokenFiles: "",
		});

		// Every remote command executed via buildRemoteCommand (except -O forward/cancel markers) starts with sh -c
		for (const cmd of fake.commands) {
			if (!cmd.command.startsWith(": # ssh -O")) {
				expect(cmd.command.startsWith("sh -c '")).toBe(true);
			}
		}
		for (const call of spawnSpy.mock.calls) {
			const argv = call[0] as string[];
			expect(argv.join(" ")).not.toContain(`${REMOTE_GATEWAY_TOKEN_ENV}=`);
		}

		// Token is revoked after runRemoteCommand finishes
		expect(parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"))).toEqual([]);
	});
});
