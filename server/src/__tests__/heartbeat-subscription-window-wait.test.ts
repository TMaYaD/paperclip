import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  budgetPolicies,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import type { ProviderQuotaResult } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { truncateTablesWithDeadlockRetry } from "./helpers/truncate-with-deadlock-retry.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { idleWorkSnapshot } from "../services/task-admission.js";
import {
  SUBSCRIPTION_WINDOW_SKIPPED_ERROR_CODE,
  SUBSCRIPTION_WINDOW_WAIT_EXHAUSTED_ERROR_CODE,
  SUBSCRIPTION_WINDOW_WAIT_MAX_MS,
  SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON,
  subscriptionWindowGateService,
} from "../services/subscription-window-gate.ts";
import { WORKSPACE_BUSY_RETRY_REASON } from "../modules/run-dispatch/domain/wake-context.ts";
import { runningProcesses } from "../adapters/index.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Subscription window wait test run.",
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
    `Skipping embedded Postgres heartbeat subscription window tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

// A complete run can take more than 5 seconds on a loaded machine.
const RUN_COMPLETION_TIMEOUT_MS = 20_000;

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

async function cleanupFixture(db: ReturnType<typeof createDb>) {
  // Post-run work (follow-up comments, issue checkout) can still be in flight
  // when the fixture is torn down; the helper retries that race.
  await truncateTablesWithDeadlockRetry(db, `
    TRUNCATE TABLE
      "issue_comments",
      "issue_relations",
      "issues",
      "heartbeat_run_events",
      "cost_events",
      "activity_log",
      "heartbeat_runs",
      "agent_wakeup_requests",
      "agent_runtime_state",
      "budget_policies",
      "agents",
      "companies"
    RESTART IDENTITY CASCADE
  `);
}

// A plausible session reset (two hours out): inside the wait bound, so the
// gate defers to it rather than clamping to the deadline.
const SATURATED_SESSION_RESET = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
const SATURATED_SESSION_RESUME = new Date(new Date(SATURATED_SESSION_RESET).getTime() + 30_000).toISOString();

function quotaResults(input: { fiveHourUsedPercent: number | null; sevenDayUsedPercent?: number | null }): ProviderQuotaResult[] {
  return [
    {
      provider: "openai",
      ok: true,
      windows: [
        {
          key: "five_hour",
          label: "5h limit",
          usedPercent: input.fiveHourUsedPercent,
          resetsAt: SATURATED_SESSION_RESET,
          valueLabel: null,
          detail: null,
        },
        {
          key: "seven_day",
          label: "Weekly limit",
          usedPercent: input.sevenDayUsedPercent ?? 10,
          resetsAt: null,
          valueLabel: null,
          detail: null,
        },
      ],
    },
  ];
}

describeEmbeddedPostgres("heartbeat subscription window wait", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let currentQuota: ProviderQuotaResult[] = quotaResults({ fiveHourUsedPercent: 0 });
  const GATEWAY_CONNECTION_ID = randomUUID();
  const gatewayQuota: ProviderQuotaResult = { ...quotaResults({ fiveHourUsedPercent: 95 })[0]!, provider: "anthropic" };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-subscription-window-");
    db = createDb(tempDb.connectionString);
    // Local keys read the matching provider; the one managed connection is a gateway account.
    const gate = subscriptionWindowGateService(db, {
      readConnectionUsage: async (_companyId, key) => key === GATEWAY_CONNECTION_ID
        ? gatewayQuota
        : currentQuota.find((row) => `local:${row.provider}` === key) ?? null,
    });
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
      subscriptionWindowGate: gate,
    });
    await ensureIssueRelationsTable(db);
  }, 90_000);

  beforeEach(() => {
    mockAdapterExecute.mockClear();
  });

  afterEach(async () => {
    currentQuota = quotaResults({ fiveHourUsedPercent: 0 });
    // A run that executed is still finishing its post-run lifecycle work when
    // the test body ends, and that work can enqueue and dispatch a follow-up
    // run for the same agent. Give it a moment to do so, drain the queue, and
    // only then tear the fixture down and forget the adapter calls; otherwise
    // a late follow-up executes against a truncated fixture and its call
    // leaks into the next test.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await waitForCondition(async () => {
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      return !runs.some((run) => run.status === "queued" || run.status === "running");
    });
    // Post-run lifecycle and accounting work outlives the run status; drain it
    // so truncation neither deadlocks nor races the next test's fixture.
    const runIds = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).then((runs) => runs.map((run) => run.id));
    await Promise.all(runIds.map((runId) => heartbeat.waitForRunExecutionDrain(runId)));
    await waitForCondition(async () => idleWorkSnapshot().active === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await cleanupFixture(db);
    runningProcesses.clear();
    mockAdapterExecute.mockClear();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAgentAndIssue() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    // Runs execute only for a responsible user who exists and is an active member.
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() })
      .onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Subscription window wait",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    return { companyId, agentId, issueId };
  }

  async function seedSessionPolicy(companyId: string, amount: number, options: { progressive?: boolean } = {}) {
    await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "company",
      scopeId: companyId,
      metric: "subscription_percent",
      provider: "openai",
      // Agents without a managed binding run on their harness's local credentials.
      connectionFilter: "local:openai",
      windowKind: "provider_session",
      amount,
      progressive: options.progressive ?? false,
    });
  }

  async function seedQueuedRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    invocationSource: "assignment" | "timer";
    /** Simulates a run promoted back to queued after earlier scheduled retries. */
    priorRetry?: {
      reason: string;
      attempt: number;
      resultJson?: Record<string, unknown>;
    };
  }) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: input.companyId,
      agentId: input.agentId,
      source: input.invocationSource,
      triggerDetail: "system",
      reason: input.invocationSource === "timer" ? "heartbeat_timer" : "issue_assigned",
      payload: { issueId: input.issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: input.invocationSource,
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: {
        issueId: input.issueId,
        wakeReason: input.invocationSource === "timer" ? "heartbeat_timer" : "issue_assigned",
      },
      ...(input.priorRetry
        ? {
            scheduledRetryReason: input.priorRetry.reason,
            scheduledRetryAttempt: input.priorRetry.attempt,
            resultJson: input.priorRetry.resultJson ?? null,
          }
        : {}),
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    return { runId, wakeupRequestId };
  }

  async function readRun(runId: string) {
    return db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
  }

  it.each([false, true])("rechecks Claude quota after an OpenAI wait (Claude saturated: %s)", async (saturated) => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 85 });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });
    await heartbeat.resumeQueuedRuns();
    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    const oldWaitStartedAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const deferred = await readRun(runId);
    const oldWait = (deferred?.resultJson as { subscriptionWindowWait: Record<string, unknown> }).subscriptionWindowWait;
    await db.update(heartbeatRuns).set({
      resultJson: { subscriptionWindowWait: { ...oldWait, waitStartedAt: oldWaitStartedAt } },
    }).where(eq(heartbeatRuns.id, runId));
    await db.insert(budgetPolicies).values({
      companyId, scopeType: "company", scopeId: companyId, metric: "subscription_percent",
      windowKind: "provider_session", provider: "anthropic", connectionFilter: "local:anthropic", amount: 80,
    });
    currentQuota = [...currentQuota, {
      ...quotaResults({ fiveHourUsedPercent: saturated ? 90 : 10 })[0]!, provider: "anthropic",
    }];
    await db.update(agents).set({ adapterType: "claude_local" }).where(eq(agents.id, agentId));
    expect((await heartbeat.promoteDueScheduledRetries()).runIds).toContain(runId);
    await heartbeat.resumeQueuedRuns();
    if (saturated) {
      expect(await waitForCondition(async () => {
        const run = await readRun(runId);
        return run?.status === "scheduled_retry"
          && (run.resultJson as { subscriptionWindowWait?: { provider?: string } } | null)?.subscriptionWindowWait?.provider === "anthropic";
      })).toBe(true);
      const newWait = await readRun(runId);
      expect(newWait?.scheduledRetryAttempt).toBe(1);
      expect((newWait?.resultJson as { subscriptionWindowWait: { waitStartedAt: string } }).subscriptionWindowWait.waitStartedAt)
        .not.toBe(oldWaitStartedAt);
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    } else {
      expect(await waitForCondition(async () => {
        const run = await readRun(runId);
        return mockAdapterExecute.mock.calls.length > 0
          && run != null && !["queued", "running"].includes(run.status);
      }, 60_000)).toBe(true);
    }
  }, 90_000);

  it.each(["pi_local", "opencode_local"])("leaves a MiniMax quota wait on %s alone until its window resets", async (adapterType) => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    // MiniMax is an Anthropic-compatible gateway, so its connection's provider is "anthropic".
    await db.update(agents).set({
      adapterType,
      runtimeConfig: {
        heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 },
        aiConnection: { mode: "shared", provider: "anthropic", method: "subscription", connectionId: GATEWAY_CONNECTION_ID, grantId: randomUUID() },
      },
    }).where(eq(agents.id, agentId));
    await db.insert(budgetPolicies).values({
      companyId, scopeType: "company", scopeId: companyId, metric: "subscription_percent",
      windowKind: "provider_session", provider: "anthropic", connectionFilter: GATEWAY_CONNECTION_ID, amount: 80,
    });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });
    await heartbeat.resumeQueuedRuns();
    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);

    for (let sweep = 0; sweep < 3; sweep += 1) {
      expect((await heartbeat.promoteDueScheduledRetries()).runIds).not.toContain(runId);
      await heartbeat.resumeQueuedRuns();
    }
    const run = await readRun(runId);
    expect(run).toMatchObject({ status: "scheduled_retry", scheduledRetryAttempt: 1 });
    expect(run?.scheduledRetryAt?.toISOString()).toBe(SATURATED_SESSION_RESUME);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("defers an assignment run to the window reset instead of cancelling it", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 85 });
    const { runId, wakeupRequestId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    const run = await readRun(runId);
    expect(run?.scheduledRetryReason).toBe(SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON);
    expect(run?.scheduledRetryAttempt).toBe(1);
    expect(run?.scheduledRetryAt?.toISOString()).toBe(SATURATED_SESSION_RESUME);
    expect(run?.errorCode).toBeNull();
    expect((run?.resultJson as Record<string, unknown>)?.subscriptionWindowWait).toMatchObject({
      quotaKey: "five_hour",
      usedPercent: 85,
      limitPercent: 80,
      provider: "openai",
    });
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    // Nothing on this path asks a human for help: the issue keeps its status,
    // the wake stays queued, and no comment is written.
    const issue = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]);
    expect(issue?.status).toBe("in_progress");
    const wake = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)).then((rows) => rows[0]);
    expect(wake?.status).toBe("queued");
    const comments = await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
    const events = await db
      .select({ message: heartbeatRunEvents.message })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    expect(events.some((event) => event.message?.startsWith("Deferred until the provider subscription window resets"))).toBe(true);
  });

  it("defers a run ahead of a progressive limit's released share to the catch-up time, not the reset", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    // The session resets in two hours, so three of its five hours (60%) have
    // elapsed and 60% of a progressive 100% limit is released. 75% used is
    // ahead of that; the release reaches 75% at 3.75h into the window, which
    // is 1h15m before the reset.
    await seedSessionPolicy(companyId, 100, { progressive: true });
    currentQuota = quotaResults({ fiveHourUsedPercent: 75 });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    const run = await readRun(runId);
    expect(run?.scheduledRetryReason).toBe(SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON);
    const expectedRelease = new Date(SATURATED_SESSION_RESET).getTime() - 75 * 60 * 1000;
    expect(Math.abs(run!.scheduledRetryAt!.getTime() - (expectedRelease + 30_000))).toBeLessThan(5_000);
    const wait = (run?.resultJson as Record<string, unknown>)?.subscriptionWindowWait as Record<string, unknown>;
    expect(wait).toMatchObject({ usedPercent: 75, limitPercent: 100, progressive: true, resetsAt: SATURATED_SESSION_RESET });
    expect(wait.releasedPercent as number).toBeCloseTo(60, 0);
    expect(Math.abs(new Date(wait.releaseAt as string).getTime() - expectedRelease)).toBeLessThan(5_000);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    const events = await db
      .select({ message: heartbeatRunEvents.message })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    expect(events.some((event) => event.message?.startsWith("Deferred until more of the progressive subscription limit is released"))).toBe(true);
  });

  it("promotes the deferred run and executes it once the window has reset", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 85 });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();
    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);

    // Simulate the reset: usage dropped and the scheduled time has passed.
    currentQuota = quotaResults({ fiveHourUsedPercent: 5 });
    await db
      .update(heartbeatRuns)
      .set({ scheduledRetryAt: new Date(Date.now() - 1_000) })
      .where(eq(heartbeatRuns.id, runId));

    const promotion = await heartbeat.promoteDueScheduledRetries();
    expect(promotion.runIds).toContain(runId);
    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "succeeded", RUN_COMPLETION_TIMEOUT_MS)).toBe(true);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  });

  it("drops a due wait without a run when the issue was parked in backlog after the deferral", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 85 });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();
    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    expect((await readRun(runId))?.resultJson).toMatchObject({ subscriptionWindowWait: { issueStatusAtWait: "in_progress" } });

    // A queue manager parks the work while the wake waits, then the wait comes due.
    await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, issueId));
    currentQuota = quotaResults({ fiveHourUsedPercent: 5 });
    await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 1_000) }).where(eq(heartbeatRuns.id, runId));

    expect((await heartbeat.promoteDueScheduledRetries()).runIds).not.toContain(runId);
    await heartbeat.resumeQueuedRuns();

    const run = await readRun(runId);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_parked" });
    const issue = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]);
    expect(issue?.status).toBe("backlog");
    const notes = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.parked_wake_due")));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ actorType: "system", agentId, runId,
      details: expect.objectContaining({ issueStatusAtWait: "in_progress", scheduledRetryReason: "subscription_window_wait" }) });
    expect(run?.startedAt).toBeNull();
    // Check this run only: a slow run from an earlier test can still reach the shared mock.
    const adapterCalls = mockAdapterExecute.mock.calls as unknown as Array<[{ runId: string }]>;
    expect(adapterCalls.map(([input]) => input.runId)).not.toContain(runId);
  });

  it("still promotes a due wait whose issue was already in backlog when the wake was deferred", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, issueId));
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 85 });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();
    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    expect((await readRun(runId))?.resultJson).toMatchObject({ subscriptionWindowWait: { issueStatusAtWait: "backlog" } });

    currentQuota = quotaResults({ fiveHourUsedPercent: 5 });
    await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 1_000) }).where(eq(heartbeatRuns.id, runId));
    expect((await heartbeat.promoteDueScheduledRetries()).runIds).toContain(runId);
  });

  it("re-defers a promoted run when the window is still saturated, counting attempts", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 99 });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();
    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    const firstWait = (await readRun(runId))?.resultJson as { subscriptionWindowWait?: { waitStartedAt?: string } };
    const waitStartedAt = firstWait.subscriptionWindowWait?.waitStartedAt;
    expect(typeof waitStartedAt).toBe("string");

    await db
      .update(heartbeatRuns)
      .set({ scheduledRetryAt: new Date(Date.now() - 1_000) })
      .where(eq(heartbeatRuns.id, runId));
    await heartbeat.promoteDueScheduledRetries();
    await heartbeat.resumeQueuedRuns();

    expect(
      await waitForCondition(async () => {
        const run = await readRun(runId);
        return run?.status === "scheduled_retry" && run.scheduledRetryAttempt === 2;
      }),
    ).toBe(true);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    // The wait chain keeps its original start so the time bound spans the whole wait.
    const secondWait = (await readRun(runId))?.resultJson as { subscriptionWindowWait?: { waitStartedAt?: string } };
    expect(secondWait.subscriptionWindowWait?.waitStartedAt).toBe(waitStartedAt);
  });

  it("starts a fresh wait when the run was last retried for an unrelated reason", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 99 });
    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      invocationSource: "assignment",
      priorRetry: { reason: WORKSPACE_BUSY_RETRY_REASON, attempt: 40 },
    });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    const run = await readRun(runId);
    expect(run?.scheduledRetryReason).toBe(SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON);
    expect(run?.scheduledRetryAttempt).toBe(1);
    expect(run?.errorCode).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("never schedules the resume past the wait deadline, even for a far-future reset", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 99 });
    const waitStartedAt = new Date(Date.now() - SUBSCRIPTION_WINDOW_WAIT_MAX_MS + 10 * 60 * 1000);
    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      invocationSource: "assignment",
      priorRetry: {
        reason: SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON,
        attempt: 3,
        resultJson: { subscriptionWindowWait: { waitStartedAt: waitStartedAt.toISOString() } },
      },
    });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    const run = await readRun(runId);
    expect(run?.scheduledRetryAttempt).toBe(4);
    const deadline = waitStartedAt.getTime() + SUBSCRIPTION_WINDOW_WAIT_MAX_MS;
    expect(run?.scheduledRetryAt?.getTime()).toBe(deadline);
    expect(run?.scheduledRetryAt?.getTime()).toBeLessThan(new Date(SATURATED_SESSION_RESET).getTime());
  });

  it("cancels a run that has waited longer than the maximum, regardless of how few deferrals that took", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 99 });
    const waitStartedAt = new Date(Date.now() - SUBSCRIPTION_WINDOW_WAIT_MAX_MS - 1_000);
    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      invocationSource: "assignment",
      priorRetry: {
        reason: SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON,
        attempt: 2,
        resultJson: { subscriptionWindowWait: { waitStartedAt: waitStartedAt.toISOString() } },
      },
    });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "cancelled")).toBe(true);
    const run = await readRun(runId);
    expect(run?.errorCode).toBe(SUBSCRIPTION_WINDOW_WAIT_EXHAUSTED_ERROR_CODE);
    expect(run?.error).toContain("2 consecutive deferrals");
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    // Same shape as the other pre-invocation cancels: the wake is settled and
    // nothing asks the board for help.
    const wake = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)).then((rows) => rows[0]);
    expect(wake?.status).toBe("cancelled");
    const comments = await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  });

  it("skips a timer heartbeat quietly while the window is saturated", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = quotaResults({ fiveHourUsedPercent: 100 });
    const { runId, wakeupRequestId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "timer" });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "cancelled")).toBe(true);
    const run = await readRun(runId);
    expect(run?.errorCode).toBe(SUBSCRIPTION_WINDOW_SKIPPED_ERROR_CODE);
    const wake = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)).then((rows) => rows[0]);
    expect(wake?.status).toBe("skipped");
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    const comments = await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  });

  it("runs normally when no subscription policy exists, even with a saturated window", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    currentQuota = quotaResults({ fiveHourUsedPercent: 100 });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "succeeded", RUN_COMPLETION_TIMEOUT_MS)).toBe(true);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  });

  it("holds a run for a re-check when the quota snapshot is unavailable and a limit is set", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    await seedSessionPolicy(companyId, 80);
    currentQuota = [{ provider: "openai", ok: false, error: "usage endpoint down", windows: [] }];
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });
    const before = Date.now();

    await heartbeat.resumeQueuedRuns();

    // Dispatching blind is how a limit gets busted: the run waits for the
    // unknown-usage re-check instead of starting, and the wait says why.
    expect(await waitForCondition(async () => (await readRun(runId))?.status === "scheduled_retry")).toBe(true);
    const run = await readRun(runId);
    expect(run?.scheduledRetryReason).toBe(SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON);
    expect(run?.scheduledRetryAttempt).toBe(1);
    expect(run?.errorCode).toBeNull();
    const retryDelayMs = (run?.scheduledRetryAt?.getTime() ?? 0) - before;
    expect(retryDelayMs).toBeGreaterThanOrEqual(5 * 60_000 - 1_000);
    expect(retryDelayMs).toBeLessThanOrEqual(5 * 60_000 + 30_000);
    expect((run?.resultJson as Record<string, unknown>)?.subscriptionWindowWait).toMatchObject({
      quotaKey: "five_hour",
      usedPercent: null,
      usageUnknown: true,
      limitPercent: 80,
      provider: "openai",
    });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("runs normally when the quota snapshot is unavailable and no limit is set", async () => {
    const { companyId, agentId, issueId } = await seedCompanyAgentAndIssue();
    currentQuota = [{ provider: "openai", ok: false, error: "usage endpoint down", windows: [] }];
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, invocationSource: "assignment" });

    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => (await readRun(runId))?.status === "succeeded", RUN_COMPLETION_TIMEOUT_MS)).toBe(true);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  });
});
