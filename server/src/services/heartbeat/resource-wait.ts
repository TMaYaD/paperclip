import { heartbeatRuns, resourceSlotClaims, type Db } from "@paperclipai/db";
import { and, eq, notInArray } from "drizzle-orm";
import { recordResourceWait, type ResourceSlotsFull } from "../../modules/resource-limits/index.js";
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
