/** Desktop entry for the Council section: binds CouncilRoot to the Electron transport. */
import type React from "react";
import { useEffect, useState } from "react";
import { CouncilRoot } from "./CouncilRoot";
import { ElectronCouncilClient, getCouncilHost } from "./electron-client";
import { detectLocale, makeTranslator } from "./i18n";

/** Council is served only over the Electron preload bridge; the loopback HTTP bridge never exposes it. */
export function CouncilSection({ style }: { style?: React.CSSProperties }): React.JSX.Element {
	const [client] = useState(() => {
		const host = getCouncilHost();
		return host ? new ElectronCouncilClient(host) : null;
	});
	return (
		<div style={{ display: "flex", ...style }} data-testid="council-section">
			{client ? (
				<CouncilRoot client={client} />
			) : (
				<div
					style={{ margin: "auto", padding: 32, textAlign: "center", color: "var(--color-text-secondary, #aaa)" }}
				>
					{makeTranslator(detectLocale("auto", navigator.language))("common.desktopOnly")}
				</div>
			)}
		</div>
	);
}

/**
 * `omp-desktop --council` (from `omp council open` or the bar indicator) asks the app to show the Council section:
 * once on mount for a first launch, then for every later launch forwarded by the single-instance lock.
 */
export function useCouncilOpenRequests(onOpen: () => void): void {
	useEffect(() => {
		const host = getCouncilHost();
		if (!host || host.role !== "main") return;
		let alive = true;
		void host.invoke("take-open-request").then(res => {
			const request = res.ok ? res.result : null;
			if (alive && request && typeof request === "object" && "council" in request && request.council === true)
				onOpen();
		});
		const off = host.on("open-section", onOpen);
		return () => {
			alive = false;
			off();
		};
	}, [onOpen]);
}

export default CouncilSection;
