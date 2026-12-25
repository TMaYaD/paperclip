import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

/**
 * A named company resource with a fixed number of slots (a build machine, a
 * licence seat). A run that needs it holds one slot while it runs. Owned by the
 * resource-limits module.
 */
export const resourceLimits = pgTable("resource_limits", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  slots: integer("slots").notNull(),
  /** The agent that orders the waiting runs. Null: default order only. */
  prioritiserAgentId: uuid("prioritiser_agent_id").references(() => agents.id, { onDelete: "set null" }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
  createdByUserId: text("created_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  companyKey: uniqueIndex("resource_limits_company_key_uq").on(t.companyId, t.key),
  slotsCheck: check("resource_limits_slots_check", sql`${t.slots} >= 0`),
}));

/**
 * One run's place at one resource: `waiting` in the queue or `held`. A slot is
 * taken only while the holding run is `running`; rows of ended runs are stale
 * and removed at the next admission. `rank` is written by the prioritiser;
 * null means default order, after every ranked run.
 */
export const resourceSlotClaims = pgTable("resource_slot_claims", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  resourceId: uuid("resource_id").notNull().references(() => resourceLimits.id, { onDelete: "cascade" }),
  runId: uuid("run_id").notNull().references(() => heartbeatRuns.id, { onDelete: "cascade" }),
  state: text("state").notNull(),
  rank: integer("rank"),
  waitingSince: timestamp("waiting_since", { withTimezone: true }).notNull().defaultNow(),
  heldAt: timestamp("held_at", { withTimezone: true }),
}, t => ({
  resourceRun: uniqueIndex("resource_slot_claims_resource_run_uq").on(t.resourceId, t.runId),
  run: index("resource_slot_claims_run_idx").on(t.runId),
  queue: index("resource_slot_claims_queue_idx").on(t.resourceId, t.state, t.rank, t.waitingSince),
  stateCheck: check("resource_slot_claims_state_check", sql`${t.state} in ('waiting', 'held')`),
}));
