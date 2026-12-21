import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { accountProcedure, router } from "../index";
import {
  INTEGRATIONS,
  integrationCatalog,
  type IntegrationKey,
} from "../service/integrations/catalog";
import {
  createConnection,
  createConnectionInput,
  defaultConnectionIds,
  getConnection,
  listConnections,
  removeConnection,
  requireConnection,
  resolveConnectionReferences,
  setDefaultConnection,
  userIntegrationCatalog,
  type GitHubConnectionDetails,
} from "../service/integrations/connections";
import { getGitHubAppService } from "../service/github";
import {
  isWorkloadIdentityAvailable,
  workloadIdentityIssuer,
} from "../service/workload-identity/google";
import { integrationPolicy } from "../service/integrations/catalog";
import { botConnections, botRepo } from "../service/auth/bot-policy";
import {
  authorizeMcpConnection,
  testMcpConnection,
  updateMcpConnection,
  updateMcpConnectionInput,
} from "../service/integrations/mcp";

const integrationKey = z.enum(Object.keys(INTEGRATIONS) as [IntegrationKey, ...IntegrationKey[]]);

async function githubAppConnection(userId: string, connectionId: string) {
  const connection = await getConnection(userId, connectionId);
  if (!connection || connection.integration !== "github") {
    throw new TRPCError({ code: "NOT_FOUND", message: "GitHub connection not found" });
  }
  const details = connection.details as GitHubConnectionDetails;
  if (details.mode !== "app" || !details.installationId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Repository browsing requires a GitHub App connection",
    });
  }
  return { connection, installationId: details.installationId };
}

/**
 * Integrations as users see them: the admin-enabled catalog plus the connections (personal
 * and shared) they can attach to a workspace. Admin configuration lives under `admin.*`.
 */
export const integrationsRouter = router({
  /** Full policy view including planned integrations; used by the dashboard. */
  list: accountProcedure("integrations:read").query(() => integrationCatalog()),

  /** Only integrations that can be attached right now; intended for SDK consumers. */
  catalog: accountProcedure("integrations:read").query(() => userIntegrationCatalog()),

  connections: router({
    list: accountProcedure("integrations:read")
      .input(
        z
          .object({
            integration: integrationKey.optional(),
            kind: z.enum(["personal", "shared"]).optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        if (!ctx.botIdentity) {
          const [connections, defaults] = await Promise.all([
            listConnections(ctx.session.user.id, input),
            defaultConnectionIds(ctx.session.user.id),
          ]);
          return connections.map((connection) => ({
            ...connection,
            /** Added to every new workspace unless the request opts out. */
            isDefault: defaults.has(connection.id),
          }));
        }
        const permitted = await resolveConnectionReferences(
          ctx.session.user.id,
          botConnections(ctx.botIdentity),
          { repo: botRepo(ctx.botIdentity).url },
        );
        // A bot attaches only what its policy names; defaults never apply to it.
        return permitted
          .filter(
            (row) =>
              (!input?.integration || row.integration === input.integration) &&
              (!input?.kind || row.kind === input.kind),
          )
          .map((connection) => ({ ...connection, isDefault: false }));
      }),

    get: accountProcedure("integrations:read")
      .input(z.object({ id: z.string().min(1) }))
      .query(({ ctx, input }) => requireConnection(ctx.session.user.id, input.id)),

    /** What `workspaces.create({ connections })` would attach for these references, without creating anything. */
    resolve: accountProcedure("integrations:read")
      .input(
        z.object({
          references: z.array(z.string().trim().min(1)).max(32),
          repo: z.string().optional(),
        }),
      )
      .query(({ ctx, input }) =>
        resolveConnectionReferences(ctx.session.user.id, input.references, { repo: input.repo }),
      ),

    create: accountProcedure("integrations:write")
      .input(createConnectionInput)
      .mutation(({ ctx, input }) => createConnection(ctx.session.user.id, input)),

    /** Add a connection to every new workspace, or stop. GitHub follows the repository instead. */
    setDefault: accountProcedure("integrations:write")
      .input(z.object({ id: z.string().min(1), enabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        await setDefaultConnection(ctx.session.user.id, input.id, input.enabled);
        return { success: true as const };
      }),

    remove: accountProcedure("integrations:write")
      .input(z.object({ id: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        await removeConnection(ctx.session.user.id, input.id);
        return { success: true as const };
      }),
  }),

  mcp: router({
    test: accountProcedure("integrations:write")
      .input(z.object({ id: z.uuid() }))
      .mutation(({ ctx, input }) => testMcpConnection(ctx.session.user.id, input.id)),
    update: accountProcedure("integrations:write")
      .input(updateMcpConnectionInput)
      .mutation(({ ctx, input }) => updateMcpConnection(ctx.session.user.id, input)),
    /** Browser sign-in for an OAuth connection; open the returned URL. */
    authorize: accountProcedure("integrations:write")
      .input(z.object({ id: z.uuid() }))
      .mutation(({ ctx, input }) => authorizeMcpConnection(ctx.session.user.id, input.id)),
  }),

  github: router({
    repositories: accountProcedure("integrations:read")
      .input(z.object({ connectionId: z.string().min(1) }))
      .query(async ({ ctx, input }) => {
        const { installationId } = await githubAppConnection(
          ctx.session.user.id,
          input.connectionId,
        );
        return (await getGitHubAppService()).listAccessibleRepos(installationId);
      }),

    branches: accountProcedure("integrations:read")
      .input(
        z.object({
          connectionId: z.string().min(1),
          owner: z.string().min(1),
          repo: z.string().min(1),
        }),
      )
      .query(async ({ ctx, input }) => {
        const { installationId } = await githubAppConnection(
          ctx.session.user.id,
          input.connectionId,
        );
        return (await getGitHubAppService()).listBranches(installationId, input.owner, input.repo);
      }),
  }),

  google: router({
    /** Everything needed to create the Google provider before saving a connection. */
    setup: accountProcedure("integrations:read").query(async () => {
      const available =
        (await integrationPolicy("google")).enabled && (await isWorkloadIdentityAvailable());
      return {
        available,
        issuer: available ? await workloadIdentityIssuer() : null,
        attributeMapping: {
          "google.subject": "assertion.sub",
          "attribute.integration_id": "assertion.integration_id",
        },
      };
    }),
  }),
});
