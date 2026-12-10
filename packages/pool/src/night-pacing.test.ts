import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import {
	NIGHT_PACING_DEFAULTS,
	POOL_DEFAULTS,
	type ProviderPoolSettings,
	runtimeForProvider,
} from "@agent-smith/config";
import type { Provider } from "@agent-smith/providers";
import type { Account } from "@agent-smith/types";
import {
	getProviderCallerStatus,
	getSeatRefusal,
	selectAccountsForRequest,
} from "./handlers/account-selector";
import { callerSeatsCostEq, nightPacingBlock } from "./night-pacing";
import type { ResolvedPoolContext } from "./pool-context";
import { TeamRouter } from "./seat-router";

afterEach(() => setSystemTime());

const at = (iso: string) => Date.parse(iso);
const windowStart = at("2026-11-30T06:00:00Z");
const mondayReset = at("2026-12-07T06:00:00Z");
const wednesdayNoon = at("2026-12-02T11:00:00Z");
const wednesdayNight = at("2026-12-02T22:00:00Z");
const thursdayMorning = at("2026-12-03T06:00:00Z");
const saturdayNoon = at("2026-12-05T11:00:00Z");
const saturdayNight = at("2026-12-05T22:00:00Z");

const provider = {
	name: "claude-code",
	quotaBucketsFor: () => undefined,
	isWeeklyBucket: (bucket: string) => bucket === "unified7d",
	isFiveHourBucket: (bucket: string) => bucket === "unified5h",
} as unknown as Provider;

const pool: ProviderPoolSettings = {
	...POOL_DEFAULTS,
	enabled: true,
	allowlistedAccountUuids: ["a", "b", "c", "d"],
	callerWeeklyMaxUsage: { box: 0.5 },
	callerNightPacing: { box: NIGHT_PACING_DEFAULTS },
};

function account(name: string, overrides: Partial<Account> = {}): Account {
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
		...overrides,
	};
}

const window = (resetAt: number, utilization: number) => ({
	resetAt,
	seenAt: 0,
	status: "allowed" as const,
	utilization,
});

function seat(
	name: string,
	weekly: number,
	fiveHourResetAt?: number,
	weeklyResetAt = mondayReset,
): Account {
	return account(name, {
		quota_state: {
			windows: {
				unified7d: window(weeklyResetAt, weekly),
				...(fiveHourResetAt !== undefined && {
					unified5h: window(fiveHourResetAt, 0.1),
				}),
			},
		},
	});
}

const block = (
	account: Account,
	now: number,
	callerId = "box",
	settings = pool,
) => nightPacingBlock(provider, account, undefined, settings, now, callerId);

describe("nightPacingBlock", () => {
	it("holds a seat at its night target until the night ends", () => {
		expect(block(seat("a", 0.35), wednesdayNight)).toBeNull();
		expect(block(seat("a", 0.4), wednesdayNight)).toEqual({
			category: "weekly-limit",
			retryAt: thursdayMorning,
		});
	});

	it("leaves days, other callers and unpooled accounts to the usual caps", () => {
		expect(block(seat("a", 0.45), wednesdayNoon)).toBeNull();
		expect(block(seat("a", 0.45), wednesdayNight, "laptop")).toBeNull();
		expect(block(seat("z", 0.45), wednesdayNight)).toBeNull();
		expect(
			block(seat("a", 0.45), wednesdayNight, "box", {
				...pool,
				enabled: false,
			}),
		).toBeNull();
	});

	it("rolls a weekly window whose reset passed unread on by whole weeks", () => {
		const lastWeek = seat("a", 0.99, undefined, windowStart);
		expect(block(lastWeek, wednesdayNight)).toBeNull();
		const startedTonight = seat("a", 0, undefined, at("2026-12-09T20:00:00Z"));
		expect(block(startedTonight, wednesdayNight)).toEqual({
			category: "weekly-limit",
			retryAt: thursdayMorning,
		});
	});

	it("lets a window expiring tonight be used up, then paces the next one", () => {
		const threeTonight = at("2026-12-03T02:00:00Z");
		const fiveHourByMorning = at("2026-12-03T04:00:00Z");
		const expiring = seat("a", 0.9, fiveHourByMorning, threeTonight);
		expect(block(expiring, wednesdayNight)).toBeNull();
		expect(
			block(
				seat("a", 0.9, undefined, at("2026-12-03T10:00:00Z")),
				wednesdayNight,
			),
		).toEqual({ category: "weekly-limit", retryAt: thursdayMorning });
		expect(block(expiring, at("2026-12-03T02:30:00Z"))).toEqual({
			category: "weekly-limit",
			retryAt: thursdayMorning,
		});
	});

	it("from five hours before morning starts only windows that reset by then", () => {
		const late = at("2026-12-03T01:30:00Z");
		expect(block(seat("a", 0.1, at("2026-12-03T04:00:00Z")), late)).toBeNull();
		const morningWindow = {
			category: "five-hour-limit" as const,
			retryAt: thursdayMorning,
		};
		expect(block(seat("a", 0.1, at("2026-12-03T06:30:00Z")), late)).toEqual(
			morningWindow,
		);
		expect(block(seat("a", 0.1), late)).toEqual(morningWindow);
		expect(block(seat("a", 0.1, at("2026-12-03T00:30:00Z")), late)).toEqual(
			morningWindow,
		);
		expect(block(seat("a", 0.1), at("2026-12-03T00:59:00Z"))).toBeNull();
	});
});

describe("callerSeatsCostEq", () => {
	const costs: Record<string, number> = { a: 60, b: 30, c: 999, d: 45 };
	const sinceSeen: number[] = [];
	const costSince = (accountId: string, since: number) => {
		sinceSeen.push(since);
		return costs[accountId] ?? 0;
	};
	const uncapped = () => 1;
	const costEq = (
		seats: { shared?: Account[]; own?: Account[] },
		now = saturdayNight,
		pacing: typeof NIGHT_PACING_DEFAULTS | null = NIGHT_PACING_DEFAULTS,
		weeklyCap: (account: Account) => number = uncapped,
	) =>
		callerSeatsCostEq(
			provider,
			{ shared: seats.shared ?? [], own: seats.own ?? [] },
			undefined,
			pacing,
			now,
			costSince,
			weeklyCap,
		);

	it("prices each seat's headroom at its own cost per weekly point", () => {
		sinceSeen.length = 0;
		const shared = [
			seat("a", 0.3),
			seat("b", 0.6),
			seat("c", 0.02),
			seat("d", 0.9),
		];
		expect(costEq({ shared })).toEqual({
			seatsCostEq: expect.closeTo(50 * 2 + 20 * 0.5 + 78 * 0.5 + 0, 10),
			ownSeatsCostEq: 0,
		});
		expect(new Set(sinceSeen)).toEqual(new Set([windowStart]));
	});

	it("counts nothing without a seat that has its own rate", () => {
		expect(costEq({ shared: [seat("c", 0.02)] }).seatsCostEq).toBe(0);
	});

	it("leaves out a seat whose next five-hour window would run into the morning", () => {
		const sundayLate = at("2026-12-06T01:30:00Z");
		expect(
			costEq(
				{
					shared: [seat("a", 0.3), seat("b", 0.6, at("2026-12-06T04:00:00Z"))],
				},
				sundayLate,
			).seatsCostEq,
		).toBeCloseTo(20 * 0.5, 10);
	});

	it("prices a seat reserved to the caller under its own caps alone, apart from the shared seats", () => {
		const late = at("2026-12-03T01:30:00Z");
		const ownAboveTonightsTarget = seat("b", 0.6, at("2026-12-03T06:30:00Z"));
		expect(
			costEq({ shared: [seat("a", 0.3)], own: [ownAboveTonightsTarget] }, late),
		).toEqual({ seatsCostEq: 0, ownSeatsCostEq: expect.closeTo(40 * 0.5, 10) });
		expect(
			costEq(
				{ own: [ownAboveTonightsTarget] },
				wednesdayNoon,
				NIGHT_PACING_DEFAULTS,
				() => 0.8,
			).ownSeatsCostEq,
		).toBeCloseTo(20 * 0.5, 10);
	});

	it("prices own seats without a night policy, and a new one at the median of every other seat", () => {
		expect(
			costEq({ own: [seat("a", 0.3)] }, wednesdayNoon, null).ownSeatsCostEq,
		).toBeCloseTo(70 * 2, 10);
		expect(
			costEq({
				shared: [seat("a", 0.3), seat("b", 0.6)],
				own: [seat("c", 0.02)],
			}).ownSeatsCostEq,
		).toBeCloseTo(98 * ((2 + 0.5) / 2), 10);
	});
});

describe("getProviderCallerStatus for a paced caller", () => {
	const key = account("key", {
		auth_method: "api_key",
		account_uuid: null,
	});

	const costReads: string[] = [];

	function statusAt(
		now: number,
		accounts: Account[],
		callerId = "box",
		settings = pool,
		email?: string,
		readNightBudget = true,
	) {
		setSystemTime(new Date(now));
		const ctx = {
			runtime: runtimeForProvider(
				{
					quotaThreshold: 0.98,
					providerPools: { "claude-code": settings },
				} as unknown as Parameters<typeof runtimeForProvider>[0],
				"claude-code",
			),
			dbOps: {
				getAccountsByProvider: () => accounts,
				getEnrollmentContact: () => (email ? { email } : undefined),
				getAccountCostSince: (accountId: string) => {
					costReads.push(accountId);
					return 60;
				},
			},
			providerRegistry: { getProvider: () => provider },
		} as unknown as Parameters<typeof getProviderCallerStatus>[3];
		return getProviderCallerStatus(
			"claude-code",
			undefined,
			callerId,
			ctx,
			true,
			readNightBudget,
		);
	}

	it("lets the night target replace the caller's day ceiling", () => {
		const aboveDayCeiling = [seat("a", 0.6)];
		expect(statusAt(saturdayNight, aboveDayCeiling).servableSeats).toBe(1);
		expect(statusAt(saturdayNoon, aboveDayCeiling)).toMatchObject({
			servableSeats: 0,
			retryAt: mondayReset,
		});
	});

	it("retries a seat held for the night when the night ends", () => {
		expect(statusAt(wednesdayNight, [seat("a", 0.45)])).toMatchObject({
			servableSeats: 0,
			retryAt: thursdayMorning,
		});
	});

	it("prices the pooled seats' night headroom, never an API key", () => {
		expect(statusAt(saturdayNight, [seat("a", 0.3), key]).nightBudget).toEqual({
			night: true,
			seatsCostEq: expect.closeTo(50 * 2, 6),
			ownSeatsCostEq: 0,
		});
		expect(statusAt(saturdayNoon, [seat("a", 0.3)]).nightBudget).toEqual({
			night: false,
			seatsCostEq: expect.closeTo(50 * 2, 6),
			ownSeatsCostEq: 0,
		});
		expect(
			statusAt(saturdayNight, [seat("a", 0.3), key], "laptop"),
		).not.toHaveProperty("nightBudget");
	});

	it("reads no seat cost unless the status read asks for the night budget", () => {
		costReads.length = 0;
		const unasked = statusAt(
			saturdayNight,
			[seat("a", 0.3)],
			"box",
			pool,
			undefined,
			false,
		);
		expect(unasked).not.toHaveProperty("nightBudget");
		expect(unasked.servableSeats).toBe(1);
		expect(costReads).toEqual([]);

		expect(statusAt(saturdayNight, [seat("a", 0.3)]).nightBudget).toEqual({
			night: true,
			seatsCostEq: expect.closeTo(50 * 2, 6),
			ownSeatsCostEq: 0,
		});
		expect(costReads).toEqual(["a"]);
	});

	it("stops a seat's night headroom at its own weekly cap", () => {
		const status = statusAt(
			saturdayNight,
			[seat("a", 0.45)],
			"box",
			{ ...pool, weeklyMaxUsageByEmail: { "owner@example.test": 0.5 } },
			"owner@example.test",
		);
		expect(status.servableSeats).toBe(1);
		expect(status.nightBudget?.seatsCostEq).toBeCloseTo(5 * (60 / 45), 6);
	});

	describe("with a window expiring before 10:00", () => {
		const thursdayEight = at("2026-12-03T07:00:00Z");

		it("serves it up to its weekly cap and counts that room", () => {
			const nearlySpent = statusAt(wednesdayNight, [
				seat("a", 0.9, undefined, thursdayEight),
			]);
			expect(nearlySpent.servableSeats).toBe(1);
			expect(nearlySpent.nightBudget?.seatsCostEq).toBeCloseTo(
				5 * (60 / 90),
				6,
			);
			expect(
				statusAt(wednesdayNight, [seat("a", 0.45, undefined, thursdayEight)])
					.nightBudget?.seatsCostEq,
			).toBeCloseTo((95 - 45) * (60 / 45), 6);
			expect(
				statusAt(wednesdayNight, [seat("a", 0.95, undefined, thursdayEight)])
					.servableSeats,
			).toBe(0);
		});

		it("paces it as usual once it resets after the cutoff", () => {
			expect(
				statusAt(wednesdayNight, [
					seat("a", 0.9, undefined, at("2026-12-03T10:00:00Z")),
				]).servableSeats,
			).toBe(0);
			expect(
				statusAt(
					wednesdayNight,
					[seat("a", 0.9, undefined, thursdayEight)],
					"box",
					{
						...pool,
						callerNightPacing: {
							box: { ...NIGHT_PACING_DEFAULTS, useUpBefore: "07:30" },
						},
					},
				).servableSeats,
			).toBe(0);
		});
	});

	it("leaves an owner-only seat out of a budget the caller cannot spend", () => {
		const ownedBy = (device: string) => ({
			...pool,
			ownerDevicesByEmail: { "owner@example.test": [device] },
		});
		const statusWhenOwnedBy = (device: string) =>
			statusAt(
				saturdayNight,
				[seat("a", 0.3)],
				"box",
				ownedBy(device),
				"owner@example.test",
			);
		expect(statusWhenOwnedBy("laptop")).toMatchObject({
			servableSeats: 0,
			nightBudget: { night: true, seatsCostEq: 0, ownSeatsCostEq: 0 },
		});
		expect(statusWhenOwnedBy("box").nightBudget).toEqual({
			night: true,
			seatsCostEq: 0,
			ownSeatsCostEq: expect.closeTo(65 * 2, 6),
		});
	});

	it("prices a seat reserved to the caller by day too, up to its daily pace, with or without a night policy", () => {
		const reserved = {
			...pool,
			ownerDevicesByEmail: { "owner@example.test": ["box", "laptop"] },
		};
		expect(
			statusAt(
				wednesdayNoon,
				[seat("a", 0.3)],
				"box",
				reserved,
				"owner@example.test",
			).nightBudget,
		).toEqual({
			night: false,
			seatsCostEq: 0,
			ownSeatsCostEq: expect.closeTo(65 * 2, 6),
		});
		expect(
			statusAt(
				wednesdayNoon,
				[seat("a", 0.3)],
				"laptop",
				{ ...reserved, dailyPacedEmails: ["owner@example.test"] },
				"owner@example.test",
			).nightBudget,
		).toEqual({
			night: false,
			seatsCostEq: 0,
			ownSeatsCostEq: expect.closeTo((300 / 7 - 30) * 2, 6),
		});
		expect(
			statusAt(
				wednesdayNoon,
				[seat("a", 0.3)],
				"alice",
				reserved,
				"owner@example.test",
			),
		).not.toHaveProperty("nightBudget");
	});

	it("stops a seat's night headroom at the pool's weekly cap", () => {
		expect(
			statusAt(saturdayNight, [seat("a", 0.3)], "box", {
				...pool,
				weeklyMaxUsage: 0.6,
			}).nightBudget?.seatsCostEq,
		).toBeCloseTo(30 * 2, 6);
	});
});

describe("selectAccountsForRequest for a paced caller", () => {
	const thursdayEight = at("2026-12-03T07:00:00Z");
	const inFourDays = at("2026-12-06T22:00:00Z");
	const fiveHourOpen = at("2026-12-03T00:00:00Z");
	const steady = seat("steady", 0.1, undefined, inFourDays);
	const expiring = (weekly: number, resetAt = thursdayEight) => ({
		...seat("expiring", weekly, fiveHourOpen, resetAt),
		priority: 1,
	});

	function pick(
		now: number,
		accounts: Account[],
		sessionId: string | null = "run",
		router = new TeamRouter(),
		owned?: { account: string; devices: string[] },
	) {
		setSystemTime(new Date(now));
		const ownerEmail = "owner@example.test";
		const ctx = {
			providerName: "claude-code",
			provider,
			runtime: runtimeForProvider(
				{
					quotaThreshold: 0.98,
					providerPools: {
						"claude-code": {
							...pool,
							allowlistedAccountUuids: accounts.map((account) => account.name),
							...(owned && {
								ownerDevicesByEmail: { [ownerEmail]: owned.devices },
							}),
						},
					},
				} as unknown as Parameters<typeof runtimeForProvider>[0],
				"claude-code",
			),
			strategy: { select: (seats: Account[]) => seats },
			dbOps: {
				getAvailableAccountsByProvider: () => accounts,
				getEnrollmentContact: (accountId: string) =>
					accountId === owned?.account ? { email: ownerEmail } : undefined,
				countConversationPinsByAccount: () => new Map(),
				deleteExpiredConversationPins: () => undefined,
				getConversationPin: () => null,
				upsertConversationPin: () => undefined,
			},
			teamRouter: router,
		} as unknown as ResolvedPoolContext;
		return selectAccountsForRequest(
			{ id: "run", method: "POST", path: "/v1/messages", timestamp: now },
			ctx,
			{
				body: null,
				callerId: "box",
				contentType: null,
				model: undefined,
				pinBucket: "unified7d",
				provider: "claude-code",
				sessionId,
			},
		).map((account) => account.name);
	}

	it.each([
		["a new conversation", "run"],
		["a request without a session", null],
	])("puts a week resetting at 08:00 before every other seat for %s", (_, sessionId) => {
		expect(pick(wednesdayNight, [steady, expiring(0.45)], sessionId)).toEqual([
			"expiring",
			"steady",
		]);
	});

	it("never puts first an expiring week on a seat the caller may not use", () => {
		const ownedBy = (device: string) =>
			pick(wednesdayNight, [steady, expiring(0.45)], "run", new TeamRouter(), {
				account: "expiring",
				devices: [device],
			});
		expect(ownedBy("laptop")).toEqual(["steady"]);
		expect(ownedBy("box")).toEqual(["expiring", "steady"]);
	});

	it("uses up the soonest of two expiring weeks first", () => {
		const eight = seat("eight", 0.5, undefined, thursdayEight);
		const three = seat("three", 0.5, fiveHourOpen, at("2026-12-03T02:00:00Z"));
		expect(pick(wednesdayNight, [eight, three])).toEqual(["three", "eight"]);
	});

	it("skips an expiring week at its weekly cap", () => {
		expect(pick(wednesdayNight, [steady, expiring(0.95)])).toEqual(["steady"]);
	});

	it("keeps today's order by day and a conversation already pinned", () => {
		const router = new TeamRouter();
		expect(
			pick(wednesdayNoon, [steady, expiring(0.45)], "run", router),
		).toEqual(["steady", "expiring"]);
		expect(
			pick(wednesdayNight, [steady, expiring(0.45)], "run", router),
		).toEqual(["steady", "expiring"]);
	});
});

describe("getSeatRefusal for a caller's own policy", () => {
	function refusal(now: number, accounts: Account[]) {
		setSystemTime(new Date(now));
		return getSeatRefusal(
			{ id: "refused", method: "POST", path: "/v1/messages", timestamp: now },
			{
				providerName: "claude-code",
				provider,
				runtime: { quotaThreshold: 0.98, pool },
				dbOps: { getAccountsByProvider: () => accounts },
			} as unknown as ResolvedPoolContext,
			(fleet) => fleet,
			null,
			"box",
		);
	}

	it("names the caller's weekly ceiling by day and its night pacing by night", () => {
		expect(refusal(wednesdayNoon, [seat("a", 0.6)])).toEqual({
			cause: "caller-ceiling",
			at: mondayReset,
		});
		expect(refusal(wednesdayNight, [seat("a", 0.4)])).toEqual({
			cause: "night",
			at: thursdayMorning,
		});
		expect(refusal(wednesdayNoon, [seat("a", 0.99)])).toEqual({
			cause: "quota",
			at: mondayReset,
		});
	});
});
