/** One run in a resource's queue, as plain facts. */
export type QueueWaiter = {
  runId: string;
  /** The prioritiser's rank. Null: default order, after every ranked run. */
  rank: number | null;
  /** Task priority, lower first (critical 0 … low 3; no task 4). */
  priorityRank: number;
  waitingSince: Date;
  /** The run could start now if it had a slot: still queued, agent ready and under its own limit. */
  startable: boolean;
};

export const NO_TASK_PRIORITY_RANK = 4;

export function taskPriorityRank(priority: string | null | undefined): number {
  switch (priority) {
    case "critical": return 0;
    case "high": return 1;
    case "medium": return 2;
    case "low": return 3;
    default: return NO_TASK_PRIORITY_RANK;
  }
}

/** Admission order: prioritiser rank, then task priority, then arrival, then run ID. */
export function compareWaiters(a: QueueWaiter, b: QueueWaiter): number {
  if (a.rank !== b.rank) {
    if (a.rank === null) return 1;
    if (b.rank === null) return -1;
    return a.rank - b.rank;
  }
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  const arrival = a.waitingSince.getTime() - b.waitingSince.getTime();
  if (arrival !== 0) return arrival;
  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

export function orderWaiters<W extends QueueWaiter>(waiters: readonly W[]): W[] {
  return [...waiters].sort(compareWaiters);
}

export type AdmissionDecision = { admit: boolean; freeSlots: number; /** 1-based place among all waiters. */ position: number };

/**
 * Whether `candidate` may take a slot now. It may when it is within the first
 * `freeSlots` startable waiters; a waiter that cannot start does not block the
 * runs behind it. `waiters` may or may not already contain the candidate.
 */
export function decideAdmission(input: { slots: number; heldCount: number; waiters: readonly QueueWaiter[]; candidate: QueueWaiter }):
AdmissionDecision {
  const freeSlots = Math.max(0, input.slots - input.heldCount);
  const ordered = orderWaiters([...input.waiters.filter(waiter => waiter.runId !== input.candidate.runId), input.candidate]);
  const position = ordered.findIndex(waiter => waiter.runId === input.candidate.runId) + 1;
  const ahead = ordered.slice(0, position - 1).filter(waiter => waiter.startable).length;
  return { admit: ahead < freeSlots, freeSlots, position };
}

/** Collects resource keys from the agent's and the task's declarations, without duplicates. */
export function requiredResourceKeys(...declarations: unknown[]): string[] {
  const keys = new Set<string>();
  for (const declaration of declarations) {
    if (!Array.isArray(declaration)) continue;
    for (const key of declaration) if (typeof key === "string" && key.trim()) keys.add(key.trim());
  }
  return [...keys].sort();
}
