import type { ProviderWire, RequestMeta } from "@agent-smith/types";
import type { ProviderCapacityBlock } from "./index";

export type RouteScope =
	| { kind: "pool-route"; wire: ProviderWire }
	| { kind: "direct"; provider: string };

/** The edge's read-only view; provider-choice headers are removed before forwarding. */
export type EdgeRequest = Readonly<{
	method: string;
	url: URL;
	headers: Headers;
	body: ArrayBuffer | null;
	meta: RequestMeta;
}>;

export type RouteRequest = {
	scope: RouteScope;
	edge: EdgeRequest;
	model?: string;
	callerId?: string;
	sessionId: string | null;
	openingDigest: string | null;
	seatHint?: string;
	apiKeyAccounts: boolean;
	inlineRateLimitRetry: boolean;
	/** Status reads only: price the caller's night budget, which sums a week of cost per seat. */
	readNightBudget?: boolean;
	signal: AbortSignal;
	beforeAttempt?: () => void;
};

export type Availability = {
	capacity:
		| { state: "available" }
		| {
				state: "blocked";
				block: ProviderCapacityBlock;
				fleetFull: boolean;
				fleetResetAt: number | null;
		  }
		| { state: "unknown" };
	holdsConversation: boolean;
	/** A valid conversation pin exists, possibly outside this route. */
	hasConversationPin?: boolean;
	threadRequest: boolean;
};

/** In recorded cost-equivalent USD. */
export type ProviderNightBudget = {
	night: boolean;
	/** The shared seats' night headroom; seats reserved to the caller are left out. */
	seatsCostEq: number;
	/** The headroom of the seats reserved to the caller, under their own caps, at any hour. */
	ownSeatsCostEq: number;
};

export type ProviderStatus = {
	/** Whether this provider has an enabled shared-seat pool. */
	poolEnabled: boolean;
	servableSeats: number;
	retryAt: number | null;
	admissionWaitMs: number;
	/** Absent when the caller has neither a night policy nor a seat of its own on this provider. */
	nightBudget?: ProviderNightBudget;
};

/**
 * Why no seat a request may use serves it now. `cooling` and `thread` clear by
 * themselves while the caller keeps a seat with quota left; `quota`,
 * `caller-ceiling` and `night` hold until a quota window resets or the night
 * ends on a seat the caller may use.
 */
export type SeatRefusalCause =
	| "cooling"
	| "thread"
	| "quota"
	| "caller-ceiling"
	| "night";

export type SeatRefusal = {
	cause: SeatRefusalCause;
	/** The soonest time a seat this request may use serves again. */
	at: number;
};

export type ServeOutcome =
	| { kind: "final"; response: Response; providerServed: boolean }
	| {
			kind: "exhausted";
			reason:
				| "capacity-block"
				| "quota"
				| "upstream-failure"
				| "transport"
				| "all-failed"
				| "no-eligible-account";
			block?: ProviderCapacityBlock;
			retryAt?: number | null;
			/** Null when no seat this request may use serves again at a known time. */
			refusal?: SeatRefusal | null;
			fleetFull?: boolean;
			fleetResetAt?: number | null;
			attemptedAccounts?: number;
			forward?: () => Promise<Response>;
			discard?: () => Promise<void>;
	  };

/** Opaque websocket attempts are created by the edge executor, without exposing accounts to routing. */
export type SessionOutcome =
	| {
			kind: "prepared";
			session: {
				close(): void;
				next(): Promise<{ handle: object; attemptNumber: number } | null>;
			};
	  }
	| { kind: "unavailable"; reason: string };

export interface RoutedProvider {
	readonly name: string;
	readonly wire: ProviderWire;
	mapModel(model: string | undefined): string | undefined | null;
	conversationAffinity(request: RouteRequest): Promise<{
		holdsConversation: boolean;
		hasConversationPin: boolean;
	}>;
	availability(request: RouteRequest): Promise<Availability>;
	status(request: RouteRequest): Promise<ProviderStatus>;
	serve(request: RouteRequest): Promise<ServeOutcome>;
	openSession?(request: RouteRequest): Promise<SessionOutcome>;
}
