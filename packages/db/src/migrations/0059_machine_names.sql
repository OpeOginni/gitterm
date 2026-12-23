-- Machine names mean the same size on every provider: see packages/schema/src/machines.ts.
-- Rows are renamed in place, so workspaces, snapshots and defaults keep their machine. A machine an
-- admin resized keeps its name. Run this before the new seed.
CREATE TEMP TABLE "machine_rename" ON COMMIT DROP AS
SELECT * FROM (VALUES
  ('aws', 'standard', 1, 'Standard', 'micro', 'Micro'),
  ('blaxel', 'small', 1, 'Small', 'micro', 'Micro'),
  ('blaxel', 'standard', 2, 'Standard', 'small', 'Small'),
  ('blaxel', 'large', 4, 'Large', 'medium', 'Medium'),
  ('boat', 'standard', 4, 'Standard', 'medium', 'Medium'),
  ('boxd', 'xlarge', 8, 'Extra large', 'large', 'Large'),
  ('boxd', 'small', 1, 'Small', 'micro', 'Micro'),
  ('boxd', 'standard', 2, 'Standard', 'small', 'Small'),
  ('boxd', 'large', 4, 'Large', 'medium', 'Medium'),
  ('computesdk', 'small', 1, 'Small', 'micro', 'Micro'),
  ('computesdk', 'standard', 2, 'Standard', 'small', 'Small'),
  ('computesdk', 'large', 4, 'Large', 'medium', 'Medium'),
  ('daytona', 'mac-m4-10c-16g', null::real, 'macOS · Apple M4', 'mac-m4', 'macOS · Apple M4'),
  ('daytona', 'mac-m4pro-12c-24g', null, 'macOS · Apple M4 Pro (24 GiB host)', 'mac-m4pro-24gb', 'macOS · Apple M4 Pro (24 GiB host)'),
  ('daytona', 'mac-m4pro-12c-48g', null, 'macOS · Apple M4 Pro (48 GiB host)', 'mac-m4pro-48gb', 'macOS · Apple M4 Pro (48 GiB host)'),
  ('daytona', 'windows-small', 1, 'Windows small', 'windows-micro', 'Windows micro'),
  ('daytona', 'windows-medium', 2, 'Windows medium', 'windows-small', 'Windows small'),
  ('daytona', 'windows-large', 4, 'Windows large', 'windows-medium', 'Windows medium'),
  ('daytona', 'gpu-rtx-pro-6000', null, 'GPU · RTX-PRO-6000', 'gpu-rtxpro6000', 'GPU · RTX PRO 6000'),
  ('daytona', 'gpu-rtx-4090', null, 'GPU · RTX-4090', 'gpu-rtx4090', 'GPU · RTX 4090'),
  ('daytona', 'gpu-rtx-5090', null, 'GPU · RTX-5090', 'gpu-rtx5090', 'GPU · RTX 5090'),
  ('daytona', 'cpu-8', 8, 'Linux · 8 vCPU', 'large', 'Large'),
  ('daytona', 'cpu-16', 16, 'Linux · 16 vCPU', 'xlarge', 'Extra large'),
  ('daytona', 'small', 1, 'Small', 'micro', 'Micro'),
  ('daytona', 'standard', 2, 'Standard', 'small', 'Small'),
  ('daytona', 'large', 4, 'Large', 'medium', 'Medium'),
  ('e2b', 'standard', 4, 'Standard', 'medium', 'Medium'),
  ('e2b', 'large', 8, 'Large', 'cpu-large', 'Large CPU'),
  ('exedev', 'small', 1, 'Small', 'micro', 'Micro'),
  ('exedev', 'standard', 2, 'Standard', 'small', 'Small'),
  ('exedev', 'large', 4, 'Large', 'medium', 'Medium'),
  ('gcp', 'standard', 2, 'Standard', 'small', 'Small'),
  ('gcp', 'large', 4, 'Large', 'medium', 'Medium'),
  ('instabox', 'standard', 4, 'Standard', 'medium', 'Medium'),
  ('instabox', 'windows', 4, 'Windows', 'windows-medium', 'Windows medium'),
  ('instabox', 'macos', null, 'macOS · Apple Silicon', 'mac', 'macOS · Apple Silicon'),
  ('modal', 'windows-2', 2, 'Windows Server 2025 · 2 vCPU', 'windows-medium', 'Windows medium'),
  ('modal', 'windows-4', 4, 'Windows Server 2025 · 4 vCPU', 'windows-large', 'Windows large'),
  ('modal', 'windows-8', 8, 'Windows Server 2025 · 8 vCPU', 'windows-xlarge', 'Windows extra large'),
  ('modal', 'gpu-a10g', 2, 'GPU · A10G', 'gpu-a10', 'GPU · A10'),
  ('modal', 'standard', 2, 'Standard', 'medium', 'Medium'),
  ('namespace', 'arm64-2', 2, 'Linux ARM64 · 2 vCPU', 'arm-small', 'ARM small'),
  ('namespace', 'arm64-4', 4, 'Linux ARM64 · 4 vCPU', 'arm-medium', 'ARM medium'),
  ('namespace', 'arm64-8', 8, 'Linux ARM64 · 8 vCPU', 'arm-large', 'ARM large'),
  ('namespace', 'small', 1, 'Small', 'micro', 'Micro'),
  ('namespace', 'standard', 2, 'Standard', 'small', 'Small'),
  ('namespace', 'large', 4, 'Large', 'medium', 'Medium'),
  ('vercel', 'cpu-8', 8, '8 vCPU', 'large', 'Large'),
  ('vercel', 'cpu-16', 16, '16 vCPU', 'xlarge', 'Extra large'),
  ('vercel', 'cpu-32', 32, '32 vCPU', '2xlarge', '2x extra large'),
  ('vercel', 'small', 1, 'Small', 'micro', 'Micro'),
  ('vercel', 'standard', 2, 'Standard', 'small', 'Small'),
  ('vercel', 'large', 4, 'Large', 'medium', 'Medium')
) AS "r" ("provider_key", "old_key", "old_vcpus", "old_name", "new_key", "new_name");
--> statement-breakpoint
-- Two steps, because some names move up a size: `small` becomes `micro` and `standard` becomes `small`.
UPDATE "machine_profile" "p"
SET "key" = '~' || "r"."new_key",
    "name" = CASE WHEN "p"."name" = "r"."old_name" THEN "r"."new_name" ELSE "p"."name" END,
    "updated_at" = now()
FROM "machine_rename" "r"
JOIN "cloud_provider" "c" ON "c"."provider_key" = "r"."provider_key"
WHERE "p"."cloud_provider_id" = "c"."id"
  AND "p"."key" = "r"."old_key"
  AND "p"."vcpus" IS NOT DISTINCT FROM "r"."old_vcpus"::real;
--> statement-breakpoint
-- An admin's own machine keeps a name we now use; ours gets a few characters of its id added.
UPDATE "machine_profile" "p"
SET "key" = substr("p"."key", 2) || CASE
  WHEN EXISTS (
    SELECT 1 FROM "machine_profile" "taken"
    WHERE "taken"."cloud_provider_id" = "p"."cloud_provider_id"
      AND "taken"."key" = substr("p"."key", 2)
  ) THEN '-' || left("p"."id"::text, 4)
  ELSE ''
END
WHERE "p"."key" LIKE '~%';
--> statement-breakpoint
-- Sizes we described or requested wrongly, unless an admin changed them.
UPDATE "machine_profile" "p"
SET "vcpus" = "s"."vcpus",
    "memory_gb" = "s"."memory_gb",
    "provider_options" = "s"."new_options"::jsonb,
    "updated_at" = now()
FROM (VALUES
  ('daytona', 'gpu-h100', '{"gpu":"H100"}', 16, 192, '{"gpu":"H100"}'),
  ('daytona', 'gpu-h200', '{"gpu":"H200"}', 16, 192, '{"gpu":"H200"}'),
  ('daytona', 'gpu-b300', '{"gpu":"B300"}', 16, 192, '{"gpu":"B300"}'),
  ('daytona', 'gpu-rtxpro6000', '{"gpu":"RTX-PRO-6000"}', 16, 192, '{"gpu":"RTX-PRO-6000"}'),
  ('daytona', 'gpu-rtx4090', '{"gpu":"RTX-4090"}', 16, 192, '{"gpu":"RTX-4090"}'),
  ('daytona', 'gpu-rtx5090', '{"gpu":"RTX-5090"}', 16, 192, '{"gpu":"RTX-5090"}'),
  ('daytona', 'gpu-mi355x', '{"gpu":"MI355X"}', 16, 192, '{"gpu":"MI355X"}'),
  ('instabox', 'gpu-t4', '{"template":"gpu","gpu":"t4"}', 7, 24, '{"gpu":"t4"}'),
  ('instabox', 'gpu-rtx4090', '{"template":"gpu-metal","gpu":"rtx4090"}', 12, 24, '{"gpu":"rtx4090"}'),
  ('instabox', 'gpu-rtx5090', '{"template":"gpu-metal","gpu":"rtx5090"}', 14, 24, '{"gpu":"rtx5090"}'),
  ('instabox', 'mac', '{"macOS":true}', null, 24, '{"macOS":true}'),
  ('modal', 'windows-medium', '{"windows":true,"cpu":2,"memoryMiB":4096}', 4, 8, '{"windows":true,"cpu":2,"memoryMiB":8192}'),
  ('modal', 'windows-large', '{"windows":true,"cpu":4,"memoryMiB":8192}', 8, 16, '{"windows":true,"cpu":4,"memoryMiB":16384}'),
  ('modal', 'windows-xlarge', '{"windows":true,"cpu":8,"memoryMiB":16384}', 16, 32, '{"windows":true,"cpu":8,"memoryMiB":32768}'),
  ('modal', 'gpu-t4', '{"gpu":"T4","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"T4","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-l4', '{"gpu":"L4","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"L4","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-a10', '{"gpu":"A10G","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"A10","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-l40s', '{"gpu":"L40S","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"L40S","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-a100-40gb', '{"gpu":"A100-40GB","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"A100-40GB","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-a100-80gb', '{"gpu":"A100-80GB","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"A100-80GB","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-h100', '{"gpu":"H100","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"H100","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-h200', '{"gpu":"H200","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"H200","cpu":2,"memoryMiB":8192}'),
  ('modal', 'gpu-b200', '{"gpu":"B200","cpu":2,"memoryMiB":8192}', 4, 8, '{"gpu":"B200","cpu":2,"memoryMiB":8192}'),
  ('modal', 'small', '{"cpu":1,"memoryMiB":2048}', 2, 4, '{"cpu":1,"memoryMiB":4096}'),
  ('modal', 'medium', '{"cpu":2,"memoryMiB":4096}', 4, 8, '{"cpu":2,"memoryMiB":8192}'),
  ('modal', 'large', '{"cpu":4,"memoryMiB":8192}', 8, 16, '{"cpu":4,"memoryMiB":16384}')
) AS "s" ("provider_key", "key", "old_options", "vcpus", "memory_gb", "new_options")
JOIN "cloud_provider" "c" ON "c"."provider_key" = "s"."provider_key"
WHERE "p"."cloud_provider_id" = "c"."id"
  AND "p"."key" = "s"."key"
  AND "p"."provider_options" = "s"."old_options"::jsonb;
--> statement-breakpoint
UPDATE "machine_profile"
SET "description" = 'Dedicated Apple Silicon Mac (24 GiB RAM, 256 GiB disk, Xcode CLT). Requires an InstaBox Pro plan or higher and is billed for at least 24 hours.'
WHERE "description" = 'Dedicated Apple Silicon Mac (16 GiB RAM, 128 GiB disk, Xcode CLT). Requires Pro plan and 24-hour minimum lease enabled.';
