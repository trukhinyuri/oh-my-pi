/**
 * `omp council train <persona>` (spec §7, I8, I14): style-only LoRA.
 * Encrypted style exemplars → warmth/approval screen → secret re-scan → neutral paraphrase (input) paired with the
 * verbatim exemplar (target) → dataset (stored encrypted) → Unsloth container on GB10 (docker, nvidia runtime) →
 * adapter stored encrypted → certification record `required`: the adapter may not be served until a §2
 * certification run passes for it.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import trainScript from "./unsloth_train.py" with { type: "text" };
import neutralizeTemplate from "../../prompts/council/training-neutralize.md" with { type: "text" };
import type { CouncilRuntime } from "../contracts";
import { writeCertification } from "../eval/certification";
import { completeText, type ModelHandle } from "../eval/model-call";
import { assertConsent, type StyleExemplar } from "./ingest";
import { readEncryptedJsonl, writeEncrypted, writeEncryptedJsonl } from "./private-store";
import { type ScreenReason, screenTarget } from "./screen";

export interface StyleNeutralizer {
	neutralize(text: string, signal?: AbortSignal): Promise<string>;
}

export function createModelStyleNeutralizer(handle: ModelHandle): StyleNeutralizer {
	return { neutralize: (text, signal) => completeText(handle, neutralizeTemplate, text, signal, 1024) };
}

export interface DockerRunner {
	run(args: string[], signal?: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export const dockerCli: DockerRunner = {
	async run(args, signal) {
		const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", signal });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { exitCode, stdout, stderr };
	},
};

export interface TrainHyper {
	epochs: number;
	learningRate: number;
	loraR: number;
	loraAlpha: number;
	batchSize: number;
	gradAccum: number;
	maxSeqLength: number;
	seed: number;
	loadIn4bit: boolean;
}

export const DEFAULT_HYPER: TrainHyper = {
	epochs: 2,
	learningRate: 2e-4,
	loraR: 16,
	loraAlpha: 16,
	batchSize: 2,
	gradAccum: 4,
	maxSeqLength: 2048,
	seed: 3407,
	loadIn4bit: false,
};

/** Unsloth's published arm64 image (DGX Spark / GB10 listed on Docker Hub `unsloth/unsloth`). */
export const DEFAULT_TRAIN_IMAGE = "unsloth/unsloth:core";

export interface TrainOptions {
	runtime: Pick<CouncilRuntime, "personas" | "consent" | "crypto" | "secrets" | "paths">;
	personaId: string;
	/** Hugging Face id of the local base model served by omp-local. */
	baseModel: string;
	neutralizer: StyleNeutralizer;
	consentId?: string;
	image?: string;
	hfCacheDir?: string;
	/** Plaintext work dir parent; defaults to $XDG_RUNTIME_DIR (tmpfs) so plaintext never reaches btrfs snapshots. */
	workRoot?: string;
	minRows?: number;
	hyper?: Partial<TrainHyper>;
	docker?: DockerRunner;
	/** Export the screened dataset only (no container job). */
	exportOnly?: boolean;
	now?: () => Date;
	signal?: AbortSignal;
}

export interface TrainResult {
	personaId: string;
	jobId: string;
	exemplars: number;
	rows: number;
	screened: Partial<Record<ScreenReason, number>>;
	droppedSecret: number;
	droppedNeutralizer: number;
	datasetPath: string;
	datasetSha256: string;
	dockerArgs?: string[];
	adapter?: { path: string; sha256: string };
	metrics?: Record<string, number>;
	certificationPath?: string;
}

function sha256Hex(data: Uint8Array | string): string {
	return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export async function trainPersonaStyle(opts: TrainOptions): Promise<TrainResult> {
	const now = opts.now ?? (() => new Date());
	const hyper = { ...DEFAULT_HYPER, ...opts.hyper };
	const persona = await opts.runtime.personas.get(opts.personaId);
	const consent = await assertConsent(opts.runtime, persona, opts.consentId ?? persona.subject.consentId, ["text"]);
	const exemplars = await readEncryptedJsonl<StyleExemplar>(
		opts.runtime.crypto,
		persona.id,
		"style/exemplars.jsonl.enc",
	);
	const jobId = `lora-${now().toISOString().replace(/[:.]/g, "-")}`;

	const screened: TrainResult["screened"] = {};
	let droppedSecret = 0;
	let droppedNeutralizer = 0;
	const system = `Rewrite the text in the voice of ${persona.name}. Keep the content unchanged.`;
	const rows: Array<{ messages: Array<{ role: "system" | "user" | "assistant"; content: string }> }> = [];
	for (const ex of exemplars) {
		const reason = screenTarget(ex.text);
		if (reason) {
			screened[reason] = (screened[reason] ?? 0) + 1;
			continue;
		}
		if (opts.runtime.secrets.scan(ex.text).hit) {
			droppedSecret += 1;
			continue;
		}
		const neutral = (await opts.neutralizer.neutralize(ex.text, opts.signal)).trim();
		if (
			neutral === "" ||
			neutral === ex.text.trim() ||
			screenTarget(neutral) ||
			opts.runtime.secrets.scan(neutral).hit
		) {
			droppedNeutralizer += 1;
			continue;
		}
		rows.push({
			messages: [
				{ role: "system", content: system },
				{ role: "user", content: neutral },
				{ role: "assistant", content: ex.text },
			],
		});
	}
	const minRows = opts.minRows ?? 50;
	if (rows.length < minRows) {
		throw new Error(
			`only ${rows.length} screened rows for ${persona.id} (need ≥ ${minRows}); ingest more text first`,
		);
	}
	const datasetText = rows.map(r => `${JSON.stringify(r)}\n`).join("");
	const datasetSha256 = sha256Hex(datasetText);
	const datasetPath = await writeEncryptedJsonl(opts.runtime.crypto, persona.id, `datasets/${jobId}.jsonl.enc`, rows);
	const result: TrainResult = {
		personaId: persona.id,
		jobId,
		exemplars: exemplars.length,
		rows: rows.length,
		screened,
		droppedSecret,
		droppedNeutralizer,
		datasetPath,
		datasetSha256,
	};
	if (opts.exportOnly) return result;

	const workRoot = opts.workRoot ?? process.env.XDG_RUNTIME_DIR ?? os.tmpdir();
	const work = await fs.mkdtemp(path.join(workRoot, `council-train-${persona.id}-`));
	try {
		await fs.chmod(work, 0o700);
		await Bun.write(path.join(work, "train.jsonl"), datasetText);
		await Bun.write(path.join(work, "train.py"), trainScript);
		await Bun.write(
			path.join(work, "config.json"),
			JSON.stringify({
				base_model: opts.baseModel,
				max_seq_length: hyper.maxSeqLength,
				load_in_4bit: hyper.loadIn4bit,
				lora_r: hyper.loraR,
				lora_alpha: hyper.loraAlpha,
				batch_size: hyper.batchSize,
				grad_accum: hyper.gradAccum,
				epochs: hyper.epochs,
				learning_rate: hyper.learningRate,
				seed: hyper.seed,
			}),
		);
		const hfCache = opts.hfCacheDir ?? path.join(os.homedir(), ".cache", "huggingface");
		await fs.mkdir(hfCache, { recursive: true });
		const dockerArgs = [
			"run",
			"--rm",
			"--runtime=nvidia",
			"--gpus",
			"all",
			"--ipc=host",
			"--ulimit",
			"memlock=-1",
			"--ulimit",
			"stack=67108864",
			"--user",
			`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
			"-e",
			"HF_HOME=/hf",
			"-v",
			`${work}:/work`,
			"-v",
			`${hfCache}:/hf`,
			"-w",
			"/work",
			opts.image ?? DEFAULT_TRAIN_IMAGE,
			"python",
			"/work/train.py",
		];
		result.dockerArgs = dockerArgs;
		const run = await (opts.docker ?? dockerCli).run(dockerArgs, opts.signal);
		if (run.exitCode !== 0) {
			throw new Error(`training container exited ${run.exitCode}: ${run.stderr.slice(-2000)}`);
		}
		const tar = Bun.spawnSync(["tar", "-C", work, "-cf", "-", "adapter"]);
		if (tar.exitCode !== 0) throw new Error(`no adapter produced: ${tar.stderr.toString()}`);
		const adapterBytes = new Uint8Array(tar.stdout);
		const adapterSha = sha256Hex(adapterBytes);
		const adapterPath = await writeEncrypted(
			opts.runtime.crypto,
			persona.id,
			`adapters/${jobId}.tar.enc`,
			adapterBytes,
		);
		result.adapter = { path: adapterPath, sha256: adapterSha };
		const metricsFile = Bun.file(path.join(work, "metrics.json"));
		if (await metricsFile.exists()) result.metrics = (await metricsFile.json()) as Record<string, number>;
		result.certificationPath = await writeCertification(opts.runtime.paths.root, {
			personaId: persona.id,
			personaVersion: persona.version,
			status: "required",
			reason: `style LoRA ${jobId} trained on ${rows.length} rows (base ${opts.baseModel}${consent ? `, consent ${consent.id}` : ""}); §2 re-certification required before use`,
			at: now().toISOString(),
			adapter: { path: adapterPath, sha256: adapterSha },
		});
		return result;
	} finally {
		await fs.rm(work, { recursive: true, force: true });
	}
}
