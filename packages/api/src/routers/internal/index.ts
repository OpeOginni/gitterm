import z from "zod";
import { internalProcedure, router } from "../../index";
import { db, eq, and, sql, lt, or, inArray, isNull } from "@gitterm/db";
import {
  workspace,
  type SessionStopSource,
  volume,
  WORKSPACE_STOP_REASONS,
  type WorkspaceStopReason,
} from "@gitterm/db/schema/workspace";
import { githubAppInstallation } from "@gitterm/db/schema/integrations";
import { agentType, cloudProvider, image, region } from "@gitterm/db/schema/cloud";
import { user } from "@gitterm/db/schema/auth";
import { TRPCError } from "@trpc/server";
import { getProviderByCloudProviderId } from "../../providers";
import { WORKSPACE_EVENTS } from "../../events/workspace";
import {
  closeOrphanedUsageSessions,
  closeUsageSession,
  getConfiguredIdleTimeout,
} from "../../utils/metering";
import { getBilling } from "../../billing";
import { sandboxProviderConnection } from "@gitterm/db/schema/sandbox-connection";
import { ALWAYS_ON_LEASE_MS, keepsRunningWhenIdle } from "../../service/workspace-timeouts";
import { renderEmail } from "../../service/email/render";
import { sendEmail } from "../../service/email/mailer";
import { BillingNoticeEmail } from "../../service/email/templates/billing-notice";
import env from "@gitterm/env/server";
import { isPausedWorkspacePastRetention } from "../../utils/workspace-retention";
import { getGitHubAppService } from "../../service/github";
import { logger } from "../../utils/logger";
import { SANDBOX_WEBHOOKS } from "@gitterm/agent-runtime/sandbox/webhooks";
import { sandboxHandle } from "../../service/sandbox-transport";
import { SANDBOX_PROVIDER_PROFILES } from "@gitterm/agent-runtime/sandbox/types";
import { getProviderConfigService } from "../../service/config/provider-config";
import { deleteAllWorkspaceRouteAccess } from "../../service/workspace-route-access";
import {
  updateWorkspaceByIdAndInvalidate,
  updateWorkspaceStatusAndInvalidate,
} from "../../service/workspace-mutations";
import { filterIdleWorkspacesByRedisActivityWith } from "../../service/workspace-activity";
import { runAwsCleanupSweep } from "../../providers/aws/reconcile";
import { finalizeWorkspaceAgentRuns } from "../../service/agent-run";
import { settleProviderLifecycleEvent } from "../../service/workspace-lifecycle";
import {
  deleteWorkspaceForUser,
  retryWorkspaceTerminations,
} from "../../service/workspace-termination";
import type { ComputeProvider } from "../../providers/compute";
import { inspectWorkspaceAgentExit } from "../../providers/sandbox-handles";
import { SANDBOX_AGENT_KEY } from "../../service/workspace-provisioning";
import { refreshStaleComputeAccountConnections } from "../../service/compute-accounts";

/** Running workspaces the status sweep checks per pass, picked at random so all are reached. */
const PROVIDER_SWEEP_BATCH = 50;
/** A workspace that started or changed this recently is still settling and reports for itself. */
const PROVIDER_SWEEP_MIN_AGE_MS = 2 * 60_000;

/**
 * A provider call on a running workspace failed. The provider may have paused or lost it on
 * its own (an idle timeout, an outage) without telling us; then every later call fails the
 * same way while the workspace stays running and metered here. Returns what the provider
 * reports so the caller can settle it, or rethrows when it's neither paused nor gone.
 */
async function providerStateAfterFailure(
  provider: ComputeProvider,
  externalId: string,
  error: unknown,
): Promise<"paused" | "terminated"> {
  const live = await provider.getStatus(externalId).catch(() => null);
  if (live?.status === "paused" || live?.status === "terminated") return live.status;
  throw error;
}

/** Record that the provider stopped a running workspace, and tell open dashboards. */
async function markPausedByProvider(ws: { id: string; userId: string; domain: string }) {
  const now = new Date();
  const [paused] = await updateWorkspaceStatusAndInvalidate(
    and(eq(workspace.id, ws.id), eq(workspace.status, "running")),
    { status: "paused", pausedAt: now, updatedAt: now },
  );
  if (paused)
    WORKSPACE_EVENTS.emitStatus({
      workspaceId: ws.id,
      status: "paused",
      updatedAt: now,
      userId: ws.userId,
      workspaceDomain: ws.domain,
    });
  return Boolean(paused);
}

const WEBHOOK_PROVIDER_NAMES = {
  e2b: "E2B",
  daytona: "Daytona",
  boat: "boat",
  instabox: "InstaBox",
} as const;

/**
 * Verify a provider's lifecycle webhook, then settle the workspaces on the sandbox it names.
 * Returns the workspaces that changed so the caller can tell open dashboards.
 */
async function settleSandboxWebhook(
  provider: keyof typeof WEBHOOK_PROVIDER_NAMES,
  rawBody: string,
  headers: Record<string, string | undefined>,
) {
  const name = WEBHOOK_PROVIDER_NAMES[provider];
  const webhooks = SANDBOX_WEBHOOKS[provider]!;
  const config = (await getProviderConfigService().getProviderConfigForUse(provider)) as
    | { webhookSecret?: string }
    | undefined;
  if (!config?.webhookSecret) {
    console.error(`${name} webhookSecret is not configured.`);
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: `${name} webhook secret is not configured.`,
    });
  }
  if (!webhooks.verify(config.webhookSecret, rawBody, headers)) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: `${name} webhook signature verification failed`,
    });
  }

  const event = webhooks.parse(rawBody);
  if (!event) return { updated: [] };
  const [providerRow] = await db
    .select({ id: cloudProvider.id })
    .from(cloudProvider)
    .where(eq(cloudProvider.providerKey, provider));
  if (!providerRow) return { updated: [] };

  const handles = (event.matchIds ?? [event.sandboxId]).flatMap((id) => [
    id,
    sandboxHandle(provider, id),
  ]);
  let match = inArray(workspace.externalInstanceId, handles);
  if (provider === "boat") {
    // Agent workspaces keep their box in a JSON handle; narrow by text, confirm by parsing.
    const candidates = await db
      .select({ id: workspace.id, externalInstanceId: workspace.externalInstanceId })
      .from(workspace)
      .where(
        and(
          eq(workspace.cloudProviderId, providerRow.id),
          sql`${workspace.externalInstanceId} like ${`%${event.sandboxId}%`}`,
        ),
      );
    const ids = candidates
      .filter((candidate) => {
        try {
          return JSON.parse(candidate.externalInstanceId).boxId === event.sandboxId;
        } catch {
          return false;
        }
      })
      .map((candidate) => candidate.id);
    if (ids.length > 0) match = or(match, inArray(workspace.id, ids))!;
  }

  // The deployment's webhooks only speak for its own account; a user's account is polled.
  const where = and(
    eq(workspace.cloudProviderId, providerRow.id),
    isNull(workspace.providerConnectionId),
    match,
  )!;
  if (event.verifyTermination) {
    // The event can't say whether the sandbox survived: only a provider that reports it gone
    // drops it, otherwise it pauses with its handle and files kept for a restart. A sandbox
    // the provider reports running has recovered, so the event is stale.
    const compute = await getProviderByCloudProviderId(provider, providerRow.id);
    const active = await db
      .select({ id: workspace.id, externalInstanceId: workspace.externalInstanceId })
      .from(workspace)
      .where(and(where, inArray(workspace.status, ["pending", "running", "paused"])));
    const settled = await Promise.all(
      active.map(async (ws) => {
        const live = await compute.getStatus(ws.externalInstanceId).catch(() => null);
        if (live?.status === "running") return [];
        return settleProviderLifecycleEvent({
          where: and(
            eq(workspace.id, ws.id),
            eq(workspace.externalInstanceId, ws.externalInstanceId),
          )!,
          kind: live?.status === "terminated" ? "terminated" : "paused",
          eventDate: event.at,
          stopped: live?.stopped ?? event.stopped,
        });
      }),
    );
    return { updated: settled.flat() };
  }

  // Providers retry deliveries; the settle guards on the event's own time.
  const updated = await settleProviderLifecycleEvent({
    where,
    kind: event.kind,
    eventDate: event.at,
    stopped: event.stopped,
  });
  return { updated };
}

const runningCloudWorkspaceColumns = {
  id: workspace.id,
  userId: workspace.userId,
  externalInstanceId: workspace.externalInstanceId,
  cloudProviderId: workspace.cloudProviderId,
  providerKey: cloudProvider.providerKey,
  providerConnectionId: workspace.providerConnectionId,
  domain: workspace.domain,
};

/**
 * Internal router for service-to-service communication
 * All procedures require X-Internal-Key header with valid INTERNAL_API_KEY
 */
export const internalRouter = router({
  // Get idle workspaces (for worker)
  getIdleWorkspaces: internalProcedure.query(async () => {
    const globalIdleTimeoutMinutes = await getConfiguredIdleTimeout();
    const now = Date.now();

    // Running workspaces are few; each owner's idle timeout is applied below.
    const runningWorkspaces = await db
      .select({
        id: workspace.id,
        externalInstanceId: workspace.externalInstanceId,
        userId: workspace.userId,
        regionId: workspace.regionId,
        cloudProviderId: workspace.cloudProviderId,
        domain: workspace.domain,
        lastActiveAt: workspace.lastActiveAt,
        alwaysOn: workspace.alwaysOn,
        providerConnectionId: workspace.providerConnectionId,
        pauseWhenIdle: sandboxProviderConnection.pauseWhenIdle,
      })
      .from(workspace)
      .leftJoin(
        sandboxProviderConnection,
        eq(workspace.providerConnectionId, sandboxProviderConnection.id),
      )
      .where(eq(workspace.status, "running"));
    const entitlements = await (
      await getBilling()
    ).getEntitlementsForUsers([...new Set(runningWorkspaces.map((ws) => ws.userId))]);
    const candidates = runningWorkspaces.filter(
      (ws) => !keepsRunningWhenIdle(ws, entitlements.get(ws.userId)?.alwaysOn),
    );
    const thresholdFor = (ws: { userId: string }): Date => {
      const timeoutMinutes =
        entitlements.get(ws.userId)?.idleTimeoutMinutes ?? globalIdleTimeoutMinutes;
      return new Date(now - timeoutMinutes * 60 * 1000);
    };

    const idleWorkspaces = await filterIdleWorkspacesByRedisActivityWith(
      candidates.filter((ws) => ws.lastActiveAt && ws.lastActiveAt < thresholdFor(ws)),
      thresholdFor,
    );

    return idleWorkspaces.map(
      ({
        lastActiveAt: _lastActiveAt,
        alwaysOn: _alwaysOn,
        providerConnectionId: _providerConnectionId,
        pauseWhenIdle: _pauseWhenIdle,
        ...idleWorkspace
      }) => idleWorkspace,
    );
  }),

  /** Renew provider leases of running workspaces that stay up while idle (for worker). */
  keepAlwaysOnWorkspacesAlive: internalProcedure.mutation(async () => {
    const workspaces = await db
      .select({
        ...runningCloudWorkspaceColumns,
        alwaysOn: workspace.alwaysOn,
        pauseWhenIdle: sandboxProviderConnection.pauseWhenIdle,
      })
      .from(workspace)
      .innerJoin(cloudProvider, eq(workspace.cloudProviderId, cloudProvider.id))
      .leftJoin(
        sandboxProviderConnection,
        eq(workspace.providerConnectionId, sandboxProviderConnection.id),
      )
      .where(
        and(
          eq(workspace.status, "running"),
          eq(workspace.hostingType, "cloud"),
          or(eq(workspace.alwaysOn, true), eq(sandboxProviderConnection.pauseWhenIdle, false)),
        ),
      );
    const entitlements = await (
      await getBilling()
    ).getEntitlementsForUsers([...new Set(workspaces.map((ws) => ws.userId))]);

    let renewed = 0;
    for (const ws of workspaces) {
      if (!keepsRunningWhenIdle(ws, entitlements.get(ws.userId)?.alwaysOn)) continue;
      try {
        const provider = await getProviderByCloudProviderId(ws.providerKey, ws.cloudProviderId);
        if (!provider.keepAliveWorkspace) continue;
        const live = await provider
          .keepAliveWorkspace(ws.externalInstanceId, ALWAYS_ON_LEASE_MS)
          .then(
            () => "running" as const,
            (error: unknown) => providerStateAfterFailure(provider, ws.externalInstanceId, error),
          );
        if (live === "running") renewed++;
        else if (live === "terminated") await deleteWorkspaceForUser(ws.userId, ws.id);
        else await markPausedByProvider(ws);
      } catch (error) {
        console.error(`[always-on] Failed to renew lease for workspace ${ws.id}`, error);
      }
    }
    return { renewed };
  }),

  /**
   * Running workspaces that stopped, or whose agent died, without anyone telling us (for
   * worker). A provider with its own sandbox timeout (the ones with keep-alive) or without
   * lifecycle events can stop a workspace on its own; this settles it with the provider's
   * reason, or its link fails and the dashboard offers no restart. An agent can also die (often
   * of OOM) while its machine runs on: those are returned for the worker to pause through
   * `pauseWorkspaceInternal`, so billing stops, the files stay, and the dashboard shows why.
   */
  settleProviderPausedWorkspaces: internalProcedure.mutation(async () => {
    const workspaces = await db
      .select({
        ...runningCloudWorkspaceColumns,
        agentKey: agentType.key,
      })
      .from(workspace)
      .innerJoin(cloudProvider, eq(workspace.cloudProviderId, cloudProvider.id))
      .innerJoin(image, eq(workspace.imageId, image.id))
      .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
      .where(
        and(
          eq(workspace.status, "running"),
          eq(workspace.hostingType, "cloud"),
          lt(workspace.updatedAt, new Date(Date.now() - PROVIDER_SWEEP_MIN_AGE_MS)),
        ),
      )
      .orderBy(sql`random()`)
      .limit(PROVIDER_SWEEP_BATCH);

    let paused = 0;
    const agentExited: Array<{
      id: string;
      stopReason: WorkspaceStopReason;
      stopReasonDetail: string | null;
    }> = [];
    const SWEEP_CONCURRENCY = 5;
    for (let i = 0; i < workspaces.length; i += SWEEP_CONCURRENCY) {
      await Promise.all(
        workspaces.slice(i, i + SWEEP_CONCURRENCY).map(async (ws) => {
          try {
            const provider = await getProviderByCloudProviderId(ws.providerKey, ws.cloudProviderId);
            // Gitterm Compute and webhook providers report their own stops, but not their timeouts.
            // A user's own account sends no webhooks to GitTerm, so it is polled.
            const reportsStops =
              ws.providerConnectionId == null &&
              (ws.providerKey === "gitterm" || ws.providerKey in SANDBOX_WEBHOOKS);
            if (!reportsStops || provider.keepAliveWorkspace) {
              const live = await provider.getStatus(ws.externalInstanceId);
              // Only a confirmed or explained stop is settled: some providers report a failed
              // lookup as gone.
              if (live.status === "paused" || (live.status === "terminated" && live.stopped)) {
                const [settled] = await settleProviderLifecycleEvent({
                  where: eq(workspace.id, ws.id),
                  kind: live.status,
                  eventDate: new Date(),
                  stopped: live.stopped,
                });
                if (settled) {
                  paused++;
                  WORKSPACE_EVENTS.emitStatus({
                    workspaceId: settled.id,
                    status: settled.status,
                    updatedAt: settled.updatedAt,
                    userId: settled.userId,
                    workspaceDomain: settled.workspaceDomain,
                  });
                }
                return;
              }
              if (live.status !== "running") return;
            }
            if (ws.agentKey === SANDBOX_AGENT_KEY) return;
            const stopped = await inspectWorkspaceAgentExit(
              ws.externalInstanceId,
              ws.cloudProviderId,
            );
            if (stopped)
              agentExited.push({
                id: ws.id,
                stopReason: stopped.reason,
                stopReasonDetail: stopped.detail ?? null,
              });
          } catch (error) {
            console.error(`[provider-status] Failed to check workspace ${ws.id}`, error);
          }
        }),
      );
    }
    return { paused, agentExited };
  }),

  /** Report usage to the payment provider and email usage alerts (for worker). */
  runBillingTasks: internalProcedure.mutation(async () => {
    // Repair sessions a status change left open before billing reads usage.
    const orphanedSessions = await closeOrphanedUsageSessions();
    if (orphanedSessions > 0) {
      console.warn(
        `[billing] Closed ${orphanedSessions} usage session(s) left open on stopped workspaces`,
      );
    }
    const notices = await (await getBilling()).runPeriodicTasks();
    // Billing records the threshold; delivery is recorded below, per attempt.
    const billingUrl = `${env.BASE_URL ?? `https://${env.BASE_DOMAIN}`}/dashboard/settings/account#billing`;
    let sent = 0;
    const billing = await getBilling();
    for (const notice of notices) {
      const delivery = (outcome: "sent" | "failed" | "skipped", reasonCode?: string) =>
        billing.recordObservation({
          type: "alert_delivery",
          noticeKey: notice.key,
          userId: notice.userId,
          outcome,
          reasonCode,
        });
      const [owner] = await db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, notice.userId));
      if (!owner) {
        await delivery("skipped", "no_recipient");
        continue;
      }
      try {
        await sendEmail({
          to: owner.email,
          ...(await renderEmail(notice.subject, BillingNoticeEmail({ ...notice, billingUrl }))),
        });
        // "sent" means the mail provider accepted it, not that the customer read it.
        await delivery("sent");
        sent++;
      } catch (error) {
        console.error(`[billing] Failed to send usage alert to user ${notice.userId}`, error);
        await delivery("failed", "email_provider_error");
      }
    }
    return { notices: notices.length, sent, orphanedSessions };
  }),

  getQuotaExceededWorkspaces: internalProcedure.query(async () => {
    const billing = await getBilling();
    if (!billing.enabled) return [];

    // Local workspaces don't use our compute, so only cloud workspaces stop.
    const runningWorkspaces = await db
      .select({
        id: workspace.id,
        externalInstanceId: workspace.externalInstanceId,
        userId: workspace.userId,
        regionId: workspace.regionId,
        cloudProviderId: workspace.cloudProviderId,
        domain: workspace.domain,
      })
      .from(workspace)
      .where(
        and(
          eq(workspace.status, "running"),
          eq(workspace.hostingType, "cloud"),
          // The user's own compute account bills them, not GitTerm credits.
          isNull(workspace.providerConnectionId),
        ),
      );
    const overAllowance = await billing.getUsersOverAllowance([
      ...new Set(runningWorkspaces.map((ws) => ws.userId)),
    ]);
    const quotaExceededWorkspaces = runningWorkspaces.filter((ws) => overAllowance.has(ws.userId));

    logger.info(`Found ${quotaExceededWorkspaces.length} workspaces with exceeded quota`, {
      action: "quota_check",
    });

    return quotaExceededWorkspaces;
  }),

  // Pause a workspace (for worker)
  pauseWorkspaceInternal: internalProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        stopSource: z.enum(["manual", "idle", "quota_exhausted", "error"]),
        /** Why it stopped, shown on the dashboard (an agent that ran out of memory). */
        stopReason: z.enum(WORKSPACE_STOP_REASONS).optional(),
        stopReasonDetail: z.string().max(1000).nullish(),
      }),
    )
    .mutation(async ({ input }) => {
      // Select only required fields to avoid schema drift issues during rolling deploys
      const [ws] = await db
        .select({
          id: workspace.id,
          externalInstanceId: workspace.externalInstanceId,
          externalRunningDeploymentId: workspace.externalRunningDeploymentId,
          userId: workspace.userId,
          cloudProviderId: workspace.cloudProviderId,
          regionId: workspace.regionId,
          domain: workspace.domain,
          machineProfileId: workspace.machineProfileId,
        })
        .from(workspace)
        .where(and(eq(workspace.id, input.workspaceId), eq(workspace.status, "running")));

      if (!ws) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace is no longer running",
        });
      }

      // Get cloud provider
      const [provider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, ws.cloudProviderId));

      if (!provider) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Cloud provider not found",
        });
      }

      // Get region

      let workspaceRegion;

      if (provider.supportsRegions && ws.regionId) {
        [workspaceRegion] = await db.select().from(region).where(eq(region.id, ws.regionId));

        if (!workspaceRegion) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Region not found",
          });
        }
      }

      // Pause via provider
      const computeProvider = await getProviderByCloudProviderId(provider.providerKey, provider.id);
      await finalizeWorkspaceAgentRuns(input.workspaceId, ws.userId);
      // Providers without pause run sandboxes only (Modal, Namespace, ComputeSDK). Those are
      // disposable: end them.
      const ephemeralGpu =
        provider.providerKey === "daytona" &&
        ws.machineProfileId &&
        (
          await db.query.machineProfile.findFirst({
            where: (p) => eq(p.id, ws.machineProfileId!),
            columns: { providerOptions: true },
          })
        )?.providerOptions.gpu;
      const cannotPause =
        ephemeralGpu ||
        (SANDBOX_PROVIDER_PROFILES as Record<string, { capabilities: { pause: string } }>)[
          provider.providerKey
        ]?.capabilities.pause === "none";
      const live = cannotPause
        ? ("terminated" as const)
        : await computeProvider
            .pauseWorkspace(
              ws.externalInstanceId,
              workspaceRegion?.externalRegionIdentifier,
              ws.externalRunningDeploymentId || undefined,
            )
            .then(
              () => "paused" as const,
              (error: unknown) =>
                providerStateAfterFailure(computeProvider, ws.externalInstanceId, error),
            );

      // Close usage session
      const { durationMinutes } = await closeUsageSession(
        input.workspaceId,
        input.stopSource as SessionStopSource,
      );
      if (live === "terminated") {
        // Gone at the provider: end it here too, and queue the provider cleanup.
        await deleteWorkspaceForUser(ws.userId, ws.id);
        return { success: true, durationMinutes };
      }
      if (input.stopSource === "quota_exhausted") {
        await (
          await getBilling()
        ).recordObservation({
          type: "workspace_paused_for_spending",
          userId: ws.userId,
          workspaceId: input.workspaceId,
        });
      }

      // Update workspace status
      const now = new Date();
      await updateWorkspaceByIdAndInvalidate(input.workspaceId, {
        status: "paused",
        pausedAt: now,
        updatedAt: now,
        stopReason: input.stopReason ?? null,
        stopReasonDetail: input.stopReason ? (input.stopReasonDetail ?? null) : null,
      });

      // Emit status event
      WORKSPACE_EVENTS.emitStatus({
        workspaceId: input.workspaceId,
        status: "paused",
        updatedAt: now,
        userId: ws.userId,
        workspaceDomain: ws.domain,
      });

      return { success: true, durationMinutes };
    }),

  terminateWorkspaceInternal: internalProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        requirePaused: z.boolean().default(false).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const [ws] = await db
        .select({
          id: workspace.id,
          externalInstanceId: workspace.externalInstanceId,
          exposedPorts: workspace.exposedPorts,
          userId: workspace.userId,
          cloudProviderId: workspace.cloudProviderId,
          regionId: workspace.regionId,
          persistent: workspace.persistent,
          domain: workspace.domain,
        })
        .from(workspace)
        .where(
          input.requirePaused
            ? and(eq(workspace.id, input.workspaceId), eq(workspace.status, "paused"))
            : eq(workspace.id, input.workspaceId),
        );

      if (!ws) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: input.requirePaused ? "Workspace is no longer paused" : "Workspace not found",
        });
      }

      // Get cloud provider
      const [provider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, ws.cloudProviderId));

      if (!provider) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Cloud provider not found",
        });
      }

      // Get region
      if (provider.supportsRegions && ws.regionId) {
        const [workspaceRegion] = await db.select().from(region).where(eq(region.id, ws.regionId));

        if (!workspaceRegion) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Region not found",
          });
        }
      }

      const [persistedVolume] = ws.persistent
        ? await db
            .select()
            .from(volume)
            .where(and(eq(volume.workspaceId, ws.id), eq(volume.userId, ws.userId)))
        : [];

      const computeProvider = await getProviderByCloudProviderId(provider.providerKey, provider.id);
      await finalizeWorkspaceAgentRuns(input.workspaceId, ws.userId);

      for (const exposedPort of Object.values(ws.exposedPorts ?? {})) {
        if (exposedPort?.externalPortDomainId) {
          await computeProvider.removeExposedPortDomain(exposedPort.externalPortDomainId);
        }
      }

      await computeProvider.terminateWorkspace(
        ws.externalInstanceId,
        persistedVolume?.externalVolumeId,
      );
      // Lifetime expiry and inactivity cleanup stop the compute, so stop metering it.
      await closeUsageSession(input.workspaceId, "provider_auto");

      if (persistedVolume) {
        await db.delete(volume).where(eq(volume.workspaceId, input.workspaceId));
      }

      // Update workspace status
      const now = new Date();
      await updateWorkspaceByIdAndInvalidate(input.workspaceId, {
        status: "terminated",
        externalInstanceId: "",
        externalRunningDeploymentId: null,
        upstreamUrl: null,
        terminatedAt: now,
        updatedAt: now,
      });

      await deleteAllWorkspaceRouteAccess(input.workspaceId);

      // Emit status event
      WORKSPACE_EVENTS.emitStatus({
        workspaceId: input.workspaceId,
        status: "terminated",
        updatedAt: now,
        userId: ws.userId,
        workspaceDomain: ws.domain,
      });

      return { success: true };
    }),

  retryWorkspaceTerminations: internalProcedure.mutation(() => retryWorkspaceTerminations()),

  /** Refreshes compute account sign-ins before their refresh tokens expire (for worker). */
  refreshSandboxConnections: internalProcedure.mutation(() =>
    refreshStaleComputeAccountConnections(),
  ),

  sweepAwsResourcesInternal: internalProcedure.mutation(async () => {
    const sweepResult = await runAwsCleanupSweep();
    return {
      success: true,
      ...sweepResult,
    };
  }),
  /** Workspaces whose caller-set autoTerminateAt has passed and are not yet terminated. */
  getAutoTerminateDueWorkspaces: internalProcedure.query(async () => {
    return db
      .select({ id: workspace.id, autoTerminateAt: workspace.autoTerminateAt })
      .from(workspace)
      .where(
        and(
          inArray(workspace.status, ["pending", "running", "paused"]),
          lt(workspace.autoTerminateAt, new Date()),
        ),
      );
  }),

  getLongTermInactiveWorkspaces: internalProcedure.query(async () => {
    const billing = await getBilling();
    // Without billing, paused workspaces are kept until their owner deletes them.
    if (!billing.enabled) return [];

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const candidates = await db
      .select({
        id: workspace.id,
        externalInstanceId: workspace.externalInstanceId,
        userId: workspace.userId,
        regionId: workspace.regionId,
        cloudProviderId: workspace.cloudProviderId,
        domain: workspace.domain,
        status: workspace.status,
        hostingType: workspace.hostingType,
        lastActiveAt: workspace.lastActiveAt,
        pausedAt: workspace.pausedAt,
      })
      .from(workspace)
      .where(
        and(
          eq(workspace.status, "paused"),
          eq(workspace.hostingType, "cloud"),
          // The user's own compute account keeps its storage on their bill, not GitTerm's.
          isNull(workspace.providerConnectionId),
        ),
      );

    // Apply each owner's retention window. A null retention keeps the workspace.
    const entitlements = await billing.getEntitlementsForUsers([
      ...new Set(candidates.map((ws) => ws.userId)),
    ]);
    return candidates.filter((ws) => {
      const retentionDays = entitlements.get(ws.userId)?.retentionDays ?? null;
      if (retentionDays === null) return false;
      return isPausedWorkspacePastRetention({
        status: ws.status,
        lastActiveAt: ws.lastActiveAt,
        pausedAt: ws.pausedAt,
        threshold: new Date(now - retentionDays * dayMs),
      });
    });
  }),

  // ============================================================================
  // LISTENER ENDPOINTS
  // These endpoints are called by the listener service to avoid direct DB access
  // ============================================================================

  processE2bWebhook: internalProcedure
    .input(z.looseObject({ rawBody: z.string() }))
    .mutation(({ input, ctx }) =>
      settleSandboxWebhook("e2b", input.rawBody, {
        "e2b-signature": ctx.e2bSignature ?? undefined,
      }),
    ),

  processDaytonaWebhook: internalProcedure
    .input(
      z.looseObject({
        rawBody: z.string(),
        webhookId: z.string(),
        webhookTimestamp: z.string(),
        webhookSignature: z.string(),
      }),
    )
    .mutation(({ input }) =>
      settleSandboxWebhook("daytona", input.rawBody, {
        "webhook-id": input.webhookId,
        "webhook-timestamp": input.webhookTimestamp,
        "webhook-signature": input.webhookSignature,
      }),
    ),

  processBoatWebhook: internalProcedure
    .input(
      z.looseObject({
        rawBody: z.string(),
        delivery: z.string(),
        timestamp: z.string(),
        signature: z.string(),
      }),
    )
    .mutation(({ input }) =>
      settleSandboxWebhook("boat", input.rawBody, {
        "x-ascii-delivery": input.delivery,
        "x-ascii-timestamp": input.timestamp,
        "x-ascii-signature": input.signature,
      }),
    ),

  processInstaboxWebhook: internalProcedure
    .input(
      z.looseObject({
        rawBody: z.string(),
        webhookId: z.string(),
        timestamp: z.string(),
        signature: z.string(),
      }),
    )
    .mutation(({ input }) =>
      settleSandboxWebhook("instabox", input.rawBody, {
        "webhook-id": input.webhookId,
        "webhook-timestamp": input.timestamp,
        "webhook-signature": input.signature,
      }),
    ),

  /**
   * Validate workspace access for SSE subscription
   * Returns workspace info if valid, throws if not found or unauthorized
   */
  validateWorkspaceAccess: internalProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        userId: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const [ws] = await db
        .select({
          id: workspace.id,
          userId: workspace.userId,
          status: workspace.status,
          updatedAt: workspace.updatedAt,
          domain: workspace.domain,
        })
        .from(workspace)
        .where(eq(workspace.id, input.workspaceId));

      if (!ws) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      if (ws.userId !== input.userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "You are not authorized to access this workspace",
        });
      }

      return {
        workspaceId: ws.id,
        status: ws.status,
        updatedAt: ws.updatedAt,
        userId: ws.userId,
        workspaceDomain: ws.domain,
      };
    }),

  /**
   * Process GitHub installation webhook
   * Called by listener when it receives a GitHub App installation webhook
   */
  processGitHubInstallationWebhook: internalProcedure
    .input(
      z.object({
        action: z.enum(["created", "deleted", "suspend", "unsuspend", "new_permissions_accepted"]),
        installationId: z.string(),
        accountLogin: z.string(),
        accountId: z.string(),
        accountType: z.string(),
      }),
    )
    .mutation(async ({ input }) => {
      logger.info("Processing GitHub installation webhook", {
        action: `github_webhook_${input.action}`,
        installationId: input.installationId,
      });

      if (input.action === "deleted") {
        // User uninstalled the GitHub App from GitHub's side
        // Clean up our database records
        const githubService = await getGitHubAppService();
        const result = await githubService.removeInstallationByInstallationId(input.installationId);

        logger.info("GitHub installation deleted via webhook", {
          action: "github_webhook_deleted",
          installationId: input.installationId,
        });

        return {
          success: true,
          action: "deleted",
          deletedInstallations: result.deletedInstallations,
          deletedIntegrations: result.deletedIntegrations,
        };
      }

      if (input.action === "suspend") {
        // App was suspended - mark as suspended in our database
        const now = new Date();

        const updatedInstallations = await db
          .update(githubAppInstallation)
          .set({
            suspended: true,
            suspendedAt: now,
            updatedAt: now,
          })
          .where(eq(githubAppInstallation.installationId, input.installationId))
          .returning();

        logger.info("GitHub installation suspended", {
          action: "github_webhook_suspend",
          installationId: input.installationId,
        });

        return {
          success: true,
          action: "suspended",
          updatedCount: updatedInstallations.length,
        };
      }

      if (input.action === "unsuspend") {
        // App was unsuspended - clear the suspended flag
        const now = new Date();

        const updatedInstallations = await db
          .update(githubAppInstallation)
          .set({
            suspended: false,
            suspendedAt: null,
            updatedAt: now,
          })
          .where(eq(githubAppInstallation.installationId, input.installationId))
          .returning();

        logger.info("GitHub installation unsuspended", {
          action: "github_webhook_unsuspend",
          installationId: input.installationId,
        });

        return {
          success: true,
          action: "unsuspended",
          updatedCount: updatedInstallations.length,
        };
      }

      // For "created" and "new_permissions_accepted", we just acknowledge
      // The user flow already handles storing installation on the callback
      logger.info(`GitHub installation webhook received: ${input.action}`, {
        action: `github_webhook_${input.action}`,
        installationId: input.installationId,
      });

      return {
        success: true,
        action: input.action,
      };
    }),
});

export type InternalRouter = typeof internalRouter;
