"use client";

import { useEffect, useRef } from "react";
import { trackIntegrationAdded } from "@/lib/analytics";
import { useRouter, useSearchParams } from "next/navigation";
import type { Route } from "next";
import { toast } from "sonner";
import { takeReturnTo } from "@/lib/return-to";
import { queryClient, trpc } from "@/utils/trpc";

/**
 * Client component that handles URL search params for success/error toasts
 * after OAuth callback redirects (GitHub, MCP servers, compute accounts)
 */
export function IntegrationCallbackHandler({
  basePath = "/dashboard/integrations",
}: {
  basePath?: string;
}) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const handledCallback = useRef(false);

  useEffect(() => {
    const success = searchParams.get("success");
    const error = searchParams.get("error");
    if (!success && !error) return;
    if (handledCallback.current) return;
    handledCallback.current = true;

    // A page that started the sign-in (e.g. bot setup) asked to get the user back.
    const returnTo = takeReturnTo();
    const leave = () =>
      returnTo ? router.replace(returnTo as Route) : window.history.replaceState({}, "", basePath);

    if (success === "compute_connected" || error === "compute_sign_in") {
      const name = searchParams.get("provider") === "instabox" ? "InstaBox" : "Boat";
      if (success) {
        void queryClient.invalidateQueries({ queryKey: trpc.computeAccounts.list.queryKey() });
        void queryClient.invalidateQueries({
          queryKey: trpc.workspace.listCloudProviders.queryKey(),
        });
        void queryClient.invalidateQueries({ queryKey: trpc.workspace.listWorkspaces.queryKey() });
        toast.success(`${name} connected`, {
          description: `New ${name} workspaces bill your ${name} account.`,
        });
      } else {
        toast.error("Sign-in didn't finish", {
          description: searchParams.get("message") ?? undefined,
        });
      }
      leave();
    } else if (success === "mcp_connected" || error === "mcp_sign_in") {
      const message = searchParams.get("message") ?? undefined;
      if (success) toast.success("Signed in", { description: message });
      else toast.error("Sign-in didn't finish", { description: message });
      leave();
    } else if (success === "github_connected") {
      trackIntegrationAdded("github");
      toast.success("GitHub connected", {
        description: "Your workspaces can now use git with these repositories.",
      });
      leave();
    } else if (error) {
      const errorMessages: Record<string, string> = {
        missing_installation_id: "GitHub callback missing installation ID",
        invalid_setup_action: "Invalid setup action from GitHub",
        installation_failed: "Failed to save GitHub installation",
        callback_failed: "GitHub callback failed",
      };
      toast.error(errorMessages[error] || "Failed to connect GitHub App", {
        description: "Try again, or contact support if it keeps happening.",
      });
      leave();
    }
  }, [basePath, router, searchParams]);

  // This component doesn't render anything visible
  return null;
}
