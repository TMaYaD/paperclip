import { describe, expect, it } from "vitest";
import { decideAdmission, orderWaiters, requiredResourceKeys, taskPriorityRank, type QueueWaiter } from "./admission.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
const waiter = (runId: string, over: Partial<QueueWaiter> = {}): QueueWaiter =>
  ({ runId, rank: null, priorityRank: taskPriorityRank("medium"), waitingSince: at(0), startable: true, ...over });

describe("resource queue order", () => {
  it("puts ranked runs first, then task priority, then arrival", () => {
    const ordered = orderWaiters([
      waiter("late", { waitingSince: at(9) }),
      waiter("early", { waitingSince: at(1) }),
      waiter("urgent", { priorityRank: taskPriorityRank("critical"), waitingSince: at(8) }),
      waiter("ranked-2", { rank: 2, priorityRank: taskPriorityRank("low"), waitingSince: at(7) }),
      waiter("ranked-1", { rank: 1, waitingSince: at(9) }),
    ]);
    expect(ordered.map(entry => entry.runId)).toEqual(["ranked-1", "ranked-2", "urgent", "early", "late"]);
  });
});

describe("resource admission", () => {
  it("admits the head of the queue when a slot is free and refuses the run behind it", () => {
    const waiters = [waiter("a", { waitingSince: at(1) }), waiter("b", { waitingSince: at(2) })];
    expect(decideAdmission({ slots: 2, heldCount: 1, waiters, candidate: waiters[0]! })).toEqual({ admit: true, freeSlots: 1, position: 1 });
    expect(decideAdmission({ slots: 2, heldCount: 1, waiters, candidate: waiters[1]! })).toEqual({ admit: false, freeSlots: 1, position: 2 });
  });

  it("refuses every run when no slot is free, including with zero slots", () => {
    const candidate = waiter("a");
    expect(decideAdmission({ slots: 1, heldCount: 1, waiters: [], candidate }).admit).toBe(false);
    expect(decideAdmission({ slots: 0, heldCount: 0, waiters: [], candidate }).admit).toBe(false);
    expect(decideAdmission({ slots: 1, heldCount: 3, waiters: [], candidate }).freeSlots).toBe(0);
  });

  it("does not let a waiter that cannot start block the run behind it", () => {
    const stuck = waiter("stuck", { rank: 0, startable: false });
    const next = waiter("next", { waitingSince: at(5) });
    expect(decideAdmission({ slots: 1, heldCount: 0, waiters: [stuck, next], candidate: next })).toEqual({ admit: true, freeSlots: 1, position: 2 });
  });

  it("places a new arrival that has no row yet behind the existing queue", () => {
    const waiters = [waiter("a", { waitingSince: at(1) })];
    const arrival = waiter("new", { waitingSince: at(30) });
    expect(decideAdmission({ slots: 1, heldCount: 0, waiters, candidate: arrival }).admit).toBe(false);
    expect(decideAdmission({ slots: 2, heldCount: 0, waiters, candidate: arrival }).admit).toBe(true);
  });
});

describe("resource declarations", () => {
  it("merges agent and task declarations and ignores malformed ones", () => {
    expect(requiredResourceKeys(["builder", "seat"], ["seat", " gpu "], "builder", null, [3, ""])).toEqual(["builder", "gpu", "seat"]);
  });
});
