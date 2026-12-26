import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, aiProviderDefaults, budgetPolicies, connectionGrants } from "@paperclipai/db";
import {
  aiRuntimeConnectionBindingSchema,
  localConnectionKey,
  localCredentialProviderForAdapter,
  SUBSCRIPTION_BUDGET_PACE_UNIT,
  SUBSCRIPTION_BUDGET_WINDOW_DURATION_MS,
  SUBSCRIPTION_BUDGET_WINDOW_QUOTA_KEYS,
  applicableQuotaWindows,
  quotaModelMatches,
  type QuotaRunModel,
  isSubscriptionBudgetWindowKind,
  type BudgetScopeType,
  type ProviderQuotaResult,
  type QuotaWindow,
  type SubscriptionBudgetWindowKind,
} from "@paperclipai/shared";
import { localCredentialProviderSql } from "./budget-exposure.js";
import { type QuotaSnapshotReader } from "./quota-windows.js";
import { createConnectionUsageReader, type ConnectionUsageReader } from "./connection-usage-windows.js";

/**
 * Subscription window gate.
 *
 * A `subscription_percent` budget policy says: "do not start new runs for this
 * scope while the provider's subscription window (session or week) is at or
 * above N% used". Unlike a `billed_cents` hard stop, crossing the threshold is
 * not an incident and never pauses the scope: the window resets on its own, so
 * the queued run is *deferred* to the reset time and promoted again by the
 * ordinary scheduled-retry loop. Nothing in this path asks the board for help.
 *
 * A progressive pace policy releases quota at a configured rate: percent per
 * day for a week, or per hour for a session. It can release the full quota
 * before reset. A separate fixed cap can bound total usage in that window.
 * Every matching policy must permit dispatch. Usage ahead of pace waits for
 * release; usage at the cap waits for reset.
 */

/** `heartbeat_runs.scheduled_retry_reason` for a run deferred by this gate. */
export const SUBSCRIPTION_WINDOW_WAIT_RETRY_REASON = "subscription_window_wait";
/** `heartbeat_runs.error_code` for a timer heartbeat skipped by this gate. */
export const SUBSCRIPTION_WINDOW_SKIPPED_ERROR_CODE = "subscription_window_skipped";

/** A run held because its connection's money budget is reached. */
export const CONNECTION_BUDGET_WAIT_RETRY_REASON = "connection_budget_wait";
export const CONNECTION_BUDGET_SKIPPED_ERROR_CODE = "connection_budget_skipped";
/** How often a held run re-checks a reached connection budget (it may be raised). */
export const CONNECTION_BUDGET_RECHECK_MS = 10 * 60 * 1000;
/** `heartbeat_runs.error_code` when a run was deferred too many times in a row. */
export const SUBSCRIPTION_WINDOW_WAIT_EXHAUSTED_ERROR_CODE = "subscription_window_wait_exhausted";

/** Wait used when the provider reports no reset time for a saturated window. */
export const SUBSCRIPTION_WINDOW_WAIT_DEFAULT_MS = readPositiveIntEnv(
  "PAPERCLIP_SUBSCRIPTION_WINDOW_WAIT_DEFAULT_MS",
  15 * 60 * 1000,
);
/**
 * Re-check interval while a limited window's usage cannot be read. A limit
 * that cannot be checked holds new runs instead of letting them through: the
 * operator asked for headroom, and dispatching blind is how a limit gets
 * busted. Removing the limit lets runs proceed at the operator's discretion.
 */
export const SUBSCRIPTION_WINDOW_UNKNOWN_WAIT_MS = readPositiveIntEnv(
  "PAPERCLIP_SUBSCRIPTION_WINDOW_UNKNOWN_WAIT_MS",
  5 * 60 * 1000,
);
/**
 * Opt-in allowance for stale reads. By default a stale read (the last good
 * value, reused because the latest refresh was throttled or failed) never
 * clears a run: nothing bounds how far usage has moved since it was taken, so
 * the run holds for a re-check. An operator who would rather keep dispatching
 * through a throttled minute sets a maximum age here; a stale read younger
 * than that clears the run when it still leaves headroom after the drift
 * allowance below (per minute of age; one percent a minute is the burn rate
 * observed on a busy session window). Unset or 0 keeps the strict default.
 */
export const SUBSCRIPTION_WINDOW_STALE_READ_MAX_AGE_MS = readNonNegativeIntEnv(
  "PAPERCLIP_SUBSCRIPTION_WINDOW_STALE_READ_MAX_AGE_MS",
  0,
);
export const SUBSCRIPTION_WINDOW_USAGE_DRIFT_PERCENT_PER_MINUTE = readPositiveNumberEnv(
  "PAPERCLIP_SUBSCRIPTION_WINDOW_USAGE_DRIFT_PERCENT_PER_MINUTE",
  1,
);
/**
 * Upper bound on how long one run may keep waiting, measured from its first
 * consecutive deferral by this gate. A weekly window can stay legitimately
 * saturated for seven days, and the Claude CLI fallback reports no reset time
 * at all (so a saturated window is re-checked every default wait), which is
 * why the bound is a duration rather than a count of deferrals. It only trips
 * when the quota snapshot is stale or the account is wedged; the run is then
 * cancelled the way the daily cap cancels a queued run, so the problem becomes
 * visible instead of waiting forever.
 */
export const SUBSCRIPTION_WINDOW_WAIT_MAX_MS = readPositiveIntEnv(
  "PAPERCLIP_SUBSCRIPTION_WINDOW_WAIT_MAX_MS",
  8 * 24 * 60 * 60 * 1000,
);
/** Small margin after the reported reset so the provider has rolled the window. */
const SUBSCRIPTION_WINDOW_RESET_MARGIN_MS = 30 * 1000;

function readPositiveIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (typeof raw !== "string" || raw.trim().length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readNonNegativeIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (typeof raw !== "string" || raw.trim().length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function readPositiveNumberEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (typeof raw !== "string" || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export type StaleReadVerdict =
  | { clears: true; ageMs: number; projectedPercent: number }
  | {
      clears: false;
      ageMs: number | null;
      projectedPercent: number | null;
      why: "disabled" | "no_read_time" | "too_old" | "no_headroom";
    };

/**
 * Pure check: may a stale below-limit read still clear a run? Never by
 * default. When an operator opts in with a maximum age, only a read younger
 * than that which, after allowing for usage drift since it was taken, still
 * sits under the limit.
 */
export function judgeStaleRead(input: {
  usedPercent: number;
  limitPercent: number;
  observedAt: string | null | undefined;
  now: Date;
  maxAgeMs?: number;
  driftPercentPerMinute?: number;
}): StaleReadVerdict {
  const maxAgeMs = input.maxAgeMs ?? SUBSCRIPTION_WINDOW_STALE_READ_MAX_AGE_MS;
  const drift = input.driftPercentPerMinute ?? SUBSCRIPTION_WINDOW_USAGE_DRIFT_PERCENT_PER_MINUTE;
  if (maxAgeMs <= 0) return { clears: false, ageMs: null, projectedPercent: null, why: "disabled" };
  const observed = input.observedAt ? new Date(input.observedAt).getTime() : Number.NaN;
  if (Number.isNaN(observed)) return { clears: false, ageMs: null, projectedPercent: null, why: "no_read_time" };
  const ageMs = Math.max(0, input.now.getTime() - observed);
  const projectedPercent = input.usedPercent + drift * (ageMs / 60_000);
  if (ageMs > maxAgeMs) return { clears: false, ageMs, projectedPercent, why: "too_old" };
  if (projectedPercent >= input.limitPercent) return { clears: false, ageMs, projectedPercent, why: "no_headroom" };
  return { clears: true, ageMs, projectedPercent };
}

/**
 * Whether the gate would hold new runs for a policy given the observation the
 * summary shows: unreadable usage under a limit, or a stale read that is too
 * old or too close to the limit. Used to label the budget card honestly.
 */
export function isSubscriptionUsageHeld(input: {
  limitPercent: number;
  usedPercent: number | null;
  stale: boolean;
  observedAt: string | null | undefined;
  now?: Date;
  staleReadMaxAgeMs?: number;
}): boolean {
  if (input.limitPercent <= 0) return false;
  if (input.usedPercent == null) return true;
  if (input.usedPercent >= input.limitPercent) return false;
  if (!input.stale) return false;
  return !judgeStaleRead({
    usedPercent: input.usedPercent,
    limitPercent: input.limitPercent,
    observedAt: input.observedAt,
    now: input.now ?? new Date(),
    maxAgeMs: input.staleReadMaxAgeMs,
  }).clears;
}

export type SubscriptionWindowPolicy = {
  provider?: string;
  id: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  windowKind: SubscriptionBudgetWindowKind;
  /** Percent of the window that may be used before new runs are deferred. */
  amount: number;
  /** Release `amount` evenly over the window: only the elapsed share is in force. */
  progressive: boolean;
  pacePercent?: number | null;
  /** "" or absent: every model. Otherwise the rule applies only to runs on matching models. */
  modelFilter?: string | null;
};

export type SubscriptionWindowWait = {
  policyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  windowKind: SubscriptionBudgetWindowKind;
  quotaKey: string;
  provider: string;
  /** Percent used, or null when the run is held because usage could not be read. */
  usedPercent: number | null;
  /** The configured limit, released in full or progressively (see `progressive`). */
  limitPercent: number;
  progressive: boolean;
  pacePercent?: number | null;
  /**
   * Percent of the window in force at decision time: `limitPercent` for a
   * fixed limit, the elapsed share for a progressive one; null when usage is
   * unknown and the hold is a re-check.
   */
  releasedPercent: number | null;
  /**
   * When a progressive limit has released enough for the usage, so the run
   * can be re-checked before the reset; null when the wait is for the reset
   * or a re-check of unknown usage.
   */
  releaseAt: string | null;
  /** True when the hold is for unreadable usage rather than a reached limit. */
  usageUnknown: boolean;
  resetsAt: string | null;
  /** When the deferred run should be promoted again. */
  resumeAt: Date;
  reason: string;
};

export type SubscriptionWindowObservation = {
  usedPercent: number | null;
  resetsAt: string | null;
  /** True when the latest provider read failed and this comes from the last successful read. */
  stale: boolean;
  /** ISO timestamp of the provider read behind this observation, null for a raw adapter result. */
  observedAt: string | null;
};

function parseResetsAt(value: string | null | undefined, now: Date): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.getTime() > now.getTime() ? parsed : null;
}

/** The account-wide window of this length; model windows are selected with applicableQuotaWindows. */
export function findQuotaWindow(
  windows: QuotaWindow[],
  windowKind: SubscriptionBudgetWindowKind,
): QuotaWindow | null {
  const key = SUBSCRIPTION_BUDGET_WINDOW_QUOTA_KEYS[windowKind];
  return windows.find((window) => window.key === key && !window.models) ?? null;
}

/** The most used of several windows; a window without utilization counts as tightest (unknown). */
function tightestWindow(windows: QuotaWindow[]): QuotaWindow | null {
  let chosen: QuotaWindow | null = null;
  for (const window of windows) {
    if (window.usedPercent == null) return window;
    if (!chosen || window.usedPercent > (chosen.usedPercent ?? -1)) chosen = window;
  }
  return chosen;
}

export type SubscriptionWindowRelease = {
  /** Percent of the window the policy allows right now. */
  releasedPercent: number;
  /** Share of the window elapsed (0-1), null when the reset time is unknown. */
  elapsedFraction: number | null;
  /** Window bounds derived from the reported reset, null when it is unknown. */
  windowStart: Date | null;
  windowEnd: Date | null;
};

/**
 * Pure: the part of a limit in force at `now`. A fixed limit is in force in
 * full. A progressive limit is released linearly over the provider window:
 * the released share is `pace × elapsed time`, capped at the provider quota, with the window start
 * derived from the reported reset minus the nominal window length. Without a
 * usable reset time the window position is unknown, so the full limit
 * applies: the configured ceiling still holds and only the smoothing is lost,
 * which beats holding every run until a reset is reported.
 */
export function releaseSubscriptionLimit(input: {
  limitPercent: number;
  windowKind: SubscriptionBudgetWindowKind;
  progressive: boolean;
  pacePercent?: number | null;
  resetsAt: string | null | undefined;
  now?: Date;
}): SubscriptionWindowRelease {
  const now = input.now ?? new Date();
  const resetsAt = parseResetsAt(input.resetsAt, now);
  if (!resetsAt) {
    return { releasedPercent: input.limitPercent, elapsedFraction: null, windowStart: null, windowEnd: null };
  }
  const durationMs = SUBSCRIPTION_BUDGET_WINDOW_DURATION_MS[input.windowKind];
  const windowStart = new Date(resetsAt.getTime() - durationMs);
  const elapsedFraction = Math.min(1, Math.max(0, (now.getTime() - windowStart.getTime()) / durationMs));
  return {
    releasedPercent: input.progressive
      ? Math.min(input.limitPercent, input.pacePercent != null
        ? input.pacePercent * (elapsedFraction * SUBSCRIPTION_BUDGET_PACE_UNIT[input.windowKind].unitsPerWindow)
        : input.limitPercent * elapsedFraction)
      : input.limitPercent,
    elapsedFraction,
    windowStart,
    windowEnd: resetsAt,
  };
}

export type SubscriptionReleaseEvaluation = {
  release: SubscriptionWindowRelease;
  /** True when usage is at or ahead of the released share, so new runs wait. */
  held: boolean;
  /**
   * When a progressive limit catches up with the usage, set only while held
   * below the full limit; null when the full limit is reached (the wait is
   * then for the reset) or when nothing is held.
   */
  releaseAt: Date | null;
};

/**
 * Pure: compares known usage with the released share of a limit. Usage of 0
 * is never held, because nothing has been consumed to pace. Held below the
 * full limit, a progressive policy names the moment its linear release
 * reaches the usage (`windowStart + used / pace`), which is the
 * earliest time the run can go again; at or above the full limit the reset
 * is the only way out, as for a fixed limit.
 */
export function evaluateSubscriptionRelease(input: {
  usedPercent: number;
  limitPercent: number;
  windowKind: SubscriptionBudgetWindowKind;
  progressive: boolean;
  pacePercent?: number | null;
  resetsAt: string | null | undefined;
  now?: Date;
}): SubscriptionReleaseEvaluation {
  const release = releaseSubscriptionLimit(input);
  const held = input.limitPercent > 0 && input.usedPercent > 0 && input.usedPercent >= release.releasedPercent;
  if (!held || !input.progressive || input.usedPercent >= input.limitPercent || !release.windowStart) {
    return { release, held, releaseAt: null };
  }
  const durationMs = SUBSCRIPTION_BUDGET_WINDOW_DURATION_MS[input.windowKind];
  const share = Math.min(1, Math.max(0, input.pacePercent != null
    ? (input.usedPercent / input.pacePercent) / SUBSCRIPTION_BUDGET_PACE_UNIT[input.windowKind].unitsPerWindow
    : input.usedPercent / input.limitPercent));
  return {
    release,
    held,
    releaseAt: new Date(release.windowStart.getTime() + share * durationMs),
  };
}

function formatPercent(value: number) {
  return String(Math.round(value * 10) / 10);
}

export function observeSubscriptionWindow(
  result: ProviderQuotaResult | null | undefined,
  windowKind: SubscriptionBudgetWindowKind,
  /** A model rule's filter: observe the tightest of the account window and that model's windows. */
  modelFilter?: string | null,
): SubscriptionWindowObservation | null {
  if (!result || !result.ok) return null;
  const window = modelFilter?.trim()
    ? tightestWindow(applicableQuotaWindows(result.windows, SUBSCRIPTION_BUDGET_WINDOW_QUOTA_KEYS[windowKind], { modelFilter }))
    : findQuotaWindow(result.windows, windowKind);
  if (!window) return null;
  return {
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    stale: result.stale === true,
    observedAt: result.observedAt ?? null,
  };
}

/**
 * Pure decision: given the active subscription policies for a dispatch and the
 * provider's quota result, return the wait to apply, or null to proceed.
 *
 * A policy whose window cannot be read (the provider row is missing or not ok,
 * the window is absent, or it carries no utilization) holds the run for
 * `unknownWaitMs` and re-checks; only a scope with no limit stays open. A
 * stale result (the last good read, reused because the latest refresh was
 * throttled or failed) at or above the limit defers to the reset as usual.
 * Below the limit it never clears the run by default, because real usage may
 * have crossed the limit since that read, so the run holds for a re-check; an
 * operator may opt in to accepting young reads with headroom (see
 * judgeStaleRead). When several policies block at once, the wait ends at the latest
 * resume time, because every blocking window has to clear before a run can
 * start, so a known saturated window outranks an unknown one.
 *
 * A progressive policy is measured against its released share rather than the
 * full limit (see evaluateSubscriptionRelease): held below the full limit, the
 * run resumes just after the release catches up with the usage instead of at
 * the reset. The stale rule applies to the released share the same way.
 */
export function decideSubscriptionWindowWait(input: {
  policies: SubscriptionWindowPolicy[];
  /** The provider's row from the quota snapshot, or null when it has none. */
  result: ProviderQuotaResult | null | undefined;
  provider: string;
  /** The run's model. Model windows and model rules apply only when it matches. */
  model?: QuotaRunModel | null;
  now?: Date;
  defaultWaitMs?: number;
  unknownWaitMs?: number;
  staleReadMaxAgeMs?: number;
  usageDriftPercentPerMinute?: number;
}): SubscriptionWindowWait | null {
  const now = input.now ?? new Date();
  const defaultWaitMs = input.defaultWaitMs ?? SUBSCRIPTION_WINDOW_WAIT_DEFAULT_MS;
  const unknownWaitMs = input.unknownWaitMs ?? SUBSCRIPTION_WINDOW_UNKNOWN_WAIT_MS;
  const result = input.result ?? null;
  const windows = result?.ok ? result.windows : null;
  const stale = result?.stale === true;
  let chosen: SubscriptionWindowWait | null = null;

  for (const policy of input.policies) {
    if (policy.amount <= 0 || (policy.provider && policy.provider !== input.provider)) continue;
    const modelFilter = policy.modelFilter?.trim() || null;
    // A model rule holds only runs on its models; a run of unknown model is not held by it.
    if (modelFilter && !(input.model && quotaModelMatches({ names: [modelFilter] }, input.model))) continue;
    const quotaKey = SUBSCRIPTION_BUDGET_WINDOW_QUOTA_KEYS[policy.windowKind];
    const applicable = windows ? applicableQuotaWindows(windows, quotaKey, { model: input.model, modelFilter }) : [];
    // The provider meters this length only per model, and none covers the run's model: nothing applies.
    if (windows && applicable.length === 0 && windows.some((window) => window.key === quotaKey)) continue;
    // Every applicable window is checked; the one that holds the run longest decides (the tightest).
    for (const window of applicable.length > 0 ? applicable : [null]) {
      const windowLabel = `${SUBSCRIPTION_WINDOW_LABELS[policy.windowKind] ?? "subscription"}${window?.models ? ` (${window.label})` : ""}`;
      const base = {
        policyId: policy.id,
        scopeType: policy.scopeType,
        scopeId: policy.scopeId,
        windowKind: policy.windowKind,
        quotaKey: SUBSCRIPTION_BUDGET_WINDOW_QUOTA_KEYS[policy.windowKind],
        provider: input.provider,
        limitPercent: policy.amount,
        progressive: policy.progressive,
        pacePercent: policy.pacePercent,
      };
      const usedPercent = window?.usedPercent ?? null;
      const evaluation =
        usedPercent == null
          ? null
          : evaluateSubscriptionRelease({
              usedPercent,
              limitPercent: policy.amount,
              windowKind: policy.windowKind,
              progressive: policy.progressive,
              pacePercent: policy.pacePercent,
              resetsAt: window?.resetsAt,
              now,
            });
      // A stale read that the release would let through must still prove
      // headroom against the share in force now (see judgeStaleRead).
      const staleVerdict =
        stale && usedPercent != null && evaluation != null && !evaluation.held
          ? judgeStaleRead({
              usedPercent,
              limitPercent: evaluation.release.releasedPercent,
              observedAt: result?.observedAt,
              now,
              maxAgeMs: input.staleReadMaxAgeMs,
              driftPercentPerMinute: input.usageDriftPercentPerMinute,
            })
          : null;
      let candidate: SubscriptionWindowWait;
      if (usedPercent == null || evaluation == null || (staleVerdict && !staleVerdict.clears)) {
        const staleCause = () => {
          const failed = `the latest provider read ${result?.rateLimited ? "was throttled" : "failed"}${result?.error ? ` (${result.error})` : ""}`;
          const last = `the last good read of ${usedPercent}%${result?.observedAt ? ` at ${result.observedAt}` : ""}`;
          if (!staleVerdict || staleVerdict.clears) return `${failed}, and ${last} cannot clear the limit`;
          if (staleVerdict.why === "disabled") {
            return `${failed}, and ${last} cannot clear the limit (stale reads are not accepted unless ` +
              "PAPERCLIP_SUBSCRIPTION_WINDOW_STALE_READ_MAX_AGE_MS is set)";
          }
          if (staleVerdict.why === "no_read_time") return `${failed}, and ${last} has no read time`;
          const ageMin = Math.round((staleVerdict.ageMs ?? 0) / 6_000) / 10;
          if (staleVerdict.why === "too_old") return `${failed}, and ${last} is ${ageMin} min old, older than the gate accepts`;
          return `${failed}, and ${last} is ${ageMin} min old, which with usage drift may already be at the limit`;
        };
        const cause =
          windows == null
            ? `provider usage could not be read${result?.error ? ` (${result.error})` : ""}`
            : !window
              ? "the provider did not report this window"
              : usedPercent == null
                ? "the provider reported this window without utilization"
                : staleCause();
        candidate = {
          ...base,
          usedPercent: null,
          releasedPercent: null,
          releaseAt: null,
          usageUnknown: true,
          resetsAt: null,
          resumeAt: new Date(now.getTime() + unknownWaitMs),
          reason:
            `${input.provider} ${windowLabel} subscription window usage is unknown (${cause}); ` +
            `new runs wait while the ${policy.amount}% limit for the ${policy.scopeType} scope cannot be checked`,
        };
      } else {
        if (!evaluation.held) continue;
        const resetsAt = parseResetsAt(window!.resetsAt, now);
        const releaseAt = evaluation.releaseAt;
        const releasedPercent = evaluation.release.releasedPercent;
        candidate = {
          ...base,
          usedPercent,
          releasedPercent,
          releaseAt: releaseAt ? releaseAt.toISOString() : null,
          usageUnknown: false,
          resetsAt: resetsAt ? resetsAt.toISOString() : null,
          resumeAt: releaseAt
            ? new Date(releaseAt.getTime() + SUBSCRIPTION_WINDOW_RESET_MARGIN_MS)
            : resetsAt
              ? new Date(resetsAt.getTime() + SUBSCRIPTION_WINDOW_RESET_MARGIN_MS)
              : new Date(now.getTime() + defaultWaitMs),
          reason: releaseAt
            ? `${input.provider} ${windowLabel} subscription window is at ${usedPercent}%, ahead of the ` +
              `${formatPercent(releasedPercent)}% released so far of the ${policy.pacePercent != null ? `${formatPercent(policy.pacePercent)}% per ${SUBSCRIPTION_BUDGET_PACE_UNIT[policy.windowKind].unit} pace` : `progressive ${policy.amount}% limit`} ` +
              `for ${policy.scopeType} scope; enough is released at ${releaseAt.toISOString()}`
            : `${input.provider} ${windowLabel} subscription window is at ${usedPercent}% ` +
              `(${policy.progressive ? "progressive " : ""}limit ${policy.amount}% for ${policy.scopeType} scope); ` +
              (resetsAt ? `window resets at ${resetsAt.toISOString()}` : "no reset time reported"),
        };
      }
      if (!chosen || candidate.resumeAt.getTime() > chosen.resumeAt.getTime()) {
        chosen = candidate;
      }
    }
  }

  return chosen;
}

export type SubscriptionWindowWaitBound = {
  /** Latest moment the run may still be waiting before it is cancelled. */
  deadline: Date;
  /** True once `now` has reached the deadline. */
  exhausted: boolean;
  /**
   * The wait's resume time clamped to the deadline, so a bogus far-future
   * reset time cannot hold the run past the bound.
   */
  resumeAt: Date;
};

/**
 * Pure bound on one run's consecutive wait. `waitStartedAt` is the first
 * deferral by this gate in the current chain; retries for unrelated reasons
 * before it do not count.
 */
export function boundSubscriptionWindowWait(input: {
  waitStartedAt: Date;
  resumeAt: Date;
  now?: Date;
  maxWaitMs?: number;
}): SubscriptionWindowWaitBound {
  const now = input.now ?? new Date();
  const maxWaitMs = input.maxWaitMs ?? SUBSCRIPTION_WINDOW_WAIT_MAX_MS;
  const deadline = new Date(input.waitStartedAt.getTime() + maxWaitMs);
  return {
    deadline,
    exhausted: now.getTime() >= deadline.getTime(),
    resumeAt: input.resumeAt.getTime() > deadline.getTime() ? deadline : input.resumeAt,
  };
}

const SUBSCRIPTION_WINDOW_LABELS: Record<SubscriptionBudgetWindowKind, string> = {
  provider_session: "session", provider_day: "daily", provider_week: "weekly", provider_month: "monthly",
};

/** The account a run will use, as a connection budget key. */
export type RunConnection = { key: string; grantId: string | null; provider: string };

export type SubscriptionWindowGateInput = {
  companyId: string;
  agentId: string;
  adapterType: string;
  projectId?: string | null;
  /** The agent's stored AI connection binding (`runtimeConfig.aiConnection`). */
  aiConnection?: unknown;
  /** The run's responsible user, who owns a responsible-user binding's account. */
  responsibleUserId?: string | null;
  /** Already resolved by the caller; skips resolution when present. */
  connection?: RunConnection | null;
  /** The model the run will use; selects model windows and model rules. */
  model?: QuotaRunModel | null;
  now?: Date;
};

/**
 * Resolves the account a run will use before it starts: the pinned connection
 * of a shared or delegated binding, the responsible user's provider default for
 * a responsible-user binding, or the harness's local credentials when the agent
 * has no managed binding. A connection pool chooses its member at run time, so
 * it has no single account here (null), nor does a harness without one local
 * provider.
 */
export async function resolveRunConnection(db: Db, input: Pick<SubscriptionWindowGateInput, "companyId" | "adapterType" | "aiConnection" | "responsibleUserId">): Promise<RunConnection | null> {
  if (input.aiConnection == null) {
    const provider = localCredentialProviderForAdapter(input.adapterType);
    return provider ? { key: localConnectionKey(provider), grantId: null, provider } : null;
  }
  const binding = aiRuntimeConnectionBindingSchema.safeParse(input.aiConnection);
  if (!binding.success || binding.data.mode === "router") return null;
  if (binding.data.mode === "shared" || binding.data.mode === "delegated") {
    return { key: binding.data.connectionId, grantId: binding.data.grantId, provider: binding.data.provider };
  }
  if (!input.responsibleUserId) return null;
  const [selected] = await db.select({ grantId: connectionGrants.id, connectionId: connectionGrants.connectionId })
    .from(aiProviderDefaults)
    .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, aiProviderDefaults.companyId), eq(connectionGrants.id, aiProviderDefaults.grantId)))
    .where(and(eq(aiProviderDefaults.companyId, input.companyId), eq(aiProviderDefaults.userId, input.responsibleUserId),
      eq(aiProviderDefaults.provider, binding.data.provider)));
  return selected ? { key: selected.connectionId, grantId: selected.grantId, provider: binding.data.provider } : null;
}

/**
 * SQL form of the provider `resolveRunConnection` reports, over an `agents`
 * row: the binding's provider, or the harness's local credentials when there is
 * no binding. Null when the gate has no single account to check (a connection
 * pool, or an unbound harness that can reach several providers). It must agree
 * with `resolveRunConnection`: the retry sweep compares it with the provider
 * saved on a wait, and a mismatch re-queues the run on every sweep.
 */
export const agentConnectionProviderSql = sql`case
  when ${agents.runtimeConfig} ->> 'aiConnection' is null then ${localCredentialProviderSql}
  when ${agents.runtimeConfig} -> 'aiConnection' ->> 'mode' = 'router' then null
  else ${agents.runtimeConfig} -> 'aiConnection' ->> 'provider'
end`;

export function subscriptionWindowGateService(
  db: Db,
  deps: { readQuotaSnapshot?: QuotaSnapshotReader; readConnectionUsage?: ConnectionUsageReader } = {},
) {
  const readConnectionUsage = deps.readConnectionUsage ?? createConnectionUsageReader(db, { readQuotaSnapshot: deps.readQuotaSnapshot, probeWithRun: true });

  async function listPolicies(input: {
    companyId: string;
    agentId: string;
    projectId?: string | null;
    /** Only rules on this connection; omit to list every connection's rules. */
    connectionKey?: string;
  }): Promise<SubscriptionWindowPolicy[]> {
    const scopeConditions = [
      and(eq(budgetPolicies.scopeType, "company"), eq(budgetPolicies.scopeId, input.companyId)),
      and(eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, input.agentId)),
    ];
    if (input.projectId) {
      scopeConditions.push(
        and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, input.projectId)),
      );
    }
    const rows = await db
      .select({
        id: budgetPolicies.id,
        provider: budgetPolicies.provider,
        scopeType: budgetPolicies.scopeType,
        scopeId: budgetPolicies.scopeId,
        windowKind: budgetPolicies.windowKind,
        amount: budgetPolicies.amount,
        progressive: budgetPolicies.progressive,
        pacePercent: budgetPolicies.pacePercent,
        modelFilter: budgetPolicies.modelFilter,
      })
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, input.companyId),
          eq(budgetPolicies.isActive, true),
          eq(budgetPolicies.metric, "subscription_percent"),
          input.connectionKey === undefined ? undefined : input.connectionKey.startsWith("local:")
            // A provider-only row predates connection keys and means that provider's local credentials.
            ? or(eq(budgetPolicies.connectionFilter, input.connectionKey),
              and(eq(budgetPolicies.connectionFilter, ""), eq(budgetPolicies.provider, input.connectionKey.slice("local:".length))))
            : eq(budgetPolicies.connectionFilter, input.connectionKey),
          gt(budgetPolicies.amount, 0),
          inArray(budgetPolicies.scopeType, ["company", "agent", "project"]),
          or(...scopeConditions),
        ),
      );
    return rows.flatMap((row) =>
      isSubscriptionBudgetWindowKind(row.windowKind)
        ? [{
            id: row.id,
            provider: row.provider,
            scopeType: row.scopeType as BudgetScopeType,
            scopeId: row.scopeId,
            windowKind: row.windowKind,
            amount: row.amount,
            progressive: row.progressive,
            pacePercent: row.pacePercent,
            modelFilter: row.modelFilter || null,
          }]
        : [],
    );
  }

  return {
    listPolicies,

    /**
     * Returns the wait to apply before starting a run for this agent, or null.
     * A scope with no active limit has nothing to check and proceeds. Under a
     * limit, usage that cannot be read holds the run for a short re-check
     * instead of letting it through (see decideSubscriptionWindowWait).
     */
    evaluate: async (input: SubscriptionWindowGateInput): Promise<SubscriptionWindowWait | null> => {
      // Subscription rules belong to one connection and read that connection's
      // usage, so agents on other accounts of the same provider are not held.
      const connection = input.connection !== undefined ? input.connection : await resolveRunConnection(db, input);
      if (!connection) return null;
      const policies = await listPolicies({ ...input, connectionKey: connection.key });
      if (policies.length === 0) return null;
      const now = input.now ?? new Date();
      const result = await readConnectionUsage(input.companyId, connection.key, connection.grantId);
      return decideSubscriptionWindowWait({ policies, result, provider: connection.provider, model: input.model, now });
    },
  };
}
