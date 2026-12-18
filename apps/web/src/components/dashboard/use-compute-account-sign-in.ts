"use client";

import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { rememberReturnTo, takeReturnTo } from "@/lib/return-to";
import { trpc } from "@/utils/trpc";

export type ComputeAccountProvider = "boat" | "instabox";

export const computeAccountProviderName = (provider: ComputeAccountProvider) =>
  provider === "boat" ? "Boat" : "InstaBox";

/** Sends the user to sign in to their Boat or InstaBox account, then back to `returnTo`. */
export function useComputeAccountSignIn() {
  const authorize = useMutation(
    trpc.computeAccounts.authorize.mutationOptions({
      onSuccess: ({ authorizeUrl }) => window.location.assign(authorizeUrl),
      onError: (error) => {
        takeReturnTo();
        toast.error(error.message);
      },
    }),
  );

  return {
    start: (provider: ComputeAccountProvider, returnTo?: string) => {
      if (returnTo) rememberReturnTo(returnTo);
      authorize.mutate({ provider });
    },
    /** The provider being signed in to, until the browser leaves the page. */
    pendingProvider:
      authorize.isPending || authorize.isSuccess ? authorize.variables?.provider : undefined,
  };
}
