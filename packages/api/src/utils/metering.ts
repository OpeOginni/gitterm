import { db, and, eq, inArray, isNull, sql } from "@gitterm/db";
import { usageSession, workspace, type SessionStopSource } from "@gitterm/db/schema/workspace";
import { shouldMeterUsage } from "../config/features";
import { getIdleTimeoutMinutes } from "../service/config/system-config";

/**
 * Usage metering: records when each cloud workspace runs. Billing derives
 * quotas from these sessions; self-hosted deployments can keep them for
 * visibility (ENABLE_USAGE_METERING).
 */

/**
 * Get the configured idle timeout in minutes (from database)
 */
export async function getConfiguredIdleTimeout(): Promise<number> {
  return getIdleTimeoutMinutes();
}

/**
 * Create a new usage session when workspace starts
 * Skipped if usage metering is disabled
 */
export async function createUsageSession(
  workspaceId: string,
  userId: string,
  executor: Pick<typeof db, "insert"> = db,
): Promise<string | null> {
  // Skip if metering is disabled
  if (!shouldMeterUsage()) {
    return null;
  }

  const [session] = await executor
    .insert(usageSession)
    .values({
      workspaceId,
      userId,
      startedAt: new Date(),
    })
    .returning();

  return session!.id;
}

/**
 * Ensure a running workspace has an open usage session without duplicating one an in-flight
 * restart already opened. Skipped if usage metering is disabled.
 */
export async function ensureOpenUsageSession(
  workspaceId: string,
  userId: string,
  startedAt?: Date,
  executor?: Pick<typeof db, "select" | "insert">,
): Promise<string | null> {
  if (!shouldMeterUsage()) {
    return null;
  }
  const now = new Date();
  const effectiveStart = startedAt && startedAt.getTime() < now.getTime() ? startedAt : now;
  const run = async (tx: Pick<typeof db, "select" | "insert">) => {
    const [ws] = await tx
      .select({
        id: workspace.id,
        status: workspace.status,
        providerConnectionId: workspace.providerConnectionId,
      })
      .from(workspace)
      .where(eq(workspace.id, workspaceId))
      .for("update");
    if (!ws || ws.status === "paused" || ws.status === "terminated") return null;
    // The user's own compute account bills them directly; GitTerm meters nothing.
    if (ws.providerConnectionId) return null;
    const [existing] = await tx
      .select({ id: usageSession.id })
      .from(usageSession)
      .where(and(eq(usageSession.workspaceId, workspaceId), isNull(usageSession.stoppedAt)))
      .limit(1);
    if (existing) return existing.id;
    const [session] = await tx
      .insert(usageSession)
      .values({ workspaceId, userId, startedAt: effectiveStart })
      .returning({ id: usageSession.id });
    return session!.id;
  };
  return executor ? run(executor) : db.transaction(run);
}

/**
 * Close every open usage session of a workspace. A workspace has at most one,
 * but an orphan left by an earlier path must not keep billing either.
 * Closing is never skipped: it only ends sessions that already exist.
 */
export async function closeUsageSession(
  workspaceId: string,
  stopSource: SessionStopSource,
): Promise<{ durationMinutes: number }> {
  const [closed] = await closeOpenUsageSessions([workspaceId], stopSource);
  return { durationMinutes: closed?.durationMinutes ?? 0 };
}

/**
 * Close the open sessions of these workspaces; returns what was closed.
 * When `stoppedAt` is supplied (e.g. a provider lifecycle event's timestamp), it is clamped
 * to `[startedAt, now]` so delayed deliveries never bill past when the machine stopped.
 */
export async function closeOpenUsageSessions(
  workspaceIds: string[],
  stopSource: SessionStopSource,
  stoppedAt?: Date,
): Promise<Array<{ workspaceId: string; durationMinutes: number }>> {
  if (workspaceIds.length === 0) return [];
  const now = new Date();
  const effective = stoppedAt && stoppedAt.getTime() < now.getTime() ? stoppedAt : now;
  const clampedStop = sql`greatest(${usageSession.startedAt}, ${effective.toISOString()}::timestamp)`;
  const closed = await db
    .update(usageSession)
    .set({
      stoppedAt: clampedStop,
      durationMinutes: sql`greatest(1, ceil(extract(epoch from (${clampedStop} - ${usageSession.startedAt})) / 60))::int`,
      stopSource,
    })
    .where(and(inArray(usageSession.workspaceId, workspaceIds), isNull(usageSession.stoppedAt)))
    .returning({
      workspaceId: usageSession.workspaceId,
      durationMinutes: usageSession.durationMinutes,
    });
  return closed.map((row) => ({
    workspaceId: row.workspaceId,
    durationMinutes: row.durationMinutes ?? 0,
  }));
}

/**
 * Close open sessions whose workspace is no longer running, ending them when the
 * workspace stopped. Repairs sessions a status change forgot to close.
 */
export async function closeOrphanedUsageSessions(): Promise<number> {
  const result = await db.execute(sql`
    update ${usageSession} s
    set stopped_at = greatest(s.started_at, least(
          now() at time zone 'utc',
          coalesce(w.terminated_at, w.paused_at, w.updated_at))),
        duration_minutes = greatest(1, ceil(extract(epoch from (greatest(s.started_at, least(
          now() at time zone 'utc',
          coalesce(w.terminated_at, w.paused_at, w.updated_at))) - s.started_at)) / 60))::int,
        stop_source = 'provider_auto'
    from ${workspace} w
    where w.id = s.workspace_id
      and s.stopped_at is null
      and w.status not in ('running', 'pending')`);
  return result.rowCount ?? 0;
}
