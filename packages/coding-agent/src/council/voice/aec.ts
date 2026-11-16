/**
 * Echo cancellation for council audio (spec §6 Voice). The system default mic
 * is never changed: the daemon reads the echo-cancelled source by node name.
 * Preferred source: the PipeWire conf installed by `omp council install`
 * (active after the next PipeWire restart). Until then the daemon hosts the
 * same `libpipewire-module-echo-cancel` (WebRTC, monitor mode: the reference is
 * the default sink's monitor, so playback routing stays untouched) in a child
 * `pipewire -c <conf>` process for as long as it is live.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

export const AEC_SOURCE_NODE = "omp_council_aec_source";

export function echoCancelModuleBlock(): string {
	return `{   name = libpipewire-module-echo-cancel
      args = {
          library.name  = aec/libspa-aec-webrtc
          monitor.mode = true
          capture.props = {
              node.name = "omp_council_capture"
              node.passive = true
          }
          source.props = {
              node.name = "${AEC_SOURCE_NODE}"
              node.description = "Council: echo-cancelled microphone"
          }
          sink.props = {
              node.name = "omp_council_aec_sink"
              node.description = "Council: echo-cancel reference"
          }
          playback.props = {
              node.name = "omp_council_playback"
              node.passive = true
          }
      }
  }`;
}

/** Standalone PipeWire client config hosting only the echo-cancel module (like filter-chain.conf). */
export function echoCancelHostConf(): string {
	return `# omp council: runtime echo-cancel host (pipewire -c <this file>)
context.properties = { log.level = 0 }
context.spa-libs = {
    audio.convert.* = audioconvert/libspa-audioconvert
    support.*       = support/libspa-support
}
context.modules = [
    { name = libpipewire-module-rt flags = [ ifexists nofail ] }
    { name = libpipewire-module-protocol-native }
    { name = libpipewire-module-client-node }
    { name = libpipewire-module-adapter }
    ${echoCancelModuleBlock()}
]
`;
}

async function listSources(): Promise<string[]> {
	const proc = Bun.spawn(["pactl", "list", "short", "sources"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: 5_000,
	});
	const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	if (code !== 0) return [];
	return out
		.split("\n")
		.map(l => l.split("\t")[1])
		.filter((n): n is string => Boolean(n));
}

export async function sourceExists(node: string): Promise<boolean> {
	return (await listSources()).includes(node);
}

/** Child `pipewire -c` process that keeps the echo-cancel nodes alive while the daemon is live. */
export class EchoCancelHost {
	readonly #confPath: string;
	#proc: Bun.Subprocess | null = null;

	constructor(stateDir: string) {
		this.#confPath = path.join(stateDir, "echo-cancel-host.conf");
	}

	/** Ensure the echo-cancelled source exists; returns its node name or null (caller falls back, reports degraded). */
	async ensure(timeoutMs = 3_000): Promise<string | null> {
		if (await sourceExists(AEC_SOURCE_NODE)) return AEC_SOURCE_NODE;
		if (!this.#proc) {
			fs.mkdirSync(path.dirname(this.#confPath), { recursive: true, mode: 0o700 });
			fs.writeFileSync(this.#confPath, echoCancelHostConf(), { mode: 0o600 });
			try {
				this.#proc = Bun.spawn(["pipewire", "-c", this.#confPath], {
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				});
			} catch (error) {
				logger.debug("council aec: pipewire host failed to start", { error: String(error) });
				return null;
			}
		}
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (await sourceExists(AEC_SOURCE_NODE)) return AEC_SOURCE_NODE;
			await Bun.sleep(150);
		}
		this.stop();
		return null;
	}

	stop(): void {
		this.#proc?.kill();
		this.#proc = null;
	}
}
