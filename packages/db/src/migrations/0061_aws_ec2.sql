-- AWS runs sandboxes on EC2 instances instead of ECS: see apps/web/content/docs/self-hosting/aws.md.
-- An existing AWS provider keeps its region, keys and access profiles. It is off until an admin adds
-- a subnet and a security group.
-- This version can't delete ECS services, so it must not forget any. Migrations share a transaction:
-- raising leaves the database as it was for the old version to finish the cleanup.
DO $$
DECLARE "remaining" text;
BEGIN
  SELECT string_agg("w"."id"::text, ', ' ORDER BY "w"."id") INTO "remaining"
  FROM "workspace" "w"
  JOIN "cloud_provider" "c" ON "c"."id" = "w"."cloud_provider_id"
  WHERE "c"."provider_key" = 'aws'
    AND ("w"."status" <> 'terminated'
      OR "w"."external_instance_id" <> ''
      OR EXISTS (SELECT 1 FROM "workspace_termination" "q" WHERE "q"."workspace_id" = "w"."id"));
  IF "remaining" IS NOT NULL THEN
    RAISE EXCEPTION 'AWS workspaces still have ECS resources or a pending deletion: %', "remaining"
      USING HINT = 'Nothing was changed. Run the previous GitTerm version, delete these workspaces and wait for their cleanup, then upgrade. See https://gitterm.dev/docs/self-hosting/aws#upgrade-from-ecs';
  END IF;
END $$;
--> statement-breakpoint
UPDATE "provider_config" "c"
SET "config_metadata" = jsonb_strip_nulls(jsonb_build_object(
      'region', "c"."config_metadata"->'defaultRegion',
      'accessProfiles', "c"."config_metadata"->'accessProfiles'
    )),
    "updated_at" = now()
FROM "provider_type" "t"
WHERE "t"."id" = "c"."provider_type_id" AND "t"."name" = 'aws';
--> statement-breakpoint
UPDATE "cloud_provider"
SET "is_enabled" = false,
    "is_sandbox" = true,
    "supports_persistence" = true,
    "auto_persistent" = true,
    "supports_regions" = false,
    "allow_user_region_selection" = false,
    "support_server_only" = true,
    "machine_selection_policy" = '{"mode":"profiles"}'::jsonb,
    "editor_access_support" = '{}'::jsonb,
    "creation_settlement" = 'immediate',
    "stop_settlement" = 'immediate',
    "restart_settlement" = 'immediate',
    "termination_settlement" = 'immediate',
    "updated_at" = now()
WHERE "provider_key" = 'aws';
--> statement-breakpoint
-- Kept, because old workspaces point at them, but the region is a provider setting now.
UPDATE "region" "r"
SET "is_enabled" = false, "updated_at" = now()
FROM "cloud_provider" "c"
WHERE "c"."id" = "r"."cloud_provider_id" AND "c"."provider_key" = 'aws';
--> statement-breakpoint
-- The old sizes are ECS CPU units, which no instance type matches.
DELETE FROM "machine_profile" "m"
USING "cloud_provider" "c"
WHERE "c"."id" = "m"."cloud_provider_id" AND "c"."provider_key" = 'aws';
--> statement-breakpoint
INSERT INTO "machine_profile" ("cloud_provider_id", "key", "name", "vcpus", "memory_gb", "provider_options", "is_default")
SELECT "c"."id", "m"."key", "m"."name", "m"."vcpus", "m"."vcpus" * 4,
       jsonb_build_object('instanceType', "m"."instance_type", 'diskGb', "m"."disk_gb"), "m"."key" = 'medium'
FROM "cloud_provider" "c"
CROSS JOIN (VALUES
  ('small', 'Small', 2, 'm7i.large', 20),
  ('medium', 'Medium', 4, 'm7i.xlarge', 40),
  ('large', 'Large', 8, 'm7i.2xlarge', 40),
  ('xlarge', 'Extra large', 16, 'm7i.4xlarge', 40),
  ('2xlarge', '2x extra large', 32, 'm7i.8xlarge', 40)
) AS "m" ("key", "name", "vcpus", "instance_type", "disk_gb")
WHERE "c"."provider_key" = 'aws';
--> statement-breakpoint
-- The seed gives GitTerm's own images their new AWS settings.
UPDATE "image"
SET "provider_metadata" = "provider_metadata" - 'aws', "updated_at" = now()
WHERE "provider_metadata" ? 'aws';
