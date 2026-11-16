import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { cfgAdvisorEnabled, cfgAdvisorReviewMode } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMultitaskDefaultOnStartup } from "@oh-my-pi/pi-coding-agent/multitask-mode/settings";
import { cfgTaskIsolationEnabled, cfgTaskMaxConcurrency } from "@oh-my-pi/pi-coding-agent/task/settings";
import { CHILD_RUNTIME_ENV } from "../helpers/child-runtime";

// omp-ng changes some interactive defaults (advisor on after each agent run, isolated subagents, fan-out 16).
// RPC/ACP embedders start from upstream's neutral values instead: their advisor stays opt-in.
describe("protocol hosts pin neutral values, not omp-ng's interactive defaults", () => {
	it("declares upstream's neutral values", () => {
		expect(cfgAdvisorEnabled.protocolPinValue).toBe(false);
		expect(cfgAdvisorReviewMode.protocolPinValue).toBe("turn");
		expect(cfgTaskIsolationEnabled.protocolPinValue).toBe(false);
		expect(cfgTaskMaxConcurrency.protocolPinValue).toBe(32);
	});

	it("pins them outside the test runtime, where the interactive defaults differ", async () => {
		// Production defaults are only visible without NODE_ENV/BUN_ENV=test, so probe a child process.
		const script = `
			const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
			const { cfgAdvisorEnabled, cfgAdvisorReviewMode } = await import("@oh-my-pi/pi-coding-agent/advisor/settings");
			const { cfgTaskIsolationEnabled, cfgTaskMaxConcurrency } = await import("@oh-my-pi/pi-coding-agent/task/settings");
			const all = [cfgAdvisorEnabled, cfgAdvisorReviewMode, cfgTaskIsolationEnabled, cfgTaskMaxConcurrency];
			const interactive = Settings.isolated();
			const pinned = Settings.isolated();
			for (const s of all) s.pinDefault(pinned);
			console.log(JSON.stringify({ interactive: all.map(s => s.get(interactive)), pinned: all.map(s => s.get(pinned)) }));
		`;
		const env: Record<string, string> = { ...(process.env as Record<string, string>), ...CHILD_RUNTIME_ENV };
		delete env.NODE_ENV;
		delete env.BUN_ENV;
		const child = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(err.trim() === "" || code === 0).toBe(true);
		const result = JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
		expect(result.interactive).toEqual([true, "agent-end", true, 16]);
		expect(result.pinned).toEqual([false, "turn", false, 32]);
	});

	it("keeps Multitask off at startup for RPC and ACP hosts while interactive sessions start in it", () => {
		expect(cfgMultitaskDefaultOnStartup.definition.protocolDefault).toEqual(["rpc", "acp"]);
		const interactive = Settings.isolated();
		const host = Settings.isolated();
		cfgMultitaskDefaultOnStartup.pinDefault(host);
		expect(cfgMultitaskDefaultOnStartup.get(interactive)).toBe(true);
		expect(cfgMultitaskDefaultOnStartup.get(host)).toBe(false);
		// A host that configures it still gets what it asked for.
		const configured = Settings.isolated({ "multitask.defaultOnStartup": true });
		cfgMultitaskDefaultOnStartup.pinDefault(configured);
		expect(cfgMultitaskDefaultOnStartup.get(configured)).toBe(true);
	});

	it("leaves a configured value alone", () => {
		const settings = Settings.isolated({ advisor: { enabled: true } });
		cfgAdvisorEnabled.pinDefault(settings);
		expect(cfgAdvisorEnabled.get(settings)).toBe(true);
	});
});
