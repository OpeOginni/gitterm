ALTER TABLE "workspace" ADD COLUMN IF NOT EXISTS "stop_reason" text;--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN IF NOT EXISTS "stop_reason_detail" text;