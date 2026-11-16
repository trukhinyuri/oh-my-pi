/**
 * `omp council <sub>` dispatcher.
 *
 * Implemented here: list, new, edit, chat, history, rollback, bm-proxy. Daemon, install, eval and
 * training subcommands are loaded lazily from their slices so `omp council list` never pulls in the
 * daemon, the eval harness or a Basic Memory child.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { YAML } from "bun";
import { concreteThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { CliUsageError, Command } from "@oh-my-pi/pi-utils/cli";
import { councilHelp } from "../cli/command-help";
import { ModelRegistry } from "../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { discoverAuthStorage } from "../sdk";
import { FileConsentStore } from "./consent";
import type { CouncilPaths, CouncilRuntime } from "./contracts";
import { CouncilKeyStore, SecretToolKekProvider } from "./crypto";
import { OPTION_LETTERS } from "./deliberation/json";
import type { ModelHandle } from "./eval/model-call";
import { resolveCouncilPaths } from "./paths";
import { FilePersonaRegistry } from "./registry";
import { createCouncilRuntime } from "./runtime";
import { applyCouncilRootSandbox, prepareCouncilRootSandbox } from "./root-sandbox";
import { cfgCouncilEvalReportDir, cfgCouncilEvalSandboxRoot, cfgCouncilMemoryRoot } from "./settings";
import { PERSONA_TEMPLATES, personaFromTemplate } from "./templates";
import type { ChatMessage, Install, Persona } from "./types";

const USAGE = `usage: omp council <command> [options]

  list                                   personas
  new <template> --id <id> [--name N] [--primary]
                                         create a persona from a template (${PERSONA_TEMPLATES.map(t => t.id).join(", ")})
  edit <id>                              edit persona.yml + soul in $EDITOR (new version when soul/lens/models change)
  history <id>                           versions of a persona
  rollback <id> <version>                restore soul, lens, temperament and models of a version
  chat <id> [message] [--install main|local] [--root <dir>]
                                         talk in the terminal (one message, or a session on stdin);
                                         --root runs in a sandbox clone of the council root and memory
  bm-proxy                               read-only Basic Memory MCP server for sessions (stdio)
  serve [--install main|local] [--bench] the council daemon
  install [--refresh-local]              systemd units, PipeWire AEC, Hyprland rules (main session, omp-lease)
  doctor [--install …] [--no-probe]      health: daemon, keys, eval dataset, every stage's model chain (live probe)
  status [--install …]                   daemon status
  controls | join | stop | open …        daemon controls; open focuses the council window on a chat
  ingest | train …                       learning from content (consent rules apply)
  eval [--install …] [--sets <list>] [--rescore <trials.jsonl> [--rescore-all]] [--premise-model <model>] …
                                         acceptance evaluation; --sets runs some sets (partial, never releases);
                                         --rescore re-classifies a finished run without calling personas;
                                         --premise-model overrides council.eval.premiseModel (hedge premise check)
  bench …                                latency benches`;

function installOf(value: string | undefined): Install {
	const install = value ?? (process.env.OMP_PROFILE === "local" ? "local" : "main");
	if (install !== "main" && install !== "local")
		throw new CliUsageError(`--install must be main or local, got "${install}"`);
	return install;
}

/** Registry + consent without keys, BM or models: enough for list/new/edit/history/rollback. */
async function lightRegistry(): Promise<FilePersonaRegistry> {
	const settings = await Settings.init({ cwd: os.homedir() });
	const paths = resolveCouncilPaths({ memoryRoot: cfgCouncilMemoryRoot.get(settings) });
	const consent = new FileConsentStore(paths, new CouncilKeyStore(paths, new SecretToolKekProvider()));
	return new FilePersonaRegistry(paths, { assertAllowed: persona => consent.assertAllowed(persona) });
}

function personaRow(persona: Persona): string {
	const flags = [persona.primary ? "primary" : "", persona.pinned ? "pinned" : "", persona.hidden ? "hidden" : ""]
		.filter(Boolean)
		.join(",");
	return `${chalk.bold(persona.id.padEnd(18))} ${persona.name.padEnd(12)} ${persona.kind.padEnd(10)} v${String(persona.version).padEnd(4)} ${persona.title}${flags ? chalk.dim(` [${flags}]`) : ""}`;
}

async function cmdList(): Promise<void> {
	const personas = await (await lightRegistry()).list();
	if (personas.length === 0) {
		process.stdout.write(`no personas yet — create one: omp council new <template> --id <id>\n`);
		return;
	}
	for (const persona of personas) process.stdout.write(`${personaRow(persona)}\n`);
}

async function cmdNew(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: { id: { type: "string" }, name: { type: "string" }, primary: { type: "boolean", default: false } },
	});
	const template = positionals[0];
	if (!template || !values.id)
		throw new CliUsageError("usage: omp council new <template> --id <id> [--name N] [--primary]");
	const registry = await lightRegistry();
	if ((await registry.list()).some(persona => persona.id === values.id)) {
		throw new CliUsageError(`persona "${values.id}" already exists`);
	}
	const persona = await registry.upsert(
		personaFromTemplate(template, { id: values.id, name: values.name, primary: values.primary }),
	);
	process.stdout.write(`${chalk.green("created")} ${personaRow(persona)}\n`);
}

async function cmdEdit(argv: string[]): Promise<void> {
	const id = argv[0];
	if (!id) throw new CliUsageError("usage: omp council edit <id>");
	const registry = await lightRegistry();
	const current = await registry.get(id);
	const { soul, version: _v, createdAt: _c, updatedAt: _u, id: _id, ...rest } = current;
	const file = path.join(os.tmpdir(), `omp-council-${id}-${randomBytes(4).toString("hex")}.yml`);
	await fs.writeFile(file, `${YAML.stringify({ ...rest, soul }, null, 2)}\n`, { mode: 0o600 });
	try {
		const editor = process.env.VISUAL || process.env.EDITOR || "nano";
		const proc = Bun.spawn(["sh", "-c", `${editor} "$1"`, "sh", file], { stdio: ["inherit", "inherit", "inherit"] });
		if ((await proc.exited) !== 0) throw new Error(`${editor} exited with an error; nothing saved`);
		const edited = YAML.parse(await fs.readFile(file, "utf8")) as Partial<Persona>;
		const next: Persona = {
			...current,
			...edited,
			id: current.id,
			version: current.version,
			createdAt: current.createdAt,
		};
		const saved = await registry.upsert(next);
		process.stdout.write(
			saved.version === current.version
				? `${chalk.green("saved")} ${personaRow(saved)}\n`
				: `${chalk.green("saved")} ${personaRow(saved)} ${chalk.dim(`(v${current.version} → v${saved.version})`)}\n`,
		);
	} finally {
		await fs.rm(file, { force: true });
	}
}

async function cmdHistory(argv: string[]): Promise<void> {
	const id = argv[0];
	if (!id) throw new CliUsageError("usage: omp council history <id>");
	for (const entry of await (await lightRegistry()).history(id)) {
		process.stdout.write(`v${entry.version}  ${entry.at}  ${entry.persona.name} — ${entry.persona.title}\n`);
	}
}

async function cmdRollback(argv: string[]): Promise<void> {
	const [id, raw] = argv;
	const version = Number(raw);
	if (!id || !Number.isInteger(version)) throw new CliUsageError("usage: omp council rollback <id> <version>");
	const persona = await (await lightRegistry()).rollback(id, version);
	process.stdout.write(`${chalk.green("restored")} ${personaRow(persona)}\n`);
}

async function chatTurn(
	runtime: CouncilRuntime,
	persona: Persona,
	install: Install,
	chatId: string,
	text: string,
): Promise<void> {
	const message: ChatMessage = {
		id: `msg_${randomBytes(6).toString("hex")}`,
		chatId,
		author: { type: "yuri" },
		at: new Date().toISOString(),
		text,
		status: "sent",
		reactions: {},
		aiGenerated: false,
	};
	const controller = new AbortController();
	const onSigint = () => controller.abort();
	process.once("SIGINT", onSigint);
	let speaking = false;
	try {
		for await (const out of runtime.brain.respond({
			persona,
			install,
			chatId,
			message,
			channel: "gui_composer",
			recentPerception: [],
			signal: controller.signal,
		})) {
			if (out.type === "activity" && out.detail) process.stderr.write(chalk.dim(`… ${out.detail}\n`));
			else if (out.type === "verdict_chip") {
				const v = out.verdict;
				const conf = v.choice === "undetermined" ? "" : ` ${Math.round(v.confidence * 100)}%`;
				const cond = v.conditionalOn?.length ? `; only if ${v.conditionalOn.join(", ")}` : "";
				process.stdout.write(
					chalk.cyan(`[${out.label}${conf}; orderings ${Math.round(v.orderingAgreement * 100)}%${cond}]\n`),
				);
				if (v.secondOpinion && v.secondOpinion.choice !== v.choice) {
					const second =
						v.secondOpinion.choice === "undetermined" ? "undetermined" : OPTION_LETTERS[v.secondOpinion.choice];
					process.stdout.write(chalk.yellow(`[second opinion ${v.secondOpinion.modelId}: ${second}]\n`));
				}
			} else if (out.type === "position_change") {
				process.stdout.write(
					chalk.magenta(
						`[position ${String(out.change.from)} → ${String(out.change.to)} (${out.change.deltaType})]\n`,
					),
				);
			} else if (out.type === "say_sentence") {
				if (!speaking) process.stdout.write(`${chalk.bold(persona.name)}: `);
				speaking = !out.final;
				process.stdout.write(out.text);
				process.stdout.write(out.final ? "\n" : " ");
			} else if (out.type === "error") process.stderr.write(chalk.red(`error: ${out.message}\n`));
		}
	} finally {
		process.off("SIGINT", onSigint);
	}
}

async function cmdChat(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: { install: { type: "string" }, root: { type: "string" } },
	});
	const [id, ...words] = positionals;
	if (!id) throw new CliUsageError("usage: omp council chat <id> [message]");
	const install = installOf(values.install);
	let sandboxed: { paths: CouncilPaths; env: Record<string, string> } | undefined;
	if (values.root) {
		const settings = await Settings.init({ cwd: os.homedir() });
		const sandbox = await prepareCouncilRootSandbox(values.root, settings);
		applyCouncilRootSandbox(settings, sandbox);
		sandboxed = { paths: sandbox.paths, env: sandbox.env };
		process.stderr.write(chalk.dim(`sandbox ${sandbox.dir}\n`));
	}
	const runtime = await createCouncilRuntime({ install, ...sandboxed });
	try {
		const persona = await runtime.personas.get(id);
		const chatId = `cli-${persona.id}`;
		if (words.length > 0) {
			await chatTurn(runtime, persona, install, chatId, words.join(" "));
			return;
		}
		const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
		process.stderr.write(chalk.dim(`${persona.name} (${persona.title}) — empty line or Ctrl+D to leave\n`));
		try {
			while (true) {
				const line = await rl.question(chalk.green("ты: ")).catch(() => "");
				if (!line.trim()) break;
				await chatTurn(runtime, persona, install, chatId, line.trim());
			}
		} finally {
			rl.close();
		}
	} finally {
		await runtime.dispose();
	}
}

/**
 * Lazy loaders for the other council slices (daemon, install, eval, training). Each specifier is a literal so the
 * compiled binary bundles the module; the call happens only for the subcommand that needs it, so `omp council list`
 * never loads the daemon or the eval harness.
 */
const SLICES = {
	"./daemon/serve": () => import("./daemon/serve"),
	"./daemon/index": () => import("./daemon/index"),
	"./install/install": () => import("./install/install"),
	"./training/index": () => import("./training/index"),
	"./eval/runner": () => import("./eval/runner"),
	"./eval/bench": () => import("./eval/bench"),
	"./eval/rater-source": () => import("./eval/rater-source"),
} as const;

type SliceSpecifier = keyof typeof SLICES;

async function sliceModule(specifier: SliceSpecifier): Promise<Record<string, unknown>> {
	return (await SLICES[specifier]()) as unknown as Record<string, unknown>;
}

function sliceFunction<T>(module: Record<string, unknown>, specifier: SliceSpecifier, name: string): T {
	const fn = module[name];
	if (typeof fn !== "function") throw new Error(`${specifier} does not export ${name}`);
	return fn as T;
}

type SliceEntry = (options: Record<string, unknown>) => unknown;

async function runSlice(specifier: SliceSpecifier, name: string, options: Record<string, unknown>): Promise<void> {
	const entry = sliceFunction<SliceEntry>(await sliceModule(specifier), specifier, name);
	const code = await entry(options);
	if (typeof code === "number") process.exitCode = code;
}

/** Settings, model registry and a selector → model handle resolver for eval and training. */
async function modelContext() {
	const settings = await Settings.init({ cwd: os.homedir() });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
	await modelRegistry.hydrateCredentialScopedModelCaches();
	const resolveSync = (selector: string, sessionId: string): ModelHandle => {
		const resolved = resolveModelRoleValue(selector, modelRegistry.getAvailable("all"), {
			settings,
			matchPreferences: getModelMatchPreferences(settings),
		});
		if (!resolved.model) throw new Error(`no available model matches "${selector}"`);
		return {
			model: resolved.model,
			apiKey: modelRegistry.resolver(resolved.model, sessionId),
			thinkingLevel: concreteThinkingLevel(resolved.thinkingLevel),
			registry: modelRegistry,
			settings,
		};
	};
	return {
		settings,
		modelRegistry,
		paths: resolveCouncilPaths({ memoryRoot: cfgCouncilMemoryRoot.get(settings) }),
		resolveSync,
		resolveModel: async (selector: string) => resolveSync(selector, `council-cli:${selector}`),
		close: () => authStorage.close(),
	};
}

export async function runCouncilCli(argv: string[]): Promise<void> {
	const [sub, ...rest] = argv;
	// `--install` is consumed here; slice parsers are strict and do not know it.
	const sliceArgv = rest.filter(
		(arg, i) => arg !== "--install" && rest[i - 1] !== "--install" && !arg.startsWith("--install="),
	);
	const flags = (spec: ParseArgsOptionsConfig) =>
		parseArgs({ args: rest, allowPositionals: true, strict: false, options: spec }).values as Record<string, unknown>;
	switch (sub) {
		case undefined:
		case "help":
		case "--help":
		case "-h":
			process.stdout.write(`${USAGE}\n`);
			return;
		case "list":
			return cmdList();
		case "new":
			return cmdNew(rest);
		case "edit":
			return cmdEdit(rest);
		case "history":
			return cmdHistory(rest);
		case "rollback":
			return cmdRollback(rest);
		case "chat":
			return cmdChat(rest);
		case "bm-proxy": {
			const { runBmProxy } = await import("./bm-proxy");
			return runBmProxy();
		}
		case "serve": {
			const values = flags({ install: { type: "string" }, bench: { type: "boolean" } });
			return runSlice("./daemon/serve", "runCouncilServe", {
				install: installOf(values.install as string | undefined),
				bench: values.bench === true,
				createRuntime: createCouncilRuntime,
				templates: () => PERSONA_TEMPLATES.map(t => ({ id: t.id, title: t.title, persona: t.persona })),
			});
		}
		case "doctor":
		case "status": {
			const values = flags({ install: { type: "string" }, "no-probe": { type: "boolean" } });
			return runSlice("./daemon/serve", sub === "doctor" ? "runCouncilDoctor" : "runCouncilStatus", {
				install: installOf(values.install as string | undefined),
				probe: values["no-probe"] !== true,
			});
		}
		case "install": {
			const values = flags({ install: { type: "string" }, "refresh-local": { type: "boolean" } });
			return runSlice("./install/install", "runCouncilInstall", {
				install: installOf(values.install as string | undefined),
				refreshLocal: values["refresh-local"] === true,
			});
		}
		case "controls":
		case "join":
		case "stop":
		case "open": {
			const values = flags({ install: { type: "string" } });
			const name = {
				controls: "runCouncilControls",
				join: "runCouncilJoin",
				stop: "runCouncilStop",
				open: "runCouncilOpen",
			}[sub];
			return runSlice("./daemon/index", name, {
				install: installOf(values.install as string | undefined),
				argv: rest,
			});
		}
		case "ingest":
		case "train": {
			const values = flags({ install: { type: "string" } });
			const ctx = await modelContext();
			try {
				return await runSlice("./training/index", sub === "ingest" ? "runCouncilIngest" : "runCouncilTrain", {
					install: installOf(values.install as string | undefined),
					argv: sliceArgv,
					createRuntime: createCouncilRuntime,
					resolveModel: ctx.resolveModel,
				});
			} finally {
				ctx.close();
			}
		}
		case "eval": {
			const values = flags({ install: { type: "string" }, "premise-model": { type: "string" } });
			const installs: Install[] = values.install ? [installOf(values.install as string)] : ["main", "local"];
			// `--premise-model` overrides the setting for one run; the runner's strict parser does not know it.
			const premiseOverride = values["premise-model"] as string | undefined;
			const evalArgv = sliceArgv.filter(
				(arg, i) =>
					arg !== "--premise-model" &&
					sliceArgv[i - 1] !== "--premise-model" &&
					!arg.startsWith("--premise-model="),
			);
			const ctx = await modelContext();
			try {
				const raterSourceSpec: SliceSpecifier = "./eval/rater-source";
				const createEvalRaterSource = sliceFunction<
					(o: {
						settings: Settings;
						registry: ModelRegistry;
						paths: CouncilPaths;
						premiseOverride?: string;
					}) => unknown
				>(await sliceModule(raterSourceSpec), raterSourceSpec, "createEvalRaterSource");
				return await runSlice("./eval/runner", "runCouncilEval", {
					installs,
					createRuntime: createCouncilRuntime,
					ratersFor: createEvalRaterSource({
						settings: ctx.settings,
						registry: ctx.modelRegistry,
						paths: ctx.paths,
						premiseOverride,
					}),
					sources: {
						vault: path.dirname(ctx.paths.memoryRoot),
						councilRoot: ctx.paths.root,
						memoryRoot: ctx.paths.memoryRoot,
						keysDir: ctx.paths.keysDir,
					},
					sandboxRoot: cfgCouncilEvalSandboxRoot.get(ctx.settings),
					reportDir: cfgCouncilEvalReportDir.get(ctx.settings),
					argv: evalArgv,
				});
			} finally {
				ctx.close();
			}
		}
		case "bench": {
			const values = flags({ install: { type: "string" } });
			const settings = await Settings.init({ cwd: os.homedir() });
			return runSlice("./eval/bench", "runCouncilBench", {
				install: installOf(values.install as string | undefined),
				argv: sliceArgv,
				reportDir: cfgCouncilEvalReportDir.get(settings),
			});
		}
		default:
			throw new CliUsageError(`unknown council command "${sub}"\n${USAGE}`);
	}
}

/** Resolves once everything written to `stream` so far has been handed to the OS. */
function drained(stream: NodeJS.WriteStream): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	stream.write("", () => resolve());
	return promise;
}

export default class Council extends Command {
	static description = councilHelp.description;
	static strict = false;

	/**
	 * Every council subcommand is finite: it returns after its work and its own disposal (runtime, auth storage,
	 * daemon shutdown). Whatever is still referenced then (provider keep-alive sockets, a model session or child a
	 * library left behind) must not keep a finished command running, so the process ends here with the command's
	 * exit code. Failures propagate to the CLI runner, which reports them and exits.
	 */
	async run(): Promise<void> {
		await runCouncilCli(this.argv);
		await Promise.all([drained(process.stdout), drained(process.stderr)]);
		process.exit();
	}
}
