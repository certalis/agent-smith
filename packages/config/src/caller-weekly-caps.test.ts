import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, callerWeeklyCap } from "./index";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
function configFrom(pool: Record<string, unknown> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "agent-smith-caller-caps-"));
	directories.push(directory);
	const path = join(directory, "config.json");
	writeFileSync(
		path,
		JSON.stringify({ providers: { "claude-code": { pool } } }),
	);
	return { config: new Config(path), path };
}

describe("a device sharing another device's weekly ceiling", () => {
	it("follows that device's number as it changes", () => {
		const { config, path } = configFrom({
			caller_weekly_max_usage: { box: 0.7, floor: "box" },
		});
		const capOf = (caller: string, from = config) =>
			callerWeeklyCap(
				from.getTeamRouting("claude-code").callerWeeklyMaxUsage,
				caller,
			);
		expect(capOf("floor")).toBe(0.7);

		config.setProviderPool("claude-code", {
			caller_weekly_max_usage: { box: 0.5, floor: "box" },
		});
		expect(capOf("floor", new Config(path))).toBe(0.5);
		expect(capOf("laptop")).toBeUndefined();
	});

	it.each([
		{ floor: "box" },
		{ box: 0.7, floor: "relay", relay: "box" },
		{ box: 0.7, floor: "floor" },
		{ box: 0.7, floor: "toString" },
		{ box: 0.7, floor: "" },
	])("rejects a map whose shared ceiling names no number: %j", (caps) => {
		const { config, path } = configFrom({
			enabled: true,
			caller_weekly_max_usage: { box: 0.7 },
		});
		const saved = readFileSync(path, "utf8");
		expect(() =>
			config.setProviderPool("claude-code", { caller_weekly_max_usage: caps }),
		).toThrow("Invalid provider pool field: caller_weekly_max_usage");
		expect(readFileSync(path, "utf8")).toBe(saved);
	});
});
