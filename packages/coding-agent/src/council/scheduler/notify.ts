/**
 * Desktop notifications through Omarchy (`omarchy notification send`) with
 * urgency tiers and a click action that opens the persona's chat; every
 * delivered item also lands in `feed.jsonl` and `LATEST` (spec §6).
 */
import * as fs from "node:fs";
import { resolveCliEntryCmd } from "../../subprocess/worker-client";
import { appendJsonl } from "../daemon/jsonl";

export type NotifyUrgency = "low" | "normal" | "critical";

export interface Notification {
	personaId: string;
	personaName: string;
	chatId?: string;
	title: string;
	body: string;
	urgency: NotifyUrgency;
	kind: string;
}

export interface Notifier {
	notify(n: Notification): Promise<void>;
}

export function omarchyNotifyArgs(n: Notification, openCmd: string[]): string[] {
	const [program, ...words] = openCmd;
	return [
		"omarchy",
		"notification",
		"send",
		"--app-name",
		"Council",
		"-u",
		n.urgency,
		`${n.personaName}: ${n.title}`.slice(0, 120),
		n.body.slice(0, 400),
		"--action",
		"Открыть",
		program,
		...words,
	];
}

export class OmarchyNotifier implements Notifier {
	readonly #feed: string;
	readonly #latest: string;
	readonly #spawn: (argv: string[]) => Promise<number>;

	constructor(feed: string, latest: string, spawn?: (argv: string[]) => Promise<number>) {
		this.#feed = feed;
		this.#latest = latest;
		this.#spawn =
			spawn ??
			(async argv => {
				const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000 });
				return proc.exited;
			});
	}

	async notify(n: Notification): Promise<void> {
		const at = new Date().toISOString();
		await appendJsonl(this.#feed, { at, ...n });
		fs.writeFileSync(this.#latest, `${at} ${n.personaName} [${n.kind}] ${n.title}\n${n.body}\n`, { mode: 0o600 });
		const open = [...resolveCliEntryCmd(), "council", "open", n.chatId ?? n.personaId];
		await this.#spawn(omarchyNotifyArgs(n, open));
	}
}
