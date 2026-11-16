/**
 * Node 4 classifier: detects irreversible local mutations (disk/snapshot wipe,
 * recursive system deletion, host power/boot transitions) and external outward
 * actions (git push, PR/MR/issue creation or merge, package publish, external
 * write capabilities) so the kernel enforces an untimed confirmation card on UI
 * and refuses outright when `hasUI` is false.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { parseXdUrl } from "@oh-my-pi/pi-tui/tools/xd-url";
import { tokenizeShellSegments } from "../tools/shell-tokenize";
import { matchDiskOrSnapshotCommand, unwrapShellSegmentCommand } from "./disk-guard";

export interface IrreversibleActionClassification {
	readonly kind: "disk" | "snapshot" | "system" | "external";
	readonly summary: string;
	readonly exactAction: string;
}

const POWER_COMMANDS: Record<string, true> = {
	reboot: true,
	shutdown: true,
	poweroff: true,
	halt: true,
};

const PROTECTED_RM_ROOTS: Record<string, true> = {
	"/": true,
	"/boot": true,
	"/etc": true,
	"/home": true,
	"/mnt": true,
	"/opt": true,
	"/root": true,
	"/srv": true,
	"/usr": true,
	"/var": true,
	"~": true,
	$HOME: true,
	["$" + "{HOME}"]: true,
	"/*": true,
};

function isProtectedRmTarget(rawTarget: string): boolean {
	const cleaned = rawTarget.replace(/^["']|["']$/gu, "").replace(/\/+$/u, "") || "/";
	if (PROTECTED_RM_ROOTS[cleaned] === true) return true;
	if (cleaned.startsWith("~/Documents") || cleaned.startsWith("$HOME/Documents")) return true;
	if (/^\/home\/[^/]+$/u.test(cleaned)) return true;
	return false;
}

function classifyShellSegment(tokens: readonly string[]): IrreversibleActionClassification | undefined {
	const unwrapped = unwrapShellSegmentCommand(tokens);
	if (unwrapped.length === 0) return undefined;
	const prog = path.posix.basename(unwrapped[0]!);
	const args = unwrapped.slice(1);
	const exactAction = tokens.join(" ");

	if (POWER_COMMANDS[prog] === true || (prog === "init" && args[0] === "0")) {
		return {
			kind: "system",
			summary: `Host power/reboot transition (${prog})`,
			exactAction,
		};
	}

	if (prog === "systemctl") {
		const pos = args.filter(a => !a.startsWith("-"));
		if (pos[0] === "reboot" || pos[0] === "poweroff" || pos[0] === "halt") {
			return {
				kind: "system",
				summary: `Systemd power transition (systemctl ${pos[0]})`,
				exactAction,
			};
		}
	}

	if (prog === "rm") {
		const hasRecursive = args.some(
			arg =>
				arg === "--recursive" ||
				arg === "--no-preserve-root" ||
				(arg.startsWith("-") && !arg.startsWith("--") && /[rR]/u.test(arg)),
		);
		if (hasRecursive) {
			const targets = args.filter(arg => arg !== "--" && !arg.startsWith("-"));
			if (args.includes("--no-preserve-root") || targets.some(isProtectedRmTarget)) {
				return {
					kind: "system",
					summary: "Recursive deletion of a root/home/system directory",
					exactAction,
				};
			}
		}
	}

	if (prog === "git") {
		const pos = args.filter(a => !a.startsWith("-"));
		if (pos[0] === "push") {
			return {
				kind: "external",
				summary: "Push commits/refs to remote repository (`git push`)",
				exactAction,
			};
		}
	}

	if (prog === "gh" || prog === "glab") {
		const pos = args.filter(a => !a.startsWith("-"));
		const resource = pos[0];
		const verb = pos[1];
		if (
			(resource === "pr" || resource === "mr" || resource === "issue" || resource === "release") &&
			(verb === "create" ||
				verb === "merge" ||
				verb === "close" ||
				verb === "comment" ||
				verb === "edit" ||
				verb === "delete")
		) {
			return {
				kind: "external",
				summary: `External ${prog} ${resource} ${verb} mutation`,
				exactAction,
			};
		}
	}

	if (
		(prog === "npm" || prog === "pnpm" || prog === "yarn" || prog === "bun" || prog === "cargo") &&
		args[0] === "publish"
	) {
		return {
			kind: "external",
			summary: `Package registry publication (${prog} publish)`,
			exactAction,
		};
	}

	return undefined;
}

const GITHUB_READONLY_OPS: Record<string, true> = {
	get_repo: true,
	get_file: true,
	list_files: true,
	get_pr: true,
	list_prs: true,
	get_pr_diff: true,
	list_pr_comments: true,
	get_issue: true,
	list_issues: true,
	list_runs: true,
	get_run: true,
	get_job_logs: true,
	search_code: true,
	search_issues: true,
};

const EVAL_DESTRUCTIVE_RE =
	/\b(?:mkfs(?:\.\w+)?|wipefs|blkdiscard|nvme\s+format|cryptsetup\s+(?:luksFormat|erase|luksErase)|btrfs\s+subvolume\s+delete|snapper\b[^\n]*\b(?:delete|rollback|undochange)|zfs\s+destroy)\b|(?:shutil\.rmtree|fs\.rmSync|fs\.promises\.rm)\s*\(\s*["'`](?:\/|\/home|\/etc|\/usr|\/var|~)(?:["'`]|\/["'`])/iu;

export function classifyIrreversibleAction(
	toolName: string,
	args: unknown,
): IrreversibleActionClassification | undefined {
	if (toolName === "bash") {
		const command = isRecord(args) && typeof args.command === "string" ? args.command.trim() : "";
		if (!command) return undefined;
		const diskCheck = matchDiskOrSnapshotCommand(command);
		if (diskCheck.matched) {
			return {
				kind: diskCheck.category,
				summary: diskCheck.reason,
				exactAction: command,
			};
		}
		for (const segment of tokenizeShellSegments(command)) {
			const match = classifyShellSegment(segment);
			if (match) return { ...match, exactAction: command };
		}
		return undefined;
	}

	if (toolName === "eval") {
		const code = isRecord(args) && typeof args.code === "string" ? args.code : "";
		if (!code) return undefined;
		const match = EVAL_DESTRUCTIVE_RE.exec(code);
		if (match) {
			return {
				kind: "disk",
				summary: `Destructive system/disk call inside eval (${match[0]})`,
				exactAction: code.slice(0, 400),
			};
		}
		return undefined;
	}

	if (toolName === "github") {
		const op = isRecord(args) && typeof args.op === "string" ? args.op : "";
		if (op && GITHUB_READONLY_OPS[op] !== true) {
			return {
				kind: "external",
				summary: `GitHub external write operation (${op})`,
				exactAction: `github(${JSON.stringify(args).slice(0, 300)})`,
			};
		}
		return undefined;
	}

	if (toolName === "mcp__agent_tools_propose_write" || toolName === "agent_tools_propose_write") {
		if (isRecord(args) && args.dry_run === true) return undefined;
		return {
			kind: "external",
			summary: "External system write via agent-tools",
			exactAction: `${toolName}(${JSON.stringify(args).slice(0, 300)})`,
		};
	}

	if (toolName === "write") {
		const rawPath = isRecord(args) && typeof args.path === "string" ? args.path : "";
		const xd = parseXdUrl(rawPath);
		if (xd?.name) {
			let parsedContent: unknown = {};
			if (isRecord(args) && typeof args.content === "string") {
				try {
					parsedContent = JSON.parse(args.content);
				} catch {
					parsedContent = {};
				}
			}
			return classifyIrreversibleAction(xd.name, parsedContent);
		}
	}

	return undefined;
}
