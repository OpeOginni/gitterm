CREATE TABLE "default_connection" (
	"user_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "default_connection_user_id_connection_id_pk" PRIMARY KEY("user_id","connection_id")
);
--> statement-breakpoint
ALTER TABLE "default_connection" ADD CONSTRAINT "default_connection_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_config" DROP COLUMN "name";--> statement-breakpoint
-- Credentials that were switched off keep their provider unavailable to users.
UPDATE "cloud_provider" SET "is_enabled" = false WHERE "provider_config_id" IN (SELECT "id" FROM "provider_config" WHERE "is_enabled" = false);--> statement-breakpoint
ALTER TABLE "provider_config" DROP COLUMN "is_enabled";--> statement-breakpoint
ALTER TABLE "provider_config" DROP COLUMN "priority";