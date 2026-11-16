/**
 * Cross-session joins (spec §6 Cross-session, I10, A11, A12). Routes:
 *  - `collab`  — a live omp/omp-local TUI through its local session bridge (A11; the
 *                `/collab` relay is never used because it leaves the machine);
 *  - `rpc`     — a closed omp session resumed in `omp --mode rpc` (single-writer lease
 *                of the session file is honoured: a live writer refuses the open);
 *  - `herdr`   — a Herdr pane, only when Yuri's join command names Herdr;
 *  - `computer_use` — any other window through ComputerUseDriver.
 * A join is created only by a presence-tier IPC call from the council window
 * (I10, I13); posting is drafting: submit keystrokes need per-action approval.
 */
import * as crypto from "node:crypto";
import { RpcClient } from "../../modes/rpc/rpc-client";
import { resolveCliEntryCmd } from "../../subprocess/worker-client";
import { type BridgeTranscriptEntry, listBridges, SessionBridgeClient } from "../bridge/session-bridge";
import type { JoinableSession } from "../ipc-protocol";
import type { WindowInfo } from "../perception/desktop";
import { type ApprovalGate, ComputerUseDriver, type DesktopInput, isHardDeniedWindowClass } from "./computer-use";

export type JoinRoute = JoinableSession["routes"][number];

export interface SessionDriver {
	readonly route: JoinRoute;
	post(text: string, from: string): Promise<void>;
	preview(limit: number): Promise<BridgeTranscriptEntry[]>;
	close(): Promise<void>;
}

export interface JoinRecord {
	joinId: string;
	personaId: string;
	sessionRef: string;
	route: JoinRoute;
	mode: "preview" | "takeover";
	joinedAt: string;
}

class BridgeDriver implements SessionDriver {
	readonly route = "collab" as const;
	readonly #client: SessionBridgeClient;

	constructor(socket: string) {
		this.#client = new SessionBridgeClient(socket);
	}

	async post(text: string, from: string): Promise<void> {
		await this.#client.post(text, from);
	}

	preview(limit: number): Promise<BridgeTranscriptEntry[]> {
		return this.#client.transcript(limit);
	}

	async close(): Promise<void> {}
}

class RpcSessionDriver implements SessionDriver {
	readonly route = "rpc" as const;
	readonly #client: RpcClient;
	readonly #ready: Promise<void>;

	constructor(sessionPath: string, env: Record<string, string>) {
		const client = new RpcClient({ command: args => [...resolveCliEntryCmd(), ...args], env });
		this.#client = client;
		this.#ready = (async () => {
			await client.start();
			const { cancelled } = await client.switchSession(sessionPath);
			if (cancelled) throw new Error("session open was cancelled (live writer or extension)");
		})();
	}

	async post(text: string, from: string): Promise<void> {
		await this.#ready;
		await this.#client.followUp(`[council · ${from}] ${text}`);
	}

	async preview(limit: number): Promise<BridgeTranscriptEntry[]> {
		await this.#ready;
		const messages = await this.#client.getBranchMessages();
		return messages
			.slice(-limit)
			.map(m => ({ at: new Date().toISOString(), role: "assistant" as const, text: m.text }));
	}

	async close(): Promise<void> {
		await this.#client.stop();
	}
}

class HerdrDriver implements SessionDriver {
	readonly route = "herdr" as const;
	readonly #pane: string;
	readonly #approvals: ApprovalGate;
	readonly #joinId: string;

	constructor(joinId: string, pane: string, approvals: ApprovalGate) {
		if (!/^[A-Za-z0-9:_-]+$/.test(pane)) throw new Error("invalid herdr pane id");
		this.#joinId = joinId;
		this.#pane = pane;
		this.#approvals = approvals;
	}

	async #herdr(args: string[]): Promise<string> {
		const proc = Bun.spawn(["herdr", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000 });
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`herdr ${args.slice(0, 2).join(" ")} failed: ${err.trim()}`);
		return out;
	}

	/** Literal text without Enter; submitting is a separately approved action. */
	async post(text: string, from: string): Promise<void> {
		await this.#herdr(["pane", "send-text", this.#pane, `[council · ${from}] ${text.replace(/\r?\n/g, " ")}`]);
		const ok = await this.#approvals.request({ joinId: this.#joinId, kind: "submit", detail: text.slice(0, 200) });
		if (!ok) return;
		await this.#herdr(["pane", "send-keys", this.#pane, "Enter"]);
	}

	async preview(limit: number): Promise<BridgeTranscriptEntry[]> {
		const out = await this.#herdr([
			"pane",
			"read",
			this.#pane,
			"--source",
			"recent",
			"--lines",
			String(Math.min(400, limit * 4)),
			"--format",
			"text",
		]);
		return [{ at: new Date().toISOString(), role: "assistant", text: out.slice(-16_000) }];
	}

	async close(): Promise<void> {}
}

class ComputerUseSessionDriver implements SessionDriver {
	readonly route = "computer_use" as const;
	readonly #driver: ComputerUseDriver;

	constructor(driver: ComputerUseDriver) {
		this.#driver = driver;
	}

	async post(text: string, from: string): Promise<void> {
		await this.#driver.typeDraft(`[council · ${from}] ${text}`);
		await this.#driver.submit(text.slice(0, 200));
	}

	async preview(): Promise<BridgeTranscriptEntry[]> {
		return [];
	}

	async close(): Promise<void> {}
}

export interface SessionManagerDeps {
	runtimeDir: string;
	clients: () => Promise<WindowInfo[]>;
	desktopInput: DesktopInput;
	approvals: ApprovalGate;
	env?: Record<string, string>;
	herdrPanes?: () => Promise<Array<{ pane_id: string; agent?: string; terminal_title_stripped?: string }>>;
}

export class SessionJoinManager {
	readonly #d: SessionManagerDeps;
	#joins = new Map<string, { record: JoinRecord; driver: SessionDriver }>();

	constructor(deps: SessionManagerDeps) {
		this.#d = deps;
	}

	async list(): Promise<JoinableSession[]> {
		const out: JoinableSession[] = listBridges(this.#d.runtimeDir).map(b => ({
			ref: `bridge:${b.sessionId}`,
			harness: b.harness,
			title: `${b.harness} · ${b.cwd}`,
			routes: ["collab"],
		}));
		for (const w of await this.#d.clients()) {
			if (isHardDeniedWindowClass(w.class)) continue;
			const title = w.title.toLowerCase();
			const harness = title.includes("codex") ? "codex" : title.includes("claude") ? "claude-code" : "other";
			out.push({
				ref: `window:${w.address}`,
				harness,
				title: `${w.class} · ${w.title}`,
				routes: ["computer_use"],
				window: { class: w.class, pid: w.pid },
			});
		}
		for (const p of (await this.#d.herdrPanes?.()) ?? []) {
			const harness =
				p.agent === "omp" ? "omp" : p.agent === "codex" ? "codex" : p.agent === "claude" ? "claude-code" : "other";
			out.push({
				ref: `herdr:${p.pane_id}`,
				harness,
				title: `herdr · ${p.terminal_title_stripped ?? p.pane_id}`,
				routes: ["herdr"],
			});
		}
		return out;
	}

	joins(): JoinRecord[] {
		return [...this.#joins.values()].map(j => j.record);
	}

	async join(personaId: string, sessionRef: string, route: JoinRoute): Promise<JoinRecord> {
		const joinId = crypto.randomUUID();
		let driver: SessionDriver;
		if (route === "collab") {
			const id = sessionRef.replace(/^bridge:/, "");
			const bridge = listBridges(this.#d.runtimeDir).find(b => b.sessionId === id);
			if (!bridge) throw new Error(`no live session bridge for ${id}`);
			driver = new BridgeDriver(bridge.socket);
		} else if (route === "rpc") {
			if (!sessionRef.endsWith(".jsonl")) throw new Error("rpc joins take a session file path");
			driver = new RpcSessionDriver(sessionRef, this.#d.env ?? {});
		} else if (route === "herdr") {
			// Herdr only when the join command names Herdr (the ref itself is a herdr pane).
			if (!sessionRef.startsWith("herdr:")) throw new Error("the herdr route needs a herdr:<pane> reference");
			driver = new HerdrDriver(joinId, sessionRef.slice("herdr:".length), this.#d.approvals);
		} else {
			const address = sessionRef.replace(/^window:/, "");
			const w = (await this.#d.clients()).find(c => c.address === address);
			if (!w) throw new Error(`window ${address} not found`);
			driver = new ComputerUseSessionDriver(
				new ComputerUseDriver(
					joinId,
					{ address: w.address, class: w.class, pid: w.pid },
					this.#d.desktopInput,
					this.#d.approvals,
				),
			);
		}
		const record: JoinRecord = {
			joinId,
			personaId,
			sessionRef,
			route,
			mode: "preview",
			joinedAt: new Date().toISOString(),
		};
		this.#joins.set(joinId, { record, driver });
		return record;
	}

	#get(joinId: string): { record: JoinRecord; driver: SessionDriver } {
		const j = this.#joins.get(joinId);
		if (!j) throw new Error(`unknown join ${joinId}`);
		return j;
	}

	/** Posting requires takeover mode (Yuri switched the panel from Preview to Takeover). */
	async post(joinId: string, text: string, from: string): Promise<void> {
		const j = this.#get(joinId);
		if (j.record.mode !== "takeover")
			throw new Error("join is in preview mode; switch to takeover in the council window");
		await j.driver.post(text, from);
	}

	preview(joinId: string, limit: number): Promise<BridgeTranscriptEntry[]> {
		return this.#get(joinId).driver.preview(limit);
	}

	setMode(joinId: string, mode: JoinRecord["mode"]): void {
		const j = this.#get(joinId);
		j.record = { ...j.record, mode };
		this.#joins.set(joinId, j);
	}

	async leave(joinId: string): Promise<void> {
		const j = this.#joins.get(joinId);
		if (!j) return;
		this.#joins.delete(joinId);
		await j.driver.close();
	}

	async closeAll(): Promise<void> {
		for (const id of Array.from(this.#joins.keys())) await this.leave(id);
	}
}
