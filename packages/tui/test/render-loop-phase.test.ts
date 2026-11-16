import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Component, TUI } from "@oh-my-pi/pi-tui";
import { currentLoopPhase, popLoopPhase, resetLoopPhaseWindow } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "./virtual-terminal";

// A slow frame must reach the loop watchdog as `ui.render`, not `unknown`: component render is synchronous
// and scales with the transcript, so it is one of the main event-loop blockers during streaming.

class PhaseProbe implements Component {
	readonly phases: Array<string | undefined> = [];

	invalidate(): void {}

	render(_width: number): readonly string[] {
		this.phases.push(currentLoopPhase());
		return ["probe"];
	}
}

function drain(): void {
	resetLoopPhaseWindow();
	while (currentLoopPhase() !== undefined) popLoopPhase();
}

describe("TUI render loop phase", () => {
	beforeEach(drain);
	afterEach(drain);

	it("renders components under the ui.render phase and pops it afterwards", () => {
		const probe = new PhaseProbe();
		const tui = new TUI(new VirtualTerminal(20, 4));
		tui.addChild(probe);
		try {
			tui.start();
			tui.renderNow();
			expect(probe.phases.length).toBeGreaterThan(0);
			expect(probe.phases.every(phase => phase === "ui.render")).toBe(true);
			expect(currentLoopPhase()).toBeUndefined();
		} finally {
			tui.stop();
		}
	});
});
