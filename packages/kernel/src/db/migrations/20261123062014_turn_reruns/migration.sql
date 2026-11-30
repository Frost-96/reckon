CREATE TABLE "turn_reruns" (
	"task_id" uuid,
	"version" integer,
	"turn" integer NOT NULL,
	"confirmation_seq" integer,
	"inherited_volatile_reads" jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "turn_reruns_pkey" PRIMARY KEY("task_id","version")
);
--> statement-breakpoint
ALTER TABLE "turn_reruns" ADD CONSTRAINT "turn_reruns_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id");--> statement-breakpoint
ALTER TABLE "turn_reruns" ADD CONSTRAINT "turn_reruns_confirmation_fkey" FOREIGN KEY ("task_id","confirmation_seq") REFERENCES "confirmations"("task_id","seq");