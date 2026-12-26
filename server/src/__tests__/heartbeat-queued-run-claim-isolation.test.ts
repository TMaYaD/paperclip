import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRuns,
  externalAgentHolds,
  issueComments,
  issues,
  issueThreadInteractions,
  resourceLimits,
  resourceSlotClaims,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { executionProjectionForRun } from "../services/execution-projection.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Queued-run claim isolation test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres queued-run claim isolation tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat queued-run claim isolation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-queued-run-claim-isolation-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    // Executed runs write to many company-scoped tables; clear them all.
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function insertAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Claim Isolation Co",
      status: "active",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claim Isolation Agent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          intervalSec: 60,
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });

    return { companyId, agentId };
  }

  async function insertQueuedRun(
    companyId: string,
    agentId: string,
    wake: Partial<typeof agentWakeupRequests.$inferInsert>,
    createdAt: Date,
  ) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      runId,
      ...wake,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      createdAt,
    });

    return { runId, wakeupRequestId };
  }

  // A queued-comment interrupt wake whose receipt cannot be verified. The run
  // identity check rejects it with a 403 every time the run is claimed.
  function insertUnverifiableInterruptRun(companyId: string, agentId: string, createdAt = new Date(Date.now() - 60_000)) {
    return insertQueuedRun(companyId, agentId, {
      reason: "issue_commented",
      idempotencyKey: `queued-comment-interrupt:${randomUUID()}`,
      requestedByActorType: "user",
      requestedByActorId: "board-user",
    }, createdAt);
  }

  // A system wake with no issue in a company without members. Its responsible
  // user cannot be resolved yet (422), but a user added later would fix that.
  function insertUnresolvableOwnerRun(companyId: string, agentId: string, createdAt = new Date(Date.now() - 60_000)) {
    return insertQueuedRun(companyId, agentId, {
      source: "automation",
      triggerDetail: "system",
      requestedByActorType: "system",
      requestedByActorId: "heartbeat_test",
    }, createdAt);
  }

  // A manual wake from a user. It resolves its identity from the receipt, so it
  // can always be claimed.
  function insertClaimableRun(companyId: string, agentId: string, createdAt = new Date()) {
    return insertQueuedRun(companyId, agentId, {
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      payload: { manualUserWake: true },
    }, createdAt);
  }

  async function runStatus(runId: string) {
    return db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = ${runId}`)
      .then((rows) => rows[0] ?? null);
  }

  it("cancels a queued run whose claim is rejected instead of failing recovery", async () => {
    const { companyId, agentId } = await insertAgent();
    const { runId, wakeupRequestId } = await insertUnverifiableInterruptRun(companyId, agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();

    expect(await runStatus(runId)).toMatchObject({
      status: "cancelled",
      errorCode: "queued_run_claim_rejected",
      error: "Cancelled because the queued run cannot be claimed: Queued-message interrupt authority is unavailable",
    });
    const wakeup = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.id} = ${wakeupRequestId}`)
      .then((rows) => rows[0] ?? null);
    expect(wakeup).toMatchObject({ status: "cancelled" });

    // Recovery runs again on the next cycle and on every restart. The run must
    // stay settled instead of failing the claim loop again.
    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    expect(await runStatus(runId)).toMatchObject({ status: "cancelled" });
  });

  it("claims the agent's next queued run after a rejected one", async () => {
    const { companyId, agentId } = await insertAgent();
    const { runId: rejectedRunId } = await insertUnverifiableInterruptRun(companyId, agentId);
    const { runId: healthyRunId } = await insertClaimableRun(companyId, agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(rejectedRunId)).toMatchObject({
      status: "cancelled",
      errorCode: "queued_run_claim_rejected",
    });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
    expect(await runStatus(healthyRunId)).toMatchObject({ status: "succeeded" });
  });

  it("keeps a recoverable rejection queued without blocking the runs behind it", async () => {
    const { companyId, agentId } = await insertAgent();
    const { runId: deferredRunId } = await insertUnresolvableOwnerRun(companyId, agentId);
    const { runId: healthyRunId } = await insertClaimableRun(companyId, agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(deferredRunId)).toMatchObject({ status: "queued", errorCode: null });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
    expect(await runStatus(healthyRunId)).toMatchObject({ status: "succeeded" });
  });

  it("keeps a routine run queued while another task holds the routine slot, then runs it once the slot is free", async () => {
    const { companyId, agentId } = await insertAgent();
    const origin = { originKind: "routine_execution", originId: randomUUID(), originFingerprint: "scheduled" };
    // The earlier task keeps its lock while its failed run waits for a scheduled resume.
    const holderIssueId = randomUUID();
    const holderRunId = randomUUID();
    await db.insert(issues).values({ id: holderIssueId, companyId, title: "Earlier routine task",
      status: "in_progress", assigneeAgentId: agentId, ...origin });
    await db.insert(heartbeatRuns).values({ id: holderRunId, companyId, agentId, status: "failed",
      finishedAt: new Date(), contextSnapshot: { issueId: holderIssueId } });
    await db.update(issues).set({ executionRunId: holderRunId }).where(sql`${issues.id} = ${holderIssueId}`);
    const userId = `routine-owner-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Routine owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    const routineIssueId = randomUUID();
    await db.insert(issues).values({ id: routineIssueId, companyId, title: "Current routine task",
      status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, ...origin });
    const { runId: routineRunId } = await insertQueuedRun(companyId, agentId, {
      requestedByActorType: "user", requestedByActorId: userId,
      payload: { manualUserWake: true, issueId: routineIssueId },
    }, new Date(Date.now() - 60_000));
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: routineIssueId } })
      .where(sql`${heartbeatRuns.id} = ${routineRunId}`);
    const { runId: healthyRunId } = await insertClaimableRun(companyId, agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(routineRunId)).toMatchObject({ status: "queued", errorCode: null });
    expect(await runStatus(healthyRunId)).toMatchObject({ status: "succeeded" });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();

    await db.update(issues).set({ executionRunId: null }).where(sql`${issues.id} = ${holderIssueId}`);
    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(routineRunId)).toMatchObject({ status: "succeeded" });
    // Count executions per run: the finished task may queue its own follow-up run.
    const executedRunIds = mockAdapterExecute.mock.calls.map(call => ((call as unknown[])[0] as { runId?: string }).runId);
    expect(executedRunIds.filter(id => id === routineRunId)).toHaveLength(1);
    expect(executedRunIds.filter(id => id === healthyRunId)).toHaveLength(1);
  });

  it.each(["worker", "native-effects"])("retains a %s barrier across provider changes and resumes only after reconciliation", async barrier => {
    const { companyId, agentId } = await insertAgent();
    const { runId } = await insertClaimableRun(companyId, agentId);
    const [hold] = await db.insert(externalAgentHolds).values({ companyId, agentId, provider: "muse", assignmentId: randomUUID(), bindingId: randomUUID(),
      bindingGeneration: 1, runId: randomUUID(), workerUnknown: barrier === "worker", nativeEffectsUnknown: barrier === "native-effects" }).returning();
    // The agent now uses Codex; old external uncertainty still owns admission.
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(runId)).toMatchObject({ status: "queued" });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    await db.update(externalAgentHolds).set({ workerUnknown: false, nativeEffectsUnknown: false, releasedAt: new Date() }).where(sql`${externalAgentHolds.id} = ${hold.id}`);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(runId)).toMatchObject({ status: "succeeded" });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
  });

  async function insertCardAnswerInterruptRun(fault?: "other-answer" | "other-resolver") {
    const { companyId, agentId } = await insertAgent();
    const userId = `card-owner-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Card owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Website", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: userId });
    const [interaction] = await db.insert(issueThreadInteractions).values({ companyId, issueId,
      kind: "request_confirmation", status: "accepted", payload: { version: 1, prompt: "Use the simpler layout?" },
      result: { version: 1, outcome: "accepted" }, createdByUserId: userId,
      resolvedByUserId: fault === "other-resolver" ? "another-user" : userId, resolvedAt: new Date() }).returning();
    const queueId = randomUUID();
    const { runId, wakeupRequestId } = await insertQueuedRun(companyId, agentId, {
      reason: "issue_commented",
      idempotencyKey: `queued-comment-interrupt:${queueId}`,
      requestedByActorType: "user",
      requestedByActorId: userId,
      payload: { issueId, interactionId: interaction!.id, explicitUserContinuation: { queuedCommentInterruptId: queueId } },
    }, new Date(Date.now() - 60_000));
    await db.insert(agentWakeupRequests).values({ id: queueId, companyId, agentId, source: "automation",
      triggerDetail: "system", reason: "issue_commented", status: "coalesced", runId,
      requestedByActorType: "user", requestedByActorId: userId,
      payload: { issueId, mutation: "interaction", interactionId: interaction!.id, interactionKind: "request_confirmation",
        interactionStatus: "accepted", queuedCommentInterrupt: { actorId: userId, requestedAt: new Date().toISOString() } } });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId, taskId: issueId,
      interactionId: fault === "other-answer" ? randomUUID() : interaction!.id, interactionKind: "request_confirmation",
      interactionStatus: "accepted", queuedCommentSourceWakeIds: [queueId] } }).where(sql`${heartbeatRuns.id} = ${runId}`);
    return { runId, wakeupRequestId, userId };
  }

  it("claims the successor of an interrupt that delivers a queued card answer", async () => {
    const { runId, userId } = await insertCardAnswerInterruptRun();

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(runId)).toMatchObject({ status: "succeeded", errorCode: null });
    const [run] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = ${runId}`);
    expect(run).toMatchObject({ responsibleUserId: userId });
  });

  it.each(["other-answer", "other-resolver"] as const)(
    "rejects a card-answer interrupt whose %s does not match the receipt", async (fault) => {
      const { runId } = await insertCardAnswerInterruptRun(fault);

      await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();

      expect(await runStatus(runId)).toMatchObject({ status: "cancelled", errorCode: "queued_run_claim_rejected" });
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    },
  );

  it("keeps processing other agents' queued runs after one agent's run is rejected", async () => {
    const first = await insertAgent();
    const second = await insertAgent();
    const { runId: rejectedRunId } = await insertUnverifiableInterruptRun(first.companyId, first.agentId);
    const { runId: healthyRunId } = await insertClaimableRun(second.companyId, second.agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(rejectedRunId)).toMatchObject({ status: "cancelled" });
    expect(await runStatus(healthyRunId)).toMatchObject({ status: "succeeded" });
  });

  it("coalesces and claims a queued /new chat interrupt when a non-restore execution blocker exists", async () => {
    const { companyId, agentId } = await insertAgent();
    const userId = `chat-owner-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: userId, name: "Chat owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner",
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Agent chat", status: "in_progress",
      assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: userId,
      conversationState: "active", responsibleUserId: userId,
    });
    // An active conversation ownership hold (unreleased environment lease on a
    // prior stopped run). A verified user `/new` is permitted past non-restore
    // holds, so admission and receipt coalescing must agree.
    const priorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: priorRunId, companyId, agentId, runtimeMode: "legacy", status: "cancelled",
      finishedAt: new Date(Date.now() - 5_000),
      contextSnapshot: { issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
    });
    await db.insert(environmentLeases).values({
      companyId, heartbeatRunId: priorRunId, status: "active",
    });

    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId, authorType: "user", authorUserId: userId, body: "/new",
    });
    const queueId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queueId, companyId, agentId, source: "on_demand", triggerDetail: "manual",
      reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: userId,
      payload: {
        issueId, commentId,
        queuedCommentInterrupt: { actorId: userId, requestedAt: new Date().toISOString() },
        _paperclipWakeContext: { issueId, commentId, wakeCommentId: commentId, wakeCommentIds: [commentId] },
      },
    });

    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    await heartbeat.drainActiveRunExecutions();

    const [receipt] = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} = ${queueId}`);
    expect(receipt).toMatchObject({ status: "coalesced" });
    expect(receipt?.runId).toBeTruthy();
    expect(await runStatus(receipt!.runId!)).toMatchObject({ status: "succeeded", errorCode: null });
    const [successor] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns).where(sql`${heartbeatRuns.id} = ${receipt!.runId!}`);
    expect(successor).toMatchObject({ responsibleUserId: userId });
    const [updatedIssue] = await db.select({ conversationBoundaryCommentId: issues.conversationBoundaryCommentId })
      .from(issues).where(sql`${issues.id} = ${issueId}`);
    expect(updatedIssue).toMatchObject({ conversationBoundaryCommentId: commentId });
  });

  it("does not duplicate an interrupt receipt behind an active chat run and delivers cleanly once the run ends", async () => {
    const { companyId, agentId } = await insertAgent();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId, companyId, name: "Other Agent", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    const userId = `chat-owner-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: userId, name: "Chat owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner",
    });
    const issueId = randomUUID();
    const activeRunId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Busy agent chat", status: "in_progress",
      assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: userId,
      conversationState: "active", responsibleUserId: userId,
    });
    await db.insert(heartbeatRuns).values({
      id: activeRunId, companyId, agentId: otherAgentId, status: "running",
      invocationSource: "on_demand", contextSnapshot: { issueId },
    });
    await db.update(issues).set({ executionRunId: activeRunId }).where(sql`${issues.id} = ${issueId}`);
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId, authorType: "user", authorUserId: userId,
      body: "Follow-up message sent while busy",
    });
    const queueId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queueId, companyId, agentId, source: "on_demand", triggerDetail: "manual",
      reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: userId,
      payload: {
        issueId, commentId,
        queuedCommentInterrupt: { actorId: userId, requestedAt: new Date().toISOString() },
        _paperclipWakeContext: { issueId, commentId, wakeCommentId: commentId, wakeCommentIds: [commentId] },
      },
    });

    // Resume attempts while an active execution still holds the issue must leave
    // the original receipt deferred without inserting a second wake carrying
    // `queued-comment-interrupt:<queueId>` (which would later promote uncoalesced
    // and fail claim with 403).
    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    const duplicateInterruptWakes = await db.select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.idempotencyKey} = ${`queued-comment-interrupt:${queueId}`}`);
    expect(duplicateInterruptWakes).toEqual([]);
    const [stillDeferred] = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} = ${queueId}`);
    expect(stillDeferred).toMatchObject({ status: "deferred_issue_execution", runId: null });

    // Once the active run completes and releases the lock, resuming delivers once.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(sql`${heartbeatRuns.id} = ${activeRunId}`);
    await db.update(issues).set({ executionRunId: null }).where(sql`${issues.id} = ${issueId}`);

    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    await heartbeat.drainActiveRunExecutions();

    const [receipt] = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} = ${queueId}`);
    expect(receipt).toMatchObject({ status: "coalesced" });
    expect(receipt?.runId).toBeTruthy();
    expect(await runStatus(receipt!.runId!)).toMatchObject({ status: "succeeded", errorCode: null });
    const [successor] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns).where(sql`${heartbeatRuns.id} = ${receipt!.runId!}`);
    expect(successor).toMatchObject({ responsibleUserId: userId });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
  });

  it("still holds a non-reset ordinary chat message behind an active ownership blocker without creating a doomed run", async () => {
    const { companyId, agentId } = await insertAgent();
    const userId = `chat-owner-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: userId, name: "Chat owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner",
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Held chat", status: "in_progress",
      assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: userId,
      conversationState: "active", responsibleUserId: userId,
    });
    const priorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: priorRunId, companyId, agentId, runtimeMode: "legacy", status: "cancelled",
      finishedAt: new Date(Date.now() - 5_000),
      contextSnapshot: { issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
    });
    await db.insert(environmentLeases).values({
      companyId, heartbeatRunId: priorRunId, status: "active",
    });
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId, authorType: "user", authorUserId: userId, body: "Regular follow-up",
    });
    const queueId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queueId, companyId, agentId, source: "on_demand", triggerDetail: "manual",
      reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: userId,
      payload: {
        issueId, commentId,
        queuedCommentInterrupt: { actorId: userId, requestedAt: new Date().toISOString() },
        _paperclipWakeContext: { issueId, commentId, wakeCommentId: commentId, wakeCommentIds: [commentId] },
      },
    });

    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    await heartbeat.drainActiveRunExecutions();

    const [receipt] = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} = ${queueId}`);
    expect(receipt).toMatchObject({ status: "deferred_issue_execution", runId: null });
    const runs = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.companyId} = ${companyId} and ${heartbeatRuns.id} <> ${priorRunId}`);
    expect(runs).toEqual([]);
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    // Releasing the ownership blocker allows the interrupt to coalesce and succeed.
    await db.update(environmentLeases).set({ status: "released", releasedAt: new Date(), cleanupStatus: "success" })
      .where(sql`${environmentLeases.heartbeatRunId} = ${priorRunId}`);
    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);
    await heartbeat.drainActiveRunExecutions();

    const [delivered] = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(sql`${agentWakeupRequests.id} = ${queueId}`);
    expect(delivered).toMatchObject({ status: "coalesced" });
    expect(await runStatus(delivered!.runId!)).toMatchObject({ status: "succeeded", errorCode: null });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
  });

  it("starts one run per resource slot and starts the waiting run of another agent when the slot frees", async () => {
    const { companyId, agentId: firstAgentId } = await insertAgent();
    const secondAgentId = randomUUID();
    await db.insert(agents).values({ id: secondAgentId, companyId, name: "Second Builder Agent", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { resources: ["builder"], heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.update(agents).set({ runtimeConfig: { resources: ["builder"],
      heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 } } }).where(sql`${agents.id} = ${firstAgentId}`);
    await db.insert(resourceLimits).values({ companyId, key: "builder", name: "Build machine", slots: 1 });
    const runIds = [(await insertClaimableRun(companyId, firstAgentId)).runId, (await insertClaimableRun(companyId, secondAgentId)).runId];

    let finishHolder!: () => void;
    const holderFinished = new Promise<void>((resolve) => { finishHolder = resolve; });
    const result = await mockAdapterExecute();
    mockAdapterExecute.mockClear();
    mockAdapterExecute.mockImplementationOnce(async () => { await holderFinished; return result; });

    let waitingRunId = "";
    let holdingRunId = "";
    try {
      await heartbeat.resumeQueuedRuns();
      await vi.waitFor(() => expect(mockAdapterExecute).toHaveBeenCalledOnce(), { timeout: 60_000, interval: 100 });
      const statuses = await Promise.all(runIds.map(runStatus));
      expect(statuses.map(row => row?.status).sort()).toEqual(["queued", "running"]);
      waitingRunId = runIds[statuses.findIndex(row => row?.status === "queued")]!;
      holdingRunId = runIds.find(id => id !== waitingRunId)!;
      expect(await db.select({ runId: resourceSlotClaims.runId, state: resourceSlotClaims.state }).from(resourceSlotClaims))
        .toEqual(expect.arrayContaining([{ runId: holdingRunId, state: "held" }, { runId: waitingRunId, state: "waiting" }]));
      expect(await executionProjectionForRun(db, companyId, waitingRunId)).toMatchObject({
        phase: "queued", cause: "resource_at_capacity", label: "Waiting for Build machine",
        resourceQueue: { resourceKey: "builder", slots: 1, heldCount: 1, position: 1, waitingCount: 1 },
      });

      // A second pass while the slot is taken changes nothing: the waiter is refused again, not started and not cancelled.
      await heartbeat.resumeQueuedRuns();
      expect(await runStatus(waitingRunId)).toMatchObject({ status: "queued", errorCode: null });
      expect(mockAdapterExecute).toHaveBeenCalledOnce();

    } finally {
      // Never leave the holder blocked: teardown drains running executions.
      finishHolder();
    }
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(holdingRunId)).toMatchObject({ status: "succeeded" });
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(waitingRunId)).toMatchObject({ status: "succeeded" });
    expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
  }, 180_000);

  it("wakes the resource's prioritiser agent once when a second run starts to wait", async () => {
    const { companyId, agentId: prioritiserId } = await insertAgent();
    // A system wake runs on behalf of a company member.
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Queue owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    const builderAgent = async () => {
      const id = randomUUID();
      await db.insert(agents).values({ id, companyId, name: `Builder ${id.slice(0, 4)}`, role: "engineer", status: "idle",
        adapterType: "codex_local", adapterConfig: {}, permissions: {},
        runtimeConfig: { resources: ["builder"], heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
      return id;
    };
    const [resource] = await db.insert(resourceLimits)
      .values({ companyId, key: "builder", name: "Build machine", slots: 1, prioritiserAgentId: prioritiserId }).returning();
    for (let index = 0; index < 3; index += 1) await insertClaimableRun(companyId, await builderAgent());

    let finishBuilders!: () => void;
    const buildersFinished = new Promise<void>((resolve) => { finishBuilders = resolve; });
    const result = await mockAdapterExecute();
    mockAdapterExecute.mockClear();
    // Builder runs stay running until released; the prioritiser's run finishes at once.
    mockAdapterExecute.mockImplementation((async (ctx: { agent: { id: string } }) => {
      if (ctx.agent.id !== prioritiserId) await buildersFinished;
      return result;
    }) as unknown as typeof mockAdapterExecute);
    const prioritiserRuns = () => db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, context: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(sql`${heartbeatRuns.agentId} = ${prioritiserId}`);
    try {
      await heartbeat.resumeQueuedRuns();
      await vi.waitFor(async () => expect(await prioritiserRuns()).toHaveLength(1), { timeout: 60_000, interval: 200 });
      expect((await prioritiserRuns())[0]!.context).toMatchObject({ wakeReason: "resource_queue_changed",
        taskKey: `resource-queue:${resource!.id}`, resourceId: resource!.id, resourceKey: "builder", waitingCount: 2 });
      const states = (await db.select({ state: resourceSlotClaims.state }).from(resourceSlotClaims)).map(row => row.state).sort();
      expect(states).toEqual(["held", "waiting", "waiting"]);
      // Passes that refuse the same waiting runs again do not wake the prioritiser again.
      await heartbeat.resumeQueuedRuns();
      await heartbeat.resumeQueuedRuns();
      expect(await prioritiserRuns()).toHaveLength(1);
    } finally {
      finishBuilders();
      mockAdapterExecute.mockImplementation(async () => result);
    }
  }, 180_000);

  // A run whose task is still executed by another agent's run: its claim is declined without an error.
  async function insertRunBehindPredecessor(companyId: string, agentId: string) {
    const userId = `task-owner-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Task owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    const predecessorAgentId = randomUUID();
    await db.insert(agents).values({ id: predecessorAgentId, companyId, name: "Previous Assignee", role: "engineer", status: "running",
      adapterType: "codex_local", adapterConfig: {}, permissions: {}, runtimeConfig: {} });
    const issueId = randomUUID();
    const [predecessor] = await db.insert(heartbeatRuns).values({ companyId, agentId: predecessorAgentId, status: "running",
      startedAt: new Date(), contextSnapshot: { issueId } }).returning();
    await db.insert(issues).values({ id: issueId, companyId, title: "Reassigned task", status: "todo", assigneeAgentId: agentId,
      responsibleUserId: userId, executionRunId: predecessor!.id });
    const { runId } = await insertQueuedRun(companyId, agentId, { requestedByActorType: "user", requestedByActorId: userId,
      payload: { manualUserWake: true, issueId } }, new Date());
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId } }).where(sql`${heartbeatRuns.id} = ${runId}`);
    return { runId };
  }

  it.each([
    ["the agent starts no new work", async (companyId: string, agentId: string) => {
      await db.insert(externalAgentHolds).values({ companyId, agentId, provider: "muse", assignmentId: randomUUID(),
        bindingId: randomUUID(), bindingGeneration: 1, runId: randomUUID(), workerUnknown: true });
      return insertClaimableRun(companyId, agentId);
    }],
    ["its claim is rejected for now", insertUnresolvableOwnerRun],
    ["another run still executes its task", insertRunBehindPredecessor],
  ] as Array<[string, (companyId: string, agentId: string) => Promise<{ runId: string }>]>)(
    "starts the next waiting run when the one ahead cannot start because %s", async (_reason, insertHeldRun) => {
      const { companyId, agentId: heldAgentId } = await insertAgent();
      const runtimeConfig = { resources: ["builder"],
        heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 } };
      await db.update(agents).set({ runtimeConfig }).where(sql`${agents.id} = ${heldAgentId}`);
      const nextAgentId = randomUUID();
      await db.insert(agents).values({ id: nextAgentId, companyId, name: "Next Builder Agent", role: "engineer", status: "idle",
        adapterType: "codex_local", adapterConfig: {}, permissions: {}, runtimeConfig });
      const [resource] = await db.insert(resourceLimits).values({ companyId, key: "builder", name: "Build machine", slots: 1 }).returning();
      const { runId: heldRunId } = await insertHeldRun(companyId, heldAgentId);
      const { runId: nextRunId } = await insertClaimableRun(companyId, nextAgentId);
      // Both took their place while the slot was busy, the held run first. The slot is free now.
      await db.insert(resourceSlotClaims).values([heldRunId, nextRunId].map((runId, rank) =>
        ({ companyId, resourceId: resource!.id, runId, state: "waiting", rank })));

      // The first pass may offer the next run before the held one leaves the queue; dispatch then runs again.
      await heartbeat.resumeQueuedRuns();
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      expect(await runStatus(nextRunId)).toMatchObject({ status: "succeeded" });
      expect(await runStatus(heldRunId)).toMatchObject({ status: "queued", errorCode: null });
      expect(await db.select().from(resourceSlotClaims).where(sql`${resourceSlotClaims.runId} = ${heldRunId}`)).toEqual([]);
    }, 60_000);
});
