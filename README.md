# agent-smith

**A proof-of-concept proxy and provider pool for Claude Code and Codex.**

> [!WARNING]
> **This is a proof of concept for ideation, not a product.** It exists to
> explore an idea and start conversations.
>
> - **No warranty, no support, no stability.** It may change or disappear at any
>   time.
> - **Subscription sign-ins are off by default.** Anthropic's and OpenAI's terms
>   restrict using Claude or ChatGPT plan credentials through a tool like this:
>   read [Subscription sign-ins and provider terms](#subscription-sign-ins-and-provider-terms)
>   before enabling one. You alone are responsible for complying with your
>   providers' terms.
> - Not affiliated with, endorsed by or sponsored by Anthropic or OpenAI.

Claude Code and Codex keep talking their own protocol. agent-smith sits between
them and the provider: it chooses a provider from the pool you configure, then
an account inside that provider, watches the quota each provider reports, and
may try another account from that same provider. It never silently moves a
request to another provider.

## How it works

- **A pool of providers per client protocol.** Claude Code speaks
  `anthropic-messages`; Codex speaks `openai-responses`. Each protocol gets an
  ordered list of providers.
- **Each provider is a built-in strategy** (`anthropic-api`,
  `model-studio-anthropic-api`, `kimi-code-anthropic-api`,
  `google-gemini-api`, `openai-api`, `claude-code`, `codex`). It knows how to authenticate,
  how to read its quota signals, and how to choose between its own accounts.
- **Each provider holds its accounts**: API keys, or subscription sign-ins once
  you enable them.

The default is no cross-protocol translation. `google-gemini-api` is the first
explicit adapter: it accepts the canonical Anthropic Messages client wire and
converts supported requests/responses at the selected Google provider edge.

## Install

You need [Bun](https://bun.sh) 1.2.8 or newer on your `PATH` and a macOS or Linux
shell.

```bash
bun add -g @certalis/agent-smith   # or: npm install -g @certalis/agent-smith
agent-smith
```

Or run it once without installing: `bunx @certalis/agent-smith`. To work from
source, clone this repository, then run `bun install && bun run agent-smith`.

A host that supervises agent-smith itself can start the server in its own Bun
process, without the dashboard and with a private Unix socket beside the TCP port:

```js
import startServer from "@certalis/agent-smith/server";

startServer({
  port: 8081,
  withDashboard: false,
  additionalUnixSocket: "/absolute/path/control.sock",
});
```

## Quick start: Claude Code with an Anthropic API key

1. Create the config file (see [Configuration](#configuration)) with a pool for
   Claude Code's protocol:

   ```json
   {
     "routing": {
       "routes": {
         "anthropic-messages": [
           "anthropic"
         ]
       }
     }
   }
   ```

2. Run `agent-smith`. The terminal screen, **Local Pool**, opens; keep it
   running while you use the pool.
3. Press `a`, name the account, and add your Anthropic API key. From a script:
   `agent-smith --add-account work --provider anthropic`.
4. Press `e` and confirm **Enable local client routing**. agent-smith writes small
   wrappers in its own config directory and adds one marked `PATH` entry to your
   shell profile; your real `claude` and `codex` programs are untouched.
5. Open a **new terminal** and run `claude` as usual. Press `e` again to remove
   the wrappers and the `PATH` entry.

Codex works the same way with an OpenAI API key and an `openai-responses` pool.

## Connect an authorized caller to a shared pool

The agents service and laptops can use one server-side pool through the
[authenticated HTTPS entrance](docs/https-edge.md) on managed HTTP hosts such as
Render. HTTPS needs no VPN: use the shipped standalone launcher or let an existing web service forward
only inference to the pool's private socket. Each device has its own revocable
key; provider tokens and the single database stay on the server.

Device keys allow independent revocation and cannot read management data. A
server-side policy may give a registered device name a lower weekly seat ceiling
than the default; this filters account eligibility only and does not create a
per-client budget or usage meter. The owner can also grant a named unattended
device forward-only provider fallback; every other caller still stays on its
selected provider.

Seat owners join through the server's optional `/pool-enroll` page, not its
proxy homepage. Allow individual addresses or an exact domain (`*@example.test`)
in [`enrollment_emails`](docs/configuration.md), then enable the sign-in flow with
`AGENT_SMITH_ENROLLMENT_ORIGIN` as described in the
[HTTPS deployment guide](docs/https-edge.md#standalone-render-web-service).

Copy [`https-client.json`](examples/config/https-client.json) into your private
Agent Smith config. Put the device key in the owner-only file named by
`proxy_key_file`, not in the JSON or a shell profile. `base_url` is the endpoint
visible to your machine, not a second pool. The key can spend from the pool, but
cannot administer it. Remote client routing is off by default.

An SSH tunnel remains an option for development. Use
[`team-client.json`](examples/config/team-client.json) and forward its local port
to the private server:

```bash
ssh -N -L 18181:127.0.0.1:8080 agent-smith-pool
```

Then turn on shared-pool use with the shipped command:

```bash
agent-smith client on
```

Open a new terminal and use `claude` or `codex` normally. The wrappers only add
their own marked `PATH` entry; they do not replace the real binaries. With an
`https://` origin, each session also runs a loopback relay that gzips request
bodies so the host's firewall cannot block conversations that quote shell
commands ([details](docs/https-edge.md#compressed-request-bodies)), and waits
out the pool's brief refusals and restarts (seats cooling, a full admission queue, a deploy)
instead of failing the turn ([details](docs/https-edge.md#waiting-out-a-busy-pool)).
A host whose sessions run without a terminal starts the same relay with
`agent-smith relay <pool-origin> [--port <number>]`. The
forwarding key is for inference, not dashboard or management access.

Claude sends one device credential in the API-key header to the gateway; it is
not an Anthropic Console key. Claude in Chrome and claude.ai cloud connectors are not available by default in this
mode; `client.keep_claude_login` keeps them on. See the
[client behavior and limits](docs/https-edge.md#configure-and-prove).
Pool sessions stay available in Remote Control (the Claude apps) unless
`client.remote_control` is `false`
([how it works](docs/https-edge.md#remote-control-mode)).

Use `agent-smith client off` to use ordinary local Claude Code/Codex again;
`agent-smith client status` shows the switch and launcher setup. Add `--raw` for
JSON instead of readable text. These commands work outside any repository.

The first `on` installs the launchers (or updates previously generated ones).
Later switches change only `client.enabled`: each new client process reads the
current origin, key-file path and flag. Off keeps the launchers installed, reads
no forwarding key and delegates to the native client without changing its login.
Restart/resume existing sessions after switching. No proxy restart is needed.
`install-client` remains the explicit setup/removal command; it is not needed
between on/off switches.

## Configuration

The config file is JSON, read at startup from:

- `~/.config/agent-smith/agent-smith.json` (or `$XDG_CONFIG_HOME/agent-smith/agent-smith.json`)
  on macOS and Linux,
- or the path in `AGENT_SMITH_CONFIG_PATH`.

Pool and Router management API updates apply live. Restart after hand-editing the configuration file.
On first start, Agent Smith automatically rewrites supported old configs and
keeps a private `<config-path>.backup` (or a timestamped backup if one already
differs). See the [migration and rollback guide](docs/configuration.md#migration-and-rollback).

| Key | What it does |
|---|---|
| `providers.<name>.enabled` | Turns a provider's routes on or off. By default `anthropic` and `openai` are on, and `claude-code` and `codex` are off. |
| `providers.<name>.strategy` | The built-in strategy: `anthropic-api`, `model-studio-anthropic-api`, `kimi-code-anthropic-api`, `google-gemini-api`, `openai-api`, `claude-code` or `codex`. Required for a provider name you add yourself. |
| `providers.<name>.base_url` | The upstream URL, for an endpoint compatible with one of the strategies. |
| `providers.<name>.models` | The models a provider serves, as `"client model": "provider model"`. A trailing `*` matches a prefix. Without it, the provider serves every model name unchanged. |
| `routing.routes.<protocol>` | The ordered providers for `anthropic-messages` or `openai-responses`. Clients reach it at `/v1/pool/<protocol>/*`, and the local wrappers use it automatically. |
| `client` | This machine's shared-pool switch, origin and forwarding-key file. Use `agent-smith client on`, `off` or `status`; it does not define providers or a separate pool. |
| `providers.<name>.pool` | Membership, usage caps and admission for that provider’s subscription pool. See the [configuration guide](docs/configuration.md#provider-pools). |
| `alerts` | A Slack webhook or bot token and/or an email address that hear when a seat spends extra usage and when every account is full. A filled value turns its channel on. See [Alerts](docs/configuration.md#alerts). |
| `providers.<name>.pool.block_when_all_full` | `true` by default: when every account is full, every request is refused until the soonest reset, so none spends extra usage. |

To use capacity before renewal, enable `providers.<name>.pool.prefer_expiring_quota`:
new pinned chats may favor a fresh quota window close to its reset. Existing
chats and hard caps stay unchanged; this option is off by default. See
[load balancing](docs/load-balancing.md#provider-pools-opt-in).

For direct Codex subscription accounts, the private dashboard's **Accounts →
Usage resets** lists available reset grants and their expiration. Using one
requires administrator access and an explicit confirmation. No reset is used
automatically and no paid credits are bought. See the
[manual reset API](docs/api-http.md#manual-codex-usage-resets-private-administrator-only).

Every key, the environment variables and the HTTP API are in the
[configuration guide](docs/configuration.md).

### Examples

Each example is a complete config file, also in [`examples/config/`](examples/config/).

**Claude Code with an Anthropic API key**
([`anthropic-api-key.json`](examples/config/anthropic-api-key.json)):

```json
{
  "routing": {
    "routes": {
      "anthropic-messages": [
        "anthropic"
      ]
    }
  }
}
```

**Codex with an OpenAI API key**
([`openai-api-key.json`](examples/config/openai-api-key.json)):

```json
{
  "routing": {
    "routes": {
      "openai-responses": [
        "openai"
      ]
    }
  }
}
```

**Claude-compatible Gemini Developer API**
([`google-gemini-anthropic-messages.json`](examples/config/google-gemini-anthropic-messages.json)).
The configured client model maps to Gemini's native model name; add a Gemini
Developer API key to the `gemini` account after starting Agent Smith.

```json
{
  "providers": {
    "gemini": {
      "strategy": "google-gemini-api",
      "models": {
        "claude-sonnet-*": "gemini-2.5-flash"
      }
    }
  },
  "routing": {
    "routes": {
      "anthropic-messages": [
        "gemini"
      ]
    }
  }
}
```

**An Anthropic-compatible endpoint as fallback**
([`compatible-endpoint-fallback.json`](examples/config/compatible-endpoint-fallback.json)).
Requests go to Anthropic first. A wrapped Claude Code session can choose `acme`
after Anthropic reports a capacity block; that choice sends Sonnet as
`acme-large`. Unattended callers receive Anthropic's capacity response and are
never moved to `acme` automatically. `acme` serves no other model.

```json
{
  "providers": {
    "acme": {
      "enabled": true,
      "strategy": "anthropic-api",
      "base_url": "https://api.acme.example",
      "models": {
        "claude-sonnet-*": "acme-large"
      }
    }
  },
  "routing": {
    "routes": {
      "anthropic-messages": [
        "anthropic",
        "acme"
      ]
    }
  }
}
```

**A laptop using a private shared pool**
([`team-client.json`](examples/config/team-client.json)). The example uses an
SSH-local port; use the direct private origin instead on a host that can reach
the pool without SSH.

```json
{
  "client": {
    "enabled": false,
    "base_url": "http://127.0.0.1:18181",
    "proxy_key_file": "~/.config/agent-smith/team-pool.key"
  }
}
```

The Claude Code and Codex subscription examples are in
[Subscription sign-ins and provider terms](#subscription-sign-ins-and-provider-terms).

## How usage is watched

Each provider reads its own quota signals from the responses it gets:

- **Subscription providers** read the 5-hour and weekly windows.
- **API-key providers** read the provider's rate-limit headers and its 429
  answers.

The Local Pool screen and the dashboard show the latest values. A new account
shows `limits not observed yet` until a response carries quota headers;
agent-smith never invents a zero limit. Several API keys from one organisation
share that organisation's limits, so adding them adds no capacity.

## How failover works

- **Inside a provider**, an account at its quota threshold is skipped. A
  server error before any output may take one hop to another eligible account.
- **Across providers**, an ordinary request never moves automatically. A person
  in a wrapped Claude Code session must choose a provider, or a named unattended
  device must have the private ordered-fallback policy. A change loses the
  prompt cache and can change model behaviour and cost.
- A per-minute rate limit never moves a request to another provider, and
  nothing moves once output has started reaching the client.
- A conversation stays on its account while that account is eligible. Moving
  provider loses the prompt cache and can change model behaviour and cost.
- If no provider in the pool serves the requested model, agent-smith returns
  `400`; its current error text refers to `provider_pools.<protocol>`.
- Direct routes, `/v1/<provider>/*`, do not traverse the ordered provider route; the selected provider’s seat pool still applies.

Details: [load balancing](docs/load-balancing.md).

## Subscription sign-ins and provider terms

> [!CAUTION]
> `claude-code` signs in to a Claude subscription and `codex` signs in to a
> ChatGPT account. agent-smith then **stores the resulting tokens and routes
> requests through them**. Both are **disabled by default**. The provider terms
> below restrict this use. agent-smith makes **no claim that it is allowed**,
> and the two configs further down are **examples only**, not recommendations.
> If you enable either sign-in, that is your decision and your responsibility.

These are quoted word for word, as read on **30–31 October 2026**. Check the
current versions before acting on them.

**Anthropic, [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance),
"Authentication and credential use":**

> OAuth authentication is intended exclusively for purchasers of Claude Free,
> Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to
> support ordinary use of Claude Code and other native Anthropic applications.

> Anthropic does not permit third-party developers to offer Claude.ai login into
> their own applications, or to route requests through Free, Pro, Max, or Ultra
> plan credentials on behalf of their users. Moreover, developers may not
> collect, store, or intermediate Claude.ai credentials or session tokens —
> sign-in to a Claude account must complete through Anthropic’s own flow.

> Anthropic reserves the right to take measures to enforce these restrictions
> and may do so without prior notice.

**Anthropic, [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms)
(effective 8 October 2025):**

> You may not share your Account login information, Anthropic API key, or
> Account credentials with anyone else or make your Account available to anyone
> else.

> You may not access or use, or help another person to access or use, our
> Services in the following ways: […] Except when you are accessing our
> Services via an Anthropic API Key or where we otherwise explicitly permit it,
> to access the Services through automated or non-human means, whether through a
> bot, script, or otherwise.

**OpenAI, [Terms of Use](https://openai.com/policies/terms-of-use/)
(effective 1 January 2026):**

> You may not share your account credentials or make your account available to
> anyone else and are responsible for all activities that occur under your
> account.

> What you cannot do. You may not use our Services for any illegal, harmful, or
> abusive activity. For example, you may not: […] Automatically or
> programmatically extract data or Output (defined below). […] Interfere with or
> disrupt our Services, including circumvent any rate limits or restrictions or
> bypass any protective measures or safety mitigations we put on our Services.

API keys are covered by each provider's business terms and usage policies:
Anthropic's [Commercial Terms](https://www.anthropic.com/legal/commercial-terms)
and [Usage Policy](https://www.anthropic.com/legal/aup), and OpenAI's
[Services Agreement](https://openai.com/policies/services-agreement/) and
[Usage Policies](https://openai.com/policies/usage-policies/).

### Example only: Claude Code subscription

> [!WARNING]
> **Example only.** This config shows the shape of the setting and nothing more.
> Anthropic's terms quoted above do not permit third-party tools to store or
> route requests through Claude plan credentials. Do not use it unless you have
> read those terms and accept the consequences.

[`example-only-claude-code-subscription.json`](examples/config/example-only-claude-code-subscription.json):

```json
{
  "providers": {
    "claude-code": { "enabled": true }
  }
}
```

### Example only: Codex subscription

> [!WARNING]
> **Example only.** This config shows the shape of the setting and nothing more.
> OpenAI's terms quoted above forbid making an account available to anyone else
> and circumventing rate limits. Do not use it unless you have read those terms
> and accept the consequences.

[`example-only-codex-subscription.json`](examples/config/example-only-codex-subscription.json):

```json
{
  "providers": {
    "codex": { "enabled": true }
  }
}
```

Both examples enable a single sign-in. Putting several sign-ins in one pool
with `providers.<name>.pool.members` is the use the quoted terms most
clearly forbid.

## Advanced use

The server also exposes the routes directly:

- `http://localhost:8080/v1/<provider>/*`: one enabled provider, no pool.
- `http://localhost:8080/v1/pool/<protocol>/*`: a configured pool.

Run only the server with `agent-smith --serve`. Management writes need an
explicit `AGENT_SMITH_ADMIN_KEY` sent as the `x-api-key` header. Read the
[configuration guide](docs/configuration.md) and the
[HTTP API reference](docs/api-http.md) before exposing anything beyond
localhost.

## Development

```bash
bun install
bun run tui          # Start the terminal screen from source
bun run server       # Start only the local proxy and dashboard
bun run verify       # Run tests, type checks, and linting
```

More detail lives in [docs/](docs/): [architecture](docs/architecture.md),
[configuration](docs/configuration.md), [provider behaviour](docs/providers.md)
and [load balancing](docs/load-balancing.md).

## Credits

agent-smith is a fork of [ccflare](https://github.com/snipeship/ccflare) by
snipeship. Routing behaviour is checked against
[TeamClaude](https://github.com/KarpelesLab/teamclaude) as reference data. Both
are MIT licensed.

## Disclaimer

agent-smith is an experimental proof of concept for ideation. It is not intended
for production use or for anyone else's accounts. It is not affiliated with,
endorsed by or sponsored by Anthropic or OpenAI. Claude, Claude Code, Codex,
ChatGPT and OpenAI are trademarks of their owners. Each provider's terms and
usage policies decide what you may do with your accounts, and checking them is
your job. The authors accept no liability for account actions, costs or other
consequences of running it.

## License

MIT, see [LICENSE](LICENSE). The software is provided "as is", without warranty
of any kind.
