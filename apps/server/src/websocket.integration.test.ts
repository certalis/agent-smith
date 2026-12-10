import { afterEach, describe, expect, it } from "bun:test";
import { WINDOW_WARMUP_DEFAULTS } from "@agent-smith/config";
import { requestEvents } from "@agent-smith/core";
import {
	handleWebSocketUpgradeRequest,
	type IncomingWorkerMessage,
	type WebSocketProxyData,
	websocketProxyHandler,
} from "@agent-smith/proxy";
import type { RequestStreamEvent } from "@agent-smith/types";
import {
	createCodexAccount,
	createInMemoryProxyContext,
	decodeMessageData,
	FakeServerWebSocket,
	type FakeUpstreamCapture,
	FakeUpstreamWebSocket,
	OriginalWebSocket,
	waitFor,
} from "./test-helpers/websocket";

afterEach(async () => {
	globalThis.WebSocket = OriginalWebSocket;
	FakeUpstreamWebSocket.reset();
});

describe("WebSocket proxy behavior", () => {
	it("prepares websocket upgrades and proxies messages bidirectionally", async () => {
		globalThis.WebSocket =
			FakeUpstreamWebSocket as unknown as typeof globalThis.WebSocket;

		const ctx = createInMemoryProxyContext([createCodexAccount()]);
		const url = new URL("http://localhost:8080/v1/codex/responses");
		let upgradeOptions:
			| {
					headers?: HeadersInit;
					data: WebSocketProxyData;
			  }
			| undefined;
		const upgradeResponse = await handleWebSocketUpgradeRequest(
			new Request(url, {
				method: "GET",
				headers: {
					connection: "Upgrade",
					upgrade: "websocket",
					"sec-websocket-protocol": "realtime",
					"Sec-WebSocket-Extensions": "permessage-deflate",
					"chatgpt-account-id": "acct_123",
					"x-client-request-id": "req_123",
					"x-codex-turn-metadata": '{"turn":1}',
					session_id: "session_123",
					"openai-beta": "responses=experimental",
				},
			}),
			url,
			ctx,
			{
				upgrade(
					_request: Request,
					options?: { headers?: HeadersInit; data?: WebSocketProxyData },
				) {
					upgradeOptions = options as {
						headers?: HeadersInit;
						data: WebSocketProxyData;
					};
					return true;
				},
			} as unknown as Bun.Server<WebSocketProxyData>,
		);

		expect(upgradeResponse).toBeUndefined();
		expect(upgradeOptions?.headers).toEqual({
			"Sec-WebSocket-Protocol": "realtime",
		});

		const downstream = new FakeServerWebSocket(
			upgradeOptions?.data as WebSocketProxyData,
		);
		websocketProxyHandler.open?.(
			downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
		);
		websocketProxyHandler.message(
			downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
			'{"type":"response.create","input":"hello"}',
		);

		const capture = await waitFor(
			() => Promise.resolve(FakeUpstreamWebSocket.captures[0] ?? null),
			(value): value is FakeUpstreamCapture => value !== null,
		);

		expect(capture.url).toBe("wss://chatgpt.com/backend-api/codex/responses");
		expect(capture.headers.authorization).toBe("Bearer codex-access-token");
		expect(capture.headers.originator).toBe("codex_cli_rs");
		expect(capture.headers["user-agent"]).toContain("codex_cli_rs/");
		expect(capture.headers.version).toBe("0.118.0");
		expect(capture.headers["openai-beta"]).toBe("responses=experimental");
		expect(capture.headers["chatgpt-account-id"]).toBe("acct_123");
		expect(capture.headers["x-client-request-id"]).toBe("req_123");
		expect(capture.headers["x-codex-turn-metadata"]).toBe('{"turn":1}');
		expect(capture.headers.session_id).toBe("session_123");
		expect(capture.headers["sec-websocket-extensions"]).toContain(
			"permessage-deflate",
		);
		expect(capture.headers["sec-websocket-key"]).toBeUndefined();
		expect(capture.headers["sec-websocket-version"]).toBeUndefined();
		expect(capture.protocols).toEqual(["realtime"]);

		const upstreamMessage = await waitFor(
			() => Promise.resolve(capture.sent[0] ?? null),
			(value): value is string | Uint8Array | ArrayBuffer => value !== null,
		);
		expect(decodeMessageData(upstreamMessage)).toBe(
			'{"type":"response.create","input":"hello"}',
		);

		capture.socket.emitMessage('{"type":"response.created","id":"resp_123"}');
		await waitFor(
			() => Promise.resolve(downstream.sentTexts[0] ?? null),
			(value): value is string => value !== null,
		);
		expect(downstream.sentTexts[0]).toBe(
			'{"type":"response.created","id":"resp_123"}',
		);

		capture.socket.close(1000, "finished");
		await waitFor(
			() => Promise.resolve(downstream.closeCalls[0] ?? null),
			(value): value is { code: number; reason: string } => value !== null,
		);
		expect(downstream.closeCalls[0]).toMatchObject({
			code: 1000,
			reason: "finished",
		});
	});

	it("closes the upstream websocket when the downstream client disconnects", async () => {
		globalThis.WebSocket =
			FakeUpstreamWebSocket as unknown as typeof globalThis.WebSocket;

		const ctx = createInMemoryProxyContext([createCodexAccount()]);
		const url = new URL("http://localhost:8080/v1/codex/responses");
		let upgradeOptions:
			| {
					headers?: HeadersInit;
					data: WebSocketProxyData;
			  }
			| undefined;
		await handleWebSocketUpgradeRequest(
			new Request(url, {
				method: "GET",
				headers: {
					connection: "Upgrade",
					upgrade: "websocket",
				},
			}),
			url,
			ctx,
			{
				upgrade(
					_request: Request,
					options?: { headers?: HeadersInit; data?: WebSocketProxyData },
				) {
					upgradeOptions = options as {
						headers?: HeadersInit;
						data: WebSocketProxyData;
					};
					return true;
				},
			} as unknown as Bun.Server<WebSocketProxyData>,
		);

		const downstream = new FakeServerWebSocket(
			upgradeOptions?.data as WebSocketProxyData,
		);
		websocketProxyHandler.open?.(
			downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
		);

		const capture = await waitFor(
			() => Promise.resolve(FakeUpstreamWebSocket.captures[0] ?? null),
			(value): value is FakeUpstreamCapture => value !== null,
		);

		websocketProxyHandler.close?.(
			downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
			1000,
			"client closed",
		);

		await waitFor(
			() => Promise.resolve(capture.closeEvents[0] ?? null),
			(value): value is { code: number; reason: string } => value !== null,
		);
		expect(capture.closeEvents[0]).toMatchObject({
			code: 1000,
			reason: "client closed",
		});
	});

	it("tracks websocket turns for usage logging and finalizes incomplete turns on close", async () => {
		globalThis.WebSocket =
			FakeUpstreamWebSocket as unknown as typeof globalThis.WebSocket;

		const usageMessages: IncomingWorkerMessage[] = [];
		const requestEventsSeen: RequestStreamEvent[] = [];
		const requestEventHandler = (event: RequestStreamEvent) => {
			requestEventsSeen.push(event);
		};
		requestEvents.on("event", requestEventHandler);

		try {
			const ctx = createInMemoryProxyContext(
				[createCodexAccount()],
				usageMessages,
			);
			const url = new URL("http://localhost:8080/v1/codex/responses");
			let upgradeOptions:
				| {
						headers?: HeadersInit;
						data: WebSocketProxyData;
				  }
				| undefined;
			await handleWebSocketUpgradeRequest(
				new Request(url, {
					method: "GET",
					headers: {
						connection: "Upgrade",
						upgrade: "websocket",
					},
				}),
				url,
				ctx,
				{
					upgrade(
						_request: Request,
						options?: { headers?: HeadersInit; data?: WebSocketProxyData },
					) {
						upgradeOptions = options as {
							headers?: HeadersInit;
							data: WebSocketProxyData;
						};
						return true;
					},
				} as unknown as Bun.Server<WebSocketProxyData>,
			);

			const downstream = new FakeServerWebSocket(
				upgradeOptions?.data as WebSocketProxyData,
			);
			websocketProxyHandler.open?.(
				downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
			);

			const capture = await waitFor(
				() => Promise.resolve(FakeUpstreamWebSocket.captures[0] ?? null),
				(value): value is FakeUpstreamCapture => value !== null,
			);

			websocketProxyHandler.message(
				downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
				'{"type":"response.create","model":"gpt-4o","input":"hello"}',
			);

			await waitFor(
				() => Promise.resolve(capture.sent.length),
				(length) => length > 0,
			);

			capture.socket.emitMessage(
				'{"type":"response.created","response":{"id":"resp_1","model":"gpt-4o"}}',
			);
			capture.socket.emitMessage(
				'{"type":"response.output_text.delta","delta":"Hello"}',
			);
			capture.socket.emitMessage(
				'{"type":"response.completed","response":{"id":"resp_1","model":"gpt-4o","usage":{"input_tokens":12,"output_tokens":4,"total_tokens":16}}}',
			);

			await waitFor(
				() =>
					Promise.resolve(
						usageMessages.filter((message) => message.type === "end").length,
					),
				(count) => count === 1,
			);

			expect(usageMessages[0]).toMatchObject({
				type: "start",
				method: "WS",
				path: "/v1/codex/responses",
				upstreamPath: "/responses",
				providerName: "codex",
				accountId: "codex-account",
				responseStatus: 101,
				isStream: true,
			});
			expect(
				Buffer.from(
					(
						usageMessages[0] as Extract<
							IncomingWorkerMessage,
							{ type: "start" }
						>
					).requestBody as string,
					"base64",
				).toString("utf8"),
			).toBe('{"type":"response.create","model":"gpt-4o","input":"hello"}');
			expect(
				usageMessages
					.filter((message) => message.type === "chunk")
					.map((message) =>
						new TextDecoder().decode(
							(message as Extract<IncomingWorkerMessage, { type: "chunk" }>)
								.data,
						),
					),
			).toEqual([
				[
					"event: response.created",
					'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-4o"}}',
					"",
					"",
				].join("\n"),
				[
					"event: response.output_text.delta",
					'data: {"type":"response.output_text.delta","delta":"Hello"}',
					"",
					"",
				].join("\n"),
				[
					"event: response.completed",
					'data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-4o","usage":{"input_tokens":12,"output_tokens":4,"total_tokens":16}}}',
					"",
					"",
				].join("\n"),
			]);
			expect(usageMessages[usageMessages.length - 1]).toMatchObject({
				type: "end",
				success: true,
			});
			expect(requestEventsSeen).toContainEqual(
				expect.objectContaining({
					type: "start",
					method: "WS",
					path: "/v1/codex/responses",
					statusCode: 101,
				}),
			);

			websocketProxyHandler.message(
				downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
				'{"type":"response.create","model":"gpt-4o","input":"unfinished"}',
			);
			await waitFor(
				() => Promise.resolve(capture.sent.length),
				(length) => length > 1,
			);

			capture.socket.emitMessage(
				'{"type":"response.created","response":{"id":"resp_2","model":"gpt-4o"}}',
			);
			await waitFor(
				() =>
					Promise.resolve(
						usageMessages.filter((message) => message.type === "start").length,
					),
				(count) => count === 2,
			);

			websocketProxyHandler.close?.(
				downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
				1001,
				"client closed mid-turn",
			);

			await waitFor(
				() =>
					Promise.resolve(
						usageMessages.filter((message) => message.type === "end").length,
					),
				(count) => count === 2,
			);
			expect(usageMessages[usageMessages.length - 1]).toMatchObject({
				type: "end",
				success: false,
				error: "client closed mid-turn",
			});
		} finally {
			requestEvents.off("event", requestEventHandler);
		}
	});
});

describe("WebSocket failover characterization", () => {
	async function startWithSeats() {
		const first = createCodexAccount("first");
		const second = {
			...createCodexAccount("second"),
			id: "second-account",
			access_token: "second-access-token",
		};
		const ctx = createInMemoryProxyContext([first, second]);
		ctx.runtime.providerPools.codex = {
			enabled: true,
			distributionEnabled: true,
			preferExpiringQuota: false,
			allowlistedAccountUuids: [],
			maxUsage: 0.9,
			maxUsageByEmail: {},
			weeklyMaxUsage: 0.9,
			weeklyMaxUsageByEmail: {},
			callerWeeklyMaxUsage: {},
			callerNightPacing: {},
			ownerDevicesByEmail: {},
			dailyPacedEmails: [],
			admissionCap: 1,
			admissionQueueLimit: 0,
			admissionWaitMs: 0,
			quotaProbeSeconds: 0,
			windowWarmup: WINDOW_WARMUP_DEFAULTS,
			blockWhenAllFull: true,
		};
		let admissionCalls = 0;
		let inFlightCalls = 0;
		ctx.testPool.teamAdmission = {
			acquire() {
				admissionCalls++;
				throw new Error("unexpected admission");
			},
		} as unknown as NonNullable<typeof ctx.testPool.teamAdmission>;
		ctx.testPool.teamRouter = {
			order(accounts: ReturnType<typeof createCodexAccount>[]) {
				return accounts;
			},
			begin() {
				inFlightCalls++;
			},
			end() {
				inFlightCalls++;
			},
		} as unknown as NonNullable<typeof ctx.testPool.teamRouter>;
		const url = new URL("http://localhost:8080/v1/codex/responses");
		let data: WebSocketProxyData | undefined;
		const response = await handleWebSocketUpgradeRequest(
			new Request(url, {
				headers: { connection: "Upgrade", upgrade: "websocket" },
			}),
			url,
			ctx,
			{
				upgrade(_request: Request, options?: { data?: WebSocketProxyData }) {
					data = options?.data;
					return true;
				},
			} as unknown as Bun.Server<WebSocketProxyData>,
		);
		expect(response).toBeUndefined();
		const downstream = new FakeServerWebSocket(data as WebSocketProxyData);
		websocketProxyHandler.open?.(
			downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
		);
		return { downstream, calls: () => ({ admissionCalls, inFlightCalls }) };
	}

	it("moves to the second account when the first websocket fails before opening", async () => {
		class FailFirstWebSocket extends FakeUpstreamWebSocket {
			constructor(url: string | URL, options?: unknown) {
				super(url, options);
				if (FakeUpstreamWebSocket.captures.length === 1) {
					queueMicrotask(() => this.close(1013, "connection failed"));
				}
			}
		}
		globalThis.WebSocket =
			FailFirstWebSocket as unknown as typeof globalThis.WebSocket;
		const { downstream, calls } = await startWithSeats();
		const second = await waitFor(
			() => FakeUpstreamWebSocket.captures[1] ?? null,
			(value): value is FakeUpstreamCapture => value !== null,
		);
		await waitFor(
			() => second.socket.readyState,
			(state) => state === FakeUpstreamWebSocket.OPEN,
		);
		expect(FakeUpstreamWebSocket.captures).toHaveLength(2);
		expect(FakeUpstreamWebSocket.captures[0]?.headers.authorization).toBe(
			"Bearer codex-access-token",
		);
		expect(second.headers.authorization).toBe("Bearer second-access-token");
		expect(calls()).toEqual({ admissionCalls: 0, inFlightCalls: 0 });
		websocketProxyHandler.close?.(
			downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
			1000,
			"done",
		);
	});

	it("does not retry a failure immediately after opening, before any messages", async () => {
		globalThis.WebSocket =
			FakeUpstreamWebSocket as unknown as typeof globalThis.WebSocket;
		const { downstream, calls } = await startWithSeats();
		const first = await waitFor(
			() => FakeUpstreamWebSocket.captures[0] ?? null,
			(value): value is FakeUpstreamCapture => value !== null,
		);
		await waitFor(
			() => first.socket.readyState,
			(state) => state === FakeUpstreamWebSocket.OPEN,
		);
		first.socket.close(1011, "upstream failed before reply");
		await waitFor(
			() => downstream.closeCalls.length,
			(count) => count > 0,
		);
		expect(FakeUpstreamWebSocket.captures).toHaveLength(1);
		expect(first.sent).toHaveLength(0);
		expect(downstream.closeCalls[0]?.reason).toBe(
			"upstream failed before reply",
		);
		expect(calls()).toEqual({ admissionCalls: 0, inFlightCalls: 0 });
	});

	it("does not retry a websocket after the upstream has opened", async () => {
		globalThis.WebSocket =
			FakeUpstreamWebSocket as unknown as typeof globalThis.WebSocket;
		const { downstream, calls } = await startWithSeats();
		const first = await waitFor(
			() => FakeUpstreamWebSocket.captures[0] ?? null,
			(value): value is FakeUpstreamCapture => value !== null,
		);
		await waitFor(
			() => first.socket.readyState,
			(state) => state === FakeUpstreamWebSocket.OPEN,
		);
		websocketProxyHandler.message(
			downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
			'{"type":"response.create","model":"gpt-4o","input":"hello"}',
		);
		await waitFor(
			() => first.sent.length,
			(count) => count > 0,
		);
		first.socket.emitMessage(
			'{"type":"response.created","response":{"id":"resp_1","model":"gpt-4o"}}',
		);
		await waitFor(
			() => downstream.sentTexts.length,
			(count) => count > 0,
		);
		first.socket.close(1011, "upstream failed");
		await waitFor(
			() => downstream.closeCalls.length,
			(count) => count > 0,
		);
		expect(FakeUpstreamWebSocket.captures).toHaveLength(1);
		expect(downstream.closeCalls[0]?.reason).toBe("upstream failed");
		expect(calls()).toEqual({ admissionCalls: 0, inFlightCalls: 0 });
	});
});

it("disconnecting during a failed refresh does not try a second websocket account", async () => {
	globalThis.WebSocket =
		FakeUpstreamWebSocket as unknown as typeof globalThis.WebSocket;
	const first = {
		...createCodexAccount("first"),
		id: "first-refresh",
		expires_at: 0,
	};
	const second = {
		...createCodexAccount("second"),
		id: "second-refresh",
		expires_at: 0,
	};
	const ctx = createInMemoryProxyContext([first, second]);
	const provider = ctx.providerRegistry.getProvider("codex");
	if (!provider) throw new Error("provider missing");
	let calls = 0;
	let rejectRefresh: ((reason: Error) => void) | undefined;
	provider.refreshToken = async () => {
		calls += 1;
		return await new Promise((_resolve, reject) => {
			rejectRefresh = reject;
		});
	};
	ctx.testPool.dbOps.getAccount = (id: string) =>
		[first, second].find((account) => account.id === id) ?? null;
	const url = new URL("http://localhost:8080/v1/codex/responses");
	let data: WebSocketProxyData | undefined;
	await handleWebSocketUpgradeRequest(
		new Request(url, {
			headers: { connection: "Upgrade", upgrade: "websocket" },
		}),
		url,
		ctx,
		{
			upgrade(_req: Request, options: { data: WebSocketProxyData }) {
				data = options.data;
				return true;
			},
		} as unknown as Bun.Server<WebSocketProxyData>,
	);
	if (!data) throw new Error("upgrade did not happen");
	const downstream = new FakeServerWebSocket(data);
	websocketProxyHandler.open?.(
		downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
	);
	await waitFor(
		() => calls,
		(count) => count === 1,
	);
	websocketProxyHandler.close?.(
		downstream as unknown as Bun.ServerWebSocket<WebSocketProxyData>,
		1000,
		"closed",
	);
	if (!rejectRefresh) throw new Error("refresh did not start");
	rejectRefresh(new Error("refresh failed"));
	await waitFor(
		() => ctx.testPool.refreshInFlight.size,
		(count) => count === 0,
	);
	expect(calls).toBe(1);
	expect(FakeUpstreamWebSocket.captures).toHaveLength(0);
});
