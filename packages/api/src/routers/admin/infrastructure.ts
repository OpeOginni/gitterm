/**
 * Infrastructure Admin Router
 *
 * Manages cloud providers, regions, agent types, images, and provider configurations.
 */

import { z } from "zod";
import { adminProcedure, router } from "../..";
import { TRPCError } from "@trpc/server";
import { db, and, eq, ne, sql } from "@gitterm/db";
import {
  cloudProvider,
  region,
  agentType,
  image,
  machineProfile,
  type NewCloudProvider,
  type NewAgentType,
  type NewImage,
  type NewMachineProfile,
} from "@gitterm/db/schema/cloud";
import { getProviderConfigService } from "../../service/config/provider-config";
import {
  agentProvisionerKeySchema,
  getAllProviderDefinitions,
  GCP_CLOUD_PROVIDER,
  GCP_MACHINE_PROFILES,
  parseProviderMachineOptions,
  providerKeySchema,
} from "@gitterm/schema";
import { providerType } from "@gitterm/db/schema/provider-config";
import { workspace } from "@gitterm/db/schema/workspace";
import { workspaceSetupCommandDefault } from "@gitterm/db/schema/workspace-setup";
import { workspaceSetupCommandsSchema } from "@gitterm/schema";
import { getSupportedImageProviders } from "../../providers/image-compat";
import { getBilling } from "../../billing";
import { sandboxProviderConnection } from "@gitterm/db/schema/sandbox-connection";
import { isOAuthSandboxProvider } from "@gitterm/schema/provider-registry";
import { computeAccountCallbackUrl } from "../../service/compute-accounts";

// ============================================================================
// Input Schemas
// ============================================================================

const createCloudProviderSchema = z.object({
  name: z.string().min(1, "Provider name is required"),
  providerKey: providerKeySchema,
  supportsRegions: z.boolean().default(true),
  allowUserRegionSelection: z.boolean().default(true),
});

const updateCloudProviderSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1, "Provider name is required").optional(),
  providerConfigId: z.uuid().nullable().optional(),
  supportsRegions: z.boolean().optional(),
  allowUserRegionSelection: z.boolean().optional(),
  location: z
    .string()
    .trim()
    .max(40)
    .nullable()
    .optional()
    .transform((value) => (value === "" ? null : value)),
  // "standard" pins the default size; "profiles" lets users pick one.
  machineSelectionPolicy: z.object({ mode: z.enum(["standard", "profiles"]) }).optional(),
});

const createRegionSchema = z.object({
  cloudProviderId: z.uuid(),
  name: z.string().min(1, "Region name is required"),
  location: z.string().min(1, "Location is required"),
  externalRegionIdentifier: z.string().min(1, "External identifier is required"),
});

const updateRegionSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1).optional(),
  location: z.string().min(1).optional(),
  externalRegionIdentifier: z.string().min(1).optional(),
  isEnabled: z.boolean().optional(),
});

const createAgentTypeSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  name: z.string().min(1, "Agent type name is required"),
  description: z.string().max(500).optional(),
  provisionerKey: agentProvisionerKeySchema.default("opencode"),
  serverOnly: z.boolean().default(false),
});

const updateAgentTypeSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1).optional(),
  description: z.string().max(500).nullable().optional(),
  provisionerKey: agentProvisionerKeySchema.optional(),
  serverOnly: z.boolean().optional(),
  isEnabled: z.boolean().optional(),
});

const createImageSchema = z.object({
  name: z.string().min(1, "Image name is required"),
  imageId: z.string().min(1, "Docker image ID is required"),
  agentTypeId: z.uuid(),
  providerMetadata: z.record(z.string(), z.unknown()).default({}),
});

const updateImageSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1).optional(),
  imageId: z.string().min(1).optional(),
  agentTypeId: z.uuid().optional(),
  providerMetadata: z.record(z.string(), z.unknown()).optional(),
  isEnabled: z.boolean().optional(),
});

const machineProfileFields = {
  key: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().trim().min(1),
  description: z.string().trim().max(500).nullable().optional(),
  vcpus: z.number().positive().max(512).nullable().optional(),
  memoryGb: z.number().positive().max(4096).nullable().optional(),
  providerOptions: z.record(z.string(), z.unknown()).default({}),
  isDefault: z.boolean().default(false),
  isEnabled: z.boolean().default(true),
};

const createMachineProfileSchema = z.object({
  cloudProviderId: z.uuid(),
  name: machineProfileFields.name,
  description: machineProfileFields.description,
  vcpus: machineProfileFields.vcpus,
  memoryGb: machineProfileFields.memoryGb,
  providerOptions: machineProfileFields.providerOptions,
  isDefault: machineProfileFields.isDefault,
  isEnabled: machineProfileFields.isEnabled,
});

const updateMachineProfileSchema = z.object({
  id: z.uuid(),
  key: machineProfileFields.key.optional(),
  name: machineProfileFields.name.optional(),
  description: machineProfileFields.description,
  vcpus: machineProfileFields.vcpus,
  memoryGb: machineProfileFields.memoryGb,
  providerOptions: machineProfileFields.providerOptions.optional(),
  isDefault: z.boolean().optional(),
  isEnabled: z.boolean().optional(),
});

const workspaceSetupDefaultSchema = z.object({
  cloudProviderId: z.uuid(),
  agentTypeId: z.uuid().nullable().default(null),
  commands: workspaceSetupCommandsSchema,
});

const SEEDED_AGENT_KEYS = new Set(["opencode-ttyd", "opencode", "t3code", "pi"]);
const SEEDED_IMAGE_NAMES = new Set([
  "gitterm-opencode",
  "gitterm-opencode-server",
  "gitterm-t3code-server",
]);

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function validateMachineOptions(providerKey: string, options: unknown): Record<string, unknown> {
  const parsedProviderKey = providerKeySchema.safeParse(providerKey);
  if (!parsedProviderKey.success) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Provider does not support machine profiles",
    });
  }

  try {
    return parseProviderMachineOptions(parsedProviderKey.data, options) as Record<string, unknown>;
  } catch (error) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Invalid ${parsedProviderKey.data} machine settings${error instanceof z.ZodError ? `: ${error.issues[0]?.message}` : ""}`,
      cause: error,
    });
  }
}

const createProviderConfigSchema = z.object({
  providerTypeId: z.uuid(),
  name: z.string().min(1, "Provider config name is required"),
  config: z.record(z.any(), z.any()),
  isDefault: z.boolean().default(false),
  priority: z.number().default(0),
});

const updateProviderConfigSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1).optional(),
  config: z.record(z.any(), z.any()).optional(),
  isDefault: z.boolean().optional(),
  priority: z.number().optional(),
});

// ============================================================================
// Router
// ============================================================================

export const infrastructureRouter = router({
  // ========================================================================
  // Cloud Providers
  // ========================================================================

  listProviders: adminProcedure.query(async () => {
    const providers = await db.query.cloudProvider.findMany({
      with: {
        regions: true,
      },
      orderBy: (provider, { asc }) => [asc(provider.name)],
    });

    const service = getProviderConfigService();

    return await Promise.all(
      providers.map(async (provider) => ({
        ...provider,
        providerConfig: provider.providerConfigId
          ? await service.getProviderConfigByIdForDisplay(provider.providerConfigId)
          : null,
      })),
    );
  }),

  getProvider: adminProcedure.input(z.object({ id: z.uuid() })).query(async ({ input }) => {
    const provider = await db.query.cloudProvider.findFirst({
      where: eq(cloudProvider.id, input.id),
      with: {
        regions: true,
      },
    });

    if (!provider) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Provider not found" });
    }

    const service = getProviderConfigService();
    const oauth = isOAuthSandboxProvider(provider.providerKey) ? provider.providerKey : null;

    return {
      ...provider,
      providerConfig: provider.providerConfigId
        ? await service.getProviderConfigByIdForDisplay(provider.providerConfigId)
        : null,
      /** Redirect URI to register on the provider's OAuth app, for Boat and InstaBox. */
      oauthCallbackUrl: oauth ? computeAccountCallbackUrl(oauth) : null,
      /** Users who connected their own account here, including any needing a new sign-in. */
      connectedUserCount: oauth
        ? ((
            await db
              .select({ n: sql<number>`count(*)::int` })
              .from(sandboxProviderConnection)
              .where(
                and(
                  eq(sandboxProviderConnection.providerKey, oauth),
                  ne(sandboxProviderConnection.status, "pending"),
                ),
              )
          )[0]?.n ?? 0)
        : 0,
    };
  }),

  createProvider: adminProcedure.input(createCloudProviderSchema).mutation(({ input }) =>
    db.transaction(async (tx) => {
      const isGcp = input.providerKey === "gcp";
      const [newProvider] = await tx
        .insert(cloudProvider)
        .values({
          name: input.name,
          providerKey: input.providerKey,
          supportsRegions: input.supportsRegions,
          allowUserRegionSelection: input.allowUserRegionSelection,
          isEnabled: false,
          ...(isGcp && GCP_CLOUD_PROVIDER),
          createdAt: new Date(),
          updatedAt: new Date(),
        } as NewCloudProvider)
        .returning();
      if (isGcp && newProvider)
        await tx.insert(machineProfile).values(
          GCP_MACHINE_PROFILES.map((profile) => ({
            cloudProviderId: newProvider.id,
            ...profile,
          })),
        );
      return newProvider;
    }),
  ),

  updateProvider: adminProcedure.input(updateCloudProviderSchema).mutation(async ({ input }) => {
    const { id, ...updates } = input;
    const existingProvider = await db.query.cloudProvider.findFirst({
      where: eq(cloudProvider.id, id),
    });

    if (!existingProvider) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Provider not found" });
    }

    if (existingProvider.providerKey === "aws") {
      updates.allowUserRegionSelection = false;
    }
    if (existingProvider.providerKey === "gcp") {
      updates.supportsRegions = false;
      updates.allowUserRegionSelection = false;
    }

    const [updated] = await db
      .update(cloudProvider)
      .set({
        ...updates,
        ...(updates.providerConfigId === null ? { isEnabled: false } : {}),
        updatedAt: new Date(),
      })
      .where(eq(cloudProvider.id, id))
      .returning();

    if (!updated) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Provider not found" });
    }

    return updated;
  }),

  toggleProvider: adminProcedure
    .input(z.object({ id: z.uuid(), isEnabled: z.boolean() }))
    .mutation(async ({ input }) => {
      const existingProvider = await db.query.cloudProvider.findFirst({
        where: eq(cloudProvider.id, input.id),
      });

      if (!existingProvider) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Provider not found" });
      }

      if (input.isEnabled && existingProvider.providerKey !== "local") {
        if (!existingProvider.providerConfigId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Provider configuration is missing. Configure it before enabling.",
          });
        }

        const providerConfigService = getProviderConfigService();
        const config = await providerConfigService.getProviderConfigById(
          existingProvider.providerConfigId,
        );

        if (!config || !config.isEnabled) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Provider configuration is disabled or local provider. Enable it before enabling the provider.",
          });
        }

        const missingFields = await providerConfigService.getMissingRequiredFields(config);
        if (missingFields.length > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Provider configuration is incomplete. Missing: ${missingFields.join(", ")}.`,
          });
        }
      }

      const [updated] = await db
        .update(cloudProvider)
        .set({
          isEnabled: input.isEnabled,
          updatedAt: new Date(),
        })
        .where(eq(cloudProvider.id, input.id))
        .returning();

      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Provider not found" });
      }

      return updated;
    }),

  // ========================================================================
  // Regions
  // ========================================================================

  listRegions: adminProcedure.query(async () => {
    const regions = await db.query.region.findMany({
      with: {
        cloudProvider: true,
      },
      orderBy: (r, { asc }) => [asc(r.name)],
    });
    return regions;
  }),

  getRegion: adminProcedure.input(z.object({ id: z.uuid() })).query(async ({ input }) => {
    const r = await db.query.region.findFirst({
      where: eq(region.id, input.id),
      with: {
        cloudProvider: true,
      },
    });

    if (!r) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Region not found" });
    }

    return r;
  }),

  createRegion: adminProcedure.input(createRegionSchema).mutation(async ({ input }) => {
    // Verify provider exists
    const provider = await db.query.cloudProvider.findFirst({
      where: eq(cloudProvider.id, input.cloudProviderId),
    });

    if (!provider) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Cloud provider not found" });
    }

    if (!provider.supportsRegions) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This provider does not support regions",
      });
    }

    const [newRegion] = await db
      .insert(region)
      .values({
        cloudProviderId: input.cloudProviderId,
        name: input.name,
        location: input.location,
        externalRegionIdentifier: input.externalRegionIdentifier,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();

    return newRegion;
  }),

  updateRegion: adminProcedure.input(updateRegionSchema).mutation(async ({ input }) => {
    const { id, ...updates } = input;

    const [updated] = await db
      .update(region)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(eq(region.id, id))
      .returning();

    if (!updated) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Region not found" });
    }

    return updated;
  }),

  toggleRegion: adminProcedure
    .input(z.object({ id: z.uuid(), isEnabled: z.boolean() }))
    .mutation(async ({ input }) => {
      const [updated] = await db
        .update(region)
        .set({
          isEnabled: input.isEnabled,
          updatedAt: new Date(),
        })
        .where(eq(region.id, input.id))
        .returning();

      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Region not found" });
      }

      return updated;
    }),

  // ========================================================================
  // Agent Types
  // ========================================================================

  listAgentTypes: adminProcedure.query(async () => {
    const types = await db.query.agentType.findMany({
      orderBy: (t, { asc, desc }) => [desc(t.isEnabled), asc(t.name)],
    });
    return types;
  }),

  getAgentType: adminProcedure.input(z.object({ id: z.uuid() })).query(async ({ input }) => {
    const type = await db.query.agentType.findFirst({
      where: eq(agentType.id, input.id),
    });

    if (!type) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Agent type not found" });
    }

    return type;
  }),

  createAgentType: adminProcedure.input(createAgentTypeSchema).mutation(async ({ input }) => {
    const key = input.key ?? slugify(input.name);
    if (!key) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Agent key is required" });
    }

    const [newType] = await db
      .insert(agentType)
      .values({
        key,
        name: input.name,
        description: input.description ?? null,
        provisionerKey: input.provisionerKey,
        serverOnly: input.serverOnly,
        isEnabled: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as NewAgentType)
      .returning();

    return newType;
  }),

  updateAgentType: adminProcedure.input(updateAgentTypeSchema).mutation(async ({ input }) => {
    const { id, ...updates } = input;

    const [updated] = await db
      .update(agentType)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(eq(agentType.id, id))
      .returning();

    if (!updated) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Agent type not found" });
    }

    return updated;
  }),

  toggleAgentType: adminProcedure
    .input(z.object({ id: z.uuid(), isEnabled: z.boolean() }))
    .mutation(async ({ input }) => {
      if (input.isEnabled) {
        const runtimeImage = await db.query.image.findFirst({
          where: and(eq(image.agentTypeId, input.id), eq(image.isEnabled, true)),
        });
        if (!runtimeImage) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Connect and enable a runtime image before enabling this agent",
          });
        }
      }

      const [updated] = await db
        .update(agentType)
        .set({
          isEnabled: input.isEnabled,
          updatedAt: new Date(),
        })
        .where(eq(agentType.id, input.id))
        .returning();

      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent type not found" });
      }

      return updated;
    }),

  deleteAgentType: adminProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ input }) => {
    const existing = await db.query.agentType.findFirst({
      where: eq(agentType.id, input.id),
    });

    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Agent type not found" });
    }

    if (SEEDED_AGENT_KEYS.has(existing.key)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Seeded agent types cannot be deleted" });
    }

    const connectedImage = await db.query.image.findFirst({
      where: eq(image.agentTypeId, existing.id),
      columns: { id: true },
    });
    if (connectedImage) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Agent types with connected images cannot be deleted; disable it instead",
      });
    }

    const [deleted] = await db.delete(agentType).where(eq(agentType.id, input.id)).returning();

    return deleted;
  }),

  // ========================================================================
  // Workspace Setup Defaults
  // ========================================================================

  listWorkspaceSetupDefaults: adminProcedure
    .input(z.object({ cloudProviderId: z.uuid() }))
    .query(({ input }) =>
      db.query.workspaceSetupCommandDefault.findMany({
        where: eq(workspaceSetupCommandDefault.cloudProviderId, input.cloudProviderId),
        with: { agentType: true },
        orderBy: (entry, { asc }) => [asc(entry.createdAt)],
      }),
    ),

  setWorkspaceSetupDefault: adminProcedure
    .input(workspaceSetupDefaultSchema)
    .mutation(async ({ input }) => {
      const existing = await db.query.workspaceSetupCommandDefault.findFirst({
        where: and(
          eq(workspaceSetupCommandDefault.cloudProviderId, input.cloudProviderId),
          input.agentTypeId
            ? eq(workspaceSetupCommandDefault.agentTypeId, input.agentTypeId)
            : sql`${workspaceSetupCommandDefault.agentTypeId} is null`,
        ),
      });

      if (existing) {
        const [updated] = await db
          .update(workspaceSetupCommandDefault)
          .set({ commands: input.commands, updatedAt: new Date() })
          .where(eq(workspaceSetupCommandDefault.id, existing.id))
          .returning();
        return updated;
      }

      const [created] = await db.insert(workspaceSetupCommandDefault).values(input).returning();
      return created;
    }),

  deleteWorkspaceSetupDefault: adminProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input }) => {
      const [deleted] = await db
        .delete(workspaceSetupCommandDefault)
        .where(eq(workspaceSetupCommandDefault.id, input.id))
        .returning();
      if (!deleted) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Setup default not found" });
      }
      return deleted;
    }),

  // ========================================================================
  // Machine Profiles
  // ========================================================================

  listMachineProfiles: adminProcedure
    .input(z.object({ cloudProviderId: z.uuid() }))
    .query(async ({ input }) => {
      const profiles = await db.query.machineProfile.findMany({
        where: eq(machineProfile.cloudProviderId, input.cloudProviderId),
        orderBy: (profile, { asc }) => [
          asc(profile.vcpus),
          asc(profile.memoryGb),
          asc(profile.name),
        ],
      });
      const billing = await getBilling();
      const prices = await billing.getMachinePrices(profiles.map((profile) => profile.id));
      return {
        billingEnabled: billing.enabled,
        profiles: profiles.map((profile) => ({
          ...profile,
          priceMicrosPerHour: prices.get(profile.id) ?? null,
        })),
      };
    }),

  /** Price sessions that start from now on; earlier usage keeps its price. */
  setMachineProfilePrice: adminProcedure
    .input(
      z.object({
        id: z.uuid(),
        microsPerHour: z.number().int().min(0).max(1_000_000_000).nullable(),
      }),
    )
    .mutation(async ({ input }) => {
      const billing = await getBilling();
      if (!billing.enabled) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Billing is not enabled" });
      }
      await billing.setMachinePrice(input.id, input.microsPerHour);
      return { success: true };
    }),

  createMachineProfile: adminProcedure
    .input(createMachineProfileSchema)
    .mutation(async ({ input }) => {
      const provider = await db.query.cloudProvider.findFirst({
        where: eq(cloudProvider.id, input.cloudProviderId),
      });
      if (!provider) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Provider not found" });
      }

      const key = slugify(input.name);
      if (!key) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Profile name must contain at least one letter or number",
        });
      }

      const existingProfile = await db.query.machineProfile.findFirst({
        where: and(eq(machineProfile.cloudProviderId, provider.id), eq(machineProfile.key, key)),
      });
      if (existingProfile) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `A machine profile named "${existingProfile.name}" already exists`,
        });
      }

      const providerOptions = validateMachineOptions(provider.providerKey, input.providerOptions);
      return db.transaction(async (tx) => {
        if (input.isDefault) {
          await tx
            .update(machineProfile)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(eq(machineProfile.cloudProviderId, provider.id));
        }

        const [created] = await tx
          .insert(machineProfile)
          .values({
            cloudProviderId: provider.id,
            key,
            name: input.name,
            description: input.description ?? null,
            vcpus: input.vcpus ?? null,
            memoryGb: input.memoryGb ?? null,
            providerOptions,
            isDefault: input.isDefault,
            isEnabled: input.isEnabled,
          } as NewMachineProfile)
          .returning();
        return created;
      });
    }),

  updateMachineProfile: adminProcedure
    .input(updateMachineProfileSchema)
    .mutation(async ({ input }) => {
      const existing = await db.query.machineProfile.findFirst({
        where: eq(machineProfile.id, input.id),
        with: { cloudProvider: true },
      });
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Machine profile not found" });
      }

      const { id, ...updates } = input;
      const providerOptions = updates.providerOptions
        ? validateMachineOptions(existing.cloudProvider.providerKey, updates.providerOptions)
        : undefined;

      return db.transaction(async (tx) => {
        if (updates.isDefault) {
          await tx
            .update(machineProfile)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(eq(machineProfile.cloudProviderId, existing.cloudProviderId));
        }

        const [updated] = await tx
          .update(machineProfile)
          .set({ ...updates, providerOptions, updatedAt: new Date() })
          .where(eq(machineProfile.id, id))
          .returning();
        return updated;
      });
    }),

  deleteMachineProfile: adminProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input }) => {
      const used = await db.query.workspace.findFirst({
        where: eq(workspace.machineProfileId, input.id),
        columns: { id: true },
      });
      if (used) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Machine profiles used by workspaces cannot be deleted; disable it instead",
        });
      }

      const [deleted] = await db
        .delete(machineProfile)
        .where(eq(machineProfile.id, input.id))
        .returning();
      if (!deleted) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Machine profile not found" });
      }
      return deleted;
    }),

  // ========================================================================
  // Images
  // ========================================================================

  listImages: adminProcedure.query(async () => {
    const images = await db.query.image.findMany({
      with: {
        agentType: true,
      },
      orderBy: (i, { asc, desc }) => [desc(i.isEnabled), asc(i.name)],
    });
    return images.map((runtimeImage) => ({
      ...runtimeImage,
      supportedProviders: getSupportedImageProviders(runtimeImage.providerMetadata),
    }));
  }),

  getImage: adminProcedure.input(z.object({ id: z.uuid() })).query(async ({ input }) => {
    const img = await db.query.image.findFirst({
      where: eq(image.id, input.id),
      with: {
        agentType: true,
      },
    });

    if (!img) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Image not found" });
    }

    return img;
  }),

  createImage: adminProcedure.input(createImageSchema).mutation(async ({ input }) => {
    // Verify agent type exists
    const type = await db.query.agentType.findFirst({
      where: eq(agentType.id, input.agentTypeId),
    });

    if (!type) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Agent type not found" });
    }

    const [newImage] = await db
      .insert(image)
      .values({
        name: input.name,
        imageId: input.imageId,
        agentTypeId: input.agentTypeId,
        providerMetadata: input.providerMetadata,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as NewImage)
      .returning();

    return newImage;
  }),

  updateImage: adminProcedure.input(updateImageSchema).mutation(async ({ input }) => {
    const { id, ...updates } = input;

    // Verify agent type exists if updating
    if (updates.agentTypeId) {
      const type = await db.query.agentType.findFirst({
        where: eq(agentType.id, updates.agentTypeId),
      });

      if (!type) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent type not found" });
      }
    }

    const existingImage = await db.query.image.findFirst({
      where: eq(image.id, id),
    });

    if (!existingImage) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Image not found" });
    }

    const [updated] = await db
      .update(image)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(eq(image.id, id))
      .returning();

    if (!updated) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Image not found" });
    }

    return updated;
  }),

  toggleImage: adminProcedure
    .input(z.object({ id: z.uuid(), isEnabled: z.boolean() }))
    .mutation(async ({ input }) => {
      return db.transaction(async (tx) => {
        const [updated] = await tx
          .update(image)
          .set({
            isEnabled: input.isEnabled,
            updatedAt: new Date(),
          })
          .where(eq(image.id, input.id))
          .returning();

        if (!updated) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Image not found" });
        }

        // An agent type is only unavailable once none of its images are enabled.
        if (!input.isEnabled) {
          const stillEnabled = await tx.query.image.findFirst({
            where: and(eq(image.agentTypeId, updated.agentTypeId), eq(image.isEnabled, true)),
            columns: { id: true },
          });
          if (!stillEnabled) {
            await tx
              .update(agentType)
              .set({ isEnabled: false, updatedAt: new Date() })
              .where(eq(agentType.id, updated.agentTypeId));
          }
        }

        return updated;
      });
    }),

  deleteImage: adminProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ input }) => {
    const existing = await db.query.image.findFirst({
      where: eq(image.id, input.id),
    });

    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Image not found" });
    }

    if (SEEDED_IMAGE_NAMES.has(existing.name)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Seeded images cannot be deleted" });
    }

    const usedByWorkspace = await db.query.workspace.findFirst({
      where: eq(workspace.imageId, existing.id),
      columns: { id: true },
    });
    if (usedByWorkspace) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Images used by workspaces cannot be deleted; disable it instead",
      });
    }

    const [deleted] = await db.delete(image).where(eq(image.id, input.id)).returning();

    return deleted;
  }),

  // ========================================================================
  // Provider Configuration
  // ========================================================================

  listProviderTypes: adminProcedure.query(async () => {
    const providerTypes = await db.query.providerType.findMany({
      orderBy: (pt, { asc }) => [asc(pt.displayName)],
    });
    return providerTypes;
  }),

  getProviderType: adminProcedure.input(z.object({ id: z.uuid() })).query(async ({ input }) => {
    const fetchedProviderType = await db.query.providerType.findFirst({
      where: eq(providerType.id, input.id),
      with: {
        configFields: true,
      },
    });

    if (!fetchedProviderType) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Provider type not found" });
    }

    return fetchedProviderType;
  }),

  listProviderConfigs: adminProcedure.query(async () => {
    const service = getProviderConfigService();
    return await service.getAllProviderConfigsForDisplay();
  }),

  getProviderConfig: adminProcedure.input(z.object({ id: z.uuid() })).query(async ({ input }) => {
    const service = getProviderConfigService();
    const config = await service.getProviderConfigByIdForDisplay(input.id);

    if (!config) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Provider config not found" });
    }

    return config;
  }),

  createProviderConfig: adminProcedure
    .input(createProviderConfigSchema)
    .mutation(async ({ input }) => {
      const service = getProviderConfigService();
      return await service.createProviderConfig(input);
    }),

  updateProviderConfig: adminProcedure
    .input(updateProviderConfigSchema)
    .mutation(async ({ input }) => {
      const service = getProviderConfigService();
      const { id, ...updates } = input;
      return await service.updateProviderConfig(id, updates);
    }),

  deleteProviderConfig: adminProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ input }) => {
      const service = getProviderConfigService();
      await service.deleteProviderConfig(input.id);
      return { success: true };
    }),

  toggleProviderConfig: adminProcedure
    .input(z.object({ id: z.uuid(), isEnabled: z.boolean() }))
    .mutation(async ({ input }) => {
      const service = getProviderConfigService();
      return await service.toggleProviderConfig(input.id, input.isEnabled);
    }),

  getProviderConfigFields: adminProcedure
    .input(z.object({ providerTypeId: z.uuid() }))
    .query(async ({ input }) => {
      const service = getProviderConfigService();
      return await service.getProviderConfigFields(input.providerTypeId);
    }),

  getProviderDefinitions: adminProcedure.query(async () => {
    return getAllProviderDefinitions();
  }),
});
