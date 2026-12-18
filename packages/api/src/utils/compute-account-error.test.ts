import { describe, expect, test } from "bun:test";
import { SandboxProviderError } from "@gitterm/agent-runtime/sandbox/types";
import { WorkspaceSetupError } from "@gitterm/agent-runtime/sandbox/workspace";
import {
  ComputeAccountTRPCError,
  computeAccountFailure,
  computeAccountNeedsReauthError,
  sanitizeBillingUrl,
} from "./compute-account-error";

const auth = (providerCode?: string) =>
  new SandboxProviderError("auth", "rejected", providerCode ? { providerCode } : {});

describe("computeAccountFailure", () => {
  test("billing failures carry the provider's billing page, or a default", () => {
    const own = computeAccountFailure(
      new SandboxProviderError("billing", "Boat needs a plan.", {
        billingUrl: "https://boat.dev/billing/team_9",
        providerCode: "plan_required",
      }),
      "boat",
      true,
    );
    expect(own?.code).toBe("PAYMENT_REQUIRED");
    expect(own?.message).toBe("COMPUTE_ACCOUNT_BILLING: Boat needs a plan.");
    expect(own?.computeAccountError).toEqual({
      code: "COMPUTE_ACCOUNT_BILLING",
      provider: "boat",
      providerName: "Boat",
      billingUrl: "https://boat.dev/billing/team_9",
      canUseGittermCredits: true,
    });
    expect(
      computeAccountFailure(new SandboxProviderError("billing", "x"), "instabox", false)
        ?.computeAccountError.billingUrl,
    ).toBe("https://dashboard.instabox.sh/billing");
  });

  test("a missing scope asks for a reconnect without dropping the grant", () => {
    const failure = computeAccountFailure(
      new SandboxProviderError("scope", "missing machines:write"),
      "instabox",
      false,
    );
    expect(failure?.computeAccountError.code).toBe("COMPUTE_ACCOUNT_SCOPE");
    expect(failure?.message).toContain("Reconnect your InstaBox account");
  });

  test("a rejected credential asks for a new sign-in", () => {
    for (const failure of [
      computeAccountFailure(auth(), "boat", false),
      computeAccountFailure(auth("revoked_key"), "instabox", false),
      computeAccountFailure(auth("expired_key"), "instabox", false),
    ])
      expect(failure?.computeAccountError.code).toBe("COMPUTE_ACCOUNT_NEEDS_REAUTH");
  });

  test("finds the provider's failure behind a workspace setup error", () => {
    const wrapped = new WorkspaceSetupError("create", "Boat needs a plan.", {
      cause: new SandboxProviderError("billing", "Boat needs a plan."),
    });
    expect(computeAccountFailure(wrapped, "boat", true)?.computeAccountError).toMatchObject({
      code: "COMPUTE_ACCOUNT_BILLING",
      canUseGittermCredits: true,
    });
  });

  test("an account error from the token lookup gets the caller's credits answer", () => {
    const failure = computeAccountFailure(computeAccountNeedsReauthError("boat"), "boat", true);
    expect(failure?.computeAccountError).toMatchObject({
      code: "COMPUTE_ACCOUNT_NEEDS_REAUTH",
      canUseGittermCredits: true,
    });
    expect(failure?.message).toBe(
      "COMPUTE_ACCOUNT_NEEDS_REAUTH: Reconnect your Boat account in GitTerm.",
    );
  });

  test("other failures are not the account's", () => {
    expect(computeAccountFailure(new SandboxProviderError("timeout", "slow"), "boat", true)).toBe(
      null,
    );
    expect(computeAccountFailure(new Error("boom"), "instabox", true)).toBe(null);
  });
});

describe("sanitizeBillingUrl", () => {
  test("only https pages on the provider's own domain get through", () => {
    for (const url of ["javascript:alert(1)", "http://evil.com", "https://evil.com"]) {
      expect(sanitizeBillingUrl(url, "boat")).toBe("https://boat.dev");
      expect(sanitizeBillingUrl(url, "instabox")).toBe("https://dashboard.instabox.sh/billing");
    }
    for (const url of [
      "http://boat.dev/billing",
      "https://boat.dev.evil.com",
      "https://evilboat.dev",
    ])
      expect(sanitizeBillingUrl(url, "boat")).toBe("https://boat.dev");
    // Another provider's domain is not this one's.
    expect(sanitizeBillingUrl("https://boat.dev/billing", "instabox")).toBe(
      "https://dashboard.instabox.sh/billing",
    );
    expect(sanitizeBillingUrl(null, "instabox")).toBe("https://dashboard.instabox.sh/billing");
    expect(sanitizeBillingUrl("https://boat.dev/billing", "boat")).toBe("https://boat.dev/billing");
    expect(sanitizeBillingUrl("https://dashboard.instabox.sh/billing", "instabox")).toBe(
      "https://dashboard.instabox.sh/billing",
    );
  });

  test("provider failures and hand-built errors are sanitized", () => {
    const failure = computeAccountFailure(
      new SandboxProviderError("billing", "pay", { billingUrl: "javascript:alert(1)" }),
      "boat",
      false,
    );
    expect(failure?.computeAccountError.billingUrl).toBe("https://boat.dev");
    const built = new ComputeAccountTRPCError(
      {
        code: "COMPUTE_ACCOUNT_BILLING",
        provider: "instabox",
        providerName: "InstaBox",
        billingUrl: "https://evil.com",
        canUseGittermCredits: false,
      },
      "pay",
    );
    expect(built.computeAccountError.billingUrl).toBe("https://dashboard.instabox.sh/billing");
  });
});
