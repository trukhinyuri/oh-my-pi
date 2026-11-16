/**
 * HTTP + WebSocket server for the browser relay.
 *
 * Impersonates Chrome's CDP discovery endpoint so the omp browser tool (and
 * any puppeteer client) can connect with a plain `browserURL`:
 * - `GET /json/version` → 200 with `webSocketDebuggerUrl` once the extension
 *   is connected, 503 with a {@link RelayUnavailableInfo} body before that
 *   (`waitForRelayExtension` decides from it whether polling is worthwhile).
 * - `GET /json` / `/json/list` → attachable page targets (debugging aid).
 * - `WS /cdp` → downstream CDP clients (puppeteer); an omp tab worker adds `?claim=<targetId>` for the tab it drives.
 * - `WS /ext` → the Chrome extension (token-gated when configured).
 *
 * Binds loopback only: anything that can reach this port can drive the
 * user's logged-in browser. Like Chrome's own endpoint, it answers 403 to a
 * `Host` that is neither an IP address nor localhost, which is what a
 * DNS-rebinding page sends.
 */
import * as path from "node:path";
import { macOSFrontApp } from "@oh-my-pi/pi-natives";
import { isLocalRequestHost, parseFlag } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { RelayBridge, type RelayBridgeExtensionUpdater } from "./bridge";
import {
	defaultRelayExtensionDir,
	installedRelayExtensionVersion,
	relayExtensionFiles,
	RELAY_EXTENSION_SCRIPT_SHA256,
	unpackedExtensionId,
	writeRelayExtension,
} from "./extension-files";
import { isOlderOmpVersion } from "./protocol";

/** Options for {@link startRelayServer}. */
export interface RelayServerOptions {
	port: number;
	/** Shared secret the extension must present as `?token=`; unset disables the check. */
	token?: string;
	/** Group tabs the agent actively drives under one per-window Chrome tab group (default on); `false` disables. */
	group?: boolean | { title: string; color: string };
	/**
	 * The extension copy this relay keeps current: an older extension Chrome loaded from here is rewritten and
	 * reloaded (default: `omp browser-relay install`'s directory).
	 */
	extensionDir?: string;
	log?: (message: string, data?: Record<string, unknown>) => void;
	/** The process owner arranges restart on exit (systemd Restart=always); false for library servers. */
	allowUpdateExit?: boolean;
}

/**
 * Updates the extension when Chrome loaded it from `dir`: an extension loaded from elsewhere (`install --dir`, a
 * development build) is not this relay's to rewrite, and files a newer omp wrote are left for that omp's relay.
 * Calls run one at a time: Chrome profiles that load the same folder share its files, and a later call finds them
 * already current.
 */
function extensionUpdaterFor(dir: string): RelayBridgeExtensionUpdater {
	const expectedScript = relayExtensionFiles(VERSION)["background.js"];
	let queue: Promise<unknown> = Promise.resolve();
	const update = async (extensionId: string) => {
		if ((await unpackedExtensionId(dir)) !== extensionId) return false;
		const installedVersion = await installedRelayExtensionVersion(dir);
		if (isOlderOmpVersion(VERSION, installedVersion)) return false;
		if (installedVersion === VERSION) {
			// Local rebuilds share a semver. Only the installer publishes their payload; a running older
			// same-version daemon must never write its own embedded worker over the newer one.
			return await Bun.file(path.join(dir, "background.js"))
				.text()
				.then(
					script => script === expectedScript,
					() => false,
				);
		}
		await writeRelayExtension(dir, VERSION);
		return true;
	};
	return extensionId => {
		const result = queue.then(() => update(extensionId));
		queue = result.catch(() => {});
		return result;
	};
}

/** `chrome-extension://<id>` → `<id>`; anything else → undefined. */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/;

/** Body of the 503 `/json/version` answer while no extension is connected. */
export interface RelayUnavailableInfo {
	/** Version of the OMP binary serving this relay. */
	ompRelayVersion: string;
	error: string;
	/** An extension completed the hello handshake at least once in this server's lifetime. */
	extensionSeen: boolean;
	/** Milliseconds this server has been listening. */
	uptimeMs: number;
	/** Downstream CDP clients connected to this relay. */
	ompRelayCdpClients: number;
	/** Milliseconds since the last connected extension went away; absent if none has connected yet. */
	disconnectedMs?: number;
}

/** A running relay server. */
export interface RelayServer {
	bridge: RelayBridge;
	port: number;
	stop(): void;
	/** Atomically fence new admissions once a queued update is genuinely idle. The caller must stop immediately. */
	takeIdleUpdate(): boolean;
}

interface SocketData {
	role: "cdp" | "ext";
	connId?: number;
	/** The Chrome extension id an `ext` upgrade's `Origin` named. */
	extensionId?: string;
	/** Local correlation id; never a token or page identity. */
	socketId?: number;
	cdpAdmission?: boolean;
	/** The target a connecting omp tab worker drives (`/cdp?claim=`). */
	claim?: string;
}

type RelayWebSocket = Bun.ServerWebSocket<SocketData>;

const WS_KEEPALIVE_MS = 30_000;
/** Screenshots travel base64-encoded through both websocket legs. */
const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
/** Default appearance of the omp tab group. */
const DEFAULT_GROUP = { title: "omp", color: "cyan" } as const;
/** True when `raw` can serve as the authority of a `ws://` URL: no whitespace,
 *  slashes, userinfo, fragments, or control characters, and URL-parseable. */
function isWsAuthority(raw: string): boolean {
	if (/[\s/\\@#?]|[\x00-\x1f]/.test(raw)) return false;
	try {
		return new URL(`ws://${raw}`).host.length > 0;
	} catch {
		return false;
	}
}

/** Start the relay server on 127.0.0.1. Throws if the port is taken. */
export function startRelayServer(opts: RelayServerOptions): RelayServer {
	const log = opts.log ?? (() => {});
	const group =
		opts.group === false ? null : opts.group === true || opts.group === undefined ? DEFAULT_GROUP : opts.group;
	const updateExtension = extensionUpdaterFor(opts.extensionDir ?? defaultRelayExtensionDir());
	const bridge = new RelayBridge({
		log,
		group,
		updateExtension,
		extensionScriptSha256: RELAY_EXTENSION_SCRIPT_SHA256,
	});
	const generation = crypto.randomUUID();
	let updateRequested = false;
	let updateFenced = false;
	const updateInfo = () => ({
		ompRelayMaintenance: opts.allowUpdateExit ? 1 : 0,
		ompRelayGeneration: generation,
		ompRelayUpdatePending: updateRequested ? 1 : 0,
		ompRelayExtensionScriptSha256: RELAY_EXTENSION_SCRIPT_SHA256,
	});
	const sockets = new Set<RelayWebSocket>();
	let socketSequence = 0;
	const startedAt = Date.now();
	// Only macOS can hand the front app back; elsewhere the relay never reads it.
	if (process.platform === "darwin" && parseFlag(process.env.PI_BROWSER_RELAY_KEEP_FRONT, true)) {
		bridge.keepFrontAppWith(macOSFrontApp);
	}

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: opts.port,
		fetch(req, srv): Response | undefined {
			const fallback = `127.0.0.1:${opts.port}`;
			const rawHost = req.headers.get("host")?.trim();
			const host = rawHost && isWsAuthority(rawHost) ? rawHost : fallback;
			// After DNS rebinding a web page is same-origin with this server, but its Host still names the page's site.
			if (host === rawHost && !isLocalRequestHost(host)) {
				return new Response("Host header is specified and is not an IP address or localhost.", { status: 403 });
			}
			const requestUrl =
				rawHost && rawHost !== host && req.url.startsWith(`http://${rawHost}`)
					? req.url.slice(`http://${rawHost}`.length)
					: req.url;
			const url = new URL(requestUrl, `http://${fallback}`);
			const path = url.pathname.replace(/\/+$/, "") || "/";
			if (path === "/cdp") {
				// Browsers set Origin on websocket upgrades; native CDP clients
				// don't. Reject any Origin so a web page can't drive the relay.
				if (req.headers.get("origin")) return new Response("Forbidden", { status: 403 });
				if (updateFenced || !bridge.reserveCdpAdmission()) {
					return new Response("relay update in progress", { status: 503 });
				}
				const data: SocketData = {
					role: "cdp",
					cdpAdmission: true,
					claim: url.searchParams.get("claim") ?? undefined,
				};
				let upgraded = false;
				try {
					upgraded = srv.upgrade(req, { data });
					if (upgraded) return undefined;
					return new Response("websocket upgrade required", { status: 426 });
				} finally {
					if (!upgraded) bridge.releaseCdpAdmission();
				}
			}
			if (path === "/ext") {
				const origin = req.headers.get("origin");
				if (origin && !origin.startsWith("chrome-extension://")) {
					return new Response("Forbidden", { status: 403 });
				}
				if (opts.token && url.searchParams.get("token") !== opts.token) {
					return new Response("Unauthorized", { status: 401 });
				}
				const data: SocketData = { role: "ext", extensionId: origin?.match(EXTENSION_ORIGIN)?.[1] };
				if (srv.upgrade(req, { data })) return undefined;
				return new Response("websocket upgrade required", { status: 426 });
			}
			if (path === "/maintenance/update") {
				if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
				// A native loopback requester has the same authority as /cdp. Browser forms/fetches cannot
				// supply this header without preflight; no Origin, CORS or GET mutation is accepted.
				if (req.headers.has("origin") || req.headers.get("x-omp-relay-maintenance") !== "1")
					return new Response("Forbidden", { status: 403 });
				if (!opts.allowUpdateExit)
					return new Response("process owner does not support update exit", { status: 409 });
				if (req.headers.get("if-match") !== generation) return Response.json(updateInfo(), { status: 409 });
				updateRequested = true;
				return Response.json(updateInfo(), { status: 202 });
			}
			if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
			if (path === "/json/version") {
				if (!bridge.ready) {
					const disconnectedMs = bridge.extensionGoneForMs;
					const info: RelayUnavailableInfo = {
						ompRelayVersion: VERSION,
						error: "relay extension is not connected",
						extensionSeen: bridge.extensionSeen,
						uptimeMs: Date.now() - startedAt,
						ompRelayCdpClients: bridge.cdpClientCount,
						...(disconnectedMs === null ? {} : { disconnectedMs }),
					};
					return Response.json({ ...info, ...updateInfo() }, { status: 503 });
				}
				return Response.json({ ...bridge.versionInfo(`ws://${host}/cdp`), ...updateInfo() });
			}
			if (path === "/json" || path === "/json/list") {
				return Response.json(bridge.listTargets());
			}
			return new Response("Not found", { status: 404 });
		},
		websocket: {
			maxPayloadLength: MAX_PAYLOAD_BYTES,
			// Disabled: Bun caps idleTimeout at 255s, and the keepalive pings
			// below already detect dead peers via the websocket close path.
			idleTimeout: 0,
			open(ws: RelayWebSocket): void {
				sockets.add(ws);
				ws.data.socketId = ++socketSequence;
				if (ws.data.role === "ext") {
					bridge.extConnected(ws, ws.data.extensionId);
				} else {
					if (ws.data.cdpAdmission) {
						bridge.releaseCdpAdmission();
						ws.data.cdpAdmission = false;
					}
					ws.data.connId = bridge.cdpConnected(ws, ws.data.claim);
				}
			},
			message(ws: RelayWebSocket, message: string | Buffer): void {
				const text = typeof message === "string" ? message : new TextDecoder().decode(message);
				if (ws.data.role === "ext") {
					bridge.extMessage(ws, text);
				} else if (ws.data.connId !== undefined) {
					bridge.cdpMessage(ws.data.connId, text);
				}
			},
			close(ws: RelayWebSocket, code: number): void {
				sockets.delete(ws);
				if (ws.data.cdpAdmission) {
					bridge.releaseCdpAdmission();
					ws.data.cdpAdmission = false;
				}
				log("relay socket closed", { socketId: ws.data.socketId, role: ws.data.role, code });
				if (ws.data.role === "ext") {
					bridge.extClosed(ws);
				} else if (ws.data.connId !== undefined) {
					bridge.cdpClosed(ws.data.connId);
				}
			},
		},
	});

	// Puppeteer connections go silent while the agent is idle; protocol-level
	// pings count as activity and keep them under the idle timeout.
	const keepalive = setInterval(() => {
		for (const ws of sockets) ws.ping();
	}, WS_KEEPALIVE_MS);
	keepalive.unref();

	log("relay listening", { port: opts.port });
	return {
		bridge,
		port: opts.port,
		takeIdleUpdate() {
			if (!updateRequested || updateFenced || !bridge.idleForUpdate) return false;
			updateFenced = true;
			bridge.fenceForUpdate();
			return true;
		},
		stop() {
			clearInterval(keepalive);
			server.stop(true);
		},
	};
}
