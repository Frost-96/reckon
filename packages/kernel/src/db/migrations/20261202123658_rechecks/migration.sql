CREATE TABLE "rechecks" (
	"task_id" uuid,
	"version" integer,
	"turn" integer NOT NULL,
	"after_seq" integer NOT NULL,
	"reads" jsonb NOT NULL,
	"changes" jsonb NOT NULL,
	"disposition" text NOT NULL,
	"reason" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rechecks_pkey" PRIMARY KEY("task_id","version"),
	CONSTRAINT "rechecks_reason_unless_continue" CHECK (("disposition" = 'continue') = ("reason" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "rechecks" ADD CONSTRAINT "rechecks_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id");