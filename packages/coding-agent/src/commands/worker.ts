/**
 * Run a headless remote subagent worker over stdio (`omp worker --stdio`).
 */
import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { workerHelp as commandHelp } from "../cli/command-help";
import { runWorkerCommand } from "../cli/worker-cli";

export default class Worker extends Command {
	static description = commandHelp.description;

	static flags = {
		stdio: Flags.boolean({ description: "Speak the JSONL remote worker protocol on stdin/stdout" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Worker);
		await runWorkerCommand({ stdio: flags.stdio });
	}
}
