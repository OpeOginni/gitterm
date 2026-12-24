import { afterAll, afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import * as sandboxIndex from "@gitterm/agent-runtime/sandbox/index";
import { TRPCError } from "@trpc/server";
import * as computeAccounts from "./compute-accounts";
import * as providerConfig from "./config/provider-config";
import { computeAccountNeedsReauthError } from "../utils/compute-account-error";
import {
  acceptsMinimumLease,
  clearSandboxTransportCache,
  instaboxMacsAllowed,
  managedSandboxTransport,
} from "./sandbox-transport";

let instabox: Record<string, unknown> = {};
const mocks = [
  spyOn(providerConfig, "getProviderConfigService").mockReturnValue({
    getProviderConfigForUse: async () => instabox,
  } as never),
];
afterAll(() => mocks.forEach((mock) => mock.mockRestore()));

test("only true, or the string a form saves for it, accepts the Mac lease", () => {
  expect(acceptsMinimumLease({ acceptMinimumLease: true })).toBe(true);
  expect(acceptsMinimumLease({ acceptMinimumLease: "true" })).toBe(true);
  for (const value of [false, "false", "yes", "1", 1, "TRUE", undefined, null])
    expect(acceptsMinimumLease({ acceptMinimumLease: value })).toBe(false);
  expect(acceptsMinimumLease(null)).toBe(false);
});

test("a managed InstaBox Mac start sends the lease opt-in only when the admin accepted it", async () => {
  const bodies: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "op", machineId: "m1", state: "succeeded" });
  }) as unknown as typeof fetch;
  try {
    for (const acceptMinimumLease of ["false", true]) {
      instabox = { apiKey: "ibk_test", acceptMinimumLease };
      expect(await instaboxMacsAllowed()).toBe(acceptMinimumLease === true);
      await (await managedSandboxTransport("instabox")).resume("mac-m1");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(bodies).toEqual([{}, { acceptMinimumLease: true }]);
});

/** A user's connected account: the provider config, availability and tokens it resolves to. */
function connectedAccount(options: {
  baseURL?: string | null;
  tokens: Array<string | Error>;
  orgId?: string;
}) {
  const calls: Array<{ id: string; failedToken?: string }> = [];
  const created: Record<string, unknown>[] = [];
  const marked: Array<{ id: string; failedToken?: string }> = [];
  const spies = [
    spyOn(computeAccounts, "markComputeAccountNeedsReauth").mockImplementation(
      async (id, input = {}) => {
        marked.push({ id, ...input });
        if (input.failedToken === "unmarkable") throw new Error("database down");
      },
    ),
    spyOn(computeAccounts, "getComputeAccountOAuthClient").mockResolvedValue({
      clientId: "client",
      clientSecret: null,
      baseURL: options.baseURL ?? null,
    }),
    spyOn(computeAccounts, "getComputeAccountAccessToken").mockImplementation(
      async (id, input = {}) => {
        calls.push({ id, ...(input.failedToken ? { failedToken: input.failedToken } : {}) });
        const next = options.tokens.shift() ?? new Error("no more tokens");
        if (next instanceof Error) throw next;
        return {
          accessToken: next,
          providerKey: "boat",
          ...(options.orgId ? { orgId: options.orgId } : {}),
        };
      },
    ),
    spyOn(sandboxIndex, "createSandboxTransport").mockImplementation((config) => {
      created.push(config as Record<string, unknown>);
      return { provider: config.provider } as never;
    }),
  ];
  restoreAfter.push(...spies);
  return { calls, created, marked };
}

const restoreAfter: { mockRestore(): void }[] = [];
afterEach(() => {
  setSystemTime();
  clearSandboxTransportCache();
  for (const spy of restoreAfter.splice(0)) spy.mockRestore();
});

test("a connected Boat account runs on the user's token and organization", async () => {
  instabox = { apiKey: "admin-boat-key", oauthClientId: "client" };
  const timeout = new TRPCError({ code: "BAD_GATEWAY", message: "Could not refresh" });
  const { calls, created, marked } = connectedAccount({
    tokens: ["boat-1", "boat-2", "boat-3", computeAccountNeedsReauthError("boat"), timeout],
    orgId: "org_9",
  });
  await managedSandboxTransport("boat", undefined, "conn-1");
  const config = created[0] as {
    provider: string;
    apiKey?: unknown;
    org?: string;
    accessToken: () => Promise<string>;
    onAuthExpired: (failed: string) => Promise<string | null>;
    onAuthRevoked: (failed: string) => Promise<void>;
  };
  expect(config).toMatchObject({ provider: "boat", org: "org_9" });
  // Never the deployment's own key.
  expect(config.apiKey).toBeUndefined();
  // Checked when the transport is made, then read again before each request.
  expect(calls).toEqual([{ id: "conn-1" }]);
  // Boat has one address, so its settings aren't read on every call.
  expect(computeAccounts.getComputeAccountOAuthClient).not.toHaveBeenCalled();
  expect(await config.accessToken()).toBe("boat-2");
  expect(await config.onAuthExpired("boat-2")).toBe("boat-3");
  expect(calls.at(-1)).toEqual({ id: "conn-1", failedToken: "boat-2" });
  // A dead grant gives up, so the 401 surfaces; the token lookup already marked it.
  expect(await config.onAuthExpired("boat-3")).toBeNull();
  // A failed refresh says nothing about the grant: it must not turn into a 401.
  await expect(config.onAuthExpired("boat-3")).rejects.toBe(timeout);
  expect(marked).toEqual([]);

  // A token the provider rejected for good is marked, guarded by that exact token.
  await config.onAuthRevoked("boat-3");
  await config.onAuthRevoked("unmarkable");
  expect(marked).toEqual([
    { id: "conn-1", failedToken: "boat-3" },
    { id: "conn-1", failedToken: "unmarkable" },
  ]);
});

test("a connected InstaBox account never sends the admin's organization", async () => {
  instabox = { apiKey: "ibk_admin", orgId: "org_admin", baseURL: "https://admin.example" };
  const { created } = connectedAccount({ tokens: ["iboa_1"], baseURL: "https://ib.example" });
  await managedSandboxTransport("instabox", undefined, "conn-2");
  expect(created[0]).toMatchObject({
    provider: "instabox",
    baseURL: "https://ib.example",
    // Choosing a Mac on their own account is the user's acceptance of the lease.
    acceptMinimumLease: true,
  });
  expect(computeAccounts.getComputeAccountOAuthClient).toHaveBeenCalledTimes(1);
  expect(created[0]).not.toHaveProperty("orgId");
  expect(created[0]).not.toHaveProperty("apiKey");
});

test("a connection that needs a new sign-in fails before any call", async () => {
  connectedAccount({ tokens: [computeAccountNeedsReauthError("boat")] });
  await expect(managedSandboxTransport("boat", undefined, "conn-3")).rejects.toMatchObject({
    computeAccountError: { code: "COMPUTE_ACCOUNT_NEEDS_REAUTH" },
  });
});

test("an OAuth-only provider without a connection asks the user to connect", async () => {
  instabox = { oauthClientId: "client" };
  await expect(managedSandboxTransport("instabox")).rejects.toThrow(
    "Connect your InstaBox account in Compute settings to use InstaBox.",
  );
  await expect(managedSandboxTransport("boat")).rejects.toThrow(
    "Connect your Boat account in Compute settings to use Boat.",
  );
  // A provider with neither still points at the admin settings.
  instabox = {};
  await expect(managedSandboxTransport("boat")).rejects.toThrow("configured by an admin");
});

test("a connection id on a provider without user accounts is ignored", async () => {
  instabox = { apiKey: "e2b_admin" };
  const { created, calls } = connectedAccount({ tokens: [] });
  await managedSandboxTransport("e2b", undefined, "conn-5");
  expect(created[0]).toEqual({ provider: "e2b", apiKey: "e2b_admin" });
  expect(calls).toHaveLength(0);
});

test("the deployment's transport is shared until its settings change or five minutes pass", async () => {
  const { created } = connectedAccount({ tokens: [] });
  instabox = { apiKey: "key-1" };
  const first = await managedSandboxTransport("e2b");
  instabox = { apiKey: "key-1" };
  expect(await managedSandboxTransport("e2b")).toBe(first);
  // The same key at another provider is another account.
  expect(await managedSandboxTransport("boat")).not.toBe(first);

  instabox = { apiKey: "key-2" };
  const rotated = await managedSandboxTransport("e2b");
  expect(rotated).not.toBe(first);
  expect(created.at(-1)).toEqual({ provider: "e2b", apiKey: "key-2" });

  setSystemTime(new Date(Date.now() + 5 * 60_000 + 1));
  expect(await managedSandboxTransport("e2b")).not.toBe(rotated);

  // Turning the provider off is seen at once.
  instabox = {};
  await expect(managedSandboxTransport("e2b")).rejects.toThrow("configured by an admin");
});

test("a connected account's transport is shared, but its sign-in is still checked each time", async () => {
  const options = {
    tokens: ["t1", "t2", "t3", "t4", computeAccountNeedsReauthError("boat")] as (string | Error)[],
    orgId: "org_1",
  };
  const { calls, created } = connectedAccount(options);
  const first = await managedSandboxTransport("boat", undefined, "conn-6");
  expect(await managedSandboxTransport("boat", undefined, "conn-6")).toBe(first);
  // Another user's connection never shares it.
  expect(await managedSandboxTransport("boat", undefined, "conn-7")).not.toBe(first);

  // A reconnect to another organization bills that one from the next call.
  options.orgId = "org_2";
  expect(await managedSandboxTransport("boat", undefined, "conn-6")).not.toBe(first);
  expect(created.map(({ org }) => org)).toEqual(["org_1", "org_1", "org_2"]);

  await expect(managedSandboxTransport("boat", undefined, "conn-6")).rejects.toMatchObject({
    computeAccountError: { code: "COMPUTE_ACCOUNT_NEEDS_REAUTH" },
  });
  expect(calls).toHaveLength(5);
});
