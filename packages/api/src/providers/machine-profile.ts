import type { ImageProviderMetadata, MachineSelectionPolicy } from "@gitterm/db/schema/cloud";
import type { MachineAccess } from "@gitterm/schema/billing";

export function applyMachineProfile(
  metadata: ImageProviderMetadata,
  providerKey: string,
  options: Record<string, unknown> | undefined,
): ImageProviderMetadata {
  if (!options || Object.keys(options).length === 0) return metadata;
  const providerMetadata = metadata[providerKey];
  return {
    ...metadata,
    [providerKey]: {
      ...(providerMetadata && typeof providerMetadata === "object" ? providerMetadata : {}),
      ...options,
    },
  };
}

interface MachineProfileLike {
  id: string;
  key: string;
  isDefault: boolean;
  vcpus: number | null;
  memoryGb: number | null;
  providerOptions?: Record<string, unknown>;
}

export function machineSpecs(profile: Pick<MachineProfileLike, "providerOptions">) {
  const o = profile.providerOptions ?? {};
  const os =
    o.macModel || o.macOS || o.os === "macos" || o.template === "macos"
      ? "macos"
      : o.windows || o.os === "windows" || o.template === "windows"
        ? "windows"
        : "linux";
  const gpu = typeof o.gpu === "string" ? o.gpu : null;
  const arch =
    o.macModel ||
    o.macOS ||
    o.template === "macos" ||
    o.arch === "arm64" ||
    o.architecture === "ARM64"
      ? "arm64"
      : o.windows ||
          o.template === "windows" ||
          o.arch === "amd64" ||
          o.arch === "x86_64" ||
          o.architecture === "X86_64"
        ? "amd64"
        : null;
  return { os, arch, gpu };
}

function ordinary(profile: MachineProfileLike) {
  const { os, gpu } = machineSpecs(profile);
  return os === "linux" && !gpu;
}

export function describeMachines(
  profiles: import("@gitterm/db/schema/cloud").MachineProfileType[],
  mode: MachineSelectionPolicy["mode"],
  access: MachineAccess,
  prices: Map<string, number> | null,
) {
  const allowed = getSelectableMachineProfiles(profiles, mode, access);
  const preferred = getDefaultMachineProfile(allowed);
  return getSelectableMachineProfiles(profiles, mode, "any")
    .filter((p) => !prices || prices.has(p.id))
    .map((p) => ({
      id: p.id,
      key: p.key,
      name: p.name,
      description: p.description,
      vcpus: p.vcpus,
      memoryGb: p.memoryGb,
      ...machineSpecs(p),
      priceMicrosPerHour: prices?.get(p.id) ?? null,
      isDefault: p === preferred,
      available: allowed.includes(p),
    }));
}

const sizeOf = (profile: MachineProfileLike) =>
  [profile.vcpus ?? Infinity, profile.memoryGb ?? Infinity] as const;

/**
 * The machine profiles a user may create workspaces with. The admin's policy
 * applies first ("standard" pins the provider's default size), then the plan.
 * `profiles` are the provider's enabled profiles, smallest first.
 */
export function getSelectableMachineProfiles<T extends MachineProfileLike>(
  profiles: T[],
  mode: MachineSelectionPolicy["mode"],
  access: MachineAccess,
): T[] {
  const pinned = getDefaultMachineProfile(profiles);
  const byPolicy = mode === "standard" ? (pinned ? [pinned] : []) : profiles;
  if (access === "any") return byPolicy;

  const smallest = byPolicy.filter(ordinary).reduce<T | undefined>((current, profile) => {
    if (!current) return profile;
    const [cpu, memory] = sizeOf(profile);
    const [currentCpu, currentMemory] = sizeOf(current);
    return cpu < currentCpu || (cpu === currentCpu && memory < currentMemory) ? profile : current;
  }, undefined);
  return smallest ? [smallest] : [];
}

/** The profile used when the user does not pick one. */
export function getDefaultMachineProfile<T extends MachineProfileLike>(
  selectable: T[],
): T | undefined {
  return (
    selectable.find((profile) => profile.isDefault && ordinary(profile)) ??
    selectable.find(ordinary)
  );
}
