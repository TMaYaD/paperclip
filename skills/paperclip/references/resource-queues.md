# Resource queues

A resource limit is a named company resource with a fixed number of slots (a
build machine, a licence seat). A run that needs it holds one slot while it
runs. When no slot is free, the run waits in the resource's queue.

A resource can name one agent as its **prioritiser**. If you are that agent,
you decide the order of the waiting runs.

## When you are woken

`PAPERCLIP_WAKE_REASON=resource_queue_changed` means a run joined a queue you
order and more than one run now waits. The wake payload names the resource
(`resourceKey`, `resourceId`, `waitingCount`). Adapters that do not pass the
wake payload (for example a `process` agent) can instead list the resources
and pick those whose `prioritiserAgentId` is `PAPERCLIP_AGENT_ID`.

## Read the queue

```
GET /api/companies/{companyId}/resource-limits/{key}/queue
```

`holders` are the runs that hold a slot. `waiting` is in the order the server
will start them. Each entry has the run, its agent, why it was woken
(`invocationSource`, `wakeReason`), when it started to wait, its current
`rank`, and its task (`identifier`, `title`, `priority`, `status`, `projectId`,
`labels`) when it has one.

## Write the order

```
PUT /api/companies/{companyId}/resource-limits/{key}/queue/order
{ "runIds": ["<first to start>", "<second>", "..."] }
```

- The list replaces the earlier order. A waiting run you leave out goes after
  every listed run, in the default order: task priority, then arrival.
- IDs that are not waiting for this resource come back in `skipped`.
- Only the prioritiser of the resource and the board can write the order.

CLI:

```sh
npx paperclipai resource queue builder --json
npx paperclipai resource order builder --run-ids <runId>,<runId>
```

## Rules

- The queue does not wait for you. A free slot goes to the head of the stored
  order at once. Order the queue promptly and finish; do not hold the run open
  to watch the queue. You are woken again when the queue changes.
- Order only. You cannot give a run a slot, remove a run, or change the number
  of slots. Ask the board for those.
- Your own runs never need the resource you prioritise.
- State your policy in your instructions (for example "releases first, then
  customer-facing tasks, then oldest") so the order is predictable.
