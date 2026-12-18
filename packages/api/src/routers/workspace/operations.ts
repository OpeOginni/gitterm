import z from "zod";
import { issueWorkspaceGitCredential } from "../../service/workspace-git-credential";
import {
  issueWorkspaceModelToken,
  ModelCredentialUnavailableError,
} from "../../service/credentials/workspace-model-token";
import {
  workspaceAgentAuthProcedure,
  workspaceAuthProcedure,
  workspaceSetupAuthProcedure,
  router,
} from "../../index";
import { db, eq, and, inArray, ne } from "@gitterm/db";
import { cloudProvider } from "@gitterm/db/schema/cloud";
import { workspace } from "@gitterm/db/schema/workspace";
import { workspaceSetup } from "@gitterm/db/schema/workspace-setup";
import { TRPCError } from "@trpc/server";
import { workspaceJWT } from "../../service/auth/workspace-jwt";
import { logger } from "../../utils/logger";
import { encryptWorkspacePassword } from "../../utils/workspace-password";
import { updateWorkspaceByIdAndInvalidate } from "../../service/workspace-mutations";
import {
  deleteWorkspaceRouteAccess,
  reusableInstaboxPreview,
  upsertWorkspaceRouteAccess,
} from "../../service/workspace-route-access";
import { proxyRouteHeaders } from "../../service/proxy-route-headers";
import { updateWorkspaceRoutingAndInvalidate } from "../../service/workspace-mutations";
import { getProviderByCloudProviderId } from "../../providers";
import { getWorkspacePortUrl, getWorkspaceUrl } from "../../utils/routing";
import { WorkspaceLifecycleTRPCError } from "../../utils/workspace-lifecycle-error";
import { recordCredentialAudit } from "../../service/credential-audit";
import { integrationPolicy } from "../../service/integrations/catalog";
import { redactSensitiveText } from "../../utils/redact-secrets";
import {
  getPortVisibility,
  portVisibilitySchema,
  type ExposedPort,
} from "@gitterm/schema/workspace-ports";
import { formatAgentActivityName, repositoryName } from "@gitterm/schema/sandbox-name";

const workspacePortSchema = z.number().int().min(1).max(65535);
const PORT_DOMAIN_TIMEOUT_MS = 15_000;

async function withPortDomainTimeout<T>(operation: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new TRPCError({
                code: "TIMEOUT",
                message: `Timed out creating a public domain for port after ${PORT_DOMAIN_TIMEOUT_MS / 1000}s`,
              }),
            ),
          PORT_DOMAIN_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function toPortResponse(subdomain: string | null, entry: ExposedPort) {
  return {
    port: entry.port,
    name: entry.name ?? null,
    visibility: getPortVisibility(entry),
    url: subdomain ? getWorkspacePortUrl(subdomain, entry.port) : null,
  };
}

async function getAuthenticatedWorkspace(workspaceId: string, userId: string) {
  const ws = await db.query.workspace.findFirst({
    where: and(eq(workspace.id, workspaceId), eq(workspace.userId, userId)),
  });
  if (!ws) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
  }
  if (ws.status === "terminated") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Workspace is terminated" });
  }
  return ws;
}

/**
 * Workspace operations router
 * All procedures use workspaceAuthProcedure which validates JWT tokens
 *
 * Security flow:
 * 1. JWT token extracted from Authorization: Bearer <token> header
 * 2. Token verified and decoded (checks signature, expiry)
 * 3. Workspace ownership and status validated
 * 4. Scope permissions checked
 */

export const workspaceOperationsRouter = router({
  gitCredential: workspaceAgentAuthProcedure.mutation(async ({ ctx }) => {
    if (!(await integrationPolicy("github")).enabled)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "GitHub repository integration is disabled",
      });
    if (!workspaceJWT.hasScope(ctx.workspaceAuth, "agent:credential"))
      throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient workspace scope" });
    const ws = await getAuthenticatedWorkspace(
      ctx.workspaceAuth.workspaceId,
      ctx.workspaceAuth.userId,
    );
    try {
      const credential = await issueWorkspaceGitCredential(ws);
      await recordCredentialAudit({
        workspaceId: ws.id,
        userId: ws.userId,
        credentialKind: "github",
        integrationId: ws.sharedGitConnectionId ? null : ws.gitIntegrationId,
        action: "issued",
        expiresAt: credential.expiresAt,
      });
      return credential;
    } catch {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "GitHub integration unavailable; reconnect the workspace's GitHub account",
      });
    }
  }),
  /** Access token for a shared OAuth account; the refresh token stays in GitTerm. */
  modelCredential: workspaceAgentAuthProcedure
    .input(z.object({ credentialId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!workspaceJWT.hasScope(ctx.workspaceAuth, "agent:credential"))
        throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient workspace scope" });
      const ws = await getAuthenticatedWorkspace(
        ctx.workspaceAuth.workspaceId,
        ctx.workspaceAuth.userId,
      );
      try {
        const token = await issueWorkspaceModelToken(ws, input.credentialId);
        await recordCredentialAudit({
          workspaceId: ws.id,
          userId: ws.userId,
          credentialKind: "model",
          integrationId: input.credentialId,
          action: "issued",
          expiresAt: new Date(token.expires).toISOString(),
        });
        return token;
      } catch (error) {
        if (error instanceof ModelCredentialUnavailableError) {
          throw new TRPCError({ code: "FORBIDDEN", message: error.message });
        }
        logger.warn("Model credential refresh failed", {
          workspaceId: ws.id,
          records: { credentialId: input.credentialId },
          error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        });
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "The provider refused to refresh this account; reconnect it in GitTerm",
        });
      }
    }),
  getSelf: workspaceAuthProcedure.query(async ({ ctx }) => {
    const { workspaceAuth } = ctx;
    if (!workspaceJWT.hasScope(workspaceAuth, "workspace:read")) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient workspace scope" });
    }

    const ws = await getAuthenticatedWorkspace(workspaceAuth.workspaceId, workspaceAuth.userId);
    const [provider] = await db
      .select({ providerKey: cloudProvider.providerKey })
      .from(cloudProvider)
      .where(eq(cloudProvider.id, ws.cloudProviderId));

    return {
      id: ws.id,
      name: ws.name,
      status: ws.status,
      repositoryUrl: ws.repositoryUrl,
      repositoryBranch: ws.repositoryBranch,
      baseCommit: ws.repositoryBaseCommit,
      checkoutRef: ws.repositoryCheckoutRef,
      providerKey: provider?.providerKey ?? null,
      url: ws.subdomain && ws.status !== "terminated" ? getWorkspaceUrl(ws.subdomain) : null,
      ports: Object.values(ws.exposedPorts ?? {}).map((entry) =>
        toPortResponse(ws.subdomain, entry),
      ),
    };
  }),

  /** Titles the workspace `<repo>: <activity>` unless the user has named it. */
  setTitle: workspaceAuthProcedure
    .input(
      z.object({
        activity: z.string().trim().min(1).max(200),
        repo: z.string().trim().max(120).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { workspaceAuth } = ctx;
      if (!workspaceJWT.hasScope(workspaceAuth, "workspace:name")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient workspace scope" });
      }
      const [row] = await db
        .select({
          id: workspace.id,
          name: workspace.name,
          nameLocked: workspace.nameLocked,
          status: workspace.status,
          repositoryUrl: workspace.repositoryUrl,
        })
        .from(workspace)
        .where(
          and(
            eq(workspace.id, workspaceAuth.workspaceId),
            eq(workspace.userId, workspaceAuth.userId),
          ),
        );
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      if (row.status === "terminated") {
        throw new TRPCError({ code: "CONFLICT", message: "Workspace is terminated" });
      }
      if (row.nameLocked) return { name: row.name, applied: false };

      const repo = repositoryName(row.repositoryUrl) ?? input.repo ?? null;
      const name = formatAgentActivityName({
        repo,
        activity: input.activity,
        requireActivity: true,
      });
      if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "Activity is empty" });
      if (row.name === name) return { name, applied: true };

      const [updated] = await db
        .update(workspace)
        .set({ name, updatedAt: new Date() })
        .where(
          and(
            eq(workspace.id, row.id),
            eq(workspace.nameLocked, false),
            ne(workspace.status, "terminated"),
          ),
        )
        .returning({ name: workspace.name });
      if (!updated) {
        // The user named it (or it ended) while this ran.
        const [current] = await db
          .select({ name: workspace.name })
          .from(workspace)
          .where(eq(workspace.id, row.id));
        return { name: current?.name ?? row.name, applied: false };
      }
      return { name: updated.name, applied: true };
    }),

  listPorts: workspaceAuthProcedure.query(async ({ ctx }) => {
    const { workspaceAuth } = ctx;
    if (!workspaceJWT.hasScope(workspaceAuth, "port:list")) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient port scope" });
    }
    const ws = await getAuthenticatedWorkspace(workspaceAuth.workspaceId, workspaceAuth.userId);
    return Object.values(ws.exposedPorts ?? {}).map((entry) => toPortResponse(ws.subdomain, entry));
  }),

  openPort: workspaceAuthProcedure
    .input(
      z.object({
        port: workspacePortSchema,
        name: z.string().trim().min(1).max(100).optional(),
        visibility: portVisibilitySchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { workspaceAuth } = ctx;
      if (!workspaceJWT.hasScope(workspaceAuth, "port:open")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient port scope" });
      }
      const ws = await getAuthenticatedWorkspace(workspaceAuth.workspaceId, workspaceAuth.userId);
      if (ws.status !== "running") {
        throw new WorkspaceLifecycleTRPCError("WORKSPACE_NOT_RUNNING", "Workspace must be running");
      }
      const [provider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, ws.cloudProviderId));
      if (!provider) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Cloud provider not found" });
      }

      const computeProvider = await getProviderByCloudProviderId(provider.providerKey, provider.id);
      const existingPort = ws.exposedPorts?.[input.port];
      // A fresh transport has no InstaBox token cache: reuse the stored token, not a rotated one.
      const reused =
        provider.providerKey === "instabox"
          ? await reusableInstaboxPreview(ws.id, input.port, existingPort?.upstreamUrl)
          : null;
      const exposed = reused
        ? {
            domain: reused.url,
            externalPortDomainId: existingPort?.externalPortDomainId,
            upstreamAccess: { headers: proxyRouteHeaders(reused.headers) },
          }
        : await withPortDomainTimeout(
            computeProvider.createOrGetExposedPortDomain(ws.externalInstanceId, input.port),
          );
      const entry: ExposedPort = {
        port: input.port,
        name: input.name,
        upstreamUrl: exposed.domain,
        externalPortDomainId: exposed.externalPortDomainId,
        visibility: input.visibility ?? getPortVisibility(ws.exposedPorts?.[input.port]),
      };
      await updateWorkspaceRoutingAndInvalidate(
        ws.id,
        { exposedPorts: { ...ws.exposedPorts, [input.port]: entry } },
        ws.subdomain,
      );
      if (exposed.upstreamAccess?.headers) {
        await upsertWorkspaceRouteAccess(ws.id, input.port, exposed.upstreamAccess.headers);
      } else {
        await deleteWorkspaceRouteAccess(ws.id, input.port);
      }

      return toPortResponse(ws.subdomain, entry);
    }),

  setPortVisibility: workspaceAuthProcedure
    .input(z.object({ port: workspacePortSchema, visibility: portVisibilitySchema }))
    .mutation(async ({ input, ctx }) => {
      const { workspaceAuth } = ctx;
      if (!workspaceJWT.hasScope(workspaceAuth, "port:open")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient port scope" });
      }
      const ws = await getAuthenticatedWorkspace(workspaceAuth.workspaceId, workspaceAuth.userId);
      const existing = ws.exposedPorts?.[input.port];
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Port is not open" });
      }
      const entry: ExposedPort = { ...existing, visibility: input.visibility };
      await updateWorkspaceRoutingAndInvalidate(
        ws.id,
        { exposedPorts: { ...ws.exposedPorts, [input.port]: entry } },
        ws.subdomain,
      );
      return toPortResponse(ws.subdomain, entry);
    }),

  closePort: workspaceAuthProcedure
    .input(z.object({ port: workspacePortSchema }))
    .mutation(async ({ input, ctx }) => {
      const { workspaceAuth } = ctx;
      if (!workspaceJWT.hasScope(workspaceAuth, "port:close")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient port scope" });
      }
      const ws = await getAuthenticatedWorkspace(workspaceAuth.workspaceId, workspaceAuth.userId);
      const exposed = ws.exposedPorts?.[input.port];
      if (exposed?.externalPortDomainId) {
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
        const computeProvider = await getProviderByCloudProviderId(
          provider.providerKey,
          provider.id,
        );
        await computeProvider.removeExposedPortDomain(exposed.externalPortDomainId);
      }

      const exposedPorts = { ...ws.exposedPorts };
      delete exposedPorts[input.port];
      await updateWorkspaceRoutingAndInvalidate(ws.id, { exposedPorts }, ws.subdomain);
      await deleteWorkspaceRouteAccess(ws.id, input.port);
      return { port: input.port, closed: true };
    }),

  /**
   * Report the agent's self-issued access credential (e.g. a T3 pairing
   * token). Called from container entrypoints after the agent server boots;
   * SDK providers capture the credential directly instead. Stored encrypted in
   * the workspace's serverPassword slot and surfaced by the dashboard.
   */
  reportAccessCredential: workspaceAgentAuthProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        credential: z.string().min(1).max(4096),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { workspaceAuth } = ctx;

      if (!workspaceJWT.hasScope(workspaceAuth, "agent:credential")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient agent scope" });
      }

      if (workspaceAuth.workspaceId !== input.workspaceId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Token workspace mismatch",
        });
      }

      const [ws] = await db.select().from(workspace).where(eq(workspace.id, input.workspaceId));

      if (!ws) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      if (ws.userId !== workspaceAuth.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Workspace ownership mismatch",
        });
      }

      if (ws.status !== "running" && ws.status !== "pending") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Workspace is not active",
        });
      }

      await updateWorkspaceByIdAndInvalidate(input.workspaceId, {
        serverPassword: encryptWorkspacePassword(input.credential.trim(), ws),
      });

      logger.info("workspace access credential reported", {
        workspaceId: input.workspaceId,
      });

      return { success: true };
    }),

  reportSetupStatus: workspaceSetupAuthProcedure
    .input(
      z.object({
        executionId: z.uuid(),
        status: z.enum(["running", "succeeded", "failed"]),
        exitCode: z.number().int().min(0).max(255).nullable(),
        startedAt: z.iso.datetime().nullable(),
        finishedAt: z.iso.datetime().nullable(),
        logBase64: z.string().max(70_000),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { workspaceAuth } = ctx;
      if (!workspaceJWT.hasScope(workspaceAuth, "setup:write")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Insufficient setup scope" });
      }

      const ws = await db.query.workspace.findFirst({
        where: and(
          eq(workspace.id, workspaceAuth.workspaceId),
          eq(workspace.userId, workspaceAuth.userId),
        ),
      });
      if (!ws) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      if (ws.status === "terminated") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Workspace is terminated" });
      }

      const setup = await db.query.workspaceSetup.findFirst({
        where: eq(workspaceSetup.workspaceId, ws.id),
      });
      if (!setup) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace setup not found" });
      if (setup.executionId !== input.executionId) {
        throw new TRPCError({ code: "CONFLICT", message: "Stale workspace setup execution" });
      }
      if (setup.status === "succeeded" || setup.status === "failed") {
        return { accepted: true, status: setup.status };
      }

      const log = input.logBase64
        ? Buffer.from(input.logBase64, "base64")
            .toString("utf8")
            .replaceAll("\0", "")
            .slice(-50_000)
        : null;
      const redactedLog = log ? redactSensitiveText(log) : null;
      const next = {
        status: input.status,
        exitCode: input.exitCode,
        startedAt: input.startedAt ? new Date(input.startedAt) : setup.startedAt,
        finishedAt: input.finishedAt ? new Date(input.finishedAt) : null,
        log: redactedLog,
        updatedAt: new Date(),
      } as const;
      const allowedStatuses =
        input.status === "running" ? (["waiting"] as const) : (["waiting", "running"] as const);
      const [updated] = await db
        .update(workspaceSetup)
        .set(next)
        .where(
          and(
            eq(workspaceSetup.workspaceId, ws.id),
            inArray(workspaceSetup.status, [...allowedStatuses]),
          ),
        )
        .returning({ status: workspaceSetup.status });

      return { accepted: true, status: updated?.status ?? setup.status };
    }),
});
