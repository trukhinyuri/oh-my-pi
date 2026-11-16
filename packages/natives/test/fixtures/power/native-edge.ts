import assert from "node:assert/strict";
const [addon, scenario] = process.argv.slice(2);
const { PowerAssertion } = require(addon!);
if (scenario === "shutdown-pending") {
	const before = performance.now();
	void PowerAssertion.start({ idle: true, display: true, reason: "shutdown before handoff" }).catch(() => {});
	assert.ok(performance.now() - before < 100);
	console.log("dispatched");
	// Only this disposable child exits; its host bus address is a private fixture.
	setTimeout(() => process.exit(0), 20);
} else if (scenario === "natural-pending") {
	// No forced exit, interval, or top-level await: queued work must retain
	// the environment through acquisition/release, then allow natural exit.
	void PowerAssertion.start({ idle: true, display: true, reason: "natural pending work" })
		.then(async (handle: { stop(): Promise<void> }) => {
			await handle.stop();
			console.log("natural-pending:released");
		})
		.catch((error: unknown) => {
			console.error(error);
			process.exitCode = 1;
		});
} else {
	let ticks = 0;
	const heartbeat = setInterval(() => ticks++, 10);
	const before = performance.now();
	let error: string | undefined;
	try {
		const assertion = await PowerAssertion.start({ idle: true, reason: scenario });
		await assertion.stop();
	} catch (e) {
		error = String(e);
	}
	clearInterval(heartbeat);
	const elapsedMs = performance.now() - before;
	assert.ok(error, "unavailable/unresponsive private bus must reject");
	assert.ok(elapsedMs < 6000, "connection/authentication must have a deadline");
	if (scenario === "missing-bus") assert.match(error, /PowerBackendUnavailable:/);
	if (scenario === "silent-auth") {
		assert.ok(ticks > 0);
		assert.match(error, /timed out/i);
	}
	console.log(JSON.stringify({ scenario, ticks, elapsedMs, error }));
}
