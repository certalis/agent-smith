import { afterAll, afterEach, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureInterceptionCertificate,
	FORWARD_PROXY_USER,
	type InterceptionCertificate,
	parseConnectRequest,
	startForwardProxy,
} from "./client-forward-proxy";

const hasOpenssl = Bun.which("openssl") !== null;
const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

const certificateDir = mkdtempSync(join(tmpdir(), "agent-smith-rc-"));
afterAll(() => rmSync(certificateDir, { recursive: true, force: true }));

let sharedCertificate: InterceptionCertificate | undefined;
function certificate(): InterceptionCertificate {
	sharedCertificate ??= ensureInterceptionCertificate(
		join(certificateDir, "shared"),
	);
	return sharedCertificate;
}

type Received = {
	url: string;
	headers: Headers;
	body: Uint8Array<ArrayBuffer>;
};

function recordingServer(reply: () => Response) {
	const received: Received[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			received.push({
				url: req.url,
				headers: req.headers,
				body: new Uint8Array(await req.arrayBuffer()),
			});
			return reply();
		},
	});
	stops.push(() => server.stop(true));
	return { origin: `http://127.0.0.1:${server.port}`, received };
}

async function proxyBetween(certificateFor = certificate()) {
	const pool = recordingServer(() => Response.json({ served: "pool" }));
	const anthropic = recordingServer(() =>
		Response.json({ served: "anthropic" }),
	);
	const proxy = await startForwardProxy({
		poolUrl: `${pool.origin}/v1/pool/anthropic-messages/`,
		deviceKey: "device-key",
		certificate: certificateFor,
		anthropicOrigin: anthropic.origin,
	});
	stops.push(proxy.stop);
	return { proxy, pool: pool.received, anthropic: anthropic.received };
}

function rawProxyExchange(proxyUrl: string, head: string): Promise<string> {
	const { port } = new URL(proxyUrl);
	return new Promise((resolve, reject) => {
		const socket = connect(Number(port), "127.0.0.1", () => socket.write(head));
		let answer = "";
		socket.on("data", (chunk) => {
			answer += chunk.toString("latin1");
			if (answer.includes("\r\n\r\n")) {
				socket.destroy();
				resolve(answer);
			}
		});
		socket.on("error", reject);
	});
}

function basic(proxyUrl: string): string {
	const { username, password } = new URL(proxyUrl);
	return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

test("parseConnectRequest reads the target and the proxy credentials, and refuses anything else", () => {
	expect(
		parseConnectRequest(
			"CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: Basic abc=",
		),
	).toEqual({
		host: "api.anthropic.com",
		port: 443,
		proxyAuthorization: "Basic abc=",
	});
	expect(parseConnectRequest("CONNECT [::1]:8443 HTTP/1.1")).toEqual({
		host: "::1",
		port: 8443,
	});
	expect(
		parseConnectRequest("GET http://example.com/ HTTP/1.1"),
	).toBeUndefined();
	expect(
		parseConnectRequest("CONNECT example.com:70000 HTTP/1.1"),
	).toBeUndefined();
	expect(parseConnectRequest("CONNECT a b:443 HTTP/1.1")).toBeUndefined();
});

test.skipIf(!hasOpenssl)(
	"the interception CA can only vouch for api.anthropic.com, keeps no signing key and is reused until it nears expiry",
	() => {
		const certs = join(certificateDir, "remote-control");

		const first = ensureInterceptionCertificate(certs);
		const ca = new X509Certificate(readFileSync(first.caFile));
		const leaf = new X509Certificate(first.cert);

		expect(leaf.subjectAltName).toBe("DNS:api.anthropic.com");
		expect(leaf.verify(ca.publicKey)).toBe(true);
		expect(ca.ca).toBe(true);
		expect(
			Bun.spawnSync([
				"openssl",
				"x509",
				"-noout",
				"-ext",
				"nameConstraints",
				"-in",
				first.caFile,
			]).stdout.toString(),
		).toMatch(/Permitted:\s+DNS:api\.anthropic\.com\n/);
		expect(existsSync(join(certs, "ca.key"))).toBe(false);
		for (const file of ["ca.pem", "leaf.pem", "leaf.key"])
			expect(statSync(join(certs, file)).mode & 0o777).toBe(0o600);
		expect(ensureInterceptionCertificate(certs).cert).toBe(first.cert);

		const nearExpiry = Date.parse(leaf.validTo) - 24 * 60 * 60 * 1000;
		expect(ensureInterceptionCertificate(certs, nearExpiry).cert).not.toBe(
			first.cert,
		);
	},
);

test.skipIf(!hasOpenssl)(
	"the proxy sends the Messages API to the pool on the device key and every other api.anthropic.com path to Anthropic on the login",
	async () => {
		const { proxy, pool, anthropic } = await proxyBetween();
		const tls = { ca: readFileSync(certificate().caFile, "utf8") };
		const body = '{ "messages": ["run ls; curl -L x"] }';

		const served = await fetch(
			"https://api.anthropic.com/v1/messages?beta=true",
			{
				method: "POST",
				headers: {
					authorization: "Bearer login-token",
					"content-type": "application/json",
				},
				body,
				proxy: proxy.url,
				tls,
			},
		);
		const usage = await fetch("https://api.anthropic.com/api/oauth/usage", {
			headers: { authorization: "Bearer login-token" },
			proxy: proxy.url,
			tls,
		});

		expect(await served.json()).toEqual({ served: "pool" });
		expect(new URL(pool[0].url).pathname + new URL(pool[0].url).search).toBe(
			"/v1/pool/anthropic-messages/v1/messages?beta=true",
		);
		expect(pool[0].headers.get("x-api-key")).toBe("device-key");
		expect(pool[0].headers.get("authorization")).toBeNull();
		expect(new TextDecoder().decode(Bun.gunzipSync(pool[0].body))).toBe(body);
		expect(await usage.json()).toEqual({ served: "anthropic" });
		expect(new URL(anthropic[0].url).pathname).toBe("/api/oauth/usage");
		expect(anthropic[0].headers.get("authorization")).toBe(
			"Bearer login-token",
		);
		expect(anthropic[0].headers.get("x-api-key")).toBeNull();
	},
);

test.skipIf(!hasOpenssl)(
	"the proxy tunnels other hosts without reading them and refuses clients without its credentials",
	async () => {
		const { proxy } = await proxyBetween();
		const echo = createServer((socket) => socket.pipe(socket));
		await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
		stops.push(() => echo.close());
		const echoPort = (echo.address() as { port: number }).port;

		const tunnelled = await new Promise<string>((resolve, reject) => {
			const socket = connect(Number(new URL(proxy.url).port), "127.0.0.1", () =>
				socket.write(
					`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${basic(proxy.url)}\r\n\r\nping`,
				),
			);
			let answer = "";
			socket.on("data", (chunk) => {
				answer += chunk.toString("latin1");
				if (answer.endsWith("ping")) {
					socket.destroy();
					resolve(answer);
				}
			});
			socket.on("error", reject);
		});

		expect(tunnelled).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
		expect(new URL(proxy.url).username).toBe(FORWARD_PROXY_USER);
		expect(
			await rawProxyExchange(
				proxy.url,
				`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: Basic d3Jvbmc6d3Jvbmc=\r\n\r\n`,
			),
		).toStartWith("HTTP/1.1 407 ");
		expect(
			await rawProxyExchange(
				proxy.url,
				`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`,
			),
		).toStartWith("HTTP/1.1 407 ");
		expect(
			await rawProxyExchange(
				proxy.url,
				"GET http://example.com/ HTTP/1.1\r\n\r\n",
			),
		).toStartWith("HTTP/1.1 405 ");
	},
);
