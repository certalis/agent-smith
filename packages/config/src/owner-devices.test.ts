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
	const directory = mkdtempSync(join(tmpdir(), "agent-smith-owner-devices-"));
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

describe("owner-only account configuration", () => {
	it("serves every account to everyone by default", () => {
		expect(
			configFrom().config.getTeamRouting("claude-code").ownerDevicesByEmail,
		).toEqual({});
	});

	it("normalizes owner emails and keeps them until a POST replaces or clears them", () => {
		const { config, path } = configFrom({
			owner_devices_by_email: { " Dev@Example.test ": ["dev-laptop"] },
		});
		expect(config.getTeamRouting("claude-code").ownerDevicesByEmail).toEqual({
			"dev@example.test": ["dev-laptop"],
		});

		config.setProviderPool("claude-code", { enabled: false });
		expect(
			new Config(path).getTeamRouting("claude-code").ownerDevicesByEmail,
		).toEqual({ "dev@example.test": ["dev-laptop"] });

		config.setProviderPool("claude-code", {
			owner_devices_by_email: {
				" Other@Example.test ": ["other-laptop", "other_desktop"],
			},
		});
		expect(savedPool(path).owner_devices_by_email).toEqual({
			"other@example.test": ["other-laptop", "other_desktop"],
		});

		config.setProviderPool("claude-code", { owner_devices_by_email: {} });
		expect(
			new Config(path).getTeamRouting("claude-code").ownerDevicesByEmail,
		).toEqual({});
	});

	it.each([
		{ owner_devices_by_email: { "dev@example.test": [] } },
		{ owner_devices_by_email: { "dev@example.test": "dev-laptop" } },
		{ owner_devices_by_email: { "dev@example.test": [""] } },
		{ owner_devices_by_email: { "dev@example.test": ["dev laptop"] } },
		{ owner_devices_by_email: { "dev@example.test": ["dev@example.test"] } },
		{ owner_devices_by_email: { "dev@example.test": ["d".repeat(65)] } },
		{ owner_devices_by_email: { "dev@example.test": [42] } },
		{ owner_devices_by_email: { "dev@example.test": ["dev", "dev"] } },
		{
			owner_devices_by_email: {
				"dev@example.test": Array.from({ length: 129 }, (_, i) => `d${i}`),
			},
		},
		{ owner_devices_by_email: { "not-an-email": ["dev-laptop"] } },
		{
			owner_devices_by_email: {
				"Dev@example.test": ["dev-laptop"],
				"dev@example.test": ["dev-desktop"],
			},
		},
		{ owner_devices_by_email: [] },
		{ owner_devices_by_email: null },
	])("rejects an invalid owner map without replacing the saved policy: %j", (bad) => {
		const { config, path } = configFrom({
			enabled: true,
			owner_devices_by_email: { "dev@example.test": ["dev-laptop"] },
		});
		const before = config.getTeamRouting("claude-code");
		const saved = readFileSync(path, "utf8");
		expect(() => config.setProviderPool("claude-code", bad)).toThrow();
		expect(config.getTeamRouting("claude-code")).toEqual(before);
		expect(readFileSync(path, "utf8")).toBe(saved);
	});
});
