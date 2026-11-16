import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

// The parent chooses baseline/candidate loader source at runtime. Neither path
// imports native/index.js or calls loadNative; payloads are tiny fake bytes.
const { extractEmbeddedAddons } = await import(workerData.loaderPath);
const gate = new Int32Array(workerData.gate);
const role: number = workerData.role;
const originalWrite = fs.writeFileSync;
const originalNow = Date.now;
Date.now = () => 1;

function pause() {
	parentPort!.postMessage({ stage: "paused", role, pid: process.pid });
	if (Atomics.wait(gate, role - 1, 0, 10_000) === "timed-out") {
		throw new Error(`writer ${role} barrier timed out`);
	}
}

const writes = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
	if (role === 1) {
		originalWrite(...args);
		pause(); // Full temporary file exists, but the loader has not renamed it.
		return;
	}
	const [filename, data] = args;
	if (typeof filename !== "string" || !(data instanceof Uint8Array)) {
		throw new Error("unexpected extraction write shape");
	}
	const bytes = Buffer.from(data);
	const split = Math.floor(bytes.length / 2);
	const fd = fs.openSync(filename, "w", 0o755); // Real truncate of the actual temporary inode.
	try {
		fs.writeSync(fd, bytes, 0, split, 0);
		pause(); // Writer 1 is released while this temporary file is only half written.
		fs.writeSync(fd, bytes, split, bytes.length - split, split);
	} finally {
		fs.closeSync(fd);
	}
});

try {
	extractEmbeddedAddons({ files: workerData.files, targetDir: workerData.targetDir });
	parentPort!.postMessage({ stage: "done", role, pid: process.pid });
} catch (error) {
	parentPort!.postMessage({ stage: "done", role, pid: process.pid, error: String(error) });
} finally {
	writes.mockRestore();
	Date.now = originalNow;
	parentPort!.close();
}
