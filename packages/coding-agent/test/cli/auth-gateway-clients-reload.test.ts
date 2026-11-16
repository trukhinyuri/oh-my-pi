import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { createAuthGatewayClientsReloader } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";

describe("auth-gateway serve --clients reload", () => {
	let dir = "";

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-clients-"));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("applies edits, refuses every client while the file is invalid, and recovers once it is fixed", async () => {
		const file = path.join(dir, "clients.json");
		const original = JSON.stringify({ ci: { tokenSha256: hashAuthGatewayToken("ci-token") } });
		await Bun.write(file, original);
		const applied: string[][] = [];
		const reload = createAuthGatewayClientsReloader(file, original, clients => {
			applied.push(clients.map(client => client.name));
		});

		await reload();
		expect(applied).toEqual([]);

		await Bun.write(
			file,
			JSON.stringify({
				ci: { tokenSha256: hashAuthGatewayToken("ci-token") },
				ops: { tokenSha256: hashAuthGatewayToken("ops-token") },
			}),
		);
		await reload();
		expect(applied).toEqual([["ci", "ops"]]);

		await Bun.write(file, '{ "ci": { "tokenSha256": "');
		await reload();
		await reload();
		expect(applied).toEqual([["ci", "ops"], []]);

		// The file the gateway started with is applied again after a failure.
		await Bun.write(file, original);
		await reload();
		expect(applied).toEqual([["ci", "ops"], [], ["ci"]]);
	});

	it("re-runs a queued reload when a second call arrives while the first read is in flight", async () => {
		const file = path.join(dir, "clients.json");
		const initial = JSON.stringify({ first: { tokenSha256: hashAuthGatewayToken("tok-1") } });
		await Bun.write(file, initial);

		const applied: string[][] = [];
		let triggeredSecond = false;
		const reload = createAuthGatewayClientsReloader(file, "{}", clients => {
			applied.push(clients.map(client => client.name));
			if (!triggeredSecond) {
				triggeredSecond = true;
				const updated = JSON.stringify({
					first: { tokenSha256: hashAuthGatewayToken("tok-1") },
					second: { tokenSha256: hashAuthGatewayToken("tok-2") },
				});
				fsSync.writeFileSync(file, updated, "utf8");
				void reload();
			}
		});

		await reload();
		expect(applied).toEqual([["first"], ["first", "second"]]);
	});
});
