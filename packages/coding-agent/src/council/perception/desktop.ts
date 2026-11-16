/**
 * Hyprland/Wayland probes used by perception and the ComputerUseDriver:
 * `hyprctl -j` for windows/monitors and `grim -t ppm` for the focused output.
 */

export interface WindowInfo {
	address: string;
	class: string;
	title: string;
	pid: number;
	at: [number, number];
	size: [number, number];
	monitor: number;
	workspace: string;
	fullscreen: boolean;
}

export interface MonitorInfo {
	id: number;
	name: string;
	focused: boolean;
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
}

export interface DesktopProbe {
	activeWindow(): Promise<WindowInfo | null>;
	clients(): Promise<WindowInfo[]>;
	monitors(): Promise<MonitorInfo[]>;
	/** PPM bytes of one output at physical resolution (never `grim -s`: it costs 3× more). */
	captureOutput(name: string): Promise<Uint8Array>;
	/** True while a lock screen is up (no capture then). */
	locked(): Promise<boolean>;
}

async function run(cmd: string[], timeoutMs = 5_000): Promise<{ code: number; stdout: Uint8Array }> {
	const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: timeoutMs });
	const [stdout, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
	return { code, stdout: new Uint8Array(stdout) };
}

async function hyprJson<T>(what: string): Promise<T | null> {
	const { code, stdout } = await run(["hyprctl", "-j", what]);
	if (code !== 0) return null;
	try {
		return JSON.parse(new TextDecoder().decode(stdout)) as T;
	} catch {
		return null;
	}
}

interface HyprClient {
	address: string;
	class: string;
	title: string;
	pid: number;
	at: [number, number];
	size: [number, number];
	monitor: number;
	workspace: { name: string };
	fullscreen: number | boolean;
	mapped?: boolean;
}

function toWindow(c: HyprClient): WindowInfo {
	return {
		address: c.address,
		class: c.class,
		title: c.title,
		pid: c.pid,
		at: c.at,
		size: c.size,
		monitor: c.monitor,
		workspace: c.workspace?.name ?? "",
		fullscreen: Boolean(c.fullscreen),
	};
}

export const hyprlandProbe: DesktopProbe = {
	async activeWindow() {
		const c = await hyprJson<HyprClient | Record<string, never>>("activewindow");
		return c && "address" in c && typeof c.address === "string" ? toWindow(c as HyprClient) : null;
	},
	async clients() {
		const list = await hyprJson<HyprClient[]>("clients");
		return (list ?? []).filter(c => c.mapped !== false).map(toWindow);
	},
	async monitors() {
		const list = await hyprJson<
			Array<{
				id: number;
				name: string;
				focused: boolean;
				x: number;
				y: number;
				width: number;
				height: number;
				scale: number;
			}>
		>("monitors");
		return (list ?? []).map(m => ({
			id: m.id,
			name: m.name,
			focused: m.focused,
			x: m.x,
			y: m.y,
			width: m.width,
			height: m.height,
			scale: m.scale,
		}));
	},
	async captureOutput(name) {
		const { code, stdout } = await run(["grim", "-t", "ppm", "-o", name, "-"], 8_000);
		if (code !== 0 || stdout.length === 0) throw new Error(`grim failed for output ${name}`);
		return stdout;
	},
	async locked() {
		const { code } = await run(["pgrep", "-x", "hyprlock"]);
		return code === 0;
	},
};
