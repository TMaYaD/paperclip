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

Order of the queue: the prioritiser's rank (ranked runs first), then task
priority, then arrival. Until the prioritiser API exists, every rank is empty
and the order is task priority, then arrival.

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

`PATCH` takes `name`, `description`, `slots`, `prioritiserAgentId` and
`archived`. Archiving stops the limit and clears its queue; the key stays
taken. Each resource reports `heldCount` and `waitingCount`.

```sh
paperclipai resource list
paperclipai resource create --payload-json '{"key":"builder","name":"Build machine","slots":2}'
paperclipai resource update builder --payload-json '{"slots":3}'
```

## Known limits

- A run that needs several resources can move between their queues and lose
  its arrival place each time.
- A waiter that another gate holds back while it stays `queued` (a temporary
  budget hold) still counts as able to start. The liveness re-drive bounds the
  delay.
- `prioritiserAgentId` is stored but nothing wakes the agent or accepts an
  order yet.
