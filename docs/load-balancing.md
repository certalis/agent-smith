# Load balancing in agent-smith

## Routing model

agent-smith orders eligible accounts for each provider-native request. A direct
`/v1/<provider>/*` route stays with that provider. A configured
`/v1/pool/<wire>/*` route starts with its first compatible provider. It changes
provider only after a wrapped Claude Code user chooses one, or for a named
unattended device with the private ordered-fallback policy. It does not create
a fleet-wide sticky account: that legacy behavior would override quota and
operator priority decisions.

For a request, the proxy:

1. filters accounts by provider, pause state, temporary cooldown, and fresh
   quota windows relevant to the requested model (with a pooled hard cap kept
   through a still-unreset stale window);
2. if every account is quota-blocked, refuses the request with a 429 naming the
   soonest reset and alerts once (see `alerts`), or, when a seat with quota
   left is only cooling, with a 429 [marked for the client to resend](#refusals-a-wait-clears);
   only with
   `block_when_all_full: false` does it instead permit one real revalidation
   probe per provider per minute, choosing the nearest weekly reset, which may
   spend extra usage;
3. orders the remaining accounts by configured `priority`, then by the nearest
   applicable weekly reset — an order that does not move with usage, so
   unpinned traffic stays on its account (a night-paced device first takes
   the seats whose week it should [use up](#night-pacing), and a device then
   takes the [seats reserved to it](#provider-pools-opt-in)); and
4. hands that ordered list to the compatibility-named `SessionStrategy`, which
   currently only filters unavailable accounts.

An account-specific `switch_threshold` overrides the fleet threshold for its
own quota bucket. Reset quota observations do not block a request. A stale
observation ordinarily does not block, except that a pooled seat with a quota
rejection or at or above its hard `max_usage` remains blocked until that window
resets.
A rejected family-specific weekly bucket excludes only that model family.

OAuth expiry alone does not exclude an account: the proxy refreshes it before
use. A rejected refresh (4xx other than 408 or 429) pauses the account with an
error reason, including when expiry or a background probe triggered it. An
operator must repair its credentials before resuming it. Transient refresh
failures instead exclude it for the existing 60-second refresh backoff; capacity
status uses the same exclusion. Backoff is a credential failure, not a transport
failure that starts a sibling's admission ramp.

## Provider pools (opt-in)

Each `providers.<name>.pool` opts that provider into sharing. It is off when
absent or when `enabled: false`; otherwise only OAuth seats whose stored UUID
is in that pool’s `members` are eligible. A protected seat is never a fallback.

For Claude Code traffic, a conversation pin is the named caller (when one is
authenticated), session ID and a hashed digest of its opening, scoped to the
model's weekly family. Pins are durable, so a restart does not move a
conversation or let another caller inherit it. The account remains pinned until
it is ineligible; a per-minute 429 does not rotate it. New pinned conversations
choose, in the best priority tier, the lowest 5-hour usage, then the lowest
weekly usage and the nearest weekly reset. The hard quota cap is checked before
that ordering, so no seat at its limit is selected. A
5-hour window whose reset has passed counts as unused. Fewer active pins, then
fewer in-flight requests, only break an exact tie.
Moving a running conversation early would discard its prompt cache, so usage
never moves a pin. Turning `distribution_enabled` off drains pins: existing
conversations stay put while new ones use normal ordering.

`prefer_expiring_quota` is an optional new-chat preference, off by default.
Within the best priority tier, it first favors the earliest applicable quota
reset within 1 hour for a 5-hour window, or 24 hours for a weekly window. The
reading must be fresh (at most 30 minutes old), have a known remaining fraction
and future reset, and apply to the requested model. Otherwise normal usage
ordering wins. Equal reset times use the ordinary usage and load tie-breakers.
This does not predict consumption, borrow capacity or raise a cap. Existing
conversation pins, manual account selection and message-thread affinity do not
move. Accounts paused, excluded or at any applicable cap stay ineligible.
Without a conversation key, or with distribution disabled, this option has no
effect. The same rule applies to Claude Code and Codex pinned conversations.

Pooled seats keep their `max_usage` ceiling (default `0.9`, at most `1`) for
5-hour and other non-weekly windows. `max_usage_by_email` lowers it for one enrolled
account and every caller: `{"dev@example.test": 0.5}` stops routing to that
seat once its 5-hour window reaches 50%. A value above `max_usage` changes
nothing. Weekly windows use `weekly_max_usage` (default `0.95`, at most `1`)
unless `weekly_max_usage_by_email` sets an explicit ceiling for one account.
Both pool-wide ceilings stay under the fleet `quota_threshold` (default `0.98`)
and an account's `switch_threshold`, so `1` reaches the whole window only with
`quota_threshold: 1`; a `weekly_max_usage_by_email` entry replaces the fleet
threshold for its account. `max_usage`, `weekly_max_usage` and
`quota_threshold` spread new work across the fleet; a
[thread continuation](#affinity-and-failover) on its own seat is not held by
them.
`caller_weekly_max_usage` remains an additional, lower ceiling for one named
authenticated device. A device's entry may name another device instead of a
number, `{"box": 0.7, "box-floor": "box"}`, to share that device's ceiling as
it changes; it shares the number only, never the other device's night pacing.
For example, Alice at `0.70` skips a seat at 70% weekly use while an
unconfigured caller may still use that seat through 95%; a lower account cap
still applies to both. These are eligibility rules, not separate spend counters.
They cover applicable model-family weekly windows, ordinary selection and the
once-per-minute revalidation path. If every pooled seat is spent for that
caller, a request normally receives a 429 with the nearest reset; setting
`routing.hold_seconds` lets a request wait only for a reset within that bounded period.

`owner_devices_by_email` reserves an enrolled account for its owner's
registered devices: `{"dev@example.test": ["dev-laptop"]}` lets only requests
sent with the `dev-laptop` device key use that seat. Every other request,
including the forwarding key, the administrator key and trusted loopback, skips
it like a capped seat, in selection, the revalidation probe,
`GET /api/pool-status?pool=<wire>` (its `nightBudget` included) and the 429
retry time. The rule holds while the pool block exists, even with sharing
turned off. Fleet-wide answers (the full-fleet alert and
`GET /api/pool-status?provider=<name>`) still count the seat, because its
owner can use it. The daily window warm-up still starts its 5-hour window, and
the quota probe still reads it.

A listed device uses its own seat first: its new conversations and its
fallback order take that seat before the shared ones, `priority` and usage
included. A conversation already pinned to a shared seat stays there, and a
night-paced device still takes first the quota it should
[use up](#night-pacing) tonight, which is lost otherwise while its own seat's
allowance carries over. The device's own ceilings, `caller_weekly_max_usage`
and [night pacing](#night-pacing), exist to leave other people's seats to them,
so they do not hold on its own seat: there it is held only by the seat's caps
(`weekly_max_usage` or its `weekly_max_usage_by_email` entry, `max_usage` and
`max_usage_by_email`, the fleet threshold and its [daily pace](#daily-pace))
and the upstream's limit. Its ceilings still hold on every shared seat.

### Daily pace

`daily_paced_emails` spreads an enrolled account's weekly window over its seven
days. On day n of the window, counted in 24-hour steps from its start (seven
days before its reset), weekends included, the account serves up to n/7 of that
window: 1/7 on the first day, all of it on the seventh. Days left unused carry
over. The pace is one more ceiling, combined with every other cap by the lowest
and held for every caller of the seat, a [thread continuation](#affinity-and-failover)
included. It applies to each weekly window the requested model uses; a seat
without a weekly reading, or whose weekly reset passed without a fresh one, is
not held by it. A seat held only by its pace serves again at the next step
whose allowance exceeds its use, not at the weekly reset: that step is the
`retryAtMs` of the pool status and the reset a `429` names.

### Night pacing

`caller_night_pacing` paces one named device's use of the seats at night
([options](configuration.md#night-pacing)). By day nothing changes. A seat
reserved to the device in `owner_devices_by_email` is never night-paced: none
of the rules below hold there. At night, the device's
`caller_weekly_max_usage` gives way to each other seat's night target:

- The seat's weekly window is the seven days before its reset. Its expected
  use is the share of that window's working time already elapsed, and its
  night target is that share less `margin_working_days` of working time.
  With Monday-to-Friday 07:00–21:00 days and a one-day margin, a window that
  started Monday 07:00 allows 40% on Wednesday night and 80% over the weekend,
  and nothing on Monday night.
- A weekly window that resets during the night, or by `use_up_before` (10:00)
  on the morning the night ends, has a night target of 100%: its leftover
  expires before people could use it. Once it resets, the next window's
  ordinary target applies.
- Such a seat also comes first: the device's new conversations and its
  fallback order take the seat with the soonest such reset before every other
  eligible seat, its own seats and `priority` included. A seat at its cap, or an owner-only seat
  the device is not listed for, stays ineligible, and a conversation already
  pinned to another seat stays there.
- The device may start a request on the seat while its weekly use is below
  that target, never below zero and never above the pool's weekly ceiling.
  Every other cap, the 5-hour `max_usage` included, still applies.
- In the last five hours of the night, the device starts only on a seat whose
  5-hour window is already running and resets by morning, so no window it
  opens is still running when people start.
- A weekly window whose reset passed without a fresh reading is taken to have
  rolled on by whole weeks, unused. A seat without a weekly reading has no
  night target.

A held seat counts as blocked until the night ends: the device's pool status
reports that as `retryAtMs`, and the device moves to its ordered fallback
providers when it has them. Weekends and public holidays are not special:
the night runs every day, and a holiday counts as a working day.

The device's pool status, read with `nightBudget=1`, also reports
`nightBudget`, what it may still spend tonight in cost-equivalent USD
([caller pool capacity](api-http.md#caller-pool-capacity)): for each shared
pooled seat, the points left under both its night target and its weekly cap
(`weekly_max_usage`, or its `weekly_max_usage_by_email` entry, and its
[daily pace](#daily-pace)), priced at its own recorded cost per weekly point in
the current window, as `seatsCostEq`. Each seat reserved to the device counts
apart, at any hour, as `ownSeatsCostEq`: the points left under its own weekly
caps alone, its daily pace included, priced the same way. A device with a
reserved seat gets this budget even without a night policy. API-key credit is
not counted yet. A seat with under five points of recorded use is priced at
the median of the other seats. Use made outside this proxy raises a seat's
weekly use but not its recorded cost, so the estimate errs low.

`routing.callers.<device>.allow_fallbacks` is a separate private policy for a
named unattended device. When `true`, it starts at the current provider and may
continue only to later providers in the configured order after a block; it never
wraps back to a higher-ranked provider. API-key accounts at those later providers
keep their ordinary account rules; this policy does not add provider-specific
ceilings. No other caller, including an interactive Claude Code session, gets an
automatic provider switch. The same device in an interactive Claude Code session
keeps the chooser instead of the automatic walk. With `routing.api_key_accounts: "chooser_or_fallback"`, API-key accounts serve
that walk and chooser-capable requests; an unattended caller without the
policy cannot reach them. The `everyone` setting allows ordinary key reach.

The admission gate is per account: it has a configured concurrent-request cap,
FIFO bounded queue, and bounded wait. A quota failover opens its sibling at one
slot, then adds one slot every 250 ms for 30 seconds. Repeated arrivals share
that ramp rather than restarting it; an already-serving sibling never has its
capacity reduced by another arrival. `/tc-acct/<name>/...`
selects exactly that allowed, eligible seat and never bypasses the cap or gate.

A seat whose admission refuses a request (queue full or wait timed out, before
any provider call) hands it to the next selected seat, opened through the same
ramp. Only when the last selected seat refuses does the request get a 503
with `Retry-After: 1`, then `10`, then `30` seconds, according to the client's
`x-stainless-retry-count` header (missing or invalid means the first attempt).
Later retries stay at 30 seconds. Supporting clients decide whether to retry
within their own retry budget; the proxy never replays a model response or
changes the configured admission wait to implement this delay.

### Refusals a wait clears

Some refusals clear by themselves within seconds or minutes. The pool marks
each with `x-agent-smith-retry-after: <seconds>`, beside the same standard
`Retry-After`, so that the client relay resends the request instead of
answering the session ([client behaviour](https-edge.md#waiting-out-a-busy-pool)):

| Refusal | Status | Body |
| --- | --- | --- |
| Every seat the request may use is cooling after a per-minute 429 or a token-refresh backoff, and one of them still has quota | 429 | `Every pooled account this request can use is cooling down with quota left; one serves again in <n>s` |
| The request continues a [message thread](#affinity-and-failover) whose seat is at a limit of its own or cooling, while another seat the caller may use has quota | 429 | `This conversation's thread continues only on its own pooled account, which serves again in <n>s` |
| The last selected seat's admission queue is full or its wait timed out | 503 | `Account admission queue is full` or `Timed out waiting for account admission` |
| The pool is [draining for a deploy](api-http.md#deployment-drain-private-administrator-only) | 503 | `Pool is draining for deployment` |
| The [HTTPS edge](https-edge.md) already carries its `maxConcurrentRequests` active requests | 503 | empty; the wait is 1, then 10, then 30 seconds by `x-stainless-retry-count` |

The cut is what the caller can still reach, not a duration: while a seat the
caller may use has quota, the refusal clears as soon as a cooldown ends or the
thread's own seat serves again. Only a refusal where every seat the caller may
use is quota- or night-blocked is a final answer: an unmarked 429 with the
soonest reset in `Retry-After`, whose body names what holds those seats:

| Every seat the caller may use is held by | Body |
| --- | --- |
| A pool quota cap (five-hour, weekly or per-email) | `Every pooled account this request can use is out of quota; one serves again in <n>s` |
| This device's [weekly ceiling](#provider-pools-opt-in), while another caller could still use one | `Every pooled account this request can use is at this device's weekly ceiling; one serves again in <n>s` |
| This device's [night pacing](#night-pacing), while another caller could still use one | `Night pacing holds every pooled account this device can use; one serves again in <n>s` |

A request no seat will serve at a known time keeps the unmarked
`503 No eligible account available for this provider`. The interactive
provider-capacity answer for a wrapped Claude Code session keeps its own
**Wait** choice and is not marked.

`quota_probe_seconds` is an opt-in zero-spend read of Anthropic's fixed OAuth
usage endpoint for direct allowlisted Claude Code seats. It never uses a custom
upstream. Fresh weekly readings also feed the outside-spend view in
`GET /api/status`; an interval that overlapped proxy traffic is reported as
`not_measurable`, never as a misleading zero.

`window_warmup` is opt-in too: at configured local times it starts the
five-hour window of each direct allowlisted seat whose window is not running
and that is under its cap, with one minimal message on that seat's own
credentials. It moves no conversation and changes no account order; it only
shifts when each idle seat's window resets. Options:
[configuration](configuration.md#window-warm-up).

## Ordered provider routes

`routing.routes` holds an ordered list of enabled providers for one wire protocol:
`anthropic-messages` or `openai-responses`. A pool never translates between
those protocols. Each provider may optionally declare the client model names it
serves and the upstream name to send. Selecting that provider changes only the
JSON `model` value in place; all other request bytes stay untouched.

A pool pin keeps a conversation on its prior account while that account is
eligible. The pool may try eligible accounts within the selected provider, but
never silently changes provider: moving provider loses prompt-cache warmth and
can change model behavior or cost. Request and usage records report the
provider and model that actually served the request. If no provider in a pool
serves the requested model, the proxy returns `400` naming
`provider_pools.<wire>`; add a matching model map or select a direct provider
route intentionally.

For a Claude Code request that carries the Agent-smith companion's interactive
marker, the proxy returns only eligible configured alternatives when the selected
provider has a capacity block. It never changes the provider until the person
chooses one. The companion's **Wait** option may hold
the same request only for a known reset inside the configured hold window; a
longer wait returns the original block without sending upstream again. An
upstream block without a reset remains manual: it is not silently retried
or promoted later as though it recovered.

## Affinity and failover

The one W2 affinity is Claude message-thread continuation. A valid
`thread.previous_message_id` plus the same Claude Code client session is sent
to the account that created that upstream message. Bindings are process-local,
expire after one hour, and are capped; an expired binding falls back to normal
account selection. This preserves the upstream thread contract without
claiming W3 conversation pinning.

Only that account can continue the thread, so the ceilings that spread new
work across the fleet do not hold the continuation: `max_usage`,
`weekly_max_usage` and the fleet `quota_threshold`. A seat at 93% of its
five-hour window keeps serving its threads under the default `max_usage`
while new conversations go to other seats. Every limit of that seat and caller
still holds it:

- the seat's `max_usage_by_email`, `weekly_max_usage_by_email` and
  `switch_threshold`;
- the device's `caller_weekly_max_usage` and its [night pacing](#night-pacing),
  a per-device hold;
- the upstream's own limit: a window at 100%, a quota rejection, or a cooldown;
- a paused, team-routing-excluded or owner-only seat.

New requests and expired bindings keep every ceiling, and
`GET /api/pool-status` and the full-fleet alert count seats by them as before.
While that account cannot serve, the continuation gets a
[marked refusal](#refusals-a-wait-clears) that names when its own limit clears,
even when other seats serve the caller's other requests.

The selected account is tried first. Failover is deliberately bounded:

- unified quota rejection: one eligible sibling;
- headerless request-scoped 429: one sibling, then one delayed retry there;
- per-minute 429 with `Retry-After`: retry the same account only;
- 5xx, 529, or a classified failure at the start of a streamed `200`: one
  sibling;
- transport failure: one sibling;
- admission refusal: the next selected seat, since nothing was sent upstream.

For a pool route, an ordinary caller receives the current provider's capacity
or error response instead of silently moving to another provider. A wrapped
Claude Code session may make that move only after the person chooses it. A
named unattended device with `allow_fallbacks: true` may continue
only to later configured providers after a block. A per-minute 429 always
remains on its current provider.

No branch may silently reach a third account.

## Configuration compatibility

`lb_strategy: "session"` remains the only accepted strategy name for API and
configuration compatibility. In W2 it does not create a five-hour sticky
session. `session_duration_ms` is likewise retained as a legacy configuration
field and does not affect account choice. Do not use either setting to infer
conversation affinity.

The compatibility strategy name remains unrelated to provider-pool sharing.
