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
	const directory = mkdtempSync(join(tmpdir(), "agent-smith-daily-pace-"));
	directories.push(directory);
	const path = join(directory, "config.json");
	writeFileSync(
		path,
		JSON.stringify({ providers: { "claude-code": { pool } } }),
	);
	return { config: new Config(path), path };
}
const savedPool = (path: string) =>
	JSON.parse(readFileSync(path, "utf8")).providers["claude-code"].pool;

describe("daily-paced account configuration", () => {
	it("paces no account by default", () => {
		expect(
			configFrom().config.getTeamRouting("claude-code").dailyPacedEmails,
		).toEqual([]);
	});

	it("normalizes paced emails and keeps them until a POST replaces or clears them", () => {
		const { config, path } = configFrom({
			daily_paced_emails: [" Box@Example.test "],
		});
		expect(config.getTeamRouting("claude-code").dailyPacedEmails).toEqual([
			"box@example.test",
		]);

		config.setProviderPool("claude-code", { enabled: false });
		expect(
			new Config(path).getTeamRouting("claude-code").dailyPacedEmails,
		).toEqual(["box@example.test"]);

		config.setProviderPool("claude-code", {
			daily_paced_emails: [" Other@Example.test ", "third@example.test"],
		});
		expect(savedPool(path).daily_paced_emails).toEqual([
			"other@example.test",
			"third@example.test",
		]);

		config.setProviderPool("claude-code", { daily_paced_emails: [] });
		expect(
			new Config(path).getTeamRouting("claude-code").dailyPacedEmails,
		).toEqual([]);
	});

	it("drops a hand-edited list with one invalid entry", () => {
		expect(
			configFrom({
				daily_paced_emails: ["box@example.test", "not-an-email"],
			}).config.getTeamRouting("claude-code").dailyPacedEmails,
		).toEqual([]);
	});

	it.each([
		{ daily_paced_emails: ["not-an-email"] },
		{ daily_paced_emails: ["box@example.test", 42] },
		{ daily_paced_emails: ["Box@example.test", " box@example.test"] },
		{ daily_paced_emails: "box@example.test" },
		{ daily_paced_emails: { "box@example.test": true } },
		{ daily_paced_emails: null },
	])("rejects an invalid list without replacing the saved one: %j", (bad) => {
		const { config, path } = configFrom({
			enabled: true,
			daily_paced_emails: ["box@example.test"],
		});
		const before = config.getTeamRouting("claude-code");
		const saved = readFileSync(path, "utf8");
		expect(() => config.setProviderPool("claude-code", bad)).toThrow();
		expect(config.getTeamRouting("claude-code")).toEqual(before);
		expect(readFileSync(path, "utf8")).toBe(saved);
	});
});
