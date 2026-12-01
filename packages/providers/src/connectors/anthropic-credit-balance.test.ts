import { expect, test } from "bun:test";
import { AnthropicProvider } from "../providers/anthropic/provider";
import { classifyAnthropicCreditBlock } from "./anthropic-credit-balance";

function anthropicError(
	status: number,
	error: Record<string, unknown>,
	headers: Record<string, string> = {},
): Response {
	return new Response(
		JSON.stringify({ type: "error", error, request_id: "req_test" }),
		{
			status,
			headers: { "content-type": "application/json", ...headers },
		},
	);
}

test.each([
	[
		"an empty credit balance",
		400,
		{
			type: "invalid_request_error",
			message:
				"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
		},
	],
	[
		"a monthly spend limit",
		400,
		{
			type: "invalid_request_error",
			message:
				"You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
		},
	],
	[
		"a billing error",
		402,
		{
			type: "billing_error",
			message: "There's an issue with your billing or payment information.",
		},
	],
	[
		"a linked organization out of credit",
		400,
		{
			type: "invalid_request_error",
			message: "Request refused.",
			details: { error_code: "linked_organization_spend_limit_reached" },
		},
	],
] as const)("blocks an API key refused for %s", async (_label, status, error) => {
	expect(
		await classifyAnthropicCreditBlock(anthropicError(status, error)),
	).toEqual({ category: "credit-balance" });
});

test.each([
	[
		"a request error unrelated to credit",
		anthropicError(400, {
			type: "invalid_request_error",
			message: "prompt is too long: 210000 tokens > 200000 maximum",
		}),
	],
	[
		"a credit message under another error type",
		anthropicError(400, {
			type: "api_error",
			message: "Your credit balance is too low",
		}),
	],
	[
		"a rate limit",
		anthropicError(429, {
			type: "rate_limit_error",
			message: "Your credit balance is too low",
		}),
	],
	[
		"a body that is not JSON",
		new Response("Your credit balance is too low", { status: 400 }),
	],
	[
		"a body over the read cap",
		anthropicError(
			400,
			{
				type: "invalid_request_error",
				message: "Your credit balance is too low",
			},
			{ "content-length": "65537" },
		),
	],
] as const)("leaves %s to the caller", async (_label, response) => {
	expect(await classifyAnthropicCreditBlock(response)).toBeNull();
});

test("the Anthropic provider reports the credit block and leaves the body readable", async () => {
	const response = anthropicError(400, {
		type: "invalid_request_error",
		message: "Your credit balance is too low to access the Anthropic API.",
	});

	expect(await new AnthropicProvider().getCapacityBlock(response)).toEqual({
		category: "credit-balance",
	});
	expect(await response.json()).toMatchObject({
		error: { type: "invalid_request_error" },
	});
});
