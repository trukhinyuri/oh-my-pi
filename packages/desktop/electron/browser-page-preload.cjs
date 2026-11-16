"use strict";

const { ipcRenderer } = require("electron");

let annotationMode = false;
let hoverBoxEl = null;
let hoverLabelEl = null;
let rootContainer = null;
let spacePressed = false;
const pinnedMarkers = [];

function ensureOverlayRoot() {
	if (rootContainer && document.documentElement.contains(rootContainer)) {
		return rootContainer;
	}
	rootContainer = document.createElement("div");
	rootContainer.id = "codex-browser-sidebar-comments-root";
	Object.assign(rootContainer.style, {
		position: "fixed",
		inset: "0",
		pointerEvents: "none",
		zIndex: "2147483647",
		fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
	});

	hoverBoxEl = document.createElement("div");
	Object.assign(hoverBoxEl.style, {
		position: "fixed",
		display: "none",
		border: "2px solid #0285ff",
		backgroundColor: "rgba(2, 133, 255, 0.12)",
		borderRadius: "4px",
		pointerEvents: "none",
		transition: "all 60ms ease-out",
		boxSizing: "border-box",
	});

	hoverLabelEl = document.createElement("div");
	Object.assign(hoverLabelEl.style, {
		position: "fixed",
		display: "none",
		backgroundColor: "#181818",
		color: "#f3f3f3",
		border: "1px solid rgba(255, 255, 255, 0.16)",
		borderRadius: "6px",
		padding: "3px 8px",
		fontSize: "11px",
		lineHeight: "15px",
		whiteSpace: "nowrap",
		boxShadow: "0 4px 14px rgba(0, 0, 0, 0.45)",
		pointerEvents: "none",
	});

	rootContainer.appendChild(hoverBoxEl);
	rootContainer.appendChild(hoverLabelEl);
	if (document.documentElement) {
		document.documentElement.appendChild(rootContainer);
	}
	return rootContainer;
}

function buildCssSelector(el) {
	if (!el || el.nodeType !== 1) return "body";
	if (el.id) {
		return `#${CSS.escape(el.id)}`;
	}
	const parts = [];
	let current = el;
	let depth = 0;
	while (current && current.nodeType === 1 && depth < 5) {
		let selector = current.tagName.toLowerCase();
		if (current.id) {
			selector = `#${CSS.escape(current.id)}`;
			parts.unshift(selector);
			break;
		}
		const classList = Array.from(current.classList || []).slice(0, 2);
		if (classList.length > 0) {
			selector += "." + classList.map((c) => CSS.escape(c)).join(".");
		}
		const parent = current.parentElement;
		if (parent) {
			const siblings = Array.from(parent.children).filter((ch) => ch.tagName === current.tagName);
			if (siblings.length > 1) {
				const idx = siblings.indexOf(current) + 1;
				selector += `:nth-of-type(${idx})`;
			}
		}
		parts.unshift(selector);
		current = parent;
		depth += 1;
	}
	return parts.join(" > ");
}

function getElementDescription(el) {
	const tag = el.tagName.toLowerCase();
	const idPart = el.id ? `#${el.id}` : "";
	const classes = Array.from(el.classList || [])
		.slice(0, 2)
		.map((c) => `.${c}`)
		.join("");
	const rect = el.getBoundingClientRect();
	const dims = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
	return `${tag}${idPart}${classes} (${dims})`;
}

function updateHoverHighlight(target) {
	if (!annotationMode || spacePressed || !target || target === document.documentElement || target === document.body) {
		if (hoverBoxEl) hoverBoxEl.style.display = "none";
		if (hoverLabelEl) hoverLabelEl.style.display = "none";
		return;
	}
	ensureOverlayRoot();
	const rect = target.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) {
		hoverBoxEl.style.display = "none";
		hoverLabelEl.style.display = "none";
		return;
	}
	Object.assign(hoverBoxEl.style, {
		display: "block",
		left: `${Math.round(rect.left)}px`,
		top: `${Math.round(rect.top)}px`,
		width: `${Math.round(rect.width)}px`,
		height: `${Math.round(rect.height)}px`,
	});
	hoverLabelEl.textContent = getElementDescription(target);
	const labelTop = rect.top >= 26 ? rect.top - 24 : rect.bottom + 4;
	Object.assign(hoverLabelEl.style, {
		display: "block",
		left: `${Math.max(4, Math.min(window.innerWidth - 220, Math.round(rect.left)))}px`,
		top: `${Math.max(4, Math.round(labelTop))}px`,
	});
}

function addPinMarker(x, y, index) {
	ensureOverlayRoot();
	const pin = document.createElement("div");
	pin.textContent = String(index);
	Object.assign(pin.style, {
		position: "fixed",
		left: `${Math.round(x) - 11}px`,
		top: `${Math.round(y) - 11}px`,
		width: "22px",
		height: "22px",
		borderRadius: "9999px",
		backgroundColor: "#0285ff",
		color: "#ffffff",
		fontSize: "11px",
		fontWeight: "600",
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		border: "2px solid #ffffff",
		boxShadow: "0 2px 8px rgba(0, 0, 0, 0.45)",
		pointerEvents: "none",
	});
	rootContainer.appendChild(pin);
	pinnedMarkers.push(pin);
}

function clearPinMarkers() {
	while (pinnedMarkers.length > 0) {
		const pin = pinnedMarkers.pop();
		if (pin && pin.parentNode) {
			pin.parentNode.removeChild(pin);
		}
	}
}

window.addEventListener(
	"mousemove",
	(event) => {
		if (!annotationMode) return;
		const target = event.target instanceof Element ? event.target : null;
		updateHoverHighlight(target);
	},
	{ capture: true, passive: true },
);

window.addEventListener(
	"click",
	(event) => {
		if (!annotationMode && !event.altKey) return;
		const target = event.target instanceof Element ? event.target : null;
		if (!target) return;
		event.preventDefault();
		event.stopPropagation();

		const rect = target.getBoundingClientRect();
		const selector = buildCssSelector(target);
		const tagName = target.tagName.toLowerCase();
		const rawText = (target.innerText || target.textContent || "").trim().replace(/\s+/g, " ");
		const textSnippet = rawText.slice(0, 180);
		const computed = window.getComputedStyle(target);

		const annotationPayload = {
			id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			selector,
			tagName,
			textSnippet,
			note: "",
			x: Math.round(event.clientX),
			y: Math.round(event.clientY),
			rect: {
				x: Math.round(rect.left),
				y: Math.round(rect.top),
				width: Math.round(rect.width),
				height: Math.round(rect.height),
			},
			styles: {
				color: computed.color,
				backgroundColor: computed.backgroundColor,
				fontFamily: computed.fontFamily,
				fontSize: computed.fontSize,
			},
			pageUrl: window.location.href,
			pageTitle: document.title,
			createdAt: Date.now(),
		};

		addPinMarker(event.clientX, event.clientY, pinnedMarkers.length + 1);
		ipcRenderer.sendToHost("omp-browser-annotation", annotationPayload);
	},
	{ capture: true },
);

window.addEventListener(
	"keydown",
	(event) => {
		if (event.code === "Space" && annotationMode) {
			spacePressed = true;
			if (hoverBoxEl) hoverBoxEl.style.display = "none";
			if (hoverLabelEl) hoverLabelEl.style.display = "none";
		} else if (event.code === "Escape" && annotationMode) {
			annotationMode = false;
			if (hoverBoxEl) hoverBoxEl.style.display = "none";
			if (hoverLabelEl) hoverLabelEl.style.display = "none";
			ipcRenderer.sendToHost("omp-browser-annotation-mode-changed", { enabled: false });
		}
	},
	{ capture: true },
);

window.addEventListener(
	"keyup",
	(event) => {
		if (event.code === "Space") {
			spacePressed = false;
		}
	},
	{ capture: true },
);

// Mouse back/forward buttons (buttons 3 & 4)
window.addEventListener(
	"mouseup",
	(event) => {
		if (event.button === 3 || event.button === 4) {
			event.preventDefault();
			const direction = event.button === 3 ? "back" : "forward";
			ipcRenderer
				.invoke("codex_desktop:browser-sidebar-runtime-message", {
					type: "browser-sidebar-runtime-mouse-navigation",
					direction,
				})
				.catch(() => {});
		}
	},
	{ capture: true },
);

ipcRenderer.on("omp-browser:set-annotation-mode", (_event, payload) => {
	annotationMode = Boolean(payload && payload.enabled);
	ensureOverlayRoot();
	if (!annotationMode) {
		if (hoverBoxEl) hoverBoxEl.style.display = "none";
		if (hoverLabelEl) hoverLabelEl.style.display = "none";
	}
});

ipcRenderer.on("omp-browser:clear-annotations", () => {
	clearPinMarkers();
});

ipcRenderer.on("browser-sidebar-runtime-prepare-comment-screenshot", (_event, payload) => {
	if (hoverBoxEl) hoverBoxEl.style.display = "none";
	if (hoverLabelEl) hoverLabelEl.style.display = "none";
	ipcRenderer
		.invoke("codex_desktop:browser-sidebar-runtime-message", {
			type: "browser-sidebar-runtime-comment-screenshot-ready",
			requestId: payload && payload.requestId,
		})
		.catch(() => {});
});
