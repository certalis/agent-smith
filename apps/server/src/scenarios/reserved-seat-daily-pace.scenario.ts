import { defineScenario } from "./harness/scenario";
import {
	standaloneRequest,
	standaloneWire,
	wireDeviceKey,
	wireProxyKey,
} from "./harness/wire-fixture";

const now = 1_700_000_000_000;
const hour = 60 * 60 * 1_000;
// Day 5 of the reserved seat's week: its pace allows 5/7 until the next day step, in one hour.
const reservedWeekReset = now + 49 * hour;
const sharedWeekReset = now + 72 * hour;
const nextDayStep = now + hour;

const window = (resetAt: number, utilization: number) => ({
	resetAt,
	seenAt: now,
	status: "allowed" as const,
	utilization,
});

const seat = (
	name: string,
	weekly: number,
	weeklyResetAt: number,
	priority: number,
) => ({
	name,
	accountUuid: `acct-${name}`,
	enrollmentContact: { email: `${name}@example.test` },
	priority,
	tokenExpiresIn: "24h" as const,
	quotaState: {
		windows: {
			unified5h: window(now + 3 * hour, 0.1),
			unified7d: window(weeklyResetAt, weekly),
		},
	},
});

const weeklyUse = (utilization: string, resetAt: number) => ({
	"anthropic-ratelimit-unified-7d-status": "allowed",
	"anthropic-ratelimit-unified-7d-utilization": utilization,
	"anthropic-ratelimit-unified-7d-reset": String(resetAt / 1_000),
});

const body = (topic: string) =>
	JSON.stringify({
		model: "claude-opus-4-5",
		messages: [{ role: "user", content: topic }],
	});

const deviceRequest = (id: string, topic: string) => ({
	...standaloneRequest,
	id,
	body: body(topic),
	sessionId: id,
});

export default defineScenario({
	...standaloneWire,
	name: "a reserved seat serves its device first, past the device's weekly ceiling, one day of its week at a time",
	config: {
		providers: {
			"claude-code": {
				enabled: true,
				pool: {
					members: ["acct-reserved", "acct-shared"],
					max_usage: 0.9,
					weekly_max_usage: 0.95,
					caller_weekly_max_usage: { "synthetic-device": 0.5 },
					owner_devices_by_email: {
						"reserved@example.test": ["synthetic-device"],
					},
					daily_paced_emails: [" Reserved@Example.test "],
				},
			},
		},
		routing: {
			routes: { "anthropic-messages": ["claude-code"] },
			api_key_accounts: "chooser_or_fallback",
			callers: {},
			hold_seconds: 0,
		},
	},
	fleet: [
		seat("reserved", 0.6, reservedWeekReset, 5),
		seat("shared", 0.3, sharedWeekReset, 0),
	],
	upstream: [
		{
			account: "reserved",
			path: "/v1/messages",
			times: 1,
			status: 200,
			json: { ok: true },
			headers: weeklyUse("0.72", reservedWeekReset),
		},
		{
			account: "shared",
			path: "/v1/messages",
			times: 1,
			status: 200,
			json: { ok: true },
			headers: weeklyUse("0.55", sharedWeekReset),
		},
		{
			account: "reserved",
			path: "/v1/messages",
			status: 200,
			json: { ok: true },
		},
	],
	steps: [
		deviceRequest(
			"own-seat-first",
			"The reserved seat comes before a shared seat with a better priority and less use, past the device's 50% ceiling",
		),
		{
			type: "request",
			transport: "unix",
			id: "not-the-owner",
			path: "/v1/pool/anthropic-messages/v1/messages",
			headers: { "x-api-key": wireProxyKey },
			body: body(
				"A request without the device key never reaches the reserved seat",
			),
			sessionId: "not-the-owner",
		},
		deviceRequest(
			"paced",
			"At 72% on day 5 the reserved seat waits for its next day, and the shared seat is past the device's ceiling",
		),
		{
			type: "request",
			transport: "unix",
			id: "status-paced",
			method: "GET",
			path: "/api/pool-status?pool=anthropic-messages&nightBudget=1",
			headers: {
				"x-api-key": wireProxyKey,
				"x-agent-smith-device-key": wireDeviceKey,
			},
			body: "",
		},
		{ type: "advance", by: "3600s" },
		deviceRequest(
			"next-day",
			"Day 6 allows 6/7 of the week, so the reserved seat serves again",
		),
	],
	assertions: [
		{
			id: "the-device-is-served-on-its-own-seat",
			type: "client",
			request: "own-seat-first",
			status: 200,
		},
		{
			id: "the-other-caller-is-served-on-the-shared-seat",
			type: "client",
			request: "not-the-owner",
			status: 200,
		},
		{
			id: "the-pace-names-the-next-day-step-not-the-weekly-reset",
			type: "client",
			request: "paced",
			status: 429,
			header: { name: "retry-after", value: "3600" },
		},
		{
			id: "pool-status-has-no-seat-for-the-device",
			type: "client",
			request: "status-paced",
			jsonPath: { path: "eligibleAccounts", value: 0 },
		},
		{
			id: "pool-status-retries-at-the-next-day-step",
			type: "client",
			request: "status-paced",
			jsonPath: { path: "retryAtMs", value: nextDayStep },
		},
		{
			id: "a-reserved-seat-gives-a-budget-without-a-night-policy",
			type: "client",
			request: "status-paced",
			jsonPath: { path: "nightBudget.night", value: false },
		},
		{
			id: "the-paced-seat-has-no-headroom-left-today",
			type: "client",
			request: "status-paced",
			jsonPath: { path: "nightBudget.ownSeatsCostEq", value: 0 },
		},
		{
			id: "the-next-day-serves-again",
			type: "client",
			request: "next-day",
			status: 200,
		},
		{
			id: "reserved-shared-then-reserved-again",
			type: "upstream",
			accounts: ["reserved", "shared", "reserved"],
		},
	],
});
