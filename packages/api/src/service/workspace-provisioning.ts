import { randomUUID } from "node:crypto";
import { and, db, eq, inArray, isNull, ne, sql } from "@gitterm/db";
import { bot } from "@gitterm/db/schema/bot";
import { agentType, cloudProvider, image } from "@gitterm/db/schema/cloud";
import type { Entitlements } from "@gitterm/schema/billing";
import { volume, workspace, workspaceTermination } from "@gitterm/db/schema/workspace";
import { TRPCError } from "@trpc/server";

type BotIdentity = Pick<typeof bot.$inferSelect, "id" | "apiTokenId"> | null;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockBot(tx: Transaction, userId: string, identity: NonNullable<BotIdentity>) {
  const [record] = await tx
    .select()
    .from(bot)
    .where(and(eq(bot.id, identity.id), eq(bot.userId, userId)))
    .for("update");
  return record;
}

/** The agent type key of managed sandboxes; every other workspace is an agent workspace. */
export const SANDBOX_AGENT_KEY = "sandbox";

/** What a running limit counts: agent workspaces and managed sandboxes have separate limits. */
export type ComputeKind = "workspace" | "sandbox";

export type RunningLimit = { kind: ComputeKind; max: number | null };

export const runningLimit = (entitlements: Entitlements, kind: ComputeKind): RunningLimit => ({
  kind,
  max: kind === "sandbox" ? entitlements.maxRunningSandboxes : entitlements.maxRunningWorkspaces,
});

const NOUNS = { workspace: ["workspace", "workspaces"], sandbox: ["sandbox", "sandboxes"] };

const runningLimitMessage = ({ kind, max }: RunningLimit) =>
  `You have ${max} ${NOUNS[kind][max === 1 ? 0 : 1]} running, the most your plan allows at once. Pause or terminate one to start another.`;

/**
 * How many of `kind` the user has running or starting. Paused ones don't count, and neither do
 * local workspaces or those on the user's own compute account, which use none of our compute.
 */
async function countRunning(executor: typeof db | Transaction, userId: string, kind: ComputeKind) {
  const isSandbox = eq(agentType.key, SANDBOX_AGENT_KEY);
  const [row] = await executor
    .select({ n: sql<number>`count(*)::int` })
    .from(workspace)
    .innerJoin(image, eq(image.id, workspace.imageId))
    .innerJoin(agentType, eq(agentType.id, image.agentTypeId))
    .innerJoin(cloudProvider, eq(cloudProvider.id, workspace.cloudProviderId))
    .where(
      and(
        eq(workspace.userId, userId),
        inArray(workspace.status, ["pending", "running"]),
        ne(cloudProvider.providerKey, "local"),
        isNull(workspace.providerConnectionId),
        kind === "sandbox" ? isSandbox : ne(agentType.key, SANDBOX_AGENT_KEY),
      ),
    );
  return row?.n ?? 0;
}

/** Take the user's quota lock and refuse when `limit` is reached. Holds until `tx` ends. */
async function checkRunningLimit(tx: Transaction, userId: string, limit: RunningLimit) {
  if (limit.max === null) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`workspace-quota:${userId}`}))`);
  if ((await countRunning(tx, userId, limit.kind)) >= limit.max)
    throw new TRPCError({ code: "FORBIDDEN", message: runningLimitMessage(limit) });
}

/** Whether the user can start another of `kind` under their plan's running limit. */
export async function isUnderRunningLimit(userId: string, limit: RunningLimit) {
  return limit.max === null || (await countRunning(db, userId, limit.kind)) < limit.max;
}

/** A quick refusal before any provider work; `reserveWorkspace` and `startWithinLimit` decide. */
export async function assertUnderRunningLimit(userId: string, limit: RunningLimit) {
  if (!(await isUnderRunningLimit(userId, limit)))
    throw new TRPCError({ code: "FORBIDDEN", message: runningLimitMessage(limit) });
}

/**
 * Run `start` (which must commit the move from paused to pending before it returns) under the
 * user's quota lock, so concurrent resumes cannot both pass the running limit.
 */
export async function startWithinLimit<T>(
  userId: string,
  limit: RunningLimit,
  start: () => Promise<T>,
): Promise<T> {
  if (limit.max === null) return start();
  return db.transaction(async (tx) => {
    await checkRunningLimit(tx, userId, limit);
    return start();
  });
}

/**
 * Serialize reservation with deletion, without holding a DB lock during provider calls.
 * With `limit`, the plan's running limit is checked under a per-user lock in the same
 * transaction as the insert, so concurrent creates cannot both pass it.
 */
export async function reserveWorkspace(
  values: typeof workspace.$inferInsert,
  identity: BotIdentity,
  limit?: RunningLimit,
) {
  await db.transaction(async (tx) => {
    if (identity) {
      const record = await lockBot(tx, values.userId, identity);
      if (!record || record.apiTokenId !== identity.apiTokenId)
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Bot identity has been revoked" });
    }
    if (limit) await checkRunningLimit(tx, values.userId, limit);
    await tx.insert(workspace).values({ ...values, botId: identity?.id ?? null });
  });
}

/** Publish provider handles and dependent records atomically, or queue late resources for teardown. */
export async function settleWorkspaceProvisioning(
  values: Partial<typeof workspace.$inferInsert> & {
    id: string;
    userId: string;
    externalInstanceId: string;
  },
  volumeValues: typeof volume.$inferInsert | null,
  identity: BotIdentity,
  onReady?: (tx: Transaction) => Promise<void>,
  keepExistingWorkspaceOnFailure = false,
) {
  const result = await db.transaction(async (tx) => {
    const identityExists = !identity || !!(await lockBot(tx, values.userId, identity));
    const [reserved] = await tx
      .select()
      .from(workspace)
      .where(and(eq(workspace.id, values.id), eq(workspace.userId, values.userId)))
      .for("update");
    if (!reserved) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });

    let cancelled = !identityExists || reserved.status === "terminated";
    // A provider webhook may already have reported the workspace running; waiting for
    // that webhook (pending) must not undo it.
    const status =
      values.status === "pending" && reserved.status === "running" ? "running" : values.status;
    // The name is set when the workspace is reserved; the user or an agent may have renamed it since.
    const { name: _name, ...unnamed } = values;
    let [updated] = await tx
      .update(workspace)
      .set(
        cancelled
          ? {
              externalInstanceId: values.externalInstanceId,
              persistent: values.persistent ?? reserved.persistent,
              status: "terminated",
              updatedAt: new Date(),
            }
          : { ...unnamed, status },
      )
      .where(eq(workspace.id, values.id))
      .returning();
    const [persistedVolume] = volumeValues
      ? await tx.insert(volume).values(volumeValues).returning()
      : [];

    let publicationFailure: { error: unknown } | null = null;
    if (!cancelled) {
      try {
        // A savepoint rolls back partial setup/usage records without losing provider handles.
        await tx.transaction(async (publication) => {
          await onReady?.(publication);
        });
      } catch (error) {
        if (keepExistingWorkspaceOnFailure) throw error;
        publicationFailure = { error };
        cancelled = true;
        [updated] = await tx
          .update(workspace)
          .set({
            status: "terminated",
            authVersion: sql`${workspace.authVersion} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(workspace.id, values.id))
          .returning();
      }
    }
    if (cancelled) {
      // An earlier cleanup may have seen no handle yet. Requeue this new generation even then.
      await tx
        .insert(workspaceTermination)
        .values({ workspaceId: values.id })
        .onConflictDoUpdate({
          target: workspaceTermination.workspaceId,
          set: { generation: randomUUID(), createdAt: new Date() },
        });
    }
    return { cancelled, workspace: updated!, volume: persistedVolume ?? null, publicationFailure };
  });
  // The teardown job must be committed before surfacing a publication failure to the caller.
  if (result.publicationFailure) throw result.publicationFailure.error;
  return result;
}
