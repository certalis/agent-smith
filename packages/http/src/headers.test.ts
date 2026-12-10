import { describe, expect, it } from "bun:test";
import {
	sanitizeRequestHeaders,
	transientRefusalHeaders,
	transientRetryAfterSeconds,
} from "./headers";
import { errorResponse } from "./responses";

describe("sanitizeRequestHeaders", () => {
	it("removes persisted auth and cookie headers", () => {
		const sanitized = sanitizeRequestHeaders(
			new Headers({
				authorization: "Bearer secret-token",
				"x-api-key": "secret-key",
				cookie: "session=secret",
				"content-type": "application/json",
			}),
		);

		expect(sanitized.get("authorization")).toBeNull();
		expect(sanitized.get("x-api-key")).toBeNull();
		expect(sanitized.get("cookie")).toBeNull();
		expect(sanitized.get("content-type")).toBe("application/json");
	});
});

describe("transient refusal marker", () => {
	it("reads back the seconds it marks and nothing from an unmarked or malformed response", () => {
		expect(
			transientRetryAfterSeconds(new Headers(transientRefusalHeaders(31))),
		).toBe(31);
		expect(
			transientRetryAfterSeconds(new Headers({ "retry-after": "31" })),
		).toBeNull();
		expect(
			transientRetryAfterSeconds(
				new Headers({ "x-agent-smith-retry-after": "-1" }),
			),
		).toBeNull();
	});

	it("marks a 503 that names its wait and leaves one without a wait final", () => {
		const unavailable = (retryAfterSeconds?: number) =>
			Object.assign(new Error("Pool is busy"), {
				statusCode: 503,
				retryAfterSeconds,
			});
		const waiting = errorResponse(unavailable(30));
		expect(waiting.status).toBe(503);
		expect(waiting.headers.get("retry-after")).toBe("30");
		expect(waiting.headers.get("x-agent-smith-retry-after")).toBe("30");

		const final = errorResponse(unavailable());
		expect(final.status).toBe(503);
		expect(final.headers.get("retry-after")).toBeNull();
		expect(final.headers.get("x-agent-smith-retry-after")).toBeNull();
	});
});
