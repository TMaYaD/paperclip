# Model-aware provider quotas

Status: accepted, 2026-12-21 (decisions below)

## Problem

Providers meter some models separately from the account:

- Claude reports a weekly limit for the flagship model beside the account-wide
  5-hour and weekly windows. The legacy usage keys are `seven_day_opus` and
  `seven_day_sonnet`. The structured `limits[]` entries carry `scope.model.id`.
- Codex reports `additional_rate_limits` per metered feature or model
  (`metered_feature`, `limit_name`), and a separate code-review limit.
- Google Antigravity (`agy usage --json`) reports quota per model group, for
  example "Gemini Models" (models "Gemini Helium, Gemini Hydrogen"), each with
  a 5-hour and a weekly bucket.

Paperclip parses these into `AiConnectionUsageLimit.scope`, a free-form string.
`usageToQuotaResult` (`server/src/services/connection-usage-windows.ts`) then
drops every scoped limit. Budget rules (`subscription-window-gate.ts`) see only
account-wide windows, and the gate does not know the run's model. Thus an agent
on a flagship model is not held when only that model's weekly limit is spent.

## Goal

A budget rule and a dispatch decision use every window that applies to the
run's model: the account-wide windows and the windows for that model. The
tightest window decides.

## Design

### 1. Contract: windows say which models they cover

Add one optional field to `AiConnectionUsageLimit` and `QuotaWindow`
(`packages/shared`):

```ts
/** Absent: the whole account. Present: only runs whose model matches. */
models?: { ids?: string[]; families?: string[]; names?: string[] } | null;
```

- `ids`: exact provider model ids (Claude `scope.model.id`).
- `families`: provider-defined family keys (`opus`, `sonnet`; the Antigravity
  family ids such as `gemini-4-hydrogen`).
- `names`: normalized display names when the provider gives only names
  (Google group descriptions).

`scope` stays as the display and identity string. Feature, surface and
overage limits (`code_review`, `overage`, `api_key`) keep `models` absent and
`scope` set, and the gate continues to ignore them.

### 2. Provider mapping (each provider's own module)

- Claude: structured `scope.model.id` gives `ids`; the legacy keys
  `seven_day_opus` and `seven_day_sonnet` give `families`. A family matches a
  model id that contains it as a word (`claude-opus-…`).
- Codex: `additional_rate_limits[].limit_name` gives `names` when it names a
  model. A metered feature that is not a model keeps `models` absent and is
  ignored, as today.
- Google: each group's description gives `names` ("Gemini Hydrogen"). A name
  matches a catalog family whose label contains it after removing the version
  ("Gemini 4 Hydrogen" contains "Gemini Hydrogen" by its codename).

### 3. Matching rule (shared)

`quotaWindowsForModel(result, { provider, model, family, label })` returns the
account-wide windows plus the model-scoped windows that match the run's model.

- If no model-scoped window matches, only the account-wide windows apply.
- If the provider reports only model-scoped windows and none matches (for
  example a new Google model that is not yet in the catalog), no window
  applies (D2).

### 4. Gate

- `SubscriptionWindowGateInput` gets the run's model. The heartbeat passes the
  agent's configured model.
- `decideSubscriptionWindowWait` evaluates each policy against the tightest
  applicable window of that length (session or weekly), and reports which
  window held the run ("Opus weekly limit").
- The connection usage cache stays per account. Matching happens at decision
  time, so one read serves runs on every model.

### 5. Costs and usage panels

Model-scoped windows show under their account with the model label. The Costs
quota cards already show some scoped Claude windows ("Sonnet 7d") from the
adapter's own parser. They gain the same `models` field so that the labels and
the gate agree.

### 6. Reactive holds (later phase)

When a run fails on a model-scoped limit, hold only later runs on matching
models. The provider failure text names the limit ("Opus limit"). This needs a
`models` field on the stored provider-limit evidence. It is a separate phase.

## Phases

1. Done: contract, matcher and gate, with Claude and Codex mapping (connection
   probes and the local adapters). Tests use the recorded usage payloads.
1b. Done: per-model budget rules (`model_filter` column, migration 0519,
   validators, service, gate, and the Models field in the rule editor) (D3).
2. Done: Google Antigravity reader (`agy usage --output-format json` on the
   pinned 1.6.1), using the model-aware contract.
3. Done: Costs and usage panel labels ("Applies to …" under a model window
   whose label does not already name its models).
4. Done: model-scoped reactive holds. Limit evidence stays per agent and per
   credential. A hold is released only when the credential's latest quota
   reading, taken after the refusal, shows every usage window that applies to
   the run's configured model with known usage below 100% and some other
   model's window spent (`quotaExhaustedOnlyForOtherModels`). This needs no
   per-run model record. No reading, a stale one, an older one, or a spent
   account window keeps the hold.

## Decisions (2026-12-21)

- D1: Tightest window. A run is held when any applicable window (account-wide or
  for its model) is at the rule's limit.
- D2: Permissive. When the run's model matches no model-scoped window and the
  provider reports no account-wide window, no window applies and the run is
  not held. The gate logs the unmatched model so that the mapping can be added.
- D3: Rules can name a model. A subscription budget rule gets an optional model
  selector. Without one, the rule applies to every run on the account, and
  the tightest applicable window for the run's model decides. With one, the
  rule applies only to runs on matching models and is evaluated against the
  windows for that model. This adds a budget-policy column, validators, API
  and UI.

## Risks

- Model names in Google descriptions are informal. The name matcher can miss a
  new model, which makes D2 decide its behavior.
- Claude has two parsers (the adapter's `quota.ts` for the Costs cards and
  `ai-connection-usage.ts` for budgets). Both need the same mapping. Merging
  them is out of scope.
