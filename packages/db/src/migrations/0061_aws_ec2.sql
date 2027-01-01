-- AWS runs sandboxes on EC2 instances instead of ECS: see apps/web/content/docs/self-hosting/aws.md.
-- An existing AWS provider keeps its region, keys and access profiles. It is off until an admin adds
-- a subnet and a security group.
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
--> statement-breakpoint
-- An ECS workspace can't be reached or deleted from here on.
UPDATE "usage_session" "s"
SET "stopped_at" = greatest("s"."started_at", now()::timestamp),
    "duration_minutes" = greatest(1, ceil(extract(epoch from (now()::timestamp - "s"."started_at")) / 60))::int,
    "stop_source" = 'error'
FROM "workspace" "w"
JOIN "cloud_provider" "c" ON "c"."id" = "w"."cloud_provider_id"
WHERE "w"."id" = "s"."workspace_id" AND "c"."provider_key" = 'aws' AND "s"."stopped_at" IS NULL;
--> statement-breakpoint
DELETE FROM "workspace_termination" "q"
USING "workspace" "w", "cloud_provider" "c"
WHERE "w"."id" = "q"."workspace_id" AND "c"."id" = "w"."cloud_provider_id" AND "c"."provider_key" = 'aws';
--> statement-breakpoint
UPDATE "workspace" "w"
SET "status" = 'terminated',
    "terminated_at" = coalesce("w"."terminated_at", now()),
    "auth_version" = "w"."auth_version" + 1,
    "external_instance_id" = '',
    "external_running_deployment_id" = NULL,
    "upstream_url" = NULL,
    "exposed_ports" = NULL,
    "editor_connection" = NULL,
    "updated_at" = now()
FROM "cloud_provider" "c"
WHERE "c"."id" = "w"."cloud_provider_id"
  AND "c"."provider_key" = 'aws'
  AND ("w"."status" <> 'terminated' OR "w"."external_instance_id" <> '');
