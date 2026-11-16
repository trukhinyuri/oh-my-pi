/**
 * `omp remote doctor [host]` — check SSH remote-worker hosts without changing them.
 */

import * as capability from "../capability";
import { type SSHHost, sshCapability } from "../capability/ssh";
import { Settings } from "../config/settings";
import {
	type RemoteDoctorReport,
	formatRemoteDoctorReport,
	resolveDoctorRepo,
	runRemoteDoctor,
} from "../remote/doctor";
import { cfgRemoteEnabled, cfgRemoteHosts, type RemoteHostSetting, remoteHostToSshTarget } from "../remote/settings";
import { closeAllConnections } from "../ssh/connection-manager";
import { resolveRemoteDevHost } from "./remote-cli";

export interface RemoteDoctorCommandArgs {
	host?: string;
	json?: boolean;
	cwd?: string;
}

function formatDestination(target: { host: string; username?: string; port?: number }): string {
	return `${target.username ? `${target.username}@` : ""}${target.host}${target.port ? `:${target.port}` : ""}`;
}

/** Run the doctor for one host, or every configured worker host, and print the reports. */
export async function runRemoteDoctorCommand(args: RemoteDoctorCommandArgs): Promise<RemoteDoctorReport[]> {
	const cwd = args.cwd ?? process.cwd();
	const settings = await Settings.loadReadOnly({ cwd });
	const sshHosts = (await capability.loadCapability<SSHHost>(sshCapability.id, { cwd })).items;
	const configured = new Map<string, RemoteHostSetting>();
	for (const entry of cfgRemoteHosts.get(settings)) {
		if (entry.enabled !== false) configured.set(entry.name.trim(), entry);
	}
	for (const sshHost of sshHosts) {
		if (sshHost.worker && !configured.has(sshHost.name)) {
			configured.set(sshHost.name, {
				name: sshHost.name,
				ssh: sshHost.name,
				slots: sshHost.slots,
				labels: sshHost.labels,
				command: sshHost.command,
			});
		}
	}

	const names = args.host ? [args.host.trim()] : [...configured.keys()];
	if (names.length === 0) {
		process.stderr.write("No remote.hosts configured. Check one host with: omp remote doctor <host>\n");
		process.exitCode = 1;
		return [];
	}

	const repo = await resolveDoctorRepo(cwd);
	const remoteEnabled = cfgRemoteEnabled.get(settings);
	const reports: RemoteDoctorReport[] = [];
	try {
		for (const name of names) {
			const setting = configured.get(name);
			const target = setting
				? remoteHostToSshTarget(setting, sshHosts)
				: await resolveRemoteDevHost(name, { cwd, settings, sshHosts });
			reports.push(
				await runRemoteDoctor(target, {
					hostName: name,
					destination: setting?.ssh ?? formatDestination(target),
					command: setting?.command,
					configured: setting !== undefined,
					configuredSlots: setting?.slots,
					remoteEnabled,
					repo,
				}),
			);
		}
	} finally {
		await closeAllConnections();
	}

	if (args.json) {
		process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
	} else {
		process.stdout.write(`${reports.map(formatRemoteDoctorReport).join("\n\n")}\n`);
	}
	if (reports.some(report => !report.ok)) process.exitCode = 1;
	return reports;
}
