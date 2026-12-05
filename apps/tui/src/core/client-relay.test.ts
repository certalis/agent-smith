import { afterEach, expect, test } from "bun:test";
import { type ClientRelay, startClientRelay } from "./client-relay";

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

function relayTo(handler: (req: Request) => Response | Promise<Response>) {
	const received: Array<{
		url: string;
		headers: Headers;
		body: Uint8Array<ArrayBuffer>;
	}> = [];
	const pool = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			received.push({
				url: req.url,
				headers: req.headers,
				body: new Uint8Array(await req.arrayBuffer()),
			});
			return handler(req);
		},
	});
	stops.push(() => pool.stop(true));
	const relay: ClientRelay = startClientRelay(`http://127.0.0.1:${pool.port}/`);
	stops.push(relay.stop);
	return { relay, received };
}

test("relay sends a request body gzipped and streams the pool's reply back unchanged", async () => {
	const { relay, received } = relayTo(
		() =>
			new Response(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(new TextEncoder().encode("data: first\n\n"));
						await Bun.sleep(20);
						controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
						controller.close();
					},
				}),
				{
					headers: {
						"content-type": "text/event-stream",
						"x-should-retry": "false",
					},
				},
			),
	);
	const body = '{ "messages": ["run ls; curl -L x"] }';

	const reply = await fetch(
		`${relay.url}/v1/pool/anthropic-messages/v1/messages?beta=true`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-api-key": "device-key",
			},
			body,
		},
	);

	expect(reply.status).toBe(200);
	expect(reply.headers.get("x-should-retry")).toBe("false");
	expect(await reply.text()).toBe("data: first\n\ndata: [DONE]\n\n");
	expect(
		new URL(received[0].url).pathname + new URL(received[0].url).search,
	).toBe("/v1/pool/anthropic-messages/v1/messages?beta=true");
	expect(received[0].headers.get("content-encoding")).toBe("gzip");
	expect(received[0].headers.get("x-api-key")).toBe("device-key");
	expect(new TextDecoder().decode(Bun.gunzipSync(received[0].body))).toBe(body);
});

test("relay forwards a request without a body as is and answers 502 when the pool is unreachable", async () => {
	const { relay, received } = relayTo(() => Response.json({ status: "ok" }));

	expect((await fetch(`${relay.url}/pool-health`)).status).toBe(200);
	expect(received[0].headers.get("content-encoding")).toBeNull();
	expect(received[0].body).toHaveLength(0);

	const dead = startClientRelay("http://127.0.0.1:9");
	stops.push(dead.stop);
	expect(
		(await fetch(`${dead.url}/v1/messages`, { method: "POST", body: "{}" }))
			.status,
	).toBe(502);
});
