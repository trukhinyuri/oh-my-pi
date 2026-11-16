/**
 * `/council` — list personas, ask one (consult-only, through the live daemon), or open the GUI.
 */
import { commandConsumed, errorMessage, usage } from "../slash-commands/helpers/parse";
import type { SlashCommandSpec } from "../slash-commands/types";
import { consultCouncil } from "./tool";

const USAGE = "Usage: /council [list] | /council ask <persona> <question> | /council gui";

export const COUNCIL_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "council",
		icon: "compass",
		description: "Council personas: list them, ask one for a checked position, or open the council window",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: [
			{ name: "list", description: "Council personas" },
			{ name: "ask", description: "Ask a persona (consult-only)", usage: "<persona> <question>" },
			{ name: "gui", description: "How to open the council window" },
		],
		handle: async (command, runtime) => {
			const args = command.args.trim();
			const space = args.indexOf(" ");
			const sub = (space === -1 ? args : args.slice(0, space)) || "list";
			const rest = space === -1 ? "" : args.slice(space + 1).trim();
			try {
				if (sub === "list") {
					await runtime.output((await consultCouncil({}, runtime.signal)).text);
					return commandConsumed();
				}
				if (sub === "ask") {
					const split = rest.indexOf(" ");
					if (split === -1) return usage(USAGE, runtime);
					const persona = rest.slice(0, split);
					const question = rest.slice(split + 1).trim();
					await runtime.output(`Asking ${persona}…`);
					await runtime.output((await consultCouncil({ persona, question }, runtime.signal)).text);
					return commandConsumed();
				}
				if (sub === "gui") {
					await runtime.output(
						"Open the council window with `omp gui` (Council tab) or `omp council open <persona>`; the daemon must run (`omp council serve`).",
					);
					return commandConsumed();
				}
				return usage(USAGE, runtime);
			} catch (err) {
				await runtime.output(errorMessage(err));
				return commandConsumed({ failed: true });
			}
		},
	},
];
