import {
	type ApiCreditBalance,
	apiCreditBalance,
	apiCreditFor,
	type Config,
	nextWindowWarmupAt,
} from "@agent-smith/config";
import type { DatabaseOperations } from "@agent-smith/database";
import { jsonResponse } from "@agent-smith/http";
import type { ProviderRegistry } from "@agent-smith/providers";
import {
	type Account,
	isCurrentQuotaWindow,
	quotaThresholdFor,
} from "@agent-smith/types";
import { serializeAccount } from "../serializers/account";

function blockedReason(
	account: Account,
	threshold: number,
	now: number,
	apiCredit: ApiCreditBalance | null,
): string | null {
	if (account.error_reason) return account.error_reason;
	if (account.paused) return "disabled by operator";
	if (apiCredit?.spent) {
		return `API credit spent until ${new Date(apiCredit.resetAt).toISOString()}`;
	}
	if (account.rate_limited_until && account.rate_limited_until > now) {
		return `rate limited until ${new Date(account.rate_limited_until).toISOString()}`;
	}

	for (const [bucket, window] of Object.entries(
		account.quota_state?.windows ?? {},
	)) {
		if (!isCurrentQuotaWindow(window, now)) continue;
		if (window.status === "rejected") return `quota ${bucket} rejected`;
		const windowThreshold = quotaThresholdFor(account, bucket, threshold);
		if (window.utilization !== null && window.utilization >= windowThreshold) {
			return `quota ${bucket} reached the ${Math.round(windowThreshold * 100)}% threshold`;
		}
	}

	return null;
}

/** JSON control-plane summary for the pooled fleet, without credentials. */
export function createFleetStatusHandler(
	dbOps: DatabaseOperations,
	config: Config,
	providerRegistry: ProviderRegistry,
) {
	return (): Response => {
		const now = Date.now();
		const { quotaThreshold } = config.getRuntime();
		const warmupTimes = providerRegistry
			.listProviders()
			.map((provider) =>
				nextWindowWarmupAt(config.getTeamRouting(provider), now),
			)
			.filter((at): at is number => at !== null);
		const apiCredits = config.getApiCredits();
		const accounts = dbOps.getAllAccounts().map((account) => {
			const credit = apiCreditFor(apiCredits, account);
			const apiCredit = credit
				? apiCreditBalance(
						credit,
						account,
						(since) => dbOps.getAccountCostSince(account.id, since),
						now,
					)
				: null;
			return {
				...serializeAccount(account, providerRegistry, now),
				blockedReason: blockedReason(account, quotaThreshold, now, apiCredit),
				apiCredit,
				quotaWindows: account.quota_state?.windows ?? {},
				outsideSpend: account.quota_state?.outsideSpend ?? {},
			};
		});

		return jsonResponse({
			accounts,
			quotaThreshold,
			nextWindowWarmupAt: warmupTimes.length ? Math.min(...warmupTimes) : null,
		});
	};
}
