# Resource limits

A resource limit is a named company resource with a fixed number of slots. A
run that needs it holds one slot while it runs and waits in a queue when none
is free. See `doc/resource-limits.md` for how runs declare, claim and release.

## Endpoints

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/companies/{companyId}/resource-limits` | `?includeArchived=true` adds archived limits |
| GET | `/api/companies/{companyId}/resource-limits/{key}` | |
| POST | `/api/companies/{companyId}/resource-limits` | board only; `409` when the key is taken |
| PATCH | `/api/companies/{companyId}/resource-limits/{key}` | board only |
| GET | `/api/companies/{companyId}/resource-limits/{key}/queue` | holders and waiting runs in admission order |
| PUT | `/api/companies/{companyId}/resource-limits/{key}/queue/order` | the resource's prioritiser agent or the board |

## Create

```json
{ "key": "builder", "name": "Build machine", "slots": 2, "description": null, "prioritiserAgentId": null }
```

`key` is lowercase kebab-case and cannot change. `slots` is 0 to 10000; 0
admits no run. `prioritiserAgentId` must be an agent of the company (`422`
otherwise).

## Update

Any of `name`, `description`, `slots`, `prioritiserAgentId`, `archived`.

## Resource

```json
{
  "id": "…", "companyId": "…", "key": "builder", "name": "Build machine", "description": null,
  "slots": 2, "prioritiserAgentId": null, "archivedAt": null,
  "heldCount": 2, "waitingCount": 3, "createdAt": "…", "updatedAt": "…"
}
```

## Declaring a need

- Agent: `runtimeConfig.resources: ["builder"]`
- Task: `executionPolicy.resources: ["builder"]`

## Queue

`GET …/queue` returns `{ resource, holders, waiting }`. Each entry:

```json
{
  "runId": "…", "state": "waiting", "position": 1, "rank": null,
  "waitingSince": "…", "heldAt": null, "agentId": "…", "agentName": "Builder",
  "invocationSource": "assignment", "wakeReason": "issue_assigned",
  "task": { "id": "…", "identifier": "ACME-12", "title": "…", "priority": "high", "status": "todo", "projectId": null, "labels": {} }
}
```

## Order

```json
PUT …/queue/order
{ "runIds": ["<first>", "<second>"] }
```

Returns `{ "ranked": [...], "skipped": [...] }`. The list replaces the stored
order. Waiting runs that are not listed follow the listed ones in the default
order (task priority, then arrival). `403` for an agent that is not the
resource's prioritiser.
