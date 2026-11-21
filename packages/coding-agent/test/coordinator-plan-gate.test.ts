import { describe, expect, it } from "bun:test";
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
	it("is answered by the command instead of being sent to the model", async () => {
		const statuses: string[] = [];
		const ctx = {
			setModeOverlay: async () => {},
			statusLine: { invalidate: () => {} },
			ui: { requestRender: () => {} },
			editor: { setText: () => {} },
			showStatus: (message: string) => {
				statuses.push(message);
			},
		} as unknown as InteractiveModeContext;

		// `false` means "not a builtin": the input controller then prompts the model with the text.
		const handled = await executeBuiltinSlashCommand("/coordinator forecast", { ctx });

		expect(handled).toBe(true);
		expect(statuses).toEqual([
			"/forecast is now the decision forecast (skill://forecast); the draft style score is /coord style.",
		]);
	});
});
