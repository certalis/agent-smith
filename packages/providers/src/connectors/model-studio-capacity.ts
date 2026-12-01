import type {
	ProviderBlockCategory,
	ProviderCapacityBlock,
} from "@agent-smith/capacity";
import { retryAtFromHeader } from "./retry-after-capacity";
import { readSmallJsonBody } from "./small-json-body";

const MODEL_STUDIO_BLOCK_CATEGORIES: Readonly<
	Record<string, Exclude<ProviderBlockCategory, "unknown">>
> = {
	Throttling: "burst",
	"Throttling.RateQuota": "request-rate",
	"Throttling.AllocationQuota": "token-allocation",
	"Throttling.BurstRate": "burst",
	"Throttling.ResourceExhausted": "dynamic-throughput",
	"Throttling.ServiceOverloaded": "dynamic-throughput",
	ServiceUnavailable: "temporary-capacity",
};

function errorCode(payload: unknown): string | undefined {
	if (
		typeof payload !== "object" ||
		payload === null ||
		Array.isArray(payload)
	) {
		return undefined;
	}
	const record = payload as Record<string, unknown>;
	if (typeof record.code === "string") return record.code;
	const error = record.error;
	if (typeof error !== "object" || error === null || Array.isArray(error)) {
		return undefined;
	}
	return typeof (error as Record<string, unknown>).code === "string"
		? ((error as Record<string, unknown>).code as string)
		: undefined;
}

/** Parses documented Model Studio rate-limit payloads into capacity facts. */
export async function classifyModelStudioCapacityBlock(
	response: Response,
	now: number = Date.now(),
): Promise<ProviderCapacityBlock | null> {
	if (response.status !== 429 && response.status !== 503) return null;
	const code = errorCode(await readSmallJsonBody(response));
	const category = code ? MODEL_STUDIO_BLOCK_CATEGORIES[code] : undefined;
	if (!category) {
		return response.status === 429 ? { category: "unknown" } : null;
	}
	const retryAt = retryAtFromHeader(response, now);
	return retryAt === undefined ? { category } : { category, retryAt };
}
