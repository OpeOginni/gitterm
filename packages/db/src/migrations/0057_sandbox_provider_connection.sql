CREATE TABLE "sandbox_provider_connection" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"provider_key" text NOT NULL,
	"account_id" text,
	"account_label" text,
	"encrypted_auth" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"pause_when_idle" boolean DEFAULT true NOT NULL,
	"connected_at" timestamp,
	"last_refreshed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sandbox_snapshot" ADD COLUMN "provider_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN "provider_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "sandbox_provider_connection" ADD CONSTRAINT "sandbox_provider_connection_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_provider_connection_user_provider_idx" ON "sandbox_provider_connection" USING btree ("user_id","provider_key");--> statement-breakpoint
ALTER TABLE "sandbox_snapshot" ADD CONSTRAINT "sandbox_snapshot_provider_connection_id_sandbox_provider_connection_id_fk" FOREIGN KEY ("provider_connection_id") REFERENCES "public"."sandbox_provider_connection"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace" ADD CONSTRAINT "workspace_provider_connection_id_sandbox_provider_connection_id_fk" FOREIGN KEY ("provider_connection_id") REFERENCES "public"."sandbox_provider_connection"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_provider_connection_idx" ON "workspace" USING btree ("provider_connection_id");