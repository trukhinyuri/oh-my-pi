import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { BackgroundRequestView } from "@oh-my-pi/pi-tui/chat/background-request";
import { StatusLineComponent } from "@oh-my-pi/pi-tui/status-line";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { StatusLineTestComponents } from "./helpers/status-line";

let settingsState: SettingsTestState | undefined;
const statusLines = new StatusLineTestComponents();

beforeEach(async () => {
	settingsState = beginSettingsTest();
	await Settings.init({ inMemory: true });
	await initTheme();
});

afterEach(() => {
	statusLines.dispose();
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

function makeComponent(options: { prewalk?: boolean; segments?: { left: string[]; right: string[] } } = {}) {
	const messages: unknown[] = [];
	const model = { id: "test-model", name: "Test Model", contextWindow: 100_000 };
	const session = {
		state: { messages, model },
		messages,
		model,
		contextUsageRevision: 0,
		systemPrompt: [],
		agent: { state: { tools: [] } },
		skills: [],
		isStreaming: false,
		isAutoThinking: false,
		autoResolvedThinkingLevel: () => undefined,
		isFastModeActive: () => false,
		isAdvisorActive: () => false,
		getAdvisorStatusOverview: () => ({ configured: false, advisors: [] }),
		getAsyncJobSnapshot: () => ({ running: [] }),
		getRunningJobWidgets: () => [],
		getGoalModeState: () => ({ goal: { status: "active", tokensUsed: 0 } }),
		getPrewalkState: () => (options.prewalk ? {} : undefined),
		settings: undefined,
		modelRegistry: { isUsingSubscription: () => false },
		sessionManager: {
			getSessionName: () => "a session with a fairly long descriptive name",
			getSessionId: () => "s1",
			getUsageStatistics: () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				orchestrationInput: 0,
				orchestrationOutput: 0,
				orchestrationCacheRead: 0,
				premiumRequests: 0,
				cost: 0,
			}),
		},
		getContextUsage: () => undefined,
	} as unknown as ConstructorParameters<typeof StatusLineComponent>[0];
	const component = statusLines.track(new StatusLineComponent(session, statusLineHost));
	component.updateSettings({
		preset: "custom",
		leftSegments: (options.segments?.left ?? ["model", "mode"]) as never,
		rightSegments: (options.segments?.right ?? ["session_name"]) as never,
		separator: "none",
		transparent: true,
	});
	return component;
}

function request(jobId: string, status: BackgroundRequestView["status"], unread = false): BackgroundRequestView {
	return { jobId, title: `request ${jobId}`, status, unread };
}

const top = (component: StatusLineComponent, width: number) =>
	stripVTControlCharacters(component.getTopBorder(width).content);

const BUSY = [
	request("bg_1", "running"),
	request("bg_2", "running"),
	request("bg_3", "needs_input"),
	request("bg_4", "failed", true),
	request("bg_5", "completed", true),
];

describe("status line: Multitask and background requests", () => {
	it("shows Multitask together with Goal, and with Prewalk, instead of hiding it", () => {
		const goal = makeComponent();
		goal.setGoalModeStatus({ enabled: true, paused: false });
		goal.setMultitaskModeStatus({ enabled: true });
		expect(top(goal, 120)).toContain("Goal");
		expect(top(goal, 120)).toContain("Multitask");

		const prewalk = makeComponent({ prewalk: true });
		prewalk.setMultitaskModeStatus({ enabled: true });
		expect(top(prewalk, 120)).toContain("Prewalk");
		expect(top(prewalk, 120)).toContain("Multitask");

		const plan = makeComponent();
		plan.setPlanModeStatus({ enabled: true, paused: false });
		plan.setMultitaskModeStatus({ enabled: true });
		expect(top(plan, 120)).toContain("Plan");
		expect(top(plan, 120)).toContain("Multitask");
	});

	it("summarizes the session's background requests by state next to the indicator", () => {
		const component = makeComponent();
		component.setGoalModeStatus({ enabled: true, paused: false });
		component.setMultitaskModeStatus({ enabled: true });
		expect(component.setBackgroundRequests(BUSY)).toBe(true);
		// Same counts again: nothing to repaint.
		expect(component.setBackgroundRequests([...BUSY])).toBe(false);

		const wide = top(component, 120);
		expect(wide).toContain("2 working · 1 needs input · 1 failed · 1 done");
		expect(wide).toContain("●");
		expect(wide).toContain("Goal");

		expect(component.setBackgroundRequests([request("bg_1", "running")])).toBe(true);
		const one = top(component, 120);
		expect(one).toContain("1 working");
		expect(one).not.toContain("needs input");
		expect(one).not.toContain("failed");
		expect(one).not.toContain("●");

		component.setBackgroundRequests([]);
		expect(top(component, 120)).not.toContain("working");
	});

	it("shows the summary without Multitask armed, since explicit background requests do not need the mode", () => {
		const component = makeComponent();
		component.setBackgroundRequests([request("bg_1", "running")]);
		expect(top(component, 120)).toContain("1 working");
		expect(top(component, 120)).not.toContain("Multitask");
	});

	it("degrades to counts on a narrow terminal and never drops a request that needs input or failed", () => {
		const component = makeComponent({
			segments: { left: ["model", "path", "mode", "git"], right: ["session_name", "cost"] },
		});
		component.setGoalModeStatus({ enabled: true, paused: false });
		component.setMultitaskModeStatus({ enabled: true });
		component.setBackgroundRequests(BUSY);

		const narrow = top(component, 60);
		expect(narrow).not.toContain("needs input");
		expect(narrow).toMatch(/1\?/);
		expect(narrow).toMatch(/1✘/);
		expect(Bun.stringWidth(narrow)).toBeLessThanOrEqual(60);

		// Too narrow for anything else: the attention counts are what survives.
		const tiny = top(component, 24);
		expect(tiny).toMatch(/1\?/);
		expect(tiny).toMatch(/1✘/);
		expect(Bun.stringWidth(tiny)).toBeLessThanOrEqual(24);

		// Without anything needing attention the segment may be dropped like any other.
		component.setBackgroundRequests([request("bg_1", "running")]);
		expect(Bun.stringWidth(top(component, 24))).toBeLessThanOrEqual(24);
	});
});
