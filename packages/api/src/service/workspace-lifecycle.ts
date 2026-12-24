import type { SQL } from "drizzle-orm";
import { and, eq, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "@gitterm/db";
import { workspace } from "@gitterm/db/schema/workspace";
import type { SandboxStopped } from "@gitterm/agent-runtime/sandbox/types";
import { finalizeWorkspaceAgentRuns } from "./agent-run";
import { deleteAllWorkspaceRouteAccess, deleteRouteAccessOnPause } from "./workspace-route-access";
import { updateWorkspaceStatusAndInvalidate } from "./workspace-mutations";
import { ensureOpenUsageSession } from "../utils/metering";

/**
 * Matches every workspace except one whose create is still at work: `pending`, never started,
 * and its operation lease current. That create may delete a machine and continue on another
 * (a project snapshot that doesn't start), so losing a machine doesn't end the workspace; the
 * create settles the row itself. A restart has only its one machine, so its loss does count.
 */
export function notBeingCreated(now = new Date()): SQL {
  return or(
    ne(workspace.status, "pending"),
    isNotNull(workspace.upstreamUrl),
    isNotNull(workspace.pausedAt),
    isNull(workspace.operationLeaseUntil),
    lt(workspace.operationLeaseUntil, now),
  )!;
}

/**
 * Apply a provider's own pause, resume, or termination of the matching workspaces. Providers
 * retry deliveries, so a pause that predates newer activity is ignored, and a pause only
 * applies to running workspaces. A termination can't be undone, so it always applies, except
 * to a workspace still being created.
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
  // Lifecycle timestamps are clamped so future clock skew can't block later updates.
  const stampedAt = eventDate > now ? now : eventDate;

  if (kind === "resumed") {
    // A Gitterm restart leaves some providers' workspaces pending until this event, stamped
    // when the sandbox resumed: before the restart recorded its activity, so `eventIsCurrent`
    // would drop it. A started workspace is only taken over once no operation holds it.
    const stampedIso = stampedAt.toISOString();
    const eventIso = eventDate.toISOString();
    const resumed = await updateWorkspaceStatusAndInvalidate(
      and(
        where,
        or(
          // A paused workspace (including plain sandboxes without an upstreamUrl) only resumes
          // from an event at least as new as the recorded pause; otherwise a retried resume
          // could restart billing after a newer pause.
          and(
            eq(workspace.status, "paused"),
            sql`coalesce(${workspace.pausedAt}, ${workspace.updatedAt}) <= ${eventIso}::timestamp`,
            lte(workspace.updatedAt, eventDate),
            or(
              isNull(workspace.upstreamUrl),
              isNull(workspace.operationLeaseUntil),
              lt(workspace.operationLeaseUntil, now),
            ),
          ),
          and(
            eq(workspace.status, "pending"),
            // A restart keeps the recorded pause, so a resume from before it can't backdate billing.
            or(isNull(workspace.pausedAt), lte(workspace.pausedAt, eventDate)),
            or(
              isNull(workspace.upstreamUrl),
              and(
                lte(workspace.updatedAt, eventDate),
                or(isNull(workspace.operationLeaseUntil), lt(workspace.operationLeaseUntil, now)),
              ),
            ),
          ),
        ),
      ),
      {
        status: "running",
        pausedAt: null,
        // Advance activity so a retried delivery of an earlier pause cannot undo this resume.
        lastActiveAt: sql`greatest(coalesce(${workspace.lastActiveAt}, ${workspace.startedAt}, ${stampedIso}::timestamp), ${stampedIso}::timestamp)`,
        updatedAt: stampedAt,
      },
    );
    await Promise.all(
      resumed.map((updatedWorkspace) =>
        ensureOpenUsageSession(updatedWorkspace.id, updatedWorkspace.userId, stampedAt),
      ),
    );
    return resumed;
  }

  const terminate = kind === "terminated";
  const updated = await updateWorkspaceStatusAndInvalidate(
    terminate
      ? and(
          where,
          inArray(workspace.status, ["pending", "running", "paused"]),
          notBeingCreated(now),
        )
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
