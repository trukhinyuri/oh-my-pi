/**
 * `omp remote <host> [path]` — run omp on a remote SSH host with credentials
 * tunnelled from the local auth-gateway.
 */

import { Args, Command, Flags, renderCommandHelp } from "@oh-my-pi/pi-utils/cli";
import { remoteHelp as commandHelp } from "../cli/command-help";
import { type RemoteCommandArgs, runRemoteCommand } from "../cli/remote-cli";
import { runRemoteDoctorCommand } from "../cli/remote-doctor-cli";

export default class Remote extends Command {
	static description = commandHelp.description;

	static args = {
		host: Args.string({
			description:
				"SSH host name (from ssh.json / remote.hosts) or OpenSSH destination; `doctor` checks worker hosts instead",
			required: false,
		}),
		path: Args.string({
			description: "Remote working directory path",
			required: false,
		}),
	};

	static flags = {
		cwd: Flags.string({
			description: "Remote working directory (overrides positional [path])",
		}),
		print: Flags.string({
			char: "p",
			description: "Run a single non-interactive prompt on the remote host and print the response",
		}),
		"sync-binary": Flags.boolean({
			description:
				"Copy the local omp binary and native addon to ~/.omp/remote-work/bin/<version>/ on the remote when OS and architecture match",
		}),
		model: Flags.string({
			char: "m",
			description: "Restrict the per-host gateway token to specific provider/model patterns (repeatable)",
			multiple: true,
		}),
		json: Flags.boolean({
			description: "With `doctor`: print the reports as JSON",
		}),
	};

	static examples = [
		"# Open an interactive omp session on a configured SSH host\n  omp remote worker-1 ~/src/project",
		"# Run a non-interactive one-shot prompt on a remote host\n  omp remote worker-1 ~/src/project -p 'run the unit tests'",
		"# Sync the local linux-arm64 binary and addon when the remote has the same OS/arch\n  omp remote arm-box --sync-binary",
		"# Check every remote.hosts worker (ssh, omp-ng version, git, repo mirror) without changing them\n  omp remote doctor",
		"# Check one host\n  omp remote doctor worker-1",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Remote);
		if (!args.host) {
			renderCommandHelp("omp", "remote", Remote);
			return;
		}
		if (args.host === "doctor") {
			await runRemoteDoctorCommand({ host: args.path, json: flags.json });
			return;
		}
		const models = Array.isArray(flags.model) ? flags.model : flags.model ? [flags.model] : undefined;
		const cmd: RemoteCommandArgs = {
			host: args.host,
			path: args.path,
			flags: {
				cwd: flags.cwd,
				print: flags.print,
				syncBinary: flags["sync-binary"],
				model: models,
			},
		};
		await runRemoteCommand(cmd);
	}
}
