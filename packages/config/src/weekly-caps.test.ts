import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
function configFrom(pool: Record<string, unknown> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "agent-smith-weekly-cap-"));
	directories.push(directory);
	const path = join(directory, "config.json");
	const { caller_provider_fallback, ...poolSettings } = pool;
	const callers =
		caller_provider_fallback &&
		Object.fromEntries(
			Object.entries(caller_provider_fallback as Record<string, string>).map(
				([name, value]) => [name, { allow_fallbacks: value === "ordered" }],
			),
		);
	writeFileSync(
		path,
		JSON.stringify({
			providers: { "claude-code": { pool: poolSettings } },
			routing: callers ? { callers } : {},
		}),
	);
	return { config: new Config(path), path };
}

describe("usage cap configuration", () => {
	it("defaults weekly usage to 95% while preserving the five-hour cap", () => {
		expect(configFrom().config.getTeamRouting("claude-code")).toMatchObject({
			maxUsage: 0.9,
			maxUsageByEmail: {},
			weeklyMaxUsage: 0.95,
			weeklyMaxUsageByEmail: {},
			callerWeeklyMaxUsage: {},
		});
	});
	it("accepts a 100% weekly cap for one enrolled account", () => {
		expect(
			configFrom({
				weekly_max_usage_by_email: { "full@example.test": 1 },
			}).config.getTeamRouting("claude-code"),
		).toMatchObject({
			weeklyMaxUsage: 0.95,
			weeklyMaxUsageByEmail: { "full@example.test": 1 },
		});
	});
	it("accepts 100% five-hour and weekly ceilings", () => {
		const { config } = configFrom();
		config.setProviderPool("claude-code", {
			max_usage: 1,
			max_usage_by_email: { "full@example.test": 1 },
			weekly_max_usage: 1,
		});
		expect(config.getTeamRouting("claude-code")).toMatchObject({
			maxUsage: 1,
			maxUsageByEmail: { "full@example.test": 1 },
			weeklyMaxUsage: 1,
		});
	});
	it("normalizes private caps and preserves them across ordinary updates", () => {
		const { config, path } = configFrom({
			max_usage_by_email: { " Lead@Example.test ": 0.5 },
			weekly_max_usage: 0.95,
			weekly_max_usage_by_email: { " Tech@Example.test ": 0.3 },
			caller_weekly_max_usage: { alice: 0.7 },
			caller_provider_fallback: { "agents-box": "ordered" },
		});
		expect(config.getTeamRouting("claude-code")).toMatchObject({
			maxUsageByEmail: { "lead@example.test": 0.5 },
			weeklyMaxUsage: 0.95,
			weeklyMaxUsageByEmail: { "tech@example.test": 0.3 },
			callerWeeklyMaxUsage: { alice: 0.7 },
		});
		expect(config.getRouting().callers["agents-box"]?.allowFallbacks).toBe(
			true,
		);
		config.setProviderPool("claude-code", { enabled: false });
		expect(new Config(path).getTeamRouting("claude-code")).toMatchObject({
			enabled: false,
			maxUsageByEmail: { "lead@example.test": 0.5 },
			weeklyMaxUsageByEmail: { "tech@example.test": 0.3 },
			callerWeeklyMaxUsage: { alice: 0.7 },
		});
		config.setProviderPool("claude-code", {
			max_usage: 0.8,
			max_usage_by_email: { " Other@Example.test ": 0.9 },
			weekly_max_usage: 0.9,
			weekly_max_usage_by_email: { " Other@Example.test ": 0.95 },
			caller_weekly_max_usage: { bob: 0.8 },
		});
		expect(new Config(path).getTeamRouting("claude-code")).toMatchObject({
			maxUsage: 0.8,
			maxUsageByEmail: { "other@example.test": 0.9 },
			weeklyMaxUsage: 0.9,
			weeklyMaxUsageByEmail: { "other@example.test": 0.95 },
			callerWeeklyMaxUsage: { bob: 0.8 },
		});
		expect(
			JSON.parse(readFileSync(path, "utf8")).providers["claude-code"].pool,
		).toEqual({
			enabled: false,
			max_usage: 0.8,
			max_usage_by_email: { "other@example.test": 0.9 },
			weekly_max_usage: 0.9,
			weekly_max_usage_by_email: { "other@example.test": 0.95 },
			caller_weekly_max_usage: { bob: 0.8 },
		});
	});
	it.each([
		...[0, -0.1, 1.001, Number.NaN, Infinity, "0.3", null].map((value) => ({
			max_usage: value,
		})),
		...[0, -0.1, 1.001, Number.NaN, Infinity, "0.3", null].map((value) => ({
			max_usage_by_email: { "lead@example.test": value },
		})),
		{ max_usage_by_email: { "invalid-email": 0.5 } },
		{
			max_usage_by_email: {
				"Lead@example.test": 0.5,
				"lead@example.test": 0.4,
			},
		},
		{ max_usage_by_email: [] },
		{ max_usage_by_email: null },
		...[0, -0.1, 1.001, Number.NaN, Infinity, "0.3", null].map((value) => ({
			weekly_max_usage: value,
		})),
		...[0, -0.1, 1.001, Number.NaN, Infinity, "0.3", null].map((value) => ({
			weekly_max_usage_by_email: { "tech@example.test": value },
		})),
		...[0, -0.1, 0.951, Number.NaN, Infinity, "0.3", null].map((value) => ({
			caller_weekly_max_usage: { alice: value },
		})),
		{ weekly_max_usage_by_email: { "invalid-email": 0.3 } },
		{ weekly_max_usage_by_email: [] },
		{ weekly_max_usage_by_email: null },
		{ caller_weekly_max_usage: { "alice@example.test": 0.7 } },
		{ caller_weekly_max_usage: [] },
		{ caller_weekly_max_usage: null },
	])("rejects an invalid cap without replacing the saved policy: %j", (bad) => {
		const { config, path } = configFrom({ enabled: true, max_usage: 0.8 });
		const before = config.getTeamRouting("claude-code");
		const saved = readFileSync(path, "utf8");
		expect(() =>
			config.setProviderPool("claude-code", { enabled: false, ...bad }),
		).toThrow();
		expect(config.getTeamRouting("claude-code")).toEqual(before);
		expect(readFileSync(path, "utf8")).toBe(saved);
	});
});
