import { describe, expect, test, vi } from "bun:test";
import { evaluateRemoteDoctor, type RemoteDoctorProbe, runRemoteDoctor } from "../../src/remote/doctor";
import * as connectionManager from "../../src/ssh/connection-manager";

const readyProbe: RemoteDoctorProbe = {
	platformTag: "linux-x64",
	home: "/home/dev",
	ompVersion: "omp/18.20.2",
	ompWorker: true,
	syncedPath: "",
	syncedVersion: "",
	syncedWorker: false,
	git: "git version 2.47.0",
	receivePack: true,
	setsid: true,
	workRoot: "/home/dev/.omp/remote-work",
	workRootWritable: true,
	mirror: true,
	mirrorHasHead: true,
	cores: 16,
	memGb: 64,
};

const ctx = {
	hostName: "worker-1",
	destination: "dev@worker-1.example.com",
	configured: true,
	remoteEnabled: true,
	localVersion: "18.20.2",
	localPlatformTag: "linux-arm64",
	repo: { root: "/work/repo", headSha: "0123456789abcdef0123456789abcdef01234567" },
};

function check(checks: ReturnType<typeof evaluateRemoteDoctor>, id: string) {
	return checks.find(entry => entry.id === id);
}

describe("remote doctor", () => {
	test("a host with matching omp-ng, git and a warm mirror has no failures", () => {
		const checks = evaluateRemoteDoctor(readyProbe, ctx);
		expect(checks.filter(entry => entry.status !== "ok")).toEqual([]);
		expect(check(checks, "platform")?.detail).toContain("8 worker slot(s)");
	});

	test("upstream omp without the worker protocol fails and points at an already synced omp-ng build", () => {
		const checks = evaluateRemoteDoctor(
			{
				...readyProbe,
				ompVersion: "omp/18.20.2",
				ompWorker: false,
				syncedPath: "/home/dev/.omp/remote-work/bin/18.20.2/omp",
				syncedVersion: "omp/18.20.2",
				syncedWorker: true,
			},
			ctx,
		);
		const omp = check(checks, "omp");
		expect(omp?.status).toBe("fail");
		expect(omp?.fix).toBe(
			"a matching build is already synced: set remote.hosts[worker-1].command: /home/dev/.omp/remote-work/bin/18.20.2/omp",
		);
	});

	test("a version mismatch on the same platform proposes --sync-binary, on another platform a native build", () => {
		const stale = { ...readyProbe, ompVersion: "omp/18.17.0" };
		const samePlatform = check(evaluateRemoteDoctor(stale, { ...ctx, localPlatformTag: "linux-x64" }), "omp");
		expect(samePlatform?.status).toBe("fail");
		expect(samePlatform?.fix).toContain("omp remote worker-1 --sync-binary");
		const otherPlatform = check(evaluateRemoteDoctor(stale, ctx), "omp");
		expect(otherPlatform?.fix).toContain("build or install omp-ng 18.20.2 for linux-x64");
	});

	test("a cold mirror and an unconfigured host are warnings, not failures", () => {
		const checks = evaluateRemoteDoctor(
			{ ...readyProbe, mirror: false, mirrorHasHead: false },
			{ ...ctx, configured: false },
		);
		expect(check(checks, "repo-sync")?.status).toBe("warn");
		expect(check(checks, "config")?.fix).toBe(
			"add to config: remote.hosts: [{ name: worker-1, ssh: dev@worker-1.example.com }]",
		);
		expect(checks.some(entry => entry.status === "fail")).toBe(false);
	});

	test("an unreachable host yields one ssh failure with the BatchMode probe to fix it", async () => {
		const spy = vi
			.spyOn(connectionManager, "ensureConnection")
			.mockRejectedValueOnce(new Error("ssh: connect to host 203.0.113.5 port 22: No route to host"));
		try {
			const report = await runRemoteDoctor({ name: "worker-1", host: "203.0.113.5" }, ctx);
			expect(report.ok).toBe(false);
			expect(report.checks).toHaveLength(1);
			expect(report.checks[0]?.id).toBe("ssh");
			expect(report.checks[0]?.detail).toContain("No route to host");
			expect(report.checks[0]?.fix).toContain("ssh -o BatchMode=yes dev@worker-1.example.com true");
		} finally {
			spy.mockRestore();
		}
	});
});
