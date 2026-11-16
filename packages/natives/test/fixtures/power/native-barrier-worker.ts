import assert from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";
const data: unknown = workerData;
assert.ok(data && typeof data === "object" && "addon" in data && "gate" in data && "display" in data);
assert.ok(typeof data.addon === "string");
assert.ok(data.gate instanceof SharedArrayBuffer);
assert.ok(typeof data.display === "boolean");
const { PowerAssertion } = require(data.addon);
void PowerAssertion.start({ idle: true, display: data.display, reason: "acquired before JS handoff" })
	.then((handle: { stop(): Promise<void> }) => handle.stop())
	.catch(() => {});
parentPort!.postMessage("queued-before-handoff");
// This is deliberately the same JS stack as dispatch: Promise settlement
// cannot adopt the handle while the parent observes the client's kernel fd.
Atomics.wait(new Int32Array(data.gate), 0, 0);
throw new Error("barrier must end by terminating this disposable environment");
