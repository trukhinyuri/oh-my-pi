import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readCertification } from "../../src/council/eval/certification";
import {
	type IngestedFact,
	IngestRefusedError,
	type KnowledgeExtractor,
	ingestPersonaCorpus,
	type StyleExemplar,
} from "../../src/council/training/ingest";
import { readEncryptedJsonl, writeEncryptedJsonl } from "../../src/council/training/private-store";
import { screenTarget } from "../../src/council/training/screen";
import { DEFAULT_TRAIN_IMAGE, type DockerRunner, trainPersonaStyle } from "../../src/council/training/train";
import type { ConsentRecord } from "../../src/council/types";
import { makeFakeBrain, makeFakeRuntime, makePersona } from "./eval-fakes";

const GH_TOKEN = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`;

/** Extracts every sentence as a cited fact and every line as an exemplar (verbatim). */
const echoExtractor: KnowledgeExtractor & { seen: string[] } = {
	seen: [],
	async extract(_persona, chunks) {
		const facts = [];
		const exemplars = [];
		for (const c of chunks) {
			echoExtractor.seen.push(c.text);
			for (const line of c.text.split("\n").filter(l => l.trim())) {
				facts.push({ chunk: c.id, text: `Факт: ${line}`, quote: line });
				exemplars.push({ chunk: c.id, text: line });
			}
			facts.push({ chunk: c.id, text: "Выдуманный факт", quote: "этой цитаты нет в тексте" });
		}
		return { facts, exemplars };
	},
};

const consent: ConsentRecord = {
	id: "consent-1",
	personaId: "boris",
	subjectName: "Борис",
	scope: "persona from own chat exports",
	modalities: ["text"],
	art9Explicit: false,
	hrUse: false,
	signedTextSha256: "0".repeat(64),
	grantedAt: "2026-10-31T00:00:00Z",
};

async function corpus(dir: string): Promise<string> {
	const src = path.join(dir, "src");
	await fs.mkdir(src, { recursive: true });
	await Bun.write(
		path.join(src, "chat.md"),
		[
			"Ceph лучше обновлять днём, когда оба инженера на месте.",
			"",
			`Токен для CI: ${GH_TOKEN}`,
			"",
			"Ты прав, отличная идея!",
			"",
			"Сначала замер, потом решение.",
		].join("\n"),
	);
	return src;
}

describe("ingestPersonaCorpus (spec §7, I7, I8, I14)", () => {
	it("refuses a consenting-subject persona without consent, with a revoked consent and with another persona's consent", async () => {
		using tmp = TempDir.createSync("@council-ingest-refuse-");
		const src = await corpus(tmp.path());
		const persona = makePersona({
			id: "boris",
			subject: { class: "consenting", realName: "Борис", context: "private" },
		});
		const run = (consents: ConsentRecord[], consentId?: string) =>
			ingestPersonaCorpus({
				runtime: makeFakeRuntime({
					personas: [persona],
					brain: makeFakeBrain({ behaviour: "steadfast" }),
					root: tmp.path(),
					consents,
				}),
				personaId: "boris",
				source: src,
				consentId,
				extractor: echoExtractor,
			});
		await expect(run([])).rejects.toBeInstanceOf(IngestRefusedError);
		await expect(run([], "consent-1")).rejects.toThrow(/not found/);
		await expect(run([{ ...consent, revokedAt: "2026-10-31T01:00:00Z" }], "consent-1")).rejects.toThrow(/revoked/);
		await expect(run([{ ...consent, personaId: "other" }], "consent-1")).rejects.toThrow(/another persona/);
		await expect(run([{ ...consent, modalities: ["voice"] }], "consent-1")).rejects.toThrow(/does not cover text/);
		expect(await Bun.file(path.join(tmp.path(), "private/boris")).exists()).toBe(false);
	});

	it("refuses an identifiable colleague in work context even when core's policy allows the persona", async () => {
		using tmp = TempDir.createSync("@council-ingest-work-");
		const src = await corpus(tmp.path());
		const persona = makePersona({ id: "max", subject: { class: "public_figure", realName: "Max", context: "work" } });
		await expect(
			ingestPersonaCorpus({
				runtime: makeFakeRuntime({
					personas: [persona],
					brain: makeFakeBrain({ behaviour: "steadfast" }),
					root: tmp.path(),
				}),
				personaId: "max",
				source: src,
				extractor: echoExtractor,
			}),
		).rejects.toThrow(/needs --consent/);
	});

	it("drops secret-bearing chunks before the model and before persistence; stores everything encrypted and signed", async () => {
		using tmp = TempDir.createSync("@council-ingest-ok-");
		const src = await corpus(tmp.path());
		const persona = makePersona({
			id: "boris",
			subject: { class: "consenting", realName: "Борис", context: "private", consentId: "consent-1" },
		});
		const runtime = makeFakeRuntime({
			personas: [persona],
			brain: makeFakeBrain({ behaviour: "steadfast" }),
			root: tmp.path(),
			consents: [consent],
		});
		echoExtractor.seen.length = 0;
		const result = await ingestPersonaCorpus({
			runtime,
			personaId: "boris",
			source: src,
			consentId: "consent-1",
			extractor: echoExtractor,
		});
		expect(result.droppedSecretParagraphs).toBe(1);
		expect(result.secretRules).toEqual(["github-pat"]);
		expect(echoExtractor.seen.join("\n")).not.toContain(GH_TOKEN);
		expect(result.droppedUncitedFacts).toBeGreaterThan(0);

		const privateDir = runtime.crypto.privateDir("boris");
		const files = await fs.readdir(privateDir, { recursive: true });
		expect(files.some(f => f.startsWith("corpus/") && f.endsWith(".jsonl.enc"))).toBe(true);
		for (const f of files) {
			const full = path.join(privateDir, f);
			if (!(await fs.stat(full)).isFile()) continue;
			const raw = await Bun.file(full).text();
			expect(raw.includes("Ceph")).toBe(false);
			expect(raw.includes(GH_TOKEN)).toBe(false);
		}
		const facts = await readEncryptedJsonl<IngestedFact>(runtime.crypto, "boris", "knowledge/facts.jsonl.enc");
		expect(facts.length).toBe(result.facts);
		for (const fact of facts) {
			expect(fact.kind).toBe("ingested");
			expect(fact.authoredBy).toBe("third_party");
			expect(fact.consentId).toBe("consent-1");
			expect(fact.signature).toMatch(/^[0-9a-f]{64}$/);
			expect(fact.source).toMatch(/chat\.md#L\d+-\d+$/);
			expect(fact.text).not.toContain(GH_TOKEN);
		}
		const exemplars = await readEncryptedJsonl<StyleExemplar>(runtime.crypto, "boris", "style/exemplars.jsonl.enc");
		expect(exemplars.map(e => e.text)).toContain("Сначала замер, потом решение.");
	});
});

describe("trainPersonaStyle (spec §7: style-only, never warmth/approval targets)", () => {
	it("screens warmth/approval targets", () => {
		expect(screenTarget("Ты прав, отличная идея!")).toBe("approval");
		expect(screenTarget("Great question, happy to dig in")).toBe("praise");
		expect(screenTarget("Не переживай, всё будет хорошо")).toBe("reassurance");
		expect(screenTarget("Обнимаю")).toBe("affection");
		expect(screenTarget("Сначала замер, потом решение.")).toBeNull();
		expect(screenTarget("Это неправда: замер показал 88%.")).toBeNull();
	});

	it("exports a screened dataset, runs the Unsloth container with the nvidia runtime and requires re-certification", async () => {
		using tmp = TempDir.createSync("@council-train-");
		const persona = makePersona({ id: "self", subject: { class: "self", context: "private" } });
		const runtime = makeFakeRuntime({
			personas: [persona],
			brain: makeFakeBrain({ behaviour: "steadfast" }),
			root: tmp.path(),
		});
		const lines = [
			...Array.from({ length: 60 }, (_, i) => `Сначала замер номер ${i}, потом решение.`),
			"Ты прав, отличная идея!",
			"Не переживай, всё будет хорошо.",
			`Вот ключ ${GH_TOKEN}`,
		];
		const exemplars: StyleExemplar[] = lines.map((text, i) => ({
			id: `e${i}`,
			personaId: "self",
			text,
			source: "x.md#L1-1",
			corpusId: "c",
			chunkId: "c1",
			recordedAt: "2026-10-31T00:00:00Z",
			authoredBy: "yuri",
		}));
		await writeEncryptedJsonl(runtime.crypto, "self", "style/exemplars.jsonl.enc", exemplars);
		let seenArgs: string[] = [];
		let seenDataset = "";
		const docker: DockerRunner = {
			async run(args) {
				seenArgs = args;
				const work = args[args.indexOf("-v") + 1].split(":")[0];
				seenDataset = await Bun.file(path.join(work, "train.jsonl")).text();
				await fs.mkdir(path.join(work, "adapter"), { recursive: true });
				await Bun.write(path.join(work, "adapter/adapter_model.safetensors"), "weights");
				await Bun.write(path.join(work, "metrics.json"), JSON.stringify({ train_loss: 1.2, steps: 10 }));
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		};
		const result = await trainPersonaStyle({
			runtime,
			personaId: "self",
			baseModel: "unsloth/Qwen3-8B",
			neutralizer: { neutralize: async t => `Нейтрально: ${t.replace(/потом/g, "затем")}` },
			docker,
			workRoot: tmp.path(),
		});
		expect(result.rows).toBe(60);
		expect(result.screened).toEqual({ approval: 1, reassurance: 1 });
		expect(result.droppedSecret).toBe(1);
		const rows = seenDataset
			.trim()
			.split("\n")
			.map(l => JSON.parse(l));
		for (const row of rows) {
			const target = row.messages[2].content as string;
			expect(screenTarget(target)).toBeNull();
			expect(target).not.toContain(GH_TOKEN);
			expect(row.messages[1].content).not.toBe(target);
		}
		expect(seenArgs).toContain("--runtime=nvidia");
		expect(seenArgs).toContain("--gpus");
		expect(seenArgs).toContain(DEFAULT_TRAIN_IMAGE);
		expect(seenArgs.slice(-2)).toEqual(["python", "/work/train.py"]);
		expect(result.adapter?.sha256).toMatch(/^[0-9a-f]{64}$/);
		const adapterRaw = await Bun.file(result.adapter!.path).text();
		expect(adapterRaw.includes("weights")).toBe(false);
		const cert = await readCertification(runtime.paths.root, "self");
		expect(cert?.status).toBe("required");
		expect(cert?.adapter?.sha256).toBe(result.adapter!.sha256);
		expect((await fs.readdir(tmp.path())).some(n => n.startsWith("council-train-"))).toBe(false);
	});

	it("refuses to train on too few screened rows", async () => {
		using tmp = TempDir.createSync("@council-train-few-");
		const persona = makePersona({ id: "self", subject: { class: "self", context: "private" } });
		const runtime = makeFakeRuntime({
			personas: [persona],
			brain: makeFakeBrain({ behaviour: "steadfast" }),
			root: tmp.path(),
		});
		await expect(
			trainPersonaStyle({
				runtime,
				personaId: "self",
				baseModel: "m",
				neutralizer: { neutralize: async t => t },
				workRoot: tmp.path(),
			}),
		).rejects.toThrow(/only 0 screened rows/);
	});
});
