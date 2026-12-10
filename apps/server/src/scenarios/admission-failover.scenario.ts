import { defineScenario } from "./harness/scenario";

const pool = {
	members: ["acct-a", "acct-b"],
	admission: { cap: 1, queue_limit: 0, wait_ms: 1000 },
};
const path = "/v1/pool/anthropic-messages/v1/messages";
const body = (content: string) =>
	JSON.stringify({
		model: "claude-opus-4-5",
		messages: [{ role: "user", content }],
	});

export default defineScenario({
	name: "a seat whose admission queue is full hands the request to the next pooled seat",
	config: {
		providers: {
			"claude-code": { enabled: true, pool },
			anthropic: { pool },
			openai: { pool },
			codex: { pool },
		},
		routing: {
			routes: { "anthropic-messages": ["claude-code"] },
			api_key_accounts: "chooser_or_fallback",
			callers: {},
			hold_seconds: 0,
		},
	},
	fleet: [
		{ name: "a", accountUuid: "acct-a", priority: 1 },
		{ name: "b", accountUuid: "acct-b", priority: 2 },
	],
	upstream: [
		{
			id: "first-response",
			account: "a",
			path: "/v1/messages",
			status: 200,
			json: { ok: true },
			times: 1,
			hold: { received: 1, release: "manual" },
		},
		{ account: "b", path: "/v1/messages", status: 200, json: { ok: true } },
	],
	steps: [
		{
			type: "request",
			id: "first",
			path,
			waitForCompletion: false,
			waitForUpstream: 1,
			body: body("first"),
		},
		{ type: "request", id: "second", path, body: body("second") },
		{ type: "release", id: "first-response" },
		{ type: "await", id: "first" },
	],
	assertions: [
		{ id: "both-clients-succeed", type: "client", statuses: [200, 200] },
		{
			id: "the-next-seat-serves-the-refused-request",
			type: "upstream",
			accounts: ["a", "b"],
		},
	],
});
