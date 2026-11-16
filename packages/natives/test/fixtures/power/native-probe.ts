import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
const [addonPath, mode] = process.argv.slice(2);
const { PowerAssertion } = require(addonPath!);
const control = async (method: string, ...args: string[]) => {
	const p = Bun.spawn(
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
	const text = await new Response(p.stdout).text();
	assert.equal(await p.exited, 0, await new Response(p.stderr).text());
	return text;
};
const stats = async (): Promise<Record<string, number>> => {
	const tuple = (await control("Stats")).trim();
	assert.ok(tuple.startsWith("('") && tuple.endsWith("',)"), tuple);
	return JSON.parse(tuple.slice(2, -3));
};
const results: unknown[] = [];
const unhandled: unknown[] = [];
process.on("unhandledRejection", error => unhandled.push(String(error)));
for (const display of [false, true]) {
	for (let sample = 0; sample < 3; sample++) {
		await control("Configure", "ok", "120");
		let ticks = 0;
		const timer = setInterval(() => ticks++, 5);
		const begin = performance.now();
		const pending = PowerAssertion.start({ idle: true, display, reason: "isolated F099 probe" });
		const callMs = performance.now() - begin;
		const promise = pending instanceof Promise;
		const handle = await pending;
		const acquireMs = performance.now() - begin;
		const acquireTicks = ticks;
		ticks = 0;
		const releaseBegin = performance.now();
		const released = handle.stop();
		const releaseCallMs = performance.now() - releaseBegin;
		await released;
		const releaseMs = performance.now() - releaseBegin;
		const releaseTicks = ticks;
		await handle.stop();
		clearInterval(timer);
		results.push({
			display,
			sample,
			promise,
			callMs,
			acquireMs,
			acquireTicks,
			releaseCallMs,
			releaseMs,
			releaseTicks,
		});
		if (mode === "candidate") {
			assert.equal(promise, true);
			assert.ok(acquireTicks > 0, "JS timers must run during delayed native acquisition");
			assert.ok(callMs < 100 && releaseCallMs < 100, "native dispatch must not wait for D-Bus");
			if (display) assert.ok(releaseTicks > 0, "JS timers must run during delayed UnInhibit");
		} else {
			assert.equal(promise, false);
			assert.equal(acquireTicks, 0);
			assert.ok(callMs >= 100);
		}
	}
}
if (mode === "candidate") {
	for (const condition of ["login-error", "login-hang", "display-hang", "release-hang"]) {
		await control("Configure", condition, "20");
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		const begin = performance.now();
		let error: string | undefined;
		try {
			const h = await PowerAssertion.start({ idle: true, display: true, reason: condition });
			await Promise.all([h.stop(), h.stop()]);
		} catch (e) {
			error = String(e);
		}
		clearInterval(timer);
		const elapsedMs = performance.now() - begin;
		assert.ok(elapsedMs < 12_000, "bounded native operation must settle");
		if (condition.startsWith("login-")) assert.ok(error, "login1 failure must reject");
		else assert.equal(error, undefined, "display failure preserves login1-only success");
		if (condition.endsWith("hang")) assert.ok(ticks > 0);
		const remaining = await stats();
		assert.equal(remaining.activeFds, 0);
		assert.equal(remaining.activeCookies, 0, "timeout must release even an unacknowledged cookie");
		results.push({ condition, elapsedMs, ticks, error });
	}
	await control("Configure", "ok", "20");
	const first = await PowerAssertion.start({ idle: true, display: true });
	const second = await PowerAssertion.start({ idle: true, display: true });
	await first.stop();
	const oneHeld = await stats();
	assert.equal(oneHeld.activeFds, 1);
	assert.equal(oneHeld.activeCookies, 1, "one release must not disconnect another assertion");
	await second.stop();
	results.push({ case: "independent live assertions", oneHeld });
	// Caller drops the pending Promise entirely, so JS never adopts the handle.
	void PowerAssertion.start({ idle: true, display: true, reason: "abandoned handoff" }).catch((error: unknown) =>
		unhandled.push(String(error)),
	);
	await sleep(100);
	Bun.gc(true);
	await sleep(100);
	const abandoned = await stats();
	assert.equal(abandoned.activeFds, 0);
	assert.equal(abandoned.activeCookies, 0);
	results.push({ case: "abandoned acquisition handoff", abandoned });
}
// Finalizer cleanup is an independent boundary: no explicit stop, and no
// process-exit credit. Observe resource release while this child is still alive.
await control("Configure", "ok", "120");
await (async () => {
	await PowerAssertion.start({ idle: true, display: true, reason: "GC release" });
})();
await sleep(0);
let previous = performance.now(),
	maximumGap = 0;
const heartbeat = setInterval(() => {
	const now = performance.now();
	maximumGap = Math.max(maximumGap, now - previous);
	previous = now;
}, 5);
const gcBegin = performance.now();
Bun.gc(true);
const gcCallMs = performance.now() - gcBegin;
await sleep(200);
clearInterval(heartbeat);
const afterGc = await stats();
assert.equal(afterGc.activeFds, 0, "GC must close login1 descriptor before process exit");
assert.equal(afterGc.activeCookies, 0, "GC must release ScreenSaver cookie before process exit");
assert.equal(afterGc.acquired, afterGc.released);
assert.equal(afterGc.displayAcquired, afterGc.displayReleased + afterGc.displayDisconnectReleased);
results.push({ case: "GC/finalizer", gcCallMs, maximumGap, afterGc });
if (mode === "candidate") {
	assert.ok(gcCallMs < 100 && maximumGap < 100, "GC must not perform synchronous D-Bus RPC");
}
await sleep(50);
assert.deepEqual(unhandled, []);
console.log(JSON.stringify({ mode, results, unhandled }, null, 2));
