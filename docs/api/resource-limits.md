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
