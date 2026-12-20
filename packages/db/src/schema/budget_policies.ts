import { sql } from "drizzle-orm";
import { check, boolean, doublePrecision, index, integer, pgTable, text, timestamp, uuid, uniqueIndex, numeric } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export const budgetPolicies = pgTable(
  "budget_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    scopeType: text("scope_type").notNull(),
    scopeId: uuid("scope_id").notNull(),
    metric: text("metric").notNull().default("billed_cents"),
    // Empty for money budgets; subscription rules always name their provider.
    provider: text("provider").notNull().default(""),
    // Money budgets only: "" counts all spend in the scope, "unmanaged" counts
    // only usage on host credentials not managed by Connections, and an AI
    // Connection id counts only usage that ran on that connection.
    connectionFilter: text("connection_filter").notNull().default(""),
    // subscription_percent only: "" applies the rule to runs on every model; a
    // model name ("opus", "gemini hydrogen") applies it only to runs on matching
    // models, against the windows the provider meters for them.
    modelFilter: text("model_filter").notNull().default(""),
    windowKind: text("window_kind").notNull(),
    amount: integer("amount").notNull().default(0),
    // subscription_percent only: release quota at `pacePercent` per day/hour.
    progressive: boolean("progressive").notNull().default(false),
    // Percent per day for weekly rules; per hour for session rules.
    pacePercent: doublePrecision("pace_percent"),
    reservationCents: numeric("reservation_cents", { precision: 24, scale: 7 }).notNull().default("0"),
    warnPercent: integer("warn_percent").notNull().default(80),
    hardStopEnabled: boolean("hard_stop_enabled").notNull().default(true),
    unpricedUsagePolicy: text("unpriced_usage_policy").notNull().default("block"),
    notifyEnabled: boolean("notify_enabled").notNull().default(true),
    isActive: boolean("is_active").notNull().default(true),
    enforcementVersion: integer("enforcement_version").notNull().default(0),
    enforcementDeliveredVersion: integer("enforcement_delivered_version").notNull().default(0),
    evaluationVersion: integer("evaluation_version").notNull().default(0),
    createdByUserId: text("created_by_user_id"),
    updatedByUserId: text("updated_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    reservationNonnegative: check("budget_policies_reservation_nonnegative", sql`${table.reservationCents} >= 0`),
    companyScopeActiveIdx: index("budget_policies_company_scope_active_idx").on(
      table.companyId,
      table.scopeType,
      table.scopeId,
      table.isActive,
    ),
    companyWindowIdx: index("budget_policies_company_window_idx").on(
      table.companyId,
      table.windowKind,
      table.metric,
    ),
    companyScopeMetricUniqueIdx: uniqueIndex("budget_policies_company_scope_metric_model_unique_idx").on(
      table.companyId,
      table.scopeType,
      table.scopeId,
      table.metric,
      table.windowKind,
      table.provider,
      table.connectionFilter,
      table.modelFilter,
      table.progressive,
    ),
  }),
);
