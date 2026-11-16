import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";

it("bounds state disposal without late retained inference and preserves sibling/new embedding leases", async () => {
	const root = TempDir.createSync("@mnemopi-bounded-owner-");
	try {
		const child = Bun.spawn(
			[process.execPath, "--smol", new URL("./fixtures/mnemopi-bounded-owner.ts", import.meta.url).pathname],
			{
				env: {
					...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MNEMOPI_"))),
					BUN_BE_BUN: "1",
					HOME: root.path(),
					XDG_CONFIG_HOME: root.path(),
					XDG_DATA_HOME: root.path(),
					XDG_CACHE_HOME: root.path(),
					PI_CODING_AGENT_DIR: root.path(),
					OMP_AGENT_DIR: root.path(),
					MNEMOPI_TEST_HOME: root.path(),
					NODE_ENV: "development",
					BUN_ENV: "development",
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		// Failure-only process deadline: fake timers cannot terminate a hung child.
		const timer = setTimeout(() => child.kill(), 5000);
		try {
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			if (exit !== 0) throw new Error(stderr || stdout);
			const report = JSON.parse(stdout);
			expect(report.pass).toBe(true);
			expect(report.unhandledRejections).toBe(0);
			expect(
				report.cases.map(
					(item: {
						hasSibling: boolean;
						abandonedCallsBeforeRecovery: number;
						survivingCalls: number;
						newLeaseRecovery: boolean;
					}) => ({
						hasSibling: item.hasSibling,
						abandoned: item.abandonedCallsBeforeRecovery,
						surviving: item.survivingCalls,
						recovered: item.newLeaseRecovery,
					}),
				),
			).toEqual([
				{ hasSibling: false, abandoned: 0, surviving: 0, recovered: true },
				{ hasSibling: true, abandoned: 0, surviving: 1, recovered: true },
			]);
		} finally {
			clearTimeout(timer);
		}
	} finally {
		await root.remove();
	}
});
