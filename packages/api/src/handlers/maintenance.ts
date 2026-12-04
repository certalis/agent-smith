import type { Config } from "@agent-smith/config";
import type { DatabaseOperations } from "@agent-smith/database";
import {
	errorResponse,
	jsonResponse,
	ServiceUnavailable,
} from "@agent-smith/http";
import { Logger } from "@agent-smith/logger";
import type { CleanupResponse, MutationResult } from "@agent-smith/types";

const log = new Logger("MaintenanceHandler");

export function createCleanupHandler(
	dbOps: DatabaseOperations,
	config: Config,
) {
	return async (): Promise<Response> => {
		try {
			const payloadDays = config.getDataRetentionDays();
			const requestDays = config.getRequestRetentionDays();
			const payloadMs = payloadDays * 24 * 60 * 60 * 1000;
			const requestMs = requestDays * 24 * 60 * 60 * 1000;
			const { removedRequests, removedPayloads } =
				await dbOps.cleanupOldRequestsInBatches(payloadMs, requestMs);
			const cutoffIso = new Date(
				Date.now() - Math.min(payloadMs, requestMs),
			).toISOString();
			const cleanupData: CleanupResponse = {
				removedRequests,
				removedPayloads,
				cutoffIso,
			};
			const result: MutationResult<CleanupResponse> = {
				success: true,
				message: `Cleaned up ${removedRequests} requests and ${removedPayloads} payloads`,
				data: cleanupData,
			};
			return jsonResponse(result);
		} catch (error) {
			log.error("Cleanup operation failed", error);
			return errorResponse(
				error instanceof Error ? error : new Error("Cleanup operation failed"),
			);
		}
	};
}

export function createCompactHandler(dbOps: DatabaseOperations) {
	return (): Response => {
		try {
			const { vacuumed, freeBytes, requiredBytes } = dbOps.compact();
			if (!vacuumed) {
				return errorResponse(
					ServiceUnavailable("Not enough free disk space to compact", {
						freeBytes,
						requiredBytes,
					}),
				);
			}
			const result: MutationResult = {
				success: true,
				message: "Database compacted successfully",
			};
			return jsonResponse(result);
		} catch (error) {
			log.error("Compaction operation failed", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Database compaction failed"),
			);
		}
	};
}
