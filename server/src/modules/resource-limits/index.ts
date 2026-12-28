import type { Db } from "@paperclipai/db";
import { createPostgresResourceLimitStore } from "./adapters/postgres.js";
import { createResourceLimitCommands } from "./application/resource-limits.js";

export type { ResourceLimitRecord, ResourceLimitResult, ResourceLimitActor } from "./application/resource-limits.js";
export type { ResourceWaitPlace, QueueEntryRow } from "./adapters/postgres.js";
// Queue reads and the prioritiser's order; the route checks who may call them.
export { contendedPrioritisers, readResourceQueue, orderResourceQueue } from "./adapters/postgres.js";
// The claim gate and its companions run inside the caller's transaction.
export {
  ResourceSlotsFull, assertResourceSlotsFree, leaveResourceWaits, recordResourceWait, runHoldsResourceSlot, resourceWaitPlaces,
} from "./adapters/postgres.js";

/**
 * Resource limits own named company resources with a fixed number of slots, the
 * queue of runs waiting for one, and the gate that run claims call. A slot is
 * held by a running run only, so every way a run ends frees it.
 */
export function createResourceLimits(db: Db, deps: { notifyDispatch(tx: Db, companyId: string): Promise<void> }) {
  return createResourceLimitCommands<Db>(createPostgresResourceLimitStore(db), deps);
}
