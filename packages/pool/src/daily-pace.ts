import { WEEKLY_WINDOW_MS } from "@agent-smith/config";
import { TIME_CONSTANTS } from "@agent-smith/core";

const WINDOW_DAYS = 7;

/** The day of the weekly window ending at `resetAt` that `at` falls in, from 1. */
function windowDay(resetAt: number, at: number): number {
	const windowStart = resetAt - WEEKLY_WINDOW_MS;
	return Math.max(1, Math.floor((at - windowStart) / TIME_CONSTANTS.DAY) + 1);
}

/**
 * A daily-paced seat's ceiling on the weekly window ending at `resetAt`: day n
 * of the window allows n sevenths of it, so the days left unused carry over.
 */
export function dailyPaceCeiling(resetAt: number, now: number): number {
	return Math.min(1, windowDay(resetAt, now) / WINDOW_DAYS);
}

/**
 * The first day step of the window whose pace allows more than `used`, or
 * null when none comes before the window resets.
 */
export function dailyPaceLiftsAt(
	resetAt: number,
	used: number,
	now: number,
): number | null {
	const windowStart = resetAt - WEEKLY_WINDOW_MS;
	for (let day = windowDay(resetAt, now) + 1; day <= WINDOW_DAYS; day++) {
		if (day / WINDOW_DAYS > used)
			return windowStart + (day - 1) * TIME_CONSTANTS.DAY;
	}
	return null;
}
