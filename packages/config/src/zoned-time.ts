import { TIME_CONSTANTS } from "@agent-smith/core";

export const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isTimeZone(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 64) {
		return false;
	}
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

/** Milliseconds after local midnight for an "HH:MM" time. */
export function localTimeOfDayMs(time: string): number {
	const [hour = 0, minute = 0] = time.split(":").map(Number);
	return hour * TIME_CONSTANTS.HOUR + minute * TIME_CONSTANTS.MINUTE;
}

const wallClockFormats = new Map<string, Intl.DateTimeFormat>();

function wallClockFormat(timeZone: string): Intl.DateTimeFormat {
	let format = wallClockFormats.get(timeZone);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		});
		wallClockFormats.set(timeZone, format);
	}
	return format;
}

export function wallClock(at: number, timeZone: string) {
	const parts = wallClockFormat(timeZone).formatToParts(at);
	const part = (type: Intl.DateTimeFormatPartTypes) =>
		Number(parts.find((entry) => entry.type === type)?.value);
	return {
		year: part("year"),
		month: part("month"),
		day: part("day"),
		hour: part("hour") % 24,
		minute: part("minute"),
		second: part("second"),
	};
}

function zoneOffsetMs(at: number, timeZone: string): number {
	const wall = wallClock(at, timeZone);
	return (
		Date.UTC(
			wall.year,
			wall.month - 1,
			wall.day,
			wall.hour,
			wall.minute,
			wall.second,
		) -
		Math.floor(at / 1_000) * 1_000
	);
}

/** The instant the zone's clock shows `wall` (a wall time written as UTC), with that day's own offset. */
export function zonedInstant(wall: number, timeZone: string): number {
	return wall - zoneOffsetMs(wall - zoneOffsetMs(wall, timeZone), timeZone);
}
