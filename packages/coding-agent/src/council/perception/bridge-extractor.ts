/**
 * Exact text for omp/omp-local TUI windows (LocalVisionProbe 31.10: "exact text
 * first, no OCR"): the terminal window's process tree is matched to a live
 * session bridge (A11) and the recent transcript is read from it. User turns are
 * Yuri's (A1); assistant and tool output is third party.
 */
import * as fs from "node:fs";
import { listBridges, SessionBridgeClient } from "../bridge/session-bridge";
import type { ExtractedText, TextExtractor, TextExtractorInput } from "./text-stage";

/** All descendants of `root` via /proc/<pid>/task/<tid>/children (Linux). */
export function descendantPids(root: number, readChildren: (pid: number) => number[] = procChildren): Set<number> {
	const out = new Set<number>();
	const stack = [root];
	while (stack.length) {
		const pid = stack.pop()!;
		for (const child of readChildren(pid)) {
			if (out.has(child)) continue;
			out.add(child);
			stack.push(child);
		}
	}
	return out;
}

function procChildren(pid: number): number[] {
	const out: number[] = [];
	let tasks: string[];
	try {
		tasks = fs.readdirSync(`/proc/${pid}/task`);
	} catch {
		return out;
	}
	for (const tid of tasks) {
		try {
			for (const c of fs.readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim().split(/\s+/)) {
				const n = Number(c);
				if (Number.isInteger(n) && n > 0) out.push(n);
			}
		} catch {
			// task exited
		}
	}
	return out;
}

export class SessionBridgeExtractor implements TextExtractor {
	readonly id = "session-bridge";
	readonly local = true as const;
	readonly #runtimeDir: string;
	readonly #limit: number;

	constructor(runtimeDir: string, limit = 12) {
		this.#runtimeDir = runtimeDir;
		this.#limit = limit;
	}

	async extract({ window, mode }: TextExtractorInput): Promise<ExtractedText | null> {
		if (mode !== "region") return null;
		const bridges = listBridges(this.#runtimeDir);
		if (bridges.length === 0) return null;
		const tree = descendantPids(window.pid);
		const bridge = bridges.find(b => tree.has(b.pid));
		if (!bridge) return null;
		const transcript = await new SessionBridgeClient(bridge.socket).transcript(this.#limit);
		const segments = transcript.map(e => ({
			text: e.text,
			authoredBy: e.role === "user" ? ("yuri" as const) : ("third_party" as const),
		}));
		return segments.length ? { engine: this.id, segments } : null;
	}
}
