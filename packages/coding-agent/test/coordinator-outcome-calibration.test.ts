import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	computeCoordinatorCalibration,
	configureCoordinatorProfile,
	MIN_CALIBRATION_OUTCOMES,
	normalizeRecipientKey,
	resolveCoordinatorRelay,
	resolveCoordinatorStyleInput,
	resolveRecipientLengthCeiling,
	runCoordinatorSlashCommand,
	simulateReplyVariantsOutcomeForecast,
} from "../src/coordinator-mode";

let agentDir: string;
let stateDir: string;

async function writeDone(rows: Array<Record<string, unknown>>): Promise<void> {
	await fs.writeFile(path.join(stateDir, "done.jsonl"), `${rows.map(r => JSON.stringify(r)).join("\n")}\n`);
}

function score(itemId: string, text: string): { predictionId: number | null; pAccept: number } {
	const report = simulateReplyVariantsOutcomeForecast({ customText: text, itemId, agentDir });
	return { predictionId: report.predictionId, pAccept: report.variants[0]!.pAccept };
}

beforeEach(async () => {
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "coord-calib-"));
	stateDir = path.join(agentDir, "state", "dot-coordinator");
	await fs.mkdir(stateDir, { recursive: true });
	await fs.writeFile(path.join(stateDir, "state.json"), JSON.stringify({ open_items: [] }));
});

afterEach(async () => {
	configureCoordinatorProfile(undefined);
	await fs.rm(agentDir, { recursive: true, force: true });
});

describe("coordinator observed outcomes", () => {
	it("records the item's resolution as the outcome of the score made for it and computes Brier from it", async () => {
		const landed = score("item-sent", "Approved, deploying now.");
		const dropped = score("item-cancelled", "Approved, deploying now.");
		expect(landed.predictionId).not.toBeNull();
		// The items resolve after their scores were made, which is the real order of events.
		await writeDone([
			{
				item_id: "item-sent",
				status: "sent_verified",
				source: "https://chat.example/p1",
				closed_at: new Date().toISOString(),
			},
			{
				item_id: "item-cancelled",
				status: "cancelled",
				source: "https://chat.example/p2",
				closed_at: new Date().toISOString(),
			},
		]);

		const report = computeCoordinatorCalibration({ agentDir });
		expect(report.outcomes).toBe(2);
		expect(report.pending).toBe(0);
		const expected = ((landed.pAccept - 1) ** 2 + (dropped.pAccept - 0) ** 2) / 2;
		expect(report.brier).toBeCloseTo(expected, 4);
		expect(report.baseRate).toBe(0.5);
		expect(report.calibrated).toBe(false);
		expect(report.label).toContain(`2/${MIN_CALIBRATION_OUTCOMES}`);

		// Idempotent: a second pass does not double-count.
		expect(computeCoordinatorCalibration({ agentDir }).outcomes).toBe(2);
	});

	it("keeps unresolved items pending and ignores resolutions that predate the score", async () => {
		await writeDone([{ item_id: "closed-before", status: "done", source: "s", closed_at: "2026-01-01T00:00:00Z" }]);
		score("closed-before", "Done, rollout finished.");
		score("still-open", "Done, rollout finished.");
		const report = computeCoordinatorCalibration({ agentDir });
		expect(report.outcomes).toBe(0);
		expect(report.pending).toBe(1);
		expect(report.brier).toBeNull();
		expect(report.markdown).toContain("нет исходов");
	});

	it("labels the score calibrated only after enough outcomes, with reliability bins from real pairs", async () => {
		const rows: Array<Record<string, unknown>> = [];
		for (let i = 0; i < MIN_CALIBRATION_OUTCOMES; i++) {
			score(
				`it-${i}`,
				i % 2 === 0 ? "Approved, deploying now." : "Sorry for the delay, I ran out of ai subscriptions.",
			);
			rows.push({
				item_id: `it-${i}`,
				status: i % 3 === 0 ? "superseded" : "done",
				source: `s${i}`,
				closed_at: new Date().toISOString(),
			});
		}
		await writeDone(rows);
		const report = computeCoordinatorCalibration({ agentDir });
		expect(report.outcomes).toBe(MIN_CALIBRATION_OUTCOMES);
		expect(report.calibrated).toBe(true);
		expect(report.bins.reduce((n, b) => n + b.count, 0)).toBe(MIN_CALIBRATION_OUTCOMES);
		expect(report.bins.length).toBeGreaterThanOrEqual(2);
		const style = simulateReplyVariantsOutcomeForecast({ customText: "Ok.", agentDir });
		expect(style.calibration.calibrated).toBe(true);
		expect(style.markdownTable).toContain(`калибровка по ${MIN_CALIBRATION_OUTCOMES} исходам`);
		expect(runCoordinatorSlashCommand("calibration", agentDir)).toContain(
			`Наблюдённых исходов: ${MIN_CALIBRATION_OUTCOMES}`,
		);
	});

	it("links the top decision card's item id to the style input", async () => {
		await fs.writeFile(
			path.join(stateDir, "state.json"),
			JSON.stringify({
				open_items: [
					{
						id: "card-1",
						title: "Answer vendor",
						recipient: "general",
						channel: "slack",
						target: "test://t",
						status: "ready_for_user",
						ready_for_user: true,
						draft_text: "Yes, go ahead.",
					},
				],
			}),
		);
		const input = resolveCoordinatorStyleInput("", agentDir);
		if (input) expect(input.itemId).toBe("card-1");
		expect(resolveCoordinatorStyleInput("free text", agentDir)?.itemId).toBeUndefined();
	});
});

describe("coordinator profile", () => {
	it("has no people by default and takes recipients, ceilings and aliases from the user's profile", async () => {
		expect(normalizeRecipientKey("Matt Russell")).toBe("matt russell");
		expect(resolveRecipientLengthCeiling("someone")).toBe(240);
		expect(resolveRecipientLengthCeiling("ceo")).toBe(165);

		await fs.writeFile(
			path.join(agentDir, "coordinator-profile.json"),
			JSON.stringify({ recipients: [{ key: "alex-kim", aliases: ["alex"], maxChars: 120 }] }),
		);
		configureCoordinatorProfile(
			JSON.parse(await fs.readFile(path.join(agentDir, "coordinator-profile.json"), "utf8")),
		);
		expect(normalizeRecipientKey("Alex K.")).toBe("alex-kim");
		expect(resolveRecipientLengthCeiling("alex")).toBe(120);
		expect(resolveRecipientLengthCeiling("alex", true)).toBe(120);
	});
});

describe("coordinator relay routing", () => {
	it("routes each domain to the relay account the user mapped, with the port from profiles.tsv", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-relay-"));
		try {
			const dir = path.join(root, "agent");
			await fs.mkdir(path.join(root, "browser-relay"), { recursive: true });
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(
				path.join(root, "browser-relay", "profiles.tsv"),
				"# email\tchrome_profile_dir\trelay_port\nhome@example.com\tDefault\t10000\nbills@example.com\tProfile 8\t11000\nwork@example.org\tProfile 2\t20000\n",
			);
			// No mapping: the first relay profile, never an address baked into source.
			expect(resolveCoordinatorRelay("work", dir)).toEqual({ relayPort: 10000, relayEmail: "home@example.com" });
			await fs.writeFile(
				path.join(dir, "coordinator-profile.json"),
				JSON.stringify({
					relayByDomain: { work: "work@example.org", finance: "bills@example.com", default: "home@example.com" },
				}),
			);
			expect(resolveCoordinatorRelay("work", dir)).toEqual({ relayPort: 20000, relayEmail: "work@example.org" });
			expect(resolveCoordinatorRelay("finance", dir)).toEqual({ relayPort: 11000, relayEmail: "bills@example.com" });
			expect(resolveCoordinatorRelay("family", dir)).toEqual({ relayPort: 10000, relayEmail: "home@example.com" });
			// No relay profiles at all: no port rather than a guessed one.
			expect(resolveCoordinatorRelay("work", path.join(root, "nowhere", "agent")).relayPort).toBe(0);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
