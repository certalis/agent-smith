import type {
	ProviderCapacityBlock,
	ProviderNightBudget,
	ProviderStatus,
	SeatRefusal,
} from "@agent-smith/capacity";
import {
	callerWeeklyCap,
	nightEndAt,
	type ProviderPoolSettings,
} from "@agent-smith/config";
import type { Provider } from "@agent-smith/providers";
import {
	type Account,
	type AccountProvider,
	isCurrentQuotaWindow,
	isOpenQuotaWindow,
	type QuotaWindow,
	quotaThresholdFor,
	type RequestMeta,
} from "@agent-smith/types";
import { dailyPaceCeiling, dailyPaceLiftsAt } from "../daily-pace";
import {
	callerNightPacing,
	callerSeatsCostEq,
	nightPacingBlock,
	pacedNight,
	useUpResetAt,
} from "../night-pacing";
import type { PoolContext, ResolvedPoolContext } from "../pool-context";
import { isAllowlisted, type TeamRoutingRequest } from "../seat-router";
import { soonestWeeklyReset } from "../seat-usage";
import { refreshBackoffUntil } from "./token-manager";

type EligibilityContext = Pick<ResolvedPoolContext, "runtime" | "dbOps">;
type SeatPolicyContext = {
	runtime: Pick<ResolvedPoolContext["runtime"], "quotaThreshold" | "pool">;
	dbOps: Pick<PoolContext["dbOps"], "getEnrollmentContact">;
};
type PoolStatusContext = Pick<
	ResolvedPoolContext,
	"runtime" | "dbOps" | "providerRegistry"
>;

const QUOTA_PROBE_INTERVAL_MS = 60_000;

type PoolUsageCap = {
	limit: number;
	overridesFleetThreshold: boolean;
};

export type AccountSelectionOptions = {
	allowRevalidationProbe?: boolean;
	applyTeamRouting?: boolean;
	threadAccountId?: string | null;
};

/**
 * Who a seat is judged for: the named caller, and the seat a message thread
 * binds the request to. Only that seat can continue the thread, so the
 * ceilings that spread load across the fleet do not hold it; the seat's own
 * caps, the caller's ceilings on a seat not reserved to it and the upstream's
 * full window still do.
 */
export type SeatRequester = {
	callerId?: string;
	threadAccountId?: string | null;
};

const UPSTREAM_WINDOW_LIMIT = 1;

function quotaCeiling(
	account: Account,
	bucket: string,
	fleetThreshold: number,
	maxUsage: PoolUsageCap | undefined,
): number {
	const accountThreshold =
		account.switch_threshold === null || account.switch_threshold === undefined
			? undefined
			: quotaThresholdFor(account, bucket, fleetThreshold);
	return maxUsage?.overridesFleetThreshold === true
		? Math.min(maxUsage.limit, accountThreshold ?? Number.POSITIVE_INFINITY)
		: Math.min(
				quotaThresholdFor(account, bucket, fleetThreshold),
				maxUsage?.limit ?? Number.POSITIVE_INFINITY,
			);
}

/**
 * What holds one quota window of a seat for this requester: `caps` from the
 * fleet, the pool, the caller and the seat, and the seat's daily pace apart,
 * so a hold can tell which of them lifts first.
 */
type WindowHold = {
	pooled: boolean;
	caps: number;
	dailyPace: number | undefined;
};

function windowHold(
	provider: Provider,
	account: Account,
	bucket: string,
	window: QuotaWindow,
	now: number,
	ctx: SeatPolicyContext,
	requester: SeatRequester,
): WindowHold {
	const bound = requester.threadAccountId === account.id;
	const maxUsage = pooledMaxUsage(
		provider,
		account,
		bucket,
		ctx,
		now,
		ceilingCaller(account, ctx, requester.callerId),
		bound,
	);
	return {
		pooled: maxUsage !== undefined,
		caps: quotaCeiling(
			account,
			bucket,
			bound ? UPSTREAM_WINDOW_LIMIT : ctx.runtime.quotaThreshold,
			maxUsage,
		),
		dailyPace:
			maxUsage === undefined
				? undefined
				: dailyPaceOf(provider, account, bucket, window, ctx, now),
	};
}

function isQuotaBlocking(
	provider: Provider,
	account: Account,
	bucket: string,
	window: QuotaWindow,
	now: number,
	model: string | undefined,
	ctx: SeatPolicyContext,
	requester: SeatRequester,
): boolean {
	const hold = windowHold(
		provider,
		account,
		bucket,
		window,
		now,
		ctx,
		requester,
	);
	return (
		(provider.quotaBucketsFor(model)?.includes(bucket) ?? true) &&
		(hold.pooled
			? isOpenQuotaWindow(window, now)
			: isCurrentQuotaWindow(window, now)) &&
		(window.status === "rejected" ||
			(window.utilization !== null &&
				window.utilization >=
					Math.min(hold.caps, hold.dailyPace ?? Number.POSITIVE_INFINITY)))
	);
}

/**
 * When a blocking window lets its seat serve again: the day step that lifts
 * its daily pace above its use when only that pace holds it, else its reset.
 */
function blockedUntil(
	provider: Provider,
	account: Account,
	bucket: string,
	window: QuotaWindow,
	now: number,
	ctx: SeatPolicyContext,
	requester: SeatRequester,
): number | null {
	if (window.resetAt === null) return null;
	const hold = windowHold(
		provider,
		account,
		bucket,
		window,
		now,
		ctx,
		requester,
	);
	const used = window.utilization;
	if (
		hold.dailyPace === undefined ||
		window.status === "rejected" ||
		used === null ||
		used >= hold.caps
	)
		return window.resetAt;
	return dailyPaceLiftsAt(window.resetAt, used, now) ?? window.resetAt;
}

function enrolledEmail(
	account: Account,
	ctx: SeatPolicyContext,
): string | undefined {
	return ctx.dbOps
		.getEnrollmentContact(account.id)
		?.email?.trim()
		.toLowerCase();
}

function capForAccountEmail(
	capsByEmail: Record<string, number>,
	account: Account,
	ctx: SeatPolicyContext,
): number | undefined {
	if (Object.keys(capsByEmail).length === 0) return undefined;
	const email = enrolledEmail(account, ctx);
	return email ? capsByEmail[email] : undefined;
}

/** A daily-paced seat's ceiling on this weekly window; undefined on any other window or seat. */
function dailyPaceOf(
	provider: Provider,
	account: Account,
	bucket: string,
	window: Pick<QuotaWindow, "resetAt">,
	ctx: SeatPolicyContext,
	now: number,
): number | undefined {
	const teamRouting = ctx.runtime.pool;
	if (
		teamRouting?.enabled !== true ||
		teamRouting.dailyPacedEmails.length === 0 ||
		window.resetAt === null ||
		!provider.isWeeklyBucket(bucket) ||
		!isAllowlisted(account, teamRouting)
	)
		return undefined;
	const email = enrolledEmail(account, ctx);
	return email && teamRouting.dailyPacedEmails.includes(email)
		? dailyPaceCeiling(window.resetAt, now)
		: undefined;
}

function pooledMaxUsage(
	provider: Provider,
	account: Account,
	bucket: string,
	ctx: SeatPolicyContext,
	now: number,
	callerId?: string,
	bound = false,
): PoolUsageCap | undefined {
	const teamRouting = ctx.runtime.pool;
	if (teamRouting?.enabled !== true || !isAllowlisted(account, teamRouting))
		return undefined;
	if (!provider.isWeeklyBucket(bucket)) {
		const accountCap = capForAccountEmail(
			teamRouting.maxUsageByEmail,
			account,
			ctx,
		);
		return {
			limit: Math.min(
				bound ? UPSTREAM_WINDOW_LIMIT : teamRouting.maxUsage,
				accountCap ?? Number.POSITIVE_INFINITY,
			),
			overridesFleetThreshold: false,
		};
	}
	const accountOverride = capForAccountEmail(
		teamRouting.weeklyMaxUsageByEmail,
		account,
		ctx,
	);
	const callerOverride =
		callerId && !pacedNight(teamRouting, account, now, callerId)
			? callerWeeklyCap(teamRouting.callerWeeklyMaxUsage, callerId)
			: undefined;
	return {
		limit: Math.min(
			accountOverride ??
				(bound ? UPSTREAM_WINDOW_LIMIT : teamRouting.weeklyMaxUsage),
			callerOverride ?? Number.POSITIVE_INFINITY,
		),
		overridesFleetThreshold: accountOverride !== undefined,
	};
}

/** The registered devices an owner-only seat is reserved to; undefined for a shared seat. */
function ownerDevicesOf(
	account: Account,
	ctx: SeatPolicyContext,
): string[] | undefined {
	const ownerDevices = ctx.runtime.pool?.ownerDevicesByEmail;
	if (!ownerDevices || Object.keys(ownerDevices).length === 0) return undefined;
	const email = enrolledEmail(account, ctx);
	return email && Object.hasOwn(ownerDevices, email)
		? ownerDevices[email]
		: undefined;
}

/** An owner-only seat serves only the registered devices listed for its enrolled email. */
export function servesCaller(
	account: Account,
	ctx: SeatPolicyContext,
	callerId: string | undefined,
): boolean {
	const devices = ownerDevicesOf(account, ctx);
	return (
		devices === undefined ||
		(callerId !== undefined && devices.includes(callerId))
	);
}

/** An owner-only seat reserved to this registered device. */
function ownsSeat(
	account: Account,
	ctx: SeatPolicyContext,
	callerId: string | undefined,
): boolean {
	return (
		callerId !== undefined &&
		(ownerDevicesOf(account, ctx)?.includes(callerId) ?? false)
	);
}

/**
 * The caller whose own ceilings, `caller_weekly_max_usage` and night pacing,
 * hold on this seat. They leave other people's seats to them, so none holds
 * on a seat reserved to the caller.
 */
function ceilingCaller(
	account: Account,
	ctx: SeatPolicyContext,
	callerId: string | undefined,
): string | undefined {
	return ownsSeat(account, ctx, callerId) ? undefined : callerId;
}

function seatNightBlock(
	provider: Provider,
	account: Account,
	model: string | undefined,
	ctx: SeatPolicyContext,
	now: number,
	callerId: string | undefined,
): ProviderCapacityBlock | null {
	return nightPacingBlock(
		provider,
		account,
		model,
		ctx.runtime.pool,
		now,
		ceilingCaller(account, ctx, callerId),
	);
}

/** Whether a seat of this pool is reserved to the caller, so its night budget counts that seat. */
function hasOwnSeat(pool: ProviderPoolSettings, callerId: string): boolean {
	return (
		pool.enabled &&
		Object.values(pool.ownerDevicesByEmail).some((devices) =>
			devices.includes(callerId),
		)
	);
}

function isQuotaEligible(
	provider: Provider,
	account: Account,
	now: number,
	model: string | undefined,
	ctx: SeatPolicyContext,
	requester: SeatRequester = {},
): boolean {
	for (const [name, window] of Object.entries(
		account.quota_state?.windows ?? {},
	)) {
		if (
			isQuotaBlocking(
				provider,
				account,
				name,
				window,
				now,
				model,
				ctx,
				requester,
			)
		) {
			return false;
		}
	}

	return (
		seatNightBlock(provider, account, model, ctx, now, requester.callerId) ===
		null
	);
}

/**
 * The seats a full-fleet answer is about: a seat cooling after a per-minute
 * 429 is one of them, a paused or team-routing-excluded seat never serves.
 */
function fleetAccounts(
	provider: AccountProvider,
	ctx: EligibilityContext,
): Account[] {
	return ctx.dbOps
		.getAccountsByProvider(provider)
		.filter((account) => isFleetSeat(account, ctx));
}

function isFleetSeat(account: Account, ctx: SeatPolicyContext): boolean {
	const teamRouting = ctx.runtime.pool;
	return (
		!account.paused &&
		(teamRouting?.enabled !== true || isAllowlisted(account, teamRouting))
	);
}

/**
 * The first millisecond routing serves a cooling seat again:
 * `findAvailableForProvider` keeps it only once `rate_limited_until < now`.
 */
function cooldownEnd(account: Account, now: number): number | null {
	const rateLimitEnd =
		account.rate_limited_until !== null && account.rate_limited_until >= now
			? account.rate_limited_until + 1
			: null;
	const refreshEnd = refreshBackoffUntil(account, now);
	return rateLimitEnd === null
		? refreshEnd
		: Math.max(rateLimitEnd, refreshEnd ?? 0);
}

/** Routing would serve this seat right now: in the fleet, not cooling, under every applicable cap. */
export function isServableSeat(
	provider: Provider,
	account: Account,
	model: string | undefined,
	ctx: SeatPolicyContext,
	now: number,
): boolean {
	return (
		isFleetSeat(account, ctx) &&
		isServableNow(provider, account, model, ctx, now)
	);
}

export function isServableNow(
	provider: Provider,
	account: Account,
	model: string | undefined,
	ctx: SeatPolicyContext,
	now: number,
	requester: SeatRequester = {},
): boolean {
	return (
		cooldownEnd(account, now) === null &&
		isQuotaEligible(provider, account, now, model, ctx, requester)
	);
}

/**
 * The accounts a caller's pool request may land on, as pool attempts admit
 * them: allowlisted seats, and API-key accounts under ordered fallback.
 */
function callerPoolAccounts(
	provider: AccountProvider,
	ctx: EligibilityContext,
	orderedFallback: boolean,
): Account[] {
	return ctx.dbOps
		.getAccountsByProvider(provider)
		.filter(
			(account) =>
				isFleetSeat(account, ctx) ||
				(orderedFallback &&
					!account.paused &&
					account.auth_method === "api_key"),
		);
}

function blockingResets(
	provider: Provider,
	account: Account,
	model: string | undefined,
	ctx: EligibilityContext,
	now: number,
	requester: SeatRequester,
): number[] {
	const nightEnd = seatNightBlock(
		provider,
		account,
		model,
		ctx,
		now,
		requester.callerId,
	)?.retryAt;
	return Object.entries(account.quota_state?.windows ?? {})
		.filter(
			([bucket, window]) =>
				window.resetAt !== null &&
				window.resetAt > now &&
				isQuotaBlocking(
					provider,
					account,
					bucket,
					window,
					now,
					model,
					ctx,
					requester,
				),
		)
		.flatMap(([bucket, window]) => {
			const until = blockedUntil(
				provider,
				account,
				bucket,
				window,
				now,
				ctx,
				requester,
			);
			return until === null ? [] : [until];
		})
		.concat(nightEnd === undefined ? [] : [nightEnd]);
}

function quotaBlockForAccount(
	provider: Provider,
	account: Account,
	model: string | undefined,
	ctx: EligibilityContext,
	now: number,
	requester: SeatRequester,
): ProviderCapacityBlock | null {
	const night = seatNightBlock(
		provider,
		account,
		model,
		ctx,
		now,
		requester.callerId,
	);
	const blocking = Object.entries(account.quota_state?.windows ?? {})
		.filter(([bucket, window]) =>
			isQuotaBlocking(
				provider,
				account,
				bucket,
				window,
				now,
				model,
				ctx,
				requester,
			),
		)
		.map(
			([bucket, window]) =>
				[
					bucket,
					blockedUntil(provider, account, bucket, window, now, ctx, requester),
				] as const,
		);
	if (blocking.length === 0) return night;
	const [bucket, until] = [...blocking].sort(
		([, left], [, right]) =>
			(right ?? Number.POSITIVE_INFINITY) - (left ?? Number.POSITIVE_INFINITY),
	)[0] as (typeof blocking)[number];
	const category = provider.isFiveHourBucket(bucket)
		? "five-hour-limit"
		: provider.isWeeklyBucket(bucket)
			? "weekly-limit"
			: "unknown";
	if (until === null) return { category };
	return night?.retryAt !== undefined && night.retryAt > until
		? night
		: { category, retryAt: until };
}

/**
 * Describes the quota fact that keeps the earliest eligible seat from serving.
 * Generic cooldowns remain a request-rate problem rather than a made-up quota category.
 */
export function getQuotaCapacityBlock(
	meta: RequestMeta,
	ctx: ResolvedPoolContext,
	seatsFor: (fleet: Account[]) => Account[] = (fleet) => fleet,
	requester: SeatRequester = {},
): ProviderCapacityBlock | null {
	const now = Date.now();
	const blocks = seatsFor(fleetAccounts(ctx.providerName, ctx))
		.map((account) =>
			quotaBlockForAccount(
				ctx.provider,
				account,
				meta.model,
				ctx,
				now,
				requester,
			),
		)
		.filter((block): block is ProviderCapacityBlock => block !== null);
	if (blocks.length === 0) return null;
	return [...blocks].sort(
		(left, right) =>
			(left.retryAt ?? Number.POSITIVE_INFINITY) -
			(right.retryAt ?? Number.POSITIVE_INFINITY),
	)[0] as ProviderCapacityBlock;
}

/** When this seat serves again: every blocking window reset and its cooldown over. */
function servableAt(
	provider: Provider,
	account: Account,
	model: string | undefined,
	ctx: EligibilityContext,
	now: number,
	requester: SeatRequester,
): number | null {
	const cooldown = cooldownEnd(account, now);
	if (isQuotaEligible(provider, account, now, model, ctx, requester)) {
		return cooldown;
	}
	const resets = blockingResets(provider, account, model, ctx, now, requester);
	return resets.length > 0 ? Math.max(...resets, cooldown ?? 0) : null;
}

/**
 * The soonest any of `seats` serves again. Null when no fleet seat is
 * quota-blocked, so a fleet that is only cooling is not called out of quota.
 */
function soonestServableAt(
	provider: Provider,
	fleet: Account[],
	seats: Account[],
	model: string | undefined,
	ctx: EligibilityContext,
	now: number,
	requester: SeatRequester = {},
): number | null {
	if (
		!fleet.some(
			(account) =>
				blockingResets(provider, account, model, ctx, now, requester).length >
				0,
		)
	) {
		return null;
	}
	const times = seats.flatMap((account) => {
		const at = servableAt(provider, account, model, ctx, now, requester);
		return at === null ? [] : [at];
	});
	return times.length > 0 ? Math.min(...times) : null;
}

/** Snapshot only: no admission, conversation pin or revalidation probe is consumed. */
export function getPoolStatus(
	provider: AccountProvider,
	model: string | undefined,
	ctx: PoolStatusContext,
): ProviderStatus {
	const providerStrategy = ctx.providerRegistry.getProvider(provider);
	if (!providerStrategy) throw new Error(`Unknown provider '${provider}'`);
	const config = ctx.runtime.pool;
	const now = Date.now();
	const accounts = config?.enabled ? fleetAccounts(provider, ctx) : [];
	const eligibleAccounts = accounts.filter((account) =>
		isServableSeat(providerStrategy, account, model, ctx, now),
	).length;
	return {
		poolEnabled: config.enabled,
		servableSeats: eligibleAccounts,
		retryAt:
			eligibleAccounts === 0
				? soonestServableAt(
						providerStrategy,
						accounts,
						accounts,
						model,
						ctx,
						now,
					)
				: null,
		admissionWaitMs: config?.admissionWaitMs ?? 0,
	};
}

/** Factual capacity for one caller on one provider, without routing policy. */
export function getProviderCallerStatus(
	provider: AccountProvider,
	model: string | undefined,
	callerId: string,
	ctx: PoolStatusContext,
	apiKeyAccounts: boolean,
	readNightBudget: boolean,
): ProviderStatus {
	const strategy = ctx.providerRegistry.getProvider(provider);
	if (!strategy) throw new Error(`Unknown provider '${provider}'`);
	const config = ctx.runtime.pool;
	const now = Date.now();
	const accounts = (
		config.enabled
			? callerPoolAccounts(provider, ctx, apiKeyAccounts)
			: ctx.dbOps
					.getAccountsByProvider(provider)
					.filter(
						(account) =>
							!account.paused &&
							(apiKeyAccounts || account.auth_method !== "api_key"),
					)
	).filter((account) => servesCaller(account, ctx, callerId));
	const servableSeats = accounts.filter((account) =>
		isServableNow(strategy, account, model, ctx, now, { callerId }),
	).length;
	const nightBudget = readNightBudget
		? callerNightBudget(strategy, accounts, model, callerId, ctx, now)
		: null;
	return {
		poolEnabled: config.enabled,
		servableSeats,
		retryAt:
			servableSeats === 0
				? soonestServableAt(strategy, accounts, accounts, model, ctx, now, {
						callerId,
					})
				: null,
		admissionWaitMs: config.admissionWaitMs,
		...(nightBudget && { nightBudget }),
	};
}

function callerNightBudget(
	provider: Provider,
	accounts: Account[],
	model: string | undefined,
	callerId: string,
	ctx: PoolStatusContext,
	now: number,
): ProviderNightBudget | null {
	const pacing = callerNightPacing(ctx.runtime.pool, callerId);
	if (!pacing && !hasOwnSeat(ctx.runtime.pool, callerId)) return null;
	const seats = accounts.filter((account) => isFleetSeat(account, ctx));
	const own = seats.filter((account) => ownsSeat(account, ctx, callerId));
	return {
		night: pacing !== null && nightEndAt(pacing, now) !== null,
		...callerSeatsCostEq(
			provider,
			{
				shared: seats.filter((account) => !own.includes(account)),
				own,
			},
			model,
			pacing,
			now,
			(accountId, since) => ctx.dbOps.getAccountCostSince(accountId, since),
			(account, window) =>
				Math.min(
					quotaCeiling(
						account,
						window.bucket,
						ctx.runtime.quotaThreshold,
						pooledMaxUsage(provider, account, window.bucket, ctx, now),
					),
					dailyPaceOf(provider, account, window.bucket, window, ctx, now) ??
						Number.POSITIVE_INFINITY,
				),
		),
	};
}

/**
 * When a request refused for quota may retry. `seatsFor` narrows the fleet to
 * the seats the request may use, such as the one a pin or a thread binds it to.
 */
export function getSoonestQuotaReset(
	meta: RequestMeta,
	ctx: ResolvedPoolContext,
	seatsFor: (fleet: Account[]) => Account[] = (fleet) => fleet,
	requester: SeatRequester = {},
): number | null {
	const fleet = fleetAccounts(ctx.providerName, ctx);
	return soonestServableAt(
		ctx.provider,
		fleet,
		seatsFor(fleet),
		meta.model,
		ctx,
		Date.now(),
		requester,
	);
}

/**
 * Why no seat a request may use serves it now. `callerSeatsFor` narrows the
 * fleet to the seats the caller may use; a thread binding narrows those to its
 * own seat. While a seat the caller may use has quota left, a wait clears the
 * refusal: a seat ends its cooldown, or the thread's seat serves again. Once
 * none has, the refusal names what holds them: the caller's own weekly ceiling
 * or night pacing when a seat would serve another caller, else quota. Null
 * when no seat the request may use serves again at a known time.
 */
export function getSeatRefusal(
	meta: RequestMeta,
	ctx: ResolvedPoolContext,
	callerSeatsFor: (fleet: Account[]) => Account[],
	threadAccountId: string | null,
	callerId?: string,
): SeatRefusal | null {
	const now = Date.now();
	const fleet = fleetAccounts(ctx.providerName, ctx);
	const callerSeats = callerSeatsFor(fleet);
	const seats = threadAccountId
		? callerSeats.filter((account) => account.id === threadAccountId)
		: callerSeats;
	const requester = { callerId, threadAccountId };
	const hasQuotaFor = (caller: string | undefined) => (account: Account) =>
		isQuotaEligible(ctx.provider, account, now, meta.model, ctx, {
			callerId: caller,
			threadAccountId,
		});
	const hasQuotaForCaller = hasQuotaFor(callerId);
	if (callerSeats.some(hasQuotaForCaller)) {
		const times = seats.flatMap((account) => {
			const at =
				servableAt(ctx.provider, account, meta.model, ctx, now, requester) ??
				(hasQuotaForCaller(account) ? now : null);
			return at === null ? [] : [at];
		});
		if (times.length === 0) return null;
		return {
			cause:
				threadAccountId && !seats.some(hasQuotaForCaller)
					? "thread"
					: "cooling",
			at: Math.min(...times),
		};
	}
	const at = soonestServableAt(
		ctx.provider,
		fleet,
		seats,
		meta.model,
		ctx,
		now,
		requester,
	);
	if (at === null) return null;
	const heldForCaller = callerId
		? callerSeats.filter(hasQuotaFor(undefined))
		: [];
	if (heldForCaller.length === 0) return { cause: "quota", at };
	const night = heldForCaller.some(
		(account) =>
			seatNightBlock(ctx.provider, account, meta.model, ctx, now, callerId) !==
			null,
	);
	return { cause: night ? "night" : "caller-ceiling", at };
}

/**
 * True when no seat of the fleet has quota left. A seat cooling after a
 * per-minute 429 still has quota, and a list a thread or pin emptied is not
 * the fleet.
 */
export function isEveryAccountQuotaBlocked(
	meta: RequestMeta,
	ctx: ResolvedPoolContext,
	now: number = Date.now(),
	callerId?: string,
): boolean {
	return !fleetAccounts(ctx.providerName, ctx).some((account) =>
		isQuotaEligible(ctx.provider, account, now, meta.model, ctx, { callerId }),
	);
}

function selectRevalidationProbe(
	accounts: Account[],
	ctx: ResolvedPoolContext,
	now: number,
	model: string | undefined,
	requester: SeatRequester,
): Account[] {
	const probes = ctx.quotaProbeAt;
	const lastProbeAt = probes?.get(ctx.providerName);
	if (
		lastProbeAt !== undefined &&
		now - lastProbeAt < QUOTA_PROBE_INTERVAL_MS
	) {
		return [];
	}

	const [probe] = accounts
		.filter((account) => {
			// A real-client probe remains available for ordinary accounts. It must
			// never bypass a weekly ceiling that applies to a pooled account.
			const routing = ctx.runtime.pool;
			return (
				routing?.enabled !== true ||
				!isAllowlisted(account, routing) ||
				isQuotaEligible(ctx.provider, account, now, model, ctx, requester)
			);
		})
		.sort(
			(left, right) =>
				soonestWeeklyReset(ctx.provider, left, now) -
				soonestWeeklyReset(ctx.provider, right, now),
		);
	if (!probe) return [];

	probes?.set(ctx.providerName, now);
	return [probe];
}

/**
 * Gets accounts ordered by the load balancing strategy
 * @param meta - Request metadata
 * @param ctx - The proxy context
 * @returns Array of ordered accounts
 */
export function getOrderedAccounts(
	meta: RequestMeta,
	ctx: ResolvedPoolContext,
	teamRequest?: TeamRoutingRequest,
	options: AccountSelectionOptions = {},
): Account[] {
	const now = Date.now();
	const callerId = teamRequest?.callerId;
	const requester = { callerId, threadAccountId: options.threadAccountId };
	const providerAccounts = ctx.dbOps
		.getAvailableAccountsByProvider(ctx.providerName)
		.filter(
			(account) =>
				refreshBackoffUntil(account, now) === null &&
				servesCaller(account, ctx, callerId),
		);
	const eligible = providerAccounts.filter((account) =>
		isQuotaEligible(ctx.provider, account, now, meta.model, ctx, requester),
	);
	const candidates =
		eligible.length > 0
			? eligible
			: options.allowRevalidationProbe === false ||
					ctx.runtime.pool.blockWhenAllFull
				? []
				: selectRevalidationProbe(
						providerAccounts,
						ctx,
						now,
						meta.model,
						requester,
					);
	const useUpResets = new Map(
		candidates.map((account) => [
			account.id,
			useUpResetAt(
				ctx.provider,
				account,
				meta.model,
				ctx.runtime.pool,
				now,
				ceilingCaller(account, ctx, callerId),
			),
		]),
	);
	const useUpAt = (account: Account) =>
		useUpResets.get(account.id) ?? Number.POSITIVE_INFINITY;
	const ownSeatIds = new Set(
		candidates
			.filter((account) => ownsSeat(account, ctx, callerId))
			.map((account) => account.id),
	);
	const isOwnSeat = (account: Account) => ownSeatIds.has(account.id);
	const prioritized = [...candidates].sort(
		(left, right) =>
			useUpAt(left) - useUpAt(right) ||
			Number(isOwnSeat(right)) - Number(isOwnSeat(left)) ||
			(left.priority ?? 0) - (right.priority ?? 0) ||
			soonestWeeklyReset(ctx.provider, left, now) -
				soonestWeeklyReset(ctx.provider, right, now),
	);
	const ordered = ctx.strategy.select(prioritized, meta);
	return (
		(options.applyTeamRouting === false
			? undefined
			: ctx.teamRouter?.order(
					ordered,
					teamRequest,
					ctx.runtime.pool,
					ctx.provider,
					ctx.dbOps,
					now,
					useUpAt,
					isOwnSeat,
				)) ?? ordered
	);
}

/**
 * Selects accounts for a request based on the load balancing strategy
 * @param meta - Request metadata
 * @param ctx - The proxy context
 * @returns Array of selected accounts
 */
export function selectAccountsForRequest(
	meta: RequestMeta,
	ctx: ResolvedPoolContext,
	teamRequest?: TeamRoutingRequest,
	options?: AccountSelectionOptions,
): Account[] {
	return getOrderedAccounts(meta, ctx, teamRequest, options);
}
