import { db, eq } from "@gitterm/db";
import { sandboxProviderConnection } from "@gitterm/db/schema/sandbox-connection";
import { getBilling } from "../billing";
import { getIdleTimeoutMinutes } from "./config/system-config";

/**
 * Provider lease for always-on workspaces. The worker renews it every pass
 * (about every 10 minutes), so it only needs to outlast a few missed passes.
 */
export const ALWAYS_ON_LEASE_MS = 60 * 60 * 1_000;

/**
 * Whether a running workspace stays up while idle. On the user's own compute account they pay,
 * so its always-on flag or the account's "Pause idle workspaces" setting decides; on GitTerm's,
 * always-on needs the plan.
 */
export function keepsRunningWhenIdle(
  ws: { alwaysOn: boolean; providerConnectionId: string | null; pauseWhenIdle: boolean | null },
  planAllowsAlwaysOn: boolean | undefined,
): boolean {
  if (ws.providerConnectionId) return ws.alwaysOn || ws.pauseWhenIdle === false;
  return ws.alwaysOn && planAllowsAlwaysOn === true;
}

export async function getWorkspaceIdleTimeoutMs(
  userId: string,
  ws: { alwaysOn?: boolean; providerConnectionId?: string | null } = {},
): Promise<number> {
  const entitlements = await (await getBilling()).getEntitlements(userId);
  const [connection] = ws.providerConnectionId
    ? await db
        .select({ pauseWhenIdle: sandboxProviderConnection.pauseWhenIdle })
        .from(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, ws.providerConnectionId))
    : [];
  if (
    keepsRunningWhenIdle(
      {
        alwaysOn: ws.alwaysOn ?? false,
        providerConnectionId: ws.providerConnectionId ?? null,
        pauseWhenIdle: connection?.pauseWhenIdle ?? null,
      },
      entitlements.alwaysOn,
    )
  )
    return ALWAYS_ON_LEASE_MS;
  const timeoutMinutes = entitlements.idleTimeoutMinutes ?? (await getIdleTimeoutMinutes());

  return timeoutMinutes * 60 * 1_000;
}
