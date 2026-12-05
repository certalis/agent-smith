import { defineScenario } from "./harness/scenario";
import {
	standaloneRequest,
	standaloneWire,
	wireDeviceKey,
	wireProxyKey,
} from "./harness/wire-fixture";

const now = 1_700_000_000_000;
const hour = 60 * 60 * 1_000;
const mondayMorningReset = Date.parse("2023-11-20T06:00:00.000Z");
const wednesdayMorning = Date.parse("2023-11-15T06:00:00.000Z");

const window = (resetAt: number, utilization: number) => ({
	resetAt,
	seenAt: now,
	status: "allowed" as const,
	utilization,
});

const body = (topic: string) =>
	JSON.stringify({
		model: "claude-opus-4-5",
		messages: [{ role: "user", content: topic }],
	});

const poolStatus = (id: string, query = "&nightBudget=1") =>
	({
		type: "request",
		transport: "unix",
		id,
		method: "GET",
		path: `/api/pool-status?pool=anthropic-messages${query}`,
		headers: {
			"x-api-key": wireProxyKey,
			"x-agent-smith-device-key": wireDeviceKey,
		},
		body: "",
	}) as const;

export default defineScenario({
	...standaloneWire,
	name: "a paced caller uses a seat at night only below its night target and never into the morning",
	config: {
		providers: {
			"claude-code": {
				enabled: true,
				pool: {
					members: ["acct-a", "acct-b"],
					max_usage: 0.9,
					weekly_max_usage: 0.95,
					caller_weekly_max_usage: { "synthetic-device": 0.5 },
					caller_night_pacing: { "synthetic-device": {} },
				},
			},
		},
		routing: {
			routes: { "anthropic-messages": ["claude-code"] },
			api_key_accounts: "chooser_or_fallback",
			callers: { "synthetic-device": { allow_fallbacks: true } },
			hold_seconds: 0,
		},
	},
	fleet: [
		{
			name: "a",
			provider: "claude-code",
			authMethod: "oauth",
			accountUuid: "acct-a",
			quotaState: {
				windows: {
					unified5h: window(now + 5 * hour, 0.1),
					unified7d: window(mondayMorningReset, 0.25),
				},
			},
		},
		{
			name: "b",
			provider: "claude-code",
			authMethod: "oauth",
			accountUuid: "acct-b",
			quotaState: {
				windows: {
					unified5h: window(now + hour, 0.2),
					unified7d: window(mondayMorningReset, 0.15),
				},
			},
		},
	],
	upstream: [
		{ account: "a", path: "/v1/messages", status: 200, json: { ok: true } },
		{ account: "b", path: "/v1/messages", status: 200, json: { ok: true } },
	],
	steps: [
		{
			...standaloneRequest,
			id: "paced-tuesday-night",
			body: body(
				"Two working days into the week, the night target is 20%: seat a at 25% is held",
			),
			sessionId: "paced-tuesday-night",
		},
		{
			type: "request",
			transport: "unix",
			id: "unpaced-tuesday-night",
			path: "/v1/pool/anthropic-messages/v1/messages",
			headers: { "x-api-key": wireProxyKey },
			body: body("A caller without a night policy still reaches seat a"),
			sessionId: "unpaced-tuesday-night",
		},
		poolStatus("status-tuesday-night"),
		poolStatus("poll-tuesday-night", ""),
		{ type: "advance", by: "11800s" },
		{
			...standaloneRequest,
			id: "paced-half-past-two",
			body: body(
				"Seat b's five-hour window expired, so a new one would run past 07:00",
			),
			sessionId: "paced-half-past-two",
		},
		poolStatus("status-half-past-two"),
	],
	assertions: [
		{
			id: "the-paced-caller-is-served-tonight",
			type: "client",
			request: "paced-tuesday-night",
			status: 200,
		},
		{
			id: "only-seat-b-serves-the-paced-caller",
			type: "client",
			request: "status-tuesday-night",
			jsonPath: { path: "eligibleAccounts", value: 1 },
		},
		{
			id: "the-night-budget-is-reported",
			type: "client",
			request: "status-tuesday-night",
			jsonPath: { path: "nightBudget.night", value: true },
		},
		{
			id: "no-api-key-credit-in-the-budget",
			type: "client",
			request: "status-tuesday-night",
			jsonPath: { path: "nightBudget.creditsCostEq", value: 0 },
		},
		{
			id: "a-poll-without-the-flag-leaves-the-budget-out",
			type: "client",
			request: "poll-tuesday-night",
			status: 200,
			bodyExcludes: ["nightBudget"],
		},
		{
			id: "no-window-is-opened-into-the-morning",
			type: "client",
			request: "paced-half-past-two",
			status: 429,
		},
		{
			id: "the-paced-caller-retries-at-seven",
			type: "client",
			request: "status-half-past-two",
			jsonPath: { path: "retryAtMs", value: wednesdayMorning },
		},
		{
			id: "seat-a-for-the-unpaced-caller-seat-b-for-the-paced-one",
			type: "upstream",
			accounts: ["b", "a"],
		},
	],
});
