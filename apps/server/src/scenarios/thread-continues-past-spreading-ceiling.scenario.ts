import { at, defineScenario } from "./harness/scenario";

const createBody = JSON.stringify({
	model: "claude-retired",
	thread: { type: "create" },
	messages: [{ role: "user", content: "begin work" }],
});
const continueBody = JSON.stringify({
	model: "claude-retired",
	thread: { type: "continue", previous_message_id: "msg_thread" },
	messages: [{ role: "user", content: "the next delta" }],
});
const newBody = JSON.stringify({
	model: "claude-retired",
	messages: [{ role: "user", content: "a new conversation" }],
});

export default defineScenario({
	name: "a thread continuation passes the pool's five-hour ceiling on its own seat, a new request does not",
	config: {
		session_duration_ms: 1,
		providers: {
			"claude-code": {
				enabled: true,
				pool: {
					members: ["acct-a", "acct-b"],
				},
			},
			anthropic: {
				pool: {
					members: ["acct-a", "acct-b"],
				},
			},
			openai: {
				pool: {
					members: ["acct-a", "acct-b"],
				},
			},
			codex: {
				pool: {
					members: ["acct-a", "acct-b"],
				},
			},
		},
		routing: {
			routes: {},
			api_key_accounts: "chooser_or_fallback",
			callers: {},
			hold_seconds: 0,
		},
	},
	// a creates the thread and crosses the default 90% five-hour max_usage,
	// short of the upstream's own limit.
	fleet: [
		{ name: "a", accountUuid: "acct-a", priority: 0 },
		{ name: "b", accountUuid: "acct-b", priority: 1 },
	],
	upstream: [
		{
			account: "a",
			path: "/v1/messages",
			times: 1,
			status: 200,
			headers: {
				"anthropic-ratelimit-unified-status": "allowed",
				"anthropic-ratelimit-unified-5h-status": "allowed",
				"anthropic-ratelimit-unified-5h-utilization": "0.93",
				"anthropic-ratelimit-unified-5h-reset": at("1h"),
			},
			json: { id: "msg_thread", type: "message" },
		},
		{
			account: "a",
			path: "/v1/messages",
			status: 200,
			json: { id: "msg_next", type: "message" },
		},
		{
			account: "b",
			path: "/v1/messages",
			status: 200,
			json: { id: "msg_other", type: "message" },
		},
	],
	steps: [
		{ type: "request", body: createBody, sessionId: "session-thread" },
		{ type: "request", body: continueBody, sessionId: "session-thread" },
		{ type: "request", body: newBody, sessionId: "session-new" },
	],
	assertions: [
		{
			id: "the-continuation-stays-on-its-seat-and-the-new-request-moves",
			type: "upstream",
			accounts: ["a", "a", "b"],
			bodyIdentical: [createBody, continueBody, newBody],
		},
		{
			id: "every-request-is-served",
			type: "client",
			statuses: [200, 200, 200],
		},
	],
});
