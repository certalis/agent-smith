import {
	type ProviderPoolFileConfig,
	type ProviderPoolSettings,
	windowWarmupFileConfig,
} from "@agent-smith/config";
import type { Account, AccountQuotaState } from "@agent-smith/types";

export type LocalPoolState = "pooled" | "protected" | "unavailable";

export function isPoolEligible(account: Account): boolean {
	return (
		account.auth_method === "oauth" &&
		typeof account.account_uuid === "string" &&
		account.account_uuid.length > 0
	);
}

export function localPoolState(
	account: Account,
	routing: ProviderPoolSettings,
): LocalPoolState {
	if (!isPoolEligible(account)) return "unavailable";

	return routing.enabled &&
		routing.allowlistedAccountUuids.includes(account.account_uuid as string)
		? "pooled"
		: "protected";
}

export function nextProviderPoolSettings(
	routing: ProviderPoolSettings,
	account: Account,
	pooled: boolean,
): ProviderPoolSettings {
	if (!isPoolEligible(account)) {
		throw new Error(
			"Only an OAuth seat with a verified account identity can join the local pool.",
		);
	}

	const accountUuid = account.account_uuid as string;
	const existing = routing.allowlistedAccountUuids.filter(
		(uuid) => uuid !== accountUuid,
	);
	const allowlistedAccountUuids = pooled
		? [...existing, accountUuid]
		: existing;

	return {
		...routing,
		enabled: allowlistedAccountUuids.length > 0,
		allowlistedAccountUuids,
	};
}

export function providerPoolFileConfig(
	routing: ProviderPoolSettings,
): ProviderPoolFileConfig {
	return {
		enabled: routing.enabled,
		distribution_enabled: routing.distributionEnabled,
		prefer_expiring_quota: routing.preferExpiringQuota,
		members: routing.allowlistedAccountUuids,
		max_usage: routing.maxUsage,
		max_usage_by_email: routing.maxUsageByEmail,
		weekly_max_usage: routing.weeklyMaxUsage,
		weekly_max_usage_by_email: routing.weeklyMaxUsageByEmail,
		caller_weekly_max_usage: routing.callerWeeklyMaxUsage,
		owner_devices_by_email: routing.ownerDevicesByEmail,
		daily_paced_emails: routing.dailyPacedEmails,
		admission: {
			cap: routing.admissionCap,
			queue_limit: routing.admissionQueueLimit,
			wait_ms: routing.admissionWaitMs,
		},
		block_when_all_full: routing.blockWhenAllFull,
		quota_probe_seconds: routing.quotaProbeSeconds,
		window_warmup: windowWarmupFileConfig(routing.windowWarmup),
	};
}

function quotaWindowLabel(key: string): string {
	const standard = {
		unified5h: "5h",
		unified7d: "7d",
	} as const;
	if (key in standard) return standard[key as keyof typeof standard];

	return key.replace(/^unified/, "") || key;
}

export function formatPoolLimits(quotaState: AccountQuotaState | null): string {
	const windows = Object.entries(quotaState?.windows ?? {})
		.filter(([, window]) => typeof window.utilization === "number")
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, window]) => {
			const percent = Math.round((window.utilization as number) * 100);
			return `${quotaWindowLabel(name)} ${percent}%`;
		});

	return windows.length > 0 ? windows.join(" · ") : "limits not observed yet";
}
