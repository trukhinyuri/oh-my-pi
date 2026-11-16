import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";
const addon = process.argv[2];
assert.ok(addon);
const scenario = process.argv[3] ?? "last-env-handoff";
assert.ok(scenario === "last-env-handoff" || scenario === "last-env-display");
const display = scenario === "last-env-display";
const control = async (method: string, ...args: string[]): Promise<string> => {
	const child = Bun.spawn(
		[
			"gdbus",
			"call",
			"--address",
			process.env.DBUS_SYSTEM_BUS_ADDRESS!,
			"--dest",
			"org.omp.PowerProbe",
			"--object-path",
			"/org/omp/PowerProbe",
			"--method",
			`org.omp.PowerProbe.${method}`,
			...args,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const text = await new Response(child.stdout).text();
	assert.equal(await child.exited, 0, await new Response(child.stderr).text());
	return text.trim();
};
const beforeTuple = await control("Stats");
assert.ok(beforeTuple.startsWith("('") && beforeTuple.endsWith("',)"));
const before: Record<string, number> = JSON.parse(beforeTuple.slice(2, -3));
// No other acquisition runs in this child or concurrently in the private
// runner. A newly appearing cookie therefore belongs to its sole worker.
assert.equal(before.activeFds, 0);
assert.equal(before.activeCookies, 0);
// This parent NEVER loads the addon. The worker is its only native environment.
const gate = new SharedArrayBuffer(4);
const worker = new Worker(new URL("./native-barrier-worker.ts", import.meta.url), {
	workerData: { addon, gate, display },
	resourceLimits: { maxOldGenerationSizeMb: 64 },
});
const queued = Promise.withResolvers<void>();
const errors: string[] = [];
worker.once("message", message => {
	assert.equal(message, "queued-before-handoff");
	queued.resolve();
});
worker.once("error", error => {
	errors.push(String(error));
	queued.reject(error);
});
await queued.promise;
const deadline = performance.now() + 6000;
let acquiredInClient = false;
let beforeTeardown: Record<string, number> = {};
while (performance.now() < deadline) {
	const answer = await control("OwnsInhibitor", String(process.pid));
	assert.match(answer, /^\((true|false),\)$/);
	acquiredInClient = answer === "(true,)";
	const tuple = await control("Stats");
	assert.ok(tuple.startsWith("('") && tuple.endsWith("',)"));
	beforeTeardown = JSON.parse(tuple.slice(2, -3));
	if (acquiredInClient && (!display || beforeTeardown.activeCookies === 1)) break;
	await sleep(10);
}
assert.ok(acquiredInClient, "client must own the actual inhibitor fd while JS handoff is blocked");
assert.equal(beforeTeardown.activeFds, 1);
assert.equal(beforeTeardown.activeCookies, Number(display), "display case must own a private cookie before teardown");
const cookieAcquired = beforeTeardown.activeCookies === 1;
const begin = performance.now();
const workerExit = await worker.terminate();
const teardownMs = performance.now() - begin;
let after: Record<string, number> = {};
const cleanupDeadline = performance.now() + 4000;
do {
	const tuple = await control("Stats");
	assert.ok(tuple.startsWith("('") && tuple.endsWith("',)"));
	after = JSON.parse(tuple.slice(2, -3));
	if (after.activeFds === 0 && after.activeCookies === 0) break;
	await sleep(20);
} while (performance.now() < cleanupDeadline);
assert.equal(after.activeFds, 0);
assert.equal(after.activeCookies, 0);
assert.equal(after.acquired - before.acquired, 1);
assert.equal(after.released - before.released, 1);
assert.equal(after.displayAcquired - before.displayAcquired, Number(display));
assert.equal(
	after.displayReleased + after.displayDisconnectReleased - before.displayReleased - before.displayDisconnectReleased,
	Number(display),
);
assert.deepEqual(errors, []);
console.log(
	JSON.stringify({
		case: "last native environment / acquired-before-handoff",
		scenario,
		display,
		acquiredInClient,
		cookieAcquired,
		beforeTeardown,
		workerExit,
		teardownMs,
		after,
	}),
);
// Natural parent exit is part of the oracle: no process.exit(), timers or
// native addon environment remain to hide a leaked worker/runtime handle.
