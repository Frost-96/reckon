ALTER TABLE "tasks" ADD COLUMN "external_wait_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "external_waits" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "next_probe_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_next_probe_iff_waiting_external" CHECK (("state" = 'WAITING_EXTERNAL') = ("next_probe_at" IS NOT NULL));