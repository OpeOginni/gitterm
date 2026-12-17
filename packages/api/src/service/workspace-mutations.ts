import type { SQL } from "drizzle-orm";
import { and, db, eq, ne } from "@gitterm/db";
import {
  workspace,
  type SessionStopSource,
  type WorkspaceStopReason,
} from "@gitterm/db/schema/workspace";
import { invalidateProxyCacheForWorkspace } from "./proxy-cache";
import { closeOpenUsageSessions } from "../utils/metering";

type WorkspaceUpdate = Partial<typeof workspace.$inferInsert>;

/** Termination is terminal, including for late provider webhooks and in-flight pauses/restarts. */
function fenceTerminated(where: SQL | undefined, set: WorkspaceUpdate) {
  return set.status && set.status !== "terminated"
    ? and(where, ne(workspace.status, "terminated"))
    : where;
}

export type WorkspaceStatusUpdateResult = {
  id: string;
  status: "pending" | "running" | "paused" | "terminated";
  updatedAt: Date;
  userId: string;
  workspaceDomain: string;
  subdomain: string | null;
};

export type WorkspaceUsageCloseOptions = {
  stopSource?: SessionStopSource;
  stoppedAt?: Date;
  /** Why the provider stopped it; only stored when the workspace pauses or terminates. */
  stopReason?: WorkspaceStopReason | null;
  stopReasonDetail?: string | null;
};

/** A workspace that starts again drops its last stop reason; one that stops records it. */
function withStopReason(set: WorkspaceUpdate, options?: WorkspaceUsageCloseOptions) {
  if (set.status === "running" || set.status === "pending")
    return {
      ...set,
      stopReason: options?.stopReason ?? null,
      stopReasonDetail: options?.stopReasonDetail ?? null,
    };
  if ((set.status === "paused" || set.status === "terminated") && options?.stopReason !== undefined)
    return {
      ...set,
      stopReason: options.stopReason,
      stopReasonDetail: options.stopReasonDetail ?? null,
    };
  return set;
}

/**
 * A workspace that stops running must stop metering. Paths that close the
 * session themselves (with a specific stop source) do so first; this catches
 * every other way a workspace becomes paused or terminated.
 */
async function closeUsageIfStopped(
  workspaceIds: string[],
  set: WorkspaceUpdate,
  usageClose?: WorkspaceUsageCloseOptions,
) {
  if (set.status === "paused" || set.status === "terminated") {
    await closeOpenUsageSessions(
      workspaceIds,
      usageClose?.stopSource ?? "provider_auto",
      usageClose?.stoppedAt ?? set.terminatedAt ?? set.pausedAt ?? undefined,
    );
  }
}

async function invalidateUpdatedWorkspaces(
  workspaces: Array<{ id: string; subdomain?: string | null }>,
) {
  await Promise.all(
    workspaces.map((updatedWorkspace) =>
      invalidateProxyCacheForWorkspace({
        workspaceId: updatedWorkspace.id,
        subdomain: updatedWorkspace.subdomain,
      }),
    ),
  );
}

export async function updateWorkspaceByIdAndInvalidate(
  workspaceId: string,
  set: WorkspaceUpdate,
  subdomain?: string | null,
) {
  await db
    .update(workspace)
    .set(set)
    .where(fenceTerminated(eq(workspace.id, workspaceId), set));
  await closeUsageIfStopped([workspaceId], set);
  await invalidateProxyCacheForWorkspace({ workspaceId, subdomain });
}

export async function updateWorkspaceByIdReturningAndInvalidate(
  workspaceId: string,
  set: WorkspaceUpdate,
) {
  const updatedWorkspaces = await db
    .update(workspace)
    .set(set)
    .where(fenceTerminated(eq(workspace.id, workspaceId), set))
    .returning();

  await closeUsageIfStopped(
    updatedWorkspaces.map((row) => row.id),
    set,
  );
  await invalidateUpdatedWorkspaces(updatedWorkspaces);
  return updatedWorkspaces;
}

export async function updateWorkspaceStatusAndInvalidate(
  where: SQL | undefined,
  set: WorkspaceUpdate,
  usageClose?: WorkspaceUsageCloseOptions,
) {
  const updatedWorkspaces = await db
    .update(workspace)
    .set(withStopReason(set, usageClose))
    .where(fenceTerminated(where, set))
    .returning({
      id: workspace.id,
      status: workspace.status,
      updatedAt: workspace.updatedAt,
      userId: workspace.userId,
      workspaceDomain: workspace.domain,
      subdomain: workspace.subdomain,
    });

  await closeUsageIfStopped(
    updatedWorkspaces.map((row) => row.id),
    set,
    usageClose,
  );
  await invalidateUpdatedWorkspaces(updatedWorkspaces);
  return updatedWorkspaces satisfies WorkspaceStatusUpdateResult[];
}

export async function updateWorkspaceRoutingAndInvalidate(
  workspaceId: string,
  set: WorkspaceUpdate,
  subdomain?: string | null,
) {
  await updateWorkspaceByIdAndInvalidate(workspaceId, set, subdomain);
}

export async function invalidateWorkspaceCacheAfterMutation(
  workspaceId: string,
  subdomain?: string | null,
) {
  await invalidateProxyCacheForWorkspace({ workspaceId, subdomain });
}
