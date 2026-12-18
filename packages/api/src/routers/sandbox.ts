import { randomBytes, randomUUID } from "node:crypto";
import { on } from "node:events";
import z from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, db, desc, eq, gt, inArray, isNotNull, ne, or, sql } from "@gitterm/db";
import { agentType, cloudProvider, image, machineProfile } from "@gitterm/db/schema/cloud";
import { sandboxSnapshot, workspace, workspaceTermination } from "@gitterm/db/schema/workspace";
import {
  GITTERM_PREVIEW_PROVIDERS,
  SANDBOX_PROVIDER_PROFILES,
  SANDBOX_PROVIDERS,
  SandboxProviderError,
  type SandboxProviderKey,
} from "@gitterm/agent-runtime/sandbox/types";
import type { Entitlements } from "@gitterm/schema/billing";
import { supportsWorkload } from "@gitterm/schema";
import { accountProcedure, router } from "../index";
import { COMPUTE_PROVIDER_KEY } from "../service/compute-provider";
import { canUseProvider, getBilling } from "../billing";
import {
  INSTABOX_MAC_LEASE_MESSAGE,
  instaboxMacsAllowed,
  isInstaboxMacProfile,
  managedSandboxTransport,
  parseSandboxHandle,
  sandboxHandle,
} from "../service/sandbox-transport";
import {
  describeMachines,
  getDefaultMachineProfile,
  getSelectableMachineProfiles,
} from "../providers/machine-profile";
import {
  assertUnderRunningLimit,
  reserveWorkspace,
  runningLimit,
  SANDBOX_AGENT_KEY,
  settleWorkspaceProvisioning,
} from "../service/workspace-provisioning";
import { userAccountMetadata } from "../providers/transport-workspace";
import { createUsageSession } from "../utils/metering";
import { recordWorkspaceActivity } from "../service/workspace-activity";
import { getWorkspaceIdleTimeoutMs } from "../service/workspace-timeouts";
import { processWorkspaceTermination } from "../service/workspace-termination";
import {
  invalidateWorkspaceCacheAfterMutation,
  updateWorkspaceByIdAndInvalidate,
  updateWorkspaceStatusAndInvalidate,
} from "../service/workspace-mutations";
import {
  reusableInstaboxPreview,
  upsertWorkspaceRouteAccess,
} from "../service/workspace-route-access";
import { getWorkspacePortUrl } from "../utils/routing";
import type { ExposedPort } from "@gitterm/schema/workspace-ports";
import { workspaceMetadataSchema, workspaceNameSchema } from "./workspace/managment";
import { formatAgentActivity } from "@gitterm/schema/sandbox-name";
import { proxyRouteHeaders } from "../service/proxy-route-headers";
import { computeJobEvents, type SandboxJobFinished } from "../service/compute-events";
import { ComputeAccountTRPCError } from "../utils/compute-account-error";
import {
  canUseGittermCreditsFor,
  getComputeAccountProviderAvailability,
  resolveComputeAccountPayer,
  translateComputeAccountError,
} from "../service/compute-accounts";
import { isOAuthSandboxProvider } from "@gitterm/schema/provider-registry";
import { sandboxProviderConnection } from "@gitterm/db/schema/sandbox-connection";

/**
 * Managed sandboxes: plain provider sandboxes billed as Gitterm workspaces. Each is a
 * `workspace` row on the seeded `sandbox` agent type, so plan limits, usage sessions,
 * idle pausing, `autoTerminateAt`, and the termination queue apply unchanged. No agent
 * or model credential is installed. Jobs, source sync, and artifacts are built by the
 * SDK on top of these primitives.
 */

export { SANDBOX_AGENT_KEY };
const MAX_FILE_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_READ_BYTES = 32 * 1024 * 1024;

const sandboxIdSchema = z.object({ sandboxId: z.uuid() });
const sandboxPathSchema = z
  .string()
  .min(2)
  .max(4096)
  .refine(
    (path) => path.startsWith("/") && !path.includes("\0") && !path.split("/").includes(".."),
    "Use an absolute path without '..'",
  );

const MAX_LIFETIME_MINUTES =
  Math.max(
    ...Object.values(SANDBOX_PROVIDER_PROFILES).map(
      (profile) => profile.capabilities.maxLifetimeMs,
    ),
  ) / 60_000;

type SandboxRow = { workspace: typeof workspace.$inferSelect; provider: SandboxProviderKey };

async function transportFor(row: SandboxRow) {
  const handle = parseSandboxHandle(row.workspace.externalInstanceId);
  if (!handle) throw new TRPCError({ code: "CONFLICT", message: "Sandbox is not provisioned" });
  return {
    transport: await managedSandboxTransport(
      handle.provider,
      row.workspace.cloudProviderId,
      row.workspace.providerConnectionId,
    ),
    id: handle.id,
  };
}

/** The user's own compute account a sandbox runs on, for explaining its failures. */
type SandboxAccount = {
  provider: SandboxProviderKey;
  providerConnectionId: string | null;
  /** Only a create may offer GitTerm credits instead. */
  canUseGittermCredits?: () => Promise<boolean>;
};

const accountOf = (row: SandboxRow): SandboxAccount => ({
  provider: row.provider,
  providerConnectionId: row.workspace.providerConnectionId,
});

/** The error to throw for a failed provider call. */
async function toTRPCError(error: unknown, account?: SandboxAccount): Promise<unknown> {
  // The user's own account refused: they fix it there, not an admin.
  if (account?.providerConnectionId && isOAuthSandboxProvider(account.provider)) {
    const translated = await translateComputeAccountError(error, {
      provider: account.provider,
      canUseGittermCredits: account.canUseGittermCredits ?? false,
    });
    if (translated instanceof ComputeAccountTRPCError) return translated;
  }
  if (error instanceof TRPCError) return error;
  if (error instanceof SandboxProviderError) {
    // Provider auth failures are the deployment's problem, not the caller's credentials.
    return new TRPCError({
      code:
        error.code === "not_found"
          ? "NOT_FOUND"
          : error.code === "rate_limited"
            ? "TOO_MANY_REQUESTS"
            : error.code === "timeout"
              ? "TIMEOUT"
              : "BAD_GATEWAY",
      // The message names the provider and the step; say whose key it was and who can fix it.
      message:
        error.code === "auth"
          ? `${error.message} That key is set on the Gitterm server, not by you: ask an admin to check it under Admin → Providers.`
          : error.message,
    });
  }
  return error;
}

/** A snapshot still being saved after this long was abandoned; it stops counting. */
const SNAPSHOT_SAVE_WINDOW_MS = 60 * 60_000;

function presentSnapshot(row: typeof sandboxSnapshot.$inferSelect, provider: SandboxProviderKey) {
  return {
    id: row.id,
    provider,
    label: row.label,
    /** Set on a project snapshot: the repository whose cloud workspaces start from it. */
    repositoryUrl: row.repositoryUrl,
    machineProfileId: row.machineProfileId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The user's saved snapshot, or NOT_FOUND for another user's or one still being saved. */
async function loadSnapshot(userId: string, snapshotId: string) {
  const [row] = await db
    .select({ snapshot: sandboxSnapshot, provider: cloudProvider.providerKey })
    .from(sandboxSnapshot)
    .innerJoin(cloudProvider, eq(sandboxSnapshot.cloudProviderId, cloudProvider.id))
    .where(
      and(
        eq(sandboxSnapshot.id, snapshotId),
        eq(sandboxSnapshot.userId, userId),
        isNotNull(sandboxSnapshot.externalSnapshotId),
      ),
    )
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Snapshot not found" });
  return row as { snapshot: typeof sandboxSnapshot.$inferSelect; provider: SandboxProviderKey };
}

function present({ workspace: row, provider }: SandboxRow) {
  return {
    id: row.id,
    provider,
    /** Terminated in Gitterm and confirmed deleted at the provider (the handle is cleared only then). */
    deleted: row.status === "terminated" && row.externalInstanceId === "",
    macOS:
      (provider === "daytona" || provider === "instabox") &&
      parseSandboxHandle(row.externalInstanceId)?.id.startsWith("mac-") === true,
    name: row.name,
    status: row.status,
    metadata: row.metadata,
    createdAt: row.startedAt.toISOString(),
    pausedAt: row.pausedAt?.toISOString() ?? null,
    terminatedAt: row.terminatedAt?.toISOString() ?? null,
    lastActiveAt: row.lastActiveAt?.toISOString() ?? null,
    expiresAt: row.autoTerminateAt?.toISOString() ?? null,
    machineProfileId: row.machineProfileId,
  };
}

/**
 * Providers without lifecycle webhooks (Vercel, exe.dev, AWS) can pause or delete a
 * sandbox on their own. Settle status and usage from the provider when asked.
 */
async function reconcile(row: SandboxRow): Promise<SandboxRow> {
  if (row.workspace.status !== "running") return row;
  const handle = parseSandboxHandle(row.workspace.externalInstanceId);
  if (!handle) return row;
  let state: string;
  try {
    const transport = await managedSandboxTransport(
      handle.provider,
      row.workspace.cloudProviderId,
      row.workspace.providerConnectionId,
    );
    state = (await transport.info(handle.id)).state;
  } catch {
    return row; // Provider unreachable: report what Gitterm knows.
  }
  if (state !== "paused" && state !== "terminated") return row;
  const now = new Date();
  // These helpers close the usage session for a stopped workspace. A reported deletion
  // keeps the provider handle: only queued cleanup, which confirms with the provider,
  // clears it, so a wrong or partial answer can never orphan a billable resource.
  await updateWorkspaceStatusAndInvalidate(
    and(eq(workspace.id, row.workspace.id), eq(workspace.status, "running")),
    state === "paused"
      ? { status: "paused", pausedAt: now, updatedAt: now }
      : { status: "terminated", terminatedAt: now, updatedAt: now },
  );
  if (state === "terminated")
    await db
      .insert(workspaceTermination)
      .values({ workspaceId: row.workspace.id })
      .onConflictDoNothing();
  return loadSandbox(row.workspace.userId, row.workspace.id);
}

/** Another user's id, or a non-sandbox workspace, is indistinguishable from a missing one. */
const sandboxColumns = { workspace, provider: cloudProvider.providerKey };

async function loadSandbox(userId: string, sandboxId: string): Promise<SandboxRow> {
  const [row] = await db
    .select(sandboxColumns)
    .from(workspace)
    .innerJoin(cloudProvider, eq(workspace.cloudProviderId, cloudProvider.id))
    .innerJoin(image, eq(workspace.imageId, image.id))
    .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
    .where(
      and(
        eq(workspace.id, sandboxId),
        eq(workspace.userId, userId),
        eq(agentType.key, SANDBOX_AGENT_KEY),
      ),
    )
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Sandbox not found" });
  return row as SandboxRow;
}

async function loadRunningSandbox(userId: string, sandboxId: string) {
  const row = await loadSandbox(userId, sandboxId);
  const record = row.workspace;
  if (record.status === "terminated")
    throw new TRPCError({ code: "NOT_FOUND", message: "Sandbox has been terminated" });
  if (record.status !== "running")
    throw new TRPCError({
      code: "CONFLICT",
      message: `Sandbox is ${record.status}. Resume it before running commands.`,
    });
  // Calls through this API are the sandbox's activity: they hold off idle pausing.
  await recordWorkspaceActivity(record.id);
  return { ...(await transportFor(row)), row };
}

function loadSandboxImage() {
  return db
    .select({ image, agentType })
    .from(image)
    .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
    .where(and(eq(agentType.key, SANDBOX_AGENT_KEY), eq(image.isEnabled, true)))
    .limit(1)
    .then((rows) => rows[0]);
}

/**
 * The sandbox providers this deployment offers the user's plan. The default is Gitterm's own
 * sandboxes where the deployment runs them, else the deployment's preferred provider, else the
 * only one. With several and no preferred one there is no default.
 */
async function sandboxProviders(userId: string, entitlements: Entitlements) {
  const rows = (await loadSandboxImage())
    ? await db.query.cloudProvider.findMany({
        where: and(
          eq(cloudProvider.isEnabled, true),
          eq(cloudProvider.isSandbox, true),
          inArray(cloudProvider.providerKey, [...SANDBOX_PROVIDERS]),
        ),
        columns: { providerKey: true, preferredDefault: true },
        orderBy: [desc(cloudProvider.preferredDefault), asc(cloudProvider.name)],
      })
    : [];
  const accounts = await connectedComputeAccounts(userId, rows);
  const usable = rows.filter(
    (row) =>
      supportsWorkload(row.providerKey, "sandbox") &&
      // The user's own account bills them directly, so their plan doesn't limit it; an account
      // GitTerm doesn't host is offered only once connected.
      (accounts.connected.has(row.providerKey) ||
        (!accounts.hidden.has(row.providerKey) && canUseProvider(entitlements, row.providerKey))),
  );
  const providers = [...new Set(usable.map((row) => row.providerKey as SandboxProviderKey))];
  const preferred = usable.find((row) => row.preferredDefault)?.providerKey as
    | SandboxProviderKey
    | undefined;
  const fallback = providers.length === 1 ? providers[0]! : null;
  return {
    providers,
    default: providers.includes(COMPUTE_PROVIDER_KEY)
      ? COMPUTE_PROVIDER_KEY
      : (preferred ?? fallback),
  };
}

const noGittermCredits = async () => false;

/**
 * Boat and InstaBox providers the user connected their own account to, and those to hide
 * because only users' own accounts run there and the user has none.
 */
async function connectedComputeAccounts(userId: string, rows: Array<{ providerKey: string }>) {
  const keys = [...new Set(rows.map((row) => row.providerKey).filter(isOAuthSandboxProvider))];
  const connected = new Set<string>();
  const hidden = new Set<string>();
  if (!keys.length) return { connected, hidden };
  const connections = await db
    .select({
      providerKey: sandboxProviderConnection.providerKey,
      status: sandboxProviderConnection.status,
    })
    .from(sandboxProviderConnection)
    .where(eq(sandboxProviderConnection.userId, userId));
  await Promise.all(
    keys.map(async (key) => {
      const status = connections.find((row) => row.providerKey === key)?.status;
      if (status === "connected") connected.add(key);
      // A connection needing a new sign-in stays listed, so a create explains how to fix it.
      else if (
        status !== "needs_reauth" &&
        (await getComputeAccountProviderAvailability(key)).oauthOnly
      )
        hidden.add(key);
    }),
  );
  return { connected, hidden };
}

/**
 * The machine a sandbox would get on the deployment's own account under the user's plan: the
 * one asked for, else the default. Null when the plan can't use it, undefined when the provider
 * has no sizes.
 */
async function planSandboxMachine(
  provider: typeof cloudProvider.$inferSelect,
  entitlements: Entitlements,
  wanted: string | undefined,
) {
  const instaboxMacs = provider.providerKey === "instabox" && (await instaboxMacsAllowed());
  const profiles = (
    await db.query.machineProfile.findMany({
      orderBy: [asc(machineProfile.vcpus), asc(machineProfile.memoryGb), asc(machineProfile.name)],
      where: and(
        eq(machineProfile.cloudProviderId, provider.id),
        eq(machineProfile.isEnabled, true),
      ),
    })
  ).filter((p) => instaboxMacs || !isInstaboxMacProfile(provider.providerKey, p));
  if (!profiles.length) return undefined;
  const selectable = getSelectableMachineProfiles(
    profiles,
    provider.machineSelectionPolicy.mode,
    entitlements.machineAccess,
  );
  return (
    (wanted
      ? selectable.find((candidate) => candidate.key === wanted)
      : getDefaultMachineProfile(selectable)) ?? null
  );
}

export const sandboxRouter = router({
  machines: accountProcedure("workspace:read")
    .input(z.object({ provider: z.enum(SANDBOX_PROVIDERS) }))
    .query(async ({ ctx, input }) => {
      const billing = await getBilling();
      const entitlements = await billing.getEntitlements(ctx.session.user.id);
      const offered = await sandboxProviders(ctx.session.user.id, entitlements);
      if (!offered.providers.includes(input.provider))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This sandbox provider is unavailable on your account.",
        });
      const provider = await db.query.cloudProvider.findFirst({
        where: and(
          eq(cloudProvider.providerKey, input.provider),
          eq(cloudProvider.isEnabled, true),
          eq(cloudProvider.isSandbox, true),
        ),
        orderBy: asc(cloudProvider.createdAt),
        with: {
          machineProfiles: {
            where: eq(machineProfile.isEnabled, true),
            orderBy: [
              asc(machineProfile.vcpus),
              asc(machineProfile.memoryGb),
              asc(machineProfile.name),
            ],
          },
        },
      });
      if (!provider) return [];
      // On the user's own account they pay the provider: any size, no GitTerm price, and
      // choosing a Mac accepts its lease.
      const userAccount =
        isOAuthSandboxProvider(input.provider) &&
        (await connectedComputeAccounts(ctx.session.user.id, [provider])).connected.has(
          input.provider,
        );
      // An InstaBox Mac is offered only once the admin accepts its 24-hour minimum lease.
      const instaboxMacs =
        input.provider === "instabox" && (userAccount || (await instaboxMacsAllowed()));
      const profiles = provider.machineProfiles.filter(
        (p) => instaboxMacs || !isInstaboxMacProfile(input.provider, p),
      );
      return describeMachines(
        profiles,
        provider.machineSelectionPolicy.mode,
        userAccount ? "any" : entitlements.machineAccess,
        billing.enabled && !userAccount
          ? await billing.getMachinePrices(profiles.map((p) => p.id))
          : null,
      ).filter((p) => p.available);
    }),
  /** Sandbox providers you can use here, and the one used when you don't name one. */
  providers: accountProcedure("workspace:read").query(async ({ ctx }) =>
    sandboxProviders(
      ctx.session.user.id,
      await (await getBilling()).getEntitlements(ctx.session.user.id),
    ),
  ),

  create: accountProcedure("workspace:write")
    .input(
      z.object({
        /** Defaults to the deployment's default; see `providers`. */
        provider: z.enum(SANDBOX_PROVIDERS).optional(),
        /** Locks the name, as `rename` with a name does. */
        name: workspaceNameSchema.optional(),
        /** What an agent creates it for; names it until renamed, and never locks. */
        activity: z.string().trim().min(1).max(200).optional(),
        lifetimeMinutes: z.number().int().min(1).max(MAX_LIFETIME_MINUTES),
        /** Machine profile key; defaults to the account's default size. */
        machine: z.string().trim().min(1).max(64).optional(),
        publicPreviews: z.boolean().optional(),
        metadata: workspaceMetadataSchema.optional(),
        idempotencyKey: z.string().trim().min(1).max(255).optional(),
        /** Start from one of your snapshots, saved from a sandbox on the same provider. */
        snapshotId: z.uuid().optional(),
        /**
         * Run Boat or InstaBox on GitTerm credits even when you connected your own account.
         */
        useGittermCredits: z.literal(true).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;
      if (input.idempotencyKey) {
        const existing = await db.query.workspace.findFirst({
          where: and(
            eq(workspace.userId, userId),
            eq(workspace.idempotencyKey, input.idempotencyKey),
          ),
        });
        if (existing) return present(await loadSandbox(userId, existing.id));
      }
      const billing = await getBilling();
      const entitlements = await billing.getEntitlements(userId);
      const providerKey = input.provider ?? (await sandboxProviders(userId, entitlements)).default;
      if (!providerKey)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This deployment has no default sandbox provider; choose a provider.",
        });
      const maxMinutes = SANDBOX_PROVIDER_PROFILES[providerKey].capabilities.maxLifetimeMs / 60_000;
      if (input.lifetimeMinutes > maxMinutes) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${providerKey} sandboxes live at most ${maxMinutes} minutes`,
        });
      }

      const sandboxImage = await loadSandboxImage();
      // With several entries for one provider (e.g. two Google Cloud projects), the oldest.
      const provider = await db.query.cloudProvider.findFirst({
        where: and(
          eq(cloudProvider.providerKey, providerKey),
          eq(cloudProvider.isEnabled, true),
          eq(cloudProvider.isSandbox, true),
        ),
        orderBy: asc(cloudProvider.createdAt),
      });
      if (!sandboxImage || !provider)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `This deployment has not enabled managed ${providerKey} sandboxes.`,
        });

      // Whether a create the user's own account refused could run on GitTerm credits instead.
      let canUseGittermCredits = noGittermCredits;
      // The user's own Boat or InstaBox account the sandbox runs on; null for GitTerm's.
      let providerConnectionId: string | null = null;
      if (isOAuthSandboxProvider(providerKey)) {
        canUseGittermCredits = async () => {
          const machine = await planSandboxMachine(provider, entitlements, input.machine);
          return canUseGittermCreditsFor({
            userId,
            provider: providerKey,
            kind: "sandbox",
            entitlements,
            machineAllowed: machine !== null,
            machineProfileId: machine?.id,
          });
        };
        providerConnectionId = await resolveComputeAccountPayer({
          userId,
          providerKey,
          useGittermCredits: input.useGittermCredits,
          canUseGittermCredits,
        });
      }
      // The user's own compute account bills them directly: no plan, credit or running limit.
      const userAccount = providerConnectionId !== null;
      const createAccount: SandboxAccount = {
        provider: providerKey,
        providerConnectionId,
        canUseGittermCredits,
      };

      if (!userAccount && !canUseProvider(entitlements, provider.providerKey))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `Your plan cannot use ${providerKey} compute.`,
        });

      const snapshot = input.snapshotId
        ? (await loadSnapshot(userId, input.snapshotId)).snapshot
        : undefined;
      if (snapshot && snapshot.cloudProviderId !== provider.id)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Snapshot ${snapshot.id} was saved on another provider; create the sandbox there.`,
        });
      if (snapshot && (snapshot.providerConnectionId ?? null) !== providerConnectionId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: snapshot.providerConnectionId
            ? `Snapshot ${snapshot.id} is stored in your own ${providerKey} account; create the sandbox there.`
            : `Snapshot ${snapshot.id} is stored in GitTerm's ${providerKey} account; create the sandbox with GitTerm credits.`,
        });
      // A project snapshot is a whole agent workspace, not a sandbox.
      if (snapshot?.repositoryUrl)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Snapshot ${snapshot.id} is a cloud workspace snapshot for ${snapshot.repositoryUrl}; sandboxes can't start from it.`,
        });

      // The sandbox is provisioned at the machine profile it is billed at.
      const allProfiles = await db.query.machineProfile.findMany({
        orderBy: [
          asc(machineProfile.vcpus),
          asc(machineProfile.memoryGb),
          asc(machineProfile.name),
        ],
        where: and(
          eq(machineProfile.cloudProviderId, provider.id),
          eq(machineProfile.isEnabled, true),
        ),
      });
      // An InstaBox Mac is offered only once the admin accepts its 24-hour minimum lease. On the
      // user's own account, choosing a Mac accepts it.
      const instaboxMacs =
        providerKey === "instabox" && (userAccount || (await instaboxMacsAllowed()));
      const profiles = allProfiles.filter(
        (p) => instaboxMacs || !isInstaboxMacProfile(providerKey, p),
      );
      if (profiles.length < allProfiles.length) {
        const wantedMac = allProfiles.find(
          (p) =>
            !profiles.includes(p) &&
            (p.key === input.machine || p.id === snapshot?.machineProfileId),
        );
        if (wantedMac)
          throw new TRPCError({ code: "BAD_REQUEST", message: INSTABOX_MAC_LEASE_MESSAGE });
      }
      const selectable = getSelectableMachineProfiles(
        profiles,
        provider.machineSelectionPolicy.mode,
        userAccount ? "any" : entitlements.machineAccess,
      );
      // A snapshot keeps the size it was saved at, so the sandbox is billed at that size.
      const snapshotProfile = snapshot?.machineProfileId
        ? profiles.find((candidate) => candidate.id === snapshot.machineProfileId)
        : undefined;
      if (snapshotProfile && input.machine && input.machine !== snapshotProfile.key)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Snapshot ${snapshot!.id} was saved on a ${snapshotProfile.key} machine and starts at that size; leave out machine.`,
        });
      const wanted = snapshotProfile?.key ?? input.machine;
      const profile = wanted
        ? selectable.find((candidate) => candidate.key === wanted)
        : getDefaultMachineProfile(selectable);
      if (!wanted && profiles.length && !profile)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "No default machine is available. Choose an eligible machine.",
        });
      if (snapshot?.machineProfileId && (!snapshotProfile || !profile))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `Snapshot ${snapshot.id} was saved at a size your plan can no longer use.`,
        });
      if (input.machine && !profile)
        throw new TRPCError({
          code: profiles.some((candidate) => candidate.key === input.machine)
            ? "FORBIDDEN"
            : "BAD_REQUEST",
          message: `Machine "${input.machine}" isn't available for ${provider.name} sandboxes on your plan. Choose one of: ${selectable.map((candidate) => candidate.key).join(", ")}.`,
        });

      let limit: ReturnType<typeof runningLimit> | undefined;
      if (!userAccount) {
        const allowance = await billing.checkRunAllowance(userId, {
          action: "create",
          machineProfileId: profile?.id,
        });
        if (!allowance.allowed)
          throw new TRPCError({ code: "FORBIDDEN", message: allowance.reason });
        limit = runningLimit(entitlements, "sandbox");
        await assertUnderRunningLimit(userId, limit);
      }

      let transport;
      try {
        transport = await managedSandboxTransport(providerKey, provider.id, providerConnectionId);
      } catch (error) {
        throw await toTRPCError(error, createAccount);
      }
      const id = randomUUID();
      const now = new Date();
      const lifetimeMs = input.lifetimeMinutes * 60_000;
      await reserveWorkspace(
        {
          id,
          externalInstanceId: "",
          userId,
          imageId: sandboxImage.image.id,
          cloudProviderId: provider.id,
          machineProfileId: profile?.id ?? null,
          domain: "",
          status: "pending",
          serverOnly: true,
          name: input.name ?? formatAgentActivity(input.activity) ?? "Sandbox",
          nameLocked: Boolean(input.name),
          metadata: input.metadata ?? {},
          idempotencyKey: input.idempotencyKey ?? null,
          autoTerminateAt: new Date(now.getTime() + lifetimeMs),
          snapshotId: snapshot?.id ?? null,
          providerConnectionId,
          startedAt: now,
          updatedAt: now,
        },
        null,
        // Authoritative: checked under a per-user lock with the insert.
        limit,
      );

      let externalId: string;
      try {
        const created = await transport.create({
          labels: { gitterm_workspace: id, gitterm_workload: "sandbox", gitterm_user: userId },
          // Same as managed agent workspaces: idle time pauses, the lifetime terminates. A
          // provider without pause runs to its lifetime; the idle reaper terminates it sooner.
          ...(SANDBOX_PROVIDER_PROFILES[providerKey].capabilities.pause === "none" ||
          profile?.providerOptions.gpu
            ? { timeoutMs: lifetimeMs, onTimeout: "kill" as const }
            : {
                timeoutMs: Math.max(
                  60_000,
                  Math.min(lifetimeMs, await getWorkspaceIdleTimeoutMs(userId)),
                ),
                onTimeout: "pause" as const,
              }),
          // Where Gitterm proxies previews, it decides who sees them; the provider URL stays private.
          publicPreviews: GITTERM_PREVIEW_PROVIDERS.includes(providerKey)
            ? false
            : input.publicPreviews,
          // E2B sizes are separate templates named after the sandbox image's template.
          template:
            providerKey === "e2b"
              ? sandboxImage.image.providerMetadata?.e2b?.templateId
              : undefined,
          // An admin's template or snapshot lives in GitTerm's account, not the user's.
          machine:
            profile && providerConnectionId
              ? userAccountMetadata(profile.providerOptions)
              : profile?.providerOptions,
          ...(snapshot?.externalSnapshotId ? { snapshot: snapshot.externalSnapshotId } : {}),
        });
        externalId = sandboxHandle(providerKey, created.id);
      } catch (error) {
        const failed = {
          status: "terminated" as const,
          terminatedAt: new Date(),
          updatedAt: new Date(),
          // A retry with the same key, say on GitTerm credits, makes a new sandbox.
          idempotencyKey: null,
        };
        const leftover = error instanceof SandboxProviderError ? error.leftoverId : undefined;
        if (!leftover) {
          await updateWorkspaceByIdAndInvalidate(id, failed);
          throw await toTRPCError(error, createAccount);
        }
        // The provider made a sandbox it then couldn't delete. Publish it with a new cleanup
        // generation, in one transaction: a cleanup already running saw no handle, and must not
        // finish this one's queue entry.
        await db.transaction(async (tx) => {
          await tx
            .update(workspace)
            .set({ ...failed, externalInstanceId: sandboxHandle(providerKey, leftover) })
            .where(eq(workspace.id, id));
          await tx
            .insert(workspaceTermination)
            .values({ workspaceId: id })
            .onConflictDoUpdate({
              target: workspaceTermination.workspaceId,
              set: { generation: randomUUID(), createdAt: new Date() },
            });
        });
        throw await toTRPCError(error, createAccount);
      }

      const settled = await settleWorkspaceProvisioning(
        {
          id,
          userId,
          externalInstanceId: externalId,
          status: "running",
          lastActiveAt: new Date(),
          updatedAt: new Date(),
        },
        null,
        null,
        async (tx) => {
          if (!userAccount) await createUsageSession(id, userId, tx);
        },
      );
      if (settled.cancelled) {
        await processWorkspaceTermination(userId, id).catch(() => {});
        throw new TRPCError({ code: "CONFLICT", message: "Sandbox creation was cancelled" });
      }
      return present({ workspace: settled.workspace, provider: providerKey });
    }),

  list: accountProcedure("workspace:read")
    .input(z.object({ includeTerminated: z.boolean().optional() }).optional())
    .query(async ({ input, ctx }) => {
      const rows = await db
        .select(sandboxColumns)
        .from(workspace)
        .innerJoin(cloudProvider, eq(workspace.cloudProviderId, cloudProvider.id))
        .innerJoin(image, eq(workspace.imageId, image.id))
        .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
        .where(
          and(
            eq(workspace.userId, ctx.session.user.id),
            eq(agentType.key, SANDBOX_AGENT_KEY),
            input?.includeTerminated
              ? undefined
              : inArray(workspace.status, ["pending", "running", "paused"]),
          ),
        )
        .orderBy(desc(workspace.startedAt))
        .limit(200);
      return rows.map((row) => present(row as SandboxRow));
    }),

  get: accountProcedure("workspace:read")
    .input(sandboxIdSchema)
    .query(async ({ input, ctx }) => {
      const row = await loadSandbox(ctx.session.user.id, input.sandboxId);
      return present(await reconcile(row));
    }),

  /** A literal `name` (locks the name), or a short `activity` from an agent (respects lock). */
  rename: accountProcedure("workspace:write")
    .input(
      sandboxIdSchema
        .extend({
          name: workspaceNameSchema.optional(),
          activity: z.string().trim().min(1).max(200).optional(),
        })
        .refine(
          (value) => Boolean(value.name) !== Boolean(value.activity),
          "Provide either activity or name, not both.",
        ),
    )
    .mutation(async ({ input, ctx }) => {
      const row = await loadSandbox(ctx.session.user.id, input.sandboxId);
      if (row.workspace.status === "terminated")
        throw new TRPCError({ code: "CONFLICT", message: "Sandbox has been terminated" });
      const name = input.name ?? formatAgentActivity(input.activity);
      if (!name) throw new TRPCError({ code: "BAD_REQUEST", message: "Activity is empty" });
      const [updated] = await db
        .update(workspace)
        .set(input.name ? { name, nameLocked: true } : { name })
        .where(
          and(
            eq(workspace.id, row.workspace.id),
            ne(workspace.status, "terminated"),
            input.name ? undefined : eq(workspace.nameLocked, false),
          ),
        )
        .returning();
      if (!updated) return { ...present(row), applied: false };
      return { ...present({ ...row, workspace: updated }), applied: true };
    }),

  run: accountProcedure("workspace:access")
    .input(
      sandboxIdSchema.extend({
        command: z.string().min(1).max(200_000),
        cwd: sandboxPathSchema.optional(),
        timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
        jobTimeoutSeconds: z.number().int().min(1).max(86_430).optional(),
        // Transits this server for the call only; never stored or logged.
        env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { transport, id, row } = await loadRunningSandbox(ctx.session.user.id, input.sandboxId);
      try {
        return await transport.run(id, input.command, {
          cwd: input.cwd,
          timeoutMs: input.timeoutMs,
          jobTimeoutSeconds: input.jobTimeoutSeconds,
          env: input.env,
        });
      } catch (error) {
        throw await toTRPCError(error, accountOf(row));
      }
    }),

  writeFile: accountProcedure("workspace:access")
    .input(
      sandboxIdSchema.extend({
        path: sandboxPathSchema,
        contentBase64: z
          .string()
          .max(Math.ceil(MAX_FILE_CHUNK_BYTES / 3) * 4)
          .regex(/^[A-Za-z0-9+/]*={0,2}$/),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { transport, id, row } = await loadRunningSandbox(ctx.session.user.id, input.sandboxId);
      try {
        await transport.writeFile(id, input.path, Buffer.from(input.contentBase64, "base64"));
        return { success: true as const };
      } catch (error) {
        throw await toTRPCError(error, accountOf(row));
      }
    }),

  readFile: accountProcedure("workspace:access")
    .input(sandboxIdSchema.extend({ path: sandboxPathSchema }))
    .mutation(async ({ input, ctx }) => {
      const { transport, id, row } = await loadRunningSandbox(ctx.session.user.id, input.sandboxId);
      try {
        // Checked before reading so an oversized file is never buffered in the API.
        const size = await transport.run(id, `wc -c < '${input.path.replaceAll("'", `'"'"'`)}'`, {
          timeoutMs: 30_000,
        });
        if (size.exitCode !== 0)
          throw new TRPCError({ code: "NOT_FOUND", message: "File not found" });
        if (Number(size.stdout.trim()) > MAX_READ_BYTES)
          throw new TRPCError({
            code: "PAYLOAD_TOO_LARGE",
            message: "Managed sandboxes return files up to 32 MiB",
          });
        const bytes = await transport.readFile(id, input.path);
        if (bytes.byteLength > MAX_READ_BYTES)
          throw new TRPCError({
            code: "PAYLOAD_TOO_LARGE",
            message: "Managed sandboxes return files up to 32 MiB",
          });
        return { contentBase64: Buffer.from(bytes).toString("base64") };
      } catch (error) {
        throw await toTRPCError(error, accountOf(row));
      }
    }),

  /**
   * Returns the provider URL and access headers (for local proxies and readiness checks)
   * and, where Gitterm proxies previews, `gittermUrl`: open to anyone when `public`, else
   * only to the owner signed in to Gitterm.
   */
  preview: accountProcedure("workspace:access")
    .input(
      sandboxIdSchema.extend({
        port: z.number().int().min(1).max(65535),
        public: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { transport, id, row } = await loadRunningSandbox(ctx.session.user.id, input.sandboxId);
      // A fresh transport has no InstaBox token cache: reuse the stored token, not a rotated one.
      const reused =
        row.provider === "instabox"
          ? await reusableInstaboxPreview(
              row.workspace.id,
              input.port,
              row.workspace.exposedPorts?.[input.port]?.upstreamUrl,
            )
          : null;
      let access;
      try {
        access = reused ?? (await transport.preview(id, input.port));
      } catch (error) {
        throw await toTRPCError(error, accountOf(row));
      }
      if (!GITTERM_PREVIEW_PROVIDERS.includes(row.provider))
        return { ...access, gittermUrl: undefined };

      const entry: ExposedPort = {
        port: input.port,
        upstreamUrl: access.url,
        visibility: input.public ? "public" : "private",
      };
      // One statement, so concurrent previews of the same sandbox share a subdomain and keep each other's ports.
      const [routed] = await db
        .update(workspace)
        .set({
          subdomain: sql`coalesce(${workspace.subdomain}, ${randomBytes(10).toString("hex")})`,
          exposedPorts: sql`coalesce(${workspace.exposedPorts}, '{}'::jsonb) || ${JSON.stringify({ [input.port]: entry })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(and(eq(workspace.id, row.workspace.id), eq(workspace.status, "running")))
        .returning({ subdomain: workspace.subdomain });
      if (!routed?.subdomain)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Sandbox stopped while opening the preview",
        });
      await upsertWorkspaceRouteAccess(
        row.workspace.id,
        input.port,
        proxyRouteHeaders(access.headers),
      );
      await invalidateWorkspaceCacheAfterMutation(row.workspace.id, routed.subdomain);
      return { ...access, gittermUrl: getWorkspacePortUrl(routed.subdomain, input.port) };
    }),

  terminate: accountProcedure("workspace:write")
    .input(sandboxIdSchema)
    .mutation(async ({ input, ctx }) => {
      const { workspace: record } = await loadSandbox(ctx.session.user.id, input.sandboxId);
      // Done only once the provider confirmed deletion (the handle is cleared then).
      if (record.status === "terminated" && !record.externalInstanceId)
        return { success: true as const, deleted: true as const };
      // Queue first: if provider deletion fails, the worker retries it from this row.
      await db
        .insert(workspaceTermination)
        .values({ workspaceId: record.id })
        .onConflictDoNothing();
      let completed: boolean;
      try {
        completed = await processWorkspaceTermination(record.userId, record.id);
      } catch (error) {
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message:
            "The provider did not confirm deletion. Cleanup is queued and retried automatically; call terminate again to retry now.",
          cause: error,
        });
      }
      if (!completed)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Deletion is already in progress. Retry shortly to confirm it.",
        });
      return { success: true as const, deleted: true as const };
    }),

  /**
   * Saves a running sandbox as a snapshot in the deployment's provider account, counted
   * against the plan's snapshot limit. Where saving stops the sandbox (Vercel), it ends.
   */
  saveSnapshot: accountProcedure("workspace:write")
    .input(sandboxIdSchema.extend({ label: z.string().trim().min(1).max(120) }))
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;
      const { transport, id, row } = await loadRunningSandbox(userId, input.sandboxId);
      if (!transport.snapshots)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `${row.provider} sandboxes can't be snapshotted.`,
        });
      const { maxSnapshots } = await (await getBilling()).getEntitlements(userId);
      if (maxSnapshots === 0)
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Your plan doesn't include sandbox snapshots. Upgrade to save them.",
        });
      // Counted and reserved under a per-user lock, so parallel saves can't pass the limit.
      const pending = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`snapshot-quota:${userId}`}))`,
        );
        if (maxSnapshots !== null) {
          const [{ count }] = (await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(sandboxSnapshot)
            .where(
              and(
                eq(sandboxSnapshot.userId, userId),
                or(
                  isNotNull(sandboxSnapshot.externalSnapshotId),
                  gt(sandboxSnapshot.createdAt, new Date(Date.now() - SNAPSHOT_SAVE_WINDOW_MS)),
                ),
              ),
            )) as [{ count: number }];
          if (count >= maxSnapshots)
            throw new TRPCError({
              code: "FORBIDDEN",
              message: `You've reached your plan limit of ${maxSnapshots} sandbox snapshots. Delete one first.`,
            });
        }
        const [created] = await tx
          .insert(sandboxSnapshot)
          .values({
            userId,
            cloudProviderId: row.workspace.cloudProviderId!,
            machineProfileId: row.workspace.machineProfileId,
            label: input.label,
            providerConnectionId: row.workspace.providerConnectionId,
          })
          .returning();
        return created!;
      });
      let external: string;
      try {
        // Provider snapshot names are shared across the deployment's account; ids are unique.
        external = await transport.snapshots.create(id, `gitterm-${pending.id}`);
      } catch (error) {
        await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.id, pending.id));
        throw await toTRPCError(error, accountOf(row));
      }
      const [saved] = await db
        .update(sandboxSnapshot)
        .set({ externalSnapshotId: external })
        .where(eq(sandboxSnapshot.id, pending.id))
        .returning();
      if (SANDBOX_PROVIDER_PROFILES[row.provider].capabilities.snapshots === "stops")
        await reconcile(row);
      return presentSnapshot(saved!, row.provider);
    }),

  snapshots: accountProcedure("workspace:read").query(async ({ ctx }) => {
    const rows = await db
      .select({ snapshot: sandboxSnapshot, provider: cloudProvider.providerKey })
      .from(sandboxSnapshot)
      .innerJoin(cloudProvider, eq(sandboxSnapshot.cloudProviderId, cloudProvider.id))
      .where(
        and(
          eq(sandboxSnapshot.userId, ctx.session.user.id),
          isNotNull(sandboxSnapshot.externalSnapshotId),
        ),
      )
      .orderBy(desc(sandboxSnapshot.createdAt));
    return rows.map((row) => presentSnapshot(row.snapshot, row.provider as SandboxProviderKey));
  }),

  deleteSnapshot: accountProcedure("workspace:write")
    .input(z.object({ snapshotId: z.uuid() }))
    .mutation(async ({ input, ctx }) => {
      const { snapshot, provider } = await loadSnapshot(ctx.session.user.id, input.snapshotId);
      try {
        const transport = await managedSandboxTransport(
          provider,
          snapshot.cloudProviderId,
          snapshot.providerConnectionId,
        );
        await transport.snapshots?.delete(snapshot.externalSnapshotId!);
      } catch (error) {
        throw await toTRPCError(error, {
          provider,
          providerConnectionId: snapshot.providerConnectionId,
        });
      }
      await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.id, snapshot.id));
      return { success: true as const };
    }),

  /**
   * Finished jobs in your sandboxes, as they happen. Only gitterm.dev's Gitterm sandboxes
   * report jobs; elsewhere the stream stays open and quiet, and clients keep polling.
   */
  jobEvents: accountProcedure("workspace:read").subscription(async function* ({ ctx, signal }) {
    const source = computeJobEvents();
    if (!source) {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      return;
    }
    const events = on(source, ctx.session.user.id, { signal }) as AsyncIterableIterator<
      [SandboxJobFinished]
    >;
    try {
      for await (const [event] of events) yield event;
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }),
});
