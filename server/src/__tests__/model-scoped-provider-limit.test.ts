import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ProviderQuotaResult, QuotaWindow } from "@paperclipai/shared";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { createProviderLimitWait } from "../services/heartbeat/provider-limit-wait.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping model-scoped provider limit tests: ${recoveryPostgresSupport.reason}`);

/** A refusal on one model's own allowance must not hold the agent once it runs another model with room. */
describePostgres("model-scoped provider limit holds", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("model-provider-limit-");
    db = createDb(temporary.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  const refusedMinutesAgo = 5;
  async function seed(model: string) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Model limit fixture", issuePrefix: `M${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", adapterType: "claude_local", status: "idle", adapterConfig: { model } });
    // The run that Anthropic refused on the Opus weekly allowance, on the host's own login.
    await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation", triggerDetail: "system", status: "failed",
      startedAt: new Date(Date.now() - (refusedMinutesAgo + 2) * 60_000), finishedAt: new Date(Date.now() - refusedMinutesAgo * 60_000),
      errorCode: "native_provider_usage_limit",
      resultJson: { providerFailure: { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "quota_exhausted",
        retryability: "unknown", message: "You've hit your Opus limit", retryAt: new Date(Date.now() + 3 * 86_400_000).toISOString() } } });
    return { companyId, agentId };
  }

  const window = (key: string, usedPercent: number | null, models?: QuotaWindow["models"]): QuotaWindow =>
    ({ key, label: key, usedPercent, resetsAt: null, valueLabel: null, ...(models ? { models } : {}) });
  const reading = (windows: QuotaWindow[], minutesAgo = 1): ProviderQuotaResult =>
    ({ provider: "anthropic", ok: true, windows, observedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() });
  const opusSpent = [window("five_hour", 20), window("seven_day", 60), window("seven_day", 100, { families: ["opus"] })];

  async function defer(f: { companyId: string; agentId: string }, observation: ProviderQuotaResult | null) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running",
      invocationSource: "automation", triggerDetail: "system", contextSnapshot: {} }).returning();
    const readQuotaObservation = vi.fn(async () => observation);
    const deps = {
      setRunStatusIfRunning: vi.fn(async () => ({ updated: true, run: { ...run, status: "cancelled" } })),
      setWakeupStatus: vi.fn(async () => undefined),
      appendRunEvent: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun: vi.fn(async () => ({ outcome: "scheduled" })),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
      providerQuotaScope: vi.fn(async () => null),
      readQuotaObservation,
    };
    const deferred = await createProviderLimitWait(db, deps as never)
      .deferRunForProviderLimit(run, agent, { resumingAdmittedRun: false, conversation: false });
    return { deferred, readQuotaObservation };
  }

  it("lets the agent run on another model when only the refused model's allowance is spent", async () => {
    const { deferred, readQuotaObservation } = await defer(await seed("claude-sonnet-5-5"), reading(opusSpent));
    expect(deferred).toBe(false);
    expect(readQuotaObservation).toHaveBeenCalledOnce();
  });

  it("still holds the agent on the refused model", async () => {
    expect((await defer(await seed("claude-opus-5-5"), reading(opusSpent))).deferred).toBe(true);
  });

  it("holds when the reading predates the refusal, is missing, or shows the account spent", async () => {
    expect((await defer(await seed("claude-sonnet-5-5"), reading(opusSpent, refusedMinutesAgo + 10))).deferred).toBe(true);
    expect((await defer(await seed("claude-sonnet-5-5"), null)).deferred).toBe(true);
    expect((await defer(await seed("claude-sonnet-5-5"), reading([window("seven_day", 100), window("seven_day", 100, { families: ["opus"] })]))).deferred).toBe(true);
  });
});
