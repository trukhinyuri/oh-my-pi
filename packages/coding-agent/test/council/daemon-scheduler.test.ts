import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ControlsStore } from "@oh-my-pi/pi-coding-agent/council/daemon/controls";
import { nextCronTime, parseCron } from "@oh-my-pi/pi-coding-agent/council/scheduler/cron";
import type { CheckinDecision } from "@oh-my-pi/pi-coding-agent/council/scheduler/checkin";
import { decideCheckin } from "@oh-my-pi/pi-coding-agent/council/scheduler/checkin";
import type { Notification, Notifier } from "@oh-my-pi/pi-coding-agent/council/scheduler/notify";
import type { RunBackend, RunRequest, RunResult } from "@oh-my-pi/pi-coding-agent/council/scheduler/runner";
import { runToolArgs, scopeCommand } from "@oh-my-pi/pi-coding-agent/council/scheduler/runner";
import { CouncilScheduler, parseCheckin } from "@oh-my-pi/pi-coding-agent/council/scheduler/scheduler";
import {
	InboxStore,
	MissionStore,
	RoutineStore,
	UsageLedger,
} from "@oh-my-pi/pi-coding-agent/council/scheduler/stores";
import { validateToolNames } from "@oh-my-pi/pi-coding-agent/cli/args";
import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import type { ChatMessage, Persona } from "@oh-my-pi/pi-coding-agent/council/types";
import type { CouncilLlm, StageRequest } from "@oh-my-pi/pi-coding-agent/council/models";

function persona(id: string, extra: Partial<Persona> = {}): Persona {
	return {
		id,
		name: id,
		kind: "colleague",
		title: "t",
		primary: false,
		avatar: { type: "shape", shape: "circle", color: "#888" },
		voice: { engine: "kokoro", voiceId: "af_heart", speed: 1, language: "auto" },
		soul: "s",
		temperament: { openness: 0.5, conscientiousness: 0.5, extraversion: 0.5, agreeableness: 0.5, neuroticism: 0.5 },
		lens: { domains: [], checklist: [] },
		subject: { class: "fictional", context: "private" },
		proactivity: { level: "silent", maxUnsolicitedPerHour: 2 },
		models: {},
		toolCaps: [],
		budgets: { maxRunsPerDay: 100, maxTokensPerDay: 1_000_000 },
		version: 1,
		createdAt: "2026-10-31T00:00:00.000Z",
		updatedAt: "2026-10-31T00:00:00.000Z",
		...extra,
	};
}

class FakeBackend implements RunBackend {
	runs: RunRequest[] = [];
	result: (req: RunRequest) => RunResult = () => ({ ok: true, text: "done", tokens: 10, costUsd: 0.01, toolCalls: 1 });
	gate: Promise<void> = Promise.resolve();
	async run(req: RunRequest): Promise<RunResult> {
		this.runs.push(req);
		await this.gate;
		return this.result(req);
	}
}

class FakeNotifier implements Notifier {
	sent: Notification[] = [];
	async notify(n: Notification): Promise<void> {
		this.sent.push(n);
	}
}

describe("council scheduler (spec §6, A5)", () => {
	let dir: string;
	let now: Date;
	let live: boolean;
	let backend: FakeBackend;
	let notifier: FakeNotifier;
	let posted: Array<{ personaId: string; text: string }>;
	let personas: Persona[];
	let reported: string[];
	let chat: ChatMessage[];
	let decisions: Array<{ personaId: string; changes: readonly string[] }>;

	/** A message in a persona's direct chat one minute before `now` (Yuri's unless an author is given). */
	const say = (personaId: string, text: string, author: ChatMessage["author"] = { type: "yuri" }) => {
		chat.push({
			id: `msg${chat.length}`,
			chatId: personaId,
			author,
			at: new Date(now.getTime() - 60_000).toISOString(),
			text,
			status: "sent",
			reactions: {},
			aiGenerated: author.type === "persona",
		});
	};

	const make = (
		overrides: {
			install?: "main" | "local";
			live?: () => boolean;
			inbox?: InboxStore;
			dreamAt?: string;
			decide?: (persona: Persona, changes: readonly string[]) => Promise<CheckinDecision>;
		} = {},
	) =>
		new CouncilScheduler({
			install: overrides.install ?? "main",
			claimsDir: path.join(dir, "claims"),
			locksDir: path.join(dir, "locks"),
			stateFile: path.join(dir, `scheduler-${overrides.install ?? "main"}.json`),
			sessionsDir: path.join(dir, "sessions"),
			personas: async () => personas,
			controls: new ControlsStore(path.join(dir, "controls.json")),
			backend,
			notifier,
			routines: new RoutineStore(path.join(dir, "routines")),
			missions: new MissionStore(path.join(dir, "missions")),
			inbox:
				overrides.inbox ?? new InboxStore(path.join(dir, "inbox"), path.join(dir, "dead"), 5, () => now.getTime()),
			dreamAt: overrides.dreamAt ?? "23:59",
			usage: new UsageLedger(path.join(dir, "usage.jsonl")),
			isLive: overrides.live ?? (() => live),
			postToChat: async (personaId, text) => {
				posted.push({ personaId, text });
			},
			publish: () => {},
			verify: async command => ({ ok: command === "true", output: `exit ${command === "true" ? 0 : 1}` }),
			now: () => now,
			reportError: line => {
				reported.push(line);
			},
			chatSince: (personaId, sinceIso) => chat.filter(m => m.chatId === personaId && m.at > sinceIso),
			...(overrides.decide
				? {
						decideCheckin: async (persona: Persona, changes: readonly string[]) => {
							decisions.push({ personaId: persona.id, changes });
							return overrides.decide!(persona, changes);
						},
					}
				: {}),
		});

	const settle = (s: CouncilScheduler) => s.idle();

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-sched-"));
		for (const d of ["routines", "missions", "inbox", "dead", "claims", "locks"])
			fs.mkdirSync(path.join(dir, d), { recursive: true });
		now = new Date("2026-10-31T10:00:00");
		live = true;
		backend = new FakeBackend();
		notifier = new FakeNotifier();
		posted = [];
		personas = [persona("ada")];
		reported = [];
		chat = [];
		decisions = [];
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("does nothing unless this daemon holds live.lock", async () => {
		live = false;
		const s = make();
		new RoutineStore(path.join(dir, "routines")).upsert({
			id: "r1",
			personaId: "ada",
			title: "t",
			prompt: "p",
			trigger: { type: "interval", minutes: 1 },
			enabled: true,
			lastRuns: [],
		});
		expect(await s.tick()).toEqual([]);
		now = new Date(now.getTime() + 5 * 60_000);
		expect(await s.tick()).toEqual([]);
		expect(backend.runs).toHaveLength(0);
	});

	it("an interval routine runs once per slot even with two daemons ticking (no double run)", async () => {
		const routines = new RoutineStore(path.join(dir, "routines"));
		routines.upsert({
			id: "r1",
			personaId: "ada",
			title: "t",
			prompt: "p",
			trigger: { type: "interval", minutes: 10 },
			enabled: true,
			lastRuns: [],
		});
		const main = make({ install: "main" });
		// The second daemon would never schedule (not live), but even a mis-configured one sharing state cannot double-run a slot.
		const local = make({ install: "local", live: () => true });
		expect(await main.tick()).toEqual([]); // first sight: schedule the next slot
		now = new Date(now.getTime() + 11 * 60_000);
		fs.copyFileSync(path.join(dir, "scheduler-main.json"), path.join(dir, "scheduler-local.json"));
		const [a, b] = await Promise.all([main.tick(), local.tick()]);
		await settle(main);
		await settle(local);
		expect(a.length + b.length).toBe(1);
		expect(backend.runs).toHaveLength(1);
		expect(routines.get("r1").lastRuns).toHaveLength(1);
		expect(posted).toEqual([{ personaId: "ada", text: "done" }]);
	});

	it("respects paused controls and per-persona daily budgets", async () => {
		const s = make();
		const controls = new ControlsStore(path.join(dir, "controls.json"));
		controls.set("ada", { paused: true });
		const inbox = new InboxStore(path.join(dir, "inbox"), path.join(dir, "dead"), 5, () => now.getTime());
		inbox.enqueue({ to: "ada", from: { kind: "yuri", id: "gui" }, text: "hi" });
		const paused = make();
		expect(await paused.tick()).toEqual([]);
		controls.set("ada", { paused: false });
		personas = [persona("ada", { budgets: { maxRunsPerDay: 1, maxTokensPerDay: 1_000 } })];
		const fresh = make();
		expect(await fresh.tick()).toHaveLength(1);
		await settle(fresh);
		inbox.enqueue({ to: "ada", from: { kind: "yuri", id: "gui" }, text: "again" });
		expect(await fresh.tick()).toEqual([]); // 1 run/day budget used
		void s;
	});

	it("inbox: authenticated sender, retry with backoff, then dead-letter", async () => {
		const inbox = new InboxStore(path.join(dir, "inbox"), path.join(dir, "dead"), 3, () => now.getTime());
		inbox.enqueue({ to: "ada", from: { kind: "persona", id: "bob" }, text: "ping" });
		backend.result = () => ({ ok: false, text: "", tokens: 0, costUsd: 0, error: "boom", toolCalls: 0 });
		const s = make({ inbox });
		for (let attempt = 0; attempt < 3; attempt++) {
			await s.tick();
			await settle(s);
			now = new Date(now.getTime() + 60 * 60_000);
		}
		expect(backend.runs.map(r => r.kind)).toEqual(["inbox", "inbox", "inbox"]);
		expect(backend.runs[0].prompt).toContain("persona bob");
		expect(fs.readdirSync(path.join(dir, "inbox")).filter(f => f.endsWith(".json"))).toHaveLength(0);
		expect(fs.readdirSync(path.join(dir, "dead"))).toHaveLength(1);
		expect(notifier.sent.map(n => n.kind)).toEqual(["dead_letter"]);
	});

	it("persona→persona handoff moves the mission and the reply goes back to the sender's inbox", async () => {
		personas = [persona("ada"), persona("bob")];
		const missions = new MissionStore(path.join(dir, "missions"));
		missions.save({
			id: "m1",
			personaId: "ada",
			goal: "g",
			verify: "true",
			tokenBudget: 1000,
			tokensUsed: 0,
			runs: 0,
			state: "stopped",
			install: "main",
			createdAt: now.toISOString(),
			stalls: 0,
			maxRuns: 5,
		});
		const inbox = new InboxStore(path.join(dir, "inbox"), path.join(dir, "dead"), 5, () => now.getTime());
		inbox.enqueue({ to: "bob", from: { kind: "persona", id: "ada" }, text: "take this", missionId: "m1" });
		const s = make();
		await s.tick();
		await settle(s);
		expect(backend.runs[0]).toMatchObject({ kind: "handoff" });
		expect(missions.get("m1")).toMatchObject({ personaId: "bob", handedOffFrom: "ada" });
		const reply = inbox.due(now.getTime() + 1);
		expect(reply).toHaveLength(1);
		expect(reply[0]).toMatchObject({ to: "ada", from: { kind: "persona", id: "bob" } });
	});

	it("mission: goal complete + verify passes ⇒ succeeded; failing verify loops with feedback until maxRuns", async () => {
		const missions = new MissionStore(path.join(dir, "missions"));
		missions.save({
			id: "ok",
			personaId: "ada",
			goal: "g",
			verify: "true",
			tokenBudget: 1000,
			tokensUsed: 0,
			runs: 0,
			state: "running",
			install: "main",
			createdAt: now.toISOString(),
			stalls: 0,
			maxRuns: 5,
		});
		backend.result = () => ({
			ok: true,
			text: "done",
			tokens: 5,
			costUsd: 0,
			goal: { status: "complete", tokensUsed: 40 },
			toolCalls: 2,
		});
		const s = make();
		await s.tick();
		await settle(s);
		expect(missions.get("ok")).toMatchObject({ state: "succeeded", tokensUsed: 40, runs: 1 });
		expect(backend.runs[0].goal).toMatchObject({ fresh: true, tokenBudget: 1000 });

		missions.save({
			id: "bad",
			personaId: "ada",
			goal: "g",
			verify: "false",
			tokenBudget: 100_000,
			tokensUsed: 0,
			runs: 0,
			state: "running",
			install: "main",
			createdAt: now.toISOString(),
			stalls: 0,
			maxRuns: 2,
		});
		for (let i = 0; i < 3; i++) {
			await s.tick();
			await settle(s);
			now = new Date(now.getTime() + 30 * 60_000);
		}
		const bad = missions.get("bad");
		expect(bad.state).toBe("stalled");
		expect(bad.runs).toBe(2);
		expect(bad.feedback).toContain("exit 1");
	});

	it("check-in quiet contract: DONT_NOTIFY stays silent, NOTIFY notifies; snooze suppresses", async () => {
		personas = [persona("ada", { proactivity: { level: "normal", maxUnsolicitedPerHour: 2, activeHours: "08-22" } })];
		backend.result = () => ({
			ok: true,
			text: "<checkin><decision>DONT_NOTIFY</decision><urgency>low</urgency><message></message></checkin>",
			tokens: 1,
			costUsd: 0,
			toolCalls: 0,
		});
		const s = make();
		say("ada", "как там сборка?");
		await s.tick();
		await settle(s);
		expect(backend.runs.map(r => r.kind)).toEqual(["checkin"]);
		expect(notifier.sent).toHaveLength(0);
		backend.result = () => ({
			ok: true,
			text: "<checkin><decision>NOTIFY</decision><urgency>normal</urgency><message>build is red since 09:40</message></checkin>",
			tokens: 1,
			costUsd: 0,
			toolCalls: 0,
		});
		now = new Date(now.getTime() + 61 * 60_000);
		say("ada", "сборка красная?");
		await s.tick();
		await settle(s);
		expect(notifier.sent.map(n => n.body)).toEqual(["build is red since 09:40"]);
		s.snooze("ada", new Date(now.getTime() + 5 * 3_600_000).toISOString());
		now = new Date(now.getTime() + 61 * 60_000);
		await s.tick();
		expect(backend.runs.filter(r => r.kind === "checkin")).toHaveLength(2);
	});

	it("nightly dream runs once per day after its time", async () => {
		const s = make({ dreamAt: "03:17" });
		now = new Date("2026-10-31T03:00:00");
		await s.tick();
		expect(backend.runs.filter(r => r.kind === "dream")).toHaveLength(0);
		now = new Date("2026-10-31T03:20:00");
		await s.tick();
		await settle(s);
		now = new Date("2026-10-31T04:20:00");
		await s.tick();
		expect(backend.runs.filter(r => r.kind === "dream")).toHaveLength(1);
	});

	it("parses the check-in contract defensively", () => {
		expect(parseCheckin("garbage")).toEqual({ notify: false, urgency: "low", message: "" });
		expect(
			parseCheckin(
				"<checkin><decision>NOTIFY</decision><urgency>critical</urgency><message> x </message></checkin>",
			),
		).toEqual({ notify: true, urgency: "critical", message: "x" });
		expect(
			parseCheckin("<checkin><decision>NOTIFY</decision><urgency>low</urgency><message></message></checkin>").notify,
		).toBe(false);
	});

	it("each run is wrapped in a systemd scope with a hard deadline", () => {
		const argv = scopeCommand(
			{ runId: "0f1e2d3c-aaaa-bbbb-cccc-1234567890ab", kind: "routine", deadlineMs: 15 * 60_000 },
			["/bin/omp", "--mode", "rpc"],
		);
		expect(argv.slice(0, 5)).toEqual(["systemd-run", "--user", "--scope", "--quiet", "--collect"]);
		expect(argv).toContain("RuntimeMaxSec=900");
		expect(argv.slice(-3)).toEqual(["/bin/omp", "--mode", "rpc"]);
	});

	it("hidden personas run no check-ins, routines or dreams and are not listed to the coordinator", async () => {
		const active = { level: "normal", maxUnsolicitedPerHour: 2, activeHours: "08-22" } as const;
		personas = [
			persona("lead", { primary: true, proactivity: active }),
			persona("vera", { proactivity: active }),
			persona("smoke", { hidden: true, proactivity: active }),
		];
		new RoutineStore(path.join(dir, "routines")).upsert({
			id: "r-smoke",
			personaId: "smoke",
			title: "t",
			prompt: "p",
			trigger: { type: "interval", minutes: 1 },
			enabled: true,
			lastRuns: [],
		});
		const s = make({ dreamAt: "03:17" });
		for (const id of ["lead", "vera", "smoke"]) say(id, `ping ${id}`);
		say("vera", "vera's note for the coordinator", { type: "persona", personaId: "vera" });
		await s.tick();
		await settle(s);
		now = new Date(now.getTime() + 61 * 60_000);
		for (const id of ["lead", "vera", "smoke"]) say(id, `ping ${id} again`);
		await s.tick();
		await settle(s);
		expect(backend.runs.filter(r => r.persona.id === "smoke")).toEqual([]);
		const coordinator = backend.runs.find(r => r.persona.id === "lead" && r.kind === "checkin");
		expect(coordinator?.prompt).toContain("- vera (t)");
		expect(coordinator?.prompt).not.toContain("smoke");
	});

	it("a failed run is reported (stderr → journal) and its usage record carries the error", async () => {
		personas = [
			persona("vera", { proactivity: { level: "normal", maxUnsolicitedPerHour: 2, activeHours: "08-22" } }),
		];
		backend.result = () => ({
			ok: false,
			text: "",
			tokens: 0,
			costUsd: 0,
			toolCalls: 0,
			error: "Error: Agent process exited with code 2. Stderr: Error: Unknown tools in --tools: compute, kb, memory.",
		});
		const s = make();
		say("vera", "посмотри задачу");
		await s.tick();
		await settle(s);
		const [record] = new UsageLedger(path.join(dir, "usage.jsonl")).since();
		expect(record).toMatchObject({ personaId: "vera", kind: "checkin", ok: false });
		expect(record.error).toContain("Unknown tools in --tools: compute, kb, memory.");
		expect(reported).toHaveLength(1);
		expect(reported[0]).toContain("checkin run");
		expect(reported[0]).toContain("vera");
		expect(reported[0]).toContain("Unknown tools in --tools");
	});

	const awake = { level: "normal", maxUnsolicitedPerHour: 2, activeHours: "08-22" } as const;
	const quiet = { notify: false, reason: "", tokens: 900, costUsd: 0.001 };

	it("nothing changed since the last check-in: no decision, no run, no usage", async () => {
		personas = [persona("vera", { proactivity: awake })];
		const s = make({ decide: async () => ({ ...quiet, notify: true }) });
		await s.tick();
		await settle(s);
		// Its own previous note is not a change either.
		say("vera", "моя прошлая заметка", { type: "persona", personaId: "vera" });
		now = new Date(now.getTime() + 61 * 60_000);
		await s.tick();
		await settle(s);
		expect(decisions).toEqual([]);
		expect(backend.runs).toEqual([]);
		expect(new UsageLedger(path.join(dir, "usage.jsonl")).since()).toEqual([]);
	});

	it("two stages: a quiet decision stops before the full run; notify starts it with the changes and reason", async () => {
		personas = [persona("vera", { proactivity: awake })];
		let verdict: CheckinDecision = quiet;
		const s = make({ decide: async () => verdict });
		say("vera", "спасибо, понял");
		await s.tick();
		await settle(s);
		expect(decisions.map(d => d.changes)).toEqual([["Yuri wrote: спасибо, понял"]]);
		expect(backend.runs).toEqual([]);
		verdict = { notify: true, reason: "Yuri asked about the release date", tokens: 1100, costUsd: 0.002 };
		now = new Date(now.getTime() + 61 * 60_000);
		say("vera", "когда релиз?");
		await s.tick();
		await settle(s);
		// The second window starts at the first check-in: the old message is not reviewed again.
		expect(decisions[1].changes).toEqual(["Yuri wrote: когда релиз?"]);
		expect(backend.runs.map(r => r.kind)).toEqual(["checkin"]);
		expect(backend.runs[0].prompt).toContain("- Yuri wrote: когда релиз?");
		expect(backend.runs[0].prompt).toContain("A first look flagged: Yuri asked about the release date");
		const usage = new UsageLedger(path.join(dir, "usage.jsonl")).since();
		expect(usage.map(r => [r.kind, r.tokens, r.ok])).toEqual([
			["checkin-decision", 900, true],
			["checkin-decision", 1100, true],
			["checkin", 10, true],
		]);
	});

	it("DND and hours outside activeHours skip the check-in before any decision", async () => {
		personas = [persona("vera", { proactivity: awake })];
		const decide = async () => ({ ...quiet, notify: true });
		const controls = new ControlsStore(path.join(dir, "controls.json"));
		controls.set("vera", { dnd: true });
		const dnd = make({ decide });
		say("vera", "ты тут?");
		await dnd.tick();
		await settle(dnd);
		controls.set("vera", { dnd: false });
		const s = make({ decide });
		now = new Date("2026-10-31T23:30:00");
		say("vera", "ночью");
		await s.tick();
		await settle(s);
		expect(decisions).toEqual([]);
		expect(backend.runs).toEqual([]);
		// Back in hours with no check-in yet: the window is one interval back.
		now = new Date("2026-11-01T09:00:00");
		say("vera", "утро");
		await s.tick();
		await settle(s);
		expect(decisions.map(d => d.changes)).toEqual([["Yuri wrote: утро"]]);
	});

	it("mission and routine results of the persona are changes; a failed decision is reported and starts nothing", async () => {
		personas = [persona("vera", { proactivity: awake })];
		new RoutineStore(path.join(dir, "routines")).upsert({
			id: "r1",
			personaId: "vera",
			title: "nightly backup check",
			prompt: "p",
			trigger: { type: "cron", expr: "0 3 * * *" },
			enabled: true,
			lastRuns: [
				{ runId: "x", at: new Date(now.getTime() - 60_000).toISOString(), ok: false, summary: "restic exit 3" },
			],
		});
		const s = make({
			decide: async () => {
				throw new Error('council: no model resolves for stage "salience"');
			},
		});
		await s.tick();
		await settle(s);
		expect(decisions[0].changes).toEqual(["routine «nightly backup check» failed: restic exit 3"]);
		expect(backend.runs).toEqual([]);
		expect(reported[0]).toContain("checkin-decision");
		const [record] = new UsageLedger(path.join(dir, "usage.jsonl")).since();
		expect(record).toMatchObject({ kind: "checkin-decision", ok: false, tokens: 0 });
		expect(record.error).toContain("no model resolves");
	});
});

describe("check-in decision (stage 1)", () => {
	const VERA = {
		name: "Вера",
		title: "Архитектор",
		soul: `${"Говорит спокойно. ".repeat(100)}СЕКРЕТНЫЙ_ХВОСТ`,
		lens: { domains: ["reliability"], checklist: ["c"] },
	};
	const llm = (text: string, seen: Array<{ stage: string; request: StageRequest }>): CouncilLlm => ({
		complete: async (stage, request) => {
			seen.push({ stage, request });
			return { text, modelId: "fake/extract", usage: { tokens: 812, costUsd: 0.0004 } };
		},
		modelId: () => "fake/extract",
	});

	it("one fast small-model call with the role, a soul excerpt, the lens and the changes only", async () => {
		const seen: Array<{ stage: string; request: StageRequest }> = [];
		const decision = await decideCheckin(
			llm('{"notify": true, "reason": "unanswered question"}', seen),
			VERA,
			["Yuri wrote: когда релиз?"],
			new AbortController().signal,
		);
		expect(decision).toEqual({ notify: true, reason: "unanswered question", tokens: 812, costUsd: 0.0004 });
		expect(seen).toHaveLength(1);
		expect(seen[0].stage).toBe("extract");
		expect(seen[0].request.fast).toBe(true);
		expect(seen[0].request.maxTokens).toBe(200);
		expect(seen[0].request.user).toContain("- Yuri wrote: когда релиз?");
		expect(seen[0].request.user).toContain("Lens: reliability");
		expect(seen[0].request.user).not.toContain("СЕКРЕТНЫЙ_ХВОСТ");
		expect(seen[0].request.user.length).toBeLessThan(1200);
	});

	it("an unparsable answer is no", async () => {
		const decision = await decideCheckin(llm("Sure, notify him!", []), VERA, ["x"], new AbortController().signal);
		expect(decision.notify).toBe(false);
	});
});

describe("run tool caps", () => {
	const parse = (args: string[]) => (args[0] === "--tools" ? args[1].split(",") : []);

	it("council caps become tools the omp CLI accepts", () => {
		const args = runToolArgs(["compute", "kb", "memory", "web_search"]);
		expect(args[0]).toBe("--tools");
		const tools = parse(args);
		expect(tools).toEqual(["eval", "read", "grep", "glob", "web_search"]);
		// The same check `omp --mode rpc --tools …` runs at startup (it rejected the raw caps with exit 2).
		expect(() => validateToolNames(tools, BUILTIN_TOOL_NAMES)).not.toThrow();
		expect(() => validateToolNames(["compute", "kb", "memory", "web_search"], BUILTIN_TOOL_NAMES)).toThrow(
			/Unknown tools in --tools: compute, kb, memory/,
		);
	});

	it("built-in tool names pass through, unknown caps grant nothing, no caps keep the default", () => {
		expect(parse(runToolArgs(["web_search", "bash", "telepathy"]))).toEqual(["web_search", "bash"]);
		expect(runToolArgs(["telepathy"])).toEqual(["--no-tools"]);
		expect(runToolArgs([])).toEqual([]);
	});
});

describe("cron", () => {
	it("computes next matches including ranges, steps, names and dom/dow OR", () => {
		const s = parseCron("*/15 9-17 * * mon-fri");
		expect(nextCronTime(s, new Date("2026-10-31T10:00:00"))?.toString()).toBe(
			new Date("2026-11-02T09:00:00").toString(),
		); // Sat → Mon
		expect(nextCronTime(s, new Date("2026-11-02T09:07:00"))?.toString()).toBe(
			new Date("2026-11-02T09:15:00").toString(),
		);
		const or = parseCron("0 8 1 * sun");
		expect(nextCronTime(or, new Date("2026-10-31T09:00:00"))?.toString()).toBe(
			new Date("2026-11-01T08:00:00").toString(),
		);
		expect(() => parseCron("61 * * * *")).toThrow();
		expect(() => parseCron("* * *")).toThrow();
	});
});
