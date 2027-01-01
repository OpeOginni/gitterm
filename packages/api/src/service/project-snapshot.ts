import { TRPCError } from "@trpc/server";
import { SandboxProviderError } from "@gitterm/agent-runtime/sandbox/types";
import { SANDBOX_PROVIDER_PROFILES } from "@gitterm/agent-runtime/sandbox/types";
import { and, db, desc, eq, gt, isNotNull, isNull, lte, or, sql } from "@gitterm/db";
import { agentType, cloudProvider, image } from "@gitterm/db/schema/cloud";
import { sandboxSnapshot, workspace } from "@gitterm/db/schema/workspace";
import { PROJECT_SNAPSHOT_PROVIDERS, type ProjectSnapshotProvider } from "../providers/compute";
import { getProviderByCloudProviderId } from "../providers";
import { PREPARE_PROJECT_SNAPSHOT_COMMAND, SCRUBBED_AGENTS } from "../providers/project-snapshot";
import { managedSandboxTransport, parseSandboxHandle } from "./sandbox-transport";

/** A save that never finished stops counting against the plan limit after this long. */
const SNAPSHOT_SAVE_WINDOW_MS = 60 * 60_000;

type WorkspaceRow = typeof workspace.$inferSelect;
type SnapshotRow = typeof sandboxSnapshot.$inferSelect;

/** The provider as one whose workspaces can be kept as project snapshots, or null. */
export function projectSnapshotProvider(providerKey: string): ProjectSnapshotProvider | null {
  return (
    PROJECT_SNAPSHOT_PROVIDERS.find(
      (key) =>
        key === providerKey && SANDBOX_PROVIDER_PROFILES[key].capabilities.snapshots !== "none",
    ) ?? null
  );
}

/**
 * The provider's own id of the machine behind a workspace's stored handle. Most providers
 * store it bare; Boat stores a JSON handle and Gitterm a `sandbox:` one.
 */
export function workspaceMachineId(externalInstanceId: string): string {
  const handle = parseSandboxHandle(externalInstanceId);
  if (handle) return handle.id;
  try {
    const parsed = JSON.parse(externalInstanceId) as { boxId?: unknown };
    if (typeof parsed.boxId === "string") return parsed.boxId;
  } catch {
    /* A bare id. */
  }
  return externalInstanceId;
}

/**
 * Whether a workspace's agent is one whose credentials and conversations the snapshot's scrub
 * removes. Other agents' workspaces are not saved.
 */
async function agentIsScrubbed(row: WorkspaceRow): Promise<boolean> {
  if (!row.imageId) return false;
  const [agent] = await db
    .select({ provisionerKey: agentType.provisionerKey })
    .from(image)
    .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
    .where(eq(image.id, row.imageId));
  return Boolean(agent && SCRUBBED_AGENTS.has(agent.provisionerKey));
}

/** Snapshots in the user's own compute account and in the deployment's never mix. */
const sameAccount = (providerConnectionId: string | null | undefined) =>
  providerConnectionId
    ? eq(sandboxSnapshot.providerConnectionId, providerConnectionId)
    : isNull(sandboxSnapshot.providerConnectionId);

const sameProject = (
  userId: string,
  repositoryUrl: string,
  cloudProviderId: string,
  providerConnectionId: string | null | undefined,
) =>
  and(
    eq(sandboxSnapshot.userId, userId),
    eq(sandboxSnapshot.repositoryUrl, repositoryUrl),
    eq(sandboxSnapshot.cloudProviderId, cloudProviderId),
    sameAccount(providerConnectionId),
  );

/**
 * The user's saved snapshot for a repository on a provider. With `imageId`, only one saved
 * from a workspace on that image: a snapshot holds the agent the image installed.
 */
export async function findProjectSnapshot(input: {
  userId: string;
  repositoryUrl: string;
  cloudProviderId: string;
  /** The user's compute account the workspace runs on; unset for the deployment's. */
  providerConnectionId?: string | null;
  imageId?: string;
}): Promise<SnapshotRow | undefined> {
  const [row] = await db
    .select()
    .from(sandboxSnapshot)
    .where(
      and(
        sameProject(
          input.userId,
          input.repositoryUrl,
          input.cloudProviderId,
          input.providerConnectionId,
        ),
        isNotNull(sandboxSnapshot.externalSnapshotId),
        input.imageId ? eq(sandboxSnapshot.imageId, input.imageId) : undefined,
      ),
    )
    .orderBy(desc(sandboxSnapshot.createdAt))
    .limit(1);
  return row;
}

export type ProjectSnapshotStatus = {
  /** Whether this workspace can be kept as its repository's snapshot right now. */
  available: boolean;
  /** Why not, when it cannot. */
  reason?: "provider" | "agent" | "plan" | "repository" | "not_running";
  /** The snapshot already saved for this repository on this provider. */
  existing: { id: string; createdAt: string } | null;
};

/** Whether a workspace can be kept as its repository's snapshot, and what it would replace. */
export async function projectSnapshotStatus(
  row: WorkspaceRow,
  providerKey: string,
  maxSnapshots: number | null,
): Promise<ProjectSnapshotStatus> {
  const existing =
    row.userId && row.repositoryUrl && row.cloudProviderId
      ? await findProjectSnapshot({
          userId: row.userId,
          repositoryUrl: row.repositoryUrl,
          cloudProviderId: row.cloudProviderId,
          providerConnectionId: row.providerConnectionId,
        })
      : undefined;
  const reason = !projectSnapshotProvider(providerKey)
    ? "provider"
    : !(await agentIsScrubbed(row))
      ? "agent"
      : !row.repositoryUrl
        ? "repository"
        : // GitTerm's plan limits cover only snapshots in its own provider accounts.
          !row.providerConnectionId && maxSnapshots === 0
          ? "plan"
          : row.status !== "running" || !row.externalInstanceId
            ? "not_running"
            : undefined;
  return {
    available: !reason,
    ...(reason ? { reason } : {}),
    existing: existing ? { id: existing.id, createdAt: existing.createdAt.toISOString() } : null,
  };
}

/**
 * Adds the row of a snapshot about to be saved. With a plan limit, the user's snapshots are
 * counted under a per-user lock first, so parallel saves can't pass it.
 */
export async function reserveSnapshot(
  values: typeof sandboxSnapshot.$inferInsert & { userId: string },
  limit: number | null,
): Promise<SnapshotRow> {
  const { userId, repositoryUrl, cloudProviderId } = values;
  return db.transaction(async (tx) => {
    if (limit !== null) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`snapshot-quota:${userId}`}))`);
      const [{ count }] = (await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(sandboxSnapshot)
        .where(
          and(
            eq(sandboxSnapshot.userId, userId),
            isNull(sandboxSnapshot.providerConnectionId),
            or(
              isNotNull(sandboxSnapshot.externalSnapshotId),
              gt(sandboxSnapshot.createdAt, new Date(Date.now() - SNAPSHOT_SAVE_WINDOW_MS)),
            ),
            // The project snapshot this save replaces does not take a second slot.
            repositoryUrl
              ? sql`not (${sandboxSnapshot.repositoryUrl} is not distinct from ${repositoryUrl} and ${sandboxSnapshot.cloudProviderId} = ${cloudProviderId})`
              : undefined,
          ),
        )) as [{ count: number }];
      if (count >= limit)
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `You've reached your plan limit of ${limit} snapshots. Delete one first.`,
        });
    }
    const [created] = await tx.insert(sandboxSnapshot).values(values).returning();
    return created!;
  });
}

/**
 * Keeps a running workspace's disk as the snapshot for its repository, replacing the one
 * saved before, and returns the one kept. The workspace is prepared first: its agent is
 * stopped and its credentials and conversations are removed, so the caller must delete the
 * workspace afterwards.
 */
export async function saveProjectSnapshot(
  row: WorkspaceRow,
  providerKey: string,
  maxSnapshots: number | null,
): Promise<SnapshotRow> {
  const provider = projectSnapshotProvider(providerKey);
  const refuse = (message: string) => new TRPCError({ code: "PRECONDITION_FAILED", message });
  if (!provider) throw refuse(`${providerKey} workspaces can't be saved as a snapshot.`);
  if (!(await agentIsScrubbed(row)))
    throw refuse("Only OpenCode, T3 Code and Pi workspaces can be saved as a project snapshot.");
  if (!row.userId || !row.repositoryUrl || !row.cloudProviderId)
    throw refuse("Only a workspace with a repository can be saved as a project snapshot.");
  if (row.status !== "running" || !row.externalInstanceId)
    throw refuse("Only a running workspace can be saved as a snapshot.");
  // GitTerm's plan limits cover only snapshots in its own provider accounts.
  const limit = row.providerConnectionId ? null : maxSnapshots;
  if (limit === 0)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Your plan doesn't include snapshots. Upgrade to save them.",
    });
  const { userId, repositoryUrl, cloudProviderId, providerConnectionId } = row;
  const project = sameProject(userId, repositoryUrl, cloudProviderId, providerConnectionId);

  const pending = await reserveSnapshot(
    {
      userId,
      cloudProviderId,
      machineProfileId: row.machineProfileId,
      label: repositoryUrl.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, ""),
      repositoryUrl,
      imageId: row.imageId,
      providerConnectionId,
    },
    limit,
  );

  let external: string;
  try {
    // Credentials and conversations must not be kept in a snapshot, so a workspace that
    // cannot be prepared is not saved.
    const compute = await getProviderByCloudProviderId(providerKey, cloudProviderId);
    if (!compute.execCommand) throw refuse(`${providerKey} workspaces can't be prepared.`);
    const prepared = await compute.execCommand(
      row.externalInstanceId,
      PREPARE_PROJECT_SNAPSHOT_COMMAND,
    );
    if (prepared.exitCode !== 0)
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message:
          "The workspace's credentials and conversations could not be removed, so no snapshot was saved.",
      });
    const transport = await managedSandboxTransport(
      provider,
      cloudProviderId,
      providerConnectionId,
    );
    if (!transport.snapshots) throw refuse(`${providerKey} workspaces can't be saved.`);
    external = await transport.snapshots.create(
      workspaceMachineId(row.externalInstanceId),
      `gitterm-${pending.id}`,
    );
  } catch (error) {
    await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.id, pending.id));
    if (error instanceof SandboxProviderError)
      throw new TRPCError({ code: "BAD_GATEWAY", message: error.message });
    throw error;
  }
  await db
    .update(sandboxSnapshot)
    .set({ externalSnapshotId: external })
    .where(eq(sandboxSnapshot.id, pending.id));

  // One per repository and provider: the newest stays, whichever save finishes last, so saves
  // at the same time agree on it. One still being saved is left alone. A provider that refuses
  // keeps its row, so the snapshot stays listed and can be deleted by hand.
  const [kept, ...older] = await db
    .select()
    .from(sandboxSnapshot)
    .where(
      and(
        project,
        or(
          isNotNull(sandboxSnapshot.externalSnapshotId),
          lte(sandboxSnapshot.createdAt, new Date(Date.now() - SNAPSHOT_SAVE_WINDOW_MS)),
        ),
      ),
    )
    .orderBy(desc(sandboxSnapshot.createdAt), desc(sandboxSnapshot.id));
  for (const stale of older) {
    try {
      if (stale.externalSnapshotId) {
        const transport = await managedSandboxTransport(
          provider,
          cloudProviderId,
          providerConnectionId,
        );
        await transport.snapshots?.delete(stale.externalSnapshotId);
      }
      await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.id, stale.id));
    } catch (error) {
      console.error("Could not delete a replaced project snapshot", stale.id, error);
    }
  }
  return kept!;
}

/** The provider key of a workspace's cloud provider. */
export async function workspaceProviderKey(row: WorkspaceRow): Promise<string | undefined> {
  if (!row.cloudProviderId) return undefined;
  const [provider] = await db
    .select({ providerKey: cloudProvider.providerKey })
    .from(cloudProvider)
    .where(eq(cloudProvider.id, row.cloudProviderId));
  return provider?.providerKey;
}
