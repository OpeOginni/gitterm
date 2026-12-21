import z from "zod";
import { protectedProcedure, router } from "../..";
import { TRPCError } from "@trpc/server";
import { db, eq, and, sql, asc, desc } from "@gitterm/db";
import { user } from "@gitterm/db/schema/auth";
import {
  workspace,
  volume,
  usageSession,
  agentWorkspaceConfig,
} from "@gitterm/db/schema/workspace";
import { cloudProvider } from "@gitterm/db/schema/cloud";
import { sendAdminMessage } from "../../utils/discord";
import { closeUsageSession } from "../../utils/metering";
import { getProviderByCloudProviderId } from "../../providers";
import { agentConfigKindSchema, supportsWorkload, validateAgentConfig } from "@gitterm/schema";
import { getBilling } from "../../billing";
import { canRunWorkspaceOn, pickDefaultProvider } from "../workspace/managment";
import { userComputeAccounts } from "../../service/compute-accounts";
import { deleteAllWorkspaceRouteAccess } from "../../service/workspace-route-access";
import { updateWorkspaceByIdAndInvalidate } from "../../service/workspace-mutations";
import { isValidSshPublicKey, normalizeSshPublicKey } from "../../utils/ssh-public-key";

async function resolveDefaultCloudProviderId(
  userId: string,
  storedId?: string | null,
): Promise<string | null> {
  const [entitlements, providers] = await Promise.all([
    (await getBilling()).getEntitlements(userId),
    db.query.cloudProvider.findMany({
      where: eq(cloudProvider.isEnabled, true),
      columns: { id: true, providerKey: true, preferredDefault: true },
      orderBy: [desc(cloudProvider.preferredDefault), asc(cloudProvider.name)],
    }),
  ]);
  const accounts = await userComputeAccounts(userId, providers);
  const eligible = providers.filter((provider) =>
    canRunWorkspaceOn(entitlements, accounts, provider.providerKey),
  );
  return pickDefaultProvider(eligible, storedId)?.id ?? null;
}

export const userRouter = router({
  getCommitAttribution: protectedProcedure.query(async ({ ctx }) => {
    const record = await db.query.user.findFirst({
      where: eq(user.id, ctx.session.user.id),
      columns: { showGitTermOnCommits: true },
    });
    return { showGitTermOnCommits: record?.showGitTermOnCommits ?? true };
  }),

  setCommitAttribution: protectedProcedure
    .input(z.object({ showGitTermOnCommits: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const [updated] = await db
        .update(user)
        .set({ showGitTermOnCommits: input.showGitTermOnCommits, updatedAt: new Date() })
        .where(eq(user.id, ctx.session.user.id))
        .returning({ showGitTermOnCommits: user.showGitTermOnCommits });
      if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });
      return updated;
    }),

  getSshPublicKey: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    if (!userId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "User not authenticated",
      });
    }

    const record = await db.query.user.findFirst({
      where: eq(user.id, userId),
      columns: { sshPublicKey: true },
    });

    return {
      publicKey: record?.sshPublicKey ?? null,
      hasPublicKey: !!record?.sshPublicKey,
    };
  }),

  updateSshPublicKey: protectedProcedure
    .input(
      z.object({
        publicKey: z.string().optional().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      const normalized = input.publicKey ? normalizeSshPublicKey(input.publicKey) : "";
      if (normalized && !isValidSshPublicKey(normalized)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Please provide a valid OpenSSH public key.",
        });
      }

      const [updatedUser] = await db
        .update(user)
        .set({
          sshPublicKey: normalized || null,
          updatedAt: new Date(),
        })
        .where(eq(user.id, userId))
        .returning({ sshPublicKey: user.sshPublicKey });

      return {
        success: true,
        publicKey: updatedUser?.sshPublicKey ?? null,
        hasPublicKey: !!updatedUser?.sshPublicKey,
      };
    }),

  getDefaultCloudProvider: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    if (!userId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "User not authenticated",
      });
    }

    const record = await db.query.user.findFirst({
      where: eq(user.id, userId),
      columns: { defaultCloudProviderId: true },
    });

    return {
      cloudProviderId: await resolveDefaultCloudProviderId(userId, record?.defaultCloudProviderId),
    };
  }),

  setDefaultCloudProvider: protectedProcedure
    .input(
      z.object({
        cloudProviderId: z.uuid().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      if (input.cloudProviderId) {
        const provider = await db.query.cloudProvider.findFirst({
          where: and(
            eq(cloudProvider.id, input.cloudProviderId),
            eq(cloudProvider.isEnabled, true),
          ),
          columns: { id: true, name: true, providerKey: true },
        });

        if (!provider) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "That cloud provider is not available.",
          });
        }
        const entitlements = await (await getBilling()).getEntitlements(userId);
        const accounts = await userComputeAccounts(userId, [provider]);
        if (!canRunWorkspaceOn(entitlements, accounts, provider.providerKey)) {
          const isLocal = provider.providerKey.toLowerCase() === "local";
          if (!isLocal && !supportsWorkload(provider.providerKey, "workspace")) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `${provider.name} runs sandboxes only, not workspaces.`,
            });
          }
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Your plan can't use this provider. Upgrade to use it.",
          });
        }
      }

      const [updated] = await db
        .update(user)
        .set({
          defaultCloudProviderId: input.cloudProviderId,
          updatedAt: new Date(),
        })
        .where(eq(user.id, userId))
        .returning({ defaultCloudProviderId: user.defaultCloudProviderId });

      return {
        success: true,
        cloudProviderId: await resolveDefaultCloudProviderId(
          userId,
          updated?.defaultCloudProviderId,
        ),
      };
    }),

  deleteUser: protectedProcedure.mutation(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    if (!userId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "User not authenticated",
      });
    }

    try {
      // Get all workspaces for the user
      const userWorkspaces = await db.query.workspace.findMany({
        where: eq(workspace.userId, userId),
        with: {
          volume: true,
        },
      });

      // Close all open usage sessions and terminate all workspaces
      for (const ws of userWorkspaces) {
        try {
          // Close usage session if workspace is running or pending
          if (ws.status === "running" || ws.status === "pending") {
            await closeUsageSession(ws.id, "manual");
          }

          // Get the cloud provider
          const [provider] = await db
            .select()
            .from(cloudProvider)
            .where(eq(cloudProvider.id, ws.cloudProviderId));

          if (provider) {
            // Terminate the workspace via compute provider
            try {
              const computeProvider = await getProviderByCloudProviderId(
                provider.providerKey,
                provider.id,
              );
              await computeProvider.terminateWorkspace(
                ws.externalInstanceId,
                ws.persistent && ws.volume ? ws.volume.externalVolumeId : undefined,
              );
            } catch (error) {
              // Log but continue - workspace might already be terminated
              console.error(`Failed to terminate workspace ${ws.id}:`, error);
            }
          }

          // Update workspace status to terminated
          await updateWorkspaceByIdAndInvalidate(
            ws.id,
            {
              status: "terminated",
              pausedAt: new Date(),
              terminatedAt: new Date(),
              updatedAt: new Date(),
            },
            ws.subdomain,
          );

          await deleteAllWorkspaceRouteAccess(ws.id);

          // Delete volume record if persistent
          if (ws.persistent && ws.volume) {
            await db.delete(volume).where(eq(volume.id, ws.volume.id));
          }
        } catch (error) {
          // Log error but continue with other workspaces
          console.error(`Error cleaning up workspace ${ws.id}:`, error);
        }
      }

      // Close any remaining open usage sessions (safety check)
      const openSessions = await db
        .select()
        .from(usageSession)
        .where(and(eq(usageSession.userId, userId), sql`${usageSession.stoppedAt} IS NULL`));

      for (const session of openSessions) {
        try {
          await closeUsageSession(session.workspaceId, "manual");
        } catch (error) {
          console.error(`Error closing usage session ${session.id}:`, error);
        }
      }

      await (await getBilling()).onUserDeleted(userId);

      // Finally, delete the user (this will cascade delete related records)
      await db.delete(user).where(eq(user.id, userId));

      return { success: true };
    } catch (error) {
      console.error("Error deleting user:", error);
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to delete user account",
        cause: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }),

  addAgentConfiguration: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(100),
        kind: agentConfigKindSchema,
        config: z.record(z.string(), z.any()),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      const validationResult = validateAgentConfig(input.kind, input.config);

      if (!validationResult.success) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid configuration format",
          cause: validationResult.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; "),
        });
      }

      const [agentConfiguration] = await db
        .insert(agentWorkspaceConfig)
        .values({
          userId,
          name: input.name,
          kind: input.kind,
          config: input.config,
        })
        .returning();

      return { success: true, agentConfiguration };
    }),

  updateAgentConfiguration: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        name: z.string().min(1).max(100).optional(),
        config: z.record(z.string(), z.any()).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      // Verify ownership
      const existing = await db.query.agentWorkspaceConfig.findFirst({
        where: and(eq(agentWorkspaceConfig.id, input.id), eq(agentWorkspaceConfig.userId, userId)),
      });

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Configuration not found",
        });
      }

      if (input.config) {
        const validationResult = validateAgentConfig(existing.kind, input.config);

        if (!validationResult.success) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Invalid configuration format",
            cause: validationResult.error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; "),
          });
        }
      }

      const [updated] = await db
        .update(agentWorkspaceConfig)
        .set({
          ...(input.name && { name: input.name }),
          ...(input.config && { config: input.config }),
          updatedAt: new Date(),
        })
        .where(eq(agentWorkspaceConfig.id, input.id))
        .returning();

      return { success: true, agentConfiguration: updated };
    }),

  listAgentConfigurations: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    if (!userId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "User not authenticated",
      });
    }

    const configurations = await db
      .select({
        id: agentWorkspaceConfig.id,
        name: agentWorkspaceConfig.name,
        kind: agentWorkspaceConfig.kind,
        config: agentWorkspaceConfig.config,
        createdAt: agentWorkspaceConfig.createdAt,
        updatedAt: agentWorkspaceConfig.updatedAt,
      })
      .from(agentWorkspaceConfig)
      .where(eq(agentWorkspaceConfig.userId, userId))
      .orderBy(desc(agentWorkspaceConfig.updatedAt));

    return { configurations };
  }),

  deleteAgentConfiguration: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      // Verify ownership before deleting
      const existing = await db.query.agentWorkspaceConfig.findFirst({
        where: and(eq(agentWorkspaceConfig.id, input.id), eq(agentWorkspaceConfig.userId, userId)),
      });

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Configuration not found",
        });
      }

      await db.delete(agentWorkspaceConfig).where(eq(agentWorkspaceConfig.id, input.id));

      return { success: true };
    }),

  submitFeedback: protectedProcedure
    .input(
      z.object({
        feedback: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const userEmail = ctx.session.user.email;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      try {
        sendAdminMessage(`**Feedback submitted by ${userEmail}:**\n\n${input.feedback}`);
      } catch (error) {
        console.error("Failed to send admin message", { error });
      }
      return { success: true };
    }),
});
