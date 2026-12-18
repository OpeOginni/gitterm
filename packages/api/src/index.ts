import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Context } from "./context";
import { workspaceJWT } from "./service/auth/workspace-jwt";
import env from "@gitterm/env/server";
import { verifyApiToken } from "./service/auth/api-token";
import { and, db, eq } from "@gitterm/db";
import { user } from "@gitterm/db/schema/auth";
import { workspace } from "@gitterm/db/schema/workspace";
import { bot } from "@gitterm/db/schema/bot";
import { checkBotRequest, type BotIdentity } from "./service/auth/bot-policy";
import type { ApiTokenScope } from "@gitterm/schema";
import type { WorkspaceTokenPurpose } from "./service/auth/workspace-jwt";
import { WorkspaceLifecycleTRPCError } from "./utils/workspace-lifecycle-error";
import { ComputeAccountTRPCError } from "./utils/compute-account-error";

// Internal service API key for service-to-service communication
const INTERNAL_API_KEY = env.INTERNAL_API_KEY;

export const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      // Invalid input otherwise arrives as the JSON of every issue.
      message: error.cause instanceof z.ZodError ? z.prettifyError(error.cause) : shape.message,
      data: {
        ...shape.data,
        workspaceLifecycleCode:
          error instanceof WorkspaceLifecycleTRPCError ? error.workspaceLifecycleCode : null,
        computeAccountError:
          error instanceof ComputeAccountTRPCError ? error.computeAccountError : null,
      },
    };
  },
  sse: {
    maxDurationMs: 5 * 60 * 1_000, // 5 minutes
    ping: {
      enabled: true,
      // Keep connections alive aggressively in dev/proxies to avoid EventSource reconnect loops.
      intervalMs: 1_000,
    },
    client: {
      // The client will auto-reconnect if it doesn't see any events (including pings) in this window.
      reconnectAfterInactivityMs: 20_000,
    },
  },
});

export const router = t.router;

export const publicProcedure = t.procedure;

// Export AppRouter type for clients
export type { AppRouter } from "./routers/index";

/** Browser-session authentication. API tokens must use an explicitly scoped procedure. */
export const protectedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.session) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Browser session required" });
  }
  return next({
    ctx: {
      ...ctx,
      session: ctx.session,
      authMethod: "session" as const,
      apiToken: null,
    },
  });
});

/** Browser sessions are unrestricted; API tokens require the declared capability. */
export const accountProcedure = (requiredScope: ApiTokenScope) =>
  t.procedure.use(async ({ ctx, next, path, getRawInput }) => {
    if (ctx.session) {
      return next({
        ctx: {
          ...ctx,
          session: ctx.session,
          authMethod: "session" as "session" | "apiToken",
          apiTokenId: undefined as string | undefined,
          botIdentity: null as BotIdentity | null,
        },
      });
    }

    const token = ctx.bearerToken;
    const verified = token ? await verifyApiToken(token) : null;
    if (!verified) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: token ? "Invalid, expired or revoked API token" : "Authentication required",
      });
    }
    if (!verified.scopes.includes(requiredScope)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `API token lacks required scope: ${requiredScope}`,
      });
    }

    let botIdentity: BotIdentity | null = null;
    if (verified.botId) {
      const [identity] = await db
        .select()
        .from(bot)
        .where(
          and(
            eq(bot.id, verified.botId),
            eq(bot.userId, verified.userId),
            eq(bot.apiTokenId, verified.tokenId),
          ),
        )
        .limit(1);
      if (!identity)
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Bot identity has been revoked" });
      botIdentity = identity;
      const workspaceId = checkBotRequest(identity, path, await getRawInput());
      if (workspaceId) {
        const record = await db.query.workspace.findFirst({
          columns: { id: true },
          where: and(
            eq(workspace.id, workspaceId),
            eq(workspace.userId, verified.userId),
            eq(workspace.botId, identity.id),
          ),
        });
        if (!record) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      }
    }

    const [apiUser] = await db.select().from(user).where(eq(user.id, verified.userId)).limit(1);
    if (!apiUser) {
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
    }

    return next({
      ctx: {
        ...ctx,
        session: { user: apiUser } as unknown as NonNullable<Context["session"]>,
        authMethod: "apiToken" as "session" | "apiToken",
        /** The token that made the request; a bot's token identifies the bot. */
        apiTokenId: verified.tokenId as string | undefined,
        botIdentity,
      },
    });
  });

/**
 * Session-only procedure - requires a browser session (better-auth cookie) and
 * never accepts user API tokens. Use for security-sensitive routes where a
 * long-lived API token must not be sufficient, e.g. approving device-code
 * logins (which mints new API tokens) or admin operations.
 */
export const sessionProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.session) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Authentication required",
      cause: "No session",
    });
  }
  return next({
    ctx: {
      ...ctx,
      session: ctx.session,
      authMethod: "session" as const,
    },
  });
});

/**
 * Admin procedure - requires authenticated user with admin role.
 * Built on sessionProcedure: admin actions require a browser session and are
 * not reachable with a user API token.
 */
export const adminProcedure = sessionProcedure.use(({ ctx, next }) => {
  // Check if user has admin role
  const userRole = (ctx.session.user as any).role;

  if (userRole !== "admin") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Admin access required",
    });
  }

  return next({
    ctx: {
      ...ctx,
      session: ctx.session,
    },
  });
});

/**
 * Internal procedure for service-to-service communication
 * Requires INTERNAL_API_KEY in X-Internal-Key header
 */
export const internalProcedure = t.procedure.use(({ ctx, next }) => {
  const internalKey = ctx.internalApiKey;

  if (!INTERNAL_API_KEY) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Internal API key not configured",
    });
  }

  if (!internalKey || internalKey !== INTERNAL_API_KEY) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Invalid internal API key",
    });
  }

  return next({ ctx });
});

export const githubWebhookProcedure = t.procedure.use(({ ctx, next }) => {
  const githubEvent = ctx.githubEvent;
  const githubInstallationTargetId = ctx.githubInstallationTargetId;

  const githubXHubSignature256 = ctx.githubXHubSignature256;

  if (!githubXHubSignature256) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "GitHub X-Hub-Signature-256 required",
    });
  }

  if (!githubEvent) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "GitHub event required",
    });
  }

  if (!githubInstallationTargetId) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "GitHub installation target ID required",
    });
  }

  return next({ ctx });
});

export const e2bWebhookProcedure = t.procedure.use(({ ctx, next }) => {
  const e2bSignature = ctx.e2bSignature;

  if (!e2bSignature) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "GitHub e2b-signature required",
    });
  }

  return next({ ctx });
});

export const daytonaWebhookProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.daytonaWebhookId || !ctx.daytonaWebhookTimestamp || !ctx.daytonaWebhookSignature) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Daytona webhook signature headers required",
    });
  }

  return next({ ctx });
});

export const boatWebhookProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.boatWebhookDelivery || !ctx.boatWebhookTimestamp || !ctx.boatWebhookSignature) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "boat webhook signature headers required",
    });
  }

  return next({ ctx });
});

export const instaboxWebhookProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.instaboxWebhookId || !ctx.instaboxWebhookTimestamp || !ctx.instaboxWebhookSignature) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "InstaBox webhook signature headers required",
    });
  }

  return next({ ctx });
});

/**
 * Workspace-authenticated procedure
 * Uses JWT tokens for workspace-to-backend communication
 * Validates token and extracts workspace/user info
 *
 * NOTE: This is separate from user session authentication
 * - User sessions: Cookie-based (better-auth)
 * - Workspace auth: Bearer token in Authorization header
 */
const workspaceProcedure = (purpose: WorkspaceTokenPurpose) =>
  t.procedure.use(async ({ ctx, next }) => {
    const token = ctx.bearerToken;

    if (!token) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Workspace authentication token required",
      });
    }

    // Ensure this is NOT a user session request
    // Workspace requests should not have user sessions
    if (ctx.session) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Workspace endpoints cannot be called with user session. Use workspace JWT token only.",
      });
    }

    try {
      const payload = workspaceJWT.verifyToken(token, purpose);
      const record = await db.query.workspace.findFirst({
        columns: { status: true, authVersion: true },
        where: and(eq(workspace.id, payload.workspaceId), eq(workspace.userId, payload.userId)),
      });
      if (!record || record.status === "terminated" || record.authVersion !== payload.authVersion) {
        throw new Error("Workspace identity has been revoked");
      }

      return next({
        ctx: {
          ...ctx,
          workspaceAuth: payload,
        },
      });
    } catch (error) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: error instanceof Error ? error.message : "Invalid workspace token",
      });
    }
  });

export const workspaceAuthProcedure = workspaceProcedure("workspace");
export const workspaceAgentAuthProcedure = workspaceProcedure("agent");
export const workspaceSetupAuthProcedure = workspaceProcedure("setup");
