import { describe, expect, test } from "bun:test";
import {
  parseProviderMachineOptions,
  PROVIDER_KEYS,
  providerKeySchema,
  supportsWorkload,
  workspaceProviderSelectionSchema,
} from "./workspace-catalog";

describe("workspace catalog schemas", () => {
  test("accepts Boat and rejects the retired ASCII provider key", () => {
    expect(providerKeySchema.parse("boat")).toBe("boat");
    expect(providerKeySchema.safeParse("ascii").success).toBe(false);
    expect(workspaceProviderSelectionSchema.parse({ type: "boat" })).toEqual({ type: "boat" });
    expect(workspaceProviderSelectionSchema.safeParse({ type: "ascii" }).success).toBe(false);
    expect(parseProviderMachineOptions("boat", { size: "small" })).toEqual({ size: "small" });
    expect(() => parseProviderMachineOptions("boat", { size: "invalid" })).toThrow();
  });
  test("AWS access profile selection accepts IDs, not arbitrary role ARNs or non-AWS providers", () => {
    const id = "33333333-3333-4333-8333-333333333333";
    expect(workspaceProviderSelectionSchema.parse({ type: "aws", accessProfile: id })).toEqual({
      type: "aws",
      accessProfile: id,
    });
    expect(() =>
      workspaceProviderSelectionSchema.parse({
        type: "aws",
        accessProfile: "arn:aws:iam::123456789012:role/Admin",
      }),
    ).toThrow();
    expect(() =>
      workspaceProviderSelectionSchema.parse({ type: "e2b", accessProfile: id }),
    ).toThrow();
    expect(() =>
      workspaceProviderSelectionSchema.parse({
        type: "aws",
        roleArn: "arn:aws:iam::123456789012:role/Admin",
      }),
    ).toThrow();
  });
  test("validates provider-specific machine settings", () => {
    expect(parseProviderMachineOptions("exedev", { cpu: 4, memory: "8GB" })).toEqual({
      cpu: 4,
      memory: "8GB",
    });
  });

  test("only accepts regions for region-selectable provider shapes", () => {
    expect(workspaceProviderSelectionSchema.parse({ type: "railway", region: "us-west2" })).toEqual(
      {
        type: "railway",
        region: "us-west2",
      },
    );
    expect(() =>
      workspaceProviderSelectionSchema.parse({ type: "e2b", region: "us-east-1" }),
    ).toThrow();
  });
});

describe("provider workloads", () => {
  test("providers without pause run sandboxes only; every other provider runs both", () => {
    const sandboxesOnly = PROVIDER_KEYS.filter((key) => !supportsWorkload(key, "workspace"));
    expect(sandboxesOnly.toSorted()).toEqual(["computesdk", "modal", "namespace", "railway"]);
    for (const key of PROVIDER_KEYS) expect(supportsWorkload(key, "sandbox")).toBe(true);
  });

  test("an unknown provider runs nothing", () => {
    expect(supportsWorkload("local", "workspace")).toBe(false);
    expect(supportsWorkload("nope", "sandbox")).toBe(false);
  });

  test("InstaBox runs sandboxes and workspaces; macOS machines have a fixed size", () => {
    expect(supportsWorkload("instabox", "workspace")).toBe(true);
    expect(supportsWorkload("instabox", "sandbox")).toBe(true);
    expect(workspaceProviderSelectionSchema.parse({ type: "instabox" })).toEqual({
      type: "instabox",
    });
    expect(parseProviderMachineOptions("instabox", { vcpus: 8, memMiB: 16384 })).toEqual({
      vcpus: 8,
      memMiB: 16384,
    });
    expect(parseProviderMachineOptions("instabox", { gpu: "l4:2" })).toEqual({ gpu: "l4:2" });
    expect(parseProviderMachineOptions("instabox", { macOS: true })).toEqual({ macOS: true });
    expect(parseProviderMachineOptions("instabox", { macOS: true, template: "macos" })).toEqual({
      macOS: true,
      template: "macos",
    });
    for (const extra of [{ vcpus: 4 }, { memMiB: 8192 }, { gpu: "l4" }, { template: "ubuntu" }])
      expect(() => parseProviderMachineOptions("instabox", { macOS: true, ...extra })).toThrow();
    // The Mac template without macOS would skip the Mac paths and the lease opt-in.
    expect(() => parseProviderMachineOptions("instabox", { template: "macos" })).toThrow();
    expect(() => parseProviderMachineOptions("instabox", { vcpus: 0 })).toThrow();
    expect(() => parseProviderMachineOptions("instabox", { acceptMinimumLease: true })).toThrow();
  });

  test("ComputeSDK machines take a router size or raw resources, not both", () => {
    expect(parseProviderMachineOptions("computesdk", { size: "large" })).toEqual({ size: "large" });
    expect(parseProviderMachineOptions("computesdk", { cpus: 2, memoryMb: 4096 })).toEqual({
      cpus: 2,
      memoryMb: 4096,
    });
    expect(() => parseProviderMachineOptions("computesdk", { size: "small", cpus: 2 })).toThrow();
  });
});
