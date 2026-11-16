import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import {
	computeTwoStageFastAck,
	rankCoordinatorQueueGcMu,
	runCoordinatorSlashCommand,
	verifyOutwardText6Gate,
} from "../src/coordinator-mode/coordinator-engine";
import { isCoordinatorItemOwnedByYuri as isOwnedByUser } from "../src/coordinator-mode/card-store";
import { evaluateDraftConcernAllSides } from "../src/coordinator-mode/forecast";
import { buildCoordinatorExecutionPrompt } from "../src/coordinator-mode/pipeline";
import {
	type CoordinatorProfile,
	configureCoordinatorProfile,
	DEFAULT_COORDINATOR_PROFILE,
	loadCoordinatorProfile,
	routeBriefTitle,
} from "../src/coordinator-mode/profile";
import { evaluateProactiveSituationMethod } from "../src/coordinator-mode/scheduler";
import { BUILTIN_SLASH_COMMAND_DEFS } from "../src/slash-commands/builtin-registry";

// Names, companies and hosts that must never be compiled into the product defaults.
// Word boundaries keep "Rigor" / "format" from matching the first names.
const PERSONAL_RE =
	/trukhin|\bmatt\b|\bigor\b|seletskiy|russell|\bmisha\b|mikhail|pobirsky|cloudlinux|tuxcare|юр[аыеуо]|мэтт/i;

// A profile shaped like a real user's: people as recipients, leaders, brief routes, user name.
const PEOPLE_PROFILE: Partial<CoordinatorProfile> = {
	recipients: [
		{ key: "matt-russell", aliases: ["matt", "ceo"], maxChars: 165, tierWeight: 120 },
		{ key: "igor-seletskiy", aliases: ["igor"], maxChars: 150, tierWeight: 115 },
		{ key: "mikhail-pobirsky", aliases: ["mikhail", "misha"], maxChars: 180, tierWeight: 95 },
		{ key: "stepan-kulikov", aliases: ["stepan"], maxChars: 210 },
	],
	leadership: [
		{ key: "matt-russell", label: "Matt", role: "CEO", executive: true, command: "matt" },
		{ key: "igor-seletskiy", label: "Igor", role: "Founder", executive: true, command: "igor" },
		{ key: "mikhail-pobirsky", label: "Misha", role: "VP Eng", command: "mikhail" },
	],
	briefTitleRoutes: [
		{ recipient: "mikhail-pobirsky", patterns: ["михаил", "побирск", "mikhail"] },
		{ recipient: "matt-russell", patterns: ["мэтт", "matt"] },
		{ recipient: "oleg-voropaev", patterns: ["олег", "воропаев"] },
		{ recipient: "pavel-khabarov", patterns: ["павел", "хабаров"] },
	],
	hierarchyViolationPhrases: ["matt demanded", "matt is angry", "мэтт требует"],
	userName: { nominative: "Юра", genitive: "Юры", instrumental: "Юрой" },
	ownerAliases: ["yuri"],
	ownerSubstrings: ["юрий", "юра"],
};

const EXEC_INPUT = {
	itemId: "item-1",
	title: "Rollout status",
	choice: "A" as const,
	note: "short please",
	shownAtIso: "2026-11-15T10:00:00.000Z",
	answeredAtIso: "2026-11-15T10:00:05.000Z",
	decisionSeconds: 5,
	cardPath: "/tmp/card.md",
};

describe("coordinator profile: leadership, routes and user name", () => {
	let previousAgentDir: string;
	let emptyAgentDir: string;

	beforeEach(async () => {
		previousAgentDir = getAgentDir();
		emptyAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "coord-profile-empty-"));
		setAgentDir(emptyAgentDir);
		configureCoordinatorProfile(undefined);
	});

	afterEach(async () => {
		configureCoordinatorProfile(undefined);
		setAgentDir(previousAgentDir);
		await fs.rm(emptyAgentDir, { recursive: true, force: true });
	});

	it("without a profile uses generic role defaults and names no person or company", () => {
		expect(JSON.stringify(DEFAULT_COORDINATOR_PROFILE)).not.toMatch(PERSONAL_RE);
		expect(loadCoordinatorProfile()).toBe(DEFAULT_COORDINATOR_PROFILE);

		const rationale = evaluateProactiveSituationMethod("ceo_sla_urgent").rationale;
		expect(rationale).toBe(
			"CEO/Founder SLA (tau_sla <= 120m) triggers exponential hazard boost and enforces own-hand ceiling (ceo <= 165 chars, founder <= 150 chars).",
		);

		const concern = evaluateDraftConcernAllSides({
			text: "Rollout is done, 3 of 3 nodes.",
			userConcernNote: "too long?",
		});
		expect(concern.dimensions[0]!.dimension).toBe(
			"1. Stakeholder & CEO Psychology (CEO / Founder / VP Eng Reaction)",
		);
		expect(concern.markdownSummary).not.toMatch(PERSONAL_RE);

		expect(computeTwoStageFastAck({ id: "x", title: "Budget", recipient: "ceo" }).stage1AckText).toBe(
			"Acknowledging your question: Budget.",
		);
		expect(computeTwoStageFastAck({ id: "x", title: "Budget", recipient: "matt-russell" }).stage1AckText).toBe(
			"Вижу вопрос: Budget.",
		);

		const prompt = buildCoordinatorExecutionPrompt(EXEC_INPUT);
		expect(prompt).toContain("**Замечание пользователя**");
		expect(prompt).toContain("**Выбор пользователя**");
		expect(prompt).not.toMatch(PERSONAL_RE);

		expect(routeBriefTitle("Мэтт: Ceph status")).toBe("lead");
		expect(isOwnedByUser({})).toBe(true);
		expect(isOwnedByUser({ owner: "self" })).toBe(true);
		expect(isOwnedByUser({ owner: "yuri" })).toBe(false);
		expect(
			verifyOutwardText6Gate({ recipient: "ceo", text: "Matt demanded a rollback." }).gates
				.G6_LEAD_HIERARCHY_INVARIANT.passed,
		).toBe(true);
		expect(
			verifyOutwardText6Gate({ recipient: "ceo", text: "We closed it without a test." }).gates
				.G6_LEAD_HIERARCHY_INVARIANT.passed,
		).toBe(false);

		const concernCommand = BUILTIN_SLASH_COMMAND_DEFS.find(c => c.name === "concern");
		expect(concernCommand?.subcommands?.map(s => s.name)).toEqual(["ceo", "founder", "vp_eng"]);
		expect(JSON.stringify(concernCommand?.subcommands)).not.toMatch(PERSONAL_RE);
	});

	it("with a people profile reproduces the former hard-coded behaviour", () => {
		configureCoordinatorProfile(PEOPLE_PROFILE);

		expect(evaluateProactiveSituationMethod("ceo_sla_urgent").rationale).toBe(
			"CEO/Founder SLA (tau_sla <= 120m) triggers exponential hazard boost and enforces own-hand ceiling (matt-russell <= 165 chars, igor-seletskiy <= 150 chars).",
		);
		const concern = evaluateDraftConcernAllSides({ text: "Rollout is done, 3 of 3 nodes.", userConcernNote: "x" });
		expect(concern.dimensions[0]!.dimension).toBe("1. Stakeholder & CEO Psychology (Matt / Igor / Misha Reaction)");
		expect(concern.dimensions[0]!.critique).toContain("Учтено сомнение Юры");

		expect(computeTwoStageFastAck({ id: "a", title: "Ceph", recipient: "matt-russell" }).stage1AckText).toBe(
			"Acknowledging your question: Ceph.",
		);
		expect(computeTwoStageFastAck({ id: "b", title: "Ceph", recipient: "igor" }).stage1AckText).toBe(
			"Acknowledging your question: Ceph.",
		);
		expect(computeTwoStageFastAck({ id: "c", title: "Ceph", recipient: "mikhail-pobirsky" }).stage1AckText).toBe(
			"Вижу вопрос: Ceph.",
		);

		// Route order is the profile order: a title naming both goes to the first route, as before.
		expect(routeBriefTitle("Михаил и Мэтт: слот ARM")).toBe("mikhail-pobirsky");
		expect(routeBriefTitle("Мэтт: Ceph rebalance")).toBe("matt-russell");
		expect(routeBriefTitle("ХАБАРОВ: доступ")).toBe("pavel-khabarov");
		expect(routeBriefTitle("Nobody named")).toBe("lead");
		expect(isOwnedByUser({ decision_owner: "yuri-trukhin" })).toBe(true);
		expect(isOwnedByUser({ owner: "Юра" })).toBe(true);
		expect(isOwnedByUser({ owner: "stepan" })).toBe(false);

		expect(
			verifyOutwardText6Gate({ recipient: "stepan", text: "Matt demanded a rollback." }).gates
				.G6_LEAD_HIERARCHY_INVARIANT.passed,
		).toBe(false);

		const prompt = buildCoordinatorExecutionPrompt(EXEC_INPUT);
		expect(prompt).toContain("**Замечание Юры**");
		expect(prompt).toContain("в Chrome Юры");
		expect(prompt).toContain("если Юра поправил черновик");

		const concernCommand = BUILTIN_SLASH_COMMAND_DEFS.find(c => c.name === "concern");
		expect(concernCommand?.subcommands?.map(s => s.name)).toEqual(["matt", "igor", "mikhail"]);
		expect(concernCommand?.subcommands?.[0]?.description).toBe("Evaluate draft against CEO Matt's 165-char profile");

		// `/concern <leader> text` evaluates against that leader (the former subcommands were decorative).
		const report = runCoordinatorSlashCommand("concern mikhail Rollout is done, 3 of 3 nodes.", emptyAgentDir);
		expect(report).toContain("`mikhail-pobirsky`");
	});

	it("leadership keys do not change queue ranking", () => {
		const nowMs = 1_000_000;
		const items = [
			{ id: "team", title: "Team ask", recipient: "stepan-kulikov", t_arr: 0, tau_sla: 240, ev_goal: 5, d50: 10 },
			{ id: "vp", title: "VP ask", recipient: "mikhail-pobirsky", t_arr: 0, tau_sla: 240, ev_goal: 5, d50: 10 },
			{ id: "ceo", title: "CEO ask", recipient: "matt-russell", t_arr: 0, tau_sla: 240, ev_goal: 5, d50: 10 },
		];
		const {
			leadership: _l,
			briefTitleRoutes: _r,
			hierarchyViolationPhrases: _h,
			userName: _u,
			...withoutLeaders
		} = PEOPLE_PROFILE;
		configureCoordinatorProfile(withoutLeaders);
		const before = rankCoordinatorQueueGcMu(items, nowMs).map(r => r.id);
		configureCoordinatorProfile(PEOPLE_PROFILE);
		const after = rankCoordinatorQueueGcMu(items, nowMs).map(r => r.id);
		expect(after).toEqual(before);
		expect(after).toEqual(["ceo", "vp", "team"]);
	});
});
