/**
 * Window policy for perception (spec §6, I14):
 * - `sensitive` windows (password managers, pinentry, polkit, lock screen,
 *   private browsing) are never read — no frame, no text;
 * - `company` windows (Slack, Gmail, Jira, Slite, Google Docs/Drive, Workable)
 *   may only reach local models (`localOnly`);
 * - `meeting` windows switch mic perception off unless Yuri enabled it for that call;
 * - the council GUI itself is not perceived.
 */
import type { WindowInfo } from "./desktop";

export const COUNCIL_GUI_WINDOW_CLASS = "omp-desktop";

export type WindowCategory = "sensitive" | "self" | "company" | "meeting" | "normal";

export interface WindowClassification {
	category: WindowCategory;
	/** Text from this window may reach local models only. */
	localOnly: boolean;
	reason?: string;
}

interface Rule {
	reason: string;
	cls?: RegExp;
	title?: RegExp;
}

const SENSITIVE: Rule[] = [
	{ reason: "password manager", cls: /bitwarden|keepassxc|1password|enpass|proton.?pass|vaultwarden/i },
	{ reason: "password manager", title: /bitwarden|keepassxc|1password|vaultwarden/i },
	{ reason: "pinentry", cls: /pinentry|gcr-prompter|seahorse|polkit|hyprpolkitagent|kwallet/i },
	{ reason: "lock screen", cls: /hyprlock|swaylock|gtklock/i },
	{ reason: "private browsing", title: /\b(incognito|inprivate|private browsing|приватн)/i },
	{ reason: "password field", title: /\b(password|пароль|passphrase|2fa|one-time code)\b/i },
];

const COMPANY: Rule[] = [
	{ reason: "slack", cls: /^slack$/i },
	{ reason: "slack", title: /\bslack\b/i },
	{ reason: "gmail", title: /\bgmail\b|mail\.google\.com/i },
	{ reason: "jira", title: /\bjira\b|atlassian\.net/i },
	{ reason: "slite", title: /\bslite\b/i },
	{ reason: "google docs", title: /google (docs|drive|sheets|slides)|docs\.google\.com|drive\.google\.com/i },
	{ reason: "workable", title: /\bworkable\b/i },
];

const MEETING: Rule[] = [
	{ reason: "zoom", cls: /^zoom/i },
	{ reason: "google meet", title: /\bmeet\.google\.com\b|^meet\s[-–]|google meet/i },
	{ reason: "teams", cls: /teams/i },
	{ reason: "teams", title: /microsoft teams/i },
	{ reason: "slack huddle", title: /\bhuddle\b/i },
	{ reason: "telegram call", cls: /telegram/i, title: /\b(call|звонок)\b/i },
	{ reason: "whatsapp call", title: /whatsapp.*\b(call|звонок)\b|\b(voice|video) call\b/i },
];

function matches(rule: Rule, w: Pick<WindowInfo, "class" | "title">): boolean {
	if (rule.cls && !rule.cls.test(w.class)) return false;
	if (rule.title && !rule.title.test(w.title)) return false;
	return Boolean(rule.cls || rule.title);
}

export function classifyWindow(w: Pick<WindowInfo, "class" | "title">): WindowClassification {
	if (w.class === COUNCIL_GUI_WINDOW_CLASS) return { category: "self", localOnly: true, reason: "council gui" };
	const sensitive = SENSITIVE.find(r => matches(r, w));
	if (sensitive) return { category: "sensitive", localOnly: true, reason: sensitive.reason };
	const meeting = MEETING.find(r => matches(r, w));
	if (meeting) return { category: "meeting", localOnly: true, reason: meeting.reason };
	const company = COMPANY.find(r => matches(r, w));
	if (company) return { category: "company", localOnly: true, reason: company.reason };
	return { category: "normal", localOnly: false };
}

/** Meeting guard: any mapped window that is an active call disables mic perception. */
export function activeMeeting(windows: Array<Pick<WindowInfo, "class" | "title">>): string | null {
	for (const w of windows) {
		const rule = MEETING.find(r => matches(r, w));
		if (rule) return rule.reason;
	}
	return null;
}
