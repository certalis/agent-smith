import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";
import {
	NIGHT_PACING_DEFAULTS,
	nightEndAt,
	nightPacingSettings,
	nightWeeklyTarget,
} from "./night-pacing";

const at = (iso: string) => Date.parse(iso);
const paced = NIGHT_PACING_DEFAULTS;

describe("nightEndAt", () => {
	it.each([
		["2026-12-02T20:00:00Z", "2026-12-03T06:00:00Z"],
		["2026-12-02T21:00:00Z", "2026-12-03T06:00:00Z"],
		["2026-12-03T02:00:00Z", "2026-12-03T06:00:00Z"],
		["2026-12-05T22:00:00Z", "2026-12-06T06:00:00Z"],
	])("treats %s as night until %s, weekends included", (now, end) => {
		expect(nightEndAt(paced, at(now))).toBe(at(end));
	});

	it.each([
		"2026-12-03T06:00:00Z",
		"2026-12-02T11:00:00Z",
		"2026-12-02T19:59:59Z",
	])("treats %s as day", (now) => {
		expect(nightEndAt(paced, at(now))).toBeNull();
	});

	it("reads night hours that do not wrap past midnight", () => {
		const late = { ...paced, nightHours: { start: "01:00", end: "05:00" } };
		expect(nightEndAt(late, at("2026-12-03T01:00:00Z"))).toBe(
			at("2026-12-03T04:00:00Z"),
		);
		expect(nightEndAt(late, at("2026-12-02T22:00:00Z"))).toBeNull();
	});
});

describe("nightWeeklyTarget", () => {
	const mondayReset = at("2026-12-07T06:00:00Z");

	it.each([
		["an hour into the window", "2026-11-30T07:00:00Z", (1 - 14) / 70],
		["after three working days", "2026-12-02T20:00:00Z", 0.4],
		["later the same night", "2026-12-02T22:30:00Z", 0.4],
		["over the weekend", "2026-12-06T02:00:00Z", 0.8],
		["after the reset", "2026-12-08T02:00:00Z", 0.8],
	])("counts working time %s", (_, now, target) => {
		expect(nightWeeklyTarget(paced, mondayReset, at(now))).toBeCloseTo(
			target,
			10,
		);
	});

	it("counts a window that starts mid-afternoon by its partial working days", () => {
		const wednesdayReset = at("2026-12-09T12:00:00Z");
		expect(
			nightWeeklyTarget(paced, wednesdayReset, at("2026-12-03T22:00:00Z")),
		).toBeCloseTo((8 + 14 - 14) / 70, 10);
	});

	it("scales the margin to the working days configured", () => {
		const everyDay = nightPacingSettings({
			working_days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
			margin_working_days: 0.5,
		});
		expect(
			nightWeeklyTarget(everyDay, mondayReset, at("2026-12-02T20:00:00Z")),
		).toBeCloseTo((3 - 0.5) / 7, 10);
	});

	describe("for a window whose leftover expires before 10:00", () => {
		const wednesdayNight = at("2026-12-02T22:00:00Z");
		const thursdayEight = at("2026-12-03T07:00:00Z");

		it.each([
			["at 08:00 tomorrow", "2026-12-03T07:00:00Z"],
			["at 10:00 tomorrow", "2026-12-03T09:00:00Z"],
			["at 03:00 tonight", "2026-12-03T02:00:00Z"],
		])("allows full use of a window that resets %s", (_, resetAt) => {
			expect(nightWeeklyTarget(paced, at(resetAt), wednesdayNight)).toBe(1);
		});

		it("keeps the working-week target for a window that resets at 11:00", () => {
			expect(
				nightWeeklyTarget(paced, at("2026-12-03T10:00:00Z"), wednesdayNight),
			).toBeCloseTo((66 - 14) / 70, 10);
		});

		it("keeps the working-week target by day and past an earlier cutoff", () => {
			expect(
				nightWeeklyTarget(paced, thursdayEight, at("2026-12-02T11:00:00Z")),
			).toBeCloseTo((60 - 14) / 70, 10);
			expect(
				nightWeeklyTarget(
					nightPacingSettings({ use_up_before: "06:00" }),
					thursdayEight,
					wednesdayNight,
				),
			).toBeCloseTo((69 - 14) / 70, 10);
		});
	});
});

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
function configFrom(pool: Record<string, unknown> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "agent-smith-night-pacing-"));
	directories.push(directory);
	const path = join(directory, "config.json");
	writeFileSync(
		path,
		JSON.stringify({ providers: { "claude-code": { pool } } }),
	);
	return { config: new Config(path), path };
}

describe("caller night pacing configuration", () => {
	it("fills defaults and keeps the policy across ordinary updates", () => {
		const { config, path } = configFrom({
			caller_night_pacing: { box: { margin_working_days: 0.5 } },
		});
		const expected = { ...NIGHT_PACING_DEFAULTS, marginWorkingDays: 0.5 };
		expect(config.getTeamRouting("claude-code").callerNightPacing).toEqual({
			box: expected,
		});
		config.setProviderPool("claude-code", { max_usage: 0.8 });
		expect(new Config(path).getTeamRouting("claude-code")).toMatchObject({
			maxUsage: 0.8,
			callerNightPacing: { box: expected },
		});
		config.setProviderPool("claude-code", {
			caller_night_pacing: {
				box: {
					time_zone: "America/New_York",
					working_days: ["mon", "tue"],
					working_hours: { start: "09:00", end: "17:00" },
					night_hours: { start: "01:00", end: "05:00" },
					use_up_before: "08:30",
				},
			},
		});
		expect(
			JSON.parse(readFileSync(path, "utf8")).providers["claude-code"].pool
				.caller_night_pacing,
		).toEqual({
			box: {
				time_zone: "America/New_York",
				working_days: ["mon", "tue"],
				working_hours: { start: "09:00", end: "17:00" },
				night_hours: { start: "01:00", end: "05:00" },
				use_up_before: "08:30",
			},
		});
		expect(
			config.getTeamRouting("claude-code").callerNightPacing.box?.useUpBefore,
		).toBe("08:30");
	});

	it.each([
		{ box: { unknown: 1 } },
		{ box: { time_zone: "Mars/Olympus" } },
		{ box: { working_days: { mon: true } } },
		{ box: { working_days: ["mon", "mon"] } },
		{ box: { working_days: ["monday"] } },
		{ box: { working_hours: { start: "21:00", end: "07:00" } } },
		{ box: { working_hours: { start: "7:00", end: "21:00" } } },
		{ box: { night_hours: { start: "21:00", end: "21:00" } } },
		{ box: { margin_working_days: -1 } },
		{ box: { margin_working_days: 8 } },
		{ box: { use_up_before: "24:00" } },
		{ box: { use_up_before: 10 } },
		{ box: null },
		{ "alice@example.test": {} },
		"box",
	])("rejects an invalid night policy without replacing the saved one: %j", (bad) => {
		const { config, path } = configFrom({
			caller_night_pacing: { box: {} },
		});
		const before = config.getTeamRouting("claude-code");
		const saved = readFileSync(path, "utf8");
		expect(() =>
			config.setProviderPool("claude-code", { caller_night_pacing: bad }),
		).toThrow();
		expect(config.getTeamRouting("claude-code")).toEqual(before);
		expect(readFileSync(path, "utf8")).toBe(saved);
	});
});
