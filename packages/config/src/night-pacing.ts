import { TIME_CONSTANTS } from "@agent-smith/core";
import { isFiniteNumber, isRecord } from "@agent-smith/types";
import {
	isTimeZone,
	LOCAL_TIME,
	localTimeOfDayMs,
	wallClock,
	zonedInstant,
} from "./zoned-time";

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
export const WEEKLY_WINDOW_MS = 7 * TIME_CONSTANTS.DAY;

type LocalHours = { start: string; end: string };

/**
 * A caller's night policy for weekly seat windows: at night it may use a seat
 * only while the seat's weekly use stays a margin behind the working time
 * elapsed in that window, or all of it when the window resets before
 * `useUpBefore` on the morning the night ends.
 */
export interface NightPacingSettings {
	timeZone: string;
	workingDays: string[];
	workingHours: LocalHours;
	nightHours: LocalHours;
	marginWorkingDays: number;
	useUpBefore: string;
}

export type NightPacingFileConfig = {
	time_zone?: string;
	working_days?: string[];
	working_hours?: LocalHours;
	night_hours?: LocalHours;
	margin_working_days?: number;
	use_up_before?: string;
};

export const NIGHT_PACING_DEFAULTS: NightPacingSettings = {
	timeZone: "Europe/Paris",
	workingDays: ["mon", "tue", "wed", "thu", "fri"],
	workingHours: { start: "07:00", end: "21:00" },
	nightHours: { start: "21:00", end: "07:00" },
	marginWorkingDays: 1,
	useUpBefore: "10:00",
};

const NIGHT_PACING_FIELDS = new Set([
	"time_zone",
	"working_days",
	"working_hours",
	"night_hours",
	"margin_working_days",
	"use_up_before",
]);

function localHours(value: unknown): LocalHours | undefined {
	if (
		!isRecord(value) ||
		Object.keys(value).length !== 2 ||
		typeof value.start !== "string" ||
		typeof value.end !== "string" ||
		!LOCAL_TIME.test(value.start) ||
		!LOCAL_TIME.test(value.end) ||
		value.start === value.end
	) {
		return undefined;
	}
	return { start: value.start, end: value.end };
}

function isWorkingDays(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		new Set(value).size === value.length &&
		value.every((day) => typeof day === "string" && WEEKDAYS.includes(day))
	);
}

/** One unknown or invalid field drops the whole policy, so no caller runs on a half-read one. */
export function sanitizeNightPacing(
	value: unknown,
): NightPacingFileConfig | undefined {
	if (
		!isRecord(value) ||
		Object.keys(value).some((key) => !NIGHT_PACING_FIELDS.has(key))
	) {
		return undefined;
	}
	const result: NightPacingFileConfig = {};
	if (value.time_zone !== undefined) {
		if (!isTimeZone(value.time_zone)) return undefined;
		result.time_zone = value.time_zone;
	}
	if (value.working_days !== undefined) {
		if (!isWorkingDays(value.working_days)) return undefined;
		result.working_days = [...value.working_days];
	}
	if (value.working_hours !== undefined) {
		const hours = localHours(value.working_hours);
		if (!hours || hours.start > hours.end) return undefined;
		result.working_hours = hours;
	}
	if (value.night_hours !== undefined) {
		const hours = localHours(value.night_hours);
		if (!hours) return undefined;
		result.night_hours = hours;
	}
	if (value.margin_working_days !== undefined) {
		if (
			!isFiniteNumber(value.margin_working_days) ||
			value.margin_working_days < 0 ||
			value.margin_working_days > 7
		) {
			return undefined;
		}
		result.margin_working_days = value.margin_working_days;
	}
	if (value.use_up_before !== undefined) {
		if (
			typeof value.use_up_before !== "string" ||
			!LOCAL_TIME.test(value.use_up_before)
		) {
			return undefined;
		}
		result.use_up_before = value.use_up_before;
	}
	return result;
}

export function nightPacingSettings(
	file: NightPacingFileConfig,
): NightPacingSettings {
	return {
		timeZone: file.time_zone ?? NIGHT_PACING_DEFAULTS.timeZone,
		workingDays: [...(file.working_days ?? NIGHT_PACING_DEFAULTS.workingDays)],
		workingHours: {
			...(file.working_hours ?? NIGHT_PACING_DEFAULTS.workingHours),
		},
		nightHours: { ...(file.night_hours ?? NIGHT_PACING_DEFAULTS.nightHours) },
		marginWorkingDays:
			file.margin_working_days ?? NIGHT_PACING_DEFAULTS.marginWorkingDays,
		useUpBefore: file.use_up_before ?? NIGHT_PACING_DEFAULTS.useUpBefore,
	};
}

function localDay(at: number, timeZone: string) {
	const wall = wallClock(at, timeZone);
	return {
		day: Date.UTC(wall.year, wall.month - 1, wall.day),
		timeOfDay:
			wall.hour * TIME_CONSTANTS.HOUR +
			wall.minute * TIME_CONSTANTS.MINUTE +
			wall.second * 1_000,
	};
}

/** When the night holding `now` ends, or null by day; night hours may wrap past midnight. */
export function nightEndAt(
	pacing: NightPacingSettings,
	now: number,
): number | null {
	const { day, timeOfDay } = localDay(now, pacing.timeZone);
	const start = localTimeOfDayMs(pacing.nightHours.start);
	const end = localTimeOfDayMs(pacing.nightHours.end);
	const wraps = start > end;
	const night = wraps
		? timeOfDay >= start || timeOfDay < end
		: timeOfDay >= start && timeOfDay < end;
	if (!night) return null;
	const endDay = wraps && timeOfDay >= start ? day + TIME_CONSTANTS.DAY : day;
	return zonedInstant(endDay + end, pacing.timeZone);
}

function workingMsBetween(
	pacing: NightPacingSettings,
	from: number,
	to: number,
): number {
	const start = localTimeOfDayMs(pacing.workingHours.start);
	const end = localTimeOfDayMs(pacing.workingHours.end);
	let total = 0;
	for (
		let day = localDay(from, pacing.timeZone).day - TIME_CONSTANTS.DAY;
		zonedInstant(day + start, pacing.timeZone) < to;
		day += TIME_CONSTANTS.DAY
	) {
		if (!pacing.workingDays.includes(WEEKDAYS[new Date(day).getUTCDay()] ?? ""))
			continue;
		const opens = zonedInstant(day + start, pacing.timeZone);
		const closes = zonedInstant(day + end, pacing.timeZone);
		total += Math.max(0, Math.min(closes, to) - Math.max(opens, from));
	}
	return total;
}

/** Whether the window resets, at night, before `useUpBefore` on the morning the night ends. */
export function expiresBeforeUseUpTime(
	pacing: NightPacingSettings,
	resetAt: number,
	now: number,
): boolean {
	const endAt = nightEndAt(pacing, now);
	if (endAt === null || resetAt <= now) return false;
	return (
		resetAt <=
		zonedInstant(
			localDay(endAt, pacing.timeZone).day +
				localTimeOfDayMs(pacing.useUpBefore),
			pacing.timeZone,
		)
	);
}

/**
 * The weekly use a paced caller may reach at night in the window ending at
 * `resetAt`: the share of the window's working time already elapsed, less a
 * margin of whole working days left to the humans. It can be negative. A
 * window whose leftover expires before `useUpBefore` may be used in full.
 */
export function nightWeeklyTarget(
	pacing: NightPacingSettings,
	resetAt: number,
	now: number,
): number {
	if (expiresBeforeUseUpTime(pacing, resetAt, now)) return 1;
	const windowStart = resetAt - WEEKLY_WINDOW_MS;
	const workingDayMs =
		localTimeOfDayMs(pacing.workingHours.end) -
		localTimeOfDayMs(pacing.workingHours.start);
	const elapsed = workingMsBetween(pacing, windowStart, Math.min(now, resetAt));
	return (
		(elapsed - pacing.marginWorkingDays * workingDayMs) /
		workingMsBetween(pacing, windowStart, resetAt)
	);
}
