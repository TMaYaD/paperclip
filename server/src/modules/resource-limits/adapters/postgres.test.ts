import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, resourceLimits, resourceSlotClaims as claims } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { errorHandler } from "../../../middleware/index.js";
import { resourceLimitRoutes } from "../../../routes/resource-limits.js";
import { leaveResourceQueues } from "../../../services/heartbeat/resource-wait.js";
import { listUndispatchedQueuedRuns } from "../../../services/queued-run-dispatch-liveness.js";
import { createResourceLimits } from "../index.js";
import {
  ResourceSlotsFull, assertResourceSlotsFree, contendedPrioritisers, orderResourceQueue, recordResourceWait, resourceWaitPlaces,
  runHoldsResourceSlot,
} from "./postgres.js";

const support = await getEmbeddedPostgresTestSupport();
type TestDb = ReturnType<typeof createDb>;
type Run = typeof heartbeatRuns.$inferSelect;

describe.skipIf(!support.supported)("resource limit storage", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: TestDb;
  let clock = Date.UTC(2026, 0, 1);

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("resource-limits-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function company() {
    const [row] = await db.insert(companies).values({ name: "Resource fixture", issuePrefix: `R${randomUUID().slice(0, 6)}` }).returning();
    return row.id;
  }
  async function agent(companyId: string, resources: string[] = ["builder"], over: Partial<typeof agents.$inferInsert> = {}) {
    const [row] = await db.insert(agents).values({ companyId, name: `Agent ${randomUUID().slice(0, 4)}`, adapterType: "process",
      runtimeConfig: { resources }, ...over }).returning();
    return row;
  }
  async function resource(companyId: string, key = "builder", slots = 1, over: Partial<typeof resourceLimits.$inferInsert> = {}) {
    const [row] = await db.insert(resourceLimits).values({ companyId, key, name: key, slots, ...over }).returning();
    return row;
  }
  async function queuedRun(owner: { id: string; companyId: string }, over: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [row] = await db.insert(heartbeatRuns).values({ companyId: owner.companyId, agentId: owner.id, status: "queued", ...over }).returning();
    return row;
  }
  /** The claim as the heartbeat queue does it: gate and `running` in one transaction, the wait recorded after a refusal. */
  async function claim(run: Run): Promise<"running" | "waiting"> {
    clock += 1_000;
    const now = new Date(clock);
    try {
      await db.transaction(async (tx) => {
        await assertResourceSlotsFree(tx as unknown as TestDb, run, now);
        await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run.id));
      });
      return "running";
    } catch (error) {
      if (!(error instanceof ResourceSlotsFull)) throw error;
      await db.transaction(tx => recordResourceWait(tx as unknown as TestDb,
        { companyId: run.companyId, runId: run.id, resourceIds: error.blocked.map(entry => entry.resourceId) }));
      return "waiting";
    }
  }
  const end = (run: Run, status = "succeeded") => db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, run.id));
  const rowsOf = async (run: Run) => (await db.select({ state: claims.state, resourceId: claims.resourceId }).from(claims)
    .where(eq(claims.runId, run.id)));

  it("holds a slot for the running run, queues the next, and frees the slot however the holder ends", async () => {
    const companyId = await company();
    const builder = await resource(companyId);
    const first = await queuedRun(await agent(companyId));
    const second = await queuedRun(await agent(companyId));

    expect(await claim(first)).toBe("running");
    expect(await runHoldsResourceSlot(db, first.id)).toBe(true);
    expect(await claim(second)).toBe("waiting");
    expect(await rowsOf(second)).toEqual([{ state: "waiting", resourceId: builder.id }]);
    expect(await runHoldsResourceSlot(db, second.id)).toBe(false);

    const place = (await resourceWaitPlaces(db, companyId, [first.id, second.id])).get(second.id);
    expect(place).toMatchObject({ heldCount: 1, position: 1, waitingCount: 1, resource: { key: "builder", slots: 1 } });

    // A terminal status written without any release step, as crash recovery writes it.
    await end(first, "failed");
    expect(await claim(second)).toBe("running");
    expect(await rowsOf(second)).toEqual([{ state: "held", resourceId: builder.id }]);
    expect(await rowsOf(first)).toEqual([]);
  });

  it("gives the last slot to exactly one of two concurrent claims", async () => {
    const companyId = await company();
    await resource(companyId);
    const runs = await Promise.all([queuedRun(await agent(companyId)), queuedRun(await agent(companyId))]);
    const outcomes = await Promise.all(runs.map(run => claim(run)));
    expect(outcomes.sort()).toEqual(["running", "waiting"]);
  });

  it("admits in the stored order, then task priority, then arrival, and skips a waiter that cannot start", async () => {
    const companyId = await company();
    const builder = await resource(companyId);
    const holder = await queuedRun(await agent(companyId));
    expect(await claim(holder)).toBe("running");

    const [urgentTask] = await db.insert(issues).values({ companyId, title: "Urgent", priority: "critical" }).returning();
    const early = await queuedRun(await agent(companyId));
    const late = await queuedRun(await agent(companyId));
    const urgent = await queuedRun(await agent(companyId), { contextSnapshot: { issueId: urgentTask.id } });
    const paused = await queuedRun(await agent(companyId, ["builder"], { status: "paused" }));
    for (const run of [early, late, urgent, paused]) expect(await claim(run)).toBe("waiting");

    const order = async () => {
      const places = await resourceWaitPlaces(db, companyId, [early.id, late.id, urgent.id, paused.id]);
      return [...places.values()].sort((a, b) => a.position - b.position).map(place => place.runId);
    };
    expect(await order()).toEqual([urgent.id, early.id, late.id, paused.id]);

    const rank = (run: Run, value: number) => db.update(claims).set({ rank: value })
      .where(and(eq(claims.runId, run.id), eq(claims.resourceId, builder.id)));
    await rank(paused, 0);
    await rank(late, 1);
    expect(await order()).toEqual([paused.id, late.id, urgent.id, early.id]);

    await end(holder);
    // The paused agent's run is first in order but cannot start, so it does not hold the slot back.
    expect(await claim(early)).toBe("waiting");
    expect(await claim(urgent)).toBe("waiting");
    expect(await claim(late)).toBe("running");
  });

  it("needs every declared resource at once and waits only where it was refused", async () => {
    const companyId = await company();
    const builder = await resource(companyId, "builder");
    const seat = await resource(companyId, "seat");
    const [task] = await db.insert(issues).values({ companyId, title: "Needs a seat", executionPolicy: { resources: ["seat"] } }).returning();
    const seatHolder = await queuedRun(await agent(companyId, ["seat"]));
    expect(await claim(seatHolder)).toBe("running");

    // Agent declares the builder, the task adds the seat: the builder is free, the seat is not.
    const both = await queuedRun(await agent(companyId, ["builder"]), { contextSnapshot: { issueId: task.id } });
    expect(await claim(both)).toBe("waiting");
    expect(await rowsOf(both)).toEqual([{ state: "waiting", resourceId: seat.id }]);
    // It holds no place at the builder, so a builder-only run starts.
    const builderOnly = await queuedRun(await agent(companyId, ["builder"]));
    expect(await claim(builderOnly)).toBe("running");

    await end(seatHolder);
    expect(await claim(both)).toBe("waiting");
    expect(await rowsOf(both)).toEqual([{ state: "waiting", resourceId: builder.id }]);
    await end(builderOnly);
    expect(await claim(both)).toBe("running");
    expect((await rowsOf(both)).map(row => row.state)).toEqual(["held", "held"]);
  });

  it("does not limit runs that declare nothing, an unknown or archived resource, or the resource's own prioritiser", async () => {
    const companyId = await company();
    const prioritiser = await agent(companyId, ["builder"]);
    await resource(companyId, "builder", 0, { prioritiserAgentId: prioritiser.id });
    await resource(companyId, "retired", 0, { archivedAt: new Date() });
    expect(await claim(await queuedRun(await agent(companyId, [])))).toBe("running");
    expect(await claim(await queuedRun(await agent(companyId, ["retired", "no-such-resource"])))).toBe("running");
    expect(await claim(await queuedRun(prioritiser))).toBe("running");
    expect(await claim(await queuedRun(await agent(companyId, ["builder"])))).toBe("waiting");
    // Another company's resource of the same key does not apply.
    const other = await company();
    expect(await claim(await queuedRun(await agent(other, ["builder"])))).toBe("running");
  });

  /** Resolves once another connection of this file's database waits for a lock. */
  async function untilSomethingWaitsForALock() {
    await vi.waitFor(async () => {
      const [row] = await db.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      expect(row!.waiting).toBeGreaterThan(0);
    }, { timeout: 5_000, interval: 20 });
  }
  async function contendedQueue(waiting: number) {
    const companyId = await company();
    const builder = await resource(companyId);
    expect(await claim(await queuedRun(await agent(companyId)))).toBe("running");
    const runs: Run[] = [];
    for (let index = 0; index < waiting; index += 1) {
      const run = await queuedRun(await agent(companyId));
      expect(await claim(run)).toBe("waiting");
      runs.push(run);
    }
    return { companyId, builder, runs };
  }

  // Either order of the two departures: one of them is the reverse of the order in which the save reaches the rows.
  it.each([["first to last", false], ["last to first", true]])("saves an order without a deadlock while runs leave the queue, %s",
    async (_name, reverse) => {
      const { companyId, runs } = await contendedQueue(3);
      const [one, other] = reverse ? [runs[2]!, runs[0]!] : [runs[0]!, runs[2]!];
      let attempts = 0;
      let saving!: ReturnType<typeof orderResourceQueue>;
      await db.transaction(async (tx) => {
        const leave = (run: Run) => recordResourceWait(tx as unknown as TestDb, { companyId, runId: run.id, resourceIds: [] });
        await leave(one);
        saving = orderResourceQueue(db, { companyId, key: "builder", runIds: runs.map(run => run.id) }, async () => { attempts += 1; });
        saving.catch(() => {});
        await untilSomethingWaitsForALock();
        await leave(other);
      });
      expect(await saving).toMatchObject({ ranked: [runs[1]!.id], skipped: [runs[0]!.id, runs[2]!.id] });
      expect(attempts).toBe(1);
    });

  it("makes a run that leaves every queue wait for the resource lock", async () => {
    const { companyId, builder, runs } = await contendedQueue(1);
    let leaving!: Promise<void>;
    await db.transaction(async (tx) => {
      await tx.select().from(resourceLimits).where(eq(resourceLimits.id, builder.id)).for("no key update");
      leaving = leaveResourceQueues(db, companyId, [runs[0]!.id]);
      leaving.catch(() => {});
      await untilSomethingWaitsForALock();
    });
    await leaving;
    expect(await rowsOf(runs[0]!)).toEqual([]);
  });

  it("records a refused run's wait without a deadlock while another server claims the same run", async () => {
    const companyId = await company();
    const builder = await resource(companyId);
    const run = await queuedRun(await agent(companyId));
    let parking!: ReturnType<typeof recordResourceWait>;
    await db.transaction(async (tx) => {
      // A claim locks its run first and the resource later.
      await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).for("update");
      parking = db.transaction(other => recordResourceWait(other as unknown as TestDb, { companyId, runId: run.id, resourceIds: [builder.id] }));
      parking.catch(() => {});
      await untilSomethingWaitsForALock();
      await assertResourceSlotsFree(tx as unknown as TestDb, run, new Date());
      await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run.id));
    });
    expect(await parking).toEqual({ joinedResourceIds: [], leftResourceIds: [] });
    expect(await rowsOf(run)).toEqual([{ state: "held", resourceId: builder.id }]);
  });

  it("repeats an order save that the database cancelled for a deadlock, and no other failure", async () => {
    const { companyId, runs } = await contendedQueue(2);
    const runIds = [runs[1]!.id, runs[0]!.id];
    let attempts = 0;
    const save = (code: string, failures: number) => orderResourceQueue(db, { companyId, key: "builder", runIds }, async () => {
      attempts += 1;
      if (attempts <= failures) throw new Error("Failed query", { cause: Object.assign(new Error("cancelled"), { code }) });
    });
    expect(await save("40P01", 1)).toMatchObject({ ranked: runIds, skipped: [] });
    expect(attempts).toBe(2);
    attempts = 0;
    await expect(save("23505", 1)).rejects.toThrow("Failed query");
    expect(attempts).toBe(1);
  });

  it("re-drives a waiting run only once its resource has a free slot", async () => {
    const companyId = await company();
    await resource(companyId);
    const holder = await queuedRun(await agent(companyId));
    const waiter = await queuedRun(await agent(companyId));
    expect(await claim(holder)).toBe("running");
    expect(await claim(waiter)).toBe("waiting");
    const undispatched = async () => (await listUndispatchedQueuedRuns(db, { companyId })).map(run => run.runId);
    expect(await undispatched()).toEqual([]);
    await end(holder, "failed");
    expect(await undispatched()).toEqual([waiter.id]);
  });

  it("registers dispatch before a change that can admit waiting runs, and only then", async () => {
    const companyId = await company();
    const notified: string[] = [];
    const limits = createResourceLimits(db, { notifyDispatch: async (_tx, id) => { notified.push(id); } });
    const prioritiser = await agent(companyId, []);

    expect(await limits.create(companyId, { key: "gpu", name: "GPU", slots: 1 }, { agentId: null, userId: "user-1" }))
      .toMatchObject({ kind: "ok", resource: { key: "gpu", slots: 1, heldCount: 0, waitingCount: 0 } });
    expect(await limits.create(companyId, { key: "gpu", name: "Again", slots: 2 }, { agentId: null, userId: "user-1" }))
      .toEqual({ kind: "key_taken" });
    expect(await limits.update(companyId, "gpu", { prioritiserAgentId: (await agent(await company())).id }))
      .toEqual({ kind: "prioritiser_not_in_company" });
    expect(await limits.update(companyId, "missing", { slots: 2 })).toEqual({ kind: "not_found" });

    const holder = await queuedRun(await agent(companyId, ["gpu"]));
    const waiter = await queuedRun(await agent(companyId, ["gpu"]));
    expect(await claim(holder)).toBe("running");
    expect(await claim(waiter)).toBe("waiting");
    expect(await limits.update(companyId, "gpu", { name: "GPU pool", prioritiserAgentId: prioritiser.id }))
      .toMatchObject({ kind: "ok", resource: { name: "GPU pool", prioritiserAgentId: prioritiser.id, heldCount: 1, waitingCount: 1 } });
    expect(await limits.update(companyId, "gpu", { slots: 1 })).toMatchObject({ kind: "ok" });
    expect(notified).toEqual([]);

    expect(await limits.update(companyId, "gpu", { slots: 2 })).toMatchObject({ kind: "ok", resource: { slots: 2 } });
    expect(notified).toEqual([companyId]);
    expect(await claim(waiter)).toBe("running");

    // Archiving stops the limit and clears its queue.
    const late = await queuedRun(await agent(companyId, ["gpu"]));
    expect(await claim(late)).toBe("waiting");
    expect(await limits.update(companyId, "gpu", { archived: true })).toMatchObject({ kind: "ok" });
    expect(notified).toEqual([companyId, companyId]);
    expect(await rowsOf(late)).toEqual([]);
    expect(await claim(late)).toBe("running");
    expect((await limits.list(companyId)).map(row => row.key)).toEqual([]);
    expect((await limits.list(companyId, { includeArchived: true })).map(row => row.key)).toEqual(["gpu"]);
  });

  // The routes share this file's database instead of starting another one.
  it("lets the board manage limits, lets agents read them, logs changes, and keeps companies apart", async () => {
    const companyId = await company();
    const otherCompanyId = await company();
    const reader = await agent(companyId, []);
    const app = (actor: Record<string, unknown>) => {
      const testApp = express();
      testApp.use(express.json());
      testApp.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
      testApp.use("/api", resourceLimitRoutes(db));
      testApp.use(errorHandler);
      return testApp;
    };
    const board = { type: "board", source: "local_implicit", userId: "board-user", companyIds: [companyId], isInstanceAdmin: false };
    const viewer = { ...board, source: "session", memberships: [{ companyId, membershipRole: "viewer", status: "active" }] };
    const member = { ...board, source: "session", memberships: [{ companyId, membershipRole: "member", status: "active" }] };
    const agentActor = { type: "agent", source: "agent_key", companyId, agentId: reader.id, keyId: null, keyScope: { kind: "standard" }, runId: null };
    const base = `/api/companies/${companyId}/resource-limits`;

    const created = await request(app(board)).post(base).send({ key: "device", name: "Test device", slots: 1 }).expect(201);
    expect(created.body).toMatchObject({ key: "device", slots: 1, heldCount: 0, waitingCount: 0, archivedAt: null });
    await request(app(board)).post(base).send({ key: "device", name: "Again", slots: 1 }).expect(409);
    await request(app(board)).post(base).send({ key: "Not Kebab", name: "Bad", slots: 1 }).expect(400);
    await request(app(board)).post(base).send({ key: "x", name: "Bad", slots: -1 }).expect(400);
    await request(app(board)).patch(`${base}/device`).send({ prioritiserAgentId: (await agent(otherCompanyId, [])).id }).expect(422);
    await request(app(board)).patch(`${base}/missing`).send({ slots: 2 }).expect(404);
    const patched = await request(app(board)).patch(`${base}/device`).send({ slots: 3, prioritiserAgentId: reader.id }).expect(200);
    expect(patched.body).toMatchObject({ slots: 3, prioritiserAgentId: reader.id });

    expect((await request(app(agentActor)).get(base).expect(200)).body.map((row: { key: string }) => row.key)).toEqual(["device"]);
    await request(app(agentActor)).get(`${base}/device`).expect(200);
    await request(app(agentActor)).post(base).send({ key: "mine", name: "Mine", slots: 1 }).expect(403);
    await request(app(agentActor)).patch(`${base}/device`).send({ slots: 9 }).expect(403);
    await request(app(viewer)).patch(`${base}/device`).send({ slots: 9 }).expect(403);
    await request(app(member)).patch(`${base}/device`).send({ name: "Shared device" }).expect(200);
    await request(app(member)).get(`/api/companies/${otherCompanyId}/resource-limits`).expect(403);
    await request(app(agentActor)).get(`/api/companies/${otherCompanyId}/resource-limits`).expect(403);

    const actions = (await db.select({ action: activityLog.action, entityId: activityLog.entityId }).from(activityLog)
      .where(eq(activityLog.companyId, companyId))).map(row => `${row.action}:${row.entityId === created.body.id}`);
    expect(actions.sort()).toEqual(["resource_limit.created:true", "resource_limit.updated:true", "resource_limit.updated:true"]);
  });

  it("lets the prioritiser agent and the board order the queue, and nobody else", async () => {
    const companyId = await company();
    const prioritiser = await agent(companyId, []);
    const outsider = await agent(companyId, []);
    const builder = await resource(companyId, "builder", 1, { prioritiserAgentId: prioritiser.id });
    const app = (actor: Record<string, unknown>) => {
      const testApp = express();
      testApp.use(express.json());
      testApp.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
      testApp.use("/api", resourceLimitRoutes(db));
      testApp.use(errorHandler);
      return testApp;
    };
    const as = (agentId: string) => ({ type: "agent", source: "agent_key", companyId, agentId, keyId: null, keyScope: { kind: "standard" }, runId: null });
    const board = { type: "board", source: "local_implicit", userId: "board-user", companyIds: [companyId], isInstanceAdmin: false };
    const base = `/api/companies/${companyId}/resource-limits/builder/queue`;

    const holder = await queuedRun(await agent(companyId));
    expect(await claim(holder)).toBe("running");
    const first = await queuedRun(await agent(companyId));
    expect(await claim(first)).toBe("waiting");
    // One waiting run needs no order.
    expect(await contendedPrioritisers(db, companyId, [builder.id])).toEqual([]);
    const second = await queuedRun(await agent(companyId));
    const third = await queuedRun(await agent(companyId));
    expect(await claim(second)).toBe("waiting");
    expect(await claim(third)).toBe("waiting");
    expect(await contendedPrioritisers(db, companyId, [builder.id]))
      .toEqual([{ resourceId: builder.id, key: "builder", prioritiserAgentId: prioritiser.id, waitingCount: 3 }]);

    const waitingIds = async (actor: Record<string, unknown>) =>
      (await request(app(actor)).get(base).expect(200)).body.waiting.map((entry: { runId: string }) => entry.runId);
    const queue = (await request(app(as(outsider.id))).get(base).expect(200)).body;
    expect(queue.resource).toMatchObject({ key: "builder", heldCount: 1, waitingCount: 3 });
    expect(queue.holders).toMatchObject([{ runId: holder.id, state: "held", position: null }]);
    expect(queue.waiting).toMatchObject([
      { runId: first.id, state: "waiting", position: 1, rank: null, agentId: first.agentId, task: null },
      { runId: second.id, position: 2 }, { runId: third.id, position: 3 }]);

    await request(app(as(outsider.id))).put(`${base}/order`).send({ runIds: [third.id] }).expect(403);
    await request(app(as(prioritiser.id))).put(`${base}/order`).send({ runIds: ["not-a-run"] }).expect(400);
    const ordered = await request(app(as(prioritiser.id))).put(`${base}/order`)
      .send({ runIds: [third.id, holder.id, first.id] }).expect(200);
    expect(ordered.body).toEqual({ ranked: [third.id, first.id], skipped: [holder.id] });
    expect(await waitingIds(board)).toEqual([third.id, first.id, second.id]);

    // A new list replaces the old one: runs left out return to the default order.
    await request(app(board)).put(`${base}/order`).send({ runIds: [second.id] }).expect(200);
    expect(await waitingIds(board)).toEqual([second.id, first.id, third.id]);

    await end(holder);
    expect(await claim(first)).toBe("waiting");
    expect(await claim(second)).toBe("running");
    await request(app(board)).put(`/api/companies/${companyId}/resource-limits/missing/queue/order`).send({ runIds: [] }).expect(404);
    const logged = await db.select({ action: activityLog.action }).from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "resource_limit.queue_ordered")));
    expect(logged).toHaveLength(2);
  });
});
