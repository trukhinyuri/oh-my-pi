/**
 * The Agent Hub lists background requests under the title and the state names
 * the status line and the chat cards use, and its action words say what the
 * keys do. The pinned HUD's default follows Multitask only while it is in effect.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { rememberBackgroundRequestTitle, resetBackgroundRequestTitles } from "@oh-my-pi/pi-tui/chat/background-request";
import { type AgentHubDeps, AgentHubOverlayComponent } from "@oh-my-pi/pi-tui/overlays/agent-hub";
import { pinnedHudExpandedByDefault } from "@oh-my-pi/pi-tui/overlays/running-subagent-badge";
import { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

function makeHub(agents: AgentRegistry, overrides: Partial<AgentHubDeps> = {}) {
	return new AgentHubOverlayComponent({
		...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents }),
		observers: new SessionObserverRegistry(),
		hubKeys: [],
		onDone: () => {},
		requestRender: () => {},
		registry: agents,
		irc: new IrcBus(agents),
		focusAgent: async () => {},
		manageActivityLive: true,
		...overrides,
	});
}

function registerRequest(agents: AgentRegistry, id: string, status: "parked" | "aborted", title: string): void {
	agents.register({
		id,
		displayName: "tan",
		kind: "sub",
		parentId: "Main",
		session: null,
		sessionFile: `/tmp/s/${id}.jsonl`,
		status,
	});
	rememberBackgroundRequestTitle(title, id);
}

describe("Agent Hub: background requests", () => {
	beforeAll(async () => {
		await initTheme();
	});

	afterEach(() => {
		resetBackgroundRequestTitles();
		AgentRegistry.resetGlobalForTests();
	});

	it("lists a request by its title and state, a killed one as cancelled, and names the keys for what they do", () => {
		const agents = new AgentRegistry();
		registerRequest(agents, "Tan-1", "parked", "audit the retry path");
		registerRequest(agents, "Tan-2", "aborted", "bump the lockfile");
		const hub = makeHub(agents, {
			lifecycle: () => ({
				ensureLive: async () => ({ prompt: async () => undefined }),
				release: async () => true,
			}),
		});
		try {
			const rendered = Bun.stripANSI(hub.render(160).join("\n"));
			expect(rendered).toContain("audit the retry path (done)");
			expect(rendered).toContain("bump the lockfile (cancelled)");
			expect(rendered).toContain(":reopen");
			expect(rendered).toContain(":stop");
			expect(rendered).not.toContain(":revive");
			expect(rendered).not.toContain(":kill");

			// Reopening a finished request starts a run of its own; the hub says where its answer goes.
			hub.handleInput("r");
			const reopened = Bun.stripANSI(hub.render(160).join("\n")).replace(/\s+/g, " ");
			expect(reopened).toContain("Reopened as a new run");
			expect(reopened).toContain("not sent to the main conversation automatically");
		} finally {
			hub.dispose?.();
		}
	});
});

describe("pinned subagent HUD default", () => {
	it("expands for Multitask only while it is in effect, not while it is armed but suspended", () => {
		expect(pinnedHudExpandedByDefault("compact", true, false)).toBe(true);
		expect(pinnedHudExpandedByDefault("compact", true, true)).toBe(false);
		expect(pinnedHudExpandedByDefault("compact", false, false)).toBe(false);
		expect(pinnedHudExpandedByDefault("full", true, true)).toBe(true);
	});
});
