import type { OAuthSandboxProviderKey } from "@gitterm/schema/provider-registry";
import { SandboxProviderError } from "@gitterm/agent-runtime/sandbox/types";
import { TRPCError } from "@trpc/server";

export type ComputeAccountErrorCode =
  | "COMPUTE_ACCOUNT_BILLING"
  | "COMPUTE_ACCOUNT_NEEDS_REAUTH"
  | "COMPUTE_ACCOUNT_SCOPE";

export interface ComputeAccountErrorData {
  code: ComputeAccountErrorCode;
  provider: OAuthSandboxProviderKey;
  providerName: "Boat" | "InstaBox";
  billingUrl: string | null;
  canUseGittermCredits: boolean;
}

export function computeAccountProviderName(provider: OAuthSandboxProviderKey): "Boat" | "InstaBox" {
  return provider === "boat" ? "Boat" : "InstaBox";
}

export function defaultProviderBillingUrl(provider: OAuthSandboxProviderKey) {
  return provider === "boat" ? "https://boat.dev" : "https://dashboard.instabox.sh/billing";
}

const BILLING_HOSTS: Record<OAuthSandboxProviderKey, string> = {
  boat: "boat.dev",
  instabox: "instabox.sh",
};

/**
 * The billing link a provider sent, when it is an https page on the provider's own domain, or
 * the provider's billing page. The link ends up in an `href`, so nothing else gets through.
 */
export function sanitizeBillingUrl(
  url: string | null | undefined,
  provider: OAuthSandboxProviderKey,
): string {
  const host = BILLING_HOSTS[provider];
  try {
    const parsed = new URL(url ?? "");
    if (
      parsed.protocol === "https:" &&
      (parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))
    )
      return url!;
  } catch {
    // Not a URL.
  }
  return defaultProviderBillingUrl(provider);
}

/** A failure of the user's own compute account, with what the client needs to resolve it. */
export class ComputeAccountTRPCError extends TRPCError {
  readonly computeAccountError: ComputeAccountErrorData;

  constructor(
    data: ComputeAccountErrorData,
    message: string,
    code: "BAD_REQUEST" | "FORBIDDEN" | "PRECONDITION_FAILED" | "PAYMENT_REQUIRED" = data.code ===
    "COMPUTE_ACCOUNT_BILLING"
      ? "PAYMENT_REQUIRED"
      : "PRECONDITION_FAILED",
  ) {
    // Keep the prefix for SDK versions that predate structured error data.
    super({
      code,
      message: message.startsWith(`${data.code}: `) ? message : `${data.code}: ${message}`,
    });
    this.computeAccountError =
      data.billingUrl === null
        ? data
        : { ...data, billingUrl: sanitizeBillingUrl(data.billingUrl, data.provider) };
  }
}

/** The user must sign in to their compute account again. */
export function computeAccountNeedsReauthError(
  provider: OAuthSandboxProviderKey,
  message = `Reconnect your ${computeAccountProviderName(provider)} account in GitTerm.`,
) {
  return new ComputeAccountTRPCError(
    {
      code: "COMPUTE_ACCOUNT_NEEDS_REAUTH",
      provider,
      providerName: computeAccountProviderName(provider),
      billingUrl: null,
      canUseGittermCredits: false,
    },
    message,
  );
}

const ACCOUNT_FAILURES = new Set(["billing", "scope", "auth"]);

/** The first error in `error`'s cause chain that `match` accepts. */
function findCause<T>(error: unknown, match: (candidate: unknown) => candidate is T): T | null {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (match(current)) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A failure of the user's own Boat or InstaBox account as an error they can act on, or null for
 * any other failure. `canUseGittermCredits` is only ever true on a create: a resume or exec
 * stays on the account.
 */
export function computeAccountFailure(
  error: unknown,
  provider: OAuthSandboxProviderKey,
  canUseGittermCredits: boolean,
): ComputeAccountTRPCError | null {
  const providerName = computeAccountProviderName(provider);
  const existing = findCause(
    error,
    (candidate): candidate is ComputeAccountTRPCError =>
      candidate instanceof ComputeAccountTRPCError,
  );
  if (existing)
    return new ComputeAccountTRPCError(
      { ...existing.computeAccountError, canUseGittermCredits },
      existing.message,
      existing.code as ConstructorParameters<typeof ComputeAccountTRPCError>[2],
    );
  const failure = findCause(
    error,
    (candidate): candidate is SandboxProviderError =>
      candidate instanceof SandboxProviderError && ACCOUNT_FAILURES.has(candidate.code),
  );
  if (!failure) return null;
  const data = { provider, providerName, billingUrl: null, canUseGittermCredits };
  if (failure.code === "billing")
    return new ComputeAccountTRPCError(
      {
        ...data,
        code: "COMPUTE_ACCOUNT_BILLING",
        billingUrl: sanitizeBillingUrl(failure.billingUrl, provider),
      },
      failure.message,
    );
  if (failure.code === "scope")
    return new ComputeAccountTRPCError(
      { ...data, code: "COMPUTE_ACCOUNT_SCOPE" },
      `Your ${providerName} sign-in is missing a permission GitTerm needs. Reconnect your ${providerName} account in Compute settings to grant it.`,
    );
  // The transport already marked a revoked grant for a new sign-in (`onAuthRevoked`).
  return new ComputeAccountTRPCError(
    { ...data, code: "COMPUTE_ACCOUNT_NEEDS_REAUTH" },
    `${providerName} rejected your sign-in. Reconnect your ${providerName} account in Compute settings.`,
  );
}
