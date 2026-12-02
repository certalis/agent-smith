import { defineScenario } from "./harness/scenario";

const now = 1_700_000_000_000;
const fiveHours = 5 * 60 * 60 * 1_000;
const pool = "/api/config/providers/claude-code/pool";
const proxy = { "x-api-key": "scenario-proxy-key" };
const admin = { "x-api-key": "scenario-admin-key" };
const body = (topic: string) =>
	JSON.stringify({
		model: "claude-opus-4-5",
		messages: [{ role: "user", content: topic }],
	});
const seat = (name: string, fiveHour: number) => ({
	name,
	accountUuid: name,
	enrollmentContact: { email: `${name}@example.test` },
	quotaState: {
		windows: {
			unified5h: {
				resetAt: now + fiveHours,
				seenAt: now,
				status: "allowed",
				utilization: fiveHour,
			},
		},
	},
});

export default defineScenario({
	name: "a five-hour email cap skips its seat below the pool cap and stays private",
	environment: {
		AGENT_SMITH_TRUST_LOOPBACK: "false",
		AGENT_SMITH_PROXY_KEY: "scenario-proxy-key",
		AGENT_SMITH_ADMIN_KEY: "scenario-admin-key",
	},
	config: {
		providers: {
			"claude-code": {
				enabled: true,
				pool: {
					members: ["capped", "other"],
					max_usage: 0.9,
					max_usage_by_email: { " Capped@Example.test ": 0.5 },
				},
			},
		},
		routing: {
			routes: {},
			api_key_accounts: "chooser_or_fallback",
			callers: {},
			hold_seconds: 0,
		},
	},
	fleet: [seat("capped", 0.6), seat("other", 0.7)],
	upstream: [
		{ account: "other", path: "/v1/messages", status: 200, json: { ok: true } },
		{
			account: "capped",
			path: "/v1/messages",
			status: 200,
			json: { ok: true },
		},
	],
	steps: [
		{
			type: "request",
			id: "read",
			method: "GET",
			path: pool,
			headers: proxy,
			body: "",
		},
		{
			type: "request",
			headers: proxy,
			body: body("the capped seat has the lowest five-hour use"),
			sessionId: "while-capped",
		},
		{
			type: "request",
			method: "POST",
			path: pool,
			headers: admin,
			body: '{"max_usage_by_email":{}}',
		},
		{
			type: "request",
			headers: proxy,
			body: body("without the cap the lowest five-hour seat serves"),
			sessionId: "after-clear",
		},
	],
	assertions: [
		{
			id: "email-cap-is-private",
			type: "client",
			request: "read",
			bodyExcludes: ["capped@example.test", "maxUsageByEmail"],
		},
		{
			id: "every-request-succeeds",
			type: "client",
			statuses: [200, 200, 200, 200],
		},
		{
			id: "cap-skips-the-seat-until-cleared",
			type: "upstream",
			accounts: ["other", "capped"],
		},
	],
});
