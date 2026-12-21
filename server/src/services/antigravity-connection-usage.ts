import type { Db } from "@paperclipai/db";
import type { AiConnectionBinding, AiConnectionUsage, AiConnectionUsageLimit } from "@paperclipai/shared";
import { AntigravityRuntimeUnavailableError, AntigravityUsageCleanupError, AntigravityUsageError, readAntigravityUsage } from "../vendor/paperclip-runner/index.js";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { prepareManagedAiRuntime } from "./ai-connection-runtime.js";
import { RetiredCredentialRecoveryError } from "./quota-credential-recovery.js";
import { retainGoogleCredentialCleanup } from "./retained-google-credential-cleanup.js";

type AntigravityUsage = Awaited<ReturnType<typeof readAntigravityUsage>>;
type Observation = Pick<AiConnectionUsage, "status" | "checkedAt" | "source" | "planType" | "limits" | "overage" | "errorCode" | "message">;

/** Read with no agent: account metadata, as for model discovery. */
const NO_AGENT = "00000000-0000-0000-0000-000000000000";
export const ANTIGRAVITY_USAGE_SOURCE = "antigravity_cli";
const WINDOW_SECONDS: Record<string, number> = { "5h": 5 * 3600, weekly: 7 * 86_400 };
const WINDOW_LABELS: Record<string, string> = { "5h": "5-hour limit", weekly: "Weekly limit" };

/**
 * Google's model groups as usage limits. Models in one group share its windows.
 * A group that lists its models ("Models within this group: Gemini Helium,
 * Gemini Hydrogen") is a model window: it holds only runs on those models. A
 * single group that lists no models is the account. Several groups that list no
 * models name only themselves, which matches no run (see quota-models.ts).
 */
export function antigravityUsageLimits(usage: AntigravityUsage): AiConnectionUsageLimit[] {
  const accountGroup = usage.groups.length === 1 && usage.groups[0]!.models.length === 0;
  return usage.groups.flatMap(group => group.buckets.map((bucket): AiConnectionUsageLimit => {
    const usedPercent = bucket.remainingFraction == null ? null : Math.round((1 - bucket.remainingFraction) * 1000) / 10;
    const window = bucket.window ?? "";
    return {
      id: `${group.name}.${bucket.id}`,
      label: `${group.name} · ${WINDOW_LABELS[window] ?? bucket.name}`,
      scope: accountGroup ? null : `group:${group.name}`,
      ...(accountGroup ? {} : { models: { names: group.models.length > 0 ? group.models : [group.name] } }),
      windowDurationSeconds: WINDOW_SECONDS[window] ?? null,
      resetsAt: bucket.resetTime,
      usedPercent,
      remainingPercent: usedPercent == null ? null : Math.max(0, 100 - usedPercent),
      used: null, limit: null, remaining: null, unit: "percent",
      limitReached: bucket.remainingFraction == null ? null : bucket.remainingFraction <= 0,
      allowed: null,
    };
  }));
}

/**
 * One Google subscription connection's Antigravity quota, read with the pinned
 * `agy usage` command in a private credential home. The exact grant is selected
 * (an organization grant as shared, a personal grant as its owner's delegated
 * use), and the managed runtime saves any refreshed token, as for model discovery.
 *
 * Selection applies the grant's human access rule, so the read acts as a user:
 * the viewer when one asked (the Costs page), otherwise a user the grant itself
 * names (a personal grant's owner, or the user who shared an organization
 * grant). Selection still checks that user's membership and access. A refused
 * or failed selection is reported as this account's unavailable usage; it never
 * throws, so one account cannot fail a page of other accounts.
 */
export async function antigravityConnectionUsage(db: Db, input: {
  companyId: string;
  connectionId: string;
  grantId: string;
  grantKind: string;
  subjectUserId: string | null;
  createdByUserId?: string | null;
  /** The user viewing the usage, when one asked for it. */
  viewerUserId?: string | null;
}): Promise<Observation> {
  const base = { checkedAt: new Date().toISOString(), source: ANTIGRAVITY_USAGE_SOURCE, planType: null, limits: [], overage: null };
  const organization = input.grantKind === "organization";
  const actingUserId = input.viewerUserId ?? (organization ? input.createdByUserId : input.subjectUserId) ?? null;
  if (!actingUserId) {
    return { ...base, status: "unavailable", errorCode: "permission_denied", message: "No user with access to this Google account is available to read its usage." };
  }
  const binding: AiConnectionBinding = organization
    ? { mode: "shared", provider: "google", method: "subscription", connectionId: input.connectionId, grantId: input.grantId }
    : { mode: "delegated", provider: "google", method: "subscription", connectionId: input.connectionId, grantId: input.grantId };
  let runtime: Awaited<ReturnType<typeof prepareManagedAiRuntime>>;
  try {
    runtime = await prepareManagedAiRuntime(db, {
      companyId: input.companyId, responsibleUserId: actingUserId,
      agentId: NO_AGENT, adapterType: "paperclip_runner", binding,
      allowUninstalledPersonal: true, allowUninstalledShared: true,
      config: { provider: "acpx", acpxAgent: "antigravity" },
    });
  } catch (error) {
    const refused = error instanceof HttpError && error.status === 403;
    logger.warn({ companyId: input.companyId, connectionId: input.connectionId, refused }, "Antigravity usage account selection failed");
    return refused
      ? { ...base, status: "unavailable", errorCode: "permission_denied", message: "This Google account is not shared with a user who can read its usage." }
      : { ...base, status: "error", errorCode: "provider_unavailable", message: "Could not prepare the Google account to read its usage." };
  }
  let retained = false;
  try {
    if (runtime.attribution.method !== "subscription") {
      return { ...base, status: "unsupported", errorCode: "unsupported", message: "Usage is available only for Google sign-in connections." };
    }
    const home = runtime.config.env.GEMINI_HOME;
    if (typeof home !== "string" || !home) {
      return { ...base, status: "unavailable", errorCode: "connection_unavailable", message: "The Google account is unavailable." };
    }
    try {
      const usage = await readAntigravityUsage(home);
      return { ...base, status: "ok", limits: antigravityUsageLimits(usage) };
    } catch (error) {
      if (error instanceof AntigravityUsageCleanupError) {
        // The native owner keeps the live child; keep this credential home until it retires.
        retained = true;
        if (runtime.retainedCleanupScope) retainGoogleCredentialCleanup({
          scope: runtime.retainedCleanupScope, home, cleanup: runtime.cleanup, retired: error.retired,
        });
      }
      if (error instanceof AntigravityUsageError && error.code === "signed_out") {
        return { ...base, status: "unavailable", errorCode: "authentication_required", message: "Reconnect this Google account to read its usage." };
      }
      if (error instanceof AntigravityRuntimeUnavailableError) {
        logger.warn({ companyId: input.companyId, code: error.code }, "Antigravity usage runtime is unavailable");
        return { ...base, status: "error", errorCode: "provider_unavailable", message: "This server does not have the current Google Antigravity runtime." };
      }
      return { ...base, status: "error", errorCode: error instanceof AntigravityUsageError && error.code === "invalid_response" ? "invalid_response" : "provider_unavailable",
        message: "Could not read Google Antigravity usage. Try again later." };
    }
  } finally {
    if (!retained) {
      try { await runtime.cleanup(); }
      catch (error) {
        if (!(error instanceof RetiredCredentialRecoveryError) && runtime.retainedCleanupScope) {
          retainGoogleCredentialCleanup({ scope: runtime.retainedCleanupScope,
            home: typeof runtime.config.env.GEMINI_HOME === "string" ? runtime.config.env.GEMINI_HOME : undefined, cleanup: runtime.cleanup });
        }
        logger.warn({ companyId: input.companyId, code: "ANTIGRAVITY_USAGE_CREDENTIAL_CLEANUP_PENDING" },
          "Antigravity usage credential cleanup is retained for recovery");
      }
    }
  }
}
