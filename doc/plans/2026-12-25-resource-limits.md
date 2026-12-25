# Resource limits: named slot pools with an agent-prioritised queue

Status: accepted, 2026-12-25. Phase 1 (core) is described as built in [../resource-limits.md](../resource-limits.md).

## Context

Some things a run needs exist in limited number: build machines, licence seats,
a shared test device. Today Paperclip can cap runs per agent and hold runs for
provider quota, but it has no way to say "at most 2 runs may use the builder at
once". Runs collide on the resource or people serialise work by hand.

This adds company-scoped **resource limits**: a named resource with N slots. A
run that needs it claims a slot when it starts and waits in a queue when none
is free. The queue order is not a rigid rule set: each resource can name a
**prioritiser agent** that is woken when the queue changes and writes the order
back. A `process`-adapter agent (`server/src/adapters/process`) covers the
"plain command" case, so no second execution path is needed.

Decisions (2026-12-25):

- **Claim before start.** Checked in the atomic step that starts the run. A
  mid-run claim is a later phase: file a GitHub issue for it.
- **Slot is held for one run** and frees when that run ends for any reason.
- **Prioritiser is an agent** (any adapter, including `process`).
- **The queue never blocks on the prioritiser.** A free slot goes to the top of
  the stored order; unranked runs follow ranked ones in default order (task
  priority, then arrival).

## Design

### Owner

New module `server/src/modules/resource-limits/{domain,application,adapters}`
with an `index.ts` factory and a `company-deletion.ts` participant, modelled on
`server/src/modules/execution-admission/` (built, never wired; same
admit/settle shape). Heartbeat only calls it. `domain/` holds the pure ordering
and admission decision (no clock, no db).

### Data (`packages/db/src/schema/resource_limits.ts`, migration 0520)

- `resource_limits`: `id`, `companyId`, `key` (unique per company), `name`,
  `description`, `slots` (int >= 0), `prioritiserAgentId` (nullable FK,
  `set null`), `archivedAt`, actor attribution columns as in
  `decision_queues.ts:31-54`, timestamps.
- `resource_slot_claims`: `id`, `companyId`, `resourceId`, `runId` (FK cascade),
  `state` (`waiting` | `held`), `rank` (nullable int, written only by the
  prioritiser), `waitingSince`, `heldAt`. Unique `(resourceId, runId)`; index
  `(resourceId, state, rank, waitingSince)`.

Occupancy is **derived**: a slot is taken by a `held` row whose run is
`running`. About 28 code paths write a terminal run status without going
through `writeRunStatus`, and crash recovery reaps runs directly; deriving
occupancy from run state means none of them can leak a slot. Rows of ended runs
are deleted inside the gate, under the resource lock.

### How a run declares its needs

Union of two lists of resource keys, resolved at claim time (so a config change
applies to runs already queued):

- agent: `agents.runtimeConfig.resources: string[]` (beside
  `heartbeat.maxConcurrentRuns`)
- task: `issues.executionPolicy.resources: string[]`
  (`issueExecutionPolicySchema`, `packages/shared/src/validators/issue.ts:551`)

Unknown or archived keys are ignored and reported in a run event (uncertainty
stays visible). A resource's own prioritiser agent never needs that resource.

### Gate: claim or wait

`assertResourceSlotsFree(tx, run)` in the new module, called beside
`assertAgentRunSlotFree` (`server/src/services/heartbeat/run-slot-admission.ts`)
inside `withExternalAdmissionGuard` at all claim sites:
`server/src/services/heartbeat/queue.ts` (~1976, ~2075, ~2198) and
`server/src/services/native-runtime/native-review-dispatch.ts:41`. Check
`heartbeat/recovery.ts` for any further claim path.

In the claim transaction, for the run's resources in ascending id order:

1. `SELECT … FOR UPDATE` the `resource_limits` row (cross-process authority).
2. Delete claim rows whose run has ended.
3. Free slots = `slots` − held rows with a running run.
4. Admit only if this run is within the first *free* **startable** waiters in
   order `rank ASC NULLS LAST, issue priority, waitingSince, id`. Startable =
   run still `queued` and its agent is ready and under its own
   `maxConcurrentRunsSql()` cap; this stops a waiter that cannot start from
   blocking the head of the line.
5. All resources admit: upsert rows to `held` in the same transaction as the
   `queued → running` write. Otherwise throw `ResourceSlotsFull` (all or
   nothing, so no partial holds and no deadlock).

`ResourceSlotsFull` is caught next to `AgentRunSlotsFull` (`queue.ts` ~2120):
the run stays `queued`, the pass continues with the agent's next candidate, and
no `claimBackoffs` entry is made. After the rolled-back transaction,
`recordWait(run, resourceIds)` upserts `waiting` rows and, when a row is new,
wakes the prioritiser.

### Release and wake (no polling)

- In `writeRunStatus` (`server/src/services/heartbeat/run-lifecycle.ts:1126`),
  beside `wakeWorkspaceBusyWaitersInTx`: on `running → terminal` for a run with
  a `held` row, await `notifyQueuedRunDispatch(tx, { companyId })`
  (`server/src/services/run-dispatch-notifications.ts:7`) before the write. That
  drives `resumeQueuedRunsAfterDrain`, which dispatches every agent in the
  company, not only the one that finished.
- Raising `slots`, un-archiving, or a new order while a slot is free sends the
  same notification from the resource-limit service transaction.
- Backstop for terminal writes that bypass `writeRunStatus`: change
  `undispatchedQueuedRunPageQuery`
  (`server/src/services/queued-run-dispatch-liveness.ts:26`) to exclude a queued
  run that has a `waiting` row on a resource with no free slot. A resource
  waiter is then not re-driven while the resource is full (required by
  `rules/sleep-aware-background-work.mdc`) and is re-driven once a slot is free.
- Sleep statement for the PR: trigger = run end / limit change / reorder; source
  of truth = `resource_slot_claims` + run status; pending predicate = waiting
  row on a resource with a free slot; no deadline; quiet when no such row.

### Prioritiser

- Wake: copy `server/src/services/decision-wakeup.ts:21-32`:
  `enqueueWakeup(prioritiserAgentId, { source: "automation", triggerDetail:
  "system", reason: "resource_queue_changed", payload: { resourceId,
  resourceKey }, idempotencyKey })`, key per resource so wakes coalesce. Sent
  only when the resource is contended (waiters > free slots).
- `GET /companies/:companyId/resource-limits/:key/queue`: holders and waiters
  with run id, agent, wake source/reason, `waitingSince`, current rank, and the
  task's identifier, title, priority, project and labels. Reuse
  `queuedRunDispatchFacts` (`server/src/services/heartbeat/queued-run-line.ts:122`)
  for the derived facts.
- `PUT …/queue/order { runIds: string[] }`: rank = index for listed waiters;
  unlisted waiters keep `rank = null`; ids that are not waiting are ignored and
  returned in `skipped`. Allowed for the board and for the assigned prioritiser
  agent only (the assignee check pattern at `summary-slots.ts:598`).
- The gate only reads stored ranks, so admission stays deterministic.

### API, CLI, skill

- Routes `server/src/routes/resource-limits.ts`, modelled on
  `server/src/routes/decision-queues.ts`: list, create, patch (name, slots,
  prioritiser, archive), queue read, order write. `assertBoardOrAgent` +
  `assertCompanyAccess`; new actions `resource_limit:manage` (board) and
  `resource_queue:prioritise` in `server/src/services/authorization.ts`
  (the union at ~98 and the four branches that list actions); `logActivity` on
  every mutation. Register in `routes/index.ts` and `app.ts`.
- Shared: `packages/shared/src/types/resource-limit.ts`,
  `validators/resource-limit.ts`; `resources` on the agent runtime-config and
  issue execution-policy validators. Refresh the source-SDK pins afterwards
  (`node tests/runner-e2e/source-sdk-public-inputs.mjs <sha> --write`).
- CLI `cli/src/commands/client/resource.ts` (`paperclipai resource list |
  queue <key> | order <key> --payload-json`), pattern of `client/cost.ts`.
- Skill: `skills/paperclip/references/resource-queues.md`, a pointer section and
  a `resource_queue_changed` wake-reason row in `skills/paperclip/SKILL.md`;
  `docs/api/` page.

### Showing the wait

- `packages/shared/src/types/execution-projection.ts`: `resourceQueue`
  (`resourceKey`, `name`, `slots`, `heldCount`, `position`, `waitingCount`)
  beside `agentQueue`; cause `resource_at_capacity` in
  `server/src/services/execution-projection.ts` (~603).
- UI: `ResourceQueueWait` modelled on `ui/src/components/AgentQueueWait.tsx`,
  used wherever `AgentQueueWaitChip` is.
- Settings page "Resource limits" (list, slots, prioritiser picker, live queue):
  `ui/src/api/resourceLimits.ts`, route in `ui/src/App.tsx`, and all three nav
  files (`CompanySettingsSidebar.tsx`, `CompanySettingsSidebar.production.tsx`,
  `access/CompanySettingsNav.tsx`). Resources multi-select on the agent
  configuration form. Follow `DESIGN.md` (tokens only, shared form footer,
  "task" in copy).

## Delivery

Three pull requests, each usable on its own, each with the PR template filled:

1. **Core**: plan doc `doc/plans/2026-12-25-resource-limits.md`, schema +
   migration, module, gate, release wake, liveness predicate, CRUD routes, CLI,
   projection cause. Default order only.
2. **Prioritiser**: wake, queue read, order write, permissions, skill and API
   docs.
3. **UI**: settings page, agent field, waiting chip.

Then file a GitHub issue on `TMaYaD/paperclip` for mid-run claims (agent calls
a claim command; run ends and is re-woken when granted; explicit release).

## Verification

- Domain unit tests: ordering (rank, nulls last, priority, arrival), startable
  filter, multi-resource all-or-nothing.
- Embedded-Postgres tests through the public heartbeat path (added to an
  existing heartbeat test file where practical, per `rules/test-budget.mdc`):
  - 1 slot, 2 agents: second run stays `queued` with a waiting row and
    `resource_at_capacity`; it starts when the first ends.
  - Slot frees on cancel, on failure, and on a direct terminal write
    (orphan reap) followed by liveness re-drive.
  - Two concurrent claims for the last slot: exactly one wins.
  - Stored order beats arrival; an unstartable head waiter (agent at its cap)
    does not block the next.
  - Raising `slots` starts waiters; prioritiser wakes coalesce; only the
    prioritiser or board may write the order; another company's agent gets 403.
  - Idle: no recurring SQL while a resource is full and nothing changes.
- `pnpm verify`, `pnpm check:module-boundaries`,
  `pnpm --filter @paperclipai/db check:migrations`; CI for the final revision.
- End to end on `pnpm dev`: create a 1-slot resource, give two agents
  `resources: ["builder"]`, assign each a task, watch the second wait and then
  start; set a `process` agent as prioritiser whose command calls
  `paperclipai resource order`, queue three runs and confirm the stored order is
  followed.

## Open risk

Head-of-line blocking beyond the startable filter (for example the top waiter is
held by a budget gate that leaves it `queued`). The liveness re-drive bounds the
delay; if it shows up in tests, record the refusing gate on the waiting row and
skip such waiters.
