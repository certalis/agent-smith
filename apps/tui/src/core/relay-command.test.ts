import { afterEach, expect, spyOn, test } from "bun:test";
import { runRelayCommand } from "./relay-command";

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

test.each([
	[[]],
	[["ftp://pool.example.test"]],
	[["not a url"]],
	[["http://pool.example.test", "http://other.example.test"]],
	[["http://pool.example.test", "--port", "abc"]],
	[["http://pool.example.test", "--port", "70000"]],
])("relay refuses %o with its usage", (argv) => {
	expect(() => runRelayCommand(argv)).toThrow(
		"usage: agent-smith relay <pool-origin> [--port <number>]",
	);
});

test("relay forwards a headless session's request to a plain HTTP pool without compressing it", async () => {
	const received: Array<{ path: string; body: string; headers: Headers }> = [];
	const pool = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			received.push({
				path: new URL(req.url).pathname,
				body: await req.text(),
				headers: req.headers,
			});
			return new Response("served");
		},
	});
	stops.push(() => pool.stop(true));
	const printed = spyOn(console, "log").mockImplementation(() => {});
	stops.push(() => printed.mockRestore());

	const relay = runRelayCommand([`http://127.0.0.1:${pool.port}`]);
	stops.push(relay.stop);
	const reply = await fetch(
		`${relay.url}/v1/pool/anthropic-messages/v1/messages`,
		{
			method: "POST",
			headers: { "x-api-key": "lane-inference-key" },
			body: '{"messages":[]}',
		},
	);

	expect(await reply.text()).toBe("served");
	expect(printed).toHaveBeenCalledWith(
		`Agent Smith relay ready on ${relay.url}, forwarding to http://127.0.0.1:${pool.port}`,
	);
	expect(received).toEqual([
		{
			path: "/v1/pool/anthropic-messages/v1/messages",
			body: '{"messages":[]}',
			headers: expect.any(Headers),
		},
	]);
	expect(received[0].headers.get("content-encoding")).toBeNull();
	expect(received[0].headers.get("x-api-key")).toBe("lane-inference-key");
});
