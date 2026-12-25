CREATE TABLE "resource_limits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"slots" integer NOT NULL,
	"prioritiser_agent_id" uuid,
	"archived_at" timestamp with time zone,
	"created_by_agent_id" uuid,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_limits_slots_check" CHECK ("resource_limits"."slots" >= 0)
);
--> statement-breakpoint
CREATE TABLE "resource_slot_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"state" text NOT NULL,
	"rank" integer,
	"waiting_since" timestamp with time zone DEFAULT now() NOT NULL,
	"held_at" timestamp with time zone,
	CONSTRAINT "resource_slot_claims_state_check" CHECK ("resource_slot_claims"."state" in ('waiting', 'held'))
);
--> statement-breakpoint
ALTER TABLE "resource_limits" ADD CONSTRAINT "resource_limits_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_limits" ADD CONSTRAINT "resource_limits_prioritiser_agent_id_agents_id_fk" FOREIGN KEY ("prioritiser_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_limits" ADD CONSTRAINT "resource_limits_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_slot_claims" ADD CONSTRAINT "resource_slot_claims_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_slot_claims" ADD CONSTRAINT "resource_slot_claims_resource_id_resource_limits_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resource_limits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_slot_claims" ADD CONSTRAINT "resource_slot_claims_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "resource_limits_company_key_uq" ON "resource_limits" USING btree ("company_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "resource_slot_claims_resource_run_uq" ON "resource_slot_claims" USING btree ("resource_id","run_id");--> statement-breakpoint
CREATE INDEX "resource_slot_claims_run_idx" ON "resource_slot_claims" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "resource_slot_claims_queue_idx" ON "resource_slot_claims" USING btree ("resource_id","state","rank","waiting_since");