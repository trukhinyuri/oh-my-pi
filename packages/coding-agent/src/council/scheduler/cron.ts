/**
 * Five-field cron (minute hour day-of-month month day-of-week) in local time:
 * `*`, lists, ranges, steps, month/day names, Sunday as 0 or 7. Day-of-month
 * and day-of-week combine with OR when both are restricted (Vixie cron).
 */

export interface CronSchedule {
	minutes: boolean[];
	hours: boolean[];
	days: boolean[];
	months: boolean[];
	weekdays: boolean[];
	domRestricted: boolean;
	dowRestricted: boolean;
}

const MONTHS: Record<string, number> = {
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	may: 5,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};
const WEEKDAYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function parseField(field: string, min: number, max: number, names?: Record<string, number>): boolean[] {
	const out: boolean[] = Array.from({ length: max + 1 }, () => false);
	const value = (token: string): number => {
		const named = names?.[token.toLowerCase()];
		const n = named ?? Number(token);
		if (!Number.isInteger(n) || n < min || n > max) throw new Error(`cron value ${token} outside ${min}-${max}`);
		return n;
	};
	for (const part of field.split(",")) {
		const [range, stepRaw] = part.split("/");
		const step = stepRaw === undefined ? 1 : Number(stepRaw);
		if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step in ${part}`);
		let lo: number;
		let hi: number;
		if (range === "*") {
			lo = min;
			hi = max;
		} else if (range.includes("-")) {
			const [a, b] = range.split("-");
			lo = value(a);
			hi = value(b);
			if (hi < lo) throw new Error(`bad cron range ${range}`);
		} else {
			lo = value(range);
			hi = stepRaw === undefined ? lo : max;
		}
		for (let v = lo; v <= hi; v += step) out[v] = true;
	}
	return out;
}

export function parseCron(expr: string): CronSchedule {
	const fields = expr.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error(`cron needs 5 fields, got ${fields.length}: "${expr}"`);
	const weekdays = parseField(fields[4], 0, 7, WEEKDAYS);
	if (weekdays[7]) weekdays[0] = true;
	return {
		minutes: parseField(fields[0], 0, 59),
		hours: parseField(fields[1], 0, 23),
		days: parseField(fields[2], 1, 31),
		months: parseField(fields[3], 1, 12, MONTHS),
		weekdays: weekdays.slice(0, 7),
		domRestricted: fields[2] !== "*",
		dowRestricted: fields[4] !== "*",
	};
}

function dayMatches(s: CronSchedule, d: Date): boolean {
	const dom = s.days[d.getDate()];
	const dow = s.weekdays[d.getDay()];
	if (s.domRestricted && s.dowRestricted) return dom || dow;
	if (s.domRestricted) return dom;
	if (s.dowRestricted) return dow;
	return true;
}

/** First matching minute strictly after `after` (searches up to ~4 years). */
export function nextCronTime(s: CronSchedule, after: Date): Date | null {
	const t = new Date(after.getTime());
	t.setSeconds(0, 0);
	t.setMinutes(t.getMinutes() + 1);
	const limit = after.getTime() + 4 * 366 * 86_400_000;
	while (t.getTime() <= limit) {
		if (!s.months[t.getMonth() + 1]) {
			t.setMonth(t.getMonth() + 1, 1);
			t.setHours(0, 0, 0, 0);
			continue;
		}
		if (!dayMatches(s, t)) {
			t.setDate(t.getDate() + 1);
			t.setHours(0, 0, 0, 0);
			continue;
		}
		if (!s.hours[t.getHours()]) {
			t.setHours(t.getHours() + 1, 0, 0, 0);
			continue;
		}
		if (!s.minutes[t.getMinutes()]) {
			t.setMinutes(t.getMinutes() + 1, 0, 0);
			continue;
		}
		return t;
	}
	return null;
}
