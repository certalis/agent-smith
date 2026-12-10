import { randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	type AddressInfo,
	createConnection,
	createServer,
	type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fetchUpstream,
	forwardedHeaders,
	relayRetryFromEnv,
	relayToPool,
} from "./client-relay";

export const INTERCEPTED_HOST = "api.anthropic.com";
export const FORWARD_PROXY_USER = "agent-smith";
const ANTHROPIC_ORIGIN = `https://${INTERCEPTED_HOST}`;
const POOL_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
const MAX_CONNECT_HEAD_BYTES = 8192;
const LEAF_DAYS = 397;
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
const CONNECT_LINE =
	/^CONNECT ([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):(\d{1,5}) HTTP\/1\.[01]$/;
const OPENSSL_CONFIG = `[req]
distinguished_name = dn
[dn]
[v3_ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical,permitted;DNS:${INTERCEPTED_HOST}
[v3_leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:${INTERCEPTED_HOST}
authorityKeyIdentifier = keyid
subjectKeyIdentifier = hash
`;

export type InterceptionCertificate = {
	caFile: string;
	cert: string;
	key: string;
};

export type ForwardProxyOptions = {
	poolUrl: string;
	deviceKey: string;
	certificate: InterceptionCertificate;
	anthropicOrigin?: string;
};

export type ForwardProxy = { url: string; stop: () => void };

type ConnectRequest = {
	host: string;
	port: number;
	proxyAuthorization?: string;
};

type WebSocketRelay = {
	upstreamUrl: string;
	headers: Record<string, string>;
	protocols: string[];
	upstream?: WebSocket;
	queued: Array<string | Uint8Array<ArrayBuffer>>;
};

function readCertificate(
	dir: string,
	renewAfter = Number.NEGATIVE_INFINITY,
): InterceptionCertificate | undefined {
	try {
		const caFile = join(dir, "ca.pem");
		const cert = readFileSync(join(dir, "leaf.pem"), "utf8");
		const key = readFileSync(join(dir, "leaf.key"), "utf8");
		if (!existsSync(caFile)) return undefined;
		const expiresAt = Date.parse(new X509Certificate(cert).validTo);
		if (expiresAt - RENEW_BEFORE_MS <= renewAfter) return undefined;
		return { caFile, cert, key };
	} catch {
		return undefined;
	}
}

function runOpenssl(dir: string, args: string[]): void {
	let result: ReturnType<typeof Bun.spawnSync>;
	try {
		result = Bun.spawnSync(["openssl", ...args], {
			cwd: dir,
			stdout: "ignore",
			stderr: "pipe",
		});
	} catch {
		throw new Error("Remote Control mode needs openssl on PATH");
	}
	if (!result.success)
		throw new Error(
			`openssl ${args[0]} failed: ${result.stderr?.toString().trim()}`,
		);
}

/** The CA signs this one leaf, then its key is deleted, so it can never vouch for another certificate. */
function generateCertificate(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, "openssl.cnf"), OPENSSL_CONFIG, { mode: 0o600 });
	const newKey = (file: string) =>
		runOpenssl(dir, [
			"ecparam",
			"-name",
			"prime256v1",
			"-genkey",
			"-noout",
			"-out",
			file,
		]);
	newKey("ca.key");
	runOpenssl(dir, [
		"req",
		"-x509",
		"-new",
		"-key",
		"ca.key",
		"-sha256",
		"-days",
		String(LEAF_DAYS + 1),
		"-subj",
		"/CN=Agent Smith Remote Control CA",
		"-config",
		"openssl.cnf",
		"-extensions",
		"v3_ca",
		"-out",
		"ca.pem",
	]);
	newKey("leaf.key");
	runOpenssl(dir, [
		"req",
		"-new",
		"-key",
		"leaf.key",
		"-subj",
		`/CN=${INTERCEPTED_HOST}`,
		"-config",
		"openssl.cnf",
		"-out",
		"leaf.csr",
	]);
	runOpenssl(dir, [
		"x509",
		"-req",
		"-in",
		"leaf.csr",
		"-CA",
		"ca.pem",
		"-CAkey",
		"ca.key",
		"-set_serial",
		`0x${randomBytes(16).toString("hex")}`,
		"-days",
		String(LEAF_DAYS),
		"-sha256",
		"-extfile",
		"openssl.cnf",
		"-extensions",
		"v3_leaf",
		"-out",
		"leaf.pem",
	]);
	for (const file of ["ca.key", "leaf.csr", "openssl.cnf"])
		rmSync(join(dir, file), { force: true });
	for (const file of ["ca.pem", "leaf.pem", "leaf.key"])
		chmodSync(join(dir, file), 0o600);
}

export function ensureInterceptionCertificate(
	dir: string,
	now = Date.now(),
): InterceptionCertificate {
	const current = readCertificate(dir, now);
	if (current) return current;
	const suffix = `${process.pid}-${randomBytes(4).toString("hex")}`;
	const staging = `${dir}.staging-${suffix}`;
	const retired = `${dir}.retired-${suffix}`;
	try {
		generateCertificate(staging);
		if (existsSync(dir)) renameSync(dir, retired);
		renameSync(staging, dir);
	} catch (error) {
		const raced = readCertificate(dir);
		if (raced) return raced;
		throw error;
	} finally {
		rmSync(staging, { force: true, recursive: true });
		rmSync(retired, { force: true, recursive: true });
	}
	const created = readCertificate(dir);
	if (!created)
		throw new Error(
			"Agent Smith could not create its interception certificate",
		);
	return created;
}

export function parseConnectRequest(head: string): ConnectRequest | undefined {
	const [requestLine = "", ...headerLines] = head.split("\r\n");
	const match = CONNECT_LINE.exec(requestLine);
	if (!match) return undefined;
	const port = Number(match[2]);
	if (port < 1 || port > 65535) return undefined;
	const authorization = headerLines
		.map((line) => line.split(/:(.*)/s, 2))
		.find(([name]) => name?.trim().toLowerCase() === "proxy-authorization");
	return {
		host: match[1].replace(/^\[|\]$/g, ""),
		port,
		...(authorization?.[1] && {
			proxyAuthorization: authorization[1].trim(),
		}),
	};
}

function sameSecret(actual: string | undefined, expected: string): boolean {
	if (actual === undefined) return false;
	const a = Buffer.from(actual);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

function poolHeaders(original: Headers, deviceKey: string): Headers {
	const headers = forwardedHeaders(original);
	headers.delete("authorization");
	headers.set("x-api-key", deviceKey);
	return headers;
}

async function passThrough(req: Request, target: string): Promise<Response> {
	const hasBody = req.method !== "GET" && req.method !== "HEAD";
	return fetchUpstream(
		target,
		{
			method: req.method,
			headers: forwardedHeaders(req.headers),
			body: hasBody ? await req.arrayBuffer() : undefined,
			signal: req.signal,
		},
		"Agent Smith proxy could not reach Anthropic",
	);
}

function webSocketRelay(req: Request, upstreamUrl: string): WebSocketRelay {
	const headers = forwardedHeaders(req.headers);
	for (const name of [...headers.keys()])
		if (name.startsWith("sec-websocket-") || name === "upgrade")
			headers.delete(name);
	const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
		.split(",")
		.map((protocol) => protocol.trim())
		.filter(Boolean);
	return {
		upstreamUrl,
		headers: Object.fromEntries(headers),
		protocols,
		queued: [],
	};
}

const closeCode = (code: number) =>
	code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code)
		? code
		: 1000;

function refuse(client: Socket, status: string, extra = ""): void {
	client.end(`HTTP/1.1 ${status}\r\n${extra}Connection: close\r\n\r\n`);
}

/**
 * An HTTPS proxy for one Claude Code session that keeps ANTHROPIC_BASE_URL at
 * api.anthropic.com, so Remote Control stays available: it decrypts only
 * api.anthropic.com, sends the Messages API to the pool and every other path to
 * Anthropic unchanged, and tunnels every other host without decrypting it.
 */
export async function startForwardProxy(
	options: ForwardProxyOptions,
): Promise<ForwardProxy> {
	const token = randomBytes(24).toString("hex");
	const expectedAuthorization = `Basic ${Buffer.from(`${FORWARD_PROXY_USER}:${token}`).toString("base64")}`;
	const anthropic = (options.anthropicOrigin ?? ANTHROPIC_ORIGIN).replace(
		/\/+$/,
		"",
	);
	const pool = options.poolUrl.replace(/\/+$/, "");
	const retry = relayRetryFromEnv();
	// A loopback port would let any local user spend the device key without the proxy password.
	const socketDir = mkdtempSync(join(tmpdir(), "agent-smith-proxy-"));
	const interceptSocket = join(socketDir, "tls.sock");
	const intercept = Bun.serve<WebSocketRelay, never>({
		unix: interceptSocket,
		idleTimeout: 0,
		tls: { cert: options.certificate.cert, key: options.certificate.key },
		fetch(req, server) {
			const url = new URL(req.url);
			const path = `${url.pathname}${url.search}`;
			if (POOL_PATHS.has(url.pathname))
				return relayToPool(
					req,
					`${pool}${path}`,
					poolHeaders(req.headers, options.deviceKey),
					{ retry },
				);
			if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
				const relay = webSocketRelay(
					req,
					`${anthropic.replace(/^http/, "ws")}${path}`,
				);
				if (server.upgrade(req, { data: relay })) return undefined;
				return new Response("WebSocket upgrade failed", { status: 400 });
			}
			return passThrough(req, `${anthropic}${path}`);
		},
		websocket: {
			open(ws) {
				const upstream = new (
					WebSocket as unknown as new (
						url: string,
						options: Bun.WebSocketOptions,
					) => WebSocket
				)(ws.data.upstreamUrl, {
					headers: ws.data.headers,
					protocols: ws.data.protocols,
				});
				upstream.binaryType = "arraybuffer";
				ws.data.upstream = upstream;
				upstream.onopen = () => {
					for (const message of ws.data.queued.splice(0))
						upstream.send(message);
				};
				upstream.onmessage = (event) =>
					ws.send(
						typeof event.data === "string"
							? event.data
							: new Uint8Array(event.data as ArrayBuffer),
					);
				upstream.onclose = (event) =>
					ws.close(closeCode(event.code), event.reason);
				upstream.onerror = () => ws.close(1011, "upstream error");
			},
			message(ws, message) {
				const payload =
					typeof message === "string" ? message : new Uint8Array(message);
				const upstream = ws.data.upstream;
				if (upstream?.readyState === WebSocket.OPEN) upstream.send(payload);
				else ws.data.queued.push(payload);
			},
			close(ws, code, reason) {
				ws.data.upstream?.close(closeCode(code), reason);
			},
		},
	});
	const sockets = new Set<Socket>();
	const front = createServer((client) => {
		sockets.add(client);
		client.on("close", () => sockets.delete(client));
		client.on("error", () => client.destroy());
		let head = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			head = Buffer.concat([head, chunk]);
			const end = head.indexOf("\r\n\r\n");
			if (end === -1) {
				if (head.length > MAX_CONNECT_HEAD_BYTES)
					refuse(client, "431 Request Header Fields Too Large");
				return;
			}
			client.off("data", onData);
			client.pause();
			const request = parseConnectRequest(
				head.subarray(0, end).toString("latin1"),
			);
			const rest = head.subarray(end + 4);
			if (!request) return refuse(client, "405 Method Not Allowed");
			if (!sameSecret(request.proxyAuthorization, expectedAuthorization))
				return refuse(
					client,
					"407 Proxy Authentication Required",
					'Proxy-Authenticate: Basic realm="agent-smith"\r\n',
				);
			const intercepted =
				request.host.toLowerCase() === INTERCEPTED_HOST && request.port === 443;
			const upstream = createConnection(
				intercepted
					? { path: interceptSocket }
					: { host: request.host, port: request.port },
			);
			sockets.add(upstream);
			let connected = false;
			upstream.on("close", () => {
				sockets.delete(upstream);
				if (connected) client.destroy();
			});
			upstream.on("error", () => {
				if (connected) client.destroy();
				else refuse(client, "502 Bad Gateway");
			});
			client.on("close", () => upstream.destroy());
			upstream.on("connect", () => {
				connected = true;
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (rest.length > 0) upstream.write(rest);
				client.pipe(upstream);
				upstream.pipe(client);
				client.resume();
			});
		};
		client.on("data", onData);
	});
	await new Promise<void>((resolve, reject) => {
		front.once("error", reject);
		front.listen(0, "127.0.0.1", () => resolve());
	});
	const { port } = front.address() as AddressInfo;
	return {
		url: `http://${FORWARD_PROXY_USER}:${token}@127.0.0.1:${port}`,
		stop: () => {
			front.close();
			for (const socket of sockets) socket.destroy();
			intercept.stop(true);
			rmSync(socketDir, { force: true, recursive: true });
		},
	};
}
