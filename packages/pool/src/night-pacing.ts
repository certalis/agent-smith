import type { ProviderCapacityBlock } from "@agent-smith/capacity";
import {
	expiresBeforeUseUpTime,
	type NightPacingSettings,
	nightEndAt,
	nightWeeklyTarget,
	type ProviderPoolSettings,
	WEEKLY_WINDOW_MS,
} from "@agent-smith/config";
import type { Provider } from "@agent-smith/providers";
import type { Account } from "@agent-smith/types";
import { isAllowlisted } from "./seat-router";

const FIVE_HOUR_WINDOW_MS = 5 * 60 * 60_000;
const MIN_OWN_RATE_POINTS = 5;

type Night = { pacing: NightPacingSettings; endAt: number };

type WeeklyWindow = {
	bucket: string;
	resetAt: number;
	used: number;
};

type NightWeeklyWindow = WeeklyWindow & { target: number };

export function callerNightPacing(
	pool: ProviderPoolSettings,
	callerId: string | undefined,
): NightPacingSettings | null {
	return callerId &&
		pool.enabled &&
		Object.hasOwn(pool.callerNightPacing, callerId)
		? (pool.callerNightPacing[callerId] ?? null)
		: null;
}

/** The night a paced caller is in on this pooled seat; null by day or without a policy. */
export function pacedNight(
	pool: ProviderPoolSettings,
	account: Account,
	now: number,
	callerId: string | undefined,
): Night | null {
	const pacing = callerNightPacing(pool, callerId);
	if (!pacing || !isAllowlisted(account, pool)) return null;
	const endAt = nightEndAt(pacing, now);
	return endAt === null ? null : { pacing, endAt };
}

/** Late at night, a five-hour window started now would still run when the humans start. */
function startsWindowIntoMorning(
	provider: Provider,
	account: Account,
	night: Night,
	now: number,
): boolean {
	return (
		now >= night.endAt - FIVE_HOUR_WINDOW_MS &&
		!Object.entries(account.quota_state?.windows ?? {}).some(
			([bucket, window]) =>
				provider.isFiveHourBucket(bucket) &&
				window.resetAt !== null &&
				window.resetAt > now &&
				window.resetAt <= night.endAt,
		)
	);
}

/** A weekly window whose reset passed unread rolled on by whole weeks, unused. */
function weeklyWindows(
	provider: Provider,
	account: Account,
	model: string | undefined,
	now: number,
): WeeklyWindow[] {
	return Object.entries(account.quota_state?.windows ?? {}).flatMap(
		([bucket, window]) => {
			if (
				window.resetAt === null ||
				!provider.isWeeklyBucket(bucket) ||
				!(provider.quotaBucketsFor(model)?.includes(bucket) ?? true)
			) {
				return [];
			}
			const rolled = window.resetAt <= now;
			const resetAt = rolled
				? window.resetAt +
					(Math.floor((now - window.resetAt) / WEEKLY_WINDOW_MS) + 1) *
						WEEKLY_WINDOW_MS
				: window.resetAt;
			return [
				{
					bucket,
					resetAt,
					used: rolled
						? 0
						: window.status === "rejected"
							? 1
							: (window.utilization ?? 0),
				},
			];
		},
	);
}

function nightWeeklyWindows(
	provider: Provider,
	account: Account,
	model: string | undefined,
	pacing: NightPacingSettings,
	now: number,
): NightWeeklyWindow[] {
	return weeklyWindows(provider, account, model, now).map((window) => ({
		...window,
		target: nightWeeklyTarget(pacing, window.resetAt, now),
	}));
}

/**
 * The soonest reset among the seat's weekly windows whose leftover the paced
 * caller should use up tonight, or infinity when it has none.
 */
export function useUpResetAt(
	provider: Provider,
	account: Account,
	model: string | undefined,
	pool: ProviderPoolSettings,
	now: number,
	callerId: string | undefined,
): number {
	const night = pacedNight(pool, account, now, callerId);
	if (!night) return Number.POSITIVE_INFINITY;
	return Math.min(
		...weeklyWindows(provider, account, model, now).flatMap(({ resetAt }) =>
			expiresBeforeUseUpTime(night.pacing, resetAt, now) ? [resetAt] : [],
		),
		Number.POSITIVE_INFINITY,
	);
}

/** At night a paced caller's weekly ceiling is the seat's night target, never below zero. */
export function nightPacingBlock(
	provider: Provider,
	account: Account,
	model: string | undefined,
	pool: ProviderPoolSettings,
	now: number,
	callerId: string | undefined,
): ProviderCapacityBlock | null {
	const night = pacedNight(pool, account, now, callerId);
	if (!night) return null;
	if (startsWindowIntoMorning(provider, account, night, now)) {
		return { category: "five-hour-limit", retryAt: night.endAt };
	}
	return nightWeeklyWindows(provider, account, model, night.pacing, now).some(
		(window) => window.used >= Math.max(0, window.target),
	)
		? { category: "weekly-limit", retryAt: night.endAt }
		: null;
}

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((left, right) => left - right);
	const upper = sorted[Math.floor(sorted.length / 2)] ?? 0;
	const lower = sorted[Math.ceil(sorted.length / 2) - 1] ?? 0;
	return (lower + upper) / 2;
}

type PricedHeadroom = { points: number; costPerPoint: number | null };

type CostSince = (accountId: string, since: number) => number;

/** A seat's weekly ceiling on one of its windows, from every cap but a caller's own. */
type SeatWeeklyCap = (
	account: Account,
	window: { bucket: string; resetAt: number },
) => number;

/**
 * The room left on the seat's weekly window closest to its ceiling, with the
 * seat's cost per weekly point: its recorded cost in the window over its use.
 */
function pricedHeadroom(
	provider: Provider,
	account: Account,
	model: string | undefined,
	now: number,
	costSince: CostSince,
	ceiling: (window: WeeklyWindow) => number,
): PricedHeadroom[] {
	const [binding] = weeklyWindows(provider, account, model, now)
		.map((window) => ({ ...window, ceiling: ceiling(window) }))
		.sort(
			(left, right) => left.ceiling - left.used - (right.ceiling - right.used),
		);
	if (!binding) return [];
	const usedPoints = binding.used * 100;
	return [
		{
			points: Math.max(0, binding.ceiling - binding.used) * 100,
			costPerPoint:
				usedPoints >= MIN_OWN_RATE_POINTS
					? costSince(account.id, binding.resetAt - WEEKLY_WINDOW_MS) /
						usedPoints
					: null,
		},
	];
}

function sharedSeatsHeadroom(
	provider: Provider,
	seats: Account[],
	model: string | undefined,
	pacing: NightPacingSettings,
	now: number,
	costSince: CostSince,
	weeklyCap: SeatWeeklyCap,
): PricedHeadroom[] {
	const endAt = nightEndAt(pacing, now);
	return seats.flatMap((account) =>
		endAt !== null &&
		startsWindowIntoMorning(provider, account, { pacing, endAt }, now)
			? []
			: pricedHeadroom(provider, account, model, now, costSince, (window) =>
					Math.min(
						nightWeeklyTarget(pacing, window.resetAt, now),
						weeklyCap(account, window),
					),
				),
	);
}

/**
 * What a caller may still spend on its seats, in recorded cost-equivalent:
 * `seatsCostEq` on the shared seats under its night target and each seat's
 * weekly cap, `ownSeatsCostEq` on the seats reserved to it under their own
 * caps alone, at any hour. A seat with under five points of use is priced at
 * the median of the others. Use made outside this proxy raises the use but not
 * the recorded cost, so the estimate errs low.
 */
export function callerSeatsCostEq(
	provider: Provider,
	seats: { shared: Account[]; own: Account[] },
	model: string | undefined,
	pacing: NightPacingSettings | null,
	now: number,
	costSince: CostSince,
	weeklyCap: SeatWeeklyCap,
): { seatsCostEq: number; ownSeatsCostEq: number } {
	const shared = pacing
		? sharedSeatsHeadroom(
				provider,
				seats.shared,
				model,
				pacing,
				now,
				costSince,
				weeklyCap,
			)
		: [];
	const own = seats.own.flatMap((account) =>
		pricedHeadroom(provider, account, model, now, costSince, (window) =>
			weeklyCap(account, window),
		),
	);
	const fallbackRate = median(
		[...shared, ...own].flatMap(({ costPerPoint }) =>
			costPerPoint === null ? [] : [costPerPoint],
		),
	);
	const costEq = (headrooms: PricedHeadroom[]) =>
		headrooms.reduce(
			(sum, { points, costPerPoint }) =>
				sum + points * (costPerPoint ?? fallbackRate),
			0,
		);
	return { seatsCostEq: costEq(shared), ownSeatsCostEq: costEq(own) };
}
