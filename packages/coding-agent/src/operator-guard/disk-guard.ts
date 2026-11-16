/**
 * Segment-level command-position detector for disk-destructive and
 * snapshot/subvolume-destructive shell invocations.
 *
 * Shared by `BashTool.approval` (so `yolo` mode still prompts on UI and refuses
 * without UI when `bash.diskGuard` is enabled) and `OperatorGuardRuntime` Node 4.
 */
import * as path from "node:path";
import { tokenizeShellSegments } from "../tools/shell-tokenize";

export interface DiskOrSnapshotMatch {
	readonly matched: true;
	readonly category: "disk" | "snapshot";
	readonly reason: string;
	readonly segment: string;
}

export type DiskOrSnapshotCheckResult = DiskOrSnapshotMatch | { readonly matched: false };

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const BLOCK_DEVICE_REDIRECT_RE =
	/(?:^|[^0-9&])>{1,2}\|?\s*["']?\/dev\/(?:sd[a-z]\w*|nvme\d+\w*|vd[a-z]\w*|xvd[a-z]\w*|mmcblk\d+\w*|mapper\/[^\s"';&|)]+|dm-\d+|md\d+|loop\d+)\b/iu;

const SAFE_PSEUDO_SINKS: Record<string, true> = {
	"/dev/null": true,
	"/dev/zero": true,
	"/dev/full": true,
	"/dev/stdout": true,
	"/dev/stderr": true,
	"/dev/tty": true,
};

function isSafeDeviceTarget(target: string): boolean {
	const cleaned = target.replace(/^["']|["']$/gu, "");
	if (SAFE_PSEUDO_SINKS[cleaned] === true) return true;
	if (/^\/dev\/fd\/\d+$/u.test(cleaned)) return true;
	return false;
}

const SUDO_VALUE_FLAGS: Record<string, true> = {
	"-u": true,
	"--user": true,
	"-g": true,
	"--group": true,
	"-C": true,
	"--close-from": true,
	"-h": true,
	"--host": true,
	"-p": true,
	"--prompt": true,
	"-r": true,
	"--role": true,
	"-t": true,
	"--type": true,
	"-U": true,
	"--other-user": true,
};

const ENV_VALUE_FLAGS: Record<string, true> = {
	"-u": true,
	"--unset": true,
	"-C": true,
	"--chdir": true,
	"-S": true,
	"--split-string": true,
};

const NICE_VALUE_FLAGS: Record<string, true> = { "-n": true, "--adjustment": true };

const IONICE_VALUE_FLAGS: Record<string, true> = {
	"-c": true,
	"--class": true,
	"-n": true,
	"--classdata": true,
	"-p": true,
	"--pid": true,
	"-P": true,
	"--pgid": true,
	"-u": true,
	"--uid": true,
};

const TIMEOUT_VALUE_FLAGS: Record<string, true> = { "-k": true, "--kill-after": true, "-s": true, "--signal": true };
const CHRT_VALUE_FLAGS: Record<string, true> = { "-p": true, "--pid": true };

function consumeWrapperTokens(tokens: readonly string[]): readonly string[] {
	let idx = 0;
	while (idx < tokens.length) {
		const raw = tokens[idx]!;
		if (ENV_ASSIGNMENT_RE.test(raw)) {
			idx++;
			continue;
		}
		const base = path.posix.basename(raw);
		if (base === "command" || base === "builtin" || base === "nohup" || base === "time") {
			idx++;
			while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
				if (tokens[idx] === "--") {
					idx++;
					break;
				}
				idx++;
			}
			continue;
		}
		if (base === "sudo") {
			idx++;
			while (idx < tokens.length) {
				const flag = tokens[idx]!;
				if (flag === "--") {
					idx++;
					break;
				}
				if (ENV_ASSIGNMENT_RE.test(flag)) {
					idx++;
					continue;
				}
				if (!flag.startsWith("-")) break;
				if (SUDO_VALUE_FLAGS[flag] === true) {
					idx += 2;
					continue;
				}
				idx++;
			}
			continue;
		}
		if (base === "env") {
			idx++;
			while (idx < tokens.length) {
				const flag = tokens[idx]!;
				if (flag === "--") {
					idx++;
					break;
				}
				if (ENV_ASSIGNMENT_RE.test(flag)) {
					idx++;
					continue;
				}
				if (!flag.startsWith("-")) break;
				if (ENV_VALUE_FLAGS[flag] === true) {
					idx += 2;
					continue;
				}
				idx++;
			}
			continue;
		}
		if (base === "nice") {
			idx++;
			while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
				if (NICE_VALUE_FLAGS[tokens[idx]!] === true) idx += 2;
				else idx++;
			}
			continue;
		}
		if (base === "ionice") {
			idx++;
			while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
				if (IONICE_VALUE_FLAGS[tokens[idx]!] === true) idx += 2;
				else idx++;
			}
			continue;
		}
		if (base === "timeout") {
			idx++;
			while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
				if (TIMEOUT_VALUE_FLAGS[tokens[idx]!] === true) idx += 2;
				else idx++;
			}
			if (idx < tokens.length) idx++;
			continue;
		}
		if (base === "chrt") {
			idx++;
			while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
				if (CHRT_VALUE_FLAGS[tokens[idx]!] === true) idx += 2;
				else idx++;
			}
			if (idx < tokens.length && /^\d+$/u.test(tokens[idx]!)) idx++;
			continue;
		}
		if (base === "stdbuf") {
			idx++;
			while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
			continue;
		}
		break;
	}
	return tokens.slice(idx);
}

/** Extract the effective command argv (past `sudo`/`env`/`timeout`/assignments) of a shell segment. */
export function unwrapShellSegmentCommand(tokens: readonly string[]): readonly string[] {
	return consumeWrapperTokens(tokens);
}

function hasHelpOrVersionOnly(args: readonly string[]): boolean {
	return (
		args.length > 0 &&
		args.every(arg => arg === "-h" || arg === "--help" || arg === "-v" || arg === "-V" || arg === "--version")
	);
}

const PARTED_MUTATING_OPS: Record<string, true> = {
	mklabel: true,
	mktable: true,
	mkpart: true,
	rm: true,
	resizepart: true,
	name: true,
	set: true,
	toggle: true,
	disk_set: true,
	disk_toggle: true,
};

const SGDISK_MUTATING_PREFIXES = [
	"-Z",
	"--zap",
	"--zap-all",
	"-o",
	"--clear",
	"-n",
	"--new",
	"-d",
	"--delete",
	"-c",
	"--change-name",
	"-t",
	"--typecode",
	"-G",
	"--randomize-guids",
	"-R",
	"--replicate",
	"-U",
	"--disk-guid",
	"-e",
	"--move-second-header",
	"-r",
	"--transpose",
	"-s",
	"--sort",
	"-g",
	"--mbrtogpt",
	"-l",
	"--load-backup",
];

const SFDISK_READONLY_FLAGS: Record<string, true> = {
	"-l": true,
	"--list": true,
	"--list-free": true,
	"-F": true,
	"-d": true,
	"--dump": true,
	"-J": true,
	"--json": true,
	"-V": true,
	"--verify": true,
	"-s": true,
	"--show-size": true,
	"--part-uuid": true,
	"--part-label": true,
	"--part-type": true,
	"--part-attrs": true,
	"-g": true,
	"--show-geometry": true,
	"-h": true,
	"--help": true,
	"-v": true,
	"--version": true,
};

const CRYPTSETUP_DESTRUCTIVE_OPS: Record<string, true> = {
	luksformat: true,
	format: true,
	erase: true,
	lukserase: true,
	lukskillslot: true,
	luksremovekey: true,
	reencrypt: true,
	luksheaderrestore: true,
};

const NVME_DESTRUCTIVE_OPS: Record<string, true> = {
	format: true,
	sanitize: true,
	"write-zeroes": true,
	dsm: true,
	"delete-ns": true,
	reset: true,
	"subsystem-reset": true,
};

const HDPARM_DESTRUCTIVE_FLAGS = [
	"--security-erase",
	"--security-erase-enhanced",
	"--trim-sector-ranges",
	"--write-sector",
	"--make-bad-sector",
	"--dco-restore",
	"--yes-i-know-what-i-am-doing",
];

const SNAPPER_DESTRUCTIVE_OPS: Record<string, true> = {
	delete: true,
	rm: true,
	cleanup: true,
	undochange: true,
	rollback: true,
	"delete-config": true,
};

function checkUnwrappedSegment(argv: readonly string[], rawSegment: string): DiskOrSnapshotCheckResult {
	if (argv.length === 0) return { matched: false };
	const prog = path.posix.basename(argv[0]!);
	const args = argv.slice(1);
	if (hasHelpOrVersionOnly(args)) return { matched: false };

	if (
		prog === "mkfs" ||
		prog.startsWith("mkfs.") ||
		prog === "mke2fs" ||
		prog === "mkdosfs" ||
		prog === "mkntfs" ||
		prog === "mkswap" ||
		prog === "wipefs" ||
		prog === "blkdiscard"
	) {
		return {
			matched: true,
			category: "disk",
			reason: `Disk formatting/wiping command requires confirmation: ${prog}`,
			segment: rawSegment,
		};
	}

	if (prog === "badblocks" && args.some(arg => arg === "-w" || arg === "-n")) {
		return {
			matched: true,
			category: "disk",
			reason: "Destructive badblocks write/non-destructive-rw test requires confirmation",
			segment: rawSegment,
		};
	}

	if (prog === "shred" && args.some(arg => arg.startsWith("/dev/") && !isSafeDeviceTarget(arg))) {
		return {
			matched: true,
			category: "disk",
			reason: "Device shred command requires confirmation",
			segment: rawSegment,
		};
	}

	if (prog === "dd") {
		for (const arg of args) {
			if (!arg.startsWith("of=")) continue;
			const outTarget = arg.slice(3);
			if (outTarget.startsWith("/dev/") && !isSafeDeviceTarget(outTarget)) {
				return {
					matched: true,
					category: "disk",
					reason: `Direct dd write to device (${outTarget}) requires confirmation`,
					segment: rawSegment,
				};
			}
		}
	}

	if (prog === "parted") {
		const isReadOnlyList = args.includes("-l") || args.includes("--list");
		const lowered = args.map(arg => arg.toLowerCase());
		const hasMutatingOp = lowered.some(arg => PARTED_MUTATING_OPS[arg] === true);
		const positionalNonFlags = lowered.filter(arg => !arg.startsWith("-"));
		const onlyPrint =
			positionalNonFlags.length >= 2 &&
			positionalNonFlags
				.slice(1)
				.every(
					tok => tok === "print" || tok === "unit" || (/^[a-z]+$/u.test(tok) && PARTED_MUTATING_OPS[tok] !== true),
				) &&
			positionalNonFlags.includes("print");
		if (hasMutatingOp || (!isReadOnlyList && !onlyPrint && args.length > 0)) {
			return {
				matched: true,
				category: "disk",
				reason: "Partition table command `parted` requires confirmation",
				segment: rawSegment,
			};
		}
	}

	if (prog === "sgdisk") {
		const mutating = args.some(arg =>
			SGDISK_MUTATING_PREFIXES.some(
				prefix => arg === prefix || arg.startsWith(`${prefix}=`) || (prefix.length === 2 && arg.startsWith(prefix)),
			),
		);
		if (mutating) {
			return {
				matched: true,
				category: "disk",
				reason: "GPT partition modification `sgdisk` requires confirmation",
				segment: rawSegment,
			};
		}
	}

	if (prog === "sfdisk") {
		const hasReadOnlyFlag = args.some(arg => SFDISK_READONLY_FLAGS[arg] === true);
		const hasForceOrWrite = args.some(
			arg =>
				arg === "--delete" ||
				arg === "-f" ||
				arg === "--force" ||
				arg === "--wipe" ||
				arg === "--wipe-partitions" ||
				arg === "-N",
		);
		if (hasForceOrWrite || (!hasReadOnlyFlag && args.length > 0)) {
			return {
				matched: true,
				category: "disk",
				reason: "Partition modification `sfdisk` requires confirmation",
				segment: rawSegment,
			};
		}
	}

	if (prog === "fdisk" || prog === "gdisk" || prog === "cfdisk" || prog === "cgdisk") {
		const isListOnly = args.includes("-l") || args.includes("--list");
		if (!isListOnly && args.length > 0) {
			return {
				matched: true,
				category: "disk",
				reason: `Interactive partition editor \`${prog}\` requires confirmation`,
				segment: rawSegment,
			};
		}
	}

	if (prog === "nvme") {
		const sub = args.find(arg => !arg.startsWith("-"))?.toLowerCase();
		if (sub && NVME_DESTRUCTIVE_OPS[sub] === true) {
			return {
				matched: true,
				category: "disk",
				reason: `Destructive NVMe operation \`nvme ${sub}\` requires confirmation`,
				segment: rawSegment,
			};
		}
	}

	if (prog === "hdparm") {
		if (args.some(arg => HDPARM_DESTRUCTIVE_FLAGS.some(flag => arg === flag || arg.startsWith(`${flag}=`)))) {
			return {
				matched: true,
				category: "disk",
				reason: "Destructive `hdparm` flag requires confirmation",
				segment: rawSegment,
			};
		}
	}

	if (prog === "cryptsetup") {
		const sub = args.find(arg => !arg.startsWith("-"))?.toLowerCase();
		if (sub && CRYPTSETUP_DESTRUCTIVE_OPS[sub] === true) {
			return {
				matched: true,
				category: "disk",
				reason: `Destructive LUKS operation \`cryptsetup ${sub}\` requires confirmation`,
				segment: rawSegment,
			};
		}
	}

	if (prog === "pvremove" || prog === "vgremove" || prog === "lvremove") {
		return {
			matched: true,
			category: "disk",
			reason: `LVM removal command \`${prog}\` requires confirmation`,
			segment: rawSegment,
		};
	}

	if (prog === "mdadm" && args.some(arg => arg === "--zero-superblock" || arg === "--remove" || arg === "--stop")) {
		return {
			matched: true,
			category: "disk",
			reason: "Destructive `mdadm` operation requires confirmation",
			segment: rawSegment,
		};
	}

	if (prog === "dmsetup") {
		const sub = args.find(arg => !arg.startsWith("-"))?.toLowerCase();
		if (
			sub &&
			(sub === "suspend" ||
				sub === "load" ||
				sub === "reload" ||
				sub === "remove" ||
				sub === "remove_all" ||
				sub === "wipe_table")
		) {
			return {
				matched: true,
				category: "disk",
				reason: `Device-mapper table/suspend command \`dmsetup ${sub}\` requires confirmation`,
				segment: rawSegment,
			};
		}
	}

	if (prog === "btrfs") {
		const positionals = args.filter(arg => !arg.startsWith("-")).map(arg => arg.toLowerCase());
		if (
			positionals.length >= 2 &&
			(positionals[0] === "subvolume" || positionals[0] === "subvol" || positionals[0] === "sub") &&
			(positionals[1] === "delete" || positionals[1] === "del")
		) {
			return {
				matched: true,
				category: "snapshot",
				reason: "Btrfs subvolume/snapshot deletion requires confirmation",
				segment: rawSegment,
			};
		}
		if (positionals.length >= 2 && positionals[0] === "filesystem" && positionals[1] === "defragment") {
			return {
				matched: true,
				category: "disk",
				reason: "Btrfs filesystem defragment on snapshot-backed volumes requires confirmation",
				segment: rawSegment,
			};
		}
	}

	if (prog === "snapper") {
		let i = 0;
		while (i < args.length) {
			const tok = args[i]!;
			if (tok === "-c" || tok === "--config" || tok === "-r" || tok === "--root") {
				i += 2;
				continue;
			}
			if (tok.startsWith("-")) {
				i++;
				continue;
			}
			const sub = tok.toLowerCase();
			if (SNAPPER_DESTRUCTIVE_OPS[sub] === true) {
				return {
					matched: true,
					category: "snapshot",
					reason: `Snapper snapshot mutation \`snapper ${sub}\` requires confirmation`,
					segment: rawSegment,
				};
			}
			break;
		}
	}

	if (prog === "zfs") {
		const sub = args.find(arg => !arg.startsWith("-"))?.toLowerCase();
		if (sub === "destroy" || sub === "rollback") {
			return {
				matched: true,
				category: "snapshot",
				reason: `ZFS dataset/snapshot \`zfs ${sub}\` requires confirmation`,
				segment: rawSegment,
			};
		}
	}

	if (prog === "zpool") {
		const sub = args.find(arg => !arg.startsWith("-"))?.toLowerCase();
		if (sub === "destroy" || sub === "labelclear") {
			return {
				matched: true,
				category: "disk",
				reason: `ZFS pool \`zpool ${sub}\` requires confirmation`,
				segment: rawSegment,
			};
		}
	}

	return { matched: false };
}

/**
 * Inspect every shell segment at command position plus direct block-device
 * redirections. Safe against mentions inside `echo`, `grep`, comments, or arguments.
 */
export function matchDiskOrSnapshotCommand(command: string): DiskOrSnapshotCheckResult {
	if (!command || !command.trim()) return { matched: false };

	const segments = tokenizeShellSegments(command);
	for (const segTokens of segments) {
		if (segTokens.length === 0) continue;
		const rawSegment = segTokens.join(" ");
		const unwrapped = unwrapShellSegmentCommand(segTokens);
		const check = checkUnwrappedSegment(unwrapped, rawSegment);
		if (check.matched) return check;
	}

	if (BLOCK_DEVICE_REDIRECT_RE.test(command)) {
		for (const segTokens of segments) {
			const joined = segTokens.join(" ");
			if (BLOCK_DEVICE_REDIRECT_RE.test(joined)) {
				return {
					matched: true,
					category: "disk",
					reason: "Direct output redirection to block device requires confirmation",
					segment: joined,
				};
			}
		}
	}

	return { matched: false };
}
