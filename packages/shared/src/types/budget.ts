import type {
  BudgetIncidentResolutionAction,
  BudgetIncidentStatus,
  BudgetMetric,
  BudgetScopeType,
  BudgetThresholdType,
  BudgetWindowKind,
  PauseReason,
} from "../constants.js";

export interface BudgetPolicy {
  /** Subscription provider; null for money budgets. */
  provider?: string | null;
  /**
   * Connection budget key: an AI Connection id or `local:<provider>` (the
   * harness's local credentials). Empty counts all spend in the scope. A rule
   * with a key holds only runs on that connection and never pauses its scope;
   * subscription rules always have one.
   */
  connectionFilter?: string;
  /**
   * Subscription rules only: "" applies the rule to runs on every model; a model
   * name ("opus", "gemini hydrogen") applies it only to runs on matching models,
   * against the windows the provider meters for them.
   */
  modelFilter?: string;
  id: string;
  companyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  metric: BudgetMetric;
  windowKind: BudgetWindowKind;
  amount: number;
  /**
   * Release quota at `pacePercent` per day/hour instead of all at once
   * (`subscription_percent` policies only; always false for money budgets).
   */
  progressive: boolean;
  /** Progressive pace: percent/day for weekly windows, percent/hour for sessions. */
  pacePercent?: number | null;
  reservationCents?: string;
  warnPercent: number;
  hardStopEnabled: boolean;
  unpricedUsagePolicy: "block" | "allow";
  notifyEnabled: boolean;
  isActive: boolean;
  createdByUserId: string | null;
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BudgetPolicySummary {
  /** All usage, reset and release values in this row belong to this provider. */
  provider?: string | null;
  /** See `BudgetPolicy.connectionFilter`; null when the rule counts all spend. */
  connectionFilter?: string | null;
  /** Display name of the filtered connection, or null when it no longer exists. */
  connectionName?: string | null;
  /** See `BudgetPolicy.modelFilter`; null or "" when the rule covers every model. */
  modelFilter?: string | null;
  policyId: string;
  companyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  scopeName: string;
  metric: BudgetMetric;
  windowKind: BudgetWindowKind;
  /** The limit in force: 0 while the rule is disabled (`isActive` false). */
  amount: number;
  /**
   * The saved limit, kept while the rule is disabled so turning it back on
   * restores it. A saved zero is also a disabled rule, with nothing to restore.
   */
  configuredAmount?: number;
  /**
   * True when quota is released at `pacePercent` per day/hour instead
   * of being available in full from the window start (`subscription_percent`
   * policies only).
   */
  progressive?: boolean;
  /** Progressive pace: percent/day for weekly windows, percent/hour for sessions. */
  pacePercent?: number | null;
  /**
   * The part of `amount` in force right now: `amount` itself for a fixed
   * limit, or pace multiplied by elapsed time, capped at `amount` (the full
   * `amount` again when the provider reports no reset time, since the window
   * position is then unknown). `remainingAmount` is measured against it.
   */
  releasedAmount?: number;
  /**
   * ISO timestamp when a progressive limit next catches up with the observed
   * usage. Set only while usage is at or ahead of the released share, which
   * is when the gate holds new runs; null otherwise.
   */
  releaseAt?: string | null;
  /**
   * True for a progressive policy when the provider reported no usable reset
   * time, so the window position is unknown and the full `amount` is in force
   * until a reset is reported (`releasedAmount` then equals `amount`).
   */
  releaseWindowUnknown?: boolean;
  reservationCents?: string;
  observedAmount: number;
  observedAmountExact?: string;
  unpricedEventCount: number;
  pendingRunCount: number;
  remainingAmount: number;
  utilizationPercent: number;
  /**
   * True for a `subscription_percent` policy whose provider window could not
   * be observed (quota fetch failed, window missing, or no utilization
   * reported). `observedAmount` is then 0 as a placeholder, not a measurement,
   * and `status` is "ok" only because nothing is known.
   */
  usageUnavailable?: boolean;
  /**
   * True for a `subscription_percent` policy whose `observedAmount` comes from
   * the last successful provider read because the latest read failed. The
   * value is a real measurement, just older than usual; `usageObservedAt`
   * says how old.
   */
  usageStale?: boolean;
  /** ISO timestamp of the provider read behind `observedAmount` (subscription policies only). */
  usageObservedAt?: string | null;
  /**
   * True when the dispatch gate is holding new runs for this policy on the
   * current observation: usage unreadable under a limit, or a stale read too
   * old or too close to the limit to clear a run. Computed with the gate's
   * own rule so the card and the gate agree.
   */
  usageHeld?: boolean;
  warnPercent: number;
  hardStopEnabled: boolean;
  unpricedUsagePolicy: "block" | "allow";
  notifyEnabled: boolean;
  isActive: boolean;
  status: "ok" | "warning" | "hard_stop";
  paused: boolean;
  pauseReason: PauseReason | null;
  windowStart: Date;
  windowEnd: Date;
}

export interface BudgetIncident {
  /** The incident policy's connection filter; null when it counts all spend. */
  connectionFilter?: string | null;
  connectionName?: string | null;
  id: string;
  companyId: string;
  policyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  scopeName: string;
  metric: BudgetMetric;
  windowKind: BudgetWindowKind;
  windowStart: Date;
  windowEnd: Date;
  thresholdType: BudgetThresholdType;
  amountLimit: number;
  amountObserved: number;
  status: BudgetIncidentStatus;
  approvalId: string | null;
  approvalStatus: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BudgetOverview {
  companyId: string;
  policies: BudgetPolicySummary[];
  activeIncidents: BudgetIncident[];
  pausedAgentCount: number;
  pausedProjectCount: number;
  pendingApprovalCount: number;
}

export interface BudgetPolicyUpsertInput {
  provider?: string | null;
  /** See `BudgetPolicy.connectionFilter`. Required on new subscription rules (or name `provider` for its local credentials). */
  connectionFilter?: string | null;
  /** See `BudgetPolicy.modelFilter`. Subscription rules only. */
  modelFilter?: string | null;
  scopeType: BudgetScopeType;
  scopeId: string;
  metric?: BudgetMetric;
  windowKind?: BudgetWindowKind;
  amount?: number;
  reservationCents?: string | number;
  /** Omit to keep the stored value on an existing policy. */
  progressive?: boolean;
  /** Progressive pace: percent/day for weekly windows, percent/hour for sessions. */
  pacePercent?: number | null;
  warnPercent?: number;
  hardStopEnabled?: boolean;
  unpricedUsagePolicy?: "block" | "allow";
  notifyEnabled?: boolean;
  isActive?: boolean;
}

export interface BudgetIncidentResolutionInput {
  action: BudgetIncidentResolutionAction;
  amount?: number;
  decisionNote?: string | null;
}
