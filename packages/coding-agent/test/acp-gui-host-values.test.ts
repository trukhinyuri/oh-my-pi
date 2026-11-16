import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handleRelaysList } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-gui-extensions";
import { describeComputeHost } from "@oh-my-pi/pi-coding-agent/modes/acp/gui-host-info";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";

function cpu(model: string): os.CpuInfo {
	return { model, speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } };
}

describe("desktop GUI host values come from the user's machine", () => {
	let tmpRoot: string;
	let previousAgentDir: string;

	beforeEach(() => {
		tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-gui-host-"));
		previousAgentDir = getAgentDir();
		setAgentDir(path.join(tmpRoot, "agent"));
		vi.spyOn(os, "homedir").mockReturnValue(path.join(tmpRoot, "home"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		setAgentDir(previousAgentDir);
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	});

	it("lists no Chrome relay profiles when the user has no profiles.tsv", async () => {
		const res = await handleRelaysList({});
		expect(res.relays).toEqual([]);
		expect(res.filePath).toBeUndefined();
	});

	it("reads relay profiles from the profiles.tsv next to the agent dir", async () => {
		const tsv = path.join(tmpRoot, "browser-relay", "profiles.tsv");
		fs.mkdirSync(path.dirname(tsv), { recursive: true });
		fs.writeFileSync(tsv, "work@example.com\tProfile 3\t20001\n");
		const res = await handleRelaysList({});
		expect(res.relays).toEqual([{ email: "work@example.com", profileDir: "Profile 3", port: 20001 }]);
		expect(res.filePath).toBe(tsv);
	});

	it("describes compute from detected product, CPU and GPU entries", () => {
		const product = path.join(tmpRoot, "product_name");
		fs.writeFileSync(product, "Box 9000\n");
		const gpus = path.join(tmpRoot, "gpus");
		fs.mkdirSync(path.join(gpus, "0000:01:00.0"), { recursive: true });
		fs.writeFileSync(path.join(gpus, "0000:01:00.0", "information"), "Model: \t\t Unknown\nIRQ: 1\n");
		fs.mkdirSync(path.join(gpus, "0000:02:00.0"), { recursive: true });
		fs.writeFileSync(path.join(gpus, "0000:02:00.0", "information"), "Model: \t\t Example RTX 1\n");

		expect(
			describeComputeHost({
				productNameFile: product,
				nvidiaGpusDir: gpus,
				cpus: [cpu("unknown"), cpu("unknown")],
				arch: "arm64",
			}),
		).toBe("Box 9000 · 2× arm64 CPU · NVIDIA GPU + Example RTX 1");

		expect(
			describeComputeHost({
				productNameFile: path.join(tmpRoot, "missing"),
				nvidiaGpusDir: path.join(tmpRoot, "missing"),
				cpus: [cpu("Example CPU"), cpu("Example CPU")],
				arch: "x64",
			}),
		).toBe("2× Example CPU · no GPU detected");
	});
});
