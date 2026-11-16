/**
 * Service worker: caches the app shell (code only, never council content) and turns content-free Web Push
 * messages into a generic notification. Content is fetched over the gateway after the user unlocks the app.
 *
 * Typed with local declarations because the package compiles with the DOM lib, which conflicts with "webworker".
 */
interface SwExtendableEvent extends Event {
	waitUntil(promise: Promise<unknown>): void;
}
interface SwFetchEvent extends SwExtendableEvent {
	readonly request: Request;
	respondWith(response: Response | Promise<Response>): void;
}
interface SwNotificationEvent extends SwExtendableEvent {
	readonly notification: Notification;
}
interface SwWindowClient {
	readonly url: string;
	focus(): Promise<unknown>;
}
interface SwGlobal {
	readonly location: Location;
	readonly registration: ServiceWorkerRegistration;
	readonly clients: {
		claim(): Promise<void>;
		matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<SwWindowClient[]>;
		openWindow(url: string): Promise<unknown>;
	};
	skipWaiting(): Promise<void>;
	addEventListener(type: "install" | "activate" | "push", listener: (event: SwExtendableEvent) => void): void;
	addEventListener(type: "fetch", listener: (event: SwFetchEvent) => void): void;
	addEventListener(type: "notificationclick", listener: (event: SwNotificationEvent) => void): void;
}

declare const self: SwGlobal;
/** Injected by scripts/build.ts: hashed shell asset paths. */
declare const __COUNCIL_SHELL__: string[];
declare const __COUNCIL_BUILD__: string;

const CACHE = `council-shell-${__COUNCIL_BUILD__}`;
const SHELL = ["/", ...__COUNCIL_SHELL__];

self.addEventListener("install", event => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then(cache => cache.addAll(SHELL))
			.then(() => self.skipWaiting()),
	);
});

self.addEventListener("activate", event => {
	event.waitUntil(
		caches
			.keys()
			.then(keys =>
				Promise.all(keys.filter(k => k.startsWith("council-shell-") && k !== CACHE).map(k => caches.delete(k))),
			)
			.then(() => self.clients.claim()),
	);
});

self.addEventListener("fetch", event => {
	const url = new URL(event.request.url);
	if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
	if (url.pathname.startsWith("/council/") || url.pathname === "/ca.crt") return;
	if (event.request.mode === "navigate") {
		event.respondWith(fetch(event.request).catch(async () => (await caches.match("/")) ?? Response.error()));
		return;
	}
	if (SHELL.includes(url.pathname)) {
		event.respondWith(caches.match(event.request).then(hit => hit ?? fetch(event.request)));
	}
});

self.addEventListener("push", event => {
	// Payloads are never sent; even if one arrives it is ignored so no content can reach the notification shade.
	event.waitUntil(
		self.registration.showNotification("omp council", {
			body: "Новое сообщение",
			tag: "council-new",
			icon: "/icon-192.png",
			badge: "/icon-192.png",
		}),
	);
});

self.addEventListener("notificationclick", event => {
	event.notification.close();
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(windows => {
			const existing = windows.find(w => new URL(w.url).origin === self.location.origin);
			return existing ? existing.focus() : self.clients.openWindow("/");
		}),
	);
});

export {};
