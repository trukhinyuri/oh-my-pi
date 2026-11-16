import { afterEach, describe, expect, it, vi } from "bun:test";
import type { PowerAssertion } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { PowerAssertionLease, resetPowerBackendUnavailableForTests } from "../src/session/power-assertion-backend";

const options = { idle: true, reason: "isolated lease regression" };

afterEach(() => {
	vi.restoreAllMocks();
	resetPowerBackendUnavailableForTests();
});

describe("PowerAssertionLease", () => {
	it("releases a late acquisition exactly once after abort/repeated disposal", async () => {
		const pending = Promise.withResolvers<PowerAssertion>();
		const stop = vi.fn(async () => {});
		const lease = new PowerAssertionLease(options, () => pending.promise);
		const released = lease.release();
		expect(lease.release()).toBe(released);
		expect(stop).not.toHaveBeenCalled();
		pending.resolve({ stop });
		await released;
		await lease.release();
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it("does not release a newer turn when an older acquisition completes late", async () => {
		const old = Promise.withResolvers<PowerAssertion>();
		const current = Promise.withResolvers<PowerAssertion>();
		const oldStop = vi.fn(async () => {});
		const newStop = vi.fn(async () => {});
		const previous = new PowerAssertionLease(options, () => old.promise);
		const oldReleased = previous.release();
		const next = new PowerAssertionLease(options, () => current.promise);
		current.resolve({ stop: newStop });
		old.resolve({ stop: oldStop });
		await oldReleased;
		expect(oldStop).toHaveBeenCalledTimes(1);
		expect(newStop).not.toHaveBeenCalled();
		await next.release();
		expect(newStop).toHaveBeenCalledTimes(1);
	});

	it("awaits native release rather than resolving disposal on dispatch", async () => {
		const stopped = Promise.withResolvers<void>();
		const stop = vi.fn(() => stopped.promise);
		const lease = new PowerAssertionLease(options, async () => ({ stop }));
		let disposed = false;
		const release = lease.release().then(() => {
			disposed = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(disposed).toBe(false);
		stopped.resolve();
		await release;
		expect(disposed).toBe(true);
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it.each(["PowerBackendUnavailable: missing bus", "login1 Inhibit failed: timed out"])(
		"handles rejected acquisition without an orphan release: %s",
		async message => {
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.spyOn(logger, "debug").mockImplementation(() => {});
			const pending = Promise.withResolvers<PowerAssertion>();
			const lease = new PowerAssertionLease(options, () => pending.promise);
			const release = lease.release();
			pending.reject(new Error(message));
			await release;
			await lease.release();
		},
	);

	it("consumes asynchronous release rejection once", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const stop = vi.fn(async () => {
			throw new Error("release rejected");
		});
		const lease = new PowerAssertionLease(options, async () => ({ stop }));
		await Promise.all([lease.release(), lease.release()]);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledTimes(1);
	});
});
