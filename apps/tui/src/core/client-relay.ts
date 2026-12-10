import {
	transientRetryAfterSeconds,
	withSanitizedProxyHeaders,
} from "@agent-smith/http";
import { Logger } from "@agent-smith/logger";

const UNFORWARDED_REQUEST_HEADERS = [
	"accept-encoding",
	"connection",
	"content-length",
	"host",
	"keep-alive",
	"transfer-encoding",
];

/** How long one request may wait out pool refusals marked transient before the session gets the last one. */
export const TRANSIENT_RETRY_BUDGET_MS = 30 * 60_000;
export const RETRY_BUDGET_ENV = "AGENT_SMITH_RELAY_RETRY_BUDGET_SECONDS";
const MAX_JITTER_RATIO = 0.1;
/** The pool lengthens its admission retry delay with this count; see docs/load-balancing.md. */
const CLIENT_RETRY_COUNT_HEADER = "x-stainless-retry-count";

export type ClientRelay = { url: string; stop: () => void };

export type RelayRetry = {
	budgetMs: number;
	logger: Pick<Logger, "info">;
	/** Resolves false as soon as the session disconnects. */
	wait?: (ms: number, signal: AbortSignal) => Promise<boolean>;
};

export type RelayOptions = {
	/** Gzip request bodies; only the HTTPS entrance inflates them. */
	compress?: boolean;
	retry?: RelayRetry;
};

export function relayRetryFromEnv(
	logger: Pick<Logger, "info"> = new Logger("ClientRelay"),
	env: Record<string, string | undefined> = process.env,
): RelayRetry {
	const seconds = env[RETRY_BUDGET_ENV];
	return {
		budgetMs:
			seconds !== undefined && /^\d+$/.test(seconds)
				? Number(seconds) * 1000
				: TRANSIENT_RETRY_BUDGET_MS,
		logger,
	};
}

export function forwardedHeaders(original: Headers): Headers {
	const headers = new Headers(original);
	for (const name of UNFORWARDED_REQUEST_HEADERS) headers.delete(name);
	return headers;
}

async function bufferedBody(
	req: Request,
	headers: Headers,
	compress: boolean,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const body = new Uint8Array(await req.arrayBuffer());
	if (body.length === 0) return undefined;
	if (!compress || headers.has("content-encoding")) return body;
	headers.set("content-encoding", "gzip");
	return Bun.gzipSync(body);
}

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function clientRetryCount(headers: Headers): number {
	const count = headers.get(CLIENT_RETRY_COUNT_HEADER) ?? "0";
	return /^\d+$/.test(count) ? Number(count) : 0;
}

/** Answers an unreachable upstream with an Anthropic-shaped error, which Claude Code shows and retries. */
export async function fetchUpstream(
	target: string,
	init: RequestInit,
	unreachable: string,
): Promise<Response> {
	try {
		const upstream = await fetch(target, { ...init, redirect: "manual" });
		return withSanitizedProxyHeaders(upstream);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return Response.json(
			{
				type: "error",
				error: { type: "api_error", message: `${unreachable}: ${reason}` },
			},
			{ status: 502 },
		);
	}
}

/**
 * Sends one client request to the pool, by default with a gzip body: a managed
 * host's firewall reads plain JSON bodies and blocks conversations that quote
 * shell commands (docs/https-edge.md « Compressed request bodies »). A refusal
 * the pool marks transient arrives before any answer byte, so the relay resends
 * the same request after the marked delay and the session sees only the final
 * answer (docs/https-edge.md « Waiting out a busy pool »).
 */
export async function relayToPool(
	req: Request,
	target: string,
	headers: Headers,
	{ compress = true, retry = relayRetryFromEnv() }: RelayOptions = {},
): Promise<Response> {
	const body = await bufferedBody(req, headers, compress);
	const wait = retry.wait ?? waitUnlessAborted;
	const deadline = Date.now() + retry.budgetMs;
	const clientRetries = clientRetryCount(headers);
	for (let resends = 1; ; resends++) {
		const response = await fetchUpstream(
			target,
			{ method: req.method, headers, body, signal: req.signal },
			"Agent Smith relay could not reach the pool",
		);
		const seconds = transientRetryAfterSeconds(response.headers);
		if (seconds === null) return response;
		const delayMs = Math.round(
			seconds * 1000 * (1 + Math.random() * MAX_JITTER_RATIO),
		);
		if (req.signal.aborted || Date.now() + delayMs > deadline) return response;
		await response.body?.cancel();
		retry.logger.info(
			`Pool refused ${req.method} ${new URL(target).pathname} with ${response.status} for now; resending in ${Math.ceil(delayMs / 1000)}s (resend ${resends})`,
		);
		if (!(await wait(delayMs, req.signal)))
			return new Response(null, {
				status: response.status,
				headers: response.headers,
			});
		headers.set(CLIENT_RETRY_COUNT_HEADER, String(clientRetries + resends));
	}
}

export function startClientRelay(
	remoteBaseUrl: string,
	{ port = 0, ...options }: RelayOptions & { port?: number } = {},
): ClientRelay {
	const remote = remoteBaseUrl.replace(/\/+$/, "");
	const retry = options.retry ?? relayRetryFromEnv();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		idleTimeout: 0,
		fetch(req) {
			const url = new URL(req.url);
			return relayToPool(
				req,
				`${remote}${url.pathname}${url.search}`,
				forwardedHeaders(req.headers),
				{ ...options, retry },
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		stop: () => server.stop(true),
	};
}
