"use client";

import type { TRPCClientErrorLike } from "@trpc/client";
import type { AppRouter } from "@gitterm/api/routers/index";
import { AlertTriangle, ExternalLink, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ComputeAccountProvider } from "./use-compute-account-sign-in";

export type ComputeAccountErrorData = NonNullable<
  NonNullable<TRPCClientErrorLike<AppRouter>["data"]>["computeAccountError"]
>;

/** The error message without the `COMPUTE_ACCOUNT_*: ` prefix kept for older SDKs. */
export const computeAccountErrorText = (message: string) =>
  message.replace(/^COMPUTE_ACCOUNT_[A-Z_]+: /, "");

/**
 * The provider's billing page. The server sends one on its own domain with every billing error;
 * this check only makes sure nothing but https reaches an `href`.
 */
export function computeAccountBillingUrl(error: ComputeAccountErrorData) {
  try {
    if (error.billingUrl && new URL(error.billingUrl).protocol === "https:")
      return error.billingUrl;
  } catch {
    // Not a URL.
  }
  return null;
}

/** Why the user's own Boat or InstaBox account refused a run, and what they can do about it. */
export function ComputeAccountErrorNotice({
  error,
  onUseGittermCredits,
  onReconnect,
  disabled = false,
}: {
  error: ComputeAccountErrorData & { message: string };
  onUseGittermCredits?: () => void;
  onReconnect: (provider: ComputeAccountProvider) => void;
  /** While a sign-in started here leaves the page. */
  disabled?: boolean;
}) {
  const name = error.providerName;
  const billingUrl = computeAccountBillingUrl(error);
  const heading =
    error.code === "COMPUTE_ACCOUNT_BILLING"
      ? `${name} declined the charge`
      : error.code === "COMPUTE_ACCOUNT_SCOPE"
        ? `${name} needs additional permissions`
        : `Your ${name} sign-in expired`;

  return (
    <div
      role="alert"
      className="flex gap-2.5 rounded-lg border border-[#fb923c]/25 bg-[#fb923c]/[0.06] px-3.5 py-3 text-[13px]"
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-[#fb923c]" />
      <div className="min-w-0 flex-1 space-y-2.5">
        <div>
          <p className="font-medium text-fg">{heading}</p>
          <p className="mt-0.5 leading-relaxed text-fg-3">
            {computeAccountErrorText(error.message)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {error.code === "COMPUTE_ACCOUNT_BILLING" ? (
            billingUrl ? (
              <Button asChild size="sm" variant="secondary">
                <a href={billingUrl} target="_blank" rel="noreferrer">
                  Fix billing on {name}
                  <ExternalLink className="size-3 text-fg-4" />
                </a>
              </Button>
            ) : null
          ) : (
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled}
              onClick={() => onReconnect(error.provider)}
            >
              <RefreshCw className="size-3.5" />
              Reconnect {name}
            </Button>
          )}
          {error.canUseGittermCredits && onUseGittermCredits ? (
            <Button
              size="sm"
              variant="ghost"
              className="text-fg-3"
              disabled={disabled}
              onClick={onUseGittermCredits}
            >
              Run on GitTerm credits instead
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
