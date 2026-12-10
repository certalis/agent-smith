import { afterEach, expect, setSystemTime, test } from "bun:test";
import {
	type ClientRelay,
	type RelayOptions,
	type RelayRetry,
	relayRetryFromEnv,
	startClientRelay,
	TRANSIENT_RETRY_BUDGET_MS,
} from "./client-relay";

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	setSystemTime();
});

function relayTo(
	handler: (req: Request, index: number) => Response | Promise<Response>,
	options: RelayOptions = {},
) {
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
			return handler(req, received.length - 1);
		},
	});
	stops.push(() => pool.stop(true));
	const relay: ClientRelay = startClientRelay(
		`http://127.0.0.1:${pool.port}/`,
		options,
	);
	stops.push(relay.stop);
	return { relay, received };
}

/** Waits no real time: each wait moves the clock the budget reads. */
function instantRetry(budgetMs = TRANSIENT_RETRY_BUDGET_MS) {
	const waits: number[] = [];
	const logs: string[] = [];
	const retry: RelayRetry = {
		budgetMs,
		logger: { info: (message: string) => logs.push(message) },
		wait: async (ms) => {
			waits.push(ms);
			setSystemTime(new Date(Date.now() + ms));
			return true;
		},
	};
	return { retry, waits, logs };
}

const marked = (seconds: number, body = "refused") =>
	new Response(body, {
		status: 503,
		headers: {
			"retry-after": String(seconds),
			"x-agent-smith-retry-after": String(seconds),
		},
	});

const send = (relay: ClientRelay, init: RequestInit = {}) =>
	fetch(`${relay.url}/v1/pool/anthropic-messages/v1/messages`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-api-key": "device-key" },
		body: '{"messages":[]}',
		...init,
	});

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

test("relay sends a plain body when compression is off", async () => {
	const { relay, received } = relayTo(() => new Response("served"), {
		compress: false,
	});

	expect(await (await send(relay)).text()).toBe("served");
	expect(received[0].headers.get("content-encoding")).toBeNull();
	expect(new TextDecoder().decode(received[0].body)).toBe('{"messages":[]}');
});

test("relay waits out a marked refusal and answers the session only with the resent request's success", async () => {
	const { retry, waits, logs } = instantRetry();
	const { relay, received } = relayTo(
		(_req, index) => (index === 0 ? marked(10) : new Response("served")),
		{ retry },
	);

	const reply = await send(relay, {
		headers: {
			"content-type": "application/json",
			"x-api-key": "device-key",
			"x-stainless-retry-count": "2",
		},
	});

	expect(reply.status).toBe(200);
	expect(await reply.text()).toBe("served");
	expect(received).toHaveLength(2);
	expect(received[1].body).toEqual(received[0].body);
	expect(received[1].headers.get("x-api-key")).toBe("device-key");
	expect(received[0].headers.get("x-stainless-retry-count")).toBe("2");
	expect(received[1].headers.get("x-stainless-retry-count")).toBe("3");
	expect(waits).toHaveLength(1);
	expect(waits[0]).toBeGreaterThanOrEqual(10_000);
	expect(waits[0]).toBeLessThanOrEqual(11_000);
	expect(logs).toEqual([
		expect.stringContaining(
			"Pool refused POST /v1/pool/anthropic-messages/v1/messages with 503 for now; resending in",
		),
	]);
});

test("relay passes an unmarked refusal straight to the session", async () => {
	const { retry, waits } = instantRetry();
	const { relay, received } = relayTo(
		() =>
			new Response("All pooled accounts are out of quota", {
				status: 429,
				headers: { "retry-after": "3600" },
			}),
		{ retry },
	);

	const reply = await send(relay);

	expect(reply.status).toBe(429);
	expect(reply.headers.get("retry-after")).toBe("3600");
	expect(await reply.text()).toBe("All pooled accounts are out of quota");
	expect(received).toHaveLength(1);
	expect(waits).toEqual([]);
});

test("relay answers with the last marked refusal once the next wait would pass its budget", async () => {
	const { retry, waits } = instantRetry(25_000);
	const { relay, received } = relayTo(
		(_req, index) => marked(10, `refusal ${index}`),
		{ retry },
	);

	const reply = await send(relay);

	expect(reply.status).toBe(503);
	expect(reply.headers.get("x-agent-smith-retry-after")).toBe("10");
	expect(await reply.text()).toBe("refusal 2");
	expect(received).toHaveLength(3);
	expect(waits).toHaveLength(2);
});

test("relay stops waiting and resends nothing once the session disconnects", async () => {
	let sawDisconnect: () => void = () => {};
	const disconnected = new Promise<void>((resolve) => {
		sawDisconnect = resolve;
	});
	const session = new AbortController();
	const { relay, received } = relayTo(() => marked(30), {
		retry: {
			budgetMs: TRANSIENT_RETRY_BUDGET_MS,
			logger: { info: () => session.abort() },
			wait: (_ms, signal) =>
				new Promise((resolve) => {
					const stop = () => {
						sawDisconnect();
						resolve(false);
					};
					if (signal.aborted) stop();
					else signal.addEventListener("abort", stop);
				}),
		},
	});

	await expect(send(relay, { signal: session.signal })).rejects.toThrow();
	await disconnected;
	await Bun.sleep(20);

	expect(received).toHaveLength(1);
});

test("the retry budget is thirty minutes unless the environment names whole seconds", () => {
	const logger = { info() {} };
	expect(relayRetryFromEnv(logger, {}).budgetMs).toBe(30 * 60_000);
	expect(
		relayRetryFromEnv(logger, { AGENT_SMITH_RELAY_RETRY_BUDGET_SECONDS: "90" })
			.budgetMs,
	).toBe(90_000);
	expect(
		relayRetryFromEnv(logger, { AGENT_SMITH_RELAY_RETRY_BUDGET_SECONDS: "1h" })
			.budgetMs,
	).toBe(30 * 60_000);
});
