import type { SQL } from "drizzle-orm";
import { and, inArray, sql } from "@gitterm/db";
import { workspace, type SessionStopSource } from "@gitterm/db/schema/workspace";
import { closeUsageSession } from "../utils/metering";
import { finalizeWorkspaceAgentRuns } from "./agent-run";
import { deleteAllWorkspaceRouteAccess, deleteRouteAccessOnPause } from "./workspace-route-access";
import { updateWorkspaceStatusAndInvalidate } from "./workspace-mutations";

/**
 * Apply a provider's own pause or termination of the matching workspaces. Providers retry
 * deliveries, so an event that predates a resume or newer activity is ignored, and a pause
 * only applies to running workspaces.
 */
export async function settleProviderLifecycleEvent({
  where,
  action,
  eventDate,
  closeReason,
}: {
  where: SQL | undefined;
  action: "pause" | "terminate";
  eventDate: Date;
  closeReason: SessionStopSource;
}) {
  const eventIsCurrent = sql`coalesce(${workspace.lastActiveAt}, ${workspace.startedAt}) <= ${eventDate.toISOString()}::timestamp`;
  const now = new Date();
  const terminate = action === "terminate";

  const updated = await updateWorkspaceStatusAndInvalidate(
    and(
      where,
      inArray(workspace.status, terminate ? ["running", "paused"] : ["running"]),
      eventIsCurrent,
    ),
    terminate
      ? { status: "terminated", terminatedAt: eventDate, externalInstanceId: "", updatedAt: now }
      : { status: "paused", pausedAt: eventDate, updatedAt: now },
  );

  await Promise.all(
    updated.map((updatedWorkspace) =>
      Promise.all([
        closeUsageSession(updatedWorkspace.id, closeReason),
        terminate
          ? deleteAllWorkspaceRouteAccess(updatedWorkspace.id)
          : deleteRouteAccessOnPause(updatedWorkspace.id),
        finalizeWorkspaceAgentRuns(updatedWorkspace.id, updatedWorkspace.userId),
      ]),
    ),
  );
  return updated;
}
