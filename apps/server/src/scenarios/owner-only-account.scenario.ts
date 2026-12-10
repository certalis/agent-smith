import { defineScenario } from "./harness/scenario";
import {
	standaloneRequest,
	standaloneWire,
	wireAdminKey,
	wireProxyKey,
} from "./harness/wire-fixture";

const now = 1_700_000_000_000;
const oneHour = 60 * 60 * 1_000;
const poolConfig = "/api/config/providers/claude-code/pool";
const body = (topic: string) =>
	JSON.stringify({
		model: "claude-opus-4-5",
		messages: [{ role: "user", content: topic }],
	});
const seat = (name: string, fiveHour: number) => ({
	name,
	accountUuid: `acct-${name}`,
	enrollmentContact: { email: `${name}@example.test` },
	quotaState: {
		windows: {
			unified5h: {
				resetAt: now + oneHour,
				seenAt: now,
				status: "allowed",
				utilization: fiveHour,
			},
		},
	},
});
const withoutDeviceKey = (id: string, topic: string) =>
	({
		type: "request",
		transport: "unix",
		id,
		path: standaloneRequest.path,
		headers: { "x-api-key": wireProxyKey },
		body: body(topic),
		sessionId: id,
	}) as const;

export default defineScenario({
	...standaloneWire,
	name: "an owner-only account serves only its owner's registered device",
	config: {
		providers: {
			"claude-code": {
				enabled: true,
				pool: {
					members: ["acct-owned", "acct-shared"],
					max_usage: 0.9,
					owner_devices_by_email: {
						" Owned@Example.test ": ["synthetic-device"],
					},
				},
			},
		},
		routing: {
			routes: { "anthropic-messages": ["claude-code"] },
			api_key_accounts: "chooser_or_fallback",
			callers: {},
			hold_seconds: 0,
		},
	},
	fleet: [seat("owned", 0.1), seat("shared", 0.95)],
	upstream: [
		{ account: "owned", path: "/v1/messages", status: 200, json: { ok: true } },
		{ account: "owned", path: "/v1/messages", status: 200, json: { ok: true } },
	],
	steps: [
		{
			...standaloneRequest,
			id: "owner",
			body: body("the owner's device key reaches the owner's seat"),
			sessionId: "owner",
		},
		withoutDeviceKey(
			"other",
			"the shared seat is full and the owned seat is not this caller's",
		),
		{
			type: "request",
			transport: "unix",
			id: "read",
			method: "GET",
			path: poolConfig,
			headers: { "x-api-key": wireProxyKey },
			body: "",
		},
		{
			type: "request",
			transport: "unix",
			id: "clear",
			method: "POST",
			path: poolConfig,
			headers: {
				"content-type": "application/json",
				"x-api-key": wireAdminKey,
			},
			body: '{"owner_devices_by_email":{}}',
		},
		withoutDeviceKey(
			"after-clear",
			"without the owner rule the seat serves every caller",
		),
	],
	assertions: [
		{ id: "owner-is-served", type: "client", request: "owner", status: 200 },
		{
			id: "non-owner-gets-the-full-pool-answer",
			type: "client",
			request: "other",
			status: 429,
			body: "Every pooled account this request can use is out of quota; one serves again in 3600s",
			header: { name: "retry-after", value: "3600" },
		},
		{
			id: "a-quota-block-is-a-final-answer",
			type: "client",
			request: "other",
			headerAbsent: "x-agent-smith-retry-after",
		},
		{
			id: "owner-map-stays-private",
			type: "client",
			request: "read",
			status: 200,
			bodyExcludes: [
				"owned@example.test",
				"synthetic-device",
				"ownerDevicesByEmail",
				"owner_devices_by_email",
			],
		},
		{
			id: "clearing-the-map-reopens-the-seat",
			type: "client",
			request: "after-clear",
			status: 200,
		},
		{
			id: "only-the-owned-seat-serves",
			type: "upstream",
			accounts: ["owned", "owned"],
		},
	],
});
