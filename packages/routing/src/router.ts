import type {
	ProviderCapacityBlock,
	ProviderStatus,
	RoutedProvider,
	RouteRequest,
	SeatRefusal,
	SeatRefusalCause,
	ServeOutcome,
} from "@agent-smith/capacity";
import { transientRefusalHeaders } from "@agent-smith/http";
import {
	type ConversationProviderPreference,
	ConversationProviderRouting,
	type ConversationProviderRoutingStore,
} from "./conversation-provider-routing";
import {
	capacityChoices,
	createProviderCapacityProblem,
	createProviderChoiceProblem,
	interactiveProviderChoiceRequested,
	manualProviderChoiceRequested,
	type ProviderChoice,
	providerPromotionDeclined,
	providerWaitRequested,
	readProviderChoice,
	withProviderPromotionDetails,
	withServedProviderHeaders,
} from "./provider-choice";
import {
	higherRankedProviderChoices,
	preferProviders,
	selectPoolProviders,
} from "./provider-selection";

type Input = {
	route: RouteRequest;
	providers: readonly RoutedProvider[];
	headers: Headers;
	orderedFallback: boolean;
	apiKeyAccounts: "everyone" | "chooser_or_fallback";
	conversationKey?: string;
	holdSeconds?: number;
	waitUntil?: (time: number, signal: AbortSignal) => Promise<void>;
	onRouteFull?: (resetAt: number) => void;
	onDirectFull?: () => void;
	noEligible: () => Response;
	allFailed?: (attempts: number) => Response;
};

type PoolRoute = {
	input: Input;
	choices: ProviderChoice[];
	candidates: RoutedProvider[];
	interactive: boolean;
	requested: string | null;
	preference: ConversationProviderPreference | null;
};
type ExhaustedFacts = {
	firstBlock: ProviderCapacityBlock | undefined;
	soonestRetry: number | null;
	refusal: SeatRefusal | null;
	soonestFleetReset: number | null;
	everyFull: boolean;
};

export class Router {
	private readonly routing: ConversationProviderRouting;
	constructor(store: ConversationProviderRoutingStore) {
		this.routing = new ConversationProviderRouting(store);
	}

	async route(input: Input): Promise<Response> {
		if (input.route.scope.kind === "direct") return this.direct(input);
		const prepared = await this.preparePoolRoute(input);
		if (prepared instanceof Response) return prepared;
		const waiting = await this.waitForProvider(prepared);
		if (waiting) return waiting;
		return this.serveCandidates(prepared);
	}

	private async preparePoolRoute(input: Input): Promise<PoolRoute | Response> {
		const { route, providers, headers, conversationKey } = input;
		const interactive = interactiveProviderChoiceRequested(headers);
		route.apiKeyAccounts =
			input.apiKeyAccounts === "everyone" ||
			interactive ||
			input.orderedFallback;
		const choices = providers.map((provider) => ({
			provider: provider.name,
			model: provider.mapModel(route.model) ?? route.model ?? "",
		}));
		const affinities = await Promise.all(
			providers.map((provider) => provider.conversationAffinity(route)),
		);
		const pinnedProvider = providers.find(
			(_, index) => affinities[index]?.holdsConversation,
		)?.name;
		let preference = conversationKey
			? this.routing.getPreference(conversationKey)
			: null;
		if (
			interactive &&
			conversationKey &&
			preference &&
			providerPromotionDeclined(headers)
		) {
			this.routing.declinePromotion(conversationKey, Date.now());
			preference = this.routing.getPreference(conversationKey);
		}
		const requested = interactive
			? headers.get("x-agent-smith-provider-choice")
			: null;
		if (requested && !readProviderChoice(headers, choices))
			return new Response(
				"Selected provider is not available for this request",
				{ status: 409 },
			);
		if (interactive && manualProviderChoiceRequested(headers)) {
			const ordered = preferProviders(
				providers,
				(provider) => provider.name,
				pinnedProvider,
				preference?.provider,
			);
			const eligible = await this.availableProviders(input);
			return createProviderChoiceProblem({
				activeProvider: ordered[0]?.name ?? "",
				choices: choices.filter((choice) => eligible.has(choice.provider)),
			});
		}
		const candidates = selectPoolProviders(
			providers,
			(provider) => provider.name,
			{
				orderedFallback: !interactive && input.orderedFallback,
				pinnedProvider,
				hasUnmappedPin:
					!pinnedProvider &&
					affinities.some((affinity) => affinity.hasConversationPin),
				preferredProvider: preference?.provider,
				requestedProvider: requested,
			},
		);
		return { input, choices, candidates, interactive, requested, preference };
	}

	private async availableProviders(input: Input): Promise<Set<string>> {
		const snapshots = await Promise.all(
			input.providers.map((provider) => provider.availability(input.route)),
		);
		return new Set(
			input.providers.flatMap((provider, index) => {
				const snapshot = snapshots[index];
				return snapshot &&
					!snapshot.threadRequest &&
					snapshot.capacity.state !== "blocked"
					? [provider.name]
					: [];
			}),
		);
	}

	private async eligibleChoices(state: PoolRoute, blocked: string) {
		return capacityChoices(
			state.choices,
			blocked,
			await this.availableProviders(state.input),
		);
	}

	private async waitForProvider(state: PoolRoute): Promise<Response | null> {
		const { input, candidates, interactive } = state;
		const first = candidates[0];
		if (!interactive || !providerWaitRequested(input.headers) || !first)
			return null;
		const block = input.conversationKey
			? this.routing.getBlock(input.conversationKey, first.name)
			: null;
		const retryAt = block?.retryAt;
		const now = Date.now();
		if (
			retryAt !== undefined &&
			retryAt > now &&
			(await waitWithin(input, retryAt))
		) {
			const headers = new Headers(input.headers);
			headers.delete("x-agent-smith-provider-wait");
			return this.route({ ...input, headers });
		}
		if (retryAt === undefined || retryAt > now)
			return createProviderCapacityProblem({
				blockedProvider: first.name,
				category: block?.category ?? "unknown",
				choices: await this.eligibleChoices(state, first.name),
				...(retryAt !== undefined && { retryAt }),
			});
		return null;
	}

	private async serveCandidates(state: PoolRoute): Promise<Response> {
		const { input, candidates } = state;
		const unserved: Array<{
			provider: RoutedProvider;
			result: Extract<ServeOutcome, { kind: "exhausted" }>;
		}> = [];
		for (const [index, provider] of candidates.entries()) {
			const result = await provider.serve(input.route);
			if (result.kind === "final")
				return this.servedResponse(state, provider, result);
			if (
				result.reason === "capacity-block" &&
				result.block &&
				input.conversationKey
			)
				this.routing.recordBlock(
					input.conversationKey,
					provider.name,
					result.block,
					Date.now(),
				);
			if (
				result.reason !== "no-eligible-account" &&
				index === candidates.length - 1
			) {
				if (result.reason === "capacity-block" && result.block) {
					await result.discard?.();
					return createProviderCapacityProblem({
						blockedProvider: provider.name,
						category: result.block.category,
						choices: await this.eligibleChoices(state, provider.name),
						...(result.block.retryAt !== undefined && {
							retryAt: result.block.retryAt,
						}),
					});
				}
				return result.forward
					? await result.forward()
					: new Response("Bad Gateway", { status: 502 });
			}
			await result.discard?.();
			unserved.push({ provider, result });
		}
		return this.exhaustedResponse(
			state,
			await this.exhaustedFacts(input.route, unserved),
		);
	}

	private async exhaustedFacts(
		route: RouteRequest,
		unserved: Array<{
			provider: RoutedProvider;
			result: Extract<ServeOutcome, { kind: "exhausted" }>;
		}>,
	): Promise<ExhaustedFacts> {
		let firstBlock: ProviderCapacityBlock | undefined;
		let soonestRetry: number | null = null;
		let refusal: SeatRefusal | null = null;
		let soonestFleetReset: number | null = null;
		let everyFull = true;
		for (const { provider, result } of unserved) {
			refusal = firstRefusal(refusal, result.refusal ?? null);
			const needsCapacity =
				result.retryAt === undefined ||
				result.fleetFull === undefined ||
				result.fleetResetAt === undefined;
			const capacity = needsCapacity
				? (await provider.availability(route)).capacity
				: undefined;
			const blocked = capacity?.state === "blocked" ? capacity : undefined;
			firstBlock ??= result.block ?? blocked?.block;
			const retry =
				result.retryAt !== undefined
					? result.retryAt
					: (blocked?.block.retryAt ?? result.block?.retryAt ?? null);
			if (retry !== null && (soonestRetry === null || retry < soonestRetry))
				soonestRetry = retry;
			const reset =
				result.fleetResetAt !== undefined
					? result.fleetResetAt
					: (blocked?.fleetResetAt ?? null);
			if (
				reset !== null &&
				(soonestFleetReset === null || reset < soonestFleetReset)
			)
				soonestFleetReset = reset;
			everyFull &&= result.fleetFull ?? blocked?.fleetFull ?? false;
		}
		return {
			firstBlock,
			soonestRetry,
			refusal,
			soonestFleetReset,
			everyFull,
		};
	}

	private async servedResponse(
		state: PoolRoute,
		provider: RoutedProvider,
		result: Extract<ServeOutcome, { kind: "final" }>,
	): Promise<Response> {
		const { input, interactive, preference, requested, choices } = state;
		const { conversationKey, route } = input;
		if (result.providerServed && conversationKey) {
			this.routing.clearBlock(conversationKey, provider.name);
			if (requested)
				this.routing.selectProvider(conversationKey, provider.name, Date.now());
		}
		if (!interactive) return result.response;
		const served = withServedProviderHeaders(result.response, {
			provider: provider.name,
			model: provider.mapModel(route.model) ?? route.model ?? "",
		});
		if (
			!conversationKey ||
			!preference ||
			preference.promotionDeclined ||
			requested ||
			preference.provider !== provider.name
		)
			return served;
		return withProviderPromotionDetails(
			served,
			higherRankedProviderChoices(
				choices,
				provider.name,
				await this.availableProviders(input),
				(name) =>
					this.routing.canOfferProvider(conversationKey, name, Date.now()),
			),
		);
	}

	private async exhaustedResponse(
		state: PoolRoute,
		facts: ExhaustedFacts,
	): Promise<Response> {
		const { input, interactive, candidates } = state;
		const { firstBlock, soonestRetry, refusal, soonestFleetReset, everyFull } =
			facts;
		if (everyFull && soonestFleetReset !== null)
			input.onRouteFull?.(soonestFleetReset);
		const first = candidates[0];
		if (interactive && first)
			return createProviderCapacityProblem({
				blockedProvider: first.name,
				category: firstBlock?.category ?? "unknown",
				choices: await this.eligibleChoices(state, first.name),
				...((firstBlock?.retryAt ?? soonestRetry) != null && {
					retryAt: firstBlock?.retryAt ?? soonestRetry ?? undefined,
				}),
			});
		return seatRefusal(refusal, soonestRetry) ?? input.noEligible();
	}

	private async direct(input: Input): Promise<Response> {
		const provider = input.providers[0];
		if (!provider) return input.noEligible();
		input.route.apiKeyAccounts = input.apiKeyAccounts === "everyone";
		let result = await provider.serve(input.route);
		if (
			result.kind === "exhausted" &&
			result.reason === "no-eligible-account"
		) {
			input.onDirectFull?.();
			const retryAt = directRetryAt(result);
			if (retryAt !== null && (await waitWithin(input, retryAt)))
				result = await provider.serve(input.route);
			if (
				result.kind === "exhausted" &&
				result.reason === "no-eligible-account"
			)
				return (
					seatRefusal(result.refusal ?? null, directRetryAt(result)) ??
					input.noEligible()
				);
		}
		if (result.kind === "final") return result.response;
		if (result.forward) return result.forward();
		if (result.reason === "transport")
			return new Response("Bad Gateway", { status: 502 });
		return (
			input.allFailed?.(result.attemptedAccounts ?? 0) ??
			new Response("Bad Gateway", { status: 502 })
		);
	}
}

async function waitWithin(input: Input, retryAt: number): Promise<boolean> {
	if (
		!input.waitUntil ||
		(input.holdSeconds ?? 0) <= 0 ||
		retryAt - Date.now() > (input.holdSeconds ?? 0) * 1000
	)
		return false;
	await input.waitUntil(retryAt, input.route.signal);
	return true;
}

function secondsUntil(at: number): number {
	return Math.max(1, Math.ceil((at - Date.now()) / 1000));
}

function directRetryAt(
	result: Extract<ServeOutcome, { kind: "exhausted" }>,
): number | null {
	return (
		(result.retryAt !== undefined ? result.retryAt : result.block?.retryAt) ??
		null
	);
}

const REFUSAL_TEXT: Record<SeatRefusalCause, (seconds: number) => string> = {
	cooling: (seconds) =>
		`Every pooled account this request can use is cooling down with quota left; one serves again in ${seconds}s`,
	thread: (seconds) =>
		`This conversation's thread continues only on its own pooled account, which serves again in ${seconds}s`,
	quota: (seconds) =>
		`Every pooled account this request can use is out of quota; one serves again in ${seconds}s`,
	"caller-ceiling": (seconds) =>
		`Every pooled account this request can use is at this device's weekly ceiling; one serves again in ${seconds}s`,
	night: (seconds) =>
		`Night pacing holds every pooled account this device can use; one serves again in ${seconds}s`,
};

function clearsByItself(refusal: SeatRefusal): boolean {
	return refusal.cause === "cooling" || refusal.cause === "thread";
}

/** Across providers, a refusal a wait clears wins, then the sooner one. */
function firstRefusal(
	current: SeatRefusal | null,
	next: SeatRefusal | null,
): SeatRefusal | null {
	if (!current || !next) return current ?? next;
	if (clearsByItself(current) !== clearsByItself(next))
		return clearsByItself(next) ? next : current;
	return next.at < current.at ? next : current;
}

/**
 * The refusal for a request no seat serves now. One that clears by itself is
 * marked for the client relay to resend; one where every seat the caller may
 * use is quota- or night-blocked is a final answer that names its cause. Null
 * when no seat serves again at a known time.
 */
function seatRefusal(
	refusal: SeatRefusal | null,
	retryAt: number | null,
): Response | null {
	if (refusal && clearsByItself(refusal)) {
		const seconds = secondsUntil(Math.min(retryAt ?? refusal.at, refusal.at));
		return new Response(REFUSAL_TEXT[refusal.cause](seconds), {
			status: 429,
			headers: transientRefusalHeaders(seconds),
		});
	}
	const at = retryAt ?? refusal?.at ?? null;
	if (at === null) return null;
	const seconds = secondsUntil(at);
	return new Response(REFUSAL_TEXT[refusal?.cause ?? "quota"](seconds), {
		status: 429,
		headers: { "retry-after": String(seconds) },
	});
}

/** Aggregates provider capacity only over the route this caller may reach. */
export async function getCallerPoolStatus(input: {
	route: RouteRequest;
	providers: readonly RoutedProvider[];
	orderedFallback: boolean;
	apiKeyAccounts: boolean;
	holdSeconds: number;
}) {
	const first = input.providers[0];
	if (!first || input.route.scope.kind !== "pool-route") return null;
	const reachable = input.orderedFallback ? input.providers : [first];
	input.route.apiKeyAccounts = input.apiKeyAccounts;
	const statuses = await Promise.all(
		reachable.map((provider) => provider.status(input.route)),
	);
	const eligibleAccounts = statuses.reduce(
		(sum, status) => sum + status.servableSeats,
		0,
	);
	const retryTimes = statuses.flatMap((status) =>
		status.retryAt === null ? [] : [status.retryAt],
	);
	return {
		version: 1 as const,
		pool: input.route.scope.wire,
		provider: first.name,
		routingEnabled: statuses.some((status) => status.poolEnabled),
		eligibleAccounts,
		retryAtMs:
			eligibleAccounts === 0 && retryTimes.length
				? Math.min(...retryTimes)
				: null,
		holdSeconds: input.holdSeconds,
		admissionWaitMs: statuses[0]?.admissionWaitMs ?? 0,
		...(input.route.readNightBudget && {
			nightBudget: callerNightBudget(statuses, Date.now()),
		}),
	};
}

function toCents(value: number): number {
	return Math.round(value * 100) / 100;
}

/**
 * Null unless the caller has a night policy or a seat of its own on a provider
 * it may reach; API-key credit is not counted yet.
 */
function callerNightBudget(statuses: ProviderStatus[], now: number) {
	const budgets = statuses.flatMap((status) =>
		status.nightBudget ? [status.nightBudget] : [],
	);
	if (budgets.length === 0) return null;
	const seatsCostEq = toCents(
		budgets.reduce((sum, budget) => sum + budget.seatsCostEq, 0),
	);
	const ownSeatsCostEq = toCents(
		budgets.reduce((sum, budget) => sum + budget.ownSeatsCostEq, 0),
	);
	const creditsCostEq = 0;
	return {
		costEq: toCents(creditsCostEq + seatsCostEq + ownSeatsCostEq),
		creditsCostEq,
		seatsCostEq,
		ownSeatsCostEq,
		night: budgets.some((budget) => budget.night),
		computedAtMs: now,
	};
}
