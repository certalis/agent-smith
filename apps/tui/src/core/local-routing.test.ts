import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	disableLocalClientRouting,
	enableLocalClientRouting,
	getLocalRoutingStatus,
	installClientWrappers,
	ROUTING_MARKER,
	removeRoutingFromShellProfile,
	updateShellProfileForRouting,
} from "./local-routing";

const tempDirs: string[] = [];

function tempDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "agent-smith-routing-"));
	tempDirs.push(directory);
	return directory;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop() as string, { force: true, recursive: true });
	}
});

async function launchRecordingClaude(
	path: string,
	inheritedProxy?: string,
	client: Record<string, unknown> = {},
) {
	const directory = tempDir();
	const configPath = join(directory, "agent-smith.json");
	const proxyKeyFile = join(directory, "device.key");
	const realClaude = join(directory, "real-claude");
	const report = join(directory, "report.txt");
	writeFileSync(proxyKeyFile, "client-forwarding-key\n", { mode: 0o600 });
	writeFileSync(
		configPath,
		JSON.stringify({
			client: {
				enabled: true,
				base_url: "https://pool.example.com",
				proxy_key_file: proxyKeyFile,
				...client,
			},
		}),
		{ mode: 0o600 },
	);
	writeFileSync(
		realClaude,
		`#!/bin/sh\nprintf "%s\\n" "\${ANTHROPIC_BASE_URL-unset}" "\${ANTHROPIC_API_KEY-unset}" "$HTTPS_PROXY" "$NO_PROXY" "$NODE_EXTRA_CA_CERTS" "$@" > ${JSON.stringify(report)}\n`,
		{ mode: 0o700 },
	);
	const launcher = Bun.spawn(
		[
			process.execPath,
			new URL("./client-launcher.ts", import.meta.url).pathname,
			configPath,
			"claude",
			realClaude,
			join(directory, "companion"),
			"hello",
		],
		{
			env: {
				PATH: path,
				HOME: directory,
				ANTHROPIC_BASE_URL: "http://127.0.0.1:18181/v1/claude-code",
				ANTHROPIC_API_KEY: "synthetic-inherited-api-key",
				...(inheritedProxy && { HTTPS_PROXY: inheritedProxy }),
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exitCode, stderr] = await Promise.all([
		launcher.exited,
		new Response(launcher.stderr).text(),
	]);
	const [baseUrl, apiKey, proxy, noProxy, caFile, ...args] = readFileSync(
		report,
		"utf8",
	)
		.trimEnd()
		.split("\n");
	return {
		directory,
		exitCode,
		stderr,
		report: { baseUrl, apiKey, proxy, noProxy, caFile, args },
	};
}

describe("local client routing", () => {
	it("applies the install-client opt-in and removes it without changing real clients or unrelated shell settings", async () => {
		const directory = tempDir();
		const realBin = join(directory, "real-bin");
		const binDir = join(directory, "client-bin");
		const shellProfile = join(directory, ".zshrc");
		const configPath = join(directory, "agent-smith.json");
		const proxyKeyFile = join(directory, "device.key");
		const originalProfile = "export EDITOR=vim\n# Keep my shell settings\n";
		const realClient = '#!/bin/sh\nprintf "%s" "$ANTHROPIC_BASE_URL"\n';
		mkdirSync(realBin);
		for (const name of ["claude", "codex"]) {
			writeFileSync(join(realBin, name), realClient, { mode: 0o700 });
		}
		writeFileSync(shellProfile, originalProfile);
		writeFileSync(proxyKeyFile, "synthetic-device-key\n", { mode: 0o600 });
		// A whitelist keeps proxy settings, real credentials and profile paths out.
		const environment = {
			HOME: directory,
			XDG_CONFIG_HOME: directory,
			SHELL: "/bin/zsh",
			PATH: `${realBin}:/usr/bin:/bin`,
			AGENT_SMITH_CONFIG_PATH: configPath,
			AGENT_SMITH_DB_PATH: join(directory, "pool.db"),
		};
		const apply = async (client?: Record<string, unknown>) => {
			writeFileSync(configPath, JSON.stringify({ client }), { mode: 0o600 });
			const child = Bun.spawn(
				[
					process.execPath,
					new URL("../main.ts", import.meta.url).pathname,
					"install-client",
				],
				{ env: environment, stdout: "pipe", stderr: "pipe" },
			);
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect({
				exitCode,
				error: exitCode === 0 ? "" : stdout + stderr,
			}).toEqual({ exitCode: 0, error: "" });
		};
		const target = {
			base_url: "https://pool.example.com",
			proxy_key_file: proxyKeyFile,
			remote_control: false,
		};
		for (const client of [undefined, target]) {
			await apply(client);
			expect(existsSync(join(binDir, "claude"))).toBe(false);
			expect(readFileSync(shellProfile, "utf8")).toBe(originalProfile);
		}
		await apply({ ...target, enabled: true });
		expect(existsSync(join(binDir, "codex"))).toBe(true);
		expect(
			existsSync(
				join(binDir, "agent-smith-claude-companion", "hooks", "register.js"),
			),
		).toBe(true);
		expect(readFileSync(shellProfile, "utf8")).toContain(ROUTING_MARKER);
		const routed = Bun.spawnSync([join(binDir, "claude")], {
			env: environment,
		});
		expect(routed.exitCode).toBe(0);
		expect(routed.stdout.toString()).toMatch(
			/^http:\/\/127\.0\.0\.1:\d+\/v1\/claude-code$/,
		);
		await apply({ ...target, enabled: false });
		for (const name of ["claude", "codex"]) {
			expect(existsSync(join(binDir, name))).toBe(false);
			expect(readFileSync(join(realBin, name), "utf8")).toBe(realClient);
		}
		expect(existsSync(join(directory, "client-routing.json"))).toBe(false);
		expect(readFileSync(shellProfile, "utf8")).toBe(originalProfile);
	});

	it("routes Claude Code through the local Claude Code endpoint without touching the real client", async () => {
		const directory = tempDir();
		const binDir = join(directory, "bin");
		const realClaude = join(directory, "real-claude");
		writeFileSync(
			realClaude,
			'#!/bin/sh\nprintf "%s|%s|%s|%s\\n" "$ANTHROPIC_BASE_URL" "$ANTHROPIC_API_KEY" "$ANTHROPIC_AUTH_TOKEN" "$*"\n',
			{ mode: 0o700 },
		);

		await installClientWrappers({
			binDir,
			claudePath: realClaude,
			codexPath: join(directory, "real-codex"),
			port: 8123,
		});

		const companionDir = join(binDir, "agent-smith-claude-companion");
		expect(
			existsSync(join(companionDir, ".claude-plugin", "plugin.json")),
		).toBe(true);
		expect(existsSync(join(companionDir, "hooks", "register.js"))).toBe(true);
		const result = Bun.spawnSync([join(binDir, "claude"), "hello"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toBe(
			`http://127.0.0.1:8123/v1/claude-code|agent-smith-local||--plugin-dir ${companionDir} hello\n`,
		);
	});

	it("routes both clients through a configured Agent Smith server and forwarding key", async () => {
		const directory = tempDir();
		const realClaude = join(directory, "real-claude");
		const realCodex = join(directory, "real-codex");
		const proxyKeyFile = join(directory, "agent-smith.key");
		writeFileSync(proxyKeyFile, "client-forwarding-key\n", { mode: 0o600 });
		writeFileSync(
			realClaude,
			`#!/bin/sh
printf "%s|%s|%s|%s|%s\\n" "$ANTHROPIC_BASE_URL" "$ANTHROPIC_API_KEY" "\${ANTHROPIC_AUTH_TOKEN-unset}" "$AGENT_SMITH_ADMIN_KEY" "$AGENT_SMITH_PROXY_KEY"
printf "%s\\n" "$@"
`,
			{ mode: 0o700 },
		);
		writeFileSync(
			realCodex,
			'#!/bin/sh\nprintf "%s|%s\n" "$AGENT_SMITH_PROXY_KEY" "$*"\n',
			{ mode: 0o700 },
		);

		await installClientWrappers({
			binDir: join(directory, "bin"),
			claudePath: realClaude,
			codexPath: realCodex,
			port: 8123,
			baseUrl: "http://127.0.0.1:18181",
			proxyKeyFile,
		});

		const environment = {
			PATH: "/usr/bin:/bin",
			HOME: directory,
			ANTHROPIC_API_KEY: "synthetic-inherited-api-key",
			ANTHROPIC_AUTH_TOKEN: "synthetic-inherited-auth-token",
			AGENT_SMITH_ADMIN_KEY: "synthetic-admin-key",
			AGENT_SMITH_PROXY_KEY: "synthetic-proxy-key",
		};
		const claude = Bun.spawnSync(
			[join(directory, "bin", "claude"), "hello", "two words"],
			{ env: environment },
		);
		const codex = Bun.spawnSync([join(directory, "bin", "codex"), "exec"], {
			env: environment,
		});
		expect(claude.exitCode).toBe(0);
		expect(claude.stdout.toString()).toBe(
			`http://127.0.0.1:18181/v1/claude-code|client-forwarding-key|unset||\n--plugin-dir\n${join(directory, "bin", "agent-smith-claude-companion")}\nhello\ntwo words\n`,
		);
		expect(codex.stdout.toString()).toContain("client-forwarding-key|");
		expect(codex.stdout.toString()).toContain(" exec\n");
		expect(codex.stdout.toString()).toContain(
			'model_providers.agent_smith.base_url="http://127.0.0.1:18181/v1/codex"',
		);
		expect(
			readFileSync(join(directory, "bin", "claude"), "utf8"),
		).not.toContain("client-forwarding-key");
	});

	it("keeps Claude Code's own login and sends the forwarding key as a header when asked", async () => {
		const directory = tempDir();
		const realClaude = join(directory, "real-claude");
		const proxyKeyFile = join(directory, "agent-smith.key");
		writeFileSync(proxyKeyFile, "client-forwarding-key\n", { mode: 0o600 });
		writeFileSync(
			realClaude,
			`#!/bin/sh\nprintf "%s|%s|%s\\n" "$ANTHROPIC_BASE_URL" "\${ANTHROPIC_API_KEY-unset}" "$ANTHROPIC_CUSTOM_HEADERS"\n`,
			{ mode: 0o700 },
		);

		await installClientWrappers({
			binDir: join(directory, "bin"),
			claudePath: realClaude,
			port: 8123,
			baseUrl: "http://127.0.0.1:18181",
			proxyKeyFile,
			keepClaudeLogin: true,
		});

		const run = (customHeaders: Record<string, string>) =>
			Bun.spawnSync([join(directory, "bin", "claude")], {
				env: {
					PATH: "/usr/bin:/bin",
					HOME: directory,
					ANTHROPIC_API_KEY: "synthetic-inherited-api-key",
					...customHeaders,
				},
			}).stdout.toString();
		expect(run({})).toBe(
			"http://127.0.0.1:18181/v1/claude-code|unset|x-api-key: client-forwarding-key\n",
		);
		expect(run({ ANTHROPIC_CUSTOM_HEADERS: "x-team: certalis" })).toBe(
			"http://127.0.0.1:18181/v1/claude-code|unset|x-team: certalis\nx-api-key: client-forwarding-key\n",
		);
	});

	it("gives Codex its own local Responses endpoint and preserves the user's arguments", async () => {
		const directory = tempDir();
		const realCodex = join(directory, "real-codex");
		writeFileSync(realCodex, '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
			mode: 0o700,
		});

		await installClientWrappers({
			binDir: join(directory, "bin"),
			claudePath: join(directory, "real-claude"),
			codexPath: realCodex,
			port: 8123,
		});

		const result = Bun.spawnSync([
			join(directory, "bin", "codex"),
			"exec",
			"write tests",
		]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toContain(
			'model_providers.agent_smith.base_url="http://127.0.0.1:8123/v1/codex"',
		);
		expect(result.stdout.toString()).toContain(
			'model_providers.agent_smith.wire_api="responses"',
		);
		expect(result.stdout.toString()).toContain("exec\nwrite tests\n");
	});

	it("routes both local clients through their configured protocol pools", async () => {
		const directory = tempDir();
		const realClaude = join(directory, "real-claude");
		const realCodex = join(directory, "real-codex");
		writeFileSync(
			realClaude,
			'#!/bin/sh\nprintf "%s\\n" "$ANTHROPIC_BASE_URL"\n',
			{ mode: 0o700 },
		);
		writeFileSync(realCodex, '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
			mode: 0o700,
		});

		await installClientWrappers({
			binDir: join(directory, "bin"),
			claudePath: realClaude,
			codexPath: realCodex,
			port: 8123,
			providerPoolWires: ["anthropic-messages", "openai-responses"],
		});

		const claude = Bun.spawnSync([join(directory, "bin", "claude")]);
		const codex = Bun.spawnSync([join(directory, "bin", "codex"), "exec"]);
		expect(claude.stdout.toString()).toBe(
			"http://127.0.0.1:8123/v1/pool/anthropic-messages\n",
		);
		expect(codex.stdout.toString()).toContain(
			'model_providers.agent_smith.base_url="http://127.0.0.1:8123/v1/pool/openai-responses"',
		);
	});

	it("adds and removes only its marked shell PATH block", () => {
		const profile = "export EDITOR=vim\n";
		const updated = updateShellProfileForRouting(
			profile,
			"/tmp/agent-smith-bin",
		);

		expect(updated).toContain('export PATH="/tmp/agent-smith-bin:$PATH"');
		expect(updateShellProfileForRouting(updated, "/tmp/agent-smith-bin")).toBe(
			updated,
		);
		expect(removeRoutingFromShellProfile(updated)).toBe(profile);
	});

	it("enables and removes routing without changing the real client binaries", async () => {
		const directory = tempDir();
		const binDir = join(directory, "bin");
		const shellProfile = join(directory, ".zshrc");
		const statePath = join(directory, "routing.json");
		const realClaude = join(directory, "real-claude");
		const realCodex = join(directory, "real-codex");
		writeFileSync(realClaude, "#!/bin/sh\n", { mode: 0o700 });
		writeFileSync(realCodex, "#!/bin/sh\n", { mode: 0o700 });
		writeFileSync(shellProfile, "export EDITOR=vim\n");

		await enableLocalClientRouting({
			binDir,
			shellProfile,
			statePath,
			claudePath: realClaude,
			codexPath: realCodex,
			port: 8123,
			providerPoolWires: [],
		});

		expect(existsSync(realClaude)).toBe(true);
		expect(existsSync(realCodex)).toBe(true);
		expect(readFileSync(shellProfile, "utf8")).toContain(ROUTING_MARKER);
		expect(getLocalRoutingStatus({ binDir, shellProfile }).enabled).toBe(true);

		disableLocalClientRouting({ binDir, shellProfile, statePath });
		expect(readFileSync(shellProfile, "utf8")).toBe("export EDITOR=vim\n");
		expect(getLocalRoutingStatus({ binDir, shellProfile }).enabled).toBe(false);
		expect(existsSync(realClaude)).toBe(true);
		expect(existsSync(realCodex)).toBe(true);
		expect(existsSync(join(binDir, "agent-smith-claude-companion"))).toBe(
			false,
		);
	});

	it("enables the installed client when the other client is absent", async () => {
		const directory = tempDir();
		const binDir = join(directory, "bin");
		const shellProfile = join(directory, ".zshrc");
		const realClaude = join(directory, "claude");
		writeFileSync(realClaude, "#!/bin/sh\n", { mode: 0o700 });

		const status = await enableLocalClientRouting({
			binDir,
			shellProfile,
			statePath: join(directory, "routing.json"),
			claudePath: realClaude,
			path: directory,
			port: 8123,
			providerPoolWires: [],
		});

		expect(status.enabled).toBe(true);
		expect(existsSync(join(binDir, "claude"))).toBe(true);
		expect(existsSync(join(binDir, "codex"))).toBe(false);
	});

	it.skipIf(!Bun.which("openssl"))(
		"starts Claude Code in Remote Control mode by default: no ANTHROPIC_BASE_URL, its own session proxy, and Bash commands without it",
		async () => {
			const inheritedProxy = "http://agent-smith:outer-session@127.0.0.1:9";
			const launched = await launchRecordingClaude(
				`${dirname(Bun.which("openssl") as string)}:/usr/bin:/bin`,
				inheritedProxy,
			);

			expect(launched.exitCode).toBe(0);
			expect(launched.report).toMatchObject({
				baseUrl: "unset",
				apiKey: "unset",
				noProxy: "localhost,127.0.0.1,::1",
				caFile: join(launched.directory, "remote-control", "ca.pem"),
			});
			expect(launched.report.proxy).toMatch(
				/^http:\/\/agent-smith:[0-9a-f]{48}@127\.0\.0\.1:\d+$/,
			);
			expect(launched.report.proxy).not.toBe(inheritedProxy);
			expect(existsSync(launched.report.caFile)).toBe(true);
			const [flag, settings, ...rest] = launched.report.args;
			expect([flag, ...rest]).toEqual([
				"--settings",
				"--plugin-dir",
				join(launched.directory, "companion"),
				"hello",
			]);

			const envFile = join(launched.directory, "claude-env");
			const hook = JSON.parse(settings).hooks.SessionStart[0].hooks[0].command;
			Bun.spawnSync(["/bin/sh", "-c", hook], {
				env: { CLAUDE_ENV_FILE: envFile },
			});
			const bash = Bun.spawnSync(
				[
					"/bin/sh",
					"-c",
					`. "$CLAUDE_ENV_FILE"; printf "%s %s" "\${HTTPS_PROXY-unset}" "\${https_proxy-unset}"`,
				],
				{
					env: {
						CLAUDE_ENV_FILE: envFile,
						HTTPS_PROXY: "proxy",
						https_proxy: "proxy",
					},
				},
			);
			expect(bash.stdout.toString()).toBe("unset unset");
		},
	);

	it("starts Claude Code on the pool's base URL when Remote Control cannot run or is off", async () => {
		const pathWithoutOpenssl = join(tempDir(), "bin");
		mkdirSync(pathWithoutOpenssl);
		symlinkSync("/bin/cat", join(pathWithoutOpenssl, "cat"));

		const fallback = await launchRecordingClaude(pathWithoutOpenssl);
		const off = await launchRecordingClaude("/usr/bin:/bin", undefined, {
			remote_control: false,
		});

		for (const launched of [fallback, off]) {
			expect(launched.exitCode).toBe(0);
			expect(launched.report.baseUrl).toMatch(
				/^http:\/\/127\.0\.0\.1:\d+\/v1\/claude-code$/,
			);
			expect(launched.report.proxy).toBe("");
		}
		expect(fallback.stderr).toContain(
			"Agent Smith: Remote Control is off for this session: Remote Control mode needs openssl on PATH",
		);
		expect(off.stderr).toBe("");
	});

	it("refuses a configured Agent Smith server without a forwarding key file", async () => {
		const directory = tempDir();
		const realClaude = join(directory, "claude");
		writeFileSync(realClaude, "#!/bin/sh\n", { mode: 0o700 });

		await expect(
			enableLocalClientRouting({
				binDir: join(directory, "bin"),
				shellProfile: join(directory, ".zshrc"),
				statePath: join(directory, "routing.json"),
				claudePath: realClaude,
				path: directory,
				port: 8123,
				baseUrl: "http://127.0.0.1:18181",
				providerPoolWires: [],
			}),
		).rejects.toThrow("requires a forwarding key file");
	});

	it("explains when the configured forwarding-key file is missing", async () => {
		const directory = tempDir();
		const realClaude = join(directory, "claude");
		writeFileSync(realClaude, "#!/bin/sh\n", { mode: 0o700 });

		await expect(
			installClientWrappers({
				binDir: join(directory, "bin"),
				claudePath: realClaude,
				port: 8123,
				baseUrl: "http://127.0.0.1:18181",
				proxyKeyFile: join(directory, "missing.key"),
			}),
		).rejects.toThrow("forwarding-key file is not readable");
	});

	it("refuses a forwarding-key file readable by other users", async () => {
		const directory = tempDir();
		const realClaude = join(directory, "claude");
		const proxyKeyFile = join(directory, "agent-smith.key");
		writeFileSync(realClaude, "#!/bin/sh\n", { mode: 0o700 });
		writeFileSync(proxyKeyFile, "client-forwarding-key\n", { mode: 0o644 });

		await expect(
			installClientWrappers({
				binDir: join(directory, "bin"),
				claudePath: realClaude,
				port: 8123,
				baseUrl: "http://127.0.0.1:18181",
				proxyKeyFile,
			}),
		).rejects.toThrow("forwarding-key file must be owner-only");
	});
});
