/**
 * Android PWA entry. Order matters: the pairing fragment is read once and removed from the URL and history before
 * anything renders; the query string is never read (no endpoint can come from a link).
 */
import { CouncilRoot } from "@oh-my-pi/omp-desktop/src/council/CouncilRoot";
import {
	type PairedDevice,
	type PairingLink,
	parsePairingFragment,
} from "@oh-my-pi/pi-coding-agent/council/gateway/client";
import { fromB64u, type GatewayEndpoint } from "@oh-my-pi/pi-coding-agent/council/gateway/protocol";
import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserAuthenticator } from "./browser-authenticator";
import { CacheVault } from "./cache-vault";
import { confirmEndpoints, forgetDevice, loadDevice, saveDevice } from "./device-store";
import { type KeyValueStore, openIndexedDb } from "./idb";
import { MobileCouncilClient } from "./mobile-client";
import { EndpointOffer, InsecureScreen, NotPairedScreen, PairingScreen } from "./pairing";
import "./mobile.css";

async function pushSubscribe(vapidPublicKey: string): Promise<PushSubscriptionJSON | null> {
	if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
	// Asking happens from the shell's "Уведомления" gesture; here we only reuse an existing grant.
	if (Notification.permission !== "granted") return null;
	const registration = await navigator.serviceWorker.ready;
	const key = fromB64u(vapidPublicKey);
	const existing = await registration.pushManager.getSubscription();
	const sub =
		existing ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
	return sub.toJSON();
}

function pickFiles(): Promise<File[]> {
	const { promise, resolve } = Promise.withResolvers<File[]>();
	const input = document.createElement("input");
	input.type = "file";
	input.multiple = true;
	input.onchange = () => resolve([...(input.files ?? [])]);
	input.oncancel = () => resolve([]);
	input.click();
	return promise;
}

function Shell(props: { db: KeyValueStore; device: PairedDevice; onUnpaired(): void }) {
	const [device, setDevice] = useState(props.device);
	const [offered, setOffered] = useState<GatewayEndpoint[] | null>(null);
	const client = useMemo(
		() =>
			new MobileCouncilClient({
				device,
				authenticator: new BrowserAuthenticator(),
				vault: new CacheVault(props.db),
				pickFiles,
				pushSubscribe,
				hooks: {
					onEndpointsOffered: setOffered,
					onRevoked: () => {
						void forgetDevice(props.db).then(props.onUnpaired);
					},
				},
			}),
		[props.db, device, props.onUnpaired],
	);
	useEffect(() => {
		const flush = () => void client.flushCache();
		window.addEventListener("pagehide", flush);
		return () => {
			window.removeEventListener("pagehide", flush);
			client.close();
		};
	}, [client]);
	return (
		<>
			{offered && (
				<EndpointOffer
					offered={offered.map(e => e.origin)}
					onDismiss={() => setOffered(null)}
					onAccept={() => {
						void confirmEndpoints(props.db, device, offered).then(next => {
							setDevice(next);
							setOffered(null);
						});
					}}
				/>
			)}
			{"Notification" in window && Notification.permission === "default" && (
				<button
					type="button"
					className="notify-button"
					onClick={() => {
						void Notification.requestPermission().then(() => client.retry());
					}}
				>
					Включить уведомления
				</button>
			)}
			<CouncilRoot client={client} layout="compact" />
		</>
	);
}

function App(props: { db: KeyValueStore; initialDevice: PairedDevice | null; link: PairingLink | null }) {
	const [device, setDevice] = useState(props.initialDevice);
	const [link, setLink] = useState(props.link);
	if (link) {
		return (
			<PairingScreen
				link={link}
				existing={device}
				onPaired={next => {
					void saveDevice(props.db, next).then(() => {
						setLink(null);
						setDevice(next);
					});
				}}
			/>
		);
	}
	if (!device) return <NotPairedScreen />;
	return <Shell db={props.db} device={device} onUnpaired={() => setDevice(null)} />;
}

async function boot(): Promise<void> {
	const root = createRoot(document.getElementById("root")!);
	const link = parsePairingFragment(window.location.hash);
	if (window.location.hash || window.location.search) {
		window.history.replaceState(null, "", window.location.pathname);
	}
	if (!window.isSecureContext || !("credentials" in navigator)) {
		root.render(<InsecureScreen />);
		return;
	}
	if ("serviceWorker" in navigator) {
		navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
	}
	const db = await openIndexedDb();
	root.render(<App db={db} initialDevice={await loadDevice(db)} link={link} />);
}

void boot();
