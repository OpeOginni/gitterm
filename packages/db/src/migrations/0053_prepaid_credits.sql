CREATE TABLE "billing_credit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"kind" text NOT NULL,
	"reference" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "billing_credit_reference_unique" UNIQUE("reference")
);
--> statement-breakpoint
ALTER TABLE "billing_credit" ADD CONSTRAINT "billing_credit_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_credit_user_idx" ON "billing_credit" USING btree ("user_id","created_at");