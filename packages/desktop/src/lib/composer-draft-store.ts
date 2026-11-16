import type { UserAttachment } from "../types";

export const DEFAULT_DRAFT_STORAGE_KEY = "omp.desktop.composer.drafts.v1";
export const DEFAULT_DRAFT_DEBOUNCE_MS = 200;
export const DEFAULT_SESSION_DRAFT_KEY = "__default__";

export interface DraftStorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem?(key: string): void;
}

export interface ComposerDraftEntry {
	text: string;
	attachments: UserAttachment[];
	updatedAt: number;
}

export interface DraftStoreOptions {
	storage?: DraftStorageLike | null;
	storageKey?: string;
	debounceMs?: number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	now?: () => number;
}

export interface BeforeUnloadTargetLike {
	addEventListener?: (type: string, listener: () => void) => void;
	removeEventListener?: (type: string, listener: () => void) => void;
}

export function normalizeDraftSessionKey(sessionId: string | undefined | null): string {
	const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
	return trimmed.length > 0 ? trimmed : DEFAULT_SESSION_DRAFT_KEY;
}

function resolveDefaultStorage(): DraftStorageLike | null {
	try {
		if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
			return globalThis.localStorage;
		}
	} catch {
		// Ignore storage access errors in restricted contexts
	}
	return null;
}

export class ComposerDraftStore {
	readonly #storage: DraftStorageLike | null;
	readonly #storageKey: string;
	readonly #debounceMs: number;
	readonly #setTimer: (fn: () => void, ms: number) => unknown;
	readonly #clearTimer: (handle: unknown) => void;
	readonly #now: () => number;
	readonly #entries = new Map<string, ComposerDraftEntry>();
	#timerHandle: unknown = null;
	#dirty = false;

	constructor(options: DraftStoreOptions = {}) {
		this.#storage = options.storage !== undefined ? options.storage : resolveDefaultStorage();
		this.#storageKey = options.storageKey || DEFAULT_DRAFT_STORAGE_KEY;
		this.#debounceMs = options.debounceMs ?? DEFAULT_DRAFT_DEBOUNCE_MS;
		this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
		this.#clearTimer = options.clearTimer ?? (handle => clearTimeout(handle as number));
		this.#now = options.now ?? (() => Date.now());
		this.#hydrateFromStorage();
	}

	#hydrateFromStorage(): void {
		if (!this.#storage) return;
		try {
			const raw = this.#storage.getItem(this.#storageKey);
			if (!raw) return;
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object") return;
			for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
				if (typeof val === "string") {
					if (val.length > 0) {
						this.#entries.set(key, {
							text: val,
							attachments: [],
							updatedAt: 0,
						});
					}
				} else if (val && typeof val === "object") {
					const entry = val as Partial<ComposerDraftEntry>;
					const text = typeof entry.text === "string" ? entry.text : "";
					const attachments = Array.isArray(entry.attachments) ? entry.attachments : [];
					const updatedAt = typeof entry.updatedAt === "number" ? entry.updatedAt : 0;
					if (text.length > 0 || attachments.length > 0) {
						this.#entries.set(key, { text, attachments, updatedAt });
					}
				}
			}
		} catch {
			// Ignore malformed storage data
		}
	}

	getDraft(sessionId: string | undefined | null): string {
		const key = normalizeDraftSessionKey(sessionId);
		return this.#entries.get(key)?.text ?? "";
	}

	getAttachments(sessionId: string | undefined | null): UserAttachment[] {
		const key = normalizeDraftSessionKey(sessionId);
		const list = this.#entries.get(key)?.attachments;
		return list ? [...list] : [];
	}

	getDraftEntry(sessionId: string | undefined | null): ComposerDraftEntry {
		const key = normalizeDraftSessionKey(sessionId);
		const existing = this.#entries.get(key);
		if (!existing) {
			return { text: "", attachments: [], updatedAt: 0 };
		}
		return {
			text: existing.text,
			attachments: [...existing.attachments],
			updatedAt: existing.updatedAt,
		};
	}

	setDraft(sessionId: string | undefined | null, text: string, attachments?: UserAttachment[]): void {
		const key = normalizeDraftSessionKey(sessionId);
		const prev = this.#entries.get(key);
		const nextAttachments = attachments !== undefined ? [...attachments] : (prev?.attachments ?? []);
		if (text.length === 0 && nextAttachments.length === 0) {
			if (!this.#entries.has(key)) return;
			this.#entries.delete(key);
		} else {
			this.#entries.set(key, {
				text,
				attachments: nextAttachments,
				updatedAt: this.#now(),
			});
		}
		this.#schedulePersist();
	}

	setAttachments(sessionId: string | undefined | null, attachments: UserAttachment[]): void {
		const key = normalizeDraftSessionKey(sessionId);
		const prevText = this.#entries.get(key)?.text ?? "";
		this.setDraft(sessionId, prevText, attachments);
	}

	clearDraft(sessionId: string | undefined | null): void {
		const key = normalizeDraftSessionKey(sessionId);
		if (!this.#entries.has(key)) return;
		this.#entries.delete(key);
		this.#schedulePersist();
	}

	hasPendingFlush(): boolean {
		return this.#dirty;
	}

	#schedulePersist(): void {
		this.#dirty = true;
		if (this.#timerHandle !== null) {
			this.#clearTimer(this.#timerHandle);
			this.#timerHandle = null;
		}
		if (this.#debounceMs <= 0) {
			this.flush();
			return;
		}
		this.#timerHandle = this.#setTimer(() => {
			this.#timerHandle = null;
			this.flush();
		}, this.#debounceMs);
	}

	flush(): boolean {
		if (this.#timerHandle !== null) {
			this.#clearTimer(this.#timerHandle);
			this.#timerHandle = null;
		}
		if (!this.#dirty) return false;
		this.#dirty = false;
		if (!this.#storage) return true;
		try {
			if (this.#entries.size === 0) {
				if (typeof this.#storage.removeItem === "function") {
					this.#storage.removeItem(this.#storageKey);
				} else {
					this.#storage.setItem(this.#storageKey, "{}");
				}
				return true;
			}
			const serialized: Record<string, ComposerDraftEntry> = {};
			for (const [k, v] of this.#entries.entries()) {
				serialized[k] = v;
			}
			this.#storage.setItem(this.#storageKey, JSON.stringify(serialized));
			return true;
		} catch {
			return false;
		}
	}

	attachBeforeUnload(target?: BeforeUnloadTargetLike | null): () => void {
		const host = target !== undefined ? target : typeof window !== "undefined" ? window : null;
		if (!host || typeof host.addEventListener !== "function") {
			return () => {};
		}
		const handler = () => {
			this.flush();
		};
		host.addEventListener("beforeunload", handler);
		return () => {
			if (typeof host.removeEventListener === "function") {
				host.removeEventListener("beforeunload", handler);
			}
		};
	}
}

export function createDraftStore(options?: DraftStoreOptions): ComposerDraftStore {
	return new ComposerDraftStore(options);
}

export const defaultComposerDraftStore = new ComposerDraftStore();
