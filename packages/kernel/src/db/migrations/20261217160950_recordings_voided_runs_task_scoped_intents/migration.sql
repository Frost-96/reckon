CREATE TABLE "model_recordings" (
	"run_id" uuid,
	"task_id" uuid,
	"request_hash" text,
	"attempt" integer,
	"request" jsonb NOT NULL,
	"chunks" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_recordings_pkey" PRIMARY KEY("run_id","request_hash","task_id","attempt")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "divergence" jsonb;--> statement-breakpoint
ALTER TABLE "write_intents" DROP CONSTRAINT "write_intents_pkey";--> statement-breakpoint
ALTER TABLE "write_intents" ADD PRIMARY KEY ("task_id","operation_id");--> statement-breakpoint
ALTER TABLE "model_recordings" ADD CONSTRAINT "model_recordings_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id");--> statement-breakpoint
ALTER TABLE "model_recordings" ADD CONSTRAINT "model_recordings_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_divergence_iff_voided" CHECK (("voided_at" IS NULL) = ("divergence" IS NULL));