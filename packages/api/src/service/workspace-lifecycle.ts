import type { SQL } from "drizzle-orm";
import { and, eq, inArray, isNull, lt, lte, or, sql } from "@gitterm/db";
import { workspace } from "@gitterm/db/schema/workspace";
import type { SandboxStopped } from "@gitterm/agent-runtime/sandbox/types";
import { finalizeWorkspaceAgentRuns } from "./agent-run";
import { deleteAllWorkspaceRouteAccess, deleteRouteAccessOnPause } from "./workspace-route-access";
import { updateWorkspaceStatusAndInvalidate } from "./workspace-mutations";

/**
 * Apply a provider's own pause, resume, or termination of the matching workspaces. Providers
 * retry deliveries, so a pause that predates newer activity is ignored, and a pause only
 * applies to running workspaces. A termination can't be undone, so it always applies.
 */
export async function settleProviderLifecycleEvent({
  where,
  kind,
  eventDate,
  stopped,
}: {
  where: SQL;
  kind: "paused" | "resumed" | "terminated";
  eventDate: Date;
  stopped?: SandboxStopped;
}) {
  const eventIsCurrent = sql`coalesce(${workspace.lastActiveAt}, ${workspace.startedAt}) <= ${eventDate.toISOString()}::timestamp`;
  const now = new Date();

  if (kind === "resumed") {
    // A Gitterm restart leaves some providers' workspaces pending until this event, stamped
    // when the sandbox resumed: before the restart recorded its activity, so `eventIsCurrent`
    // would drop it. A started workspace is only taken over once no operation holds it.
    return updateWorkspaceStatusAndInvalidate(
      and(
        where,
        inArray(workspace.status, ["paused", "pending"]),
        or(
          isNull(workspace.upstreamUrl),
          and(
            lte(workspace.updatedAt, eventDate),
            or(isNull(workspace.operationLeaseUntil), lt(workspace.operationLeaseUntil, now)),
          ),
        ),
      ),
      { status: "running", updatedAt: eventDate },
    );
  }

  const terminate = kind === "terminated";
  // A pause is stamped with its own time, so a newer resume delivered right after it still
  // applies; a future-dated event is clamped so clock skew can't block later updates.
  const stampedAt = eventDate > now ? now : eventDate;
  const updated = await updateWorkspaceStatusAndInvalidate(
    terminate
      ? and(where, inArray(workspace.status, ["pending", "running", "paused"]))
      : and(where, eq(workspace.status, "running"), eventIsCurrent),
    terminate
      ? { status: "terminated", terminatedAt: eventDate, externalInstanceId: "", updatedAt: now }
      : { status: "paused", pausedAt: eventDate, updatedAt: stampedAt },
    {
      stopSource:
        stopped?.reason === "oom" || stopped?.reason === "error" ? "error" : "provider_auto",
      stoppedAt: eventDate,
      stopReason: stopped?.reason ?? null,
      stopReasonDetail: stopped?.detail ?? null,
    },
  );

  await Promise.all(
    updated.map((updatedWorkspace) =>
      Promise.all([
        terminate
          ? deleteAllWorkspaceRouteAccess(updatedWorkspace.id)
          : deleteRouteAccessOnPause(updatedWorkspace.id),
        finalizeWorkspaceAgentRuns(updatedWorkspace.id, updatedWorkspace.userId),
      ]),
    ),
  );
  return updated;
}
