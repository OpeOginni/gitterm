"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Route } from "next";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  ChevronDown,
  CircleHelp,
  Cloud,
  Loader2,
  MapPin,
  MoreHorizontal,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { queryClient, trpc } from "@/utils/trpc";
import { authClient } from "@/lib/auth-client";
import { cn } from "@/lib/utils";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SettingsEmpty } from "@/components/dashboard/settings/settings-page";
import { Panel, PanelRow, SectionHeading, StatusDot } from "@/components/dashboard/kit";
import {
  formatHourlyPrice,
  formatMachineSize,
  getIcon,
  hasMacLease,
  type CloudProvider,
} from "@/components/dashboard/create-instance/types";
import {
  computeAccountProviderName,
  useComputeAccountSignIn,
  type ComputeAccountProvider,
} from "./use-compute-account-sign-in";

type ComputeAccountEntry = {
  provider: ComputeAccountProvider;
  providerName: string;
  available: boolean;
  gittermHosted: boolean;
  connection: {
    status: "connected" | "needs_reauth";
    label: string | null;
  } | null;
};

type UnifiedProviderItem = {
  key: string;
  name: string;
  iconName: string;
  cloudProvider: CloudProvider | null;
  account: ComputeAccountEntry | null;
};

/**
 * Unified compute providers list: each provider appears once with default selection,
 * optional OAuth account controls, and an expandable machine-sizes table.
 */
export function ComputeProvidersSection() {
  const { data: session } = authClient.useSession();
  const { data: providersData, isLoading: isLoadingProviders } = useQuery(
    trpc.workspace.listCloudProviders.queryOptions({ cloudOnly: true, workload: "workspace" }),
  );
  const { data: defaultData, isLoading: isLoadingDefault } = useQuery(
    trpc.user.getDefaultCloudProvider.queryOptions(),
  );
  const { data: accountsData, isLoading: isLoadingAccounts } = useQuery(
    trpc.computeAccounts.list.queryOptions(),
  );

  const signIn = useComputeAccountSignIn();
  const [toDisconnect, setToDisconnect] = useState<ComputeAccountProvider | null>(null);

  const cloudProviders = (providersData?.cloudProviders ?? []) as CloudProvider[];
  const accounts = (accountsData ?? []) as ComputeAccountEntry[];
  const selectedId = defaultData?.cloudProviderId ?? null;

  const setDefaultMutation = useMutation(
    trpc.user.setDefaultCloudProvider.mutationOptions({
      onMutate: async ({ cloudProviderId }) => {
        const queryKey = trpc.user.getDefaultCloudProvider.queryKey();
        await queryClient.cancelQueries({ queryKey });
        const previous = queryClient.getQueryData(queryKey);
        queryClient.setQueryData(queryKey, { cloudProviderId });
        return { previous, queryKey };
      },
      onError: (error, _vars, context) => {
        if (context) {
          queryClient.setQueryData(context.queryKey, context.previous);
        }
        toast.error(error.message);
      },
      onSuccess: (result) => {
        const provider = cloudProviders.find((p) => p.id === result.cloudProviderId);
        toast.success(`Default provider set to ${provider?.name ?? "selection"}`);
      },
      onSettled: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.user.getDefaultCloudProvider.queryKey(),
        });
      },
    }),
  );

  const disconnectMutation = useMutation(
    trpc.computeAccounts.disconnect.mutationOptions({
      onSuccess: (result, { provider }) => {
        setToDisconnect(null);
        toast.success(`${computeAccountProviderName(provider)} disconnected`, {
          description: result.message,
        });
        for (const queryKey of [
          trpc.computeAccounts.list.queryKey(),
          trpc.workspace.listCloudProviders.queryKey(),
          trpc.workspace.getWorkspaceCatalog.queryKey(),
          trpc.workspace.listWorkspaces.queryKey(),
          trpc.sandbox.providers.queryKey(),
          trpc.user.getDefaultCloudProvider.queryKey(),
        ]) {
          void queryClient.invalidateQueries({ queryKey });
        }
      },
      onError: (error) => {
        setToDisconnect(null);
        toast.error(error.message);
      },
    }),
  );

  const accountsByProvider = new Map<string, ComputeAccountEntry>(
    accounts.map((account) => [account.provider, account]),
  );
  const matchedAccountKeys = new Set<string>();

  const items: UnifiedProviderItem[] = [];
  for (const cp of cloudProviders) {
    const account = accountsByProvider.get(cp.providerKey) ?? null;
    if (account) matchedAccountKeys.add(account.provider);
    items.push({
      key: cp.id,
      name: cp.name,
      iconName: cp.providerKey || cp.name,
      cloudProvider: cp,
      account: account && (account.available || account.connection) ? account : null,
    });
  }

  for (const account of accounts) {
    if (matchedAccountKeys.has(account.provider)) continue;
    if (!account.available && !account.connection) continue;
    items.push({
      key: `account:${account.provider}`,
      name: account.providerName,
      iconName: account.provider,
      cloudProvider: null,
      account,
    });
  }

  const managedItems = items
    .filter((item) => item.account === null)
    .toSorted((a, b) => {
      const aGitterm = a.cloudProvider?.providerKey === "gitterm" ? 0 : 1;
      const bGitterm = b.cloudProvider?.providerKey === "gitterm" ? 0 : 1;
      if (aGitterm !== bGitterm) return aGitterm - bGitterm;
      return a.name.localeCompare(b.name);
    });
  const accountItems = items.filter((item) => item.account !== null);

  const selectableCount = items.filter(
    (item) =>
      item.cloudProvider !== null &&
      item.cloudProvider.account?.status !== "needs_reauth" &&
      item.account?.connection?.status !== "needs_reauth",
  ).length;

  const hasManagedPrices = managedItems.some((item) =>
    item.cloudProvider?.machineProfiles?.some((size) => size.priceMicrosPerHour != null),
  );

  const pendingDefaultId = setDefaultMutation.isPending
    ? setDefaultMutation.variables?.cloudProviderId
    : undefined;

  const handleSelectDefault = (id: string) => {
    if (id === selectedId) return;
    setDefaultMutation.mutate({ cloudProviderId: id });
  };

  const isLoading = isLoadingProviders || isLoadingDefault || isLoadingAccounts;

  const renderRows = (rows: UnifiedProviderItem[]) => (
    <Panel>
      {rows.map((item) => (
        <ProviderRow
          key={item.key}
          item={item}
          isDefault={item.cloudProvider !== null && item.cloudProvider.id === selectedId}
          canSetDefault={
            item.cloudProvider !== null &&
            selectableCount > 1 &&
            item.cloudProvider.account?.status !== "needs_reauth" &&
            item.account?.connection?.status !== "needs_reauth" &&
            (item.account === null || item.account.available || item.account.gittermHosted)
          }
          settingDefault={item.cloudProvider !== null && item.cloudProvider.id === pendingDefaultId}
          defaultDisabled={setDefaultMutation.isPending}
          connecting={item.account !== null && signIn.pendingProvider === item.account.provider}
          onSetDefault={() => item.cloudProvider && handleSelectDefault(item.cloudProvider.id)}
          onConnect={() => item.account && signIn.start(item.account.provider)}
          onDisconnect={() => item.account && setToDisconnect(item.account.provider)}
        />
      ))}
    </Panel>
  );

  return (
    <>
      {isLoading ? (
        <section className="space-y-4">
          <SectionHeading title="Managed" description="Billed through your GitTerm plan." />
          <Panel>
            {[0, 1, 2].map((index) => (
              <ProviderRowSkeleton key={index} />
            ))}
          </Panel>
        </section>
      ) : items.length === 0 ? (
        <section className="space-y-4">
          <SectionHeading title="Managed" />
          <div className="flex flex-col gap-3 rounded-xl border border-line px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <SettingsEmpty
              icon={<Cloud />}
              title="No cloud providers yet"
              description="Your admin turns providers on. Until then, workspaces can't start in the cloud."
            />
            {session?.user.role === "admin" && (
              <Link
                href={"/admin/providers" as Route}
                className="inline-flex shrink-0 items-center gap-1 text-[13.5px] font-medium text-primary hover:underline"
              >
                Manage providers
                <ArrowRight className="size-3.5" />
              </Link>
            )}
          </div>
        </section>
      ) : (
        <>
          {managedItems.length > 0 ? (
            <section className="space-y-4">
              <SectionHeading
                title="Managed"
                count={managedItems.length > 1 ? managedItems.length : undefined}
                description={
                  hasManagedPrices
                    ? "Billed through your GitTerm plan."
                    : "Managed by this deployment."
                }
              />
              {renderRows(managedItems)}
            </section>
          ) : null}

          {accountItems.length > 0 ? (
            <section className="space-y-4">
              <SectionHeading
                title="Your accounts"
                count={accountItems.length > 1 ? accountItems.length : undefined}
                description="Run on your own account, billed directly."
              />
              {renderRows(accountItems)}
            </section>
          ) : null}
        </>
      )}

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
              disabled={disconnectMutation.isPending}
              onClick={() => toDisconnect && disconnectMutation.mutate({ provider: toDisconnect })}
            >
              {disconnectMutation.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Trash2 className="size-4" />
              )}
              Disconnect
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ProviderRowSkeleton() {
  return (
    <PanelRow className="py-4">
      <Skeleton className="size-9 shrink-0 rounded-lg bg-fill-2" />
      <div className="min-w-0 flex-1 space-y-1.5">
        <Skeleton className="h-3.5 w-24 bg-fill-2" />
        <Skeleton className="h-3 w-48 bg-fill-2" />
      </div>
      <Skeleton className="h-8 w-24 shrink-0 rounded-md bg-fill-2" />
    </PanelRow>
  );
}

function ProviderRow({
  item,
  isDefault,
  canSetDefault,
  settingDefault,
  defaultDisabled,
  connecting,
  onSetDefault,
  onConnect,
  onDisconnect,
}: {
  item: UnifiedProviderItem;
  isDefault: boolean;
  canSetDefault: boolean;
  settingDefault: boolean;
  defaultDisabled: boolean;
  connecting: boolean;
  onSetDefault: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  const { cloudProvider, account, name, iconName } = item;
  const sizes = cloudProvider?.machineProfiles ?? [];
  const hasSizes = sizes.length > 0;
  const regionCount = cloudProvider?.regions?.length ?? 0;
  const connection = account?.connection ?? null;
  const ownAccount =
    connection?.status === "connected" || cloudProvider?.account?.status === "connected";
  const needsReauth =
    connection?.status === "needs_reauth" || cloudProvider?.account?.status === "needs_reauth";

  const minPriceMicros = ownAccount
    ? null
    : sizes.reduce<number | null>((lowest, size) => {
        if (size.available === false || size.priceMicrosPerHour == null) return lowest;
        return lowest == null ? size.priceMicrosPerHour : Math.min(lowest, size.priceMicrosPerHour);
      }, null);

  const metaContent =
    account && !account.available && connection ? (
      <span>
        Disabled by admin. Existing workspaces keep running; disconnect once they&apos;re deleted.
      </span>
    ) : !cloudProvider && account ? (
      <span>
        {needsReauth
          ? `Sign in again to use your ${name} account.`
          : `Run on your own ${name} account, billed directly.`}
      </span>
    ) : (
      <>
        {ownAccount ? (
          <span>Billed by {name}</span>
        ) : minPriceMicros != null ? (
          <span className="font-mono tabular-nums">From {formatHourlyPrice(minPriceMicros)}</span>
        ) : null}
        {hasSizes ? (
          <span>
            {sizes.length} {sizes.length === 1 ? "size" : "sizes"}
          </span>
        ) : null}
        {regionCount > 0 ? (
          <span className="inline-flex items-center gap-1">
            <MapPin className="size-3" />
            {regionCount} {regionCount === 1 ? "region" : "regions"}
          </span>
        ) : cloudProvider?.location ? (
          <span className="inline-flex items-center gap-1">
            <MapPin className="size-3" />
            {cloudProvider.location}
          </span>
        ) : null}
        {cloudProvider?.autoPersistent ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className="inline-flex cursor-help items-center gap-1"
                onClick={(event) => event.stopPropagation()}
              >
                <Sparkles className="size-3" />
                Keeps files
                <CircleHelp className="size-3" />
              </span>
            </TooltipTrigger>
            <TooltipContent
              side="top"
              className="max-w-none bg-settings-dialog px-2.5 py-1.5 text-[12.5px] whitespace-nowrap text-fg-2"
            >
              Data persists through pauses. No volume setup.
            </TooltipContent>
          </Tooltip>
        ) : null}
      </>
    );

  const identityContent = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-fill">
        <Image
          src={getIcon(iconName)}
          alt=""
          width={18}
          height={18}
          className="size-[18px] object-contain"
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="truncate text-[14px] font-medium text-fg transition-colors group-hover:text-fg-2">
            {name}
          </span>
          {isDefault ? (
            <StatusDot tone="busy" className="shrink-0">
              Default
            </StatusDot>
          ) : null}
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12.5px] leading-snug text-fg-3">
          {metaContent}
        </span>
      </span>
    </>
  );

  const accountMenu =
    account && connection ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0 text-fg-3"
            aria-label={`Actions for ${name}`}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {account.available && connection.status === "connected" ? (
            <DropdownMenuItem onClick={onConnect}>
              <RefreshCw className="size-4" />
              Reconnect
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem variant="destructive" onClick={onDisconnect}>
            <Trash2 className="size-4" />
            Disconnect
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;

  return (
    <div>
      <div className="flex flex-col items-start gap-x-4 gap-y-3 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
        {hasSizes ? (
          <button
            type="button"
            onClick={() => setExpanded((open) => !open)}
            aria-expanded={expanded}
            className="group flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:outline-none"
          >
            {identityContent}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3">{identityContent}</div>
        )}

        <div className="flex w-full shrink-0 flex-wrap items-center justify-between gap-2 pl-12 sm:w-auto sm:flex-nowrap sm:justify-end sm:pl-0">
          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            {account && !connection ? (
              <Button
                size="sm"
                variant={cloudProvider ? "secondary" : "default"}
                disabled={connecting}
                onClick={onConnect}
              >
                {connecting ? <Loader2 className="size-3.5 animate-spin" /> : null}
                Connect
              </Button>
            ) : account && connection?.status === "connected" ? (
              <StatusDot tone="ok" className="mr-1 min-w-0">
                <span className="shrink-0">Connected</span>
                {connection.label ? (
                  <span className="max-w-[160px] truncate font-normal text-fg-3">
                    · {connection.label}
                  </span>
                ) : null}
              </StatusDot>
            ) : account && needsReauth ? (
              <>
                <StatusDot tone="warn" className="mr-1 shrink-0">
                  Sign in again
                </StatusDot>
                {account.available ? (
                  <Button size="sm" variant="secondary" disabled={connecting} onClick={onConnect}>
                    {connecting ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="size-3.5" />
                    )}
                    Reconnect
                  </Button>
                ) : null}
              </>
            ) : null}

            {!isDefault && canSetDefault ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={defaultDisabled}
                onClick={onSetDefault}
              >
                {settingDefault ? <Loader2 className="size-3.5 animate-spin" /> : null}
                Set default
              </Button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {accountMenu}
            {hasSizes ? (
              <Button
                size="icon"
                variant="ghost"
                onClick={() => setExpanded((open) => !open)}
                aria-expanded={expanded}
                aria-label={expanded ? `Hide ${name} sizes` : `Show ${name} sizes`}
                title={expanded ? "Hide machine sizes" : "Show machine sizes"}
                className="size-8 shrink-0 text-fg-3"
              >
                <ChevronDown
                  className={cn("size-4 transition-transform", expanded && "rotate-180")}
                />
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {expanded && hasSizes && cloudProvider ? (
        <div className="border-t border-line bg-card px-4 py-1.5 sm:px-5 sm:pl-[68px]">
          <ul className="grid w-full grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)_auto]">
            {sizes.map((size) => {
              const unavailable = size.available === false;
              const spec = formatMachineSize(size);
              const trailing = unavailable
                ? "Not on your plan"
                : size.priceMicrosPerHour != null
                  ? formatHourlyPrice(size.priceMicrosPerHour)
                  : hasMacLease(cloudProvider, size)
                    ? "24h min lease"
                    : "";
              return (
                <li
                  key={size.id}
                  className={cn(
                    "col-span-3 grid grid-cols-subgrid items-baseline gap-x-4 border-b border-line py-2 text-[12.5px] last:border-b-0",
                    unavailable ? "text-fg-4" : "text-fg-3",
                  )}
                >
                  <span
                    className={cn("sm:whitespace-nowrap", unavailable ? "text-fg-4" : "text-fg-2")}
                  >
                    {size.name}
                  </span>
                  <span className="min-w-0 truncate">{spec ?? ""}</span>
                  <span className="text-right font-mono tabular-nums">{trailing}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
