import { Database } from "bun:sqlite";
import { mkdirSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Disposable } from "@agent-smith/core";
import type {
	Account,
	AccountProvider,
	AccountQuotaState,
	AnalyticsResponse,
	AuthMethod,
	HttpMethod,
	Request,
	RequestSummary,
	StrategyStore,
} from "@agent-smith/types";
import { ensureSchema, runMigrations } from "./migrations";
import type { RequestWithAccountName } from "./models/request-row";
import { resolveDbPath } from "./paths";
import {
	AccountRepository,
	type CreateAccountData,
	type UpdateAccountData,
} from "./repositories/account.repository";
import {
	type AnalyticsQueryOptions,
	AnalyticsRepository,
} from "./repositories/analytics.repository";
import { AuthSessionRepository } from "./repositories/auth-session.repository";
import { ConversationPinRepository } from "./repositories/conversation-pin.repository";
import { ConversationProviderBlockRepository } from "./repositories/conversation-provider-block.repository";
import { ConversationProviderPreferenceRepository } from "./repositories/conversation-provider-preference.repository";
import {
	type RequestData,
	RequestRepository,
} from "./repositories/request.repository";
import { StatsRepository } from "./repositories/stats.repository";
import { StrategyRepository } from "./repositories/strategy.repository";

export interface RuntimeConfig {
	sessionDurationMs?: number;
}

export type CompactResult = {
	vacuumed: boolean;
	freeBytes: number;
	requiredBytes: number;
};

export type CleanupResult = {
	removedRequests: number;
	removedPayloads: number;
};

export type DatabaseOpenOptions = {
	/**
	 * False for a second connection to a file another connection has already
	 * migrated: migrations scan the whole request history, which a usage
	 * worker cannot afford before its ready deadline.
	 */
	migrate?: boolean;
};

const CLEANUP_BATCH_ROWS = 50;
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

function freeDiskBytes(directory: string): number {
	const { bavail, bsize } = statfsSync(directory);
	return bavail * bsize;
}

/**
 * DatabaseOperations using Repository Pattern
 * Provides a clean, organized interface for database operations
 */
export class DatabaseOperations implements StrategyStore, Disposable {
	private db: Database;
	private dbPath: string;
	private runtime?: RuntimeConfig;
	private closed = false;

	// Repositories
	private accounts: AccountRepository;
	private analytics: AnalyticsRepository;
	private requests: RequestRepository;
	private authSessions: AuthSessionRepository;
	private conversationPins: ConversationPinRepository;
	private conversationProviderBlocks: ConversationProviderBlockRepository;
	private conversationProviderPreferences: ConversationProviderPreferenceRepository;
	private strategy: StrategyRepository;
	private stats: StatsRepository;

	constructor(dbPath?: string, { migrate = true }: DatabaseOpenOptions = {}) {
		const resolvedPath = dbPath ?? resolveDbPath();
		this.dbPath = resolvedPath;

		// Ensure the directory exists
		const dir = dirname(resolvedPath);
		mkdirSync(dir, { recursive: true });

		this.db = new Database(resolvedPath, { create: true });

		// Configure SQLite for better concurrency
		this.db.exec("PRAGMA foreign_keys = ON"); // Enforce declared foreign keys
		this.db.exec("PRAGMA journal_mode = WAL"); // Enable Write-Ahead Logging
		this.db.exec("PRAGMA busy_timeout = 5000"); // Wait up to 5 seconds before throwing "database is locked"
		this.db.exec("PRAGMA synchronous = NORMAL"); // Better performance while maintaining safety
		// Shrinks the WAL file after each reset, so no blocking TRUNCATE checkpoint is needed while serving.
		this.db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);

		if (migrate) {
			ensureSchema(this.db);
			runMigrations(this.db);
		}

		// Initialize repositories
		this.accounts = new AccountRepository(this.db);
		this.analytics = new AnalyticsRepository(this.db);
		this.requests = new RequestRepository(this.db);
		this.authSessions = new AuthSessionRepository(this.db);
		this.conversationPins = new ConversationPinRepository(this.db);
		this.conversationProviderBlocks = new ConversationProviderBlockRepository(
			this.db,
		);
		this.conversationProviderPreferences =
			new ConversationProviderPreferenceRepository(this.db);
		this.strategy = new StrategyRepository(this.db);
		this.stats = new StatsRepository(this.db);
	}

	setRuntimeConfig(runtime: RuntimeConfig): void {
		this.runtime = runtime;
	}

	getDatabase(): Database {
		return this.db;
	}

	// Account operations delegated to repository
	getAllAccounts(): Account[] {
		return this.accounts.findAll();
	}

	getAccount(accountId: string): Account | null {
		return this.accounts.findById(accountId);
	}

	getAccountByName(name: string): Account | null {
		return this.accounts.findByName(name);
	}

	setEnrollmentContact(
		accountId: string,
		contact: { email?: string; slackUserId?: string },
	): void {
		this.accounts.setEnrollmentContact(accountId, contact);
	}

	getEnrollmentContact(
		accountId: string,
	): { email: string | null; slackUserId: string | null } | null {
		return this.accounts.getEnrollmentContact(accountId);
	}

	getAccountsByProvider(provider: Account["provider"]): Account[] {
		return this.accounts.findByProvider(provider);
	}

	getAvailableAccountsByProvider(provider: Account["provider"]): Account[] {
		return this.accounts.findAvailableForProvider(provider);
	}

	createAccount(data: CreateAccountData): Account {
		return this.accounts.create(data);
	}

	/**
	 * Create an API-key account with duplicate-name check.
	 * Throws if the name is already taken.
	 */
	createApiKeyAccount(
		opts: Parameters<AccountRepository["createApiKeyAccount"]>[0],
	): Account {
		return this.accounts.createApiKeyAccount(opts);
	}

	/**
	 * Create an OAuth account with duplicate-name check.
	 * Throws if the name is already taken.
	 */
	createOAuthAccount(
		opts: Parameters<AccountRepository["createOAuthAccount"]>[0],
	): Account {
		return this.accounts.createOAuthAccount(opts);
	}

	updateAccount(accountId: string, data: UpdateAccountData): Account | null {
		return this.accounts.update(accountId, data);
	}

	deleteAccount(accountId: string): boolean {
		this.conversationProviderBlocks.deleteForAccount(accountId);
		this.conversationProviderPreferences.deleteForAccount(accountId);
		this.conversationPins.deleteForAccount(accountId);
		return this.accounts.delete(accountId);
	}

	getConversationPin(
		pinKey: string,
	): { accountId: string; lastSeenAt: number } | null {
		return this.conversationPins.find(pinKey);
	}

	upsertConversationPin(
		pinKey: string,
		accountId: string,
		lastSeenAt: number,
	): void {
		this.conversationPins.upsert(pinKey, accountId, lastSeenAt);
	}

	countConversationPinsByAccount(activeSince: number): Map<string, number> {
		return this.conversationPins.countByAccount(activeSince);
	}

	deleteExpiredConversationPins(before: number): void {
		this.conversationPins.deleteExpired(before);
		this.conversationProviderBlocks.deleteExpired(before);
		this.conversationProviderPreferences.deleteExpired(before);
	}

	getConversationProviderPreference(pinKey: string) {
		return this.conversationProviderPreferences.find(pinKey);
	}

	upsertConversationProviderPreference(
		pinKey: string,
		provider: string,
		promotionDeclined: boolean,
		lastSeenAt: number,
	): void {
		this.conversationProviderPreferences.upsert(
			pinKey,
			provider,
			promotionDeclined,
			lastSeenAt,
		);
	}

	getConversationProviderBlock(pinKey: string, provider: string) {
		return this.conversationProviderBlocks.find(pinKey, provider);
	}

	upsertConversationProviderBlock(
		pinKey: string,
		provider: string,
		category: string,
		retryAt: number | undefined,
		lastSeenAt: number,
	): void {
		this.conversationProviderBlocks.upsert(
			pinKey,
			provider,
			category,
			retryAt,
			lastSeenAt,
		);
	}

	deleteConversationProviderBlock(pinKey: string, provider: string): void {
		this.conversationProviderBlocks.delete(pinKey, provider);
	}

	countAccounts(): number {
		return this.accounts.count();
	}

	updateAccountTokens(
		accountId: string,
		accessToken: string,
		expiresAt: number | null,
		refreshToken?: string,
	): void {
		this.accounts.updateTokens(accountId, accessToken, expiresAt, refreshToken);
	}

	updateAccountUsage(accountId: string): void {
		const sessionDuration =
			this.runtime?.sessionDurationMs || 5 * 60 * 60 * 1000;
		this.accounts.incrementUsage(accountId, sessionDuration);
	}

	markAccountRateLimited(accountId: string, until: number): void {
		this.accounts.setRateLimited(accountId, until);
	}

	updateAccountRateLimitMeta(
		accountId: string,
		status: string,
		reset: number | null,
		remaining?: number | null,
	): void {
		this.accounts.updateRateLimitMeta(accountId, status, reset, remaining);
	}

	updateAccountQuotaState(
		accountId: string,
		quotaState: AccountQuotaState,
	): void {
		this.accounts.updateQuotaState(accountId, quotaState);
	}

	pauseAccount(accountId: string): void {
		this.accounts.pause(accountId);
	}

	markAccountError(accountId: string, reason: string): void {
		this.accounts.markError(accountId, reason);
	}

	resumeAccount(accountId: string): void {
		this.accounts.resume(accountId);
	}

	resetAccountSession(accountId: string, timestamp: number): void {
		this.accounts.resetSession(accountId, timestamp);
	}

	updateAccountRequestCount(accountId: string, count: number): void {
		this.accounts.updateRequestCount(accountId, count);
	}

	resetAccountStats(options?: { resetSessionStart?: boolean }): void {
		this.accounts.resetStatistics(options?.resetSessionStart === true);
	}

	resetStats(): void {
		this.clearRequestHistory();
		this.resetAccountStats({ resetSessionStart: true });
	}

	// Request operations delegated to repository
	saveRequestMeta(
		id: string,
		method: HttpMethod,
		path: string,
		provider: AccountProvider,
		upstreamPath: string,
		accountUsed: string | null,
		statusCode: number | null,
		timestamp?: number,
	): void {
		this.requests.saveMeta(
			id,
			method,
			path,
			provider,
			upstreamPath,
			accountUsed,
			statusCode,
			timestamp,
		);
	}

	saveRequest(
		id: string,
		method: HttpMethod,
		path: string,
		provider: AccountProvider,
		upstreamPath: string,
		accountUsed: string | null,
		statusCode: number | null,
		success: boolean,
		errorMessage: string | null,
		responseTime: number,
		failoverAttempts: number,
		usage?: RequestData["usage"],
		options?: {
			timestamp?: number;
			payload?: unknown;
			storePayload?: boolean;
			timings?: RequestData["timings"];
			callerId?: string;
		},
	): void {
		this.requests.save({
			id,
			method,
			path,
			provider,
			upstreamPath,
			accountUsed,
			statusCode,
			success,
			errorMessage,
			responseTime,
			failoverAttempts,
			usage,
			timestamp: options?.timestamp,
			payload: options?.payload,
			storePayload: options?.storePayload,
			timings: options?.timings,
			caller: options?.callerId ?? null,
		});
	}

	getAccountCostSince(accountId: string, since: number): number {
		return this.requests.sumAccountCostSince(accountId, since);
	}

	updateRequestUsage(requestId: string, usage: RequestData["usage"]): void {
		this.requests.updateUsage(requestId, usage);
	}

	saveRequestPayload(id: string, data: unknown): void {
		this.requests.savePayload(id, data);
	}

	getRequestPayload(id: string): unknown | null {
		return this.requests.getPayload(id);
	}

	listRequestSummaries(limit = 50): RequestSummary[] {
		return this.requests.listSummaries(limit);
	}

	listRequestsWithAccountNames(limit = 50): RequestWithAccountName[] {
		return this.requests.listWithAccountNames(limit);
	}

	listRequestPayloads(limit = 50): Array<{ id: string; json: string }> {
		return this.requests.listPayloads(limit);
	}

	listRequestPayloadsWithAccountNames(
		limit = 50,
	): Array<{ id: string; json: string; account_name: string | null }> {
		return this.requests.listPayloadsWithAccountNames(limit);
	}

	listResponseChainPayloadsWithAccountNames(
		requestId: string,
	): Array<{ id: string; json: string; account_name: string | null }> {
		return this.requests.listResponseChainPayloadsWithAccountNames(requestId);
	}

	// Auth session operations delegated to repository
	createAuthSession(
		provider: AccountProvider,
		authMethod: AuthMethod,
		accountName: string,
		stateJson: string,
		expiresAt: number,
	): string {
		return this.authSessions.createSession(
			provider,
			authMethod,
			accountName,
			stateJson,
			expiresAt,
		);
	}

	getAuthSession(sessionId: string): {
		id: string;
		provider: AccountProvider;
		authMethod: AuthMethod;
		accountName: string;
		stateJson: string;
		createdAt: string;
		expiresAt: string;
	} | null {
		return this.authSessions.getSession(sessionId);
	}

	getAuthSessionByState(state: string): {
		id: string;
		provider: AccountProvider;
		authMethod: AuthMethod;
		accountName: string;
		stateJson: string;
		createdAt: string;
		expiresAt: string;
	} | null {
		return this.authSessions.getSessionByState(state);
	}

	updateAuthSessionState(
		sessionId: string,
		stateJson: string,
		expiresAt?: number,
	): void {
		this.authSessions.updateSessionState(sessionId, stateJson, expiresAt);
	}

	deleteAuthSession(sessionId: string): void {
		this.authSessions.deleteSession(sessionId);
	}

	deleteExpiredAuthSessions(): number {
		return this.authSessions.deleteExpiredSessions();
	}

	// Strategy operations delegated to repository
	getStrategy(name: string): {
		name: string;
		config: Record<string, unknown>;
		updatedAt: number;
	} | null {
		return this.strategy.getStrategy(name);
	}

	setStrategy(name: string, config: Record<string, unknown>): void {
		this.strategy.set(name, config);
	}

	listStrategies(): Array<{
		name: string;
		config: Record<string, unknown>;
		updatedAt: number;
	}> {
		return this.strategy.list();
	}

	deleteStrategy(name: string): boolean {
		return this.strategy.delete(name);
	}

	// Analytics methods delegated to request repository
	getRecentRequests(limit = 100): Request[] {
		return this.requests.getRecentRequests(limit);
	}

	clearRequestHistory(): number {
		return this.requests.clear();
	}

	getAnalytics(options: AnalyticsQueryOptions): AnalyticsResponse {
		return this.analytics.getAnalytics(options);
	}

	/** Deletes every row past its retention without yielding: for startup, before the server listens. */
	cleanupOldRequests(
		payloadRetentionMs: number,
		requestRetentionMs?: number,
		batchRows = CLEANUP_BATCH_ROWS,
	): CleanupResult {
		const total: CleanupResult = { removedRequests: 0, removedPayloads: 0 };
		for (const batch of this.cleanupBatches(
			payloadRetentionMs,
			requestRetentionMs,
			batchRows,
		)) {
			total.removedRequests += batch.removedRequests;
			total.removedPayloads += batch.removedPayloads;
		}
		return total;
	}

	/**
	 * The same deletes with a turn of the event loop after each batch, so a
	 * purge never holds the thread that serves requests for more than one batch.
	 */
	async cleanupOldRequestsInBatches(
		payloadRetentionMs: number,
		requestRetentionMs: number,
		{
			batchRows = CLEANUP_BATCH_ROWS,
			signal,
		}: { batchRows?: number; signal?: AbortSignal } = {},
	): Promise<CleanupResult> {
		const total: CleanupResult = { removedRequests: 0, removedPayloads: 0 };
		for (const batch of this.cleanupBatches(
			payloadRetentionMs,
			requestRetentionMs,
			batchRows,
		)) {
			total.removedRequests += batch.removedRequests;
			total.removedPayloads += batch.removedPayloads;
			await yieldToEventLoop();
			if (signal?.aborted) break;
		}
		return total;
	}

	/** Each batch is at most `batchRows` requests and `batchRows` payloads, read through an index or from the front. */
	private *cleanupBatches(
		payloadRetentionMs: number,
		requestRetentionMs: number | undefined,
		batchRows: number,
	): Generator<CleanupResult> {
		for (;;) {
			const now = Date.now();
			let removedRequests = 0;
			if (
				typeof requestRetentionMs === "number" &&
				Number.isFinite(requestRetentionMs)
			) {
				removedRequests = this.requests.deleteOlderThan(
					now - requestRetentionMs,
					batchRows,
				);
			}
			const removedPayloads = this.requests.deleteOldestExpiredPayloads(
				now - payloadRetentionMs,
				batchRows,
			);
			yield { removedRequests, removedPayloads };
			if (removedRequests < batchRows && removedPayloads < batchRows) return;
		}
	}

	close(): void {
		if (this.closed) {
			return;
		}

		this.closed = true;
		// Ensure all write operations are flushed before closing
		this.checkpointWal();
		this.db.close();
	}

	dispose(): void {
		this.close();
	}

	// Optimize database periodically to maintain performance
	optimize(): void {
		this.db.exec("PRAGMA optimize");
		this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
	}

	/** Moves committed WAL pages into the database and truncates the WAL file. */
	checkpointWal(): void {
		this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	}

	/**
	 * Compact and reclaim disk space (blocks DB during operation). VACUUM writes
	 * a temporary copy and then the WAL, so it needs up to twice the live data
	 * free (https://www.sqlite.org/lang_vacuum.html); short of that it is skipped
	 * instead of filling the disk.
	 */
	compact(freeBytes = freeDiskBytes(dirname(this.dbPath))): CompactResult {
		this.checkpointWal();
		const requiredBytes = 2 * this.liveDataBytes();
		if (freeBytes < requiredBytes) {
			return { vacuumed: false, freeBytes, requiredBytes };
		}
		this.db.exec("VACUUM");
		// In WAL mode the rebuilt pages sit in the WAL until a checkpoint shrinks the file.
		this.checkpointWal();
		return { vacuumed: true, freeBytes, requiredBytes };
	}

	private liveDataBytes(): number {
		const row = this.db
			.query(
				`SELECT (page_count - freelist_count) * page_size AS bytes
				FROM pragma_page_count(), pragma_freelist_count(), pragma_page_size()`,
			)
			.get() as { bytes: number };
		return row.bytes;
	}

	/**
	 * Get the stats repository for consolidated stats access
	 */
	getStatsRepository(): StatsRepository {
		return this.stats;
	}
}
