"use client";

import { useState } from "react";
import Image from "next/image";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, MoreHorizontal, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { queryClient, trpc } from "@/utils/trpc";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Panel, PanelRow, SectionHeading, StatusDot } from "@/components/dashboard/kit";
import { getIcon } from "@/components/dashboard/create-instance/types";
import {
  computeAccountProviderName,
  useComputeAccountSignIn,
  type ComputeAccountProvider,
} from "./use-compute-account-sign-in";

/**
 * The user's own Boat and InstaBox accounts. Hidden when the admin set up neither OAuth app, but
 * an existing connection stays listed after an admin turns it off, so the user can disconnect.
 */
export function ComputeAccountsSection() {
  const { data: accounts } = useQuery(trpc.computeAccounts.list.queryOptions());
  const signIn = useComputeAccountSignIn();
  const [toDisconnect, setToDisconnect] = useState<ComputeAccountProvider | null>(null);

  const disconnect = useMutation(
    trpc.computeAccounts.disconnect.mutationOptions({
      onSuccess: (_result, { provider }) => {
        setToDisconnect(null);
        toast.success(`${computeAccountProviderName(provider)} disconnected`);
        for (const queryKey of [
          trpc.computeAccounts.list.queryKey(),
          trpc.workspace.listCloudProviders.queryKey(),
          trpc.workspace.getWorkspaceCatalog.queryKey(),
          trpc.workspace.listWorkspaces.queryKey(),
          trpc.sandbox.providers.queryKey(),
        ])
          void queryClient.invalidateQueries({ queryKey });
      },
      onError: (error) => {
        setToDisconnect(null);
        toast.error(error.message);
      },
    }),
  );

  const shown = accounts?.filter((account) => account.available || account.connection) ?? [];
  if (shown.length === 0) return null;

  return (
    <section className="space-y-4">
      <SectionHeading
        title="Your accounts"
        description="Run on your own provider account. The provider bills you directly."
      />
      <Panel>
        {shown.map((account) => {
          const { provider, providerName, connection, available } = account;
          const connecting = signIn.pendingProvider === provider;
          const menu = connection ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0 text-fg-3"
                  aria-label={`Actions for ${providerName}`}
                >
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {available && connection.status === "connected" ? (
                  <DropdownMenuItem onClick={() => signIn.start(provider)}>
                    <RefreshCw className="size-4" />
                    Reconnect
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem variant="destructive" onClick={() => setToDisconnect(provider)}>
                  <Trash2 className="size-4" />
                  Disconnect
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null;

          return (
            <PanelRow
              key={provider}
              className="flex-col items-start gap-y-3 py-4 sm:flex-row sm:items-center"
            >
              <span className="flex min-w-0 flex-1 items-center gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-fill">
                  <Image
                    src={getIcon(provider)}
                    alt=""
                    width={18}
                    height={18}
                    className="size-[18px] object-contain"
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-medium text-fg">{providerName}</span>
                  <span className="mt-0.5 block text-[13px] leading-snug text-fg-3">
                    {available
                      ? `Workspaces on ${providerName} run in your ${providerName} account.`
                      : `Disabled by admin. Existing workspaces keep running; disconnect once they're deleted.`}
                  </span>
                </span>
              </span>
              <span className="flex w-full shrink-0 items-center justify-between gap-2 pl-12 sm:w-auto sm:justify-end sm:pl-0">
                {!connection ? (
                  <Button size="sm" disabled={connecting} onClick={() => signIn.start(provider)}>
                    {connecting ? <Loader2 className="size-3.5 animate-spin" /> : null}
                    Connect
                  </Button>
                ) : connection.status === "connected" ? (
                  <StatusDot tone="ok">
                    Connected
                    {connection.label ? (
                      <span className="font-normal text-fg-3">· {connection.label}</span>
                    ) : null}
                  </StatusDot>
                ) : !available ? (
                  <StatusDot tone="warn">Sign in again</StatusDot>
                ) : (
                  <>
                    <StatusDot tone="warn">Sign in again</StatusDot>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={connecting}
                      onClick={() => signIn.start(provider)}
                    >
                      {connecting ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="size-3.5" />
                      )}
                      Reconnect
                    </Button>
                  </>
                )}
                {menu}
              </span>
            </PanelRow>
          );
        })}
      </Panel>

      <Dialog open={toDisconnect !== null} onOpenChange={(open) => !open && setToDisconnect(null)}>
        <DialogContent className="border-line bg-settings-dialog sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>
              Disconnect {toDisconnect ? computeAccountProviderName(toDisconnect) : ""}
            </DialogTitle>
            <DialogDescription>
              GitTerm stops using this account. Delete any workspaces running on it first.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setToDisconnect(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={disconnect.isPending}
              onClick={() => toDisconnect && disconnect.mutate({ provider: toDisconnect })}
            >
              {disconnect.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Trash2 className="size-4" />
              )}
              Disconnect
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
