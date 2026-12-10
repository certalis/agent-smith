import { createHash } from "node:crypto";
import type { ProviderPoolSettings } from "@agent-smith/config";
import type { Provider } from "@agent-smith/providers";
import type { Account, AccountProvider } from "@agent-smith/types";
import { compareSeatUsage } from "./seat-usage";

const MAX_OPENING_BYTES = 64 * 1024;
const PIN_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

export type TeamRoutingRequest = {
	body: ArrayBuffer | null;
	callerId?: string;
	contentType: string | null;
	manualAccountName?: string;
	apiKeyAccounts?: boolean;
	model: string | undefined;
	pinBucket?: string;
	pinScope?: string;
	lookupOpeningDigest?: string | null;
	seatPinLookup?: object;
	provider: AccountProvider;
	sessionId: string | null;
};

export type ConversationPinStore = {
	countConversationPinsByAccount(activeSince: number): Map<string, number>;
	deleteExpiredConversationPins(before: number): void;
	getConversationPin(pinKey: string): ConversationPin | null;
	upsertConversationPin(
		pinKey: string,
		accountId: string,
		lastSeenAt: number,
	): void;
};

type ConversationPin = {
	accountId: string;
	lastSeenAt: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getOpeningDigest(
	request: TeamRoutingRequest,
	provider: Provider,
): string | null {
	if (
		!request.body ||
		request.body.byteLength > MAX_OPENING_BYTES ||
		!request.contentType?.toLowerCase().includes("application/json")
	) {
		return null;
	}

	try {
		const parsed = JSON.parse(
			new TextDecoder().decode(request.body),
		) as unknown;
		if (!isRecord(parsed)) return null;
		const opening = provider.getConversationOpening?.(parsed);
		if (opening === null) return null;
		return createHash("sha256").update(JSON.stringify(opening)).digest("hex");
	} catch {
		return null;
	}
}

function pinKey(
	request: TeamRoutingRequest,
	provider: Provider,
): string | null {
	if (!request.sessionId) return null;
	const digest =
		(request.lookupOpeningDigest !== undefined
			? request.lookupOpeningDigest
			: getOpeningDigest(request, provider)) ?? "no-opening";
	return createHash("sha256")
		.update(
			[
				request.pinScope ?? request.provider,
				request.pinBucket ?? provider.weeklyBucketFor(request.model) ?? "",
				request.sessionId,
				digest,
			].join("\u0000"),
		)
		.digest("hex");
}

export function isAllowlisted(
	account: Account,
	config: ProviderPoolSettings,
): boolean {
	return (
		account.auth_method === "oauth" &&
		account.account_uuid !== null &&
		account.account_uuid !== undefined &&
		config.allowlistedAccountUuids.includes(account.account_uuid)
	);
}

function soonestToUseUp(
	accounts: Account[],
	useUpResetAt: (account: Account) => number,
): Account[] {
	const soonest = Math.min(...accounts.map(useUpResetAt));
	return soonest === Number.POSITIVE_INFINITY
		? accounts
		: accounts.filter((account) => useUpResetAt(account) === soonest);
}

function ownSeatsIfAny(
	accounts: Account[],
	isOwnSeat: (account: Account) => boolean,
): Account[] {
	const own = accounts.filter(isOwnSeat);
	return own.length > 0 ? own : accounts;
}

/**
 * Seat ordering and conversation pins for team routing. It intentionally knows nothing
 * about provider HTTP details or database SQL.
 */
export class TeamRouter {
	private readonly inFlight = new Map<string, number>();
	private readonly pins = new Map<string, ConversationPin>();
	private readonly pinLookups = new WeakMap<
		object,
		{ accountId: string | undefined }
	>();
	private readonly cleanedLookups = new WeakSet<object>();

	/**
	 * `useUpResetAt` gives the reset of quota the caller should use up first,
	 * and `isOwnSeat` the seats reserved to the caller, which come next: their
	 * allowance carries over while expiring quota is lost. Pins still hold.
	 */
	order(
		accounts: Account[],
		request: TeamRoutingRequest | undefined,
		config: ProviderPoolSettings,
		provider: Provider,
		store?: ConversationPinStore,
		now: number = Date.now(),
		useUpResetAt: (account: Account) => number = () => Number.POSITIVE_INFINITY,
		isOwnSeat: (account: Account) => boolean = () => false,
	): Account[] {
		if (!config.enabled || !request) return accounts;
		this.removeExpiredPinsOnce(request, now, store);

		const eligible = this.eligibleAccounts(accounts, request, config);
		if (eligible.length === 0) return [];

		const key = pinKey(request, provider);
		const pinnedId = this.getPinnedAccountId(
			request,
			config,
			provider,
			store,
			now,
		);
		const pinned = pinnedId
			? eligible.find((account) => account.id === pinnedId)
			: undefined;
		if (pinned && key) {
			this.touchPin(key, pinned.id, now, store);
			return [
				pinned,
				...eligible.filter((account) => account.id !== pinned.id),
			];
		}

		if (!config.distributionEnabled || !key) return eligible;

		const selected = this.leastUsedPriorityAccount(
			ownSeatsIfAny(soonestToUseUp(eligible, useUpResetAt), isOwnSeat),
			compareSeatUsage(
				provider,
				request.model,
				now,
				config.preferExpiringQuota,
			),
			store?.countConversationPinsByAccount(now - PIN_TTL_MS),
		);
		this.touchPin(key, selected.id, now, store);
		return [
			selected,
			...eligible.filter((account) => account.id !== selected.id),
		];
	}

	/** Applies the account-safety part of team routing without creating a pin. */
	eligibleAccounts(
		accounts: Account[],
		request: TeamRoutingRequest | undefined,
		config: ProviderPoolSettings,
	): Account[] {
		if (!config.enabled) return accounts;
		const eligible = accounts.filter(
			(account) =>
				isAllowlisted(account, config) ||
				(request?.apiKeyAccounts === true && account.auth_method === "api_key"),
		);
		if (!request?.manualAccountName) return eligible;
		return eligible.filter(
			(account) => account.name === request.manualAccountName,
		);
	}

	/** Returns a still-valid pin without selecting or rebinding an account. */
	getPinnedAccountId(
		request: TeamRoutingRequest | undefined,
		config: ProviderPoolSettings,
		provider: Provider,
		store?: ConversationPinStore,
		now: number = Date.now(),
	): string | undefined {
		if (!config.enabled || !request?.sessionId || request.manualAccountName) {
			return undefined;
		}
		const lookup = request.seatPinLookup;
		const cached = lookup ? this.pinLookups.get(lookup) : undefined;
		if (cached) return cached.accountId;
		this.removeExpiredPinsOnce(request, now, store);
		const key = this.getConversationPinKey(request, config, provider);
		const accountId = key
			? (this.pins.get(key) ?? store?.getConversationPin(key))?.accountId
			: undefined;
		if (lookup) this.pinLookups.set(lookup, { accountId });
		return accountId;
	}

	/** Returns the durable, opaque conversation key for account-seat pins. */
	getConversationPinKey(
		request: TeamRoutingRequest | undefined,
		_config: ProviderPoolSettings,
		provider: Provider,
	): string | undefined {
		if (!request?.sessionId || request.manualAccountName) {
			return undefined;
		}
		return pinKey(request, provider) ?? undefined;
	}

	begin(accountId: string): void {
		this.inFlight.set(accountId, (this.inFlight.get(accountId) ?? 0) + 1);
	}

	end(accountId: string): void {
		const current = this.inFlight.get(accountId) ?? 0;
		if (current <= 1) {
			this.inFlight.delete(accountId);
			return;
		}
		this.inFlight.set(accountId, current - 1);
	}

	/** Move a conversation only after its prior account became ineligible. */
	rebind(
		request: TeamRoutingRequest | undefined,
		accountId: string,
		config: ProviderPoolSettings,
		provider: Provider,
		store?: ConversationPinStore,
		now: number = Date.now(),
	): void {
		if (!config.enabled || request?.manualAccountName) return;
		const key = request
			? pinKey({ ...request, lookupOpeningDigest: undefined }, provider)
			: null;
		if (key) this.touchPin(key, accountId, now, store);
	}

	private activePins(
		accountId: string,
		persistedCounts: ReadonlyMap<string, number> | undefined,
	): number {
		if (persistedCounts) return persistedCounts.get(accountId) ?? 0;
		return [...this.pins.values()].filter((pin) => pin.accountId === accountId)
			.length;
	}

	private leastUsedPriorityAccount(
		accounts: Account[],
		byUsage: (left: Account, right: Account) => number,
		persistedCounts: ReadonlyMap<string, number> | undefined,
	): Account {
		const priority = Math.min(
			...accounts.map((account) => account.priority ?? 0),
		);
		const tier = accounts.filter(
			(account) => (account.priority ?? 0) === priority,
		);
		return [...tier].sort(
			(left, right) =>
				byUsage(left, right) ||
				this.activePins(left.id, persistedCounts) -
					this.activePins(right.id, persistedCounts) ||
				(this.inFlight.get(left.id) ?? 0) -
					(this.inFlight.get(right.id) ?? 0) ||
				left.name.localeCompare(right.name),
		)[0] as Account;
	}

	private removeExpiredPinsOnce(
		request: TeamRoutingRequest,
		now: number,
		store?: ConversationPinStore,
	): void {
		const lookup = request.seatPinLookup;
		if (lookup && this.cleanedLookups.has(lookup)) return;
		for (const [key, pin] of this.pins) {
			if (now - pin.lastSeenAt > PIN_TTL_MS) this.pins.delete(key);
		}
		store?.deleteExpiredConversationPins(now - PIN_TTL_MS);
		if (lookup) this.cleanedLookups.add(lookup);
	}

	private touchPin(
		key: string,
		accountId: string,
		now: number,
		store?: ConversationPinStore,
	): void {
		this.pins.set(key, { accountId, lastSeenAt: now });
		store?.upsertConversationPin(key, accountId, now);
	}
}
