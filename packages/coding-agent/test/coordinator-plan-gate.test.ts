import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isCoordinatorDomainArgument } from "../src/coordinator-mode";
import type { InteractiveModeContext } from "../src/modes/types";
import { pausePlanModeForCoordinator } from "../src/slash-commands/builtin-modes";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";

const PAUSED_STATUS = "Режим плана приостановлен на время работы координатора.";
const REFUSED_STATUS =
	"Координатор не запущен: режим плана остался включён, а в нём подготовка карточек и исполнение решений заблокированы.";

type GateCtx = Pick<InteractiveModeContext, "planModeEnabled" | "handlePlanModeCommand" | "showStatus">;

function makeCtx(initialPlanMode: boolean, pauseTurnsPlanOff: boolean) {
	const statuses: string[] = [];
	let pauseCalls = 0;
	const ctx: GateCtx = {
		planModeEnabled: initialPlanMode,
		handlePlanModeCommand: async () => {
			pauseCalls += 1;
			if (pauseTurnsPlanOff) ctx.planModeEnabled = false;
			return false;
		},
		showStatus: (message: string) => {
			statuses.push(message);
		},
	};
	return { ctx, statuses, pauseCalls: () => pauseCalls };
}

describe("pausePlanModeForCoordinator", () => {
	it("pauses plan mode and lets the coordinator start", async () => {
		const gate = makeCtx(true, true);

		const mayStart = await pausePlanModeForCoordinator(gate.ctx);

		expect(mayStart).toBe(true);
		expect(gate.pauseCalls()).toBe(1);
		expect(gate.statuses).toEqual([PAUSED_STATUS]);
	});

	it("refuses the start when plan mode survives the pause attempt", async () => {
		const gate = makeCtx(true, false);

		const mayStart = await pausePlanModeForCoordinator(gate.ctx);

		expect(mayStart).toBe(false);
		expect(gate.pauseCalls()).toBe(1);
		expect(gate.statuses).toEqual([REFUSED_STATUS]);
	});

	it("does nothing when plan mode is already off", async () => {
		const gate = makeCtx(false, false);

		const mayStart = await pausePlanModeForCoordinator(gate.ctx);

		expect(mayStart).toBe(true);
		expect(gate.pauseCalls()).toBe(0);
		expect(gate.statuses).toEqual([]);
	});
});

describe("/coordinator with an argument", () => {
	function makeCtx(statuses: string[]): InteractiveModeContext {
		return {
			setModeOverlay: async () => {},
			statusLine: { invalidate: () => {} },
			ui: { requestRender: () => {} },
			editor: { setText: () => {} },
			showStatus: (message: string) => {
				statuses.push(message);
			},
		} as unknown as InteractiveModeContext;
	}

	it("is answered by the command instead of being sent to the model", async () => {
		const statuses: string[] = [];

		// `false` means "not a builtin": the input controller then prompts the model with the text.
		const handled = await executeBuiltinSlashCommand("/coordinator forecast", { ctx: makeCtx(statuses) });

		expect(handled).toBe(true);
		expect(statuses).toEqual([
			"/forecast is now the decision forecast (skill://forecast); the draft style score is /coord style.",
		]);
	});

	it("answers a HUD subcommand outside the decision pipeline", async () => {
		const statuses: string[] = [];

		// `park` exists only in the engine: the pipeline would pause plan mode and prepare the queue.
		const handled = await executeBuiltinSlashCommand("/coordinator park", { ctx: makeCtx(statuses) });

		expect(handled).toBe(true);
		expect(statuses).toEqual(["Specify the current item id: /coord park <itemId> (or switch)."]);
	});

	it("answers an unknown word with the HUD instead of opening the queue", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "coordinator-unknown-arg-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const statuses: string[] = [];
			const handled = await executeBuiltinSlashCommand("/coordinator wrabbit", { ctx: makeCtx(statuses) });
			expect(handled).toBe(true);
			expect(statuses.join("\n")).toContain("Coordinator");
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("opens the pipeline only for a domain filter or no argument", () => {
		for (const raw of [
			"",
			"  ",
			"all",
			"все",
			"work",
			"работа",
			"career",
			"карьера",
			"finance",
			"personal",
			"family",
		])
			expect({ raw, domain: isCoordinatorDomainArgument(raw) }).toEqual({ raw, domain: true });
		for (const raw of ["park", "park abc", "switch", "calibration", "status", "wrabbit", "что по Матту"])
			expect({ raw, domain: isCoordinatorDomainArgument(raw) }).toEqual({ raw, domain: false });
	});
});
