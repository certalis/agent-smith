import { withSanitizedProxyHeaders } from "@agent-smith/http";

const UNFORWARDED_REQUEST_HEADERS = [
	"accept-encoding",
	"connection",
	"content-length",
	"host",
	"keep-alive",
	"transfer-encoding",
];

export type ClientRelay = { url: string; stop: () => void };

export function forwardedHeaders(original: Headers): Headers {
	const headers = new Headers(original);
	for (const name of UNFORWARDED_REQUEST_HEADERS) headers.delete(name);
	return headers;
}

async function compressedBody(
	req: Request,
	headers: Headers,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const body = new Uint8Array(await req.arrayBuffer());
	if (body.length === 0) return undefined;
	if (headers.has("content-encoding")) return body;
	headers.set("content-encoding", "gzip");
	return Bun.gzipSync(body);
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
 * Sends one client request to the pool with a gzip body: a managed host's
 * firewall reads plain JSON bodies and blocks conversations that quote shell
 * commands. See docs/https-edge.md « Compressed request bodies ».
 */
export async function relayToPool(
	req: Request,
	target: string,
	headers: Headers,
): Promise<Response> {
	const body = await compressedBody(req, headers);
	return fetchUpstream(
		target,
		{ method: req.method, headers, body, signal: req.signal },
		"Agent Smith relay could not reach the pool",
	);
}

export function startClientRelay(remoteBaseUrl: string): ClientRelay {
	const remote = remoteBaseUrl.replace(/\/+$/, "");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch(req) {
			const url = new URL(req.url);
			return relayToPool(
				req,
				`${remote}${url.pathname}${url.search}`,
				forwardedHeaders(req.headers),
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		stop: () => server.stop(true),
	};
}
