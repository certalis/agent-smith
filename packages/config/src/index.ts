import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	DEFAULT_STRATEGY,
	isValidStrategy,
	NETWORK,
	patterns,
	TIME_CONSTANTS,
	ValidationError,
} from "@agent-smith/core";
import { Logger } from "@agent-smith/logger";
import {
	isFiniteNumber,
	isLbStrategy,
	isProviderWire,
	isRecord,
	PROVIDER_WIRES,
	type ProviderWire,
	type StrategyName,
} from "@agent-smith/types";
import { BUILTIN_PROVIDER_CONFIGS } from "./builtin-providers";
import {
	type NightPacingFileConfig,
	type NightPacingSettings,
	nightPacingSettings,
	sanitizeNightPacing,
} from "./night-pacing";
import { resolveConfigPath } from "./paths";
import { hasLegacyConfig, rewriteConfigFile } from "./rewrite-file";
import {
	sanitizeWindowWarmup,
	WINDOW_WARMUP_DEFAULTS,
	type WindowWarmupConfig,
	type WindowWarmupFileConfig,
	windowWarmupConfig,
} from "./window-warmup";

const log = new Logger("Config");

export interface RuntimeConfig {
	clientId: string;
	maxBodyBytes: number;
	quotaThreshold: number;
	requestScopedRetryDelayMs: number;
	retry: { attempts: number; delayMs: number; backoff: number };
	sessionDurationMs: number;
	port: number;
	storeRequestPayloads: boolean;
	routing: RoutingConfig;
	providerPools: Record<string, ProviderPoolSettings>;
}

export interface ProviderPoolSettings {
	enabled: boolean;
	distributionEnabled: boolean;
	preferExpiringQuota: boolean;
	allowlistedAccountUuids: string[];
	maxUsage: number;
	maxUsageByEmail: Record<string, number>;
	weeklyMaxUsage: number;
	weeklyMaxUsageByEmail: Record<string, number>;
	callerWeeklyMaxUsage: CallerWeeklyCaps;
	callerNightPacing: Record<string, NightPacingSettings>;
	ownerDevicesByEmail: Record<string, string[]>;
	dailyPacedEmails: string[];
	admissionCap: number;
	admissionQueueLimit: number;
	admissionWaitMs: number;
	quotaProbeSeconds: number;
	windowWarmup: WindowWarmupConfig;
	blockWhenAllFull: boolean;
}

/** Device name → weekly ceiling, or the name of another device whose ceiling it shares. */
export type CallerWeeklyCaps = Record<string, number | string>;

export type TeamRoutingFileConfig = {
	enabled?: boolean;
	distribution_enabled?: boolean;
	prefer_expiring_quota?: boolean;
	allowlisted_account_uuids?: string[];
	max_usage?: number;
	max_usage_by_email?: Record<string, number>;
	weekly_max_usage?: number;
	weekly_max_usage_by_email?: Record<string, number>;
	caller_weekly_max_usage?: CallerWeeklyCaps;
	owner_devices_by_email?: Record<string, string[]>;
	daily_paced_emails?: string[];
	caller_provider_fallback?: Record<string, "ordered">;
	admission_cap?: number;
	admission_queue_limit?: number;
	admission_wait_ms?: number;
	hold_seconds?: number;
	quota_probe_seconds?: number;
	window_warmup?: WindowWarmupFileConfig;
};

/** Where seat alerts go; a channel with an empty value stays off. */
export interface AlertsConfig {
	slackWebhookUrl: string | null;
	slackBotToken: string | null;
	slackChannel: string | null;
	email: string | null;
	emailFrom: string | null;
	resendApiKey: string | null;
}

export type AlertsFileConfig = {
	slack_webhook_url?: string;
	slack_bot_token?: string;
	slack_channel?: string;
	email?: string;
	email_from?: string;
	resend_api_key?: string;
};

export const PROVIDER_STRATEGIES = [
	"anthropic-api",
	"model-studio-anthropic-api",
	"kimi-code-anthropic-api",
	"google-gemini-api",
	"openai-api",
	"claude-code",
	"codex",
] as const;

export type ProviderStrategy = (typeof PROVIDER_STRATEGIES)[number];

export type ProviderFileConfig = {
	enabled?: boolean;
	strategy?: ProviderStrategy;
	base_url?: string;
	models?: Record<string, string>;
	pool?: ProviderPoolFileConfig;
};

export type ProviderPoolFileConfig = {
	enabled?: boolean;
	members?: string[];
	distribution_enabled?: boolean;
	prefer_expiring_quota?: boolean;
	max_usage?: number;
	max_usage_by_email?: Record<string, number>;
	weekly_max_usage?: number;
	weekly_max_usage_by_email?: Record<string, number>;
	caller_weekly_max_usage?: CallerWeeklyCaps;
	caller_night_pacing?: Record<string, NightPacingFileConfig>;
	owner_devices_by_email?: Record<string, string[]>;
	daily_paced_emails?: string[];
	admission?: { cap?: number; queue_limit?: number; wait_ms?: number };
	quota_probe_seconds?: number;
	window_warmup?: WindowWarmupFileConfig;
	block_when_all_full?: boolean;
};

export type RoutingFileConfig = {
	routes?: ProviderPoolsFileConfig;
	api_key_accounts?: "everyone" | "chooser_or_fallback";
	callers?: Record<string, { allow_fallbacks: boolean }>;
	hold_seconds?: number;
};

export type RoutingConfig = {
	routes: ProviderPoolsFileConfig;
	apiKeyAccounts: "everyone" | "chooser_or_fallback";
	callers: Record<string, { allowFallbacks: boolean }>;
	holdSeconds: number;
};

export type ProviderConfig = {
	name: string;
	enabled: boolean;
	strategy: ProviderStrategy;
	baseUrl?: string;
	models?: Record<string, string>;
	pool?: ProviderPoolFileConfig;
};

export type ProviderPoolsFileConfig = Partial<Record<ProviderWire, string[]>>;

/** How locally installed Claude Code and Codex reach this Agent Smith server. */
export type ClientRoutingFileConfig = {
	enabled?: boolean;
	base_url?: string;
	proxy_key_file?: string;
	keep_claude_login?: boolean;
	remote_control?: boolean;
	pool_ssh_host?: string;
	menubar_reset_countdown?: boolean;
};

export type ClientRoutingConfig = {
	enabled: boolean;
	baseUrl?: string;
	proxyKeyFile?: string;
	keepClaudeLogin?: boolean;
	remoteControl?: boolean;
	poolSshHost?: string;
	menubarResetCountdown?: boolean;
};

const BUILTIN_PROVIDER_CONFIG_BY_NAME = new Map<string, ProviderConfig>(
	BUILTIN_PROVIDER_CONFIGS.map((provider) => [provider.name, provider]),
);
const PROVIDER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const POOL_SSH_HOST_PATTERN = /^\w[\w.-]{0,127}(@\w[\w.-]{0,127})?$/;
const CALLER_ID_PATTERN = /^[-a-zA-Z0-9_]{1,64}$/;
const MAX_CALLERS = 128;

const isUsageCap = (cap: unknown): cap is number =>
	isFiniteNumber(cap) && cap > 0 && cap <= 1;

const isCallerWeeklyCap = (cap: unknown): cap is number =>
	isFiniteNumber(cap) && cap > 0 && cap <= 0.95;

// The named device must hold a number itself: one hop, so no chain or cycle.
const sharesACallerCap = (caps: Record<string, unknown>, cap: unknown) =>
	typeof cap === "string" &&
	Object.hasOwn(caps, cap) &&
	isCallerWeeklyCap(caps[cap]);

/** A device sharing another's ceiling takes its number, not its night pacing. */
export function callerWeeklyCap(
	caps: CallerWeeklyCaps,
	callerId: string,
): number | undefined {
	if (!Object.hasOwn(caps, callerId)) return undefined;
	const cap = caps[callerId];
	const shared =
		typeof cap === "string" && Object.hasOwn(caps, cap) ? caps[cap] : cap;
	return typeof shared === "number" ? shared : undefined;
}

export const POOL_DEFAULTS: ProviderPoolSettings = {
	enabled: false,
	distributionEnabled: true,
	preferExpiringQuota: false,
	allowlistedAccountUuids: [],
	maxUsage: 0.9,
	maxUsageByEmail: {},
	weeklyMaxUsage: 0.95,
	weeklyMaxUsageByEmail: {},
	callerWeeklyMaxUsage: {},
	callerNightPacing: {},
	ownerDevicesByEmail: {},
	dailyPacedEmails: [],
	admissionCap: 5,
	admissionQueueLimit: 25,
	admissionWaitMs: 30_000,
	quotaProbeSeconds: 0,
	windowWarmup: WINDOW_WARMUP_DEFAULTS,
	blockWhenAllFull: true,
};

/** Provider-specific view for Pool execution; routing policy stays global. */
export type ResolvedRuntimeConfig = RuntimeConfig & {
	pool: ProviderPoolSettings;
};

export function runtimeForProvider(
	runtime: RuntimeConfig,
	provider: string,
): ResolvedRuntimeConfig {
	return {
		...runtime,
		pool: runtime.providerPools[provider] ?? { ...POOL_DEFAULTS },
	};
}

export interface ConfigData {
	lb_strategy?: StrategyName;
	client_id?: string;
	max_body_bytes?: number;
	quota_threshold?: number;
	retry_attempts?: number;
	retry_delay_ms?: number;
	retry_backoff?: number;
	request_scoped_429_retry_delay_ms?: number;
	session_duration_ms?: number;
	port?: number;
	data_retention_days?: number;
	request_retention_days?: number;
	team_routing?: TeamRoutingFileConfig;
	providers?: Record<string, ProviderFileConfig>;
	provider_pools?: ProviderPoolsFileConfig;
	routing?: RoutingFileConfig;
	client?: ClientRoutingFileConfig;
	enrollment_emails?: string[];
	alerts?: AlertsFileConfig;
	block_when_all_full?: boolean;
	[key: string]:
		| string
		| number
		| boolean
		| string[]
		| TeamRoutingFileConfig
		| Record<string, ProviderFileConfig>
		| ProviderPoolsFileConfig
		| RoutingFileConfig
		| ClientRoutingFileConfig
		| AlertsFileConfig
		| undefined;
}

function parseNumber(value: string | undefined): number | undefined {
	if (value === undefined) {
		return undefined;
	}

	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

const MAX_ENROLLMENT_EMAILS = 200;

function normalizeEnrollmentEmail(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const email = value.trim().toLowerCase();
	return email.length <= 254 && patterns.email.test(email) ? email : undefined;
}

/** A domain rule replaces the whole local part, never a domain label or suffix. */
function normalizeEnrollmentRule(value: unknown): string | undefined {
	const rule = normalizeEnrollmentEmail(value);
	if (!rule?.includes("*")) return rule;
	if (!rule.startsWith("*@")) return undefined;
	const labels = rule.slice(2).split(".");
	const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
	return labels.length >= 2 && labels.every((part) => label.test(part))
		? rule
		: undefined;
}

function sanitizeEnrollmentEmails(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const emails = value
		.map(normalizeEnrollmentRule)
		.filter((email): email is string => email !== undefined);
	return [...new Set(emails)].slice(0, MAX_ENROLLMENT_EMAILS);
}

function sanitizeConfigData(value: unknown): ConfigData {
	if (!isRecord(value)) {
		return {};
	}

	const sanitized: ConfigData = {};

	for (const [key, entry] of Object.entries(value)) {
		if (key === "enrollment_emails") {
			const emails = sanitizeEnrollmentEmails(entry);
			if (emails) sanitized.enrollment_emails = emails;
			continue;
		}
		if (key === "team_routing") {
			const teamRouting = sanitizeTeamRouting(entry);
			if (teamRouting) sanitized.team_routing = teamRouting;
			continue;
		}
		if (key === "providers") {
			const providers = sanitizeProviderConfigs(entry);
			if (providers) sanitized.providers = providers;
			continue;
		}
		if (key === "provider_pools") {
			const providerPools = sanitizeProviderPools(entry);
			if (providerPools) sanitized.provider_pools = providerPools;
			continue;
		}
		if (key === "routing") {
			const routing = sanitizeRouting(entry);
			if (routing) sanitized.routing = routing;
			continue;
		}
		if (key === "client") {
			const client = sanitizeClientRouting(entry);
			if (client) sanitized.client = client;
			continue;
		}
		if (key === "alerts") {
			const alerts = sanitizeAlerts(entry);
			if (alerts) sanitized.alerts = alerts;
			continue;
		}
		if (
			typeof entry === "string" ||
			typeof entry === "boolean" ||
			isFiniteNumber(entry)
		) {
			sanitized[key] = entry;
		}
	}

	if (!isLbStrategy(String(sanitized.lb_strategy ?? ""))) {
		delete sanitized.lb_strategy;
	}

	const numericKeys = [
		"retry_attempts",
		"max_body_bytes",
		"quota_threshold",
		"retry_delay_ms",
		"retry_backoff",
		"request_scoped_429_retry_delay_ms",
		"session_duration_ms",
		"port",
		"data_retention_days",
		"request_retention_days",
	] as const;

	for (const key of numericKeys) {
		const entry = sanitized[key];
		if (entry !== undefined && !isFiniteNumber(entry)) {
			delete sanitized[key];
		}
	}

	if (
		sanitized.client_id !== undefined &&
		typeof sanitized.client_id !== "string"
	) {
		delete sanitized.client_id;
	}

	return sanitized;
}

const MAX_ALERT_VALUE_LENGTH = 512;

function filledText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	return text.length > 0 && text.length <= MAX_ALERT_VALUE_LENGTH
		? text
		: undefined;
}

function sanitizeHttpsUrl(value: unknown): string | undefined {
	const text = filledText(value);
	if (!text) return undefined;
	try {
		return new URL(text).protocol === "https:" ? text : undefined;
	} catch {
		return undefined;
	}
}

function sanitizeAlerts(value: unknown): AlertsFileConfig | undefined {
	if (!isRecord(value)) return undefined;
	const alerts: AlertsFileConfig = {};
	const slackWebhookUrl = sanitizeHttpsUrl(value.slack_webhook_url);
	if (slackWebhookUrl) alerts.slack_webhook_url = slackWebhookUrl;
	const slackBotToken = filledText(value.slack_bot_token);
	if (slackBotToken) alerts.slack_bot_token = slackBotToken;
	const slackChannel = filledText(value.slack_channel);
	if (slackChannel) alerts.slack_channel = slackChannel;
	const email = normalizeEnrollmentEmail(value.email);
	if (email) alerts.email = email;
	const emailFrom = filledText(value.email_from);
	if (emailFrom) alerts.email_from = emailFrom;
	const resendApiKey = filledText(value.resend_api_key);
	if (resendApiKey) alerts.resend_api_key = resendApiKey;
	return alerts;
}

function isProviderStrategy(value: unknown): value is ProviderStrategy {
	return (
		typeof value === "string" &&
		(PROVIDER_STRATEGIES as readonly string[]).includes(value)
	);
}

function sanitizeProviderBaseUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.toString().replace(/\/$/, "")
			: undefined;
	} catch {
		return undefined;
	}
}

function sanitizeClientRouting(
	value: unknown,
): ClientRoutingFileConfig | undefined {
	if (!isRecord(value)) return undefined;
	const client: ClientRoutingFileConfig = {};
	if (typeof value.enabled === "boolean") client.enabled = value.enabled;
	if (typeof value.base_url === "string") {
		try {
			const url = new URL(value.base_url);
			if (
				(url.protocol === "http:" || url.protocol === "https:") &&
				url.pathname === "/" &&
				url.search === "" &&
				url.hash === "" &&
				url.username === "" &&
				url.password === ""
			) {
				client.base_url = url.origin;
			}
		} catch {
			// Ignore an invalid caller target rather than generating a broken wrapper.
		}
	}
	if (
		typeof value.proxy_key_file === "string" &&
		(value.proxy_key_file.startsWith("/") ||
			value.proxy_key_file.startsWith("~/")) &&
		value.proxy_key_file.length <= 1024
	) {
		client.proxy_key_file = value.proxy_key_file;
	}
	if (typeof value.keep_claude_login === "boolean") {
		client.keep_claude_login = value.keep_claude_login;
	}
	if (typeof value.remote_control === "boolean") {
		client.remote_control = value.remote_control;
	}
	if (
		typeof value.pool_ssh_host === "string" &&
		POOL_SSH_HOST_PATTERN.test(value.pool_ssh_host)
	) {
		client.pool_ssh_host = value.pool_ssh_host;
	}
	if (typeof value.menubar_reset_countdown === "boolean") {
		client.menubar_reset_countdown = value.menubar_reset_countdown;
	}
	return Object.keys(client).length > 0 ? client : undefined;
}

function sanitizeProviderModels(
	value: unknown,
): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined;
	const models: Record<string, string> = {};
	for (const [pattern, target] of Object.entries(value)) {
		const wildcardIndex = pattern.indexOf("*");
		if (
			pattern.length === 0 ||
			pattern.length > 200 ||
			(wildcardIndex !== -1 && wildcardIndex !== pattern.length - 1) ||
			typeof target !== "string" ||
			target.length === 0 ||
			target.length > 200
		) {
			continue;
		}
		models[pattern] = target;
	}
	return Object.keys(models).length > 0 ? models : undefined;
}

function sanitizeProviderConfigs(
	value: unknown,
): Record<string, ProviderFileConfig> | undefined {
	if (!isRecord(value)) return undefined;

	const providers: Record<string, ProviderFileConfig> = {};
	for (const [name, entry] of Object.entries(value)) {
		if (
			name === "pool" ||
			!PROVIDER_NAME_PATTERN.test(name) ||
			!isRecord(entry)
		)
			continue;

		const builtin = BUILTIN_PROVIDER_CONFIG_BY_NAME.get(name);
		const strategy = isProviderStrategy(entry.strategy)
			? entry.strategy
			: builtin?.strategy;
		if (!strategy) continue;

		const provider: ProviderFileConfig = { strategy };
		if (typeof entry.enabled === "boolean") provider.enabled = entry.enabled;
		const baseUrl = sanitizeProviderBaseUrl(entry.base_url);
		if (baseUrl) provider.base_url = baseUrl;
		const models = sanitizeProviderModels(entry.models);
		if (models) provider.models = models;
		const pool = sanitizeProviderPool(entry.pool);
		if (pool) provider.pool = pool;
		providers[name] = provider;
	}

	return providers;
}

function sanitizeProviderPools(
	value: unknown,
): ProviderPoolsFileConfig | undefined {
	if (!isRecord(value)) return undefined;
	const pools: ProviderPoolsFileConfig = {};
	for (const [wire, entries] of Object.entries(value)) {
		if (!isProviderWire(wire) || !Array.isArray(entries)) continue;
		const providers = [...new Set(entries)].filter(
			(provider): provider is string =>
				typeof provider === "string" && PROVIDER_NAME_PATTERN.test(provider),
		);
		if (providers.length > 0) pools[wire] = providers;
	}
	return pools;
}

function wireForStrategy(strategy: ProviderStrategy): ProviderWire {
	return strategy === "anthropic-api" ||
		strategy === "model-studio-anthropic-api" ||
		strategy === "kimi-code-anthropic-api" ||
		strategy === "google-gemini-api" ||
		strategy === "claude-code"
		? "anthropic-messages"
		: "openai-responses";
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
	return isFiniteNumber(value) && value >= 0;
}

/** One invalid or duplicate email drops the whole map, never just that entry. */
function sanitizeCapsByEmail(
	value: unknown,
): Record<string, number> | undefined {
	if (!isRecord(value)) return undefined;
	const entries = Object.entries(value);
	const normalized = entries.map(
		([email, cap]) => [normalizeEnrollmentEmail(email), cap] as const,
	);
	const isValid =
		normalized.every(
			([email, cap]) => email !== undefined && isUsageCap(cap),
		) && new Set(normalized.map(([email]) => email)).size === entries.length;
	if (!isValid) return undefined;
	return Object.fromEntries(normalized) as Record<string, number>;
}

function isDeviceList(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.length <= MAX_CALLERS &&
		value.every(
			(device) => typeof device === "string" && CALLER_ID_PATTERN.test(device),
		) &&
		new Set(value).size === value.length
	);
}

/** One invalid or duplicate entry drops the whole map, never just that entry. */
function sanitizeOwnerDevicesByEmail(
	value: unknown,
): Record<string, string[]> | undefined {
	if (!isRecord(value)) return undefined;
	const entries = Object.entries(value);
	const normalized = entries.map(
		([email, devices]) => [normalizeEnrollmentEmail(email), devices] as const,
	);
	const isValid =
		normalized.every(
			([email, devices]) => email !== undefined && isDeviceList(devices),
		) && new Set(normalized.map(([email]) => email)).size === entries.length;
	if (!isValid) return undefined;
	return Object.fromEntries(
		normalized.map(([email, devices]) => [email, [...(devices as string[])]]),
	);
}

/** One invalid or duplicate email drops the whole list, never just that entry. */
function sanitizeDailyPacedEmails(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const emails = value.map(normalizeEnrollmentEmail);
	const isValid =
		emails.every((email) => email !== undefined) &&
		new Set(emails).size === value.length;
	return isValid ? (emails as string[]) : undefined;
}

function sanitizeTeamRouting(
	value: unknown,
): TeamRoutingFileConfig | undefined {
	if (!isRecord(value)) return undefined;
	const result: TeamRoutingFileConfig = {};
	if (typeof value.enabled === "boolean") result.enabled = value.enabled;
	if (typeof value.distribution_enabled === "boolean") {
		result.distribution_enabled = value.distribution_enabled;
	}
	if (typeof value.prefer_expiring_quota === "boolean") {
		result.prefer_expiring_quota = value.prefer_expiring_quota;
	}
	if (
		Array.isArray(value.allowlisted_account_uuids) &&
		value.allowlisted_account_uuids.every(
			(entry) =>
				typeof entry === "string" && entry.length > 0 && entry.length <= 200,
		)
	) {
		result.allowlisted_account_uuids = [...value.allowlisted_account_uuids];
	}
	if (isUsageCap(value.max_usage)) result.max_usage = value.max_usage;
	if (isUsageCap(value.weekly_max_usage)) {
		result.weekly_max_usage = value.weekly_max_usage;
	}
	const maxUsageByEmail = sanitizeCapsByEmail(value.max_usage_by_email);
	if (maxUsageByEmail) result.max_usage_by_email = maxUsageByEmail;
	const weeklyMaxUsageByEmail = sanitizeCapsByEmail(
		value.weekly_max_usage_by_email,
	);
	if (weeklyMaxUsageByEmail)
		result.weekly_max_usage_by_email = weeklyMaxUsageByEmail;
	if (isRecord(value.caller_weekly_max_usage)) {
		const caps = value.caller_weekly_max_usage;
		const entries = Object.entries(caps);
		if (
			entries.length <= MAX_CALLERS &&
			entries.every(
				([caller, cap]) =>
					CALLER_ID_PATTERN.test(caller) &&
					(isCallerWeeklyCap(cap) || sharesACallerCap(caps, cap)),
			)
		) {
			result.caller_weekly_max_usage = Object.fromEntries(
				entries,
			) as CallerWeeklyCaps;
		}
	}
	const ownerDevicesByEmail = sanitizeOwnerDevicesByEmail(
		value.owner_devices_by_email,
	);
	if (ownerDevicesByEmail) result.owner_devices_by_email = ownerDevicesByEmail;
	const dailyPacedEmails = sanitizeDailyPacedEmails(value.daily_paced_emails);
	if (dailyPacedEmails) result.daily_paced_emails = dailyPacedEmails;
	if (isRecord(value.caller_provider_fallback)) {
		const entries = Object.entries(value.caller_provider_fallback);
		if (
			entries.length <= MAX_CALLERS &&
			entries.every(
				([caller, fallback]) =>
					CALLER_ID_PATTERN.test(caller) && fallback === "ordered",
			)
		) {
			result.caller_provider_fallback = Object.fromEntries(entries) as Record<
				string,
				"ordered"
			>;
		}
	}
	if (isNonNegativeFiniteNumber(value.admission_cap)) {
		result.admission_cap = Math.floor(value.admission_cap);
	}
	if (isNonNegativeFiniteNumber(value.admission_queue_limit)) {
		result.admission_queue_limit = Math.floor(value.admission_queue_limit);
	}
	if (isNonNegativeFiniteNumber(value.admission_wait_ms)) {
		result.admission_wait_ms = Math.floor(value.admission_wait_ms);
	}
	if (isNonNegativeFiniteNumber(value.hold_seconds)) {
		result.hold_seconds = Math.floor(value.hold_seconds);
	}
	if (isNonNegativeFiniteNumber(value.quota_probe_seconds)) {
		result.quota_probe_seconds = Math.min(
			Math.floor(value.quota_probe_seconds),
			7 * 24 * 60 * 60,
		);
	}
	const windowWarmup = sanitizeWindowWarmup(value.window_warmup);
	if (windowWarmup) result.window_warmup = windowWarmup;
	return result;
}

function sanitizeProviderPool(
	value: unknown,
): ProviderPoolFileConfig | undefined {
	if (!isRecord(value)) return undefined;
	const legacy: Record<string, unknown> = {
		...value,
		allowlisted_account_uuids: value.members,
	};
	if (isRecord(value.admission)) {
		legacy.admission_cap = value.admission.cap;
		legacy.admission_queue_limit = value.admission.queue_limit;
		legacy.admission_wait_ms = value.admission.wait_ms;
	}
	const sanitized = sanitizeTeamRouting(legacy);
	if (!sanitized) return undefined;
	const pool: ProviderPoolFileConfig = {};
	if (typeof value.enabled === "boolean") pool.enabled = value.enabled;
	if (sanitized.allowlisted_account_uuids)
		pool.members = sanitized.allowlisted_account_uuids;
	for (const field of [
		"distribution_enabled",
		"prefer_expiring_quota",
		"max_usage",
		"max_usage_by_email",
		"weekly_max_usage",
		"weekly_max_usage_by_email",
		"caller_weekly_max_usage",
		"owner_devices_by_email",
		"daily_paced_emails",
		"quota_probe_seconds",
		"window_warmup",
	] as const) {
		if (sanitized[field] !== undefined)
			Object.assign(pool, { [field]: sanitized[field] });
	}
	if (isRecord(value.admission)) {
		pool.admission = {
			...(sanitized.admission_cap !== undefined && {
				cap: sanitized.admission_cap,
			}),
			...(sanitized.admission_queue_limit !== undefined && {
				queue_limit: sanitized.admission_queue_limit,
			}),
			...(sanitized.admission_wait_ms !== undefined && {
				wait_ms: sanitized.admission_wait_ms,
			}),
		};
	}
	if (typeof value.block_when_all_full === "boolean")
		pool.block_when_all_full = value.block_when_all_full;
	const nightPacing = sanitizeCallerNightPacing(value.caller_night_pacing);
	if (nightPacing) pool.caller_night_pacing = nightPacing;
	return pool;
}

function sanitizeCallerNightPacing(
	value: unknown,
): Record<string, NightPacingFileConfig> | undefined {
	if (!isRecord(value)) return undefined;
	const entries = Object.entries(value).map(
		([caller, pacing]) => [caller, sanitizeNightPacing(pacing)] as const,
	);
	return entries.length <= MAX_CALLERS &&
		entries.every(
			([caller, pacing]) => CALLER_ID_PATTERN.test(caller) && pacing,
		)
		? (Object.fromEntries(entries) as Record<string, NightPacingFileConfig>)
		: undefined;
}

function sanitizeRouting(value: unknown): RoutingFileConfig | undefined {
	if (!isRecord(value)) return undefined;
	const routing: RoutingFileConfig = {};
	const routes = sanitizeProviderPools(value.routes);
	if (routes) routing.routes = routes;
	if (
		value.api_key_accounts === "everyone" ||
		value.api_key_accounts === "chooser_or_fallback"
	)
		routing.api_key_accounts = value.api_key_accounts;
	if (isNonNegativeFiniteNumber(value.hold_seconds))
		routing.hold_seconds = Math.floor(value.hold_seconds);
	if (isRecord(value.callers)) {
		const entries = Object.entries(value.callers);
		if (
			entries.length <= MAX_CALLERS &&
			entries.every(
				([caller, policy]) =>
					CALLER_ID_PATTERN.test(caller) &&
					isRecord(policy) &&
					typeof policy.allow_fallbacks === "boolean",
			)
		) {
			routing.callers = Object.fromEntries(
				entries.map(([caller, policy]) => [
					caller,
					{
						allow_fallbacks: (policy as { allow_fallbacks: boolean })
							.allow_fallbacks,
					},
				]),
			);
		}
	}
	return routing;
}

function migrateLegacyConfig(path: string, parsed: unknown): unknown {
	let current = parsed;
	for (let attempt = 0; attempt < 3 && hasLegacyConfig(current); attempt++) {
		try {
			const result = rewriteConfigFile(path);
			if (result.changed)
				log.info(`Rewrote config ${path}; backup: ${result.backup}`);
			current = JSON.parse(readFileSync(path, "utf8")) as unknown;
		} catch (error) {
			const reason =
				error instanceof SyntaxError
					? "invalid JSON"
					: error instanceof Error
						? error.message
						: String(error);
			throw new Error(
				`Could not rewrite legacy config ${path}: ${reason}. Run: agent-smith config rewrite`,
			);
		}
	}
	if (hasLegacyConfig(current))
		throw new Error(
			`Config ${path} kept changing while rewriting. Run: agent-smith config rewrite`,
		);
	return current;
}

export function readClientRouting(
	configPath = resolveConfigPath(),
): ClientRoutingConfig {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(configPath, "utf8"));
	} catch {
		throw new Error("Agent Smith client config could not be read");
	}
	data = migrateLegacyConfig(configPath, data);
	if (
		!isRecord(data) ||
		(data.client !== undefined && !isRecord(data.client)) ||
		(isRecord(data.client) &&
			data.client.enabled !== undefined &&
			typeof data.client.enabled !== "boolean")
	) {
		throw new Error("Agent Smith client config is invalid");
	}
	return clientRouting(sanitizeClientRouting(data.client));
}

function clientRouting(
	client: ClientRoutingFileConfig | undefined,
): ClientRoutingConfig {
	return {
		enabled: client?.enabled === true,
		...(client?.base_url && { baseUrl: client.base_url }),
		...(client?.proxy_key_file && { proxyKeyFile: client.proxy_key_file }),
		...(client?.keep_claude_login === true && { keepClaudeLogin: true }),
		...(client?.remote_control === false && { remoteControl: false }),
		...(client?.pool_ssh_host && { poolSshHost: client.pool_ssh_host }),
		...(client?.menubar_reset_countdown === true && {
			menubarResetCountdown: true,
		}),
	};
}

export class Config extends EventEmitter {
	private configPath: string;
	private data: ConfigData = {};

	constructor(configPath?: string) {
		super();
		this.configPath = configPath ?? resolveConfigPath();
		this.loadConfig();
	}

	private loadConfig(): void {
		if (existsSync(this.configPath)) {
			let parsed: unknown;
			try {
				const content = readFileSync(this.configPath, "utf8");
				parsed = JSON.parse(content);
			} catch (error) {
				log.error(`Failed to parse config file: ${error}`);
				this.data = {};
				return;
			}
			parsed = migrateLegacyConfig(this.configPath, parsed);
			this.data = sanitizeConfigData(parsed);

			try {
				chmodSync(this.configPath, 0o600);
			} catch {
				// Do not accept group/world-readable config merely because it parsed:
				// it can contain alert credentials. A protected read-only file is safe.
				let ownerOnly = false;
				try {
					ownerOnly = (statSync(this.configPath).mode & 0o077) === 0;
				} catch {
					// The clear failure below is safer than falling back to an empty config.
				}
				if (!ownerOnly) {
					throw new Error("Config file must be owner-only");
				}
			}
			if ("default_agent_model" in this.data) {
				delete this.data.default_agent_model;
				this.saveConfig();
			}
		} else {
			// Create config directory if it doesn't exist
			const dir = dirname(this.configPath);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			chmodSync(dir, 0o700);

			// Initialize with default config
			this.data = {
				lb_strategy: DEFAULT_STRATEGY,
			};
			this.saveConfig();
		}
	}

	private saveConfig(): void {
		try {
			this.writePrivately(this.data);
		} catch (error) {
			log.error(`Failed to save config file: ${error}`);
		}
	}

	/** The file holds alert credentials, so every write lands it `0600`, replacing a looser file. */
	private writePrivately(data: ConfigData): void {
		const temporary = `${this.configPath}.${crypto.randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, JSON.stringify(data, null, 2), {
				mode: 0o600,
				flag: "wx",
			});
			renameSync(temporary, this.configPath);
		} finally {
			rmSync(temporary, { force: true });
		}
	}

	get(
		key: string,
		defaultValue?: string | number | boolean,
	): string | number | boolean | undefined {
		const value = this.data[key];
		if (
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
		) {
			return value;
		}

		if (defaultValue !== undefined) {
			this.set(key, defaultValue);
			return defaultValue;
		}

		return undefined;
	}

	set(key: string, value: string | number | boolean): void {
		const oldValue = this.data[key];
		this.data[key] = value;
		this.saveConfig();

		// Emit change event
		this.emit("change", { key, oldValue, newValue: value });
	}

	getStrategy(): StrategyName {
		// First check environment variable
		const envStrategy = process.env.AGENT_SMITH_LB_STRATEGY;
		if (envStrategy && isValidStrategy(envStrategy)) {
			return envStrategy;
		}

		// Then check config file
		const configStrategy = this.data.lb_strategy;
		if (configStrategy && isValidStrategy(configStrategy)) {
			return configStrategy;
		}

		return DEFAULT_STRATEGY;
	}

	setStrategy(strategy: StrategyName): void {
		if (!isValidStrategy(strategy)) {
			throw new Error(`Invalid strategy: ${strategy}`);
		}
		this.set("lb_strategy", strategy);
	}

	private clamp(n: number, min: number, max: number): number {
		return Math.max(min, Math.min(max, n));
	}

	getDataRetentionDays(): number {
		const fromEnv = process.env.AGENT_SMITH_DATA_RETENTION_DAYS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 0, 365);
		}
		const fromFile = this.data.data_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 0, 365);
		return 7;
	}

	setDataRetentionDays(days: number): void {
		const clamped = this.clamp(days, 0, 365);
		this.set("data_retention_days", clamped);
	}

	storesRequestPayloads(): boolean {
		return this.getDataRetentionDays() > 0;
	}

	getRequestRetentionDays(): number {
		const fromEnv = process.env.AGENT_SMITH_REQUEST_RETENTION_DAYS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 3650);
		}
		const fromFile = this.data.request_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		return 365; // default metadata retention
	}

	setRequestRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("request_retention_days", clamped);
	}

	getAllSettings(): Record<string, string | number | boolean | undefined> {
		// Include current strategy (which might come from env)
		const primitiveSettings = Object.fromEntries(
			Object.entries(this.data).filter(
				([, value]) =>
					typeof value === "string" ||
					typeof value === "number" ||
					typeof value === "boolean",
			),
		) as Record<string, string | number | boolean>;
		return {
			...primitiveSettings,
			lb_strategy: this.getStrategy(),
			data_retention_days: this.getDataRetentionDays(),
			request_retention_days: this.getRequestRetentionDays(),
		};
	}

	getRouting(): RoutingConfig {
		const routing = this.data.routing;
		return {
			routes: structuredClone(routing?.routes ?? {}),
			apiKeyAccounts: routing?.api_key_accounts ?? "everyone",
			callers: Object.fromEntries(
				Object.entries(routing?.callers ?? {}).map(([name, policy]) => [
					name,
					{ allowFallbacks: policy.allow_fallbacks },
				]),
			),
			holdSeconds: routing?.hold_seconds ?? 0,
		};
	}

	getTeamRouting(providerName: string): ProviderPoolSettings {
		const pool = this.data.providers?.[providerName]?.pool;
		return {
			enabled: pool !== undefined && pool.enabled !== false,
			distributionEnabled:
				pool?.distribution_enabled ?? POOL_DEFAULTS.distributionEnabled,
			preferExpiringQuota:
				pool?.prefer_expiring_quota ?? POOL_DEFAULTS.preferExpiringQuota,
			allowlistedAccountUuids: [...(pool?.members ?? [])],
			maxUsage: pool?.max_usage ?? POOL_DEFAULTS.maxUsage,
			maxUsageByEmail: { ...pool?.max_usage_by_email },
			weeklyMaxUsage: pool?.weekly_max_usage ?? POOL_DEFAULTS.weeklyMaxUsage,
			weeklyMaxUsageByEmail: { ...pool?.weekly_max_usage_by_email },
			callerWeeklyMaxUsage: { ...pool?.caller_weekly_max_usage },
			callerNightPacing: Object.fromEntries(
				Object.entries(pool?.caller_night_pacing ?? {}).map(
					([caller, pacing]) => [caller, nightPacingSettings(pacing)],
				),
			),
			ownerDevicesByEmail: structuredClone(pool?.owner_devices_by_email ?? {}),
			dailyPacedEmails: [...(pool?.daily_paced_emails ?? [])],
			admissionCap: pool?.admission?.cap ?? POOL_DEFAULTS.admissionCap,
			admissionQueueLimit:
				pool?.admission?.queue_limit ?? POOL_DEFAULTS.admissionQueueLimit,
			admissionWaitMs:
				pool?.admission?.wait_ms ?? POOL_DEFAULTS.admissionWaitMs,
			quotaProbeSeconds:
				pool?.quota_probe_seconds ?? POOL_DEFAULTS.quotaProbeSeconds,
			windowWarmup: windowWarmupConfig(pool?.window_warmup),
			blockWhenAllFull: pool?.block_when_all_full !== false,
		};
	}

	getAlerts(): AlertsConfig {
		const file = this.data.alerts;
		return {
			slackWebhookUrl: file?.slack_webhook_url ?? null,
			slackBotToken: file?.slack_bot_token ?? null,
			slackChannel: file?.slack_channel ?? null,
			email: file?.email ?? null,
			emailFrom: file?.email_from ?? null,
			resendApiKey: file?.resend_api_key ?? null,
		};
	}

	getClientRouting(): ClientRoutingConfig {
		return clientRouting(this.data.client);
	}

	setClientRoutingEnabled(enabled: boolean): void {
		this.persistStrictly("client", { ...this.data.client, enabled });
	}

	getProviderConfig(name: string): ProviderConfig | undefined {
		const builtin = BUILTIN_PROVIDER_CONFIG_BY_NAME.get(name);
		const configured = this.data.providers?.[name];
		if (!builtin && !configured?.strategy) return undefined;

		return {
			name,
			enabled: configured?.enabled ?? builtin?.enabled ?? true,
			strategy: configured?.strategy ?? builtin?.strategy ?? "anthropic-api",
			...(configured?.base_url && { baseUrl: configured.base_url }),
			...(configured?.models && { models: { ...configured.models } }),
			...(configured?.pool && { pool: structuredClone(configured.pool) }),
		};
	}

	getProviderPool(wire: ProviderWire): string[] {
		return (this.data.routing?.routes?.[wire] ?? []).filter((name) => {
			const provider = this.getProviderConfig(name);
			return (
				provider?.enabled === true &&
				wireForStrategy(provider.strategy) === wire
			);
		});
	}

	getProviderPools(): ProviderPoolsFileConfig {
		return Object.fromEntries(
			PROVIDER_WIRES.map((wire) => [wire, this.getProviderPool(wire)]).filter(
				([, providers]) => providers.length > 0,
			),
		) as ProviderPoolsFileConfig;
	}

	getProviderConfigs(): ProviderConfig[] {
		const names = new Set<string>(
			BUILTIN_PROVIDER_CONFIGS.map(({ name }) => name),
		);
		for (const name of Object.keys(this.data.providers ?? {})) {
			names.add(name);
		}
		return [...names]
			.map((name) => this.getProviderConfig(name))
			.filter((provider): provider is ProviderConfig => provider !== undefined);
	}

	getProviderPoolSettings(): Record<string, ProviderPoolSettings> {
		return Object.fromEntries(
			this.getProviderConfigs().map((provider) => [
				provider.name,
				this.getTeamRouting(provider.name),
			]),
		);
	}

	getProviderPoolConfig(name: string): ProviderPoolFileConfig | undefined {
		const pool = this.data.providers?.[name]?.pool;
		return pool ? structuredClone(pool) : undefined;
	}

	setProviderPool(name: string, value: unknown): void {
		if (!this.getProviderConfig(name)) throw new Error("Unknown provider");
		if (!isRecord(value))
			throw new Error("Provider pool configuration must be an object");
		const allowed = new Set([
			"enabled",
			"members",
			"distribution_enabled",
			"prefer_expiring_quota",
			"max_usage",
			"max_usage_by_email",
			"weekly_max_usage",
			"weekly_max_usage_by_email",
			"caller_weekly_max_usage",
			"caller_night_pacing",
			"owner_devices_by_email",
			"daily_paced_emails",
			"admission",
			"quota_probe_seconds",
			"window_warmup",
			"block_when_all_full",
		]);
		if (Object.keys(value).some((key) => !allowed.has(key)))
			throw new Error("Provider pool contains an unknown field");
		const sanitized = sanitizeProviderPool(value);
		if (!sanitized) throw new Error("Invalid provider pool");
		for (const key of Object.keys(value))
			if (!(key in sanitized))
				throw new Error(`Invalid provider pool field: ${key}`);
		if (
			isRecord(value.admission) &&
			Object.keys(value.admission).some(
				(key) =>
					!["cap", "queue_limit", "wait_ms"].includes(key) ||
					!(key in (sanitized.admission ?? {})),
			)
		)
			throw new Error("Invalid admission field");
		const old = this.getProviderPoolConfig(name) ?? { enabled: false };
		this.persistStrictly("providers", {
			...this.data.providers,
			[name]: {
				...this.data.providers?.[name],
				pool: { ...old, ...sanitized },
			},
		});
	}

	removeProviderPool(name: string): void {
		const provider = this.data.providers?.[name];
		if (!provider?.pool) return;
		const { pool: _pool, ...rest } = provider;
		this.persistStrictly("providers", { ...this.data.providers, [name]: rest });
	}

	setRouting(value: unknown): void {
		if (!isRecord(value))
			throw new Error("Routing configuration must be an object");
		const allowed = new Set([
			"routes",
			"api_key_accounts",
			"callers",
			"hold_seconds",
		]);
		if (Object.keys(value).some((key) => !allowed.has(key)))
			throw new Error("Routing contains an unknown field");
		const sanitized = sanitizeRouting(value);
		if (!sanitized) throw new Error("Invalid routing configuration");
		for (const key of Object.keys(value))
			if (!(key in sanitized)) throw new Error(`Invalid routing field: ${key}`);
		if (
			"routes" in value &&
			(!isRecord(value.routes) ||
				Object.entries(value.routes).some(
					([wire, providers]) =>
						!isProviderWire(wire) ||
						!Array.isArray(providers) ||
						providers.some(
							(provider) =>
								typeof provider !== "string" ||
								!PROVIDER_NAME_PATTERN.test(provider),
						),
				))
		)
			throw new Error("Invalid routing field: routes");
		this.persistStrictly("routing", { ...this.data.routing, ...sanitized });
	}

	/** Persist a consented seat without changing routing enablement or limits. */
	allowAccountUuid(provider: string, accountUuid: string): void {
		const current = this.getTeamRouting(provider).allowlistedAccountUuids;
		if (current.includes(accountUuid)) return;
		this.persistAccountAllowlist(provider, [...current, accountUuid]);
	}

	/** Remove only this membership, with the same strict persistence as enrollment. */
	removeAccountUuid(provider: string, accountUuid: string): void {
		const current = this.getTeamRouting(provider).allowlistedAccountUuids;
		if (!current.includes(accountUuid)) return;
		this.persistAccountAllowlist(
			provider,
			current.filter((uuid) => uuid !== accountUuid),
		);
	}

	private persistAccountAllowlist(
		provider: string,
		accountUuids: string[],
	): void {
		this.setProviderPool(provider, { members: accountUuids });
	}

	getEnrollmentEmails(): string[] {
		return [...(this.data.enrollment_emails ?? [])];
	}

	/** Admission only: OAuth must still prove this exact email, not just its domain. */
	isEnrollmentEmailAllowed(value: unknown): boolean {
		const email = normalizeEnrollmentEmail(value);
		if (!email || email.includes("*")) return false;
		const rules = this.data.enrollment_emails ?? [];
		const domainRule = `*${email.slice(email.indexOf("@"))}`;
		return rules.includes(email) || rules.includes(domainRule);
	}

	/** Replaces stable-link email/domain rules live; one invalid rule refuses the whole list. */
	setEnrollmentEmails(emails: readonly string[]): string[] {
		const normalized = emails.map(normalizeEnrollmentRule);
		if (normalized.some((email) => email === undefined)) {
			throw new ValidationError(
				"Invalid enrollment email or exact-domain rule (use *@example.com)",
				"enrollment_emails",
			);
		}
		const unique = [...new Set(normalized as string[])];
		if (unique.length > MAX_ENROLLMENT_EMAILS) {
			throw new ValidationError(
				`At most ${MAX_ENROLLMENT_EMAILS} enrollment emails`,
				"enrollment_emails",
			);
		}
		this.persistStrictly("enrollment_emails", unique);
		return [...unique];
	}

	/** Atomic write that throws, unlike saveConfig, so a caller can roll back. */
	private persistStrictly<
		K extends "enrollment_emails" | "client" | "providers" | "routing",
	>(key: K, value: NonNullable<ConfigData[K]>): void {
		const next: ConfigData = { ...this.data, [key]: value };
		this.writePrivately(next);
		const oldValue = this.data[key];
		this.data = next;
		this.emit("change", { key, oldValue, newValue: value });
	}

	getRuntime(): RuntimeConfig {
		// Default values
		const defaults: RuntimeConfig = {
			clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
			maxBodyBytes: 64 * 1024 * 1024,
			quotaThreshold: 0.98,
			requestScopedRetryDelayMs: 2000,
			retry: {
				attempts: 3,
				delayMs: TIME_CONSTANTS.RETRY_DELAY_DEFAULT,
				backoff: 2,
			},
			sessionDurationMs: TIME_CONSTANTS.SESSION_DURATION_DEFAULT,
			port: NETWORK.DEFAULT_PORT,
			storeRequestPayloads: this.storesRequestPayloads(),
			routing: this.getRouting(),
			providerPools: this.getProviderPoolSettings(),
		};

		// Override with environment variables if present
		if (process.env.AGENT_SMITH_CLIENT_ID) {
			defaults.clientId = process.env.AGENT_SMITH_CLIENT_ID;
		}
		const retryAttempts = parseNumber(process.env.AGENT_SMITH_RETRY_ATTEMPTS);
		if (retryAttempts !== undefined) {
			defaults.retry.attempts = retryAttempts;
		}
		const maxBodyBytes = parseNumber(process.env.AGENT_SMITH_MAX_BODY_BYTES);
		if (maxBodyBytes !== undefined) {
			defaults.maxBodyBytes = maxBodyBytes;
		}
		const quotaThreshold = parseNumber(process.env.AGENT_SMITH_QUOTA_THRESHOLD);
		if (
			quotaThreshold !== undefined &&
			quotaThreshold > 0 &&
			quotaThreshold <= 1
		) {
			defaults.quotaThreshold = quotaThreshold;
		}
		const retryDelayMs = parseNumber(process.env.AGENT_SMITH_RETRY_DELAY_MS);
		if (retryDelayMs !== undefined) {
			defaults.retry.delayMs = retryDelayMs;
		}
		const retryBackoff = parseNumber(process.env.AGENT_SMITH_RETRY_BACKOFF);
		if (retryBackoff !== undefined) {
			defaults.retry.backoff = retryBackoff;
		}
		const requestScopedRetryDelayMs = parseNumber(
			process.env.AGENT_SMITH_REQUEST_SCOPED_429_RETRY_DELAY_MS,
		);
		if (requestScopedRetryDelayMs !== undefined) {
			defaults.requestScopedRetryDelayMs = requestScopedRetryDelayMs;
		}
		const sessionDurationMs = parseNumber(
			process.env.AGENT_SMITH_SESSION_DURATION_MS,
		);
		if (sessionDurationMs !== undefined) {
			defaults.sessionDurationMs = sessionDurationMs;
		}
		const port = parseNumber(process.env.PORT);
		if (port !== undefined) {
			defaults.port = port;
		}

		// Override with config file settings if present
		if (this.data.client_id) {
			defaults.clientId = this.data.client_id;
		}
		if (typeof this.data.retry_attempts === "number") {
			defaults.retry.attempts = this.data.retry_attempts;
		}
		if (typeof this.data.max_body_bytes === "number") {
			defaults.maxBodyBytes = this.data.max_body_bytes;
		}
		if (
			typeof this.data.quota_threshold === "number" &&
			this.data.quota_threshold > 0 &&
			this.data.quota_threshold <= 1
		) {
			defaults.quotaThreshold = this.data.quota_threshold;
		}
		if (typeof this.data.retry_delay_ms === "number") {
			defaults.retry.delayMs = this.data.retry_delay_ms;
		}
		if (typeof this.data.retry_backoff === "number") {
			defaults.retry.backoff = this.data.retry_backoff;
		}
		if (typeof this.data.request_scoped_429_retry_delay_ms === "number") {
			defaults.requestScopedRetryDelayMs =
				this.data.request_scoped_429_retry_delay_ms;
		}
		if (typeof this.data.session_duration_ms === "number") {
			defaults.sessionDurationMs = this.data.session_duration_ms;
		}
		if (typeof this.data.port === "number") {
			defaults.port = this.data.port;
		}

		return defaults;
	}
}

export {
	expiresBeforeUseUpTime,
	NIGHT_PACING_DEFAULTS,
	type NightPacingFileConfig,
	type NightPacingSettings,
	nightEndAt,
	nightWeeklyTarget,
	WEEKLY_WINDOW_MS,
} from "./night-pacing";
export { resolveConfigPath } from "./paths";
export { getPlatformConfigDir } from "./paths-common";
export { rewriteLegacyConfig } from "./rewrite-config";
export { rewriteConfigFile } from "./rewrite-file";
export {
	nextWindowWarmupAt,
	WINDOW_WARMUP_DEFAULTS,
	type WindowWarmupConfig,
	type WindowWarmupFileConfig,
	windowWarmupFileConfig,
} from "./window-warmup";
