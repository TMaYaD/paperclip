# Subscription and Connection Budgets

Developer notes for the fork's subscription-quota and per-connection budget
rules. For the operator guide, see
[Costs and Budgets](../docs/guides/board-operator/costs-and-budgets.md). The
code and its tests are the source of truth.

## Provider-specific subscription budget rules

The Costs budget view manages one rule of each kind per scope, connection and
window. Each rule selects either a fixed cap or a progressive pace. Weekly pace
is percent per day; session pace is percent per hour. Pace rules send
`amount: 100`, `progressive: true`, and a positive finite `pacePercent`
(fractional values and rates above 100 are allowed). Cap rules send the
percentage as `amount` (1–100), `progressive: false`, and `pacePercent: null`.
A 20%/day rule releases the full quota in five days. A separate 70% cap stops
usage at 70% until reset. Every matching rule must permit dispatch. The
full-width rows show usage and released allowance from that exact observation;
quota percentages or reset times are never combined across connections. A
connection that does not report a configured window holds matching runs while
its usage is unknown.

Create rules with `POST /api/companies/:companyId/budgets/policies`, including
`metric: "subscription_percent"`, a `connectionFilter` (see below) and
`windowKind: "provider_session" | "provider_day" | "provider_week" |
"provider_month"`. A rule that names only `provider: "openai" | "anthropic"`
(older clients) targets `local:<provider>`. Edit a rule with `PATCH` at that
path plus `/:policyId`, and remove it with `DELETE`. Edits retain the rule ID
and scope; duplicate connection/window/kind combinations return 409. Deleting a
subscription rule removes only its dispatch constraint. Money-budget behavior is
unchanged. `isActive` turns a rule off and on without losing its settings.

## Connection budgets and spend

`GET /api/companies/:companyId/costs/by-connection` (CLI `cost by-connection`)
returns spend per account for a date range: each AI connection (including
unused ones) and each provider's local credentials, with a `connectionKey`
(`<connection id>` or `local:<provider>`) and whether its usage can be read.

Create connection rules with `POST /api/companies/:companyId/budgets/policies`
and `connectionFilter: "<key>"`: a `billed_cents` rule for a monthly spend
limit, or a `subscription_percent` rule as above. Edit by ID with `PATCH`;
remove with `DELETE`. A connection rule that has already opened an incident is
retired (amount 0, inactive) instead of deleted, so incidents keep their policy
for audit; re-adding the same rule reactivates that row. The Costs page shows
spend in the Connections tab and the rules under Budgets → Subscription budget
rules and Connection budgets.

Dispatch (`heartbeat/queue.ts`) resolves the run's account with
`resolveRunConnection`: the binding's connection, the responsible user's
provider default, or the harness's local credentials. A reached money rule
(`budgetService.getConnectionBlock`) defers the run with
`scheduledRetryReason: "connection_budget_wait"` and re-checks every 10
minutes; the subscription gate reads that account's usage through
`createConnectionUsageReader`. Budget summaries read a managed connection's
usage through the root database (`usageDb`), never the snapshot transaction: a
credential read records its use, which a read-only snapshot would reject.

Usage probes live in `server/src/services/ai-connection-usage.ts`. A connection
routed to a gateway listed in `AI_GATEWAY_USAGE_PROBES` (shared) uses that
gateway's probe with its inference key: MiniMax (`/v1/token_plan/remains`;
`*_usage_count` is the remaining count), Z.ai (`/api/monitor/usage/quota/limit`,
key without `Bearer`) and Kimi (`/coding/v1/usages`). Their response shapes are
not officially documented; add a gateway by listing its domains and adding a
probe that reports limits with `windowDurationSeconds`.

## Provider changes during subscription waits

The scheduled-retry sweep rechecks a subscription wait when the agent's current
provider differs from the provider saved with that wait. It queues the existing
run through the normal issue gates and current provider quota check. A limit on
the new provider creates a new wait; changing providers does not bypass budgets.
Same-provider waits and other retry delays retain their scheduled times.

## Quota sources

### Codex

Quota polling first uses a short-lived `codex app-server` subprocess, then
falls back to the authenticated ChatGPT WHAM usage endpoint if RPC fails or
returns no windows. If both paths fail, that provider reports `ok: false` in
aggregated quota results and the API server keeps running (it must not exit on
a missing binary).

Codex quota windows are identified by explicit duration, never by
`primary`/`secondary` position: RPC `windowDurationMins` values of 300 and
10080 (WHAM `limit_window_seconds` values of 18000 and 604800) map to
`five_hour` and `seven_day`. Only the main `codex` bucket receives those budget
keys; model/reserve buckets and unrecognized durations do not. A weekly-only
account can return its week in `primary` and no session window. In that case
the weekly budget reports usage, the session budget remains unknown, and an
active session cap holds dispatch for recheck under the existing unknown-usage
rule. Both transports report percentages and absolute reset timestamps in Unix
seconds; reset countdowns are not window lengths.

Quota polling reads the server process's Codex home/account, not each agent's
isolated home. Multi-bucket RPC results represent metered limits, not multiple
accounts. To compare normalized RPC and HTTP results, run
`pnpm --filter @paperclipai/adapter-codex-local probe:quota` in the server's
environment (or add `--rpc-only` / `--wham-only`). The probe includes account
email/plan metadata but omits auth tokens. See the
[Codex app-server field definitions](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt).
Changes take effect after restarting the server or refreshing its in-memory
quota snapshot; no database quota migration is needed.

Codex ACP runs forward `account/rateLimits/updated` through the patched ACP
bridge and ACPX runtime. Native Codex app-server runs forward the same
allowlisted fields in a local runner diagnostic (`harness.diagnostic` with code
`codex_quota_updated`, a run-log event: its `rateLimits` object includes only
`limitId`, `primary` and `secondary`, and windows include only `usedPercent`,
`windowDurationMins` and `resetsAt`; no tokens, account IDs, credit details or
free-form provider metadata). The host accepts only the explicitly identified
`codex` bucket, and only when the configured run home and server quota home
both report the same subscription account ID. Unknown or different accounts,
API-key overrides, unsupported transports, and unavailable local credential
homes retain active polling.

Accepted updates immediately refresh the quota snapshot. At the next scheduled
refresh, fresh passive data replaces the active Codex probe; other providers
keep their own polling behavior. Polling resumes after
`PAPERCLIP_QUOTA_SNAPSHOT_TTL_MS` of inactivity (120 seconds by default), at a
reported reset, or when the account cannot be verified. A bucket update replaces
its main-window snapshot, so a missing session cannot inherit stale usage.
Reserve/model updates do not renew freshness. Native replay retains the original
event timestamp, and a live update received during an older poll wins the race.
Passive quota failures never fail the agent run.

### Claude

Claude ACP runs report the 5-hour and weekly usage of the credential they run on
(`rate_limit_event`), which costs no extra request. For
`PAPERCLIP_CLAUDE_RUN_QUOTA_TTL_MS` (10 minutes by default) that reading
replaces the request to the Anthropic usage endpoint, which is rate limited. A
run on a managed Anthropic subscription connection files the reading under that
connection; a run on the server's own Claude login files it under the local
login. Runs with other credential or config-home overrides, remote runs and
gateway connections are ignored. Polling resumes once the reading is older than
that or a window resets.

Some tokens, such as those from `claude setup-token`, can get no answer from the
usage endpoint. When a run is waiting on a subscription rule for such a managed
connection, and there is no fresh reading, the dispatch gate makes one minimal
`claude` request with that token (Haiku, no tools, MCP servers or settings;
about 700 input tokens) and uses the usage it reports. It does this at most once
per TTL for each connection. Budget pages never trigger it. The on-demand
connection usage check (`GET .../ai-connections/:connectionId/usage`) always
asks the provider.

## Schema and migrations

The fork's budget migrations are `0514_budget_progressive`,
`0515_budget_provider`, `0516_budget_pace` and `0518_budget_connection_filter`
(renumbered after upstream's migrations by the v2026.1207.0 merge; earlier
syncs numbered them 0289–0291/0379 and then 0452–0456).

`budget_policies.provider` identifies the subscription provider (`openai` or
`anthropic`); billed-cents policies retain the empty string. The provider
migration converts each legacy subscription rule to an OpenAI rule and copies
its settings to an Anthropic rule, retaining inactive rules and leaving
billed-cents policies alone.

The pace migration adds `pace_percent`: percent per day for a weekly window, or
per hour for a session. Pace rules use `amount = 100` as the provider ceiling.
Fixed caps retain their amount and have no pace. Existing progressive rules
retain IDs and release rates (`amount / 7` daily or `amount / 5` hourly). A
progressive ceiling below 100 also creates a fixed cap, preserving the old
combined behavior. Inactive states and zero settings are retained. Both kinds
may coexist for the same provider/window; duplicate rules of the same kind are
rejected.

The connection-filter migration adds `cost_events.ai_connection_id` (nullable,
no foreign key, so the ledger keeps attribution after a connection is removed)
and `budget_policies.connection_filter`, which joins the policy unique key
(company, scope type/id, metric, window kind, provider, progressive kind and
connection filter). Run usage is attributed from the connection recorded in the
run's `context_snapshot.aiConnection`; decision, fast-response and
prompt-injection charges copy their invocation's `connection_id`. A null
connection is host credentials not managed by Connections (the harness's local
credentials; the row's `provider` separates Claude Code from Codex). The
migration backfills existing rows from those same sources. A policy's
`connection_filter` is empty (all spend in the scope), `local:<provider>` or an
AI connection id. The migration moves each provider subscription rule to
`local:<provider>`, the host login it already read.
