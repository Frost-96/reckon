CREATE TABLE "experiment_runs" (
	"experiment_id" uuid,
	"run_id" uuid,
	"record" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "experiment_runs_pkey" PRIMARY KEY("experiment_id","run_id")
);
--> statement-breakpoint
CREATE TABLE "experiments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" text NOT NULL,
	"settings" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "experiment_runs" ADD CONSTRAINT "experiment_runs_experiment_id_experiments_id_fkey" FOREIGN KEY ("experiment_id") REFERENCES "experiments"("id");