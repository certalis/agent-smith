import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import {
	NIGHT_PACING_DEFAULTS,
	POOL_DEFAULTS,
	type ProviderPoolSettings,
	runtimeForProvider,
} from "@agent-smith/config";
import type { Provider } from "@agent-smith/providers";
import type { Account, QuotaWindow, RequestMeta } from "@agent-smith/types";
import {
	getProviderCallerStatus,
	getSeatRefusal,
	getSoonestQuotaReset,
	selectAccountsForRequest,
} from "./handlers/account-selector";
import type { ResolvedPoolContext } from "./pool-context";
import { TeamRouter } from "./seat-router";

afterEach(() => setSystemTime());

const at = (iso: string) => Date.parse(iso);
const windowStart = at("2026-11-30T06:00:00Z");
const weeklyReset = at("2026-12-07T06:00:00Z");
const mondayNoon = at("2026-11-30T12:00:00Z");
const tuesdayNoon = at("2026-12-01T12:00:00Z");
const wednesdayNoon = at("2026-12-02T11:00:00Z");
const wednesdayNight = at("2026-12-02T22:00:00Z");
const thursdayNoon = at("2026-12-03T12:00:00Z");
const dayStep = (day: number) => windowStart + (day - 1) * 24 * 60 * 60_000;

const provider = {
	name: "claude-code",
	quotaBucketsFor: () => undefined,
	isWeeklyBucket: (bucket: string) => bucket === "unified7d",
	isFiveHourBucket: (bucket: string) => bucket === "unified5h",
} as unknown as Provider;

const pool: ProviderPoolSettings = {
	...POOL_DEFAULTS,
	enabled: true,
	callerWeeklyMaxUsage: { box: 0.5 },
	callerNightPacing: { box: NIGHT_PACING_DEFAULTS },
	ownerDevicesByEmail: {
		"reserved@example.test": ["box", "box-floor"],
		"dev@example.test": ["dev-laptop"],
	},
};

const window = (resetAt: number, utilization: number): QuotaWindow => ({
	resetAt,
	seenAt: 0,
	status: "allowed",
	utilization,
});

function seat(
	name: string,
	weekly: number | null,
	options: {
		fiveHour?: QuotaWindow;
		priority?: number;
		weeklyResetAt?: number;
	} = {},
): Account {
	return {
		id: name,
		name,
		provider: "claude-code",
		auth_method: "oauth",
		account_uuid: name,
		base_url: null,
		api_key: null,
		refresh_token: null,
		access_token: null,
		expires_at: null,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: 0,
		rate_limited_until: null,
		session_start: null,
		session_request_count: 0,
		weight: 1,
		paused: false,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		priority: options.priority ?? 0,
		quota_state: {
			windows: {
				...(weekly !== null && {
					unified7d: window(options.weeklyResetAt ?? weeklyReset, weekly),
				}),
				...(options.fiveHour && { unified5h: options.fiveHour }),
			},
		},
	};
}

function context(
	accounts: Account[],
	settings: Partial<ProviderPoolSettings> = {},
	router = new TeamRouter(),
): ResolvedPoolContext {
	return {
		providerName: "claude-code",
		provider,
		providerRegistry: { getProvider: () => provider },
		runtime: runtimeForProvider(
			{
				quotaThreshold: 0.98,
				providerPools: {
					"claude-code": {
						...pool,
						allowlistedAccountUuids: accounts.map((account) => account.name),
						...settings,
					},
				},
			} as unknown as Parameters<typeof runtimeForProvider>[0],
			"claude-code",
		),
		strategy: { select: (seats: Account[]) => seats },
		dbOps: {
			getAccountsByProvider: () => accounts,
			getAvailableAccountsByProvider: () => accounts,
			getEnrollmentContact: (accountId: string) => ({
				email: `${accountId}@example.test`,
			}),
			getAccountCostSince: () => 0,
			countConversationPinsByAccount: () => new Map(),
			deleteExpiredConversationPins: () => undefined,
			getConversationPin: () => null,
			upsertConversationPin: () => undefined,
		},
		teamRouter: router,
	} as unknown as ResolvedPoolContext;
}

const meta = (now: number): RequestMeta => ({
	id: "run",
	method: "POST",
	path: "/v1/messages",
	timestamp: now,
});

/** `caller` null sends no device key. */
function pick(
	ctx: ResolvedPoolContext,
	now: number,
	caller: string | null = "box",
	sessionId: string | null = "run",
	threadAccountId: string | null = null,
): string[] {
	setSystemTime(new Date(now));
	return selectAccountsForRequest(
		meta(now),
		ctx,
		{
			body: null,
			callerId: caller ?? undefined,
			contentType: null,
			model: undefined,
			pinBucket: "unified7d",
			provider: "claude-code",
			sessionId,
		},
		{ threadAccountId },
	).map((account) => account.name);
}

function status(ctx: ResolvedPoolContext, now: number, callerId = "box") {
	setSystemTime(new Date(now));
	return getProviderCallerStatus(
		"claude-code",
		undefined,
		callerId,
		ctx,
		false,
		false,
	);
}

describe("a seat reserved to the requesting device", () => {
	const shared = seat("a", 0.1);
	const reserved = seat("reserved", 0.3, { priority: 5 });

	it("comes before the shared seats, whatever their priority or usage", () => {
		const ctx = context([shared, reserved, seat("dev", 0.3, { priority: 5 })]);
		expect(pick(ctx, wednesdayNoon)).toEqual(["reserved", "a"]);
		expect(pick(ctx, wednesdayNoon, "box", null)).toEqual(["reserved", "a"]);
		expect(pick(ctx, wednesdayNoon, "dev-laptop")).toEqual(["dev", "a"]);
	});

	it("is never reached by another device or a request without a device key", () => {
		const ctx = context([shared, reserved]);
		expect(pick(ctx, wednesdayNoon, "alice")).toEqual(["a"]);
		expect(pick(ctx, wednesdayNoon, null)).toEqual(["a"]);
	});

	it("leaves a conversation pinned to a shared seat where it is", () => {
		const router = new TeamRouter();
		expect(pick(context([shared], {}, router), wednesdayNoon)).toEqual(["a"]);
		expect(
			pick(context([shared, reserved], {}, router), wednesdayNoon),
		).toEqual(["a", "reserved"]);
	});

	it("comes after quota that expires unused tonight", () => {
		const expiring = seat("expiring", 0.45, {
			weeklyResetAt: at("2026-12-03T07:00:00Z"),
		});
		const ctx = context([shared, reserved, expiring]);
		expect(pick(ctx, wednesdayNight)).toEqual(["expiring", "reserved", "a"]);
		expect(pick(ctx, wednesdayNight, "box", null)).toEqual([
			"expiring",
			"reserved",
			"a",
		]);
	});
});

describe("the caller's own ceilings on its reserved seat", () => {
	it("do not hold by day: the device passes its weekly ceiling on its own seat only", () => {
		const ctx = context([seat("a", 0.7), seat("reserved", 0.7)]);
		expect(pick(ctx, wednesdayNoon)).toEqual(["reserved"]);
		expect(status(ctx, wednesdayNoon).servableSeats).toBe(1);
	});

	it("do not hold at night: no night target, and a new window may run into the morning", () => {
		const aboveTonightsTarget = [seat("a", 0.6), seat("reserved", 0.6)];
		expect(pick(context(aboveTonightsTarget), wednesdayNight)).toEqual([
			"reserved",
		]);

		const late = at("2026-12-03T01:30:00Z");
		const intoMorning = window(at("2026-12-03T06:30:00Z"), 0.1);
		const idle = [
			seat("a", 0.1, { fiveHour: intoMorning }),
			seat("reserved", 0.1, { fiveHour: intoMorning }),
		];
		expect(pick(context(idle), late)).toEqual(["reserved"]);
		expect(status(context(idle), late)).toMatchObject({
			servableSeats: 1,
			retryAt: null,
		});
	});

	it.each([
		[
			"its weekly email cap",
			seat("reserved", 0.85),
			{ weeklyMaxUsageByEmail: { "reserved@example.test": 0.8 } },
		],
		["the pool's weekly cap", seat("reserved", 0.96), {}],
		[
			"its five-hour email cap",
			seat("reserved", 0.1, { fiveHour: window(wednesdayNoon + 60_000, 0.6) }),
			{ maxUsageByEmail: { "reserved@example.test": 0.5 } },
		],
	] satisfies Array<
		[string, Account, Partial<ProviderPoolSettings>]
	>)("still stop at %s", (_, reserved, settings) => {
		expect(
			pick(context([seat("a", 0.2), reserved], settings), wednesdayNoon),
		).toEqual(["a"]);
	});
});

describe("a daily-paced seat", () => {
	const paced = { dailyPacedEmails: ["reserved@example.test"] };
	const served = (weekly: number | null, now: number, callerId = "box") =>
		pick(context([seat("reserved", weekly)], paced), now, callerId).length ===
		1;

	it("allows one seventh of its week on the window's first day, one more each day", () => {
		expect(served(0.14, mondayNoon)).toBe(true);
		expect(served(0.15, mondayNoon)).toBe(false);
		expect(served(0.15, dayStep(2) - 1)).toBe(false);
		expect(served(0.15, dayStep(2))).toBe(true);
		expect(served(0.999, at("2026-12-07T05:00:00Z"))).toBe(false);
		expect(served(0.9, at("2026-12-07T05:00:00Z"))).toBe(true);
	});

	it("carries the days left unused over", () => {
		expect(served(0.55, thursdayNoon)).toBe(true);
		expect(served(0.58, thursdayNoon)).toBe(false);
	});

	it("holds no seat without a current weekly reading", () => {
		expect(served(null, mondayNoon)).toBe(true);
		const lastWeek = seat("reserved", 0.99, {
			weeklyResetAt: at("2026-11-30T05:00:00Z"),
		});
		expect(pick(context([lastWeek], paced), mondayNoon)).toEqual(["reserved"]);
	});

	it("holds every caller of the seat, a thread continuation included", () => {
		const sharedPaced = { dailyPacedEmails: ["a@example.test"] };
		expect(
			pick(context([seat("a", 0.3)], sharedPaced), tuesdayNoon, "alice"),
		).toEqual([]);
		expect(
			pick(
				context([seat("reserved", 0.3)], paced),
				tuesdayNoon,
				"box",
				"run",
				"reserved",
			),
		).toEqual([]);
	});

	it("serves again at the day step that lifts its pace above its use, not at the weekly reset", () => {
		const ctx = context([seat("reserved", 0.3)], paced);
		expect(status(ctx, tuesdayNoon)).toMatchObject({
			servableSeats: 0,
			retryAt: dayStep(3),
		});
		expect(
			getSoonestQuotaReset(meta(tuesdayNoon), ctx, (fleet) => fleet, {
				callerId: "box",
			}),
		).toBe(dayStep(3));
		expect(
			getSeatRefusal(meta(tuesdayNoon), ctx, (fleet) => fleet, null, "box"),
		).toEqual({ cause: "quota", at: dayStep(3) });
		expect(
			status(context([seat("reserved", 0.5)], paced), tuesdayNoon).retryAt,
		).toBe(dayStep(4));
	});

	it("serves again at the weekly reset when another cap holds it too", () => {
		expect(
			status(
				context([seat("reserved", 0.3)], {
					...paced,
					weeklyMaxUsageByEmail: { "reserved@example.test": 0.25 },
				}),
				tuesdayNoon,
			).retryAt,
		).toBe(weeklyReset);
		expect(
			status(
				context([seat("reserved", 0.97)], paced),
				at("2026-12-06T12:00:00Z"),
			).retryAt,
		).toBe(weeklyReset);
	});
});
