import { describe, expect, test } from "bun:test";
import type { MachineProfileType } from "@gitterm/db/schema/cloud";
import type { Entitlements } from "@gitterm/schema/billing";
import {
  canRunOnProvider,
  describeMachineProfiles,
  pickDefaultProvider,
  providerStopRecord,
  resolveRepositoryProvisioningAuth,
  workspaceCreateSchema,
  workspaceProfileBlock,
} from "./managment";

describe("managed repository credentials", () => {
  test("validates inline credentials and gives them precedence over integration auth", () => {
    const parsed = workspaceCreateSchema.parse({
      repo: "https://github.com/acme/private-repo",
      repositoryCredentials: { token: "github-pat" },
    });
    expect(
      resolveRepositoryProvisioningAuth(parsed.repositoryCredentials, {
        username: "dashboard-user",
        token: "app-token",
      }),
    ).toEqual({
      authUsername: "x-access-token",
      authToken: "github-pat",
      inlineAuth: true,
    });
    expect(() =>
      workspaceCreateSchema.parse({
        repo: "https://github.com/acme/private-repo",
        repositoryCredentials: { token: "" },
      }),
    ).toThrow();
  });
});

describe("workspace provider eligibility", () => {
  const everything = { providerKeys: null } as Entitlements;
  const boatOnly = { providerKeys: ["boat"] } as Entitlements;

  test("sandbox-only providers never run workspaces", () => {
    for (const key of ["computesdk", "modal", "namespace"]) {
      expect(canRunOnProvider(everything, key, "workspace")).toBe(false);
      expect(canRunOnProvider(everything, key, "sandbox")).toBe(true);
    }
    expect(canRunOnProvider(everything, "boat", "workspace")).toBe(true);
  });

  test("the plan and the implementation both gate a provider; local only runs workspaces", () => {
    expect(canRunOnProvider(boatOnly, "e2b", "workspace")).toBe(false);
    expect(canRunOnProvider(boatOnly, "BOAT", "workspace")).toBe(true);
    expect(canRunOnProvider(everything, "unknown", "workspace")).toBe(false);
    expect(canRunOnProvider(boatOnly, "local", "workspace")).toBe(true);
    expect(canRunOnProvider(boatOnly, null, "workspace")).toBe(true);
    expect(canRunOnProvider(everything, "local", "sandbox")).toBe(false);
  });

  test("a saved or first-sorted sandbox-only provider is never the workspace default", () => {
    const rows = [
      { id: "computesdk-row", providerKey: "computesdk", preferredDefault: true },
      { id: "modal-row", providerKey: "modal", preferredDefault: false },
      { id: "e2b-row", providerKey: "e2b", preferredDefault: false },
      { id: "boat-row", providerKey: "boat", preferredDefault: false },
    ];
    const eligible = rows.filter((row) =>
      canRunOnProvider(everything, row.providerKey, "workspace"),
    );
    expect(pickDefaultProvider(eligible, "computesdk-row")?.id).toBe("e2b-row");
    expect(pickDefaultProvider(eligible, "modal-row")?.id).toBe("e2b-row");
    expect(pickDefaultProvider(eligible, null)?.id).toBe("e2b-row");
    expect(pickDefaultProvider(eligible, "boat-row")?.id).toBe("boat-row");
    expect(
      pickDefaultProvider(
        eligible.map((row) => ({ ...row, preferredDefault: row.id === "boat-row" })),
        undefined,
      )?.id,
    ).toBe("boat-row");
    expect(pickDefaultProvider([], "boat-row")).toBeUndefined();
  });
});

describe("provider stop record", () => {
  test("a crash or OOM closes usage as an error and keeps the provider's words", () => {
    expect(providerStopRecord({ reason: "oom", detail: "OOMKilled", exitCode: 137 })).toEqual({
      stopSource: "error",
      stopReason: "oom",
      stopReasonDetail: "OOMKilled",
    });
    expect(providerStopRecord({ reason: "error" }).stopSource).toBe("error");
  });

  test("an expiry or an unexplained stop is the provider's doing and clears old reasons", () => {
    expect(providerStopRecord({ reason: "expired" }).stopSource).toBe("provider_auto");
    expect(providerStopRecord(undefined)).toEqual({
      stopSource: "provider_auto",
      stopReason: null,
      stopReasonDetail: null,
    });
  });
});

describe("workspace machines", () => {
  const profile = (key: string, providerOptions: Record<string, unknown>) =>
    ({
      id: `${key}-id`,
      cloudProviderId: "gitterm-row",
      key,
      name: key,
      description: null,
      vcpus: 2,
      memoryGb: 4,
      providerOptions,
      isDefault: key === "linux",
      isEnabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }) satisfies MachineProfileType;
  const linux = profile("linux", {});
  const windows = profile("windows", { os: "windows" });

  test("InstaBox and managed Compute Windows machines run sandboxes only; Daytona Windows stays allowed", () => {
    expect(workspaceProfileBlock("gitterm", windows, false)).toMatch(/sandboxes only/);
    expect(workspaceProfileBlock("instabox", profile("ib", { windows: true }), true)).toMatch(
      /sandboxes only/,
    );
    expect(workspaceProfileBlock("instabox", profile("ib", { template: "windows" }), true)).toMatch(
      /sandboxes only/,
    );
    expect(workspaceProfileBlock("daytona", windows, false)).toBeNull();
    expect(workspaceProfileBlock("gitterm", linux, false)).toBeNull();
  });

  test("workspace machine lists leave managed Compute Windows machines out but keep Daytona Windows", () => {
    const managed = describeMachineProfiles(
      {
        providerKey: "gitterm",
        machineSelectionPolicy: { mode: "profiles" },
        machineProfiles: [linux, windows],
      },
      { machineAccess: "any" } as Entitlements,
      null,
      false,
    );
    expect(managed.map((machine) => machine.key)).toEqual(["linux"]);

    const daytona = describeMachineProfiles(
      {
        providerKey: "daytona",
        machineSelectionPolicy: { mode: "profiles" },
        machineProfiles: [linux, windows],
      },
      { machineAccess: "any" } as Entitlements,
      null,
      false,
    );
    expect(daytona.map((machine) => machine.key)).toEqual(["linux", "windows"]);
  });
});
