import { agents, heartbeatRuns, issues, resourceLimits, resourceSlotClaims, type Db } from "@paperclipai/db";
import { and, asc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { maxConcurrentRunsSql } from "../../../services/heartbeat/timer-policy.js";
import { retryTransientLockContention } from "../../../services/transient-lock-contention.js";
import {
  decideAdmission, orderWaiters, requiredResourceKeys, taskPriorityRank, type QueueWaiter,
} from "../domain/admission.js";

const claims = resourceSlotClaims;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE_RUN_STATUSES = ["queued", "scheduled_retry", "running"];
const NOT_READY_AGENT_STATUSES = ["paused", "terminated", "pending_approval"];

function assertTransaction(tx: Db) {
  if (!("nestedIndex" in tx)) throw new Error("Resource slot admission requires a database transaction");
}

/**
 * Every write to `resource_slot_claims` first locks the resources it touches,
 * in ascending ID order. The writers of one queue then take turns, so they
 * cannot deadlock over the order in which they reach its rows. A transaction
 * that also locks a run locks the run before the resources, as a claim does.
 */
async function lockResources(tx: Db, resourceIds: string[]) {
  if (resourceIds.length === 0) return;
  await tx.select({ id: resourceLimits.id }).from(resourceLimits).where(inArray(resourceLimits.id, resourceIds))
    .orderBy(asc(resourceLimits.id)).for("no key update");
}

export type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "issueId" | "contextSnapshot">;
export type ResourceRow = typeof resourceLimits.$inferSelect;

/** The run needs a slot of each listed resource and at least one has none for it. The run stays queued. */
export class ResourceSlotsFull extends Error {
  constructor(readonly runId: string, readonly blocked: Array<{ resourceId: string; key: string; position: number }>) {
    super(`No free slot for ${blocked.map(entry => entry.key).join(", ")}.`);
    this.name = "ResourceSlotsFull";
  }
}

function runIssueId(run: ClaimingRun): string | null {
  const fromContext = (run.contextSnapshot as Record<string, unknown> | null)?.issueId;
  const id = run.issueId ?? (typeof fromContext === "string" ? fromContext : null);
  return id && UUID.test(id) ? id : null;
}

/**
 * The active resources the run needs, from its agent's runtime config and its
 * task's execution policy, read now so a changed declaration applies to runs
 * already queued. A resource never limits its own prioritiser. `lock` takes the
 * rows in ascending ID order, which is the lock order for several resources.
 */
export async function requiredResources(tx: Db, run: ClaimingRun, options: { lock?: boolean } = {}) {
  const issueId = runIssueId(run);
  const [agent] = await tx.select({ declared: sql<unknown>`${agents.runtimeConfig}->'resources'` }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  const [issue] = issueId
    ? await tx.select({ declared: sql<unknown>`${issues.executionPolicy}->'resources'`, priority: issues.priority }).from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
    : [];
  const keys = requiredResourceKeys(agent?.declared, issue?.declared);
  const priorityRank = taskPriorityRank(issue?.priority);
  if (keys.length === 0) return { resources: [] as ResourceRow[], unknownKeys: [] as string[], priorityRank };
  const query = tx.select().from(resourceLimits)
    .where(and(eq(resourceLimits.companyId, run.companyId), inArray(resourceLimits.key, keys), isNull(resourceLimits.archivedAt)))
    .orderBy(asc(resourceLimits.id));
  const rows = await (options.lock ? query.for("no key update") : query);
  const found = new Set(rows.map(row => row.key));
  return {
    resources: rows.filter(row => row.prioritiserAgentId !== run.agentId),
    unknownKeys: keys.filter(key => !found.has(key)),
    priorityRank,
  };
}

type WaiterRow = QueueWaiter & { resourceId: string };

/** Waiting runs of the resources, with the facts the order and the startable filter need. */
async function loadWaiters(tx: Db, resourceIds: string[]): Promise<WaiterRow[]> {
  if (resourceIds.length === 0) return [];
  const runningForAgent = sql<number>`(select count(*) from ${heartbeatRuns} agent_running
    where agent_running.agent_id = ${agents.id} and agent_running.status = 'running')`;
  const rows = await tx.select({
    resourceId: claims.resourceId, runId: claims.runId, rank: claims.rank, waitingSince: claims.waitingSince,
    priority: issues.priority,
    startable: sql<boolean>`(${heartbeatRuns.status} = 'queued' and ${agents.lifecycleState} = 'ready'
      and ${agents.status} not in (${sql.join(NOT_READY_AGENT_STATUSES.map(status => sql`${status}`), sql`, `)})
      and ${runningForAgent} < ${maxConcurrentRunsSql()})`,
  }).from(claims)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, claims.runId))
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .leftJoin(issues, sql`${issues.id}::text = coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')`)
    .where(and(inArray(claims.resourceId, resourceIds), eq(claims.state, "waiting"),
      inArray(heartbeatRuns.status, ["queued", "scheduled_retry"])));
  return rows.map(row => ({ resourceId: row.resourceId, runId: row.runId, rank: row.rank, waitingSince: row.waitingSince,
    priorityRank: taskPriorityRank(row.priority), startable: Boolean(row.startable) }));
}

/** Slots taken per resource: `held` rows whose run is running. */
async function heldCounts(tx: Db, resourceIds: string[], exceptRunId?: string): Promise<Map<string, number>> {
  if (resourceIds.length === 0) return new Map();
  const rows = await tx.select({ resourceId: claims.resourceId, count: sql<number>`count(*)::int` }).from(claims)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, claims.runId))
    .where(and(inArray(claims.resourceId, resourceIds), eq(claims.state, "held"), eq(heartbeatRuns.status, "running"),
      exceptRunId ? ne(claims.runId, exceptRunId) : undefined))
    .groupBy(claims.resourceId);
  return new Map(rows.map(row => [row.resourceId, Number(row.count)]));
}

/**
 * The resource gate of a run claim. Call it in the claim transaction, after the
 * agent slot check and before the run is written `running`. It locks the run's
 * resources, drops rows of ended runs, and either marks a slot `held` for every
 * resource or throws `ResourceSlotsFull` having changed nothing the caller
 * keeps (the caller's transaction rolls back).
 */
export async function assertResourceSlotsFree(tx: Db, run: ClaimingRun, now: Date) {
  assertTransaction(tx);
  const { resources, priorityRank } = await requiredResources(tx, run, { lock: true });
  if (resources.length === 0) return;
  const resourceIds = resources.map(resource => resource.id);
  // A row whose run ended holds nothing; a `held` row whose run is not running was returned to the queue.
  await tx.delete(claims).where(and(inArray(claims.resourceId, resourceIds),
    sql`not exists (select 1 from ${heartbeatRuns} where ${heartbeatRuns.id} = ${claims.runId}
      and ${heartbeatRuns.status} in (${sql.join(LIVE_RUN_STATUSES.map(status => sql`${status}`), sql`, `)}))`));
  await tx.update(claims).set({ state: "waiting", heldAt: null }).where(and(inArray(claims.resourceId, resourceIds),
    eq(claims.state, "held"),
    sql`exists (select 1 from ${heartbeatRuns} where ${heartbeatRuns.id} = ${claims.runId} and ${heartbeatRuns.status} <> 'running')`));

  const held = await heldCounts(tx, resourceIds, run.id);
  const waiters = await loadWaiters(tx, resourceIds);
  const blocked: ResourceSlotsFull["blocked"] = [];
  for (const resource of resources) {
    const queue = waiters.filter(waiter => waiter.resourceId === resource.id);
    const own = queue.find(waiter => waiter.runId === run.id);
    const candidate: QueueWaiter = { runId: run.id, rank: own?.rank ?? null, priorityRank,
      waitingSince: own?.waitingSince ?? now, startable: true };
    const decision = decideAdmission({ slots: resource.slots, heldCount: held.get(resource.id) ?? 0, waiters: queue, candidate });
    if (!decision.admit) blocked.push({ resourceId: resource.id, key: resource.key, position: decision.position });
  }
  if (blocked.length > 0) throw new ResourceSlotsFull(run.id, blocked);
  await tx.insert(claims)
    .values(resources.map(resource => ({ companyId: run.companyId, resourceId: resource.id, runId: run.id, state: "held", heldAt: now })))
    .onConflictDoUpdate({ target: [claims.resourceId, claims.runId], set: { state: "held", heldAt: now } });
}

/**
 * Records where a refused run waits: exactly the resources that refused it. A
 * run does not keep a place at a resource that would admit it, so it cannot
 * block that queue while it waits for another. Returns the resources it newly
 * waits for and whether it left a queue (which may let the next run in).
 */
export async function recordResourceWait(tx: Db, input: { companyId: string; runId: string; resourceIds: string[] }) {
  assertTransaction(tx);
  // The insert below needs this lock for its foreign key. Taken after the
  // resources, it could deadlock with a claim of the same run.
  await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, input.runId)).for("key share");
  const leaving = (await tx.select({ resourceId: claims.resourceId }).from(claims)
    .where(and(eq(claims.runId, input.runId), eq(claims.state, "waiting"),
      input.resourceIds.length > 0 ? notInArray(claims.resourceId, input.resourceIds) : undefined))).map(row => row.resourceId);
  await lockResources(tx, [...input.resourceIds, ...leaving]);
  const left = leaving.length === 0 ? [] : await tx.delete(claims)
    .where(and(eq(claims.runId, input.runId), eq(claims.state, "waiting"), inArray(claims.resourceId, leaving)))
    .returning({ resourceId: claims.resourceId });
  const joined = input.resourceIds.length === 0 ? [] : await tx.insert(claims)
    .values(input.resourceIds.map(resourceId => ({ companyId: input.companyId, resourceId, runId: input.runId, state: "waiting" })))
    .onConflictDoNothing({ target: [claims.resourceId, claims.runId] })
    .returning({ resourceId: claims.resourceId });
  return { joinedResourceIds: joined.map(row => row.resourceId), leftResourceIds: left.map(row => row.resourceId) };
}

/** Takes the runs out of every queue they wait in. */
export async function leaveResourceWaits(tx: Db, input: { companyId: string; runIds: string[] }) {
  assertTransaction(tx);
  if (input.runIds.length === 0) return;
  const waiting = and(eq(claims.companyId, input.companyId), inArray(claims.runId, input.runIds), eq(claims.state, "waiting"));
  const resourceIds = (await tx.selectDistinct({ resourceId: claims.resourceId }).from(claims).where(waiting)).map(row => row.resourceId);
  if (resourceIds.length === 0) return;
  await lockResources(tx, resourceIds);
  await tx.delete(claims).where(and(waiting, inArray(claims.resourceId, resourceIds)));
}

/** Whether the run has a `held` row, read before the run leaves `running`. */
export async function runHoldsResourceSlot(tx: Pick<Db, "select">, runId: string): Promise<boolean> {
  const [row] = await tx.select({ id: claims.id }).from(claims)
    .where(and(eq(claims.runId, runId), eq(claims.state, "held"))).limit(1);
  return Boolean(row);
}

export type ResourceWaitPlace = { runId: string; resource: ResourceRow; heldCount: number; position: number; waitingCount: number };

/** For queued runs: the first resource each one waits for and its place there. Runs that wait for none are absent. */
export async function resourceWaitPlaces(db: Db, companyId: string, runIds: string[]): Promise<Map<string, ResourceWaitPlace>> {
  const places = new Map<string, ResourceWaitPlace>();
  if (runIds.length === 0) return places;
  const own = await db.select({ runId: claims.runId, resourceId: claims.resourceId }).from(claims)
    .where(and(eq(claims.companyId, companyId), inArray(claims.runId, runIds), eq(claims.state, "waiting")))
    .orderBy(asc(claims.resourceId));
  if (own.length === 0) return places;
  const resourceIds = [...new Set(own.map(row => row.resourceId))];
  const resources = await db.select().from(resourceLimits)
    .where(and(eq(resourceLimits.companyId, companyId), inArray(resourceLimits.id, resourceIds)));
  const held = await heldCounts(db, resourceIds);
  const waiters = await loadWaiters(db, resourceIds);
  for (const row of own) {
    if (places.has(row.runId)) continue;
    const resource = resources.find(candidate => candidate.id === row.resourceId);
    if (!resource) continue;
    const queue = orderWaiters(waiters.filter(waiter => waiter.resourceId === row.resourceId));
    const position = queue.findIndex(waiter => waiter.runId === row.runId) + 1;
    if (position === 0) continue;
    places.set(row.runId, { runId: row.runId, resource, heldCount: held.get(row.resourceId) ?? 0, position, waitingCount: queue.length });
  }
  return places;
}

export type ResourceWithCounts = ResourceRow & { heldCount: number; waitingCount: number };

async function withCounts(db: Db, rows: ResourceRow[]): Promise<ResourceWithCounts[]> {
  const ids = rows.map(row => row.id);
  const held = await heldCounts(db, ids);
  const waiters = await loadWaiters(db, ids);
  return rows.map(row => ({ ...row, heldCount: held.get(row.id) ?? 0,
    waitingCount: waiters.filter(waiter => waiter.resourceId === row.id).length }));
}

export type ResourceLimitValues = { key: string; name: string; description: string | null; slots: number;
  prioritiserAgentId: string | null; createdByAgentId: string | null; createdByUserId: string | null };
export type ResourceLimitChange = Partial<Pick<ResourceLimitValues, "name" | "description" | "slots" | "prioritiserAgentId">>
  & { archived?: boolean };

export function createPostgresResourceLimitStore(db: Db) {
  return {
    async list(companyId: string, options: { includeArchived?: boolean } = {}) {
      const rows = await db.select().from(resourceLimits)
        .where(and(eq(resourceLimits.companyId, companyId), options.includeArchived ? undefined : isNull(resourceLimits.archivedAt)))
        .orderBy(asc(resourceLimits.key));
      return withCounts(db, rows);
    },

    async findByKey(companyId: string, key: string) {
      const [row] = await db.select().from(resourceLimits)
        .where(and(eq(resourceLimits.companyId, companyId), eq(resourceLimits.key, key)));
      return row ? (await withCounts(db, [row]))[0]! : null;
    },

    async agentInCompany(companyId: string, agentId: string) {
      const [row] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
      return Boolean(row);
    },

    /** Null when the key is taken. */
    async insert(companyId: string, values: ResourceLimitValues) {
      const [row] = await db.insert(resourceLimits).values({ companyId, ...values })
        .onConflictDoNothing({ target: [resourceLimits.companyId, resourceLimits.key] }).returning();
      return row ? { ...row, heldCount: 0, waitingCount: 0 } : null;
    },

    /**
     * Stores the change under the resource lock. `beforeWrite` runs in the same
     * transaction, before the write, when the change can admit waiting runs.
     */
    async update(companyId: string, key: string, change: ResourceLimitChange,
      beforeWrite: (tx: Db, effect: { mayAdmit: boolean }) => Promise<void>) {
      return db.transaction(async (tx) => {
        const [current] = await tx.select().from(resourceLimits)
          .where(and(eq(resourceLimits.companyId, companyId), eq(resourceLimits.key, key))).for("no key update");
        if (!current) return null;
        const archivedAt = change.archived === undefined ? current.archivedAt : change.archived ? current.archivedAt ?? new Date() : null;
        const slots = change.slots ?? current.slots;
        // More slots, or a resource that no longer limits anything, can let waiting runs start.
        const mayAdmit = slots > current.slots || (archivedAt === null) !== (current.archivedAt === null);
        await beforeWrite(tx as unknown as Db, { mayAdmit });
        const [row] = await tx.update(resourceLimits).set({
          ...(change.name !== undefined ? { name: change.name } : {}),
          ...(change.description !== undefined ? { description: change.description } : {}),
          ...(change.prioritiserAgentId !== undefined ? { prioritiserAgentId: change.prioritiserAgentId } : {}),
          slots, archivedAt, updatedAt: new Date(),
        }).where(eq(resourceLimits.id, current.id)).returning();
        if (archivedAt && !current.archivedAt) await tx.delete(claims).where(eq(claims.resourceId, current.id));
        return { before: current, after: row! };
      });
    },
  };
}

export type ResourceLimitStore = ReturnType<typeof createPostgresResourceLimitStore>;

/** Of the given resources, those with a prioritiser and more than one waiting run: an order would matter. */
export async function contendedPrioritisers(db: Db, companyId: string, resourceIds: string[]) {
  if (resourceIds.length === 0) return [];
  const rows = await db.select().from(resourceLimits).where(and(eq(resourceLimits.companyId, companyId),
    inArray(resourceLimits.id, resourceIds), isNull(resourceLimits.archivedAt)));
  const withPrioritiser = rows.filter(row => row.prioritiserAgentId);
  const waiters = await loadWaiters(db, withPrioritiser.map(row => row.id));
  return withPrioritiser.map(row => ({ resourceId: row.id, key: row.key, prioritiserAgentId: row.prioritiserAgentId!,
    waitingCount: waiters.filter(waiter => waiter.resourceId === row.id).length }))
    .filter(entry => entry.waitingCount > 1);
}

export type QueueEntryRow = {
  runId: string; state: "held" | "waiting"; position: number | null; rank: number | null; waitingSince: Date; heldAt: Date | null;
  agentId: string; agentName: string | null; invocationSource: string | null; wakeReason: string | null;
  task: { id: string; identifier: string | null; title: string; priority: string; status: string; projectId: string | null;
    labels: Record<string, string> } | null;
};

/** The resource with its holders and its waiting runs in admission order. Null when the key is unknown. */
export async function readResourceQueue(db: Db, companyId: string, key: string) {
  const [resource] = await db.select().from(resourceLimits)
    .where(and(eq(resourceLimits.companyId, companyId), eq(resourceLimits.key, key)));
  if (!resource) return null;
  const rows = await db.select({
    runId: claims.runId, state: claims.state, rank: claims.rank, waitingSince: claims.waitingSince, heldAt: claims.heldAt,
    runStatus: heartbeatRuns.status, agentId: heartbeatRuns.agentId, agentName: agents.name,
    invocationSource: heartbeatRuns.invocationSource,
    wakeReason: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'wakeReason'`,
    taskId: issues.id, identifier: issues.identifier, title: issues.title, priority: issues.priority, status: issues.status,
    projectId: issues.projectId, labels: issues.kvLabels,
  }).from(claims)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, claims.runId))
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .leftJoin(issues, sql`${issues.id}::text = coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')`)
    .where(and(eq(claims.resourceId, resource.id), sql`(
      (${claims.state} = 'held' and ${heartbeatRuns.status} = 'running')
      or (${claims.state} = 'waiting' and ${heartbeatRuns.status} in ('queued', 'scheduled_retry')))`));
  const entry = (row: typeof rows[number], position: number | null): QueueEntryRow => ({
    runId: row.runId, state: row.state as "held" | "waiting", position, rank: row.rank, waitingSince: row.waitingSince,
    heldAt: row.heldAt, agentId: row.agentId, agentName: row.agentName, invocationSource: row.invocationSource,
    wakeReason: row.wakeReason,
    task: row.taskId ? { id: row.taskId, identifier: row.identifier, title: row.title!, priority: row.priority!, status: row.status!,
      projectId: row.projectId, labels: row.labels ?? {} } : null,
  });
  const order = orderWaiters(rows.filter(row => row.state === "waiting").map(row => ({ runId: row.runId, rank: row.rank,
    priorityRank: taskPriorityRank(row.priority), waitingSince: row.waitingSince, startable: true })));
  const byRun = new Map(rows.map(row => [row.runId, row]));
  const holders = rows.filter(row => row.state === "held")
    .sort((a, b) => (a.heldAt?.getTime() ?? 0) - (b.heldAt?.getTime() ?? 0)).map(row => entry(row, null));
  return { resource: { ...resource, heldCount: holders.length, waitingCount: order.length },
    holders, waiting: order.map((waiter, index) => entry(byRun.get(waiter.runId)!, index + 1)) };
}

/**
 * Stores the prioritiser's order: the listed waiting runs get rank 0, 1, 2 …
 * and every other waiting run returns to the default order. `beforeWrite` runs
 * in the transaction, before the write, when a slot is free (the new head may
 * be able to start). It runs again when the database cancels the transaction
 * for lock contention and the save is repeated.
 */
export async function orderResourceQueue(db: Db, input: { companyId: string; key: string; runIds: string[] },
  beforeWrite: (tx: Db, effect: { slotFree: boolean }) => Promise<void>) {
  return retryTransientLockContention(() => db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    const [resource] = await tx.select().from(resourceLimits)
      .where(and(eq(resourceLimits.companyId, input.companyId), eq(resourceLimits.key, input.key))).for("no key update");
    if (!resource) return null;
    const waiting = new Set((await loadWaiters(tx, [resource.id])).map(waiter => waiter.runId));
    const ranked = [...new Set(input.runIds)].filter(runId => waiting.has(runId));
    const skipped = [...new Set(input.runIds)].filter(runId => !waiting.has(runId));
    const held = (await heldCounts(tx, [resource.id])).get(resource.id) ?? 0;
    await beforeWrite(tx, { slotFree: held < resource.slots });
    // One statement for the whole queue: the place in the list, or null for a run that is not in it.
    const rank = ranked.length === 0 ? sql`null`
      : sql`array_position(array[${sql.join(ranked.map(runId => sql`${runId}`), sql`, `)}]::uuid[], ${claims.runId}) - 1`;
    await tx.update(claims).set({ rank }).where(and(eq(claims.resourceId, resource.id), eq(claims.state, "waiting")));
    return { resource, ranked, skipped };
  }));
}
