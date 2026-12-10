import { expect, setSystemTime, test } from "bun:test";
import type {
	ProviderStatus,
	RoutedProvider,
	RouteRequest,
	SeatRefusal,
} from "@agent-smith/capacity";
import {
	type ConversationProviderRoutingStore,
	getCallerPoolStatus,
	Router,
} from "./index";

test("ordered routing tries the next provider only after discarding the first failure", async () => {
	const events: string[] = [];
	const provider = (name: string, outcome: unknown) => ({
		name,
		wire: "anthropic-messages",
		mapModel: (model: string) => model,
		conversationAffinity: async () => ({
			holdsConversation: false,
			hasConversationPin: false,
		}),
		availability: async () => ({
			capacity: { state: "available" },
			holdsConversation: false,
			threadRequest: false,
		}),
		status: async () => ({
			poolEnabled: true,
			servableSeats: 1,
			retryAt: null,
			admissionWaitMs: 0,
		}),
		serve: async () => {
			events.push(`serve ${name}`);
			return outcome;
		},
	});
	const first = provider("first", {
		kind: "exhausted",
		reason: "upstream-failure",
		discard: async () => {
			events.push("discard first");
		},
	});
	const second = provider("second", {
		kind: "final",
		providerServed: true,
		response: new Response("second"),
	});
	const router = new Router({} as ConversationProviderRoutingStore);
	const route = {
		scope: { kind: "pool-route", wire: "anthropic-messages" },
		model: "model",
		sessionId: null,
		openingDigest: null,
		apiKeyAccounts: false,
		inlineRateLimitRetry: false,
		signal: new AbortController().signal,
		edge: { headers: new Headers(), meta: {} },
	};
	const response = await router.route({
		route: route as unknown as RouteRequest,
		providers: [first, second] as unknown as RoutedProvider[],
		headers: new Headers(),
		orderedFallback: true,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("unavailable", { status: 503 }),
	});
	expect(await response.text()).toBe("second");
	expect(events).toEqual(["serve first", "discard first", "serve second"]);
});

test("caller status counts only the first provider unless fallback is allowed", async () => {
	const seen: string[] = [];
	const providers = ["first", "second"].map((name, index) => ({
		name,
		status: async () => {
			seen.push(name);
			return {
				poolEnabled: true,
				servableSeats: index + 1,
				retryAt: null,
				admissionWaitMs: 0,
			};
		},
	})) as unknown as RoutedProvider[];
	const route = {
		scope: { kind: "pool-route", wire: "anthropic-messages" },
	} as RouteRequest;
	const base = {
		route,
		providers,
		apiKeyAccounts: true,
		holdSeconds: 0,
	};
	expect(
		(await getCallerPoolStatus({ ...base, orderedFallback: false }))
			?.eligibleAccounts,
	).toBe(1);
	expect(seen).toEqual(["first"]);
	seen.length = 0;
	expect(
		(await getCallerPoolStatus({ ...base, orderedFallback: true }))
			?.eligibleAccounts,
	).toBe(3);
	expect(seen).toEqual(["first", "second"]);
});

type Fixture = {
	provider: RoutedProvider;
	served: number;
	discarded: number;
	seen: RouteRequest[];
};
function fakeProvider(
	name: string,
	outcomes: import("@agent-smith/capacity").ServeOutcome[],
	options: {
		holdsConversation?: boolean;
		threadRequest?: boolean;
		blocked?: boolean;
		resetAt?: number;
	} = {},
): Fixture {
	const fixture = { served: 0, discarded: 0, seen: [] } as unknown as Fixture;
	fixture.provider = {
		name,
		wire: "anthropic-messages",
		mapModel: (model) => model,
		conversationAffinity: async (request) => {
			fixture.seen.push(request);
			return {
				holdsConversation: options.holdsConversation ?? false,
				hasConversationPin: options.holdsConversation ?? false,
			};
		},
		availability: async (request) => {
			fixture.seen.push(request);
			return {
				capacity: options.blocked
					? {
							state: "blocked",
							block: { category: "request-rate", retryAt: options.resetAt },
							fleetFull: true,
							fleetResetAt: options.resetAt ?? null,
						}
					: { state: "available" },
				holdsConversation: options.holdsConversation ?? false,
				threadRequest: options.threadRequest ?? false,
			};
		},
		status: async () => ({
			poolEnabled: true,
			servableSeats: 1,
			retryAt: null,
			admissionWaitMs: 0,
		}),
		serve: async (request) => {
			fixture.seen.push(request);
			const outcome = outcomes[Math.min(fixture.served, outcomes.length - 1)];
			fixture.served++;
			if (!outcome) throw new Error("Missing fake provider outcome");
			if (outcome.kind === "exhausted" && outcome.discard)
				return {
					retryAt: options.resetAt ?? null,
					fleetFull: options.blocked ?? false,
					fleetResetAt: options.resetAt ?? null,
					...outcome,
					discard: async () => {
						fixture.discarded++;
						await outcome.discard?.();
					},
				};
			return outcome.kind === "exhausted"
				? {
						retryAt: options.resetAt ?? null,
						fleetFull: options.blocked ?? false,
						fleetResetAt: options.resetAt ?? null,
						...outcome,
					}
				: outcome;
		},
	};
	return fixture;
}
function routeFixture(): RouteRequest {
	const url = new URL(
		"http://localhost/v1/pool/anthropic-messages/v1/messages",
	);
	return {
		scope: { kind: "pool-route", wire: "anthropic-messages" },
		edge: {
			url,
			method: "POST",
			headers: new Headers(),
			body: null,
			meta: { id: "test", method: "POST", path: url.pathname, timestamp: 0 },
		},
		model: "model",
		sessionId: "session",
		openingDigest: null,
		apiKeyAccounts: false,
		inlineRateLimitRetry: false,
		signal: new AbortController().signal,
	};
}
function memoryStore() {
	const preferences = new Map<
		string,
		import("./index").ConversationProviderPreference
	>();
	const blocks = new Map<string, import("./index").ConversationProviderBlock>();
	const store: ConversationProviderRoutingStore = {
		getPreference: (key) => preferences.get(key) ?? null,
		upsertPreference: (key, value) => {
			preferences.set(key, value);
		},
		getBlock: (key, provider) => blocks.get(`${key}:${provider}`) ?? null,
		upsertBlock: (key, provider, value) => {
			blocks.set(`${key}:${provider}`, value);
		},
		deleteBlock: (key, provider) => {
			blocks.delete(`${key}:${provider}`);
		},
	};
	return { store, preferences, blocks };
}
const ok = () => ({
	kind: "final" as const,
	response: new Response("served"),
	providerServed: true,
});

test("a normal caller forwards the first failure without reaching another provider", async () => {
	const first = fakeProvider("first", [
		{
			kind: "exhausted",
			reason: "quota",
			forward: async () => new Response("limited", { status: 429 }),
		},
	]);
	const second = fakeProvider("second", [ok()]);
	const router = new Router(memoryStore().store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider, second.provider],
		headers: new Headers(),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(response.status).toBe(429);
	expect(await response.text()).toBe("limited");
	expect(second.served).toBe(0);
});

test("a pinned conversation chooses its provider and uses one route object", async () => {
	const first = fakeProvider("first", [ok()]);
	const pinned = fakeProvider("pinned", [ok()], { holdsConversation: true });
	const route = routeFixture();
	const router = new Router(memoryStore().store);
	const result = await router.route({
		route,
		providers: [first.provider, pinned.provider],
		headers: new Headers(),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(await result.text()).toBe("served");
	expect(first.served).toBe(0);
	expect(pinned.served).toBe(1);
	expect([...first.seen, ...pinned.seen].every((item) => item === route)).toBe(
		true,
	);
});

test("chooser records a pick only after that provider actually serves", async () => {
	const memory = memoryStore();
	const first = fakeProvider("first", [
		{
			kind: "final",
			providerServed: false,
			response: new Response("error", { status: 502 }),
		},
		ok(),
	]);
	const router = new Router(memory.store);
	const headers = new Headers({
		"x-agent-smith-interactive-provider-choice": "v1",
		"x-agent-smith-provider-choice": "first",
	});
	const input = {
		route: routeFixture(),
		providers: [first.provider],
		headers,
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		conversationKey: "conversation",
		noEligible: () => new Response("empty", { status: 503 }),
	};
	await router.route(input);
	expect(memory.preferences.has("conversation")).toBe(false);
	await router.route(input);
	expect(memory.preferences.get("conversation")?.provider).toBe("first");
});

test("a thread-bound provider is excluded from the chooser", async () => {
	const first = fakeProvider("first", [
		{
			kind: "exhausted",
			reason: "capacity-block",
			block: { category: "request-rate" },
			discard: async () => {},
		},
	]);
	const thread = fakeProvider("thread", [ok()], { threadRequest: true });
	const available = fakeProvider("available", [ok()]);
	const router = new Router(memoryStore().store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider, thread.provider, available.provider],
		headers: new Headers({ "x-agent-smith-interactive-provider-choice": "v1" }),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("empty", { status: 503 }),
	});
	const problem = (await response.json()) as {
		choices: { provider: string }[];
	};
	expect(problem.choices.map((choice) => choice.provider)).toEqual([
		"available",
	]);
	expect(first.discarded).toBe(1);
});

test("a provider with unknown capacity is offered as a choice", async () => {
	const first = fakeProvider("first", [
		{
			kind: "exhausted",
			reason: "capacity-block",
			block: { category: "request-rate" },
			discard: async () => {},
		},
	]);
	const unknown = fakeProvider("unknown", [ok()]);
	unknown.provider.availability = async () => ({
		capacity: { state: "unknown" },
		holdsConversation: false,
		threadRequest: false,
	});
	const router = new Router(memoryStore().store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider, unknown.provider],
		headers: new Headers({ "x-agent-smith-interactive-provider-choice": "v1" }),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("empty", { status: 503 }),
	});
	const problem = (await response.json()) as {
		choices: { provider: string }[];
	};
	expect(problem.choices.map((choice) => choice.provider)).toEqual(["unknown"]);
});

test("an interactive wait retries once with the same request", async () => {
	const memory = memoryStore();
	const retryAt = Date.now() + 5000;
	memory.blocks.set("conversation:first", {
		category: "request-rate",
		retryAt,
		lastSeenAt: Date.now(),
	});
	const first = fakeProvider("first", [ok()]);
	const route = routeFixture();
	let waits = 0;
	const router = new Router(memory.store);
	const response = await router.route({
		route,
		providers: [first.provider],
		headers: new Headers({
			"x-agent-smith-interactive-provider-choice": "v1",
			"x-agent-smith-provider-wait": "v1",
		}),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		conversationKey: "conversation",
		holdSeconds: 10,
		waitUntil: async (_, signal) => {
			expect(signal).toBe(route.signal);
			waits++;
		},
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(response.status).toBe(200);
	expect(waits).toBe(1);
	expect(first.served).toBe(1);
	expect(first.seen.every((item) => item === route)).toBe(true);
});

test("a capacity block is stored and cleared after a successful retry", async () => {
	const memory = memoryStore();
	const first = fakeProvider("first", [
		{
			kind: "exhausted",
			reason: "capacity-block",
			block: { category: "request-rate" },
			discard: async () => {},
		},
		ok(),
	]);
	const router = new Router(memory.store);
	const input = {
		route: routeFixture(),
		providers: [first.provider],
		headers: new Headers({ "x-agent-smith-interactive-provider-choice": "v1" }),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		conversationKey: "conversation",
		noEligible: () => new Response("empty", { status: 503 }),
	};
	expect((await router.route(input)).status).toBe(429);
	expect(memory.blocks.get("conversation:first")?.category).toBe(
		"request-rate",
	);
	expect((await router.route(input)).status).toBe(200);
	expect(memory.blocks.has("conversation:first")).toBe(false);
});

test("reports a full route and returns the soonest reset", async () => {
	const reset = Date.now() + 60000;
	const first = fakeProvider(
		"first",
		[{ kind: "exhausted", reason: "no-eligible-account" }],
		{ blocked: true, resetAt: reset },
	);
	const second = fakeProvider(
		"second",
		[{ kind: "exhausted", reason: "no-eligible-account" }],
		{ blocked: true, resetAt: reset + 1000 },
	);
	let reported = 0;
	const router = new Router(memoryStore().store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider, second.provider],
		headers: new Headers(),
		orderedFallback: true,
		apiKeyAccounts: "chooser_or_fallback" as const,
		onRouteFull: (at) => {
			reported = at;
		},
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(response.status).toBe(429);
	expect(response.headers.get("retry-after")).not.toBeNull();
	expect(reported).toBe(reset);
});

function refusalWhenNoSeatServes(
	scope: RouteRequest["scope"],
	facts: { retryAt: number | null; refusal: SeatRefusal | null },
) {
	const provider = fakeProvider("first", [
		{ kind: "exhausted", reason: "no-eligible-account", ...facts },
	]);
	return new Router(memoryStore().store).route({
		route: { ...routeFixture(), scope },
		providers: [provider.provider],
		headers: new Headers(),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("empty", { status: 503 }),
	});
}

test.each([
	{ kind: "pool-route", wire: "anthropic-messages" },
	{ kind: "direct", provider: "first" },
] as const)("only a refusal a wait clears is marked for the client to resend (%o)", async (scope) => {
	const now = 1_700_000_000_000;
	setSystemTime(new Date(now));
	try {
		const cooling = await refusalWhenNoSeatServes(scope, {
			retryAt: now + 31_000,
			refusal: { cause: "cooling", at: now + 31_000 },
		});
		expect(cooling.status).toBe(429);
		expect(cooling.headers.get("retry-after")).toBe("31");
		expect(cooling.headers.get("x-agent-smith-retry-after")).toBe("31");
		expect(await cooling.text()).toBe(
			"Every pooled account this request can use is cooling down with quota left; one serves again in 31s",
		);

		const onlyCooling = await refusalWhenNoSeatServes(scope, {
			retryAt: null,
			refusal: { cause: "cooling", at: now + 5_000 },
		});
		expect(onlyCooling.status).toBe(429);
		expect(onlyCooling.headers.get("x-agent-smith-retry-after")).toBe("5");

		const heldThread = await refusalWhenNoSeatServes(scope, {
			retryAt: now + 600_000,
			refusal: { cause: "thread", at: now + 600_000 },
		});
		expect(heldThread.status).toBe(429);
		expect(heldThread.headers.get("x-agent-smith-retry-after")).toBe("600");
		expect(await heldThread.text()).toBe(
			"This conversation's thread continues only on its own pooled account, which serves again in 600s",
		);

		const finalAnswers = [
			{
				cause: "quota",
				text: "Every pooled account this request can use is out of quota; one serves again in 3600s",
			},
			{
				cause: "caller-ceiling",
				text: "Every pooled account this request can use is at this device's weekly ceiling; one serves again in 3600s",
			},
			{
				cause: "night",
				text: "Night pacing holds every pooled account this device can use; one serves again in 3600s",
			},
		] as const;
		for (const { cause, text } of finalAnswers) {
			const blocked = await refusalWhenNoSeatServes(scope, {
				retryAt: now + 3_600_000,
				refusal: { cause, at: now + 3_600_000 },
			});
			expect(blocked.status).toBe(429);
			expect(blocked.headers.get("retry-after")).toBe("3600");
			expect(blocked.headers.get("x-agent-smith-retry-after")).toBeNull();
			expect(await blocked.text()).toBe(text);
		}

		const unknown = await refusalWhenNoSeatServes(scope, {
			retryAt: null,
			refusal: null,
		});
		expect(unknown.status).toBe(503);
		expect(unknown.headers.get("x-agent-smith-retry-after")).toBeNull();
	} finally {
		setSystemTime();
	}
});

test("an aborted wait does not call a provider", async () => {
	const memory = memoryStore();
	memory.blocks.set("conversation:first", {
		category: "request-rate",
		retryAt: Date.now() + 5000,
		lastSeenAt: Date.now(),
	});
	const first = fakeProvider("first", [ok()]);
	const router = new Router(memory.store);
	await expect(
		router.route({
			route: routeFixture(),
			providers: [first.provider],
			headers: new Headers({
				"x-agent-smith-interactive-provider-choice": "v1",
				"x-agent-smith-provider-wait": "v1",
			}),
			orderedFallback: false,
			apiKeyAccounts: "chooser_or_fallback" as const,
			conversationKey: "conversation",
			holdSeconds: 10,
			waitUntil: async () => {
				throw new Error("aborted");
			},
			noEligible: () => new Response("empty", { status: 503 }),
		}),
	).rejects.toThrow("aborted");
	expect(first.served).toBe(0);
});

test("a manual menu lists available providers without serving", async () => {
	const first = fakeProvider("first", [ok()]);
	const second = fakeProvider("second", [ok()]);
	const router = new Router(memoryStore().store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider, second.provider],
		headers: new Headers({
			"x-agent-smith-interactive-provider-choice": "v1",
			"x-agent-smith-provider-menu": "v1",
		}),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("empty", { status: 503 }),
	});
	const menu = (await response.json()) as { choices: { provider: string }[] };
	expect(response.status).toBe(409);
	expect(menu.choices.map((choice) => choice.provider)).toEqual([
		"first",
		"second",
	]);
	expect(first.served + second.served).toBe(0);
});

test("a provider with no known recovery time does not invent one from a quota block", async () => {
	const retryAt = Date.now() + 60000;
	const first = fakeProvider(
		"first",
		[
			{
				kind: "exhausted",
				reason: "no-eligible-account",
				block: { category: "request-rate", retryAt },
				retryAt: null,
				fleetFull: false,
				fleetResetAt: null,
			},
		],
		{ blocked: true, resetAt: retryAt },
	);
	const router = new Router(memoryStore().store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider],
		headers: new Headers(),
		orderedFallback: false,
		apiKeyAccounts: "chooser_or_fallback" as const,
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(response.status).toBe(503);
});

test("an upstream failure does not persist a quota observation as a conversation block", async () => {
	const memory = memoryStore();
	const first = fakeProvider("first", [
		{
			kind: "exhausted",
			reason: "upstream-failure",
			block: { category: "request-rate" },
			discard: async () => {},
		},
	]);
	const second = fakeProvider("second", [ok()]);
	const router = new Router(memory.store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider, second.provider],
		headers: new Headers(),
		orderedFallback: true,
		apiKeyAccounts: "chooser_or_fallback" as const,
		conversationKey: "conversation",
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(response.status).toBe(200);
	expect(memory.blocks.has("conversation:first")).toBe(false);
});

test("ordered fallback starts from the first provider when an old pin is outside the route", async () => {
	const memory = memoryStore();
	memory.preferences.set("conversation", {
		provider: "second",
		promotionDeclined: false,
		lastSeenAt: Date.now(),
	});
	const first = fakeProvider("first", [ok()]);
	const second = fakeProvider("second", [ok()]);
	for (const candidate of [first, second])
		candidate.provider.conversationAffinity = async () => ({
			holdsConversation: false,
			hasConversationPin: true,
		});
	const router = new Router(memory.store);
	const response = await router.route({
		route: routeFixture(),
		providers: [first.provider, second.provider],
		headers: new Headers(),
		orderedFallback: true,
		apiKeyAccounts: "chooser_or_fallback" as const,
		conversationKey: "conversation",
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(response.status).toBe(200);
	expect(first.served).toBe(1);
	expect(second.served).toBe(0);
});

test("caller status uses only reachable provider pool facts and the first provider's wait", async () => {
	const route = {
		scope: { kind: "pool-route", wire: "openai-responses" },
	} as RouteRequest;
	const reached: string[] = [];
	const providers = [
		{
			name: "codex",
			status: async (request: RouteRequest) => {
				reached.push(`codex:${request.apiKeyAccounts}`);
				return {
					poolEnabled: true,
					servableSeats: 1,
					retryAt: null,
					admissionWaitMs: 1700,
				};
			},
		},
		{
			name: "next",
			status: async (request: RouteRequest) => {
				reached.push(`next:${request.apiKeyAccounts}`);
				return {
					poolEnabled: false,
					servableSeats: 2,
					retryAt: null,
					admissionWaitMs: 30000,
				};
			},
		},
	] as unknown as RoutedProvider[];
	const input = { route, providers, apiKeyAccounts: true, holdSeconds: 20 };
	expect(
		await getCallerPoolStatus({ ...input, orderedFallback: false }),
	).toEqual({
		version: 1,
		pool: "openai-responses",
		provider: "codex",
		routingEnabled: true,
		eligibleAccounts: 1,
		retryAtMs: null,
		holdSeconds: 20,
		admissionWaitMs: 1700,
	});
	expect(reached).toEqual(["codex:true"]);
	reached.length = 0;
	expect(
		await getCallerPoolStatus({ ...input, orderedFallback: true }),
	).toMatchObject({
		routingEnabled: true,
		eligibleAccounts: 3,
		admissionWaitMs: 1700,
	});
	expect(reached).toEqual(["codex:true", "next:true"]);
});

test("caller status sums a night budget over reachable providers only when asked and one paces the caller", async () => {
	const now = 1_700_000_000_000;
	setSystemTime(new Date(now));
	const route = {
		scope: { kind: "pool-route", wire: "anthropic-messages" },
		readNightBudget: true,
	} as RouteRequest;
	const status = (nightBudget: ProviderStatus["nightBudget"]) => ({
		poolEnabled: true,
		servableSeats: 0,
		retryAt: null,
		admissionWaitMs: 0,
		nightBudget,
	});
	const providersWith = (...budgets: ProviderStatus["nightBudget"][]) =>
		budgets.map((budget, index) => ({
			name: `provider-${index}`,
			status: async () => status(budget),
		})) as unknown as RoutedProvider[];
	const input = {
		route,
		apiKeyAccounts: true,
		holdSeconds: 0,
		orderedFallback: true,
	};
	try {
		expect(
			(
				await getCallerPoolStatus({
					...input,
					providers: providersWith(
						{ night: false, seatsCostEq: 5.333, ownSeatsCostEq: 0.104 },
						undefined,
						{ night: true, seatsCostEq: 2.004, ownSeatsCostEq: 1.2 },
					),
				})
			)?.nightBudget,
		).toEqual({
			costEq: 8.64,
			creditsCostEq: 0,
			seatsCostEq: 7.34,
			ownSeatsCostEq: 1.3,
			night: true,
			computedAtMs: now,
		});
		expect(
			(
				await getCallerPoolStatus({
					...input,
					orderedFallback: false,
					providers: providersWith(undefined, {
						night: true,
						seatsCostEq: 1,
						ownSeatsCostEq: 1,
					}),
				})
			)?.nightBudget,
		).toBeNull();
		expect(
			await getCallerPoolStatus({
				...input,
				route: { ...route, readNightBudget: false },
				providers: providersWith({
					night: true,
					seatsCostEq: 1,
					ownSeatsCostEq: 1,
				}),
			}),
		).not.toHaveProperty("nightBudget");
	} finally {
		setSystemTime();
	}
});

test("unpooled status remains reachable and does not borrow an unreachable pool", async () => {
	const route = {
		scope: { kind: "pool-route", wire: "openai-responses" },
	} as RouteRequest;
	const calls: string[] = [];
	const providers = [
		{
			name: "personal",
			status: async () => {
				calls.push("personal");
				return {
					poolEnabled: false,
					servableSeats: 1,
					retryAt: null,
					admissionWaitMs: 200,
				};
			},
		},
		{
			name: "team",
			status: async () => {
				calls.push("team");
				return {
					poolEnabled: true,
					servableSeats: 3,
					retryAt: null,
					admissionWaitMs: 900,
				};
			},
		},
	] as unknown as RoutedProvider[];
	const input = { route, providers, apiKeyAccounts: true, holdSeconds: 0 };
	expect(
		await getCallerPoolStatus({ ...input, orderedFallback: false }),
	).toMatchObject({
		routingEnabled: false,
		eligibleAccounts: 1,
		admissionWaitMs: 200,
	});
	expect(calls).toEqual(["personal"]);
	calls.length = 0;
	expect(
		await getCallerPoolStatus({ ...input, orderedFallback: true }),
	).toMatchObject({
		routingEnabled: true,
		eligibleAccounts: 4,
		admissionWaitMs: 200,
	});
	expect(calls).toEqual(["personal", "team"]);
});

test.each([
	["direct", "everyone", false, false, true],
	["direct", "chooser_or_fallback", true, true, false],
	["pool-route", "everyone", false, false, true],
	["pool-route", "chooser_or_fallback", false, false, false],
	["pool-route", "chooser_or_fallback", true, false, true],
	["pool-route", "chooser_or_fallback", false, true, true],
] as const)("key reach derives from Router policy: %s %s interactive=%s fallback=%s", async (scope, apiKeyAccounts, interactive, orderedFallback, expected) => {
	const fixture = fakeProvider("first", [ok()]);
	const route = routeFixture();
	if (scope === "direct") route.scope = { kind: "direct", provider: "first" };
	await new Router(memoryStore().store).route({
		route,
		providers: [fixture.provider],
		headers: new Headers(
			interactive ? { "x-agent-smith-interactive-provider-choice": "v1" } : {},
		),
		orderedFallback,
		apiKeyAccounts,
		noEligible: () => new Response("empty", { status: 503 }),
	});
	expect(
		fixture.seen.some((request) => request.apiKeyAccounts === expected),
	).toBe(true);
});
