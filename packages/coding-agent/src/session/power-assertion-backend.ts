import { logger } from "@oh-my-pi/pi-utils";
import { PowerAssertion, type PowerAssertionOptions } from "@oh-my-pi/pi-natives";

/** A held sleep-prevention assertion; the session only needs to release it. */
export interface PowerAssertionHandle {
	stop(): void | Promise<void>;
}

/**
 * Code prefix `PowerAssertion.start` puts on its error message on Linux when the
 * system D-Bus socket does not exist (crates/pi-natives/src/power.rs,
 * `start_login1`), the "platform backend not present" case headless containers
 * hit by design. Refused or rejected connections and timeouts remain warnings.
 */
const POWER_BACKEND_UNAVAILABLE_CODE = "PowerBackendUnavailable:";

/** Set once the backend is known absent; preserve the existing headless-container policy. */
let powerBackendUnavailable = false;

/** Acquisition runs in a native task; this catches both dispatch errors and asynchronous failures. */
export async function startPowerAssertion(
	options: PowerAssertionOptions,
	start: (options: PowerAssertionOptions) => PowerAssertionHandle | Promise<PowerAssertionHandle> = options =>
		PowerAssertion.start(options),
): Promise<PowerAssertionHandle | undefined> {
	if (powerBackendUnavailable) return undefined;
	try {
		return await start(options);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.startsWith(POWER_BACKEND_UNAVAILABLE_CODE)) {
			if (!powerBackendUnavailable) {
				logger.debug("Power assertion backend unavailable; sleep prevention disabled", { error: message });
			}
			powerBackendUnavailable = true;
			return undefined;
		}
		logger.warn("Failed to acquire power assertion", { error: String(error) });
		return undefined;
	}
}

/**
 * Owns one acquisition from dispatch through release, including release before
 * acquisition completes. A new turn owns a different lease, so a late handle
 * can never replace or release that turn's assertion. release() is idempotent.
 */
export class PowerAssertionLease {
	readonly #acquired: Promise<PowerAssertionHandle | undefined>;
	#released: Promise<void> | undefined;

	/**
	 * `acquire` lets a caller dispatch through its own import of
	 * {@link startPowerAssertion}, so a spy on the module export sees the call.
	 */
	constructor(
		options: PowerAssertionOptions,
		start?: (options: PowerAssertionOptions) => PowerAssertionHandle | Promise<PowerAssertionHandle>,
		acquire: (
			options: PowerAssertionOptions,
			start?: (options: PowerAssertionOptions) => PowerAssertionHandle | Promise<PowerAssertionHandle>,
		) => PowerAssertionHandle | undefined | Promise<PowerAssertionHandle | undefined> = startPowerAssertion,
	) {
		// Promise.resolve: a test double of the acquirer may hand back a handle synchronously.
		this.#acquired = Promise.resolve(acquire(options, start));
	}

	release(): Promise<void> {
		return (this.#released ??= this.#acquired.then(async assertion => {
			if (!assertion) return;
			try {
				await assertion.stop();
			} catch (error) {
				logger.warn("Failed to release power assertion", { error: String(error) });
			}
		}));
	}
}

/** Test hook: forget that the backend was found unavailable. */
export function resetPowerBackendUnavailableForTests(): void {
	powerBackendUnavailable = false;
}
