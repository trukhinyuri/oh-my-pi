/**
 * `council` tool — consult a council persona from any session (I11: consult-only).
 *
 * The request goes to the live council daemon as plain chat over its IPC socket (token tier `act`,
 * no presence proof), so a tool-originated request can never approve, join, relax a control or make
 * a persona act; the persona answers with its verdict-backed reply. The session never starts its own
 * Basic Memory writer (A6): everything runs in the daemon.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { getBaseConfigRoot, untilAborted } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../tools";
import { COUNCIL_IPC_PROTOCOL_VERSION, type CouncilIpcMethods } from "./ipc-protocol";
import { cfgCouncilEnabled } from "./settings";
import type { Chat, ChatMessage, Install, Persona } from "./types";

const councilSchema = type({
	persona: type("string").describe("persona id or name; omit to list personas").optional(),
	question: type("string")
		.describe("what to ask, in your own words; the persona checks claims before answering")
		.optional(),
});

export type CouncilToolParams = typeof councilSchema.infer;

const REPLY_TIMEOUT_MS = 240_000;
const POLL_MS = 400;
const SETTLE_MS = 1_200;

type Method = keyof CouncilIpcMethods;

/** Newline-delimited JSON-RPC client for the council daemon socket (ipc-protocol.ts wire format). */
export class CouncilSocketClient {
	readonly #socket: Bun.Socket<undefined>;
	#buffer = "";
	#nextId = 1;
	readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

	private constructor(socket: Bun.Socket<undefined>) {
		this.#socket = socket;
	}

	static async connect(socketPath: string, token: string): Promise<CouncilSocketClient> {
		// The socket callbacks are bound before the client exists; they read it through this holder.
		const holder: { client?: CouncilSocketClient } = {};
		const socket = await Bun.connect({
			unix: socketPath,
			socket: {
				data(_socket, data) {
					holder.client?.onData(data.toString("utf8"));
				},
				close() {
					holder.client?.failAll(new Error("council daemon closed the connection"));
				},
				error(_socket, err) {
					holder.client?.failAll(err);
				},
			},
		});
		const client = new CouncilSocketClient(socket);
		holder.client = client;
		await client.call("council.hello", { client: "omp-council-tool", protocol: COUNCIL_IPC_PROTOCOL_VERSION, token });
		return client;
	}

	onData(chunk: string): void {
		this.#buffer += chunk;
		let newline = this.#buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.#buffer.slice(0, newline).trim();
			this.#buffer = this.#buffer.slice(newline + 1);
			newline = this.#buffer.indexOf("\n");
			if (!line) continue;
			let message: { id?: unknown; result?: unknown; error?: { message?: string; code?: number } };
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			if (typeof message.id !== "number") continue;
			const waiter = this.#pending.get(message.id);
			if (!waiter) continue;
			this.#pending.delete(message.id);
			if (message.error)
				waiter.reject(new Error(message.error.message ?? `council IPC error ${message.error.code}`));
			else waiter.resolve(message.result);
		}
	}

	failAll(err: Error): void {
		for (const waiter of this.#pending.values()) waiter.reject(err);
		this.#pending.clear();
	}

	call<M extends Method>(method: M, params: CouncilIpcMethods[M]["params"]): Promise<CouncilIpcMethods[M]["result"]> {
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<CouncilIpcMethods[M]["result"]>();
		this.#pending.set(id, { resolve: value => resolve(value as CouncilIpcMethods[M]["result"]), reject });
		this.#socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		return promise;
	}

	close(): void {
		this.#socket.end();
	}
}

export function councilInstall(): Install {
	return process.env.OMP_PROFILE === "local" ? "local" : "main";
}

export function councilSocketPath(install: Install): string {
	const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
	return path.join(runtimeDir, `omp-council-${install}.sock`);
}

function findPersona(personas: Persona[], ref: string): Persona | undefined {
	const needle = ref.trim().toLowerCase();
	return personas.find(p => p.id === needle) ?? personas.find(p => p.name.toLowerCase() === needle);
}

function formatPersonas(personas: Persona[]): string {
	if (personas.length === 0)
		return "No council personas yet. Create them with `omp council new <template> --id <id>`.";
	return personas
		.filter(p => !p.hidden)
		.map(
			p =>
				`- ${p.id}: ${p.name} — ${p.title} (${p.kind}${p.primary ? ", primary" : ""}); lens: ${p.lens.domains.join(", ")}`,
		)
		.join("\n");
}

function formatReply(persona: Persona, messages: ChatMessage[]): string {
	const lines: string[] = [];
	for (const message of messages) {
		if (message.verdictChip) {
			const chip = message.verdictChip;
			lines.push(
				`[position: ${chip.label}${chip.choice === "undetermined" ? "" : `, confidence ${chip.confidence.toFixed(2)}`}]`,
			);
		}
		for (const card of message.cards ?? []) {
			if (card.type === "evidence")
				for (const item of card.items) lines.push(`[evidence ${item.tag}] ${item.text} — ${item.source}`);
			if (card.type === "position_change") {
				const kind =
					card.change.deltaType === "initial" ? "first assessment" : `position changed (${card.change.deltaType})`;
				lines.push(`[${kind}${card.explanation ? `: ${card.explanation}` : ""}]`);
			}
		}
		if (message.text.trim()) lines.push(`${persona.name}: ${message.text.trim()}`);
	}
	return lines.join("\n");
}

async function awaitReply(
	client: CouncilSocketClient,
	chatId: string,
	sent: ChatMessage,
	personaId: string,
	signal?: AbortSignal,
): Promise<ChatMessage[]> {
	const deadline = Date.now() + REPLY_TIMEOUT_MS;
	let lastFingerprint = "";
	let stableSince = 0;
	while (Date.now() < deadline) {
		signal?.throwIfAborted();
		const history = await client.call("council.chat.history", { chatId, limit: 30 });
		const after = history.filter(
			m => m.at >= sent.at && m.id !== sent.id && m.author.type === "persona" && m.author.personaId === personaId,
		);
		const fingerprint = JSON.stringify(after.map(m => [m.id, m.text, m.status, m.cards?.length ?? 0]));
		const complete = after.length > 0 && after.every(m => m.status !== "pending");
		if (fingerprint !== lastFingerprint) {
			lastFingerprint = fingerprint;
			stableSince = Date.now();
		} else if (complete && Date.now() - stableSince >= SETTLE_MS) {
			return after;
		}
		await Bun.sleep(POLL_MS);
	}
	return [];
}

/**
 * Consult-only request to the live daemon: list personas, or ask one as plain chat (no presence
 * proof, so nothing consequential can follow from it). Shared by the tool and `/council`.
 */
export async function consultCouncil(
	params: CouncilToolParams,
	signal?: AbortSignal,
): Promise<{ text: string; chatId?: string; personaId?: string }> {
	const install = councilInstall();
	const socketPath = councilSocketPath(install);
	let token: string;
	try {
		token = (await fs.readFile(path.join(getBaseConfigRoot(), "council", "ipc.token"), "utf8")).trim();
	} catch {
		throw new Error("The council daemon is not set up (no ipc.token). Start it with `omp council serve`.");
	}
	let client: CouncilSocketClient;
	try {
		client = await CouncilSocketClient.connect(socketPath, token);
	} catch (err) {
		throw new Error(
			`The council daemon (${install}) is not reachable at ${socketPath}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	try {
		const personas = await client.call("council.persona.list", {});
		if (!params.persona || !params.question?.trim()) return { text: formatPersonas(personas) };
		const persona = findPersona(personas, params.persona);
		if (!persona) return { text: `No persona "${params.persona}". Available:\n${formatPersonas(personas)}` };
		const chats = await client.call("council.chat.list", {});
		const chat: Chat =
			chats.find(c => c.kind === "direct" && c.personaIds.length === 1 && c.personaIds[0] === persona.id) ??
			(await client.call("council.chat.create", { kind: "direct", personaIds: [persona.id], title: persona.name }));
		const sent = await client.call("council.chat.send", {
			chatId: chat.id,
			text: params.question.trim(),
			clientMessageId: `tool_${randomBytes(8).toString("hex")}`,
		});
		const replies = await awaitReply(client, chat.id, sent, persona.id, signal);
		return {
			text: formatReply(persona, replies) || `${persona.name} did not answer in time.`,
			chatId: chat.id,
			personaId: persona.id,
		};
	} finally {
		client.close();
	}
}

export class CouncilTool implements AgentTool<typeof councilSchema> {
	readonly name = "council";
	readonly approval = "read" as const;
	readonly label = "Council";
	readonly description =
		"Consult a council persona (a colleague such as the architect, SRE, security, finance/ops or product, or a friend). " +
		"The persona checks the claim in a clean context before answering and holds its position under pressure. " +
		"Consult-only: it never runs actions for you. Call without arguments to list personas.";
	readonly parameters = councilSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Ask a council persona for an independent, checked position";

	static createIf(session: ToolSession): CouncilTool | null {
		if (!cfgCouncilEnabled.get(session.settings)) return null;
		// Offered only where the council daemon was set up (it writes ipc.token on first serve).
		return existsSync(path.join(getBaseConfigRoot(), "council", "ipc.token")) ? new CouncilTool() : null;
	}

	async execute(_id: string, params: CouncilToolParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const { text, chatId, personaId } = await consultCouncil(params, signal);
			return { content: [{ type: "text", text }], details: chatId ? { chatId, personaId } : {} };
		});
	}
}
