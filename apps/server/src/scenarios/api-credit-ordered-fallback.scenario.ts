import { defineScenario } from "./harness/scenario";
import {
	standaloneRequest,
	standaloneWire,
	wireAdminKey,
} from "./harness/wire-fixture";

const body = '{"model":"claude-sonnet-4-5","messages":[]}' as const;
const creditReset = "2023-11-15T00:00:00.000Z";

export default defineScenario({
	...standaloneWire,
	name: "an API key refused for credit sends an ordered caller to the next provider until its cycle resets",
	config: {
		providers: {
			alpha: {
				enabled: true,
				strategy: "anthropic-api",
				api_credits: { alpha: { monthly_usd: 50, reset_day: 15 } },
			},
			beta: { enabled: true, strategy: "anthropic-api" },
		},
		routing: {
			routes: { "anthropic-messages": ["alpha", "beta"] },
			api_key_accounts: "everyone",
			callers: { "synthetic-device": { allow_fallbacks: true } },
			hold_seconds: 0,
		},
	},
	fleet: [
		{ name: "alpha", provider: "alpha", authMethod: "api_key" },
		{ name: "beta", provider: "beta", authMethod: "api_key" },
	],
	upstream: [
		{
			account: "alpha",
			path: "/v1/messages",
			status: 400,
			times: 1,
			headers: { "content-type": "application/json" },
			json: {
				type: "error",
				error: {
					type: "invalid_request_error",
					message:
						"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
				},
			},
		},
		{ account: "alpha", path: "/v1/messages", status: 200, json: { ok: true } },
		{ account: "beta", path: "/v1/messages", status: 200, json: { ok: true } },
	],
	steps: [
		{ ...standaloneRequest, id: "refused", body },
		{ ...standaloneRequest, id: "held", body },
		{
			type: "request",
			transport: "unix",
			id: "status",
			method: "GET",
			path: "/api/status",
			headers: { "x-api-key": wireAdminKey },
			body: "",
		},
		{ type: "advance", by: "2h" },
		{ ...standaloneRequest, id: "renewed", body },
	],
	assertions: [
		{
			id: "every-ordered-request-is-served",
			type: "client",
			statuses: [200, 200, 200, 200],
		},
		{
			id: "credit-block-holds-the-key-until-its-cycle-resets",
			type: "client",
			request: "status",
			jsonPath: {
				path: "accounts.0.rateLimitStatus.until",
				value: creditReset,
			},
		},
		{
			id: "status-reports-no-credit-left-until-the-reset",
			type: "client",
			request: "status",
			jsonPath: { path: "accounts.0.apiCredit.remainingUsd", value: 0 },
		},
		{
			id: "status-names-the-credit-block",
			type: "client",
			request: "status",
			jsonPath: {
				path: "accounts.0.blockedReason",
				value: `API credit spent until ${creditReset}`,
			},
		},
		{
			id: "the-refused-key-is-skipped-until-the-reset",
			type: "upstream",
			accounts: ["alpha", "beta", "beta", "alpha"],
			bodyIdentical: body,
		},
	],
});
