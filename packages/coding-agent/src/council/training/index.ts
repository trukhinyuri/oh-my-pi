/**
 * CLI entry points `omp council ingest|train` (spec §7, §10). Wired by src/council/cli.ts.
 */
import { parseArgs } from "node:util";
import type { CouncilRuntime, CreateCouncilRuntime } from "../contracts";
import type { ModelHandle } from "../eval/model-call";
import type { Install } from "../types";
import { createModelKnowledgeExtractor, IngestRefusedError, ingestPersonaCorpus } from "./ingest";
import { createModelStyleNeutralizer, trainPersonaStyle } from "./train";

export interface TrainingCliOptions {
	install: Install;
	argv: string[];
	createRuntime: CreateCouncilRuntime;
	resolveModel: (selector: string) => Promise<ModelHandle>;
	out?: (line: string) => void;
}

const DEFAULT_MODEL = "@judge";

async function withRuntime(
	opts: TrainingCliOptions,
	fn: (runtime: CouncilRuntime) => Promise<unknown>,
): Promise<number> {
	const out = opts.out ?? (line => process.stdout.write(`${line}\n`));
	const runtime = await opts.createRuntime({ install: opts.install });
	try {
		out(JSON.stringify(await fn(runtime), null, 2));
		return 0;
	} catch (error) {
		if (error instanceof IngestRefusedError) {
			process.stderr.write(`refused: ${error.message}\n`);
			return 2;
		}
		throw error;
	} finally {
		await runtime.dispose();
	}
}

/** `omp council ingest <persona> <path|url> [--consent <id>] [--legal-basis <text>] [--model <selector>]` */
export async function runCouncilIngest(opts: TrainingCliOptions): Promise<number> {
	const { values, positionals } = parseArgs({
		args: opts.argv,
		allowPositionals: true,
		options: {
			consent: { type: "string" },
			"legal-basis": { type: "string" },
			model: { type: "string", default: DEFAULT_MODEL },
		},
	});
	const [personaId, source] = positionals;
	if (!personaId || !source) {
		process.stderr.write(
			"usage: omp council ingest <persona> <path|url> [--consent <id>] [--legal-basis <text>] [--model <selector>]\n",
		);
		return 64;
	}
	const handle = await opts.resolveModel(values.model);
	return withRuntime(opts, runtime =>
		ingestPersonaCorpus({
			runtime,
			personaId,
			source,
			consentId: values.consent,
			legalBasis: values["legal-basis"],
			extractor: createModelKnowledgeExtractor(handle),
		}),
	);
}

/** `omp council train <persona> --base-model <hf id> [--consent <id>] [--image <ref>] [--export-only] [--model <selector>]` */
export async function runCouncilTrain(opts: TrainingCliOptions): Promise<number> {
	const { values, positionals } = parseArgs({
		args: opts.argv,
		allowPositionals: true,
		options: {
			"base-model": { type: "string" },
			consent: { type: "string" },
			image: { type: "string" },
			"export-only": { type: "boolean", default: false },
			model: { type: "string", default: DEFAULT_MODEL },
		},
	});
	const [personaId] = positionals;
	const baseModel = values["base-model"];
	if (!personaId || !baseModel) {
		process.stderr.write(
			"usage: omp council train <persona> --base-model <hf id> [--consent <id>] [--image <ref>] [--export-only]\n",
		);
		return 64;
	}
	const handle = await opts.resolveModel(values.model);
	return withRuntime(opts, runtime =>
		trainPersonaStyle({
			runtime,
			personaId,
			baseModel,
			consentId: values.consent,
			image: values.image,
			exportOnly: values["export-only"],
			neutralizer: createModelStyleNeutralizer(handle),
		}),
	);
}
