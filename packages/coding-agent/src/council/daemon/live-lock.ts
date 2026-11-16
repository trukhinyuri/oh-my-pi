/**
 * `live.lock` (spec §6, A5): exactly one daemon across both installs runs
 * perception, audio, proactivity and the scheduler. The lock is an OS-backed
 * exclusive lease (released by the kernel when the holder dies, so a crashed
 * daemon never strands it); `live.json` records which install the user chose
 * ("Облако / Локально") and the holder steps down when the choice moves.
 */
import * as fs from "node:fs";
import { type FileLockHandle, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import type { Install } from "../types";
import { readJson, writeJsonAtomic } from "./jsonl";

export interface LiveHolderInfo {
	install: Install;
	pid: number;
	since: string;
}

export interface LiveLockOptions {
	install: Install;
	lockPath: string;
	preferencePath: string;
	/** Default live install when the user never switched. */
	defaultLive?: Install;
	pollMs?: number;
	onChange?: (live: boolean) => void | Promise<void>;
}

export class LiveLock {
	readonly #opts: Required<Omit<LiveLockOptions, "onChange">> & Pick<LiveLockOptions, "onChange">;
	#handle: FileLockHandle | null = null;
	#timer: Timer | null = null;
	#transition: Promise<void> = Promise.resolve();

	constructor(opts: LiveLockOptions) {
		this.#opts = { defaultLive: "main", pollMs: 2_000, ...opts };
	}

	get held(): boolean {
		return this.#handle !== null;
	}

	preferred(): Install {
		const pref = readJson<{ install?: Install }>(this.#opts.preferencePath, {});
		return pref.install === "main" || pref.install === "local" ? pref.install : this.#opts.defaultLive;
	}

	/** Persist the user's choice; both daemons converge on their next poll. */
	setPreferred(install: Install): void {
		writeJsonAtomic(this.#opts.preferencePath, { install, at: new Date().toISOString() });
	}

	holder(): LiveHolderInfo | null {
		return readJson<LiveHolderInfo | null>(this.#opts.lockPath, null);
	}

	/** One reconciliation step: acquire when preferred and free, release when not preferred. */
	reconcile(): Promise<void> {
		this.#transition = this.#transition
			.then(() => this.#reconcileOnce())
			.catch((error: unknown) => {
				logger.error("council: live-lock reconcile failed", { error: String(error) });
			});
		return this.#transition;
	}

	async #reconcileOnce(): Promise<void> {
		const want = this.preferred() === this.#opts.install;
		if (want && !this.#handle) {
			const handle = tryAcquireFileLock(this.#opts.lockPath);
			if (!handle) return;
			this.#handle = handle;
			writeJsonAtomic(this.#opts.lockPath, {
				install: this.#opts.install,
				pid: process.pid,
				since: new Date().toISOString(),
			} satisfies LiveHolderInfo);
			await this.#opts.onChange?.(true);
		} else if (!want && this.#handle) {
			// Stop live work before the lease is visible as free to the other daemon.
			await this.#opts.onChange?.(false);
			this.#releaseHandle();
		}
	}

	start(): Promise<void> {
		if (!this.#timer) {
			this.#timer = setInterval(() => void this.reconcile(), this.#opts.pollMs);
			this.#timer.unref?.();
		}
		return this.reconcile();
	}

	async stop(): Promise<void> {
		clearInterval(this.#timer ?? undefined);
		this.#timer = null;
		await this.#transition;
		if (this.#handle) {
			await this.#opts.onChange?.(false);
			this.#releaseHandle();
		}
	}

	#releaseHandle(): void {
		const info = this.holder();
		if (info?.pid === process.pid) {
			try {
				fs.unlinkSync(this.#opts.lockPath);
			} catch {
				// Holder record is advisory; the OS lease is the authority.
			}
		}
		this.#handle?.release();
		this.#handle = null;
	}
}
