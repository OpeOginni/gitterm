import { and, db, eq, isNull } from "@gitterm/db";
import { workspace } from "@gitterm/db/schema/workspace";
import { workspaceRouteAccess } from "@gitterm/db/schema/workspace-route-access";
import { encryptionContext, getEncryptionService } from "./encryption";
import { invalidateAllProxyRouteAccessCache, invalidateProxyRouteAccessCache } from "./proxy-cache";
import { AGENT_PORT_LABEL } from "@gitterm/agent-runtime/sandbox/workspace";
import { managedSandboxTransport, parseSandboxHandle } from "./sandbox-transport";
import { proxyRouteHeaders } from "./proxy-route-headers";

const encryption = getEncryptionService();

type UpstreamHeaders = Record<string, string>;
type Executor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

function getRouteAccessCondition(workspaceId: string, port: number | null) {
  return port === null
    ? and(eq(workspaceRouteAccess.workspaceId, workspaceId), isNull(workspaceRouteAccess.port))
    : and(eq(workspaceRouteAccess.workspaceId, workspaceId), eq(workspaceRouteAccess.port, port));
}

function normalizeHeaders(headers: UpstreamHeaders): UpstreamHeaders {
  return Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => {
      const [key, value] = entry;
      return Boolean(key) && typeof value === "string" && value.length > 0;
    }),
  );
}

export async function upsertWorkspaceRouteAccess(
  workspaceId: string,
  port: number | null,
  headers: UpstreamHeaders,
  executor: Executor = db,
): Promise<void> {
  const invalidateRouteAccess = () =>
    port === null
      ? invalidateAllProxyRouteAccessCache(workspaceId)
      : invalidateProxyRouteAccessCache(workspaceId, port);
  const normalizedHeaders = normalizeHeaders(headers);

  if (Object.keys(normalizedHeaders).length === 0) {
    await deleteWorkspaceRouteAccess(workspaceId, port, executor);
    return;
  }

  const encryptedHeaders = encryption.encryptForRecord(
    JSON.stringify(normalizedHeaders),
    encryptionContext("workspace-route", workspaceId, String(port)),
  );
  const now = new Date();

  const [existing] = await executor
    .select({ id: workspaceRouteAccess.id })
    .from(workspaceRouteAccess)
    .where(getRouteAccessCondition(workspaceId, port))
    .limit(1);

  if (existing) {
    await executor
      .update(workspaceRouteAccess)
      .set({ encryptedHeaders, updatedAt: now })
      .where(eq(workspaceRouteAccess.id, existing.id));
    await invalidateRouteAccess();
    return;
  }

  await executor.insert(workspaceRouteAccess).values({
    workspaceId,
    port,
    encryptedHeaders,
    createdAt: now,
    updatedAt: now,
  });
  await invalidateRouteAccess();
}

export async function deleteWorkspaceRouteAccess(
  workspaceId: string,
  port: number | null,
  executor: Pick<typeof db, "delete"> = db,
): Promise<void> {
  await executor.delete(workspaceRouteAccess).where(getRouteAccessCondition(workspaceId, port));
  await (port === null
    ? invalidateAllProxyRouteAccessCache(workspaceId)
    : invalidateProxyRouteAccessCache(workspaceId, port));
}

export async function deleteAllWorkspaceRouteAccess(workspaceId: string): Promise<void> {
  await db.delete(workspaceRouteAccess).where(eq(workspaceRouteAccess.workspaceId, workspaceId));
  await invalidateAllProxyRouteAccessCache(workspaceId);
}

/**
 * A paused workspace's routes are rebuilt when it resumes. A managed sandbox keeps its
 * preview routes instead, so shared preview URLs work again once it resumes.
 */
export async function deleteRouteAccessOnPause(workspaceId: string): Promise<void> {
  const [row] = await db
    .select({ handle: workspace.externalInstanceId })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .limit(1);
  if (row && parseSandboxHandle(row.handle)) return;
  await deleteAllWorkspaceRouteAccess(workspaceId);
}

/** The stored headers for exactly this route: no fallback to the workspace's agent route. */
async function readRouteAccess(
  workspaceId: string,
  port: number | null,
): Promise<{ headers: UpstreamHeaders; updatedAt: Date } | null> {
  const [access] = await db
    .select({
      encryptedHeaders: workspaceRouteAccess.encryptedHeaders,
      updatedAt: workspaceRouteAccess.updatedAt,
    })
    .from(workspaceRouteAccess)
    .where(getRouteAccessCondition(workspaceId, port))
    .limit(1);
  if (!access) return null;
  const headers = JSON.parse(
    encryption.decryptForRecord(
      access.encryptedHeaders,
      encryptionContext("workspace-route", workspaceId, String(port)),
    ),
  ) as UpstreamHeaders;
  return { headers, updatedAt: access.updatedAt };
}

/**
 * A private InstaBox port's stored access, to reopen it without a new token: InstaBox returns a
 * port token only when it is created or rotated, and rotating closes open connections.
 */
export async function reusableInstaboxPreview(
  workspaceId: string,
  port: number,
  upstreamUrl: string | undefined,
): Promise<{ url: string; headers: UpstreamHeaders } | null> {
  if (!upstreamUrl) return null;
  const auth = (await readRouteAccess(workspaceId, port))?.headers["X-GitTerm-Boxd-Auth"];
  return auth?.startsWith("Bearer ibp_")
    ? { url: upstreamUrl, headers: { Authorization: auth } }
    : null;
}

export async function getWorkspaceRouteAccess(
  workspaceId: string,
  port?: number | null,
): Promise<UpstreamHeaders | null> {
  const access = await readRouteAccess(workspaceId, port ?? null);
  if (!access) return port == null ? null : getWorkspaceRouteAccess(workspaceId);
  const { headers } = access;
  // Blaxel and boxd credentials last 24 hours, including time spent paused. InstaBox's
  // `ibp_` port tokens never expire, and refreshing one rotates it, closing open connections.
  if (
    !(
      headers["X-Blaxel-Preview-Token"] ||
      headers["X-GitTerm-Boxd-Auth"]?.startsWith("Bearer bxdm_")
    ) ||
    Date.now() - access.updatedAt.getTime() < 23 * 60 * 60_000
  )
    return headers;
  const [row] = await db
    .select({
      handle: workspace.externalInstanceId,
      providerId: workspace.cloudProviderId,
      providerConnectionId: workspace.providerConnectionId,
    })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .limit(1);
  const handle = row && parseSandboxHandle(row.handle);
  if (!handle || !row) return null;
  const transport = await managedSandboxTransport(
    handle.provider,
    row.providerId ?? undefined,
    row.providerConnectionId,
  );
  const target = port ?? Number((await transport.info(handle.id)).labels[AGENT_PORT_LABEL]);
  const refreshed = proxyRouteHeaders((await transport.preview(handle.id, target)).headers);
  await upsertWorkspaceRouteAccess(workspaceId, port ?? null, refreshed);
  return refreshed;
}
