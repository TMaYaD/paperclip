/** A named company resource with a fixed number of slots that runs hold while they run. */
export interface ResourceLimit {
  id: string;
  companyId: string;
  key: string;
  name: string;
  description: string | null;
  /** How many runs may hold the resource at once. Zero admits none. */
  slots: number;
  /** The agent that orders the waiting runs; null uses the default order only. */
  prioritiserAgentId: string | null;
  archivedAt: string | null;
  /** Runs holding a slot now. */
  heldCount: number;
  /** Queued runs waiting for a slot. */
  waitingCount: number;
  createdAt: string;
  updatedAt: string;
}

/** One run holding a slot or waiting for one. */
export interface ResourceQueueEntry {
  runId: string;
  state: "held" | "waiting";
  /** 1-based place among the waiting runs in admission order; null for a holder. */
  position: number | null;
  /** The prioritiser's rank; null means default order, after every ranked run. */
  rank: number | null;
  waitingSince: string;
  heldAt: string | null;
  agentId: string;
  agentName: string | null;
  invocationSource: string | null;
  wakeReason: string | null;
  task: {
    id: string;
    identifier: string | null;
    title: string;
    priority: string;
    status: string;
    projectId: string | null;
    labels: Record<string, string>;
  } | null;
}

export interface ResourceQueue {
  resource: ResourceLimit;
  holders: ResourceQueueEntry[];
  waiting: ResourceQueueEntry[];
}

export interface ResourceQueueOrderResult {
  /** Waiting runs that received a rank, in the new order. */
  ranked: string[];
  /** Listed runs that are not waiting for this resource. */
  skipped: string[];
}
