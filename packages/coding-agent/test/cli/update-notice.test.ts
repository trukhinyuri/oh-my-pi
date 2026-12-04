/**
 * A fork build must not send its user to a self-update that installs the stock release, and its
 * `omp update` must not install one unasked; a stock build keeps both.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { runUpdateCommand } from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import { forkUpdateRefusal, newVersionNotice } from "@oh-my-pi/pi-coding-agent/cli/update-notice";
import { isForkBuild, PRODUCT_NAME } from "@oh-my-pi/pi-utils";

describe("update notice and self-update of a fork build", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("tells a stock build to run omp update and a fork build that upstream is there to merge", () => {
		const stock = newVersionNotice("18.20.3", "omp");
		expect(stock.command).toBe("omp update");
		expect(`${stock.text}${stock.command}`).toBe("New version 18.20.3 is available. Run: omp update");

		const fork = newVersionNotice("18.20.3", "omp-ng");
		expect(fork.command).toBeUndefined();
		expect(fork.text).toContain("Upstream omp 18.20.3 is available to merge into omp-ng");
		expect(fork.text).not.toContain("omp update");
	});

	it("refuses to install in a fork build unless forced, and never refuses a stock build or a check", () => {
		const refusal = forkUpdateRefusal({ force: false, check: false }, "HoldsTrue");
		expect(refusal).toContain("HoldsTrue");
		expect(refusal).toContain("holds update --force");
		expect(refusal?.includes("\n")).toBe(false);

		expect(forkUpdateRefusal({ force: true, check: false }, "HoldsTrue")).toBeUndefined();
		expect(forkUpdateRefusal({ force: false, check: true }, "HoldsTrue")).toBeUndefined();
		expect(forkUpdateRefusal({ force: false, check: false }, "omp")).toBeUndefined();
	});

	it("holds update in this fork build installs nothing and looks nothing up", async () => {
		// The contract under test is the fork's; a stock build of this source would skip it.
		expect(isForkBuild(PRODUCT_NAME)).toBe(true);
		const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		const printed: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void printed.push(args.join(" ")));

		const outcome = await runUpdateCommand({ force: false, check: false });

		expect(outcome.kind).toBe("unsupported");
		expect(outcome.kind === "unsupported" ? outcome.reason : "").toContain("nothing was installed");
		expect(printed.join("\n")).toContain("holds update --force");
		expect(network).not.toHaveBeenCalled();
	});
});
