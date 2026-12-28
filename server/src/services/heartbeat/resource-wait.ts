import { heartbeatRuns, resourceSlotClaims, type Db } from "@paperclipai/db";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { contendedPrioritisers, leaveResourceWaits, recordResourceWait, type ResourceSlotsFull } from "../../modules/resource-limits/index.js";
import { notifyQueuedRunDispatch } from "../run-dispatch-notifications.js";

type RefusedRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId">;

/**
 * A run claim was refused for want of a resource slot: the run stays queued and
 * takes its place in the queue of each refusing resource. When that makes it
 * leave another resource's queue, the run behind it there may be able to start,
 * so queued-run dispatch is registered before the write, in its transaction.
 * A waiting run is started again by the dispatch a freed slot registers
 * (`writeRunStatus`, a raised limit), never by a timer.
 */
export async function parkRunForResources(db: Db, run: RefusedRun, refusal: ResourceSlotsFull) {
  const resourceIds = refusal.blocked.map(entry => entry.resourceId);
  return db.transaction(async (tx) => {
    const [leaving] = await tx.select({ id: resourceSlotClaims.id }).from(resourceSlotClaims).where(and(
      eq(resourceSlotClaims.runId, run.id), eq(resourceSlotClaims.state, "waiting"),
      notInArray(resourceSlotClaims.resourceId, resourceIds))).limit(1);
    if (leaving) await notifyQueuedRunDispatch(tx, { companyId: run.companyId });
    return recordResourceWait(tx as unknown as Db, { companyId: run.companyId, runId: run.id, resourceIds });
  });
}

/**
 * These runs were offered a start and something other than a resource holds
 * them (a budget, an unfinished predecessor, a paused provider). They leave
 * every resource queue, because a waiting run that cannot start would keep a
 * free slot from the runs behind it. A run takes a new place when its claim
 * next reaches the resource gate and is refused. Dispatch is registered only
 * when a run did leave a queue, so runs that stay held cause no more passes.
 */
export async function leaveResourceQueues(db: Db, companyId: string, runIds: string[]) {
  if (runIds.length === 0) return;
  const waiting = and(eq(resourceSlotClaims.companyId, companyId), inArray(resourceSlotClaims.runId, runIds),
    eq(resourceSlotClaims.state, "waiting"));
  const [leaving] = await db.select({ id: resourceSlotClaims.id }).from(resourceSlotClaims).where(waiting).limit(1);
  if (!leaving) return;
  await db.transaction(async (tx) => {
    await notifyQueuedRunDispatch(tx, { companyId });
    await leaveResourceWaits(tx as unknown as Db, { companyId, runIds });
  });
}

export const RESOURCE_QUEUE_CHANGED_WAKE_REASON = "resource_queue_changed";
export const resourceQueueTaskKey = (resourceId: string) => `resource-queue:${resourceId}`;

type EnqueueWakeup = (agentId: string, options: {
  source: "automation"; triggerDetail: "system"; reason: string; payload: Record<string, unknown>;
  contextSnapshot: Record<string, unknown>; allowRunCoalescing: false;
}) => Promise<unknown>;

/**
 * A run joined the queue of these resources. Each one with a prioritiser agent
 * and more than one waiting run wakes that agent to order the queue. A wake
 * that has not started yet will read the newest queue, so no second one is
 * queued behind it; a wake that is already running may have read the queue
 * before this change, so it gets a successor. The queue never waits for the
 * prioritiser, so a wake that fails only leaves the default order in place.
 */
export async function wakeResourcePrioritisers(db: Db, enqueueWakeup: EnqueueWakeup, companyId: string, resourceIds: string[]) {
  for (const entry of await contendedPrioritisers(db, companyId, resourceIds)) {
    const taskKey = resourceQueueTaskKey(entry.resourceId);
    const [pending] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, entry.prioritiserAgentId), eq(heartbeatRuns.status, "queued"),
      sql`${heartbeatRuns.contextSnapshot}->>'taskKey' = ${taskKey}`)).limit(1);
    if (pending) continue;
    const context = { taskKey, resourceId: entry.resourceId, resourceKey: entry.key, waitingCount: entry.waitingCount };
    await enqueueWakeup(entry.prioritiserAgentId, { source: "automation", triggerDetail: "system",
      reason: RESOURCE_QUEUE_CHANGED_WAKE_REASON, payload: context, contextSnapshot: context, allowRunCoalescing: false });
  }
}
