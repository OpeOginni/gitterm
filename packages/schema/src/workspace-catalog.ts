import { z } from "zod";

export const PROVIDER_KEYS = [
  "railway",
  "aws",
  "e2b",
  "daytona",
  "vercel",
  "boat",
  "exedev",
  "blaxel",
  "boxd",
  "instabox",
  "modal",
  "namespace",
  "computesdk",
  "gcp",
  /** gitterm.dev's own sandboxes; configured by env, never in the admin panel. */
  "gitterm",
] as const;

export const providerKeySchema = z.enum(PROVIDER_KEYS);
export type ProviderKey = z.infer<typeof providerKeySchema>;

/** What a provider can run: agent workspaces, plain sandboxes, or both. */
export type ProviderWorkload = "workspace" | "sandbox";

const BOTH = ["workspace", "sandbox"] as const;
const SANDBOXES_ONLY = ["sandbox"] as const;

/**
 * The one place that says what each provider runs. A workspace sleeps between sessions, so a
 * provider that can't pause a machine runs sandboxes only, which are disposable. The catalog,
 * workspace creation, the default provider and the admin panel all read this.
 */
export const PROVIDER_WORKLOADS: Record<ProviderKey, readonly ProviderWorkload[]> = {
  aws: BOTH,
  e2b: BOTH,
  daytona: BOTH,
  vercel: BOTH,
  boat: BOTH,
  exedev: BOTH,
  blaxel: BOTH,
  boxd: BOTH,
  instabox: BOTH,
  gcp: BOTH,
  gitterm: BOTH,
  // No pause.
  modal: SANDBOXES_ONLY,
  namespace: SANDBOXES_ONLY,
  computesdk: SANDBOXES_ONLY,
  // Deprecated: no longer hosts workspaces.
  railway: SANDBOXES_ONLY,
};

/** Whether `providerKey` can run `workload`. Unknown keys run nothing. */
export function supportsWorkload(providerKey: string, workload: ProviderWorkload): boolean {
  const parsed = providerKeySchema.safeParse(providerKey.toLowerCase());
  return parsed.success && PROVIDER_WORKLOADS[parsed.data].includes(workload);
}

/** A Google Cloud provider row, seeded or added by an admin. */
export const GCP_CLOUD_PROVIDER = {
  isSandbox: true,
  supportsPersistence: true,
  autoPersistent: true,
  supportsRegions: false,
  allowUserRegionSelection: false,
  supportServerOnly: true,
  machineSelectionPolicy: { mode: "profiles" },
  creationSettlement: "immediate",
  stopSettlement: "immediate",
  restartSettlement: "immediate",
  terminationSettlement: "immediate",
} as const;

export const GCP_MACHINE_PROFILES = [
  {
    key: "standard",
    name: "Standard",
    vcpus: 2,
    memoryGb: 8,
    providerOptions: { machineType: "e2-standard-2", diskGb: 20 },
    isDefault: true,
  },
  {
    key: "large",
    name: "Large",
    vcpus: 4,
    memoryGb: 16,
    providerOptions: { machineType: "e2-standard-4", diskGb: 40 },
    isDefault: false,
  },
] as const;

export const AGENT_PROVISIONER_KEYS = ["opencode", "t3code", "pi"] as const;
export const agentProvisionerKeySchema = z.enum(AGENT_PROVISIONER_KEYS);
export type AgentProvisionerKey = z.infer<typeof agentProvisionerKeySchema>;

export const BUILT_IN_AGENT_KEYS = ["opencode-ttyd", "opencode", "t3code", "pi"] as const;
export type BuiltInAgentKey = (typeof BUILT_IN_AGENT_KEYS)[number];

const positiveResourceSchema = z.number().positive();
export const DAYTONA_MACS = {
  "m4-10c-16g": "Apple M4",
  "m4pro-12c-24g": "Apple M4 Pro (24 GiB host)",
  "m4pro-12c-48g": "Apple M4 Pro (48 GiB host)",
} as const;
export const DAYTONA_GPUS = [
  "H100",
  "H200",
  "B300",
  "RTX-PRO-6000",
  "RTX-4090",
  "RTX-5090",
  "MI355X",
] as const;
export const MODAL_GPUS = [
  "T4",
  "L4",
  "A10G",
  "L40S",
  "A100-40GB",
  "A100-80GB",
  "H100",
  "H200",
  "B200",
] as const;

export const providerMachineOptionsSchemas = {
  railway: z.object({}).strict(),
  aws: z
    .object({
      cpu: z.number().int().positive().optional(),
      memory: z.number().int().positive().optional(),
      ephemeralStorageGiB: z.number().int().min(20).max(200).optional(),
      architecture: z.enum(["X86_64", "ARM64"]).optional(),
    })
    .strict(),
  e2b: z
    .object({
      templateId: z.string().trim().min(1).optional(),
      sshTemplateId: z.string().trim().min(1).optional(),
      /** Appended to the image's template names to pick a size variant, e.g. "-lg". */
      templateSuffix: z
        .string()
        .trim()
        .regex(/^-[a-z0-9-]+$/)
        .optional(),
    })
    .strict(),
  daytona: z
    .object({
      macModel: z.enum(Object.keys(DAYTONA_MACS) as (keyof typeof DAYTONA_MACS)[]).optional(),
      windows: z.enum(["windows-small", "windows-medium", "windows-large"]).optional(),
      gpu: z.enum(DAYTONA_GPUS).optional(),
      resources: z
        .object({
          cpu: positiveResourceSchema.optional(),
          memory: positiveResourceSchema.optional(),
          disk: positiveResourceSchema.optional(),
        })
        .strict()
        .optional(),
      editorResources: z
        .object({
          cpu: positiveResourceSchema.optional(),
          memory: positiveResourceSchema.optional(),
          disk: positiveResourceSchema.optional(),
        })
        .strict()
        .optional(),
    })
    .strict()
    .refine(
      (o) =>
        [o.macModel, o.windows, o.gpu, o.resources || o.editorResources].filter(Boolean).length <=
        1,
      "Choose one Daytona machine type. Specialty machines set their own resources.",
    ),
  vercel: z
    .object({
      vcpus: z
        .number()
        .int()
        .min(1)
        .max(32)
        .refine((n) => n === 1 || n % 2 === 0, "Use one or an even number of vCPUs.")
        .optional(),
    })
    .strict(),
  boat: z.object({ size: z.enum(["small", "default", "large", "xlarge"]).optional() }).strict(),
  exedev: z
    .object({
      cpu: positiveResourceSchema.optional(),
      memory: z.string().trim().min(1).optional(),
      disk: z.string().trim().min(1).optional(),
    })
    .strict(),
  blaxel: z.object({ memory: z.number().int().positive().optional() }).strict(),
  boxd: z
    .object({
      vcpu: z.number().int().positive().optional(),
      memory: z.string().trim().min(1).optional(),
    })
    .strict(),
  instabox: z
    .object({
      template: z.string().trim().min(1).optional(),
      vcpus: z.number().int().positive().optional(),
      memMiB: z.number().int().positive().optional(),
      gpu: z.string().trim().min(1).optional(),
      windows: z.boolean().optional(),
      macOS: z.boolean().optional(),
    })
    .strict()
    .refine(
      (o) =>
        o.macOS
          ? !(o.vcpus || o.memMiB || o.gpu || o.windows || (o.template && o.template !== "macos"))
          : o.template !== "macos",
      "InstaBox macOS machines set macOS: true and use a fixed size: no vcpus, memMiB, gpu, windows or other template.",
    )
    .refine(
      (o) =>
        o.windows
          ? !(o.gpu || o.macOS || (o.template && o.template !== "windows"))
          : o.template !== "windows",
      "InstaBox Windows machines set windows: true and cannot combine with gpu, macOS or another template.",
    ),
  modal: z
    .object({
      windows: z.boolean().optional(),
      cpu: positiveResourceSchema.optional(),
      memoryMiB: z.number().int().positive().optional(),
      gpu: z.string().trim().min(1).optional(),
    })
    .strict(),
  namespace: z
    .object({
      vcpus: z.number().int().positive().optional(),
      memoryMb: z.number().int().positive().optional(),
      arch: z.enum(["amd64", "arm64"]).optional(),
    })
    .strict(),
  // A router size, or raw resources: ComputeSDK takes one or the other.
  computesdk: z
    .object({
      size: z.enum(["small", "medium", "large", "xlarge", "2xlarge", "3xlarge"]).optional(),
      cpus: z.number().int().positive().optional(),
      memoryMb: z.number().int().positive().optional(),
      diskMb: z.number().int().positive().optional(),
    })
    .strict()
    .refine(
      (o) => !(o.size && (o.cpus || o.memoryMb || o.diskMb)),
      "Use a size or cpus, memoryMb and diskMb, not both.",
    ),
  gcp: z
    .object({
      /** Families that boot from a balanced Persistent Disk and can be suspended. */
      machineType: z
        .string()
        .regex(
          /^(e2|n1|n2|n2d|t2d|c3|c3d)-[a-z0-9-]{1,50}$/,
          "Use an E2, N1, N2, N2D, T2D, C3 or C3D machine type.",
        )
        .optional(),
      diskGb: z.number().int().min(20).max(500).optional(),
    })
    .strict(),
  // A machine key from Gitterm Compute's catalog (`GET /v1/machines`), with its platform.
  gitterm: z
    .object({
      size: z
        .string()
        .regex(/^[a-z0-9-]+$/)
        .optional(),
      os: z.enum(["linux", "macos", "windows"]).optional(),
      arch: z.enum(["x86_64", "arm64"]).optional(),
      gpu: z.string().min(1).optional(),
    })
    .strict(),
} satisfies Record<ProviderKey, z.ZodType<Record<string, unknown>>>;

export type ProviderMachineOptions = {
  [K in ProviderKey]: z.infer<(typeof providerMachineOptionsSchemas)[K]>;
};

export function parseProviderMachineOptions<K extends ProviderKey>(
  providerKey: K,
  value: unknown,
): ProviderMachineOptions[K] {
  return providerMachineOptionsSchemas[providerKey].parse(value) as ProviderMachineOptions[K];
}

const providerSelectionBase = {
  providerId: z.uuid().optional(),
  machine: z
    .object({ type: z.literal("profile"), key: z.string().trim().min(1) })
    .strict()
    .optional(),
};

export const workspaceProviderSelectionSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("railway"),
      ...providerSelectionBase,
      region: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("aws"),
      accessProfile: z.uuid().optional(),
      ...providerSelectionBase,
      region: z.string().min(1).optional(),
    })
    .strict(),
  ...(
    [
      "e2b",
      "daytona",
      "vercel",
      "boat",
      "exedev",
      "blaxel",
      "boxd",
      "instabox",
      "gcp",
      "gitterm",
    ] as const
  ).map((type) => z.object({ type: z.literal(type), ...providerSelectionBase }).strict()),
]);

export type WorkspaceProviderSelection = z.infer<typeof workspaceProviderSelectionSchema>;
