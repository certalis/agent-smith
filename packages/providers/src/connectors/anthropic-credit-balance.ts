import type { ProviderCapacityBlock } from "@agent-smith/capacity";
import { isRecord } from "@agent-smith/types";
import { readSmallJsonBody } from "./small-json-body";

const CREDIT_MESSAGE =
	/credit balance is too low|reached your specified API usage limits/i;
const CREDIT_ERROR_CODES = new Set(["linked_organization_spend_limit_reached"]);

function anthropicError(payload: unknown) {
	if (!isRecord(payload) || !isRecord(payload.error)) return null;
	const { type, message, details } = payload.error;
	return {
		type: typeof type === "string" ? type : null,
		message: typeof message === "string" ? message : "",
		code:
			isRecord(details) && typeof details.error_code === "string"
				? details.error_code
				: null,
	};
}

/**
 * An API-key account refused for its organization's credit or spend limit,
 * which no other request on that key can pass until the balance is renewed.
 * see https://platform.claude.com/docs/en/api/errors
 */
export async function classifyAnthropicCreditBlock(
	response: Response,
): Promise<ProviderCapacityBlock | null> {
	if (response.status !== 400 && response.status !== 402) return null;
	const error = anthropicError(await readSmallJsonBody(response));
	if (!error) return null;
	const refusedForCredit =
		error.type === "billing_error" ||
		(error.code !== null && CREDIT_ERROR_CODES.has(error.code)) ||
		(error.type === "invalid_request_error" &&
			CREDIT_MESSAGE.test(error.message));
	return refusedForCredit ? { category: "credit-balance" } : null;
}
