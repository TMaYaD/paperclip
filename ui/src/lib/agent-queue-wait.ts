import type { ExecutionAgentQueue, ExecutionProjection, ExecutionResourceQueue } from "@paperclipai/shared";
import { agentDetailHref } from "../pages/agent-detail-navigation";
import { limitsSectionHref } from "./limits-navigation";
import { agentRouteRef } from "./utils";

/** The server's explanation that a run waits for a free slot of its agent. */
export function agentQueueWaitOf(
  execution: Pick<ExecutionProjection, "cause" | "agentQueue"> | null | undefined,
): ExecutionAgentQueue | null {
  return execution?.cause === "agent_at_capacity" && execution.agentQueue ? execution.agentQueue : null;
}

/** A run the server accepted but never started: it waits, it is not working. */
export function isWaitingToStart(run: { status: string; startedAt?: string | Date | null }): boolean {
  return run.status === "queued" && !run.startedAt;
}

/** "Waiting for Codie", "20 slots max", "41 of 295 in line". */
export function agentQueueWaitParts(queue: ExecutionAgentQueue): [string, string, string] {
  return [
    `Waiting for ${queue.agentName}`,
    `${queue.maxConcurrentRuns} ${queue.maxConcurrentRuns === 1 ? "slot" : "slots"} max`,
    `${queue.position} of ${queue.queuedCount} in line`,
  ];
}

/** Where the agent's concurrency limit is edited (its run policy, in the Advanced view). */
export function agentQueueConfigureHref(queue: Pick<ExecutionAgentQueue, "agentId" | "agentName">): string {
  return agentDetailHref(agentRouteRef({ id: queue.agentId, name: queue.agentName }), "advanced");
}

/** A queued run's wait for a slot: of its agent, or of a company resource limit. */
export type QueueWait = ExecutionAgentQueue | ExecutionResourceQueue;

export const RESOURCE_LIMITS_PATH = limitsSectionHref("concurrency");

export function isResourceQueueWait(queue: QueueWait): queue is ExecutionResourceQueue {
  return "resourceKey" in queue;
}

/** The server's explanation that a run waits for a slot. A resource wait is named first: the agent already has room. */
export function queueWaitOf(
  execution: Pick<ExecutionProjection, "cause" | "agentQueue" | "resourceQueue"> | null | undefined,
): QueueWait | null {
  if (execution?.cause === "resource_at_capacity" && execution.resourceQueue) return execution.resourceQueue;
  return agentQueueWaitOf(execution);
}

/** "Waiting for Build machine", "2 slots", "3 of 5 in line"; or the agent's own line. */
export function queueWaitParts(queue: QueueWait): [string, string, string] {
  if (!isResourceQueueWait(queue)) return agentQueueWaitParts(queue);
  return [
    `Waiting for ${queue.resourceName}`,
    `${queue.slots} ${queue.slots === 1 ? "slot" : "slots"}`,
    `${queue.position} of ${queue.waitingCount} in line`,
  ];
}

/** Where the limit behind the wait is edited, and what the link is called. */
export function queueWaitConfigure(queue: QueueWait): { href: string; label: string } {
  return isResourceQueueWait(queue)
    ? { href: RESOURCE_LIMITS_PATH, label: `Configure the ${queue.resourceName} resource limit` }
    : { href: agentQueueConfigureHref(queue), label: `Configure ${queue.agentName}'s concurrent run limit` };
}
