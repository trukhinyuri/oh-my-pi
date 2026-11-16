/**
 * Event sources for event-triggered routines (spec §6): file changes, git ref
 * updates (watching `.git/HEAD` and `refs/`), build/test finish reported by
 * joined omp sessions, and a localhost webhook that requires a token.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { ensureToken, tokensEqual } from "../daemon/auth";
import type { RoutineInfo } from "../ipc-protocol";

export type EventSourceKind = "file" | "git" | "build" | "webhook";
export type FireEvent = (source: EventSourceKind, detail: string) => Promise<unknown>;

export class RoutineEventSources {
	readonly #fire: FireEvent;
	#watchers = new Map<string, fs.FSWatcher>();
	#server: Bun.Server<undefined> | null = null;
	#debounce = new Map<string, Timer>();

	constructor(fire: FireEvent) {
		this.#fire = fire;
	}

	/** Reconcile fs watchers with the enabled file/git routines. */
	sync(routines: RoutineInfo[]): void {
		const wanted = new Map<string, EventSourceKind>();
		for (const r of routines) {
			if (!r.enabled || r.trigger.type !== "event") continue;
			if (r.trigger.source === "file")
				wanted.set(r.trigger.match.replace(/^\/|\/[a-z]*$/g, "") || r.trigger.match, "file");
			if (r.trigger.source === "git") wanted.set(path.join(r.trigger.match, ".git"), "git");
		}
		for (const [target, watcher] of this.#watchers) {
			if (!wanted.has(target)) {
				watcher.close();
				this.#watchers.delete(target);
			}
		}
		for (const [target, kind] of wanted) {
			if (this.#watchers.has(target) || !fs.existsSync(target)) continue;
			try {
				const watcher = fs.watch(
					target,
					{ recursive: kind === "git" || fs.statSync(target).isDirectory() },
					(_event, file) => {
						const name = file ? path.join(target, String(file)) : target;
						if (kind === "git" && !/(HEAD|refs[/\\])/.test(name)) return;
						this.#debounced(
							`${kind}:${name}`,
							() => void this.#fire(kind, kind === "git" ? path.dirname(target) : name),
						);
					},
				);
				this.#watchers.set(target, watcher);
			} catch (error) {
				logger.debug("council events: watch failed", { target, error: String(error) });
			}
		}
	}

	#debounced(key: string, fn: () => void): void {
		clearTimeout(this.#debounce.get(key));
		this.#debounce.set(
			key,
			setTimeout(() => {
				this.#debounce.delete(key);
				fn();
			}, 1_500),
		);
	}

	/** Build/test finish reported by a joined session bridge. */
	buildFinished(detail: string): void {
		void this.#fire("build", detail);
	}

	/** `POST http://127.0.0.1:<port>/hook` with header `x-council-token`; the body (≤64 KiB) is the event detail. */
	startWebhook(port: number, tokenFile: string): void {
		const token = ensureToken(tokenFile);
		this.#server = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: async req => {
				const url = new URL(req.url);
				if (req.method !== "POST" || url.pathname !== "/hook") return new Response("not found", { status: 404 });
				if (!tokensEqual(token, req.headers.get("x-council-token")))
					return new Response("forbidden", { status: 403 });
				const body = (await req.text()).slice(0, 65_536);
				await this.#fire("webhook", body);
				return new Response("ok");
			},
		});
	}

	stop(): void {
		for (const w of this.#watchers.values()) w.close();
		this.#watchers.clear();
		for (const t of this.#debounce.values()) clearTimeout(t);
		this.#debounce.clear();
		this.#server?.stop(true);
		this.#server = null;
	}
}
