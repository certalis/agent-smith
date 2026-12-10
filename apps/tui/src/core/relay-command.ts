import { parseArgs } from "node:util";
import { Logger, LogLevel } from "@agent-smith/logger";
import {
	type ClientRelay,
	relayRetryFromEnv,
	startClientRelay,
} from "./client-relay";

const USAGE = "usage: agent-smith relay <pool-origin> [--port <number>]";

/**
 * Starts the client relay alone, for a host whose Claude Code sessions run
 * without the wrapper or a terminal. Sessions keep sending their own key; the
 * relay holds none. See docs/https-edge.md « Waiting out a busy pool ».
 */
export function runRelayCommand(argv: string[]): ClientRelay {
	const { positionals, values } = parseArgs({
		args: argv,
		options: { port: { type: "string" } },
		allowPositionals: true,
		strict: true,
	});
	const [origin = ""] = positionals;
	const port = values.port === undefined ? 0 : Number(values.port);
	if (
		positionals.length !== 1 ||
		!URL.canParse(origin) ||
		!["http:", "https:"].includes(new URL(origin).protocol) ||
		!/^\d+$/.test(values.port ?? "0") ||
		port > 65535
	)
		throw new Error(USAGE);
	const relay = startClientRelay(origin, {
		port,
		compress: new URL(origin).protocol === "https:",
		retry: relayRetryFromEnv(
			new Logger("ClientRelay", LogLevel.INFO, { silentConsole: false }),
		),
	});
	console.log(
		`Agent Smith relay ready on ${relay.url}, forwarding to ${origin}`,
	);
	return relay;
}
