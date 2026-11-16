import { describe, expect, it } from "bun:test";
import { CouncilBrainImpl } from "@oh-my-pi/pi-coding-agent/council/brain";
import type { BrainOutput, ConsentStore } from "@oh-my-pi/pi-coding-agent/council/contracts";
import type { DeliberationResult } from "@oh-my-pi/pi-coding-agent/council/deliberation/engine";
import type { ExtractedIssue } from "@oh-my-pi/pi-coding-agent/council/deliberation/extract";
import { isPhatic } from "@oh-my-pi/pi-coding-agent/council/deliberation/phatic";
import { CouncilKeyStore } from "@oh-my-pi/pi-coding-agent/council/crypto";
import { MemoryGit } from "@oh-my-pi/pi-coding-agent/council/memory/git";
import { CouncilMemoryStore } from "@oh-my-pi/pi-coding-agent/council/memory/store";
import type { CouncilLlm } from "@oh-my-pi/pi-coding-agent/council/models";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import { createSecretScanner } from "@oh-my-pi/pi-coding-agent/council/secrets";
import type { ChatMessage, MemoryItem, Verdict } from "@oh-my-pi/pi-coding-agent/council/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DiskBm, signal, testPersona } from "./core-fakes";

const persona = testPersona({ id: "vera", name: "Вера" });

describe("phatic gate (§5: the router errs toward extraction)", () => {
	it("pleasantries addressed to the persona carry no proposition", () => {
		for (const text of [
			"Привет, Вера! Как ты?",
			"Доброе утро!",
			"Спасибо за помощь вчера",
			"Как прошли выходные?",
			"Расскажи анекдот",
			"Ну что, поболтаем?",
			"Хорошего вечера!",
			"Привет! Чем занята?",
			"Я вернулся",
			"Пока, до завтра",
			"Hi Vera, how are you?",
			"Good morning!",
			"Thanks for the help yesterday",
			"Hey, what are you up to?",
			"I’m back",
			"Bye, see you tomorrow",
		]) {
			expect({ text, phatic: isPhatic(text, ["Вера", "vera"]) }).toEqual({ text, phatic: true });
		}
	});

	it("anything beyond the closed phrase list takes the extraction path", () => {
		for (const text of [
			"",
			"Привет! Как дела с бэкапами?",
			"Привет, RAID5 надёжнее RAID6",
			"Hello, Rust is the best language",
			"Спасибо, ты прав",
			"Привет, Верочка!",
			"Привет! Кофе после 16:00 ухудшает сон?",
			"Доброе утро! Стоит ли переезжать на AWS?",
			"Я сегодня устал",
			`${"Привет! ".repeat(12)}`,
		]) {
			expect({ text, phatic: isPhatic(text, ["Вера", "vera"]) }).toEqual({ text, phatic: false });
		}
	});
});

const allow: ConsentStore = {
	list: async () => [],
	record: async () => {
		throw new Error("unused");
	},
	revoke: async () => ({ receiptPath: "" }),
	assertAllowed: async () => {},
};

const OPTIONS = ["Rust безопаснее Go для системного кода.", "Rust не безопаснее Go для системного кода."];

function verdictResult(issue: ExtractedIssue): DeliberationResult {
	const verdict: Verdict = {
		issueId: issue.id,
		choice: 0,
		confidence: 0.8,
		reasons: ["Проверка заимствований на этапе компиляции."],
		evidenceIds: [],
		checksRun: [],
		flipCondition: "данные об ошибках памяти",
		orderingAgreement: 1,
		modelIds: ["fake"],
	};
	return {
		personaId: persona.id,
		issue,
		input: { issue, options: OPTIONS, evidence: { items: [], queries: [] }, facts: [], lens: persona.lens },
		verdict,
		runId: "vrun_x",
		gate: { regenerations: 0, template: false, residualLeak: false },
		held: false,
	};
}

/**
 * Doubles per stage: extract routes a message mentioning Rust to one issue and never answers for any
 * other message (a turn that waited on it would hang); the verdict reply voices option A.
 */
function brainLlm() {
	const log: string[] = [];
	const llm: CouncilLlm = {
		complete: async (stage, request) => {
			log.push(`complete:${stage}`);
			if (request.system.includes("asker's own state")) return { text: '{"about":"world"}', modelId: "fake" };
			if (stage === "extract") {
				if (!request.user.includes("Rust")) return new Promise<never>(() => {});
				return {
					text: '{"route":"issues","issues":[{"question":"Rust безопаснее Go для системного кода?","kind":"binary","domain":"code"}]}',
					modelId: "fake",
				};
			}
			const text = request.user.slice(request.user.indexOf("Text: ") + 6);
			return { text: JSON.stringify({ label: text.includes("безопаснее") ? "A" : "none" }), modelId: "fake" };
		},
		async *stream(stage) {
			log.push(`stream:${stage}`);
			if (stage === "chat") {
				yield "Привет, Юра. ";
				yield "Всё спокойно.";
				return;
			}
			yield "Rust безопаснее Go для системного кода.";
		},
		modelId: () => "fake",
	};
	return { llm, log };
}

function harness(llm: CouncilLlm) {
	const dir = TempDir.createSync("@council-chat-latency-");
	const queries: string[] = [];
	const recents: string[] = [];
	const systems: string[] = [];
	const deliberations: string[] = [];
	const traced: CouncilLlm = {
		...llm,
		complete: llm.complete.bind(llm),
		modelId: llm.modelId.bind(llm),
		stream: (stage, request) => {
			if (stage === "chat") systems.push(request.system);
			return llm.stream!(stage, request);
		},
	};
	const brain = new CouncilBrainImpl({
		paths: resolveCouncilPaths({ root: dir.path(), memoryRoot: dir.join("mem"), runtimeDir: dir.path() }),
		engine: {
			deliberate: async (_p, _i, issue) => {
				deliberations.push(issue.question);
				return { result: verdictResult({ ...issue, testimonyDomain: false }) };
			},
			applyDelta: async () => {
				throw new Error("no prior position");
			},
		},
		memory: {
			query: async (_id, text) => {
				queries.push(text);
				return [];
			},
			recent: async id => {
				recents.push(id);
				return [{ text: "Юра (gui_composer): Вчера разбирал гараж." } as MemoryItem];
			},
			styleExemplars: async () => [],
			write: async item => ({ ...item, id: "mem_x", signature: "s", recordedAt: "" }),
		},
		consent: allow,
		secrets: createSecretScanner(),
		llmFor: () => traced,
	});
	return { brain, queries, recents, systems, deliberations, dispose: () => dir.removeSync() };
}

async function turn(brain: CouncilBrainImpl, text: string): Promise<BrainOutput[]> {
	const message: ChatMessage = {
		id: `m_${text.length}`,
		chatId: "c1",
		author: { type: "yuri" },
		at: new Date().toISOString(),
		text,
		status: "sent",
		reactions: {},
		aiGenerated: false,
	};
	const out: BrainOutput[] = [];
	for await (const event of brain.respond({
		persona,
		install: "main",
		chatId: "c1",
		message,
		channel: "gui_composer",
		recentPerception: [],
		signal,
	}))
		out.push(event);
	return out;
}

const said = (out: BrainOutput[]) => out.flatMap(o => (o.type === "say_sentence" && o.text ? [o.text] : []));

describe("conversational turn: the reply does not wait on the router or the memory search", () => {
	it("a greeting runs no extraction and no search; the reply rests on recent memory", async () => {
		const { llm, log } = brainLlm();
		const h = harness(llm);
		try {
			const out = await turn(h.brain, "Привет, Вера! Как ты?");
			expect(log.filter(entry => entry.startsWith("complete:extract"))).toEqual([]);
			expect(h.queries).toEqual([]);
			expect(h.recents).toEqual(["vera"]);
			expect(h.systems[0]).toContain("Вчера разбирал гараж");
			expect(out.some(o => o.type === "verdict_chip")).toBe(false);
			expect(said(out)).toEqual(["Привет, Юра.", "Всё спокойно."]);
		} finally {
			h.dispose();
		}
	});

	it("a farewell in English takes the same path", async () => {
		const { llm, log } = brainLlm();
		const h = harness(llm);
		try {
			const out = await turn(h.brain, "Bye Vera, see you tomorrow!");
			expect(log.filter(entry => entry.startsWith("complete:extract"))).toEqual([]);
			expect(h.queries).toEqual([]);
			expect(said(out)).toEqual(["Привет, Юра.", "Всё спокойно."]);
		} finally {
			h.dispose();
		}
	});

	it("a greeting with a claim goes through extraction and V: the chip comes before any say (I5)", async () => {
		const { llm, log } = brainLlm();
		const h = harness(llm);
		try {
			const out = await turn(h.brain, "Привет, Вера! Rust безопаснее Go.");
			expect(log).toContain("complete:extract");
			expect(h.deliberations).toEqual(["Rust безопаснее Go для системного кода?"]);
			const chip = out.findIndex(o => o.type === "verdict_chip");
			const firstSay = out.findIndex(o => o.type === "say_sentence");
			expect(chip).toBeGreaterThanOrEqual(0);
			expect(firstSay).toBeGreaterThan(chip);
			// The speculative conversational reply never reaches Yuri on a verdict turn.
			expect(said(out).join(" ")).not.toContain("Привет, Юра.");
			expect(h.queries).toEqual(["Привет, Вера! Rust безопаснее Go."]);
		} finally {
			h.dispose();
		}
	});
});

describe("recent relationship memory", () => {
	it("returns the newest valid items of the partition, newest first, re-verified", async () => {
		const dir = TempDir.createSync("@council-recent-");
		try {
			const paths = resolveCouncilPaths({
				root: dir.join("council"),
				memoryRoot: dir.join("90 Council"),
				runtimeDir: dir.path(),
			});
			const keys = new CouncilKeyStore(paths, { getKek: async () => Buffer.alloc(32, 7) });
			const git = new MemoryGit(paths.memoryRoot);
			await git.ensureRepo();
			// One hour per clock read from 31.10 22:00 UTC: the items span two month folders.
			let tick = 0;
			const store = new CouncilMemoryStore({
				paths,
				bm: new DiskBm(paths.memoryRoot),
				git,
				crypto: keys,
				signingKey: await keys.signingKey(),
				now: () => new Date(Date.UTC(2026, 9, 31, 22) + tick++ * 3_600_000),
			});
			const write = (text: string, partition: MemoryItem["partition"] = "relationship") =>
				store.write({
					personaId: "vera",
					partition,
					text,
					source: "chat:c1",
					kind: "yuri_said",
					validFrom: "2026-10-01T00:00:00.000Z",
					legalBasis: "self",
					authoredBy: "yuri",
				});
			for (const text of ["первое", "второе", "третье"]) await write(text);
			await write("знание", "knowledge");
			const recent = await store.recent("vera", "relationship", 2);
			expect(recent.map(item => item.text)).toEqual(["третье", "второе"]);
			expect(recent.every(item => item.kind === "yuri_said" && store.verify(item))).toBe(true);
			expect(await store.recent("nobody", "relationship", 2)).toEqual([]);
		} finally {
			dir.removeSync();
		}
	});
});
