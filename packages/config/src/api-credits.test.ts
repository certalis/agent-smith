import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ApiCreditSettings,
	apiCreditBalance,
	apiCreditCycle,
} from "./api-credits";
import { Config } from "./index";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function configWith(providers: Record<string, unknown>) {
	const directory = mkdtempSync(join(tmpdir(), "agent-smith-api-credits-"));
	directories.push(directory);
	const path = join(directory, "config.json");
	writeFileSync(path, JSON.stringify({ providers }));
	return { config: new Config(path), path };
}

const at = (iso: string) => Date.parse(iso);
const monthly = (
	overrides: Partial<ApiCreditSettings> = {},
): ApiCreditSettings => ({
	monthlyUsd: 100,
	resetDay: 1,
	resetTime: "00:00",
	timeZone: "UTC",
	...overrides,
});

describe("API credit cycle", () => {
	it.each([
		[
			"mid-month",
			monthly(),
			"2026-12-15T12:00:00Z",
			"2026-12-01T00:00:00Z",
			"2027-01-01T00:00:00Z",
		],
		[
			"at the reset instant",
			monthly(),
			"2026-12-01T00:00:00Z",
			"2026-12-01T00:00:00Z",
			"2027-01-01T00:00:00Z",
		],
		[
			"just before a reset day later in the month",
			monthly({ resetDay: 15, resetTime: "09:30" }),
			"2026-12-15T09:29:00Z",
			"2026-11-15T09:30:00Z",
			"2026-12-15T09:30:00Z",
		],
		[
			"a reset day past February's end",
			monthly({ resetDay: 31 }),
			"2027-02-10T00:00:00Z",
			"2027-01-31T00:00:00Z",
			"2027-02-28T00:00:00Z",
		],
		[
			"the month after a clamped reset",
			monthly({ resetDay: 31 }),
			"2027-03-01T00:00:00Z",
			"2027-02-28T00:00:00Z",
			"2027-03-31T00:00:00Z",
		],
		[
			"a local reset across a daylight-saving change",
			monthly({ resetDay: 1, resetTime: "09:00", timeZone: "Europe/Paris" }),
			"2027-04-10T00:00:00Z",
			"2027-04-01T07:00:00Z",
			"2027-05-01T07:00:00Z",
		],
		[
			"a local reset in winter time",
			monthly({ resetDay: 1, resetTime: "09:00", timeZone: "Europe/Paris" }),
			"2026-12-01T07:30:00Z",
			"2026-11-01T08:00:00Z",
			"2026-12-01T08:00:00Z",
		],
	] as const)("finds the cycle %s", (_label, settings, now, startAt, resetAt) => {
		expect(apiCreditCycle(settings, at(now))).toEqual({
			startAt: at(startAt),
			resetAt: at(resetAt),
		});
	});
});

describe("API credit balance", () => {
	const now = at("2026-12-15T12:00:00Z");

	it("subtracts the spend recorded since the cycle started", () => {
		const since: number[] = [];
		const balance = apiCreditBalance(
			monthly(),
			{ rate_limited_until: null },
			(start) => {
				since.push(start);
				return 37.5;
			},
			now,
		);
		expect(since).toEqual([at("2026-12-01T00:00:00Z")]);
		expect(balance).toEqual({
			monthlyUsd: 100,
			spentUsd: 37.5,
			remainingUsd: 62.5,
			cycleStartAt: at("2026-12-01T00:00:00Z"),
			resetAt: at("2027-01-01T00:00:00Z"),
			spent: false,
		});
	});

	it("never reports a negative balance", () => {
		expect(
			apiCreditBalance(monthly(), { rate_limited_until: null }, () => 140, now)
				.remainingUsd,
		).toBe(0);
	});

	it("reports nothing left once the provider refused the account until the reset", () => {
		expect(
			apiCreditBalance(
				monthly(),
				{ rate_limited_until: at("2027-01-01T00:00:00Z") },
				() => 12,
				now,
			),
		).toMatchObject({ spentUsd: 12, remainingUsd: 0, spent: true });
	});

	it("keeps the balance through a short cooldown", () => {
		expect(
			apiCreditBalance(
				monthly(),
				{ rate_limited_until: now + 5 * 60_000 },
				() => 12,
				now,
			),
		).toMatchObject({ remainingUsd: 88, spent: false });
	});
});

describe("API credit configuration", () => {
	it("reads defaults and keeps credits outside the provider pool", () => {
		const { config } = configWith({
			anthropic: { api_credits: { "team-key": { monthly_usd: 200 } } },
		});
		expect(config.getApiCredits()).toEqual({
			anthropic: {
				"team-key": {
					monthlyUsd: 200,
					resetDay: 1,
					resetTime: "00:00",
					timeZone: "UTC",
				},
			},
		});
		expect(config.getProviderPoolConfig("anthropic")).toBeUndefined();
		expect(config.getRuntime().apiCredits).toEqual(config.getApiCredits());
	});

	it("replaces the whole map, persists it and removes it when empty", () => {
		const { config, path } = configWith({
			anthropic: { api_credits: { old: { monthly_usd: 10 } } },
		});
		config.setApiCredits("anthropic", {
			"team-key": {
				monthly_usd: 150,
				reset_day: 15,
				reset_time: "09:00",
				time_zone: "Europe/Paris",
			},
		});
		expect(new Config(path).getApiCreditsConfig("anthropic")).toEqual({
			"team-key": {
				monthly_usd: 150,
				reset_day: 15,
				reset_time: "09:00",
				time_zone: "Europe/Paris",
			},
		});
		config.setApiCredits("anthropic", {});
		expect(
			JSON.parse(readFileSync(path, "utf8")).providers.anthropic,
		).not.toHaveProperty("api_credits");
	});

	it.each([
		{ key: { monthly_usd: 0 } },
		{ key: { monthly_usd: -5 } },
		{ key: { monthly_usd: "100" } },
		{ key: { monthly_usd: Number.NaN } },
		{ key: { reset_day: 1 } },
		{ key: { monthly_usd: 100, reset_day: 0 } },
		{ key: { monthly_usd: 100, reset_day: 32 } },
		{ key: { monthly_usd: 100, reset_day: 1.5 } },
		{ key: { monthly_usd: 100, reset_time: "24:00" } },
		{ key: { monthly_usd: 100, time_zone: "Mars/Olympus" } },
		{ key: { monthly_usd: 100, renews: "monthly" } },
		{ key: 100 },
		{ key: [] },
		"100",
	])("rejects %j without replacing the saved credits", (bad) => {
		const { config, path } = configWith({
			anthropic: { api_credits: { key: { monthly_usd: 10 } } },
		});
		const saved = readFileSync(path, "utf8");
		expect(() => config.setApiCredits("anthropic", bad)).toThrow();
		expect(readFileSync(path, "utf8")).toBe(saved);
		expect(config.getApiCreditsConfig("anthropic")).toEqual({
			key: { monthly_usd: 10 },
		});
	});

	it("refuses credits for a provider it does not know", () => {
		const { config } = configWith({});
		expect(() =>
			config.setApiCredits("no-such-provider", { key: { monthly_usd: 10 } }),
		).toThrow("Unknown provider");
	});

	it("drops a hand-edited map with one invalid entry", () => {
		const { config } = configWith({
			anthropic: {
				api_credits: {
					good: { monthly_usd: 10 },
					bad: { monthly_usd: -1 },
				},
			},
		});
		expect(config.getApiCredits()).toEqual({});
	});
});
