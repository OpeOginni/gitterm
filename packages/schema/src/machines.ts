/**
 * The machines each provider runs, under names that mean the same everywhere. The seed adds them
 * to a server, and the SDK uses them for accounts with the user's own key. gitterm.dev's own
 * machines come from Compute, which uses the same names.
 */

/** Linux sizes and their vCPUs. A machine with one of these names has 2 GB per vCPU or more. */
export const MACHINE_SIZES = {
  micro: 1,
  small: 2,
  medium: 4,
  large: 8,
  xlarge: 16,
  "2xlarge": 32,
} as const;
export type MachineSize = keyof typeof MACHINE_SIZES;

/** The machine an account uses when none is named. Every provider with sandboxes has it. */
export const DEFAULT_MACHINE = "medium" satisfies MachineSize;

/**
 * GitTerm's public E2B template for plain sandboxes: E2B's `base` at `medium`'s size, with other
 * sizes under a suffix. The tag is RUNTIME_IMAGE_MAJOR (packages/db/src/runtime-image.ts).
 */
export const E2B_SANDBOX_TEMPLATE = "brightoginni123/gitterm-sandbox:1";

export type CatalogMachine = {
  key: string;
  name: string;
  /** Null where the provider doesn't say. */
  vcpus: number | null;
  memoryGb: number | null;
  description?: string;
  /** The provider's own options, as its transport takes them in `machine`. */
  providerOptions: Record<string, unknown>;
};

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
  "A10",
  "L40S",
  "A100-40GB",
  "A100-80GB",
  "RTX-PRO-6000",
  "H100",
  "H200",
  "B200",
  "B300",
] as const;

const SIZE_NAMES: Record<MachineSize, string> = {
  micro: "Micro",
  small: "Small",
  medium: "Medium",
  large: "Large",
  xlarge: "Extra large",
  "2xlarge": "2x extra large",
};

type Resources = { vcpus: number; memoryGb: number };
type Family = { prefix?: string; label?: string; gbPerVcpu?: number };

/** One machine per size, from the options the provider takes for that many vCPUs and GB. */
function sizes(
  names: MachineSize[],
  options: (resources: Resources) => Record<string, unknown>,
  { prefix = "", label, gbPerVcpu = 2 }: Family = {},
  descriptions: Partial<Record<MachineSize, string>> = {},
): CatalogMachine[] {
  return names.map((size) => {
    const vcpus = MACHINE_SIZES[size];
    const memoryGb = vcpus * gbPerVcpu;
    return {
      key: `${prefix}${size}`,
      name: label ? `${label} ${SIZE_NAMES[size].toLowerCase()}` : SIZE_NAMES[size],
      vcpus,
      memoryGb,
      ...(descriptions[size] ? { description: descriptions[size] } : {}),
      providerOptions: options({ vcpus, memoryGb }),
    };
  });
}

/** `RTX-PRO-6000` is `gpu-rtxpro6000`, "GPU · RTX PRO 6000". */
const gpu = (
  model: string,
  vcpus: number | null,
  memoryGb: number | null,
  providerOptions: Record<string, unknown>,
  description?: string,
): CatalogMachine => ({
  key: `gpu-${model.toLowerCase().replace(/^rtx-(pro-)?/, (brand) => brand.replaceAll("-", ""))}`,
  name: `GPU · ${model.replace(/^RTX-(PRO-)?/, (brand) => brand.replaceAll("-", " "))}`,
  vcpus,
  memoryGb,
  ...(description ? { description } : {}),
  providerOptions,
});

const UP_TO_MEDIUM: MachineSize[] = ["micro", "small", "medium"];
const ALL: MachineSize[] = ["micro", "small", "medium", "large", "xlarge", "2xlarge"];
const WINDOWS = { prefix: "windows-", label: "Windows" };
const DAYTONA_LIMIT = "Above Daytona's usual limit of 4 vCPU. Ask Daytona to raise it first.";
const INSTABOX_PAID = "Requires a paid InstaBox plan.";
const INSTABOX_PRO = "Requires an InstaBox Pro plan or higher.";

/** Each provider's machines, by provider key, smallest Linux size first. */
export const PROVIDER_MACHINES: Record<string, CatalogMachine[]> = {
  // E2B fixes the size per template: GitTerm builds each of its templates at every size.
  e2b: [
    ...sizes(["small"], () => ({ templateSuffix: "-sm" })),
    ...sizes(["medium"], () => ({})),
    {
      // Not `large`: E2B caps memory at 8 GB, so it can't help a build that ran out of memory.
      key: "cpu-large",
      name: "Large CPU",
      vcpus: 8,
      memoryGb: 8,
      description: "More vCPUs with the same memory as Medium.",
      providerOptions: { templateSuffix: "-lg" },
    },
  ],
  daytona: [
    ...sizes(
      ["micro", "small", "medium", "large", "xlarge"],
      ({ vcpus, memoryGb }) => ({ resources: { cpu: vcpus, memory: memoryGb } }),
      {},
      { large: DAYTONA_LIMIT, xlarge: DAYTONA_LIMIT },
    ),
    // Daytona's own names are one step up: its windows-small has 1 vCPU.
    ...(["micro", "small", "medium"] as const).map((size, i) => ({
      key: `windows-${size}`,
      name: `Windows ${size}`,
      vcpus: MACHINE_SIZES[size],
      memoryGb: MACHINE_SIZES[size] * 4,
      description: "Requires Windows access on Daytona Tier 3 or higher.",
      providerOptions: { windows: ["windows-small", "windows-medium", "windows-large"][i] },
    })),
    ...Object.entries(DAYTONA_MACS).map(([macModel, model]) => ({
      key:
        { "m4-10c-16g": "mac-m4", "m4pro-12c-24g": "mac-m4pro-24gb" }[macModel] ?? "mac-m4pro-48gb",
      name: `macOS · ${model}`,
      vcpus: null,
      memoryGb: null,
      description:
        "Requires an active Daytona Mac reservation. Uses the model's default VM size. Xcode and iOS Simulator included.",
      providerOptions: { macModel },
    })),
    ...DAYTONA_GPUS.map((model) =>
      gpu(model, 16, 192, { gpu: model }, "Ephemeral GPU sandbox. Cannot pause or save snapshots."),
    ),
  ],
  vercel: sizes(
    ALL,
    ({ vcpus }) => ({ vcpus }),
    {},
    {
      large: "Requires a Vercel Pro plan or higher.",
      xlarge: "Requires a Vercel Enterprise plan.",
      "2xlarge": "Requires a Vercel Enterprise plan.",
    },
  ),
  boat: sizes(
    ["small", "medium", "large", "xlarge"],
    ({ vcpus }) => ({ size: { 2: "small", 4: "default", 8: "large", 16: "xlarge" }[vcpus] }),
    {},
    { large: "Requires a larger Boat plan.", xlarge: "Requires a larger Boat plan." },
  ),
  exedev: sizes(UP_TO_MEDIUM, ({ vcpus, memoryGb }) => ({
    cpu: vcpus,
    memory: `${memoryGb}GB`,
    disk: "20GB",
  })),
  modal: [
    // Modal's `cpu` is physical cores: 1 core is 2 vCPU.
    ...sizes(ALL, ({ vcpus, memoryGb }) => ({ cpu: vcpus / 2, memoryMiB: memoryGb * 1024 })),
    ...sizes(
      ["small", "medium", "large", "xlarge"],
      ({ vcpus, memoryGb }) => ({ windows: true, cpu: vcpus / 2, memoryMiB: memoryGb * 1024 }),
      WINDOWS,
    ),
    ...MODAL_GPUS.map((model) => gpu(model, 4, 8, { gpu: model, cpu: 2, memoryMiB: 8192 })),
  ],
  // Blaxel sets CPU from memory, about one vCPU per 2 GB, and keeps files in that memory.
  blaxel: sizes(UP_TO_MEDIUM, ({ memoryGb }) => ({ memory: memoryGb * 1024 })),
  namespace: [
    ...sizes(ALL, ({ vcpus, memoryGb }) => ({ vcpus, memoryMb: memoryGb * 1024 })),
    ...sizes(
      ["small", "medium", "large"],
      ({ vcpus, memoryGb }) => ({ arch: "arm64", vcpus, memoryMb: memoryGb * 1024 }),
      { prefix: "arm-", label: "ARM" },
    ),
  ],
  // boxd pairs 4 GB with each vCPU.
  boxd: sizes(["micro", "small", "medium", "large"], ({ vcpus }) => ({ vcpu: vcpus }), {
    gbPerVcpu: 4,
  }),
  instabox: [
    ...sizes(["small"], () => ({ vcpus: 2, memMiB: 4096 }), {}, { small: INSTABOX_PAID }),
    ...sizes(["medium"], () => ({})),
    ...sizes(
      ["large", "xlarge", "2xlarge"],
      ({ vcpus, memoryGb }) => ({ vcpus, memMiB: memoryGb * 1024 }),
      {},
      {
        large: INSTABOX_PRO,
        xlarge: "Requires an InstaBox Builder plan or higher.",
        "2xlarge": "Requires an InstaBox Team plan or higher.",
      },
    ),
    ...sizes(["medium"], () => ({ windows: true }), WINDOWS, { medium: INSTABOX_PRO }),
    ...sizes(
      ["large", "xlarge"],
      ({ vcpus, memoryGb }) => ({ windows: true, vcpus, memMiB: memoryGb * 1024 }),
      WINDOWS,
      { large: INSTABOX_PRO, xlarge: INSTABOX_PRO },
    ),
    {
      key: "mac",
      name: "macOS · Apple Silicon",
      vcpus: null,
      memoryGb: 24,
      description:
        "Dedicated Apple Silicon Mac (24 GiB RAM, 256 GiB disk, Xcode CLT). Requires an InstaBox Pro plan or higher and is billed for at least 24 hours.",
      providerOptions: { macOS: true },
    },
    // InstaBox picks the image and the size from the GPU.
    ...(
      [
        ["T4", "t4", 7, 24],
        ["L4", "l4", 11, 36],
        ["A100-40GB", "a100", 11, 70],
        ["H100", "h100", 44, 224],
        ["RTX-PRO-6000", "pro6000", 44, 144],
        ["RTX-4090", "rtx4090", 12, 24],
        ["RTX-5090", "rtx5090", 14, 24],
      ] as const
    ).map(([model, type, vcpus, memoryGb]) =>
      gpu(model, vcpus, memoryGb, { gpu: type }, INSTABOX_PAID),
    ),
    {
      key: "android",
      name: "Android",
      vcpus: 4,
      memoryGb: 8,
      description: "Linux with Android 14 and adb.",
      providerOptions: { template: "android" },
    },
    {
      key: "omarchy",
      name: "Omarchy",
      vcpus: 4,
      memoryGb: 8,
      description: "Arch Linux with the Omarchy desktop.",
      providerOptions: { template: "omarchy" },
    },
  ],
  // Raw resources, not a router size: a size means something different on each provider.
  computesdk: sizes(ALL, ({ vcpus, memoryGb }) => ({ cpus: vcpus, memoryMb: memoryGb * 1024 })),
  // e2-standard machines have 4 GB per vCPU.
  gcp: sizes(
    ["small", "medium", "large", "xlarge"],
    ({ vcpus }) => ({ machineType: `e2-standard-${vcpus}`, diskGb: vcpus === 2 ? 20 : 40 }),
    { gbPerVcpu: 4 },
  ),
  // EC2's own size names are about one step behind: its `large` has 2 vCPU.
  aws: sizes(
    ["small", "medium", "large", "xlarge", "2xlarge"],
    ({ vcpus }) => ({
      instanceType: `m7i.${{ 2: "large", 4: "xlarge", 8: "2xlarge", 16: "4xlarge", 32: "8xlarge" }[vcpus]}`,
      diskGb: vcpus === 2 ? 20 : 40,
    }),
    { gbPerVcpu: 4 },
  ),
};

/** Names from before they were standard, where the old one isn't used for something else now. */
const RENAMED: Record<string, string> = {
  "cpu-8": "large",
  "cpu-16": "xlarge",
  "cpu-32": "2xlarge",
  "arm64-2": "arm-small",
  "arm64-4": "arm-medium",
  "arm64-8": "arm-large",
  "windows-2": "windows-medium",
  "windows-4": "windows-large",
  "windows-8": "windows-xlarge",
  macos: "mac",
  "mac-m4-10c-16g": "mac-m4",
  "mac-m4pro-12c-24g": "mac-m4pro-24gb",
  "mac-m4pro-12c-48g": "mac-m4pro-48gb",
  "gpu-a10g": "gpu-a10",
  "gpu-rtx-4090": "gpu-rtx4090",
  "gpu-rtx-5090": "gpu-rtx5090",
  "gpu-rtx-pro-6000": "gpu-rtxpro6000",
};

type Named = { key: string; vcpus: number | null; isDefault?: boolean };

/**
 * Whether a name asks for the default machine: `linux`, or `standard`, every provider's default
 * before sizes were shared. A machine with that exact name wins.
 */
export const meansDefault = (machines: Named[], name: string) =>
  (name === "linux" || name === "standard") && !machines.some((machine) => machine.key === name);

/**
 * The machine a name stands for among the ones an account has: its exact name, else a short form.
 * `linux` is the default machine, and `windows` and `arm` the smallest one. `gpu` and `mac` work
 * only when there is one to choose from, since picking for the user could be expensive. Pass
 * `defaultMachine` where a plan allows less than the machine marked as the default.
 */
export function findMachine<T extends Named>(
  machines: T[],
  name: string,
  defaultMachine?: T,
): T | undefined {
  const exact = (key: string | undefined) => machines.find((machine) => machine.key === key);
  const found = exact(name) ?? exact(RENAMED[name]);
  if (found) return found;
  if (meansDefault(machines, name))
    return (
      defaultMachine ?? machines.find((machine) => machine.isDefault) ?? exact(DEFAULT_MACHINE)
    );
  const family = machines
    .filter((machine) => machine.key.startsWith(`${name}-`))
    .toSorted((a, b) => (a.vcpus ?? Infinity) - (b.vcpus ?? Infinity));
  if (name === "windows" || name === "arm") return family[0];
  if (name === "gpu" || name === "mac") return family.length === 1 ? family[0] : undefined;
  return undefined;
}
