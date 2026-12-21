import { exactCentsSchema } from "../accounting.js";
import { z } from "zod";
import { connectionBudgetKeySchema } from "../connection-budget-key.js";
import {
  BUDGET_INCIDENT_RESOLUTION_ACTIONS,
  BUDGET_METRICS,
  BUDGET_SCOPE_TYPES,
  BUDGET_WINDOW_KINDS,
  SUBSCRIPTION_BUDGET_PROVIDERS,
  isSubscriptionBudgetWindowKind,
} from "../constants.js";

export const upsertBudgetPolicySchema = z.object({
  scopeType: z.enum(BUDGET_SCOPE_TYPES),
  scopeId: z.string().guid(),
  metric: z.enum(BUDGET_METRICS).optional().default("billed_cents"),
  provider: z.enum(SUBSCRIPTION_BUDGET_PROVIDERS).nullable().optional(),
  /** AI connection id or `local:<provider>`; required on new subscription rules (see `provider`). */
  connectionFilter: connectionBudgetKeySchema.nullable().optional(),
  /** Subscription rules only: a model name the rule is limited to; "" or null covers every model. */
  modelFilter: z.string().trim().max(120).regex(/^[\p{L}\p{N} ._-]*$/u, "Use letters, numbers, spaces, dots, dashes and underscores").nullable().optional(),
  windowKind: z.enum(BUDGET_WINDOW_KINDS).optional().default("calendar_month_utc"),
  // Omitted fields keep the stored value on an existing policy.
  amount: z.number().int().nonnegative().max(2_147_483_647).optional(),
  reservationCents: exactCentsSchema.optional(),
  progressive: z.boolean().optional(),
  pacePercent: z.number().positive().finite().nullable().optional(),
  warnPercent: z.number().int().min(1).max(99).optional(),
  hardStopEnabled: z.boolean().optional(),
  unpricedUsagePolicy: z.enum(["block", "allow"]).optional(),
  notifyEnabled: z.boolean().optional(),
  isActive: z.boolean().optional(),
}).superRefine((value, ctx) => {
  const subscriptionWindow = isSubscriptionBudgetWindowKind(value.windowKind);
  if (value.modelFilter && value.metric !== "subscription_percent") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only subscription rules can be limited to a model", path: ["modelFilter"] });
  }
  if (value.metric === "subscription_percent") {
    // Older clients name only the provider; that rule reads the provider's local credentials.
    if (!value.provider && !value.connectionFilter) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Subscription rules require a connection", path: ["connectionFilter"] });
    }
    if (!subscriptionWindow) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "subscription_percent budgets require a provider session, day, week or month window",
        path: ["windowKind"],
      });
    }
    if (value.amount !== undefined && value.amount > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "subscription_percent budgets are a percentage and cannot exceed 100",
        path: ["amount"],
      });
    }
  } else if (subscriptionWindow) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Provider windows require the subscription_percent metric",
      path: ["windowKind"],
    });
  }
  if (value.progressive === true && value.pacePercent == null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Pace rules require a positive pace", path: ["pacePercent"] });
  }
  if (value.pacePercent != null && (value.metric !== "subscription_percent" || value.progressive === false)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Pace is only valid on progressive subscription rules", path: ["pacePercent"] });
  }
  if (value.progressive === true && value.amount !== undefined && value.amount !== 100) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Pace rules use the provider's 100% ceiling; use a separate cap rule for a lower limit", path: ["amount"] });
  }
  if (value.metric !== "subscription_percent" && value.provider != null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Money budgets cannot select a subscription provider", path: ["provider"] });
  }
  if (value.progressive === true && value.metric !== "subscription_percent") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "progressive release requires the subscription_percent metric",
      path: ["progressive"],
    });
  }
});

export type UpsertBudgetPolicy = z.infer<typeof upsertBudgetPolicySchema>;

export const resolveBudgetIncidentSchema = z.object({
  action: z.enum(BUDGET_INCIDENT_RESOLUTION_ACTIONS),
  amount: z.number().int().nonnegative().max(2_147_483_647).optional(),
  decisionNote: z.string().optional().nullable(),
}).superRefine((value, ctx) => {
  if (value.action === "raise_budget_and_resume" && typeof value.amount !== "number") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "amount is required when raising a budget",
      path: ["amount"],
    });
  }
});

export type ResolveBudgetIncident = z.infer<typeof resolveBudgetIncidentSchema>;
