/** A registered device's own key, read only to name the caller of a pool read; it never leaves the pool. */
export const DEVICE_KEY_HEADER = "x-agent-smith-device-key";

/**
 * Marks a pool refusal that a wait clears (seats cooling, an admission queue,
 * a deploy drain) with the seconds to wait. The client relay resends such a
 * request instead of answering the session; a quota or night block is final
 * and never carries it. See docs/load-balancing.md « Refusals a wait clears ».
 */
export const TRANSIENT_RETRY_AFTER_HEADER = "x-agent-smith-retry-after";

export function transientRefusalHeaders(
	retryAfterSeconds: number,
): Record<string, string> {
	const seconds = String(retryAfterSeconds);
	return { "retry-after": seconds, [TRANSIENT_RETRY_AFTER_HEADER]: seconds };
}

/**
 * The wait to name for a refusal that frees up as other requests finish (a
 * seat's admission queue, the edge's request cap): 1, then 10, then 30 seconds
 * by the client's `x-stainless-retry-count`. Untrusted client metadata can only
 * select a bounded delay, never capacity; missing or invalid means the first.
 */
export function escalatingRetrySeconds(retryCount: string | null): number {
	const count = retryCount ?? "0";
	if (!/^\d+$/.test(count)) return 1;
	const ordinal = Number(count);
	return ordinal === 0 ? 1 : ordinal === 1 ? 10 : 30;
}

/** Null when the response is not a pool refusal that a wait clears. */
export function transientRetryAfterSeconds(headers: Headers): number | null {
	const seconds = headers.get(TRANSIENT_RETRY_AFTER_HEADER);
	return seconds !== null && /^\d+$/.test(seconds) ? Number(seconds) : null;
}

/**
 * Sanitizes proxy headers by removing hop-by-hop headers that should not be forwarded
 * after Bun has automatically decompressed the response body.
 *
 * Removes: content-encoding, content-length, transfer-encoding
 */
export function sanitizeProxyHeaders(original: Headers): Headers {
	const sanitized = new Headers(original);

	// Remove headers that are invalidated by automatic decompression
	sanitized.delete("content-encoding");
	sanitized.delete("content-length");
	sanitized.delete("transfer-encoding");

	return sanitized;
}

/**
 * Removes hop-by-hop, compression negotiation, and sensitive auth headers
 * from the ORIGINAL client request before it is persisted for analytics.
 *
 * Removes: accept-encoding, content-encoding, transfer-encoding, content-length,
 * authorization, proxy-authorization, x-api-key, the device key, api-key,
 * cookie, set-cookie
 */
export function sanitizeRequestHeaders(original: Headers): Headers {
	const h = new Headers(original);
	h.delete("accept-encoding");
	h.delete("content-encoding");
	h.delete("content-length");
	h.delete("transfer-encoding");
	h.delete("authorization");
	h.delete("proxy-authorization");
	h.delete("x-api-key");
	h.delete(DEVICE_KEY_HEADER);
	h.delete("api-key");
	h.delete("cookie");
	h.delete("set-cookie");
	return h;
}

/**
 * Return a new Response with hop-by-hop / compression headers stripped.
 * Body & status are preserved.
 */
export function withSanitizedProxyHeaders(res: Response): Response {
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers: sanitizeProxyHeaders(res.headers),
	});
}
