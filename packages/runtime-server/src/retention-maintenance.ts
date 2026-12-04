import type { Config } from "@agent-smith/config";
import type { CleanupResult, DatabaseOperations } from "@agent-smith/database";
import { Logger } from "@agent-smith/logger";

const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

function retentionWindows(config: Config) {
	const payloadDays = config.getDataRetentionDays();
	const requestDays = config.getRequestRetentionDays();
	return {
		payloadMs: payloadDays * DAY_MS,
		requestMs: requestDays * DAY_MS,
		description: `payload=${payloadDays}d, requests=${requestDays}d`,
	};
}

function logRemoved(
	log: Logger,
	label: string,
	{ removedRequests, removedPayloads }: CleanupResult,
	description: string,
): void {
	log.info(
		`${label} cleanup removed ${removedRequests} requests and ${removedPayloads} payloads (${description})`,
	);
}

/**
 * Cleans up and compacts once at startup, before the server listens, then
 * deletes expired rows every interval in batches that yield to the event
 * loop, so the database stops growing between restarts without stalling
 * requests. Freed pages are reused without a VACUUM.
 */
export function startRetentionMaintenance(
	config: Config,
	dbOps: DatabaseOperations,
	intervalMs = RETENTION_CLEANUP_INTERVAL_MS,
): () => void {
	const log = new Logger("RetentionMaintenance");

	try {
		const { payloadMs, requestMs, description } = retentionWindows(config);
		logRemoved(
			log,
			"Startup",
			dbOps.cleanupOldRequests(payloadMs, requestMs),
			description,
		);
	} catch (err) {
		log.error(`Startup cleanup error: ${err}`);
	}
	try {
		const { vacuumed, freeBytes, requiredBytes } = dbOps.compact();
		log.info(
			vacuumed
				? "Database compacted at startup"
				: `Startup VACUUM skipped: ${freeBytes} bytes free, ${requiredBytes} needed`,
		);
	} catch (err) {
		log.error(`Database compaction error: ${err}`);
	}

	const stopped = new AbortController();
	let running: Promise<void> | undefined;
	const timer = setInterval(() => {
		if (running) return;
		const { payloadMs, requestMs, description } = retentionWindows(config);
		running = dbOps
			.cleanupOldRequestsInBatches(payloadMs, requestMs, {
				signal: stopped.signal,
			})
			.then(
				(removed) => logRemoved(log, "Periodic", removed, description),
				(err) => log.error(`Periodic cleanup error: ${err}`),
			)
			.finally(() => {
				running = undefined;
			});
	}, intervalMs);
	timer.unref?.();
	return () => {
		clearInterval(timer);
		stopped.abort();
	};
}
