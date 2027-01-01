"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { Route } from "next";
import { ArrowUpRight, Box, ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { trpc } from "@/utils/trpc";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Seg } from "@/components/site/seg";
import { CreateInstanceDialog } from "@/components/dashboard/create-instance/create-instance-dialog";
import { CopyField } from "@/components/dashboard/copy-field";
import { INSTALL_SETUP } from "@/lib/site/providers";
import { formatHourlyPrice } from "@/components/dashboard/create-instance/types";
import { WorkspaceRow } from "@/components/dashboard/workspaces/workspace-row";
import { useActiveWorkspaces } from "@/components/dashboard/workspaces/use-active-workspaces";
import {
  isLive,
  isSandbox,
  machineProfileOf,
  searchText,
  type CloudProvider,
  type Workspace,
} from "@/components/dashboard/workspaces/workspace-meta";

const PAGE_SIZE = 8;

type StatusFilter = "all" | "running" | "paused";

const matchesStatus = (workspace: Workspace, filter: StatusFilter) =>
  filter === "all" || (filter === "running" ? isLive(workspace) : workspace.status === "paused");

/**
 * Workspaces (where agents work and you open them) or agent sandboxes (machines your agent or
 * code creates to run commands). Both are workspace rows underneath; each page lists one kind.
 */
export function InstanceList({ kind }: { kind: "agents" | "sandboxes" }) {
  const sandboxes = kind === "sandboxes";
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");

  const workspacesQuery = useActiveWorkspaces();
  const providersQuery = useQuery(trpc.workspace.listCloudProviders.queryOptions());
  const snapshotsQuery = useQuery(trpc.sandbox.snapshots.queryOptions());

  // The filters and search, shown while loading too so the list doesn't jump when it arrives.
  const toolbar = (counts?: Record<StatusFilter, number>, hourly = 0) => (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
      <Seg
        ariaLabel="Filter by status"
        value={filter}
        onChange={setFilter}
        fill
        className="sm:inline-flex sm:w-auto"
        options={(["all", "running", "paused"] as const).map((value) => ({
          value,
          label: (
            <span className="inline-flex items-center gap-2 sm:px-2">
              {value === "all" ? "All" : value === "running" ? "Running" : "Paused"}
              {counts && (
                <span className="text-[13px] font-normal text-fg-4 tabular-nums">
                  {counts[value]}
                </span>
              )}
            </span>
          ),
        }))}
      />
      <label className="relative flex min-w-0 items-center sm:w-72">
        <Search className="pointer-events-none absolute left-3 size-4 text-fg-4" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          disabled={!counts}
          placeholder={sandboxes ? "Search by name" : "Search name, repo or agent"}
          aria-label={sandboxes ? "Search agent sandboxes" : "Search workspaces"}
          className="h-12 w-full rounded-[14px] bg-fill pr-9 pl-9 text-[14px] text-fg shadow-[inset_0_0_0_1px_var(--line)] transition-shadow outline-none placeholder:text-fg-4 focus-visible:shadow-[inset_0_0_0_1px_var(--line-2)] disabled:opacity-100 [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            aria-label="Clear search"
            className="absolute right-2 rounded-md p-1 text-fg-4 transition-colors hover:bg-fill-2 hover:text-fg"
          >
            <X className="size-3.5" />
          </button>
        )}
      </label>
      {hourly > 0 && (
        <p className="text-[13px] text-fg-3 sm:ml-auto" title="What your running workspaces cost">
          Running cost{" "}
          <span className="font-medium text-fg tabular-nums">{formatHourlyPrice(hourly)}</span>
        </p>
      )}
    </div>
  );

  if (workspacesQuery.isLoading || providersQuery.isLoading) {
    return (
      <div className="space-y-8">
        {toolbar()}
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
          {Array.from({ length: 4 }, (_, i) => (
            <RowSkeleton key={i} />
          ))}
        </ul>
      </div>
    );
  }

  const workspaces = (workspacesQuery.data?.workspaces ?? []).filter(
    (workspace) => isSandbox(workspace) === sandboxes,
  );
  const providers = providersQuery.data?.cloudProviders ?? [];
  const providerOf = (workspace: Workspace) =>
    providers.find((provider) => provider.id === workspace.cloudProviderId);
  const snapshotLabelOf = (workspace: Workspace) =>
    snapshotsQuery.data?.find((snapshot) => snapshot.id === workspace.snapshotId)?.label;

  if (workspaces.length === 0) {
    // Keep the toolbar from the loading state so the page doesn't jump when the list arrives.
    return sandboxes ? (
      <div className="space-y-8">
        {toolbar()}
        <div className="flex flex-col items-center rounded-xl border border-line px-6 py-14 text-center">
          <span className="flex size-10 items-center justify-center rounded-lg bg-fill">
            <Box className="size-[18px] text-fg-3" />
          </span>
          <h2 className="mt-4 font-display text-[18px] font-semibold tracking-[-0.01em] text-fg">
            No agent sandboxes running
          </h2>
          <p className="mt-1.5 max-w-md text-[13.5px] leading-relaxed text-fg-3">
            Set up Gitterm for your coding agents so they can run builds, tests, and previews in
            sandboxes. You can also start sandboxes from your code with the SDK.
          </p>
          <CopyField value={INSTALL_SETUP} className="mt-5 w-full max-w-md text-left" />
          <Link
            href={"/docs/sandboxes/setup" as Route}
            className="mt-4 inline-flex items-center gap-1 text-[13px] text-fg-3 transition-colors hover:text-fg"
          >
            Sandbox setup guide
            <ArrowUpRight className="size-3.5" />
          </Link>
        </div>
      </div>
    ) : (
      <div className="grid gap-10 pt-4 md:grid-cols-2 md:gap-0 md:divide-x md:divide-line">
        <div className="flex flex-col items-start md:pr-10">
          <h2 className="font-display text-[20px] font-semibold tracking-[-0.015em] text-fg">
            Start in the cloud
          </h2>
          <p className="mt-1.5 mb-5 max-w-sm text-[14px] leading-relaxed text-fg-3">
            Pick a repo. The agent keeps going with your laptop closed.
          </p>
          <CreateInstanceDialog />
        </div>
        <div className="flex flex-col items-start md:pl-10">
          <h2 className="font-display text-[20px] font-semibold tracking-[-0.015em] text-fg">
            Connect the agent on your laptop
          </h2>
          <p className="mt-1.5 mb-5 max-w-sm text-[14px] leading-relaxed text-fg-3">
            It runs builds and tests in a sandbox, and can move a session here.
          </p>
          <CopyField value={INSTALL_SETUP} className="w-full max-w-md" />
        </div>
      </div>
    );
  }

  const counts = {
    all: workspaces.length,
    running: workspaces.filter(isLive).length,
    paused: workspaces.filter((w) => w.status === "paused").length,
  };
  const hourly = workspaces.filter(isLive).reduce((sum, workspace) => {
    // Local compute and the user's own Boat or InstaBox account aren't billed by GitTerm.
    if (workspace.hostingType !== "cloud" || workspace.computeAccount) return sum;
    return sum + (machineProfileOf(workspace, providerOf(workspace))?.priceMicrosPerHour ?? 0);
  }, 0);

  const needle = query.trim().toLowerCase();
  const shown = workspaces.filter(
    (w) => matchesStatus(w, filter) && (!needle || searchText(w).includes(needle)),
  );
  // A new search or filter starts the list on its first page.
  const listKey = `${filter}:${needle}`;

  return (
    <div className="space-y-8">
      {toolbar(counts, hourly)}

      {shown.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-line px-6 py-12 text-center">
          <p className="text-[14px] text-fg-3">Nothing matches.</p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setQuery("");
              setFilter("all");
            }}
          >
            Clear filters
          </Button>
        </div>
      ) : (
        <WorkspaceSection
          key={listKey}
          workspaces={shown}
          providerOf={providerOf}
          snapshotLabelOf={snapshotLabelOf}
        />
      )}
    </div>
  );
}

/** The header's button; the empty list has its own. */
export function NewWorkspaceButton() {
  const { data } = useActiveWorkspaces();
  return data?.workspaces.some((workspace) => !isSandbox(workspace)) ? (
    <CreateInstanceDialog />
  ) : null;
}

/** A workspace row's shape: icon, name and details, then status, main button and chevron. */
function RowSkeleton() {
  return (
    <li className="flex items-center gap-x-5 px-4 py-3.5 sm:px-5">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <Skeleton className="size-9 shrink-0 rounded-lg bg-fill-2" />
        <div className="min-w-0 flex-1">
          <div className="flex h-5 items-center">
            <Skeleton className="h-3.5 w-40 max-w-full bg-fill-2" />
          </div>
          <div className="mt-1 flex h-[18px] items-center">
            <Skeleton className="h-3 w-64 max-w-full bg-fill-2" />
          </div>
        </div>
      </div>
      <div className="hidden shrink-0 items-center gap-2 sm:flex">
        <div className="mr-3 w-[156px] space-y-2">
          <Skeleton className="h-3.5 w-16 bg-fill-2" />
          <Skeleton className="h-3 w-28 bg-fill-2" />
        </div>
        <Skeleton className="h-8 w-[148px] rounded-lg bg-fill-2" />
        <div className="size-8" />
      </div>
    </li>
  );
}

function WorkspaceSection({
  workspaces,
  providerOf,
  snapshotLabelOf,
}: {
  workspaces: Workspace[];
  providerOf: (workspace: Workspace) => CloudProvider | undefined;
  snapshotLabelOf: (workspace: Workspace) => string | undefined;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(workspaces.length / PAGE_SIZE);
  const current = Math.min(page, pages - 1);
  const start = current * PAGE_SIZE;
  const visible = workspaces.slice(start, start + PAGE_SIZE);

  return (
    <section className="space-y-4">
      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
        {visible.map((workspace) => (
          <WorkspaceRow
            key={workspace.id}
            workspace={workspace}
            provider={providerOf(workspace)}
            snapshotLabel={snapshotLabelOf(workspace)}
          />
        ))}
      </ul>
      {pages > 1 && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] text-fg-3 tabular-nums">
            {start + 1} to {start + visible.length} of {workspaces.length}
          </p>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPage(current - 1)}
              disabled={current === 0}
            >
              <ChevronLeft className="size-4" />
              Previous
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPage(current + 1)}
              disabled={current >= pages - 1}
            >
              Next
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
