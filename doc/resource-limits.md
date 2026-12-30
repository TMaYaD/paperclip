# Resource limits

A resource limit is a named company resource with a fixed number of slots: a
build machine, a licence seat, a shared test device. A run that needs the
resource holds one slot while it runs. When no slot is free the run stays
queued and starts when one frees.

The code is in `server/src/modules/resource-limits/`. The plan and its
decisions are in [plans/2026-12-25-resource-limits.md](plans/2026-12-25-resource-limits.md).

## Declaring what a run needs

A run needs the union of two lists of resource keys:

- the agent's `runtimeConfig.resources`, for every run of that agent
- the task's `executionPolicy.resources`, for every run on that task

The lists are read when the run is claimed, so a change applies to runs that
are already queued. A key with no active resource limit in the company limits
nothing. A resource never limits the agent that is its prioritiser.

## Claim, wait, release

The gate (`assertResourceSlotsFree`) runs in the transaction that writes a
queued run `running`, after the agent's own concurrency check. All claim paths
call it: `services/heartbeat/queue.ts` and native review dispatch.

1. It locks the run's resource rows in ascending ID order.
2. A slot is taken by a `held` claim whose run is `running`. Nothing else
   counts, so a run that ends in any way (success, failure, cancel, a reaped
   orphan) frees its slot without a release step. Rows of ended runs are
   removed here.
3. The run is admitted when it is within the first *free* waiters that could
   start now. A waiter whose agent is paused or at its own limit does not hold
   back the runs behind it.
4. The run needs every resource at once. If one refuses, it holds none.

A refused run keeps status `queued` and gets a `waiting` claim at each resource
that refused it, and only there, so it cannot block a queue it would pass.
The board shows it as "Waiting for <resource>" with its place in line
(`ExecutionProjection.cause = "resource_at_capacity"`, `resourceQueue`).

The gate is the last check of a claim, so a waiting run can later be held by
something else: a budget, a provider quota, an unfinished run of the same task.
When dispatch offers such a run and it cannot start for a reason other than the
resource, it leaves every resource queue (`leaveResourceQueues`) and dispatch
runs again for the runs behind it. It takes a new place, with a new arrival time
and no rank, when a claim next reaches the gate and is refused.

Every transaction that writes `resource_slot_claims` first locks the rows of
the resources it touches, in ascending ID order. The gate, a refused run that
takes its place, a run that leaves a queue, a new order and an archive then take
turns at one queue, so they cannot deadlock. A transaction that also locks a run
locks the run first. A saved order is repeated if the database still cancels it
for lock contention.

Order of the queue: the prioritiser's rank (ranked runs first), then task
priority, then arrival.

## The prioritiser

A resource can name one agent (`prioritiserAgentId`) that orders its queue.
Any adapter works. A `process` agent covers the case of a plain command: it
gets `PAPERCLIP_API_KEY` and can call `paperclipai resource queue` and
`paperclipai resource order`.

- When a run joins the queue and more than one run waits, the server wakes the
  prioritiser (`reason: resource_queue_changed`, with `resourceKey` and
  `resourceId` in the wake context). A wake that has not started yet is not
  doubled. A wake that is already running gets one successor, because it may
  have read the queue before the change.
- The agent reads `GET …/resource-limits/:key/queue` and writes
  `PUT …/resource-limits/:key/queue/order` with `{ "runIds": [...] }`. The list
  replaces the stored order. Runs that are left out follow in the default
  order.
- Only the prioritiser of the resource and the board can write the order.
- The queue never waits for the prioritiser. A free slot goes to the head of
  the stored order at once. If the wake fails (for example a paused agent), the
  default order applies.
- The system wake runs on behalf of a company member. A company with no member
  cannot wake a prioritiser.

Agent instructions are in `skills/paperclip/references/resource-queues.md`.

## What starts a waiting run

There is no timer and no polling.

- Trigger: a run that holds a slot leaves `running` (`writeRunStatus`
  registers queued-run dispatch in the same transaction); a limit is raised or
  archived; a run leaves a queue.
- Source of truth: `resource_slot_claims` joined with run status.
- Pending work: a `waiting` claim at a resource with a free slot.
- Backstop: the queued-run liveness re-drive skips a run that waits at a full
  resource and picks it up once a slot is free. This covers terminal writes
  that do not go through `writeRunStatus`.
- Quiet when no waiting claim has a free slot.

## API and CLI

| Method | Path | Who |
| --- | --- | --- |
| GET | `/api/companies/:companyId/resource-limits` | board, agents |
| GET | `/api/companies/:companyId/resource-limits/:key` | board, agents |
| POST | `/api/companies/:companyId/resource-limits` | board (not viewers) |
| PATCH | `/api/companies/:companyId/resource-limits/:key` | board (not viewers) |
| GET | `/api/companies/:companyId/resource-limits/:key/queue` | board, agents |
| PUT | `/api/companies/:companyId/resource-limits/:key/queue/order` | board, the resource's prioritiser |

`PATCH` takes `name`, `description`, `slots`, `prioritiserAgentId` and
`archived`. Archiving stops the limit and clears its queue; the key stays
taken. Each resource reports `heldCount` and `waitingCount`.

```sh
paperclipai resource list
paperclipai resource create --payload-json '{"key":"builder","name":"Build machine","slots":2}'
paperclipai resource update builder --payload-json '{"slots":3}'
paperclipai resource queue builder
paperclipai resource order builder --run-ids <runId>,<runId>
```

## Board UI

Limits, Concurrency (`/limits/concurrency`) lists each
resource with its slots in use and the runs that wait. The board adds, edits
and archives a resource there, chooses the agent that sets the queue order, and
moves a waiting run up or down. An agent's run policy has a "Resources" field
that takes resource keys separated by commas. A task's properties panel has a
"Resources" row that adds or removes the task's own resources; resources from the
agent's run policy are not shown there. The row is hidden when the company has no
resource limits. Removing a resource does not stop the task: a waiting run can
start without that slot at the next dispatch, and keeps its place in the queue
view until then. A queued run that waits for a
resource shows "Waiting for <name>" with its place in line.

## Known limits

- A run that needs several resources can move between their queues and lose
  its arrival place each time.
- A waiter that another gate holds back counts as able to start until dispatch
  offers it and it leaves the queue. A run that is held only for a moment also
  loses its arrival place and rank.
- The prioritiser is not woken when a run leaves the queue or when only one
  run waits.
