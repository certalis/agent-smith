# One shared pool over authenticated HTTPS

Use this deployment when a managed host supports HTTPS but cannot run a VPN.
The HTTPS address is publicly reachable. Inference requires an authorized
device key; management and provider credentials stay on the server. This is an
authenticated public entrance. It does not create a private network.

## Standalone Render web service

Deploy this repository as a **web service**, with one instance and a persistent
disk mounted at `/var/data`. Build with `bun install --frozen-lockfile && bun run build`
and start with `bun run start:https`. Both Node.js 20+ and Bun are required.
Set the HTTP health-check path to `/readyz`; this returns readiness only, not
account or pool information. Do not use the raw `bun run start` as public ingress.

The launcher runs a Node HTTP entrance behind Render's HTTPS termination and
one supervised Bun pool. It stops accepting public traffic if the pool exits.
Deployments can still interrupt active streams; use the bounded drain procedure
below to reduce interruptions. Deploying a separate agents service no longer
restarts this pool. Keep one replica: SQLite and OAuth
refresh state are not shared across replicas.

| Setting | Value or default |
| --- | --- |
| `PORT` | Render's public listener, normally `10000` |
| `AGENT_SMITH_PUBLIC_ORIGIN` | Exact HTTPS origin, e.g. `https://pool.example.com`; defaults to `RENDER_EXTERNAL_URL` on Render |
| `AGENT_SMITH_STATE_DIR` | `/var/data/agent-smith/state`, directory mode `0700` |
| `AGENT_SMITH_KEYS_FILE` | `/var/data/agent-smith/keys.json`, regular file mode `0600` |
| `AGENT_SMITH_POOL_PORT` | `8081`, distinct from the public port |
| `AGENT_SMITH_POOL_HOST` | `127.0.0.1`; use `0.0.0.0` only when a trusted private network needs this secondary port |
| `AGENT_SMITH_ENROLLMENT_ORIGIN` | Unset (sign-in off); set to the same exact public HTTPS origin to enable the existing seat enrollment flow |
| `AGENT_SMITH_POOL_DASHBOARD` | Unset (dashboard off); `1` serves the dashboard on the private pool port to callers on the host's loopback, see below |

### Private dashboard over SSH

With `AGENT_SMITH_POOL_DASHBOARD=1`, the private pool serves the dashboard and
trusts loopback callers without a key. The public entrance still returns 404
for it: it reaches the pool only through the Unix socket and marks every request
as forwarded, so loopback TCP means a shell on the host. Anyone who can SSH into
the service can already read the keys file, so the flag grants them no new
access. Management writes still require the admin key, which the dashboard asks
for in its unlock dialog. Open a tunnel and browse `http://localhost:18081`:

```bash
ssh -N -L 18081:127.0.0.1:8081 <service>@ssh.<region>.render.com
```

Unset the variable and redeploy to close it.

For [opt-in seat enrollment](api-http.md#private-claude-seat-enrollment-opt-in),
share `https://pool.example.com/pool-enroll`, not the proxy homepage. The
standalone entrance forwards only that page and its seven exact POST actions to
the same pool. The email allowlist accepts addresses or exact-domain rules such
as `*@example.test`; the provider must still prove the exact entered email. The flow
grants neither a device key nor management access. Browser cookies and
`Set-Cookie` are forwarded only on these enrollment routes, never inference.
Reopening the link in the same browser restores sign-in progress until the step
expires or the pool restarts. Reconnect refreshes the saved identity rather than
adding a duplicate, and does not override manual pauses or exclusions.
The homepage remains 404.

Provision the keys file on the server with two different random values of at
least 32 printable ASCII characters, under `adminKey` and `proxyKey`. Alternatively,
provide both `AGENT_SMITH_ADMIN_KEY` and `AGENT_SMITH_PROXY_KEY` in the service's secret
environment. Never commit keys. Existing state files must be owner-only regular
files, owned by the service user or readable root-owned files. The launcher
refuses loose permissions and symlinked files rather than migrating them.

Within the state directory, the defaults are `config.json`, `pool.db`,
`clients.json` and the private `control.sock`. Optional absolute overrides are
`AGENT_SMITH_CONFIG_PATH`, `AGENT_SMITH_DB_PATH` and `AGENT_SMITH_CLIENT_KEYS_FILE`.
Provision the normal server configuration and device registry before enabling
traffic. No provider account is automatically enrolled or copied to a client.

A small paid instance with 512 MB RAM is a starting point for a PoC, not a
15–25-agent capacity guarantee. Measure memory, CPU, queueing and active streams
under the actual workload before choosing production capacity.

On Render, only the primary listener receives public traffic. A separate
secondary port can be reached over the [private network](https://render.com/docs/private-network).
An agents scheduler that needs `/api/pool-status` must use that private origin
and the forwarding key. Device keys deliberately cannot read this endpoint; the
caller read sends one in `x-agent-smith-device-key` only to name the caller.
Never publish the private listener or give agents the administrator key.

### Deploy with less interruption

Use the private administrator connection, never the public HTTPS URL or a
teammate's proxy/device key. Build/check the release before pausing work.

1. Start the pause with `POST /api/drain`. This rejects new inference on both
   private listeners, including requests forwarded by the public entrance,
   with 503 and `Retry-After: 30`. It leaves active responses untouched.
2. Poll `GET /api/drain` until both `activeRequests` and `activeWebSockets`
   are zero. Renew with POST before the two-minute lease expires, and impose
   an operator-side wait limit. If work does not finish in that limit, cancel
   with DELETE and postpone the deploy rather than cutting it off silently.
3. Keep the lease valid until the old process shuts down. If deployment is
   cancelled or fails while the old process remains alive, DELETE resumes it;
   lease expiry also resumes it if the operator disappears. A new process
   starts unpaused and uses the same one persistent database.

On shutdown the pool allows up to 25 seconds for active requests to finish;
the standalone supervisor bounds the whole shutdown to 28 seconds. Remaining
connections are forcibly closed at the deadline. This is not blue/green or a
promise of uninterrupted streams. Clients still control their own retries;
an interactive chat that already stopped may need `continue`.

Render disk-backed services stop the old instance before starting the new one,
so a brief outage remains. Their shutdown grace cannot be extended; see
[Render's disk limitations](https://render.com/docs/disks#disk-limitations-and-considerations).
Do not run two pool processes against the SQLite disk to avoid that gap.

**First rollout:** an older running binary has neither these control routes nor
the new shutdown behavior. Publishing this code cannot change that process in
place. Use a quiet window for the first installation; subsequent rollouts can
use the full drain procedure. An ordinary automatic deploy does not call the
pre-deploy API for you: integrate this procedure into the release operator's
workflow rather than assuming SIGTERM alone waits indefinitely.

## Pool and device setup

Keep one Agent Smith pool process, one normal config and one SQLite database on a
persistent local disk. Start it on loopback with `AGENT_SMITH_TRUST_LOOPBACK=false` and
an `additionalUnixSocket` inside its protected state directory. Keep the server's
`AGENT_SMITH_PROXY_KEY` and distinct `AGENT_SMITH_ADMIN_KEY` private to the host.

## Authorize devices

Give each laptop its own random key (at least 32 printable ASCII characters).
Put the raw key only in that laptop's mode-600 `client.proxy_key_file`.
On the server, set `AGENT_SMITH_CLIENT_KEYS_FILE` to an absolute mode-600 JSON file owned
by the pool process or root. Its values are SHA-256 hex digests of the raw keys,
without a trailing newline:

```json
{
  "laptop-01": "<64 lowercase hex characters>",
  "laptop-02": "<a different SHA-256 digest>"
}
```

Names contain letters, digits, `_` or `-`, up to 64 characters. The registry
holds at most 128 devices and 32 KiB. Missing, invalid, symlinked or loosely
permissioned files deny device access. No raw device key enters the registry.
Write updates atomically in the same protected directory. Every request reloads
the file: deleting a device entry revokes new requests immediately, without
restarting the pool. It does not cancel requests already in flight.

Device keys allow only health, Messages, token counting and Responses. They
cannot read management data or change accounts. A protected server-side policy
may use the registered device name to apply a caller-specific weekly seat
ceiling; it does not expose a per-device budget, usage attribution or a way for
the device to choose its own identity.

## Attach the narrow HTTPS entrance to an existing service

The npm package exports a Node-compatible handler for an existing HTTP server.
Render or another HTTPS ingress terminates TLS; the handler forwards exact
inference paths to the protected pool socket and maps `GET /pool-health` to
the pool's authenticated health route:

```js
import { createProxyEdgeHandler } from "@certalis/agent-smith/edge";

const handlePool = createProxyEdgeHandler({
  origin: "https://agents.example.com",
  socketPath: "/var/lib/agent-smith/control.sock",
  // Optional: enable only after configuring enrollment in the private pool.
  // enrollmentOrigin: "https://agents.example.com",
});
```

Route `/v1/` and `/pool-health` requests from the host's HTTP server to this
handler. It returns 404 for every path or method it does not explicitly allow,
including `/v1/oauth/token` and encoded traversal. Messages and token counting
also accept the SDK's exact `?beta=true` query; other queries are refused. Never forward
`/api`, `/oauth`, the dashboard or the raw Unix socket. The existing host may
keep its own health, webhook and separately secured enrollment routes.
To forward the pool's enrollment too, pass `enrollmentOrigin` equal to `origin`,
set `AGENT_SMITH_ENROLLMENT_ORIGIN` on the pool, and route `/pool-enroll` and
`/pool-enroll/` actions to this handler. All other methods, subpaths and queries
remain refused. Enrollment POSTs require the exact Origin and are capped at
8 KiB; page security headers are preserved. This opt-in does not expose `/api`.

The handler checks the exact Host and any Origin, strips cookies and forwarded
headers, requires authentication, caps request bytes, preserves body bytes and
streams responses with backpressure. Headers reach the private pool before
upload data, so unknown device keys can be rejected without waiting for a body.
The handler allows at most 128 active private requests; further requests receive
503 without opening a private connection, marked with
`x-agent-smith-retry-after` so the client relay waits 1, then 10, then
30 seconds by `x-stainless-retry-count` before it resends
([waiting out a busy pool](#waiting-out-a-busy-pool)). Set
`maxConcurrentRequests` to change this per-handler bound; it is not a
per-device quota.
Client disconnection or the edge deadline cancels the provider fetch, including
background response consumption. Requests end after five minutes by default;
set `timeoutMs` or `maxBodyBytes` explicitly if the deployment needs different
bounds. Redirects are refused.
WebSocket upgrades are unsupported at this entrance; the shipped Codex wrapper
uses HTTP Responses. Admin access continues through the private socket.

The host process must be allowed to open that socket, but agent job users must
not be able to replace it or traverse its parent. Do not replace the Unix socket
with an unverified loopback TCP connection: another local user could capture
credentials after a pool crash.

### Compressed request bodies

A managed host's web firewall may read request bodies and block those that look
like shell injection. Render's does: a conversation that quotes `; curl -L`
gets a 403 page from the edge, never reaching the pool. Clients resend the whole
conversation each turn, so once such text sits in its first ~128 KiB, every
later request of that session is blocked.

The firewall does not inflate compressed bodies, so the client sends them gzip:
with an `https://` origin, each `claude` or `codex` launch starts a relay on a
random loopback port for that session only. It gzips each request body, adds
`content-encoding: gzip`, forwards to the origin and streams the reply back
unchanged; it stops when the client exits. An `http://` origin (an SSH tunnel,
a local pool) is used directly.

The edge accepts `content-encoding: gzip` on inference routes and inflates the
body before the private socket, so the pool never sees an encoding. Any other
encoding gets 415, as does any encoding on enrollment routes; a corrupt gzip
stream gets 400. `maxBodyBytes` caps the inflated bytes, so a small compressed
body cannot expand past the limit. Deploy an edge with this support before
releasing clients that compress.

### Waiting out a busy pool

The pool marks a refusal that a wait clears (seats cooling after a rate limit,
a message thread waiting for its own seat, a full admission queue, a deploy
drain) with `x-agent-smith-retry-after: <seconds>` beside the standard
`Retry-After`; the [list](load-balancing.md#refusals-a-wait-clears) says which
refusals carry it. The edge forwards that header, and marks its own 503 when it
already carries `maxConcurrentRequests` requests. Only a refusal where every
seat the caller may use is quota- or night-blocked stays unmarked, and its body
says which: the pool's quota, the device's weekly ceiling or its night pacing. Every client relay reads it: the per-session
relay, the [Remote Control](#remote-control-mode) proxy and the headless relay
below. A marked refusal always arrives before any answer byte, so the relay
drops it, waits the marked seconds plus up to 10% jitter, and resends the same
buffered request, adding one to `x-stainless-retry-count` each time so the
pool's admission delay grows.

The relay also waits out a pool that is restarting. While a deploy or config
change restarts the single instance, Render's proxy answers 502 within
milliseconds, and the edge answers 502 when its private transport fails. So an
unmarked 502, 503 or 504, or a connection that fails before any response
header, gets the same buffered request resent after 0.5 s, then 1, 2, 4, 8 and
at most 10 s, each plus up to 10% jitter, for up to 4 minutes from the first
such failure in a row; `x-stainless-retry-count` stays as the session sent it.
The pool's own unmarked 503s are JSON and
[final](load-balancing.md#refusals-a-wait-clears), such as `No eligible account
available for this provider`, so they reach the session at once.

The session sees only the final answer: a success, an unmarked error, the last
marked refusal once the next wait would pass the budget of 30 minutes per
request (`AGENT_SMITH_RELAY_RETRY_BUDGET_SECONDS` changes it), or the last
gateway failure (a 502 when the pool never answered) once the next wait would
pass 4 minutes or that budget. A response whose headers reached the session is
never resent. A session that disconnects stops the wait at once. Claude Code's
own request timeout (`API_TIMEOUT_MS`) can end a longer wait first.

Each wait is logged as `Pool refused POST <path> with <status> for now;
resending in <n>s`, or for a restart `Pool answered POST <path> with <status>,
likely restarting; …` and `Pool unreachable for POST <path> (<reason>), likely
restarting; …`: in a wrapped session to `agent-smith-logs/app.log` in the
system temporary directory (and the terminal with `AGENT_SMITH_DEBUG=1`), so
the session's screen stays clean; by the headless relay to standard output.

A host whose Claude Code sessions run without the wrapper or a terminal, such
as an agents service that sets `ANTHROPIC_BASE_URL` itself, runs one relay for
all its sessions:

```bash
agent-smith relay http://pool.internal:8080 --port 18080
ANTHROPIC_BASE_URL=http://127.0.0.1:18080/v1/pool/anthropic-messages \
  ANTHROPIC_API_KEY="$DEVICE_KEY" claude -p "..."
```

It listens on loopback only, on `--port` or a random port it prints, and
forwards every path unchanged to the origin. It gzips bodies only for an
`https://` origin, since only the edge inflates them. It holds no key: each
session keeps sending its own device key, so the pool still names each caller,
and a local user who reaches the port still needs a key to spend anything.
It runs until stopped.

The pool's marker and the client's retries ship separately: deploy the pool
(and its edge) first, then publish the client. Either side alone behaves as
before: an older pool sends no marker, and an older client passes marked
refusals to the session unread. Waiting out a restart needs nothing from the
pool: publishing the client is enough.

## Configure and prove

Use the shipped [HTTPS client config](../examples/config/https-client.json).
Edit its origin and key-file path, then run `agent-smith client on`. Routing is
off by default. `agent-smith client off` restores ordinary local Claude Code/Codex;
`agent-smith client status` reports the switch. Launchers read the current config
at each start, so later switches and origin edits need no reinstallation. Open a
new terminal after first setup; restart/resume existing sessions after switching.
Clients keep no provider token, pool database or local refresher. The server's
existing agent jobs can keep using their private forwarding key and local route.

By default the Claude wrapper clears `ANTHROPIC_AUTH_TOKEN` and supplies only the
device key as `ANTHROPIC_API_KEY`. The key authenticates to Agent Smith, not Anthropic.
Claude may describe this gateway mode as API usage billing; the server's selected
provider/account determines the actual upstream authentication and billing.
An enabled wrapper uses the pool directly, not the local account first.

Claude.ai cloud connectors and Claude in Chrome are separate features: Claude Code
does not load them while an API key is active, even if a personal login is saved. See
[Claude's connector authentication rules](https://code.claude.com/docs/en/mcp#use-mcp-servers-from-claudeai)
and [Chrome's](https://code.claude.com/docs/en/chrome).
With `client.keep_claude_login: true`, the wrapper unsets `ANTHROPIC_API_KEY` and
sends the device key as an `x-api-key` header instead, so the saved personal
login stays active and both features load. That login's token then reaches this
server with every request; every provider deletes the caller's `authorization`
and `x-api-key` before adding the pooled account's credential, so it is never
forwarded upstream. Without that flag, no personal login reaches the server.
Separately configured MCP servers are not disabled by this wrapper,
but any tool results included in model context still pass through the pool.
Conversation affinity is not an owner-only privacy guarantee: failover can move
context to another eligible seat. Do not assume only the tool's own HTTP call
needs protection; later model requests may contain the same tool results.

Before rollout, prove both callers reach authenticated health and make one
approved inference request through the same pool. Public requests with no key,
unknown keys and deleted device keys must receive 401. Management and OAuth
paths must receive 404 at the edge, including with a valid device key. Confirm
streaming and that the configured database path and account state remain single.

### Remote Control mode

Claude Code offers Remote Control (the session in the Claude apps) only when
`ANTHROPIC_BASE_URL` is unset or exactly `https://api.anthropic.com`, so a
pool session would never show up there. Unless `client.remote_control` is
`false`, the launcher leaves it unset and starts a proxy for that one session
instead:

- `HTTPS_PROXY` points Claude Code at a loopback proxy that needs a random
  per-session password, and `NODE_EXTRA_CA_CERTS` makes it trust a local CA.
- The proxy decrypts only `api.anthropic.com`. `/v1/messages` and
  `/v1/messages/count_tokens` go to the pool with the device key and a gzip
  body; the login token is removed. Every other path (Remote Control, usage,
  account) goes to Anthropic unchanged, on the saved claude.ai login.
- Every other host is tunnelled without being decrypted.

The CA lives in `remote-control/` next to the config. A name constraint limits
it to `api.anthropic.com`, and its signing key is deleted once it has signed
the one leaf certificate, so it cannot vouch for anything else. The leaf is
renewed 30 days before it expires.

Bash commands run without the proxy settings (a `SessionStart` hook unsets
them), so a dev server started from Bash keeps working after the session ends.
Hooks and MCP servers keep them and tunnel their HTTPS while the session runs. A
session started from inside one does not chain through the outer proxy. The
claude.ai login decides Remote Control, `/usage` and plan features, while the
pool's seat serves the turns.
