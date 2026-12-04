import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseOperations } from "./database-operations";
import { ACCOUNT_COST_SINCE_SQL } from "./repositories/request.repository";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop() as string, { force: true, recursive: true });
	}
});

describe("DatabaseOperations", () => {
	it("enables foreign key enforcement during initialization", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
		tempDirs.push(tempDir);

		const dbOps = new DatabaseOperations(join(tempDir, "agent-smith.db"));

		try {
			const pragma = dbOps.getDatabase().query("PRAGMA foreign_keys").get() as {
				foreign_keys: 0 | 1;
			} | null;

			expect(pragma?.foreign_keys).toBe(1);
		} finally {
			dbOps.close();
		}
	});

	it("leaves the schema to the connection that migrates when asked not to migrate", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
		tempDirs.push(tempDir);

		const dbOps = new DatabaseOperations(join(tempDir, "agent-smith.db"), {
			migrate: false,
		});

		try {
			expect(
				dbOps
					.getDatabase()
					.query("SELECT name FROM sqlite_master WHERE type = 'table'")
					.all(),
			).toEqual([]);
		} finally {
			dbOps.close();
		}
	});

	it("removes conversation provider state when its pinned account is deleted", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "ccflare-db-ops-"));
		tempDirs.push(tempDir);
		const dbOps = new DatabaseOperations(join(tempDir, "ccflare.db"));

		try {
			const account = dbOps.createAccount({
				name: "provider-preference-owner",
				provider: "anthropic",
				auth_method: "api_key",
				api_key: "sk-test",
			});
			dbOps.upsertConversationPin("opaque-pin", account.id, 100);
			dbOps.upsertConversationProviderPreference(
				"opaque-pin",
				"kimi-claude",
				true,
				100,
			);
			dbOps.upsertConversationProviderBlock(
				"opaque-pin",
				"qwen-claude",
				"request-rate",
				200,
				100,
			);

			expect(dbOps.deleteAccount(account.id)).toBe(true);
			expect(dbOps.getConversationProviderPreference("opaque-pin")).toBeNull();
			expect(
				dbOps.getConversationProviderBlock("opaque-pin", "qwen-claude"),
			).toBeNull();
		} finally {
			dbOps.close();
		}
	});

	it("lists request summaries with account names and preserves zero-valued usage", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
		tempDirs.push(tempDir);

		const dbOps = new DatabaseOperations(join(tempDir, "agent-smith.db"));

		try {
			const account = dbOps.createAccount({
				name: "summary-owner",
				provider: "openai",
				auth_method: "api_key",
				api_key: "sk-test",
			});

			dbOps.saveRequest(
				"request-zero",
				"POST",
				"/v1/openai/responses",
				"openai",
				"/responses",
				account.id,
				200,
				true,
				null,
				0,
				0,
				{
					model: "gpt-4o-mini",
					promptTokens: 0,
					completionTokens: 0,
					totalTokens: 0,
					costUsd: 0,
					inputTokens: 0,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					outputTokens: 0,
					reasoningTokens: 0,
					tokensPerSecond: 0,
				},
			);

			expect(dbOps.listRequestSummaries(1)).toEqual([
				expect.objectContaining({
					id: "request-zero",
					accountUsed: account.id,
					accountName: "summary-owner",
					promptTokens: 0,
					completionTokens: 0,
					totalTokens: 0,
					inputTokens: 0,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					outputTokens: 0,
					reasoningTokens: 0,
					costUsd: 0,
					tokensPerSecond: 0,
				}),
			]);
		} finally {
			dbOps.close();
		}
	});

	it("aggregates analytics through the repository facade", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
		tempDirs.push(tempDir);

		const dbOps = new DatabaseOperations(join(tempDir, "agent-smith.db"));

		try {
			const db = dbOps.getDatabase();
			const account = dbOps.createAccount({
				name: "analytics-owner",
				provider: "openai",
				auth_method: "api_key",
				api_key: "sk-test",
			});
			const now = Date.now();

			db.run(
				`
					INSERT INTO requests (
						id,
						timestamp,
						method,
						path,
						provider,
						upstream_path,
						account_used,
						status_code,
						success,
						error_message,
						response_time_ms,
						failover_attempts,
						model,
						prompt_tokens,
						completion_tokens,
						total_tokens,
						cost_usd,
						input_tokens,
						cache_read_input_tokens,
						cache_creation_input_tokens,
						output_tokens,
						reasoning_tokens,
						output_tokens_per_second
					)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				`,
				[
					"analytics-success",
					now - 1_000,
					"POST",
					"/v1/openai/responses",
					"openai",
					"/responses",
					account.id,
					200,
					1,
					null,
					125,
					0,
					"gpt-4o-mini",
					4,
					6,
					10,
					1.5,
					4,
					0,
					0,
					6,
					0,
					12,
				],
			);
			db.run(
				`
					INSERT INTO requests (
						id,
						timestamp,
						method,
						path,
						provider,
						upstream_path,
						account_used,
						status_code,
						success,
						error_message,
						response_time_ms,
						failover_attempts,
						model,
						prompt_tokens,
						completion_tokens,
						total_tokens,
						cost_usd,
						input_tokens,
						cache_read_input_tokens,
						cache_creation_input_tokens,
						output_tokens,
						reasoning_tokens,
						output_tokens_per_second
					)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				`,
				[
					"analytics-failure",
					now - 500,
					"POST",
					"/v1/openai/responses",
					"openai",
					"/responses",
					account.id,
					429,
					0,
					"rate limited",
					250,
					1,
					"gpt-4o-mini",
					1,
					1,
					2,
					0.2,
					1,
					0,
					0,
					1,
					0,
					4,
				],
			);

			const analytics = dbOps.getAnalytics({
				startMs: now - 10_000,
				bucketMs: 1_000,
			});

			expect(analytics.totals).toEqual(
				expect.objectContaining({
					requests: 2,
					activeAccounts: 1,
					totalTokens: 12,
					totalCostUsd: 1.7,
				}),
			);
			expect(analytics.modelDistribution).toEqual([
				{ model: "gpt-4o-mini", count: 2 },
			]);
			expect(analytics.accountPerformance).toEqual([
				expect.objectContaining({
					name: "analytics-owner",
					requests: 2,
					successRate: 50,
				}),
			]);
			expect(analytics.providerBreakdown).toEqual([
				expect.objectContaining({
					provider: "openai",
					requests: 2,
					totalTokens: 12,
					totalCostUsd: 1.7,
				}),
			]);
		} finally {
			dbOps.close();
		}
	});

	it("breaks analytics down by the device caller that sent each request", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
		tempDirs.push(tempDir);

		const dbOps = new DatabaseOperations(join(tempDir, "agent-smith.db"));

		try {
			const now = Date.now();
			const save = (id: string, costUsd: number, callerId?: string) =>
				dbOps.saveRequest(
					id,
					"POST",
					"/v1/claude-code/v1/messages",
					"claude-code",
					"/v1/messages",
					null,
					200,
					true,
					null,
					100,
					0,
					{
						model: "claude-sonnet",
						inputTokens: 1,
						cacheReadInputTokens: 10,
						cacheCreationInputTokens: 2,
						outputTokens: 3,
						costUsd,
					},
					{ timestamp: now - 1_000, storePayload: false, callerId },
				);
			save("alice-1", 1, "alice-laptop");
			save("alice-2", 2, "alice-laptop");
			save("bob-1", 0.5, "bob-laptop");
			save("forwarding-key", 0.25);

			const analytics = dbOps.getAnalytics({
				startMs: now - 10_000,
				bucketMs: 1_000,
			});

			expect(analytics.callerBreakdown).toEqual([
				{
					caller: "alice-laptop",
					requests: 2,
					tokenBreakdown: {
						inputTokens: 2,
						cacheReadInputTokens: 20,
						cacheCreationInputTokens: 4,
						outputTokens: 6,
					},
					totalCostUsd: 3,
				},
				expect.objectContaining({
					caller: "bob-laptop",
					requests: 1,
					totalCostUsd: 0.5,
				}),
				expect.objectContaining({
					caller: null,
					requests: 1,
					totalCostUsd: 0.25,
				}),
			]);
		} finally {
			dbOps.close();
		}
	});

	it("resets statistics consistently through the shared facade helper", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
		tempDirs.push(tempDir);

		const dbOps = new DatabaseOperations(join(tempDir, "agent-smith.db"));

		try {
			const account = dbOps.createAccount({
				name: "stats-owner",
				provider: "anthropic",
				auth_method: "api_key",
				api_key: "sk-test",
			});

			dbOps.updateAccountUsage(account.id);
			dbOps.saveRequest(
				"request-one",
				"POST",
				"/v1/anthropic/v1/messages",
				"anthropic",
				"/v1/messages",
				account.id,
				200,
				true,
				null,
				10,
				0,
			);

			expect(dbOps.getRecentRequests(10)).toHaveLength(1);
			expect(dbOps.getAccount(account.id)?.request_count).toBe(1);

			dbOps.resetStats();

			const resetAccount = dbOps.getAccount(account.id);
			expect(resetAccount?.request_count).toBe(0);
			expect(resetAccount?.session_request_count).toBe(0);
			expect(resetAccount?.session_start).toBeNull();

			expect(dbOps.getRecentRequests(10)).toHaveLength(0);
		} finally {
			dbOps.close();
		}
	});

	describe("retention cleanup", () => {
		const DAY = 24 * 60 * 60 * 1000;

		function saveWithPayload(
			dbOps: DatabaseOperations,
			id: string,
			ageMs: number,
		): void {
			dbOps.saveRequest(
				id,
				"POST",
				"/v1/openai/responses",
				"openai",
				"/responses",
				null,
				200,
				true,
				null,
				1,
				0,
				undefined,
				{ timestamp: Date.now() - ageMs, payload: { id } },
			);
		}

		function openDatabase(): DatabaseOperations {
			const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
			tempDirs.push(tempDir);
			return new DatabaseOperations(join(tempDir, "agent-smith.db"));
		}

		function databaseWithExpiredPayloads(count: number): DatabaseOperations {
			const dbOps = openDatabase();
			for (let index = 0; index < count; index++) {
				saveWithPayload(dbOps, `expired-${index}`, 8 * DAY);
			}
			return dbOps;
		}

		function payloadIds(dbOps: DatabaseOperations): string[] {
			return (
				dbOps
					.getDatabase()
					.query("SELECT id FROM request_payloads ORDER BY rowid")
					.all() as Array<{ id: string }>
			).map(({ id }) => id);
		}

		it("deletes expired payloads, orphans and request history, keeping the live rows", () => {
			const dbOps = openDatabase();
			try {
				const db = dbOps.getDatabase();
				db.run("PRAGMA foreign_keys = OFF");
				db.run(
					"INSERT INTO request_payloads (id, json) VALUES ('orphan', '{}')",
				);
				db.run("PRAGMA foreign_keys = ON");
				saveWithPayload(dbOps, "past-history", 40 * DAY);
				saveWithPayload(dbOps, "expired-payload", 8 * DAY);
				saveWithPayload(dbOps, "live", 1_000);

				dbOps.cleanupOldRequests(7 * DAY, 30 * DAY, 1);
				expect(payloadIds(dbOps)).toEqual(["live"]);
				expect(dbOps.getRecentRequests(10).map(({ id }) => id)).toEqual([
					"live",
					"expired-payload",
				]);
			} finally {
				dbOps.close();
			}
		});

		it("yields to the event loop between batches", async () => {
			const dbOps = databaseWithExpiredPayloads(25);
			try {
				let turns = 0;
				let running = true;
				const countTurn = () => {
					if (!running) return;
					turns++;
					setImmediate(countTurn);
				};
				setImmediate(countTurn);

				const removed = await dbOps.cleanupOldRequestsInBatches(
					7 * DAY,
					365 * DAY,
					{ batchRows: 10 },
				);
				running = false;

				expect(removed).toEqual({ removedRequests: 0, removedPayloads: 25 });
				expect(payloadIds(dbOps)).toEqual([]);
				expect(turns).toBeGreaterThanOrEqual(3);
			} finally {
				dbOps.close();
			}
		});

		it("stops between batches once aborted", async () => {
			const dbOps = databaseWithExpiredPayloads(25);
			try {
				const stop = new AbortController();
				const run = dbOps.cleanupOldRequestsInBatches(7 * DAY, 365 * DAY, {
					batchRows: 10,
					signal: stop.signal,
				});
				stop.abort();

				expect(await run).toEqual({ removedRequests: 0, removedPayloads: 10 });
				expect(payloadIds(dbOps)).toHaveLength(15);
			} finally {
				dbOps.close();
			}
		});
	});

	it("sums a seat's cost from an index alone, without reading request rows", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
		tempDirs.push(tempDir);
		const dbOps = new DatabaseOperations(join(tempDir, "agent-smith.db"));
		try {
			const plan = dbOps
				.getDatabase()
				.query(`EXPLAIN QUERY PLAN ${ACCOUNT_COST_SINCE_SQL}`)
				.all("seat", 0) as Array<{ detail: string }>;

			expect(plan.map(({ detail }) => detail)).toEqual([
				expect.stringContaining("USING COVERING INDEX"),
			]);
		} finally {
			dbOps.close();
		}
	});

	describe("compact", () => {
		function databaseWithFreedPages() {
			const tempDir = mkdtempSync(join(tmpdir(), "agent-smith-db-ops-"));
			tempDirs.push(tempDir);
			const path = join(tempDir, "agent-smith.db");
			const dbOps = new DatabaseOperations(path);
			for (let index = 0; index < 200; index++) {
				dbOps.saveRequest(
					`request-${index}`,
					"POST",
					"/v1/openai/responses",
					"openai",
					"/responses",
					null,
					200,
					true,
					null,
					1,
					0,
					undefined,
					{ payload: { id: `request-${index}`, padding: "x".repeat(4096) } },
				);
			}
			dbOps.clearRequestHistory();
			dbOps.cleanupOldRequests(0);
			dbOps.checkpointWal();
			return { dbOps, path };
		}

		it("vacuums when the disk has twice the live data free", () => {
			const { dbOps, path } = databaseWithFreedPages();
			try {
				const sizeBefore = statSync(path).size;
				const result = dbOps.compact();
				expect(result.vacuumed).toBe(true);
				expect(statSync(path).size).toBeLessThan(sizeBefore);
			} finally {
				dbOps.close();
			}
		});

		it("skips VACUUM and leaves the file when the disk is short", () => {
			const { dbOps, path } = databaseWithFreedPages();
			try {
				const sizeBefore = statSync(path).size;
				const result = dbOps.compact(0);
				expect(result).toMatchObject({ vacuumed: false, freeBytes: 0 });
				expect(result.requiredBytes).toBeGreaterThan(0);
				expect(statSync(path).size).toBe(sizeBefore);
			} finally {
				dbOps.close();
			}
		});
	});
});
