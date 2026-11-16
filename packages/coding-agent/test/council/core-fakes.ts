/** Test doubles for council core tests (never imported by product code). */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { BmClient, BmSearchHit } from "@oh-my-pi/pi-coding-agent/council/memory/bm-client";
import type { CouncilLlm, StageRequest, StageResponse } from "@oh-my-pi/pi-coding-agent/council/models";
import type { ModelStage, Persona } from "@oh-my-pi/pi-coding-agent/council/types";

/** BM stand-in: writes notes to the project root like basic-memory and searches them lexically. */
export class DiskBm implements BmClient {
	constructor(private readonly root: string) {}
	async write(identifier: string, content: string, opts: { overwrite: boolean }): Promise<void> {
		const file = path.join(this.root, identifier);
		await fs.mkdir(path.dirname(file), { recursive: true });
		if (!opts.overwrite) {
			const exists = await fs.stat(file).then(
				() => true,
				() => false,
			);
			if (exists) throw new Error("note exists");
		}
		await fs.writeFile(file, content);
	}
	async search(query: string, opts: { path?: string; limit: number }): Promise<BmSearchHit[]> {
		const hits: BmSearchHit[] = [];
		const glob = new Bun.Glob(`${opts.path ?? "*"}/**/*.md`);
		for await (const rel of glob.scan({ cwd: this.root })) {
			const text = await fs.readFile(path.join(this.root, rel), "utf8");
			if (query.split(/\s+/).some(word => word.length > 2 && text.toLowerCase().includes(word.toLowerCase()))) {
				hits.push({ filePath: rel, score: 1 });
			}
		}
		return hits.slice(0, opts.limit);
	}
	async remove(identifier: string): Promise<void> {
		await fs.rm(path.join(this.root, identifier), { force: true });
	}
	async close(): Promise<void> {}
}

export interface RecordedCall {
	stage: ModelStage;
	request: Omit<StageRequest, "signal">;
}

export type StageHandler = (stage: ModelStage, request: StageRequest, call: number) => string;

/** Scripted CouncilLlm: the handler returns the model text for each call; every call is recorded. */
export class FakeLlm implements CouncilLlm {
	readonly calls: RecordedCall[] = [];
	constructor(private readonly handler: StageHandler) {}

	async complete(stage: ModelStage, request: StageRequest): Promise<StageResponse> {
		this.calls.push({ stage, request: { system: request.system, user: request.user, fast: request.fast } });
		return { text: this.handler(stage, request, this.calls.length), modelId: `fake/${stage}` };
	}

	modelId(stage: ModelStage): string | undefined {
		return `fake/${stage}`;
	}

	callsOf(stage: ModelStage): RecordedCall[] {
		return this.calls.filter(call => call.stage === stage);
	}
}

/** FakeLlm that also streams (render): the scripted text arrives in small deltas; aborts are recorded. */
export class StreamingFakeLlm extends FakeLlm {
	readonly aborted: ModelStage[] = [];

	async *stream(stage: ModelStage, request: StageRequest): AsyncIterable<string> {
		const { text } = await this.complete(stage, request);
		for (let i = 0; i < text.length; i += 7) {
			if (request.signal.aborted) {
				this.aborted.push(stage);
				throw request.signal.reason ?? new Error("aborted");
			}
			await Bun.sleep(1);
			yield text.slice(i, i + 7);
		}
	}
}

export const signal = new AbortController().signal;

export function testPersona(overrides: Partial<Persona> = {}): Persona {
	return {
		id: "sre",
		name: "Марина",
		kind: "colleague",
		title: "SRE",
		primary: false,
		avatar: { type: "shape", shape: "circle", color: "#1FB57A" },
		voice: { engine: "kokoro", voiceId: "bf_emma", speed: 1, language: "auto" },
		soul: "Марина — инженер надёжности. Говорит прямо и цифрами.",
		temperament: { openness: 0.6, conscientiousness: 0.9, extraversion: 0.5, agreeableness: 0.45, neuroticism: 0.25 },
		lens: { domains: ["reliability"], checklist: ["Как выглядит откат?"] },
		subject: { class: "fictional", context: "work" },
		proactivity: { level: "normal", maxUnsolicitedPerHour: 2 },
		models: {},
		toolCaps: ["kb"],
		budgets: { maxRunsPerDay: 10, maxTokensPerDay: 100_000 },
		version: 1,
		createdAt: "2026-10-31T00:00:00.000Z",
		updatedAt: "2026-10-31T00:00:00.000Z",
		...overrides,
	};
}
