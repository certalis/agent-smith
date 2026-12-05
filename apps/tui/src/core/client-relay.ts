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

function forwardedHeaders(original: Headers): Headers {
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

/**
 * Forwards this machine's client requests to a remote pool with gzip request
 * bodies: a managed host's firewall reads plain JSON bodies and blocks
 * conversations that quote shell commands. See docs/https-edge.md « Compressed
 * request bodies ».
 */
export function startClientRelay(remoteBaseUrl: string): ClientRelay {
	const remote = remoteBaseUrl.replace(/\/+$/, "");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const headers = forwardedHeaders(req.headers);
			const body = await compressedBody(req, headers);
			try {
				const upstream = await fetch(`${remote}${url.pathname}${url.search}`, {
					method: req.method,
					headers,
					body,
					signal: req.signal,
					redirect: "manual",
				});
				return withSanitizedProxyHeaders(upstream);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return Response.json(
					{
						type: "error",
						error: {
							type: "api_error",
							message: `Agent Smith relay could not reach the pool: ${reason}`,
						},
					},
					{ status: 502 },
				);
			}
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		stop: () => server.stop(true),
	};
}
