"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Route } from "next";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@gitterm/api/routers/index";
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
import { Switch } from "@/components/ui/switch";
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

type ComputeAccount = inferRouterOutputs<AppRouter>["computeAccounts"]["list"][number];

/**
 * A provider row. `account` set: the user's own account on it (Your accounts); otherwise the
 * deployment's own credentials (Managed). Boat on GitTerm Cloud can be both, so it gets a row in
 * each section.
 */
type ProviderItem = {
  key: string;
  cloudProvider: CloudProvider | null;
  account: ComputeAccount | null;
};

/**
 * Whether the row is where the provider's new workspaces run: a connected account always takes
 * them (the server binds them to it), so the Managed row is only the place while there is none.
 */
const takesNewWorkspaces = (item: ProviderItem) =>
  item.account ? item.account.connection !== null : !item.cloudProvider?.account;

/** Whether new workspaces can start from this row, so it can be the default. */
const selectable = (item: ProviderItem): item is ProviderItem & { cloudProvider: CloudProvider } =>
  item.cloudProvider !== null &&
  (item.account
    ? item.account.available && item.account.connection?.status === "connected"
    : !item.cloudProvider.account);

/**
 * Compute settings: the deployment's own providers (Managed) and the ones users connect their own
 * account to (Your accounts), with the default provider and each provider's machine sizes.
 */
export function ComputeProvidersSection() {
  const { data: session } = authClient.useSession();
  const { data: providersData, isLoading: isLoadingProviders } = useQuery(
    trpc.workspace.listCloudProviders.queryOptions({ cloudOnly: true, workload: "workspace" }),
  );
  const { data: defaultData, isLoading: isLoadingDefault } = useQuery(
    trpc.user.getDefaultCloudProvider.queryOptions(),
  );
  const { data: accounts = [], isLoading: isLoadingAccounts } = useQuery(
    trpc.computeAccounts.list.queryOptions(),
  );

  const signIn = useComputeAccountSignIn();
  const [toDisconnect, setToDisconnect] = useState<ComputeAccountProvider | null>(null);

  const cloudProviders = (providersData?.cloudProviders ?? []) as CloudProvider[];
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

  // Managed: what the deployment runs on its own credentials. Boat and InstaBox count only when
  // it holds an API key for them; without one, users bring their own account.
  const managedItems: ProviderItem[] = cloudProviders
    .filter(
      (cp) =>
        accounts.find((account) => account.provider === cp.providerKey)?.gittermHosted ?? true,
    )
    .toSorted(
      (a, b) =>
        Number(b.providerKey === "gitterm") - Number(a.providerKey === "gitterm") ||
        a.name.localeCompare(b.name),
    )
    .map((cp) => ({ key: cp.id, cloudProvider: cp, account: null }));
  // Your accounts: every provider users can connect, and any connection still in place.
  const accountItems: ProviderItem[] = accounts
    .filter((account) => account.available || account.connection)
    .map((account) => ({
      key: `account:${account.provider}`,
      cloudProvider: cloudProviders.find((cp) => cp.providerKey === account.provider) ?? null,
      account,
    }));
  const items = [...managedItems, ...accountItems];

  // A default that can't start workspaces (say, a sign-in that expired) must stay replaceable.
  const selectableItems = items.filter(selectable);
  const defaultSelectable = selectableItems.some((item) => item.cloudProvider.id === selectedId);
  const canChangeDefault =
    selectableItems.length > 1 || (selectedId !== null && !defaultSelectable);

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

  const renderRows = (rows: ProviderItem[]) => (
    <Panel>
      {rows.map((item) => (
        <ProviderRow
          key={item.key}
          item={item}
          isDefault={takesNewWorkspaces(item) && item.cloudProvider?.id === selectedId}
          canSetDefault={selectable(item) && canChangeDefault}
          settingDefault={selectable(item) && item.cloudProvider.id === pendingDefaultId}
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
  item: ProviderItem;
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
  const pauseWhenIdle = useMutation(
    trpc.computeAccounts.setPauseWhenIdle.mutationOptions({
      onSuccess: (result, { provider }) =>
        queryClient.setQueryData(trpc.computeAccounts.list.queryKey(), (accounts) =>
          accounts?.map((candidate) =>
            candidate.provider === provider && candidate.connection
              ? { ...candidate, connection: { ...candidate.connection, ...result } }
              : candidate,
          ),
        ),
      onError: (error) => toast.error(error.message),
    }),
  );

  const { cloudProvider, account } = item;
  const name = account?.providerName ?? cloudProvider?.name ?? "";
  const connection = account?.connection ?? null;
  // An account row lists sizes only once connected: before that they are GitTerm's, with its prices.
  const sizes =
    account && connection?.status !== "connected" ? [] : (cloudProvider?.machineProfiles ?? []);
  const hasSizes = sizes.length > 0;
  const regionCount = cloudProvider?.regions?.length ?? 0;

  const minPriceMicros = sizes.reduce<number | null>((lowest, size) => {
    if (size.available === false || size.priceMicrosPerHour == null) return lowest;
    return lowest == null ? size.priceMicrosPerHour : Math.min(lowest, size.priceMicrosPerHour);
  }, null);

  const metaContent =
    account && !account.available && connection ? (
      <span>
        Disabled by admin. Existing workspaces keep running; disconnect once they&apos;re deleted.
      </span>
    ) : account && !connection ? (
      <span>Connect to run on your own {name} account.</span>
    ) : connection?.status === "needs_reauth" ? (
      <span>Sign in again to use your {name} account.</span>
    ) : (
      <>
        {account ? (
          <span>Billed by {name}</span>
        ) : cloudProvider?.account ? (
          <span>New workspaces use your {name} account</span>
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
          src={getIcon(account?.provider ?? cloudProvider?.providerKey ?? name)}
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
            ) : account && connection?.status === "needs_reauth" ? (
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

      {account && connection ? (
        <div className="flex items-start gap-4 border-t border-line py-3 pr-4 pl-16 sm:px-5 sm:pl-[68px]">
          <div className="min-w-0 flex-1">
            <label
              htmlFor={`pause-when-idle-${account.provider}`}
              className="text-[13px] font-medium text-fg-2"
            >
              Pause idle workspaces
            </label>
            <p
              id={`pause-when-idle-${account.provider}-description`}
              className="mt-0.5 text-[12.5px] leading-snug text-fg-3"
            >
              Stops workspaces on your account after they&apos;ve been idle; turn off to keep them
              running.
            </p>
          </div>
          <Switch
            id={`pause-when-idle-${account.provider}`}
            aria-describedby={`pause-when-idle-${account.provider}-description`}
            checked={connection.pauseWhenIdle}
            disabled={pauseWhenIdle.isPending}
            onCheckedChange={(checked) =>
              pauseWhenIdle.mutate({ provider: account.provider, pauseWhenIdle: checked })
            }
            className="mt-0.5"
          />
        </div>
      ) : null}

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
