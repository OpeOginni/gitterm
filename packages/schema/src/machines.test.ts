import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_MACHINE, findMachine, MACHINE_SIZES, PROVIDER_MACHINES } from "./machines";
import { parseProviderMachineOptions, type ProviderKey } from "./workspace-catalog";

const all = Object.entries(PROVIDER_MACHINES);

test("a size means its vCPUs, with 2 GB for each, on every provider and system", () => {
  for (const [provider, machines] of all)
    for (const { key, vcpus, memoryGb } of machines) {
      const size = key.replace(/^(windows|arm)-/, "");
      if (!Object.hasOwn(MACHINE_SIZES, size)) continue;
      expect([provider, key, vcpus]).toEqual([
        provider,
        key,
        MACHINE_SIZES[size as keyof typeof MACHINE_SIZES],
      ]);
      expect([provider, key, memoryGb! >= vcpus! * 2]).toEqual([provider, key, true]);
    }
});

test("every provider has the default machine, unique names, and options it accepts", () => {
  for (const [provider, machines] of all) {
    const keys = machines.map((machine) => machine.key);
    expect([provider, keys.includes(DEFAULT_MACHINE)]).toEqual([provider, true]);
    expect([provider, new Set(keys).size]).toEqual([provider, keys.length]);
    for (const machine of machines)
      expect(parseProviderMachineOptions(provider as ProviderKey, machine.providerOptions)).toEqual(
        machine.providerOptions,
      );
  }
});

test("Modal counts physical cores, and a GPU's name is spelled one way", () => {
  const find = (provider: string, key: string) =>
    PROVIDER_MACHINES[provider]!.find((machine) => machine.key === key);
  expect(find("modal", "medium")!.providerOptions).toEqual({ cpu: 2, memoryMiB: 8192 });
  for (const provider of ["daytona", "instabox"]) {
    expect(find(provider, "gpu-rtx4090")!.name).toBe("GPU · RTX 4090");
    expect(find(provider, "gpu-rtxpro6000")!.name).toBe("GPU · RTX PRO 6000");
  }
  expect(find("daytona", "gpu-rtxpro6000")!.providerOptions).toEqual({ gpu: "RTX-PRO-6000" });
  expect(find("modal", "gpu-a100-40gb")).toBeDefined();
});

test("a short name finds one machine, and never guesses between GPUs or Macs", () => {
  const machine = (key: string, vcpus: number | null = null, isDefault = false) => ({
    key,
    vcpus,
    isDefault,
  });
  const machines = [
    machine("small", 2, true),
    machine("medium", 4),
    machine("windows-large", 8),
    machine("windows-medium", 4),
    machine("gpu-t4"),
    machine("mac-m4"),
    machine("mac-m4pro-24gb"),
  ];
  const find = (name: string) => findMachine(machines, name)?.key;
  expect(find("medium")).toBe("medium");
  expect(find("linux")).toBe("small");
  expect(find("standard")).toBe("small");
  expect(find("windows")).toBe("windows-medium");
  expect(find("gpu")).toBe("gpu-t4");
  expect(find("mac")).toBeUndefined();
  expect(find("arm")).toBeUndefined();
  expect(find("wind")).toBeUndefined();
  expect(find("")).toBeUndefined();
  // Names from before they were standard.
  expect(find("mac-m4-10c-16g")).toBe("mac-m4");
  expect(find("windows-2")).toBe("windows-medium");
  // An exact name wins, such as Compute's own `windows`.
  expect(findMachine([machine("windows"), machine("windows-small", 2)], "windows")?.key).toBe(
    "windows",
  );
  // A plan that allows only `small` has it as its default, whatever the provider's is.
  const small = machine("small", 2);
  expect(findMachine([small], "standard")).toBeUndefined();
  expect(findMachine([small], "standard", small)).toBe(small);
  // An admin's own machine called `standard` is that machine.
  expect(findMachine([machine("standard", 3), small], "standard", small)?.vcpus).toBe(3);
  // Without a marked default, `linux` is the standard default.
  expect(findMachine([machine("small", 2), machine("medium", 4)], "linux")?.key).toBe("medium");
});

test("the migration renames machines to names in this list", () => {
  const sql = readFileSync(
    new URL("../../db/src/migrations/0059_machine_names.sql", import.meta.url),
    "utf8",
  );
  const renames = [
    ...sql.matchAll(/^\s*\('(\w+)', '([\w-]+)', [^,]+, '[^']*', '([\w-]+)', '([^']*)'\)/gm),
  ];
  expect(renames.length).toBeGreaterThan(50);
  // Migration 0061 replaces AWS's machines.
  for (const [, provider, from, to, name] of renames.filter(([, provider]) => provider !== "aws"))
    expect([
      provider,
      from,
      to,
      PROVIDER_MACHINES[provider!]!.find((m) => m.key === to)?.name,
    ]).toEqual([provider, from, to, name]);
});
