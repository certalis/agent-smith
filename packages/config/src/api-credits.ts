import { type Account, isFiniteNumber, isRecord } from "@agent-smith/types";
import {
	isTimeZone,
	LOCAL_TIME,
	localTimeOfDayMs,
	wallClock,
	zonedInstant,
} from "./zoned-time";

/** A monthly prepaid budget for one API-key account, renewed on a fixed local day and time. */
export interface ApiCreditSettings {
	monthlyUsd: number;
	resetDay: number;
	resetTime: string;
	timeZone: string;
}

export type ApiCreditFileConfig = {
	monthly_usd: number;
	reset_day?: number;
	reset_time?: string;
	time_zone?: string;
};

export type ApiCreditBalance = {
	monthlyUsd: number;
	spentUsd: number;
	remainingUsd: number;
	cycleStartAt: number;
	resetAt: number;
	spent: boolean;
};

const MAX_ACCOUNTS = 128;
const MAX_ACCOUNT_NAME_LENGTH = 100;
const MAX_MONTHLY_USD = 1_000_000;
const API_CREDIT_FIELDS = new Set([
	"monthly_usd",
	"reset_day",
	"reset_time",
	"time_zone",
]);

function sanitizeApiCredit(value: unknown): ApiCreditFileConfig | undefined {
	if (
		!isRecord(value) ||
		Object.keys(value).some((key) => !API_CREDIT_FIELDS.has(key)) ||
		!isFiniteNumber(value.monthly_usd) ||
		value.monthly_usd <= 0 ||
		value.monthly_usd > MAX_MONTHLY_USD
	) {
		return undefined;
	}
	const result: ApiCreditFileConfig = { monthly_usd: value.monthly_usd };
	if (value.reset_day !== undefined) {
		if (
			!isFiniteNumber(value.reset_day) ||
			!Number.isInteger(value.reset_day) ||
			value.reset_day < 1 ||
			value.reset_day > 31
		) {
			return undefined;
		}
		result.reset_day = value.reset_day;
	}
	if (value.reset_time !== undefined) {
		if (
			typeof value.reset_time !== "string" ||
			!LOCAL_TIME.test(value.reset_time)
		)
			return undefined;
		result.reset_time = value.reset_time;
	}
	if (value.time_zone !== undefined) {
		if (!isTimeZone(value.time_zone)) return undefined;
		result.time_zone = value.time_zone;
	}
	return result;
}

/** One invalid entry drops the whole map, so no account runs on a half-read budget. */
export function sanitizeApiCredits(
	value: unknown,
): Record<string, ApiCreditFileConfig> | undefined {
	if (!isRecord(value)) return undefined;
	const entries = Object.entries(value);
	if (entries.length > MAX_ACCOUNTS) return undefined;
	const result: Record<string, ApiCreditFileConfig> = {};
	for (const [name, entry] of entries) {
		const credit = sanitizeApiCredit(entry);
		if (!credit || name.length === 0 || name.length > MAX_ACCOUNT_NAME_LENGTH) {
			return undefined;
		}
		result[name] = credit;
	}
	return result;
}

export function apiCreditSettings(
	file: ApiCreditFileConfig,
): ApiCreditSettings {
	return {
		monthlyUsd: file.monthly_usd,
		resetDay: file.reset_day ?? 1,
		resetTime: file.reset_time ?? "00:00",
		timeZone: file.time_zone ?? "UTC",
	};
}

export function apiCreditFor(
	apiCredits: Record<string, Record<string, ApiCreditSettings>>,
	account: Pick<Account, "auth_method" | "name" | "provider">,
): ApiCreditSettings | undefined {
	return account.auth_method === "api_key"
		? apiCredits[account.provider]?.[account.name]
		: undefined;
}

function resetInMonth(
	settings: ApiCreditSettings,
	year: number,
	monthIndex: number,
): number {
	const first = new Date(Date.UTC(year, monthIndex, 1));
	const daysInMonth = new Date(
		Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0),
	).getUTCDate();
	return zonedInstant(
		Date.UTC(
			first.getUTCFullYear(),
			first.getUTCMonth(),
			Math.min(settings.resetDay, daysInMonth),
		) + localTimeOfDayMs(settings.resetTime),
		settings.timeZone,
	);
}

/** The credit cycle holding `now`; a reset day past the month's end falls on its last day. */
export function apiCreditCycle(
	settings: ApiCreditSettings,
	now: number,
): { startAt: number; resetAt: number } {
	const today = wallClock(now, settings.timeZone);
	const monthIndex = today.month - 1;
	const thisMonth = resetInMonth(settings, today.year, monthIndex);
	return thisMonth <= now
		? {
				startAt: thisMonth,
				resetAt: resetInMonth(settings, today.year, monthIndex + 1),
			}
		: {
				startAt: resetInMonth(settings, today.year, monthIndex - 1),
				resetAt: thisMonth,
			};
}

/**
 * Spend is the recorded list-price cost of the account's requests this cycle.
 * Once the provider refused the account for credit, it is held until the reset
 * and has nothing left, whatever the recorded spend says.
 */
export function apiCreditBalance(
	settings: ApiCreditSettings,
	account: Pick<Account, "rate_limited_until">,
	spentSince: (since: number) => number,
	now: number,
): ApiCreditBalance {
	const cycle = apiCreditCycle(settings, now);
	const spentUsd = spentSince(cycle.startAt);
	const spent =
		account.rate_limited_until !== null &&
		account.rate_limited_until >= cycle.resetAt;
	return {
		monthlyUsd: settings.monthlyUsd,
		spentUsd,
		remainingUsd: spent ? 0 : Math.max(0, settings.monthlyUsd - spentUsd),
		cycleStartAt: cycle.startAt,
		resetAt: cycle.resetAt,
		spent,
	};
}
