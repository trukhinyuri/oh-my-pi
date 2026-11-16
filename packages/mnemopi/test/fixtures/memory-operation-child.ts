import { Mnemopi } from "../../src/core/memory";
const path = process.argv[2];
const memory = new Mnemopi({ dbPath: path, sessionId: "bank", embeddings: false, llm: false, reconcile: false });
let clock = 0;
Object.defineProperty(performance, "now", { configurable: true, value: () => (clock += 9) });
let released = false;
const gate = Promise.withResolvers<void>();
Bun.sleep = (async () => {
	if (!released) {
		console.log("preparing");
		await gate.promise;
	}
}) as typeof Bun.sleep;
void (async () => {
	for await (const _chunk of Bun.stdin.stream()) {
		released = true;
		gate.resolve();
		break;
	}
})();
try {
	const result = await memory.sleep();
	console.log(JSON.stringify({ done: result }));
} finally {
	memory.close();
}
