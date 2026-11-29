ALTER TABLE "mock_config" ADD COLUMN "unavailability" jsonb;--> statement-breakpoint
ALTER TABLE "mock_config" ADD COLUMN "unavailability_opened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mock_config" ADD COLUMN "response_delay" jsonb;--> statement-breakpoint
ALTER TABLE "mock_config" ADD COLUMN "response_delay_opened_at" timestamp with time zone;