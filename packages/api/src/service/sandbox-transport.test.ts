import { afterAll, expect, spyOn, test } from "bun:test";
import * as providerConfig from "./config/provider-config";
import {
  acceptsMinimumLease,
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
