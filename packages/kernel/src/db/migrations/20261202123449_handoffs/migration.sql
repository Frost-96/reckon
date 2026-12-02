CREATE TABLE "handoffs" (
	"task_id" uuid PRIMARY KEY,
	"info" jsonb NOT NULL,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id");