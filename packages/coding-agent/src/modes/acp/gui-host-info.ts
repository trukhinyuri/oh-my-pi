/**
 * Detected compute-host description for the desktop GUI status panels.
 *
 * Everything here is read from the running machine (DMI product name, CPU
 * list, NVIDIA driver proc entries). Nothing is assumed about the hardware.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ComputeHostProbe {
	/** DMI product name file (Linux). */
	productNameFile?: string;
	/** NVIDIA driver per-GPU proc directory (Linux). */
	nvidiaGpusDir?: string;
	cpus?: os.CpuInfo[];
	arch?: string;
}

function readTrimmed(file: string): string {
	try {
		return fs.readFileSync(file, "utf8").replace(/\0/g, "").trim();
	} catch {
		return "";
	}
}

function isKnownModel(model: string): boolean {
	const clean = model.trim();
	return clean.length > 0 && clean.toLowerCase() !== "unknown";
}

function detectNvidiaGpus(dir: string): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(dir).sort();
	} catch {
		return [];
	}
	return entries.map(entry => {
		const info = readTrimmed(path.join(dir, entry, "information"));
		const model = /^Model:\s*(.+)$/m.exec(info)?.[1]?.trim() ?? "";
		return isKnownModel(model) ? model : "NVIDIA GPU";
	});
}

function countLabel(labels: string[]): string {
	const counts = new Map<string, number>();
	for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
	return [...counts].map(([label, n]) => (n > 1 ? `${n}× ${label}` : label)).join(" + ");
}

/**
 * One-line description of this machine's compute: product, CPUs, GPUs.
 * Example: `ProArt P16 · 20× arm64 CPU · NVIDIA GPU`.
 */
export function describeComputeHost(probe: ComputeHostProbe = {}): string {
	const product = readTrimmed(probe.productNameFile ?? "/sys/class/dmi/id/product_name");
	const cpus = probe.cpus ?? os.cpus();
	const arch = probe.arch ?? os.arch();
	const cpuModels = cpus.map(cpu => cpu.model).filter(isKnownModel);
	const cpuPart =
		cpuModels.length === cpus.length && cpus.length > 0
			? countLabel(cpuModels.map(model => model.trim()))
			: cpus.length > 0
				? `${cpus.length}× ${arch} CPU`
				: `${arch} CPU`;
	const gpus = detectNvidiaGpus(probe.nvidiaGpusDir ?? "/proc/driver/nvidia/gpus");
	const parts = [product, cpuPart, gpus.length > 0 ? countLabel(gpus) : "no GPU detected"].filter(Boolean);
	return parts.join(" · ");
}
