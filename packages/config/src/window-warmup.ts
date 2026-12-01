import { isRecord } from "@agent-smith/types";
import {
	isTimeZone,
	LOCAL_TIME,
	localTimeOfDayMs,
	wallClock,
	zonedInstant,
} from "./zoned-time";

/** When idle pooled seats get their five-hour window started; off unless an operator turns it on. */
export interface WindowWarmupConfig {
	enabled: boolean;
	times: string[];
	timeZone: string;
	weekdaysOnly: boolean;
	model: string | null;
}

export type WindowWarmupFileConfig = {
	enabled?: boolean;
	times?: string[];
	time_zone?: string;
	weekdays_only?: boolean;
	model?: string;
};

export const WINDOW_WARMUP_DEFAULTS: WindowWarmupConfig = {
	enabled: false,
	times: ["06:00"],
	timeZone: "Europe/Paris",
	weekdaysOnly: true,
	model: null,
};

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const MAX_TIMES = 24;
const SATURDAY = 6;
const SUNDAY = 0;

function isLocalTimes(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.length <= MAX_TIMES &&
		value.every((time) => typeof time === "string" && LOCAL_TIME.test(time))
	);
}

/** One invalid or unknown field drops the whole schedule, so it stays off rather than half-applied. */
export function sanitizeWindowWarmup(
	value: unknown,
): WindowWarmupFileConfig | undefined {
	if (!isRecord(value)) return undefined;
	const result: WindowWarmupFileConfig = {};
	if (typeof value.enabled === "boolean") result.enabled = value.enabled;
	if (isLocalTimes(value.times)) result.times = [...new Set(value.times)];
	if (isTimeZone(value.time_zone)) result.time_zone = value.time_zone;
	if (typeof value.weekdays_only === "boolean") {
		result.weekdays_only = value.weekdays_only;
	}
	if (typeof value.model === "string" && MODEL_NAME.test(value.model)) {
		result.model = value.model;
	}
	return Object.keys(value).every((key) => key in result) ? result : undefined;
}

export function windowWarmupConfig(
	file: WindowWarmupFileConfig | undefined,
): WindowWarmupConfig {
	return {
		enabled: file?.enabled ?? WINDOW_WARMUP_DEFAULTS.enabled,
		times: [...(file?.times ?? WINDOW_WARMUP_DEFAULTS.times)],
		timeZone: file?.time_zone ?? WINDOW_WARMUP_DEFAULTS.timeZone,
		weekdaysOnly: file?.weekdays_only ?? WINDOW_WARMUP_DEFAULTS.weekdaysOnly,
		model: file?.model ?? WINDOW_WARMUP_DEFAULTS.model,
	};
}

export function windowWarmupFileConfig(
	config: WindowWarmupConfig,
): WindowWarmupFileConfig {
	return {
		enabled: config.enabled,
		times: [...config.times],
		time_zone: config.timeZone,
		weekdays_only: config.weekdaysOnly,
		...(config.model && { model: config.model }),
	};
}

/** The first configured local time strictly after `after`, or null while warm-up is off. */
export function nextWindowWarmupAt(
	routing: { enabled: boolean; windowWarmup: WindowWarmupConfig },
	after: number,
): number | null {
	const warmup = routing.windowWarmup;
	if (!routing.enabled || !warmup.enabled) return null;
	const today = wallClock(after, warmup.timeZone);
	for (let offset = 0; offset < 8; offset++) {
		const day = Date.UTC(today.year, today.month - 1, today.day + offset);
		const weekday = new Date(day).getUTCDay();
		if (warmup.weekdaysOnly && (weekday === SATURDAY || weekday === SUNDAY)) {
			continue;
		}
		const instants = warmup.times
			.map((time) =>
				zonedInstant(day + localTimeOfDayMs(time), warmup.timeZone),
			)
			.filter((at) => at > after);
		if (instants.length > 0) return Math.min(...instants);
	}
	return null;
}
