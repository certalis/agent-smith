import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { POOL_DEFAULTS, type ProviderPoolSettings } from "@agent-smith/config";
import type { Account, AccountProvider, RequestMeta } from "@agent-smith/types";
import type { ResolvedPoolContext } from "../pool-context";
import {
	getProviderCallerStatus,
	getSeatRefusal,
	getSoonestQuotaReset,
	selectAccountsForRequest,
} from "./account-selector";

afterEach(() => setSystemTime());

const quotaProvider = {
	quotaBucketsFor: () => undefined,
	isWeeklyBucket: () => false,
};

function createAccount(
	id: string,
	name: string,
	provider: AccountProvider,
): Account {
	return {
		id,
		name,
		provider,
		auth_method: "api_key",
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
	};
}

describe("selectAccountsForRequest", () => {
	it("filters accounts using the resolved provider name", () => {
		const seenProviders: string[][] = [];
		const meta: RequestMeta = {
			id: "request-1",
			method: "POST",
			path: "/v1/openai/responses",
			timestamp: Date.now(),
		};
		const ctx = {
			providerName: "openai",
			provider: quotaProvider,
			runtime: { quotaThreshold: 0.98 },
			strategy: {
				select(accounts: Account[]) {
					seenProviders.push(accounts.map((account) => account.provider));
					return accounts;
				},
			},
			dbOps: {
				getAvailableAccountsByProvider(provider: AccountProvider) {
					return [
						createAccount("a1", "anthropic-account", "anthropic"),
						createAccount("o1", "openai-account", "openai"),
					].filter((account) => account.provider === provider);
				},
			},
		} as unknown as ResolvedPoolContext;

		const selected = selectAccountsForRequest(meta, ctx);

		expect(seenProviders).toEqual([["openai"]]);
		expect(selected.map((account) => account.name)).toEqual(["openai-account"]);
	});

	it("orders new account choices by the lowest persisted priority", () => {
		const meta: RequestMeta = {
			id: "request-priority",
			method: "POST",
			path: "/v1/claude-code/v1/messages",
			timestamp: Date.now(),
		};
		const ctx = {
			providerName: "claude-code",
			provider: quotaProvider,
			runtime: { quotaThreshold: 0.98 },
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAvailableAccountsByProvider() {
					return [
						Object.assign(createAccount("a", "later", "claude-code"), {
							priority: 5,
						}),
						Object.assign(createAccount("b", "sooner", "claude-code"), {
							priority: 1,
						}),
					];
				},
			},
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(meta, ctx).map((account) => account.name),
		).toEqual(["sooner", "later"]);
	});

	it("reports the reset of a fresh quota window that actually blocks the request", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const account = Object.assign(
			createAccount("a", "partly-spent", "claude-code"),
			{
				quota_state: {
					windows: {
						unified5h: {
							resetAt: now + 60_000,
							seenAt: now,
							status: "allowed" as const,
							utilization: 0.2,
						},
						unified7d: {
							resetAt: now + 120_000,
							seenAt: now,
							status: "rejected" as const,
							utilization: null,
						},
					},
				},
			},
		);
		const ctx = {
			providerName: "claude-code",
			provider: quotaProvider,
			runtime: { quotaThreshold: 0.98 },
			dbOps: { getAccountsByProvider: () => [account] },
		} as unknown as ResolvedPoolContext;

		expect(
			getSoonestQuotaReset(
				{
					id: "request-reset",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
					model: "claude-retired",
				},
				ctx,
			),
		).toBe(now + 120_000);
	});

	describe("getSeatRefusal", () => {
		const now = 1_700_000_000_000;
		const meta: RequestMeta = {
			id: "request-refused",
			method: "POST",
			path: "/v1/claude-code/v1/messages",
			timestamp: now,
		};
		const seat = (name: string, extra: Partial<Account> = {}) =>
			Object.assign(createAccount(name, name, "claude-code"), extra);
		const spentUntil = (resetAt: number) => ({
			quota_state: {
				windows: {
					unified5h: {
						resetAt,
						seenAt: now,
						status: "rejected" as const,
						utilization: null,
					},
				},
			},
		});
		const refusal = (accounts: Account[], threadAccountId: string | null) => {
			setSystemTime(new Date(now));
			return getSeatRefusal(
				meta,
				{
					providerName: "claude-code",
					provider: quotaProvider,
					runtime: { quotaThreshold: 0.98 },
					dbOps: { getAccountsByProvider: () => accounts },
				} as unknown as ResolvedPoolContext,
				(fleet) => fleet,
				threadAccountId,
			);
		};

		it("names when a seat with quota left stops cooling, never a seat out of quota", () => {
			expect(
				refusal(
					[
						seat("later", { rate_limited_until: now + 60_000 }),
						seat("sooner", { rate_limited_until: now + 30_000 }),
						seat("spent-sooner", {
							rate_limited_until: now + 1_000,
							...spentUntil(now + 3_600_000),
						}),
					],
					null,
				),
			).toEqual({ cause: "cooling", at: now + 30_001 });
			expect(
				refusal(
					[
						seat("spent", {
							rate_limited_until: now + 30_000,
							...spentUntil(now + 3_600_000),
						}),
					],
					null,
				),
			).toEqual({ cause: "quota", at: now + 3_600_000 });
		});

		it("waits for a thread's spent seat while another seat has quota left", () => {
			const bound = seat("bound", spentUntil(now + 600_000));
			expect(refusal([bound, seat("free")], "bound")).toEqual({
				cause: "thread",
				at: now + 600_000,
			});
			expect(
				refusal(
					[seat("bound", { rate_limited_until: now + 20_000 }), seat("free")],
					"bound",
				),
			).toEqual({ cause: "cooling", at: now + 20_001 });
			expect(
				refusal([bound, seat("spent", spentUntil(now + 60_000))], "bound"),
			).toEqual({ cause: "quota", at: now + 600_000 });
		});
	});

	it("waits for the last of a seat's blocking windows, not the first", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const rejectedUntil = (resetAt: number) => ({
			resetAt,
			seenAt: now,
			status: "rejected" as const,
			utilization: null,
		});
		const account = Object.assign(createAccount("a", "spent", "claude-code"), {
			quota_state: {
				windows: {
					unified5h: rejectedUntil(now + 60_000),
					unified7d: rejectedUntil(now + 120_000),
				},
			},
		});
		const ctx = {
			providerName: "claude-code",
			provider: quotaProvider,
			runtime: { quotaThreshold: 0.98 },
			dbOps: { getAccountsByProvider: () => [account] },
		} as unknown as ResolvedPoolContext;

		expect(
			getSoonestQuotaReset(
				{
					id: "request-two-windows",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
			),
		).toBe(now + 120_000);
	});

	it("reconsiders a rejected quota window once its reset is reached", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now + 1_000));
		const account = Object.assign(createAccount("a", "ready", "claude-code"), {
			auth_method: "oauth" as const,
			account_uuid: "seat",
			quota_state: {
				windows: {
					unified5h: {
						resetAt: now + 1_000,
						seenAt: now,
						status: "rejected",
						utilization: 1,
					},
				},
			},
		});
		const ctx = {
			providerName: "claude-code",
			provider: quotaProvider,
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: ["seat"],
					weeklyMaxUsage: 0.9,
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAvailableAccountsByProvider: () => [account],
				getEnrollmentContact: () => undefined,
			},
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;
		expect(
			selectAccountsForRequest(
				{
					id: "after-reset",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
			),
		).toEqual([account]);
	});

	it("keeps a stale pooled quota rejection blocked until its reset", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const capped = Object.assign(
			createAccount("capped", "stale-rejection", "claude-code"),
			{
				auth_method: "oauth" as const,
				account_uuid: "capped-seat",
				quota_state: {
					windows: {
						unified5h: {
							resetAt: now + 60_000,
							seenAt: now - 30 * 60_000 - 1,
							status: "rejected" as const,
							utilization: null,
						},
					},
				},
			},
		);
		const available = Object.assign(
			createAccount("available", "fresh-seat", "claude-code"),
			{ auth_method: "oauth" as const, account_uuid: "available-seat" },
		);
		const ctx = {
			providerName: "claude-code",
			provider: quotaProvider,
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: ["capped-seat", "available-seat"],
					weeklyMaxUsage: 0.9,
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: { getAvailableAccountsByProvider: () => [capped, available] },
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(
				{
					id: "stale-at-cap",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
			).map((account) => account.name),
		).toEqual(["fresh-seat"]);
	});

	it("does not indefinitely block a stale pooled rejection without a reset", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const staleUnknownReset = Object.assign(
			createAccount("unknown-reset", "stale-unknown-reset", "claude-code"),
			{
				auth_method: "oauth" as const,
				account_uuid: "unknown-reset-seat",
				quota_state: {
					windows: {
						unified5h: {
							resetAt: null,
							seenAt: now - 30 * 60_000 - 1,
							status: "rejected" as const,
							utilization: null,
						},
					},
				},
			},
		);
		const ctx = {
			providerName: "claude-code",
			provider: quotaProvider,
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: ["unknown-reset-seat"],
					weeklyMaxUsage: 0.9,
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: { getAvailableAccountsByProvider: () => [staleUnknownReset] },
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(
				{
					id: "stale-unknown-reset",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
			).map((account) => account.name),
		).toEqual(["stale-unknown-reset"]);
	});

	it("uses the resolved provider's quota buckets to filter accounts", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const account = Object.assign(createAccount("a", "spent", "claude-code"), {
			quota_state: {
				windows: {
					providerWeekly: {
						resetAt: now + 60_000,
						seenAt: now,
						status: "rejected" as const,
						utilization: null,
					},
				},
			},
		});
		const ctx = {
			providerName: "claude-code",
			provider: { quotaBucketsFor: () => ["providerWeekly"] },
			quotaProbeAt: new Map([["claude-code", now]]),
			runtime: {
				quotaThreshold: 0.98,
				pool: { ...POOL_DEFAULTS, blockWhenAllFull: false },
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAvailableAccountsByProvider: () => [account],
				getEnrollmentContact: () => undefined,
			},
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(
				{
					id: "provider-buckets",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
			),
		).toEqual([]);
	});

	it("uses the default cap when a device name shadows an object property", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const account = Object.assign(createAccount("a", "spent", "claude-code"), {
			auth_method: "oauth" as const,
			account_uuid: "seat",
			quota_state: {
				windows: {
					unified7d: {
						resetAt: now + 60_000,
						seenAt: now,
						status: "allowed" as const,
						utilization: 0.96,
					},
				},
			},
		});
		const ctx = {
			providerName: "claude-code",
			provider: {
				quotaBucketsFor: () => undefined,
				isWeeklyBucket: (bucket: string) => bucket === "unified7d",
			},
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: ["seat"],
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAvailableAccountsByProvider: () => [account],
				getEnrollmentContact: () => undefined,
			},
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(
				{
					id: "constructor-cap",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
				{
					body: null,
					callerId: "toString",
					contentType: null,
					model: undefined,
					provider: "claude-code",
					sessionId: null,
				},
			),
		).toEqual([]);
	});

	it("uses a 100% account cap instead of the default weekly cap", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const account = Object.assign(createAccount("a", "spent", "claude-code"), {
			auth_method: "oauth" as const,
			account_uuid: "seat",
			quota_state: {
				windows: {
					unified7d: {
						resetAt: now + 60_000,
						seenAt: now,
						status: "allowed" as const,
						utilization: 0.99,
					},
				},
			},
		});
		const ctx = {
			providerName: "claude-code",
			provider: {
				quotaBucketsFor: () => undefined,
				isWeeklyBucket: (bucket: string) => bucket === "unified7d",
			},
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: ["seat"],
					weeklyMaxUsageByEmail: { "full@example.test": 1 },
					callerWeeklyMaxUsage: { alice: 0.9 },
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAvailableAccountsByProvider: () => [account],
				getEnrollmentContact: () => ({ email: "full@example.test" }),
			},
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(
				{
					id: "full-account-cap",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
			),
		).toEqual([account]);
		expect(
			selectAccountsForRequest(
				{
					id: "caller-account-cap",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
				{
					body: null,
					callerId: "alice",
					contentType: null,
					model: undefined,
					provider: "claude-code",
					sessionId: null,
				},
			),
		).toEqual([]);
	});

	it("keeps the fleet threshold for ordinary pooled caps", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const account = Object.assign(createAccount("a", "spent", "claude-code"), {
			auth_method: "oauth" as const,
			account_uuid: "seat",
			quota_state: {
				windows: {
					unified5h: {
						resetAt: now + 60_000,
						seenAt: now,
						status: "allowed" as const,
						utilization: 0.85,
					},
				},
			},
		});
		const ctx = {
			providerName: "claude-code",
			provider: {
				quotaBucketsFor: () => undefined,
				isWeeklyBucket: () => false,
			},
			runtime: {
				quotaThreshold: 0.8,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: ["seat"],
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAvailableAccountsByProvider: () => [account],
				getEnrollmentContact: () => undefined,
			},
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(
				{
					id: "fleet-threshold",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
			),
		).toEqual([]);
	});

	describe("five-hour cap by enrolled email", () => {
		const now = 1_700_000_000_000;
		const window = (resetAt: number, utilization: number) => ({
			resetAt,
			seenAt: now,
			status: "allowed" as const,
			utilization,
		});
		const seat = (name: string, fiveHour: number, weekly = 0) =>
			Object.assign(createAccount(name, name, "claude-code"), {
				auth_method: "oauth" as const,
				account_uuid: name,
				quota_state: {
					windows: {
						unified5h: window(now + 60_000, fiveHour),
						unified7d: window(now + 120_000, weekly),
					},
				},
			});
		function servedSeats(
			seats: Account[],
			pool: { maxUsage: number; maxUsageByEmail: Record<string, number> },
			callerId?: string,
		): string[] {
			setSystemTime(new Date(now));
			const ctx = {
				providerName: "claude-code",
				provider: {
					quotaBucketsFor: () => undefined,
					isWeeklyBucket: (bucket: string) => bucket === "unified7d",
				},
				runtime: {
					quotaThreshold: 0.98,
					pool: {
						...POOL_DEFAULTS,
						enabled: true,
						allowlistedAccountUuids: seats.map(
							(account) => account.account_uuid,
						),
						...pool,
					},
				},
				strategy: { select: (accounts: Account[]) => accounts },
				dbOps: {
					getAvailableAccountsByProvider: () => seats,
					getEnrollmentContact: (accountId: string) => ({
						email: `${accountId}@Example.test `,
					}),
				},
				teamRouter: { order: (accounts: Account[]) => accounts },
			} as unknown as ResolvedPoolContext;
			return selectAccountsForRequest(
				{
					id: "five-hour-email-cap",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					timestamp: now,
				},
				ctx,
				callerId === undefined
					? undefined
					: {
							body: null,
							callerId,
							contentType: null,
							model: undefined,
							provider: "claude-code",
							sessionId: null,
						},
			).map((account) => account.name);
		}

		it("skips an account once its five-hour use reaches its own cap", () => {
			expect(
				servedSeats([seat("capped", 0.5), seat("other", 0.5)], {
					maxUsage: 0.9,
					maxUsageByEmail: { "capped@example.test": 0.5 },
				}),
			).toEqual(["other"]);
		});

		it("applies a cap below the pool cap to every caller", () => {
			const seats = [seat("capped", 0.6), seat("other", 0.6)];
			const pool = {
				maxUsage: 0.9,
				maxUsageByEmail: { "capped@example.test": 0.5 },
			};
			expect(servedSeats(seats, pool)).toEqual(["other"]);
			expect(servedSeats(seats, pool, "alice")).toEqual(["other"]);
		});

		it("keeps the pool cap when the account cap is above it", () => {
			expect(
				servedSeats([seat("capped", 0.6)], {
					maxUsage: 0.5,
					maxUsageByEmail: { "capped@example.test": 0.8 },
				}),
			).toEqual([]);
		});

		it("leaves weekly windows to the weekly caps", () => {
			expect(
				servedSeats([seat("capped", 0.1, 0.6)], {
					maxUsage: 0.9,
					maxUsageByEmail: { "capped@example.test": 0.5 },
				}),
			).toEqual(["capped"]);
		});
	});

	it("does not use a caller-capped weekly family for revalidation", () => {
		const now = 1_700_000_000_000;
		setSystemTime(new Date(now));
		const account = Object.assign(createAccount("a", "spent", "claude-code"), {
			auth_method: "oauth" as const,
			account_uuid: "seat",
			quota_state: {
				windows: {
					unified7dSonnet: {
						resetAt: now + 60_000,
						seenAt: now,
						status: "allowed" as const,
						utilization: 0.8,
					},
				},
			},
		});
		const ctx = {
			providerName: "claude-code",
			provider: {
				quotaBucketsFor: (model: string | undefined) =>
					model === "sonnet" ? ["unified7dSonnet"] : [],
				isWeeklyBucket: () => true,
			},
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					blockWhenAllFull: false,
					enabled: true,
					allowlistedAccountUuids: ["seat"],
					callerWeeklyMaxUsage: { alice: 0.7 },
				},
			},
			quotaProbeAt: new Map<string, number>(),
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAvailableAccountsByProvider: () => [account],
				getEnrollmentContact: () => undefined,
			},
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;

		expect(
			selectAccountsForRequest(
				{
					id: "family-revalidation",
					method: "POST",
					path: "/v1/claude-code/v1/messages",
					model: "sonnet",
					timestamp: now,
				},
				ctx,
				{
					body: null,
					callerId: "alice",
					contentType: null,
					model: "sonnet",
					provider: "claude-code",
					sessionId: null,
				},
			),
		).toEqual([]);
	});
});

describe("owner-only accounts", () => {
	const now = 1_700_000_000_000;
	const seatReset = now + 60 * 60 * 1_000;

	function seat(name: string, fiveHour: number): Account {
		return Object.assign(createAccount(name, name, "claude-code"), {
			auth_method: "oauth" as const,
			account_uuid: name,
			quota_state: {
				windows: {
					unified5h: {
						resetAt: seatReset,
						seenAt: now,
						status: "allowed" as const,
						utilization: fiveHour,
					},
				},
			},
		});
	}

	function poolContext(seats: Account[]) {
		return {
			providerName: "claude-code",
			provider: quotaProvider,
			providerRegistry: { getProvider: () => quotaProvider },
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: seats.map((account) => account.name),
					ownerDevicesByEmail: { "owned@example.test": ["dev-laptop"] },
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAccountsByProvider: () => seats,
				getAvailableAccountsByProvider: () => seats,
				getEnrollmentContact: (accountId: string) => ({
					email: ` ${accountId}@Example.test `,
				}),
			},
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;
	}

	function servedTo(seats: Account[], callerId?: string): string[] {
		setSystemTime(new Date(now));
		return selectAccountsForRequest(
			{
				id: "owner-only",
				method: "POST",
				path: "/v1/claude-code/v1/messages",
				timestamp: now,
			},
			poolContext(seats),
			{
				body: null,
				callerId,
				contentType: null,
				model: undefined,
				provider: "claude-code",
				sessionId: null,
			},
		).map((account) => account.name);
	}

	it("serves the account to a device listed for its owner", () => {
		expect(
			servedTo([seat("owned", 0.1), seat("shared", 0.2)], "dev-laptop"),
		).toEqual(["owned", "shared"]);
	});

	it("skips the account for another device and for a request without a device key", () => {
		const seats = [seat("owned", 0.1), seat("shared", 0.2)];
		expect(servedTo(seats, "alice-laptop")).toEqual(["shared"]);
		expect(servedTo(seats)).toEqual(["shared"]);
	});

	it("answers a non-owner as a full pool when only the owner-only account is left", () => {
		const seats = [seat("owned", 0.1), seat("shared", 0.95)];
		expect(servedTo(seats, "alice-laptop")).toEqual([]);
		expect(servedTo(seats, "dev-laptop")).toEqual(["owned"]);
		const statusFor = (callerId: string) =>
			getProviderCallerStatus(
				"claude-code",
				undefined,
				callerId,
				poolContext(seats),
				false,
				false,
			);
		expect(statusFor("alice-laptop")).toMatchObject({
			servableSeats: 0,
			retryAt: seatReset,
		});
		expect(statusFor("dev-laptop")).toMatchObject({
			servableSeats: 1,
			retryAt: null,
		});
	});
});

describe("a thread continuation on its own seat", () => {
	const now = 1_700_000_000_000;
	const fiveHourReset = now + 10 * 60_000;
	const weeklyReset = now + 3 * 24 * 60 * 60_000;
	const meta: RequestMeta = {
		id: "continuation",
		method: "POST",
		path: "/v1/claude-code/v1/messages",
		timestamp: now,
	};

	function seat(name: string, fiveHour: number, weekly = 0.5): Account {
		const window = (resetAt: number, utilization: number) => ({
			resetAt,
			seenAt: now,
			status: "allowed" as const,
			utilization,
		});
		return Object.assign(createAccount(name, name, "claude-code"), {
			auth_method: "oauth" as const,
			account_uuid: name,
			quota_state: {
				windows: {
					unified5h: window(fiveHourReset, fiveHour),
					unified7d: window(weeklyReset, weekly),
				},
			},
		});
	}

	function poolContext(
		seats: Account[],
		pool: Partial<ProviderPoolSettings> = {},
	): ResolvedPoolContext {
		const provider = {
			quotaBucketsFor: () => undefined,
			isWeeklyBucket: (bucket: string) => bucket === "unified7d",
			isFiveHourBucket: (bucket: string) => bucket === "unified5h",
		};
		return {
			providerName: "claude-code",
			provider,
			providerRegistry: { getProvider: () => provider },
			runtime: {
				quotaThreshold: 0.98,
				pool: {
					...POOL_DEFAULTS,
					enabled: true,
					allowlistedAccountUuids: seats.map((account) => account.name),
					...pool,
				},
			},
			strategy: { select: (accounts: Account[]) => accounts },
			dbOps: {
				getAccountsByProvider: () => seats,
				getAvailableAccountsByProvider: () => seats,
				getEnrollmentContact: (accountId: string) => ({
					email: `${accountId}@example.test`,
				}),
			},
			teamRouter: { order: (accounts: Account[]) => accounts },
		} as unknown as ResolvedPoolContext;
	}

	function served(
		seats: Account[],
		threadAccountId: string | null,
		pool: Partial<ProviderPoolSettings> = {},
	): string[] {
		setSystemTime(new Date(now));
		return selectAccountsForRequest(
			meta,
			poolContext(seats, pool),
			{
				body: null,
				callerId: "alice",
				contentType: null,
				model: undefined,
				provider: "claude-code",
				sessionId: "session",
			},
			{ threadAccountId },
		).map((account) => account.name);
	}

	it("passes the pool's five-hour, weekly and fleet ceilings, while a new request and pool status do not", () => {
		const seats = [seat("bound", 0.93, 0.99), seat("other", 0.5)];
		expect(served(seats, "bound")).toEqual(["bound", "other"]);
		expect(served(seats, null)).toEqual(["other"]);
		expect(
			getProviderCallerStatus(
				"claude-code",
				undefined,
				"alice",
				poolContext(seats),
				false,
				false,
			),
		).toMatchObject({ servableSeats: 1 });
	});

	it.each([
		[
			"its five-hour email cap",
			seat("bound", 0.93),
			{ maxUsageByEmail: { "bound@example.test": 0.92 } },
		],
		[
			"its weekly email cap",
			seat("bound", 0.1, 0.85),
			{ weeklyMaxUsageByEmail: { "bound@example.test": 0.8 } },
		],
		[
			"the caller's weekly ceiling",
			seat("bound", 0.1, 0.75),
			{ callerWeeklyMaxUsage: { alice: 0.7 } },
		],
		["a full five-hour window", seat("bound", 1), {}],
		["a full weekly window", seat("bound", 0.1, 1), {}],
		[
			"its own switch threshold",
			Object.assign(seat("bound", 0.93), { switch_threshold: 0.92 }),
			{},
		],
	] satisfies Array<
		[string, Account, Partial<ProviderPoolSettings>]
	>)("stops at %s", (_, bound, pool) => {
		expect(served([bound, seat("other", 0.5)], "bound", pool)).toEqual([
			"other",
		]);
	});

	it("names the thread's wait by the window that truly blocks its seat", () => {
		setSystemTime(new Date(now));
		const seats = [seat("bound", 1, 0.97), seat("other", 0.5)];
		expect(
			getSeatRefusal(meta, poolContext(seats), (fleet) => fleet, "bound"),
		).toEqual({ cause: "thread", at: fiveHourReset });
	});
});
