import { randomUUID } from "crypto";
import { AwsPermissionError, AwsWorkspaceStartupError } from "../../providers/aws/lifecycle";
import { getAwsAccessProfiles, resolveAwsWorkspaceRole } from "../../providers/aws/access-profiles";
import z from "zod";
import { accountProcedure, protectedProcedure, router } from "../../index";
import { db, eq, and, asc, desc, or, ne, SQL, sql } from "@gitterm/db";
import {
  agentWorkspaceConfig,
  workspaceEnvironmentVariables,
  workspace,
  workspaceTermination,
  usageSession,
  type SessionStopSource,
} from "@gitterm/db/schema/workspace";
import { agentType, image, cloudProvider, machineProfile, region } from "@gitterm/db/schema/cloud";
import { user } from "@gitterm/db/schema/auth";
import { workspaceSetup } from "@gitterm/db/schema/workspace-setup";
import { TRPCError } from "@trpc/server";
import {
  closeOpenUsageSessions,
  closeUsageSession,
  createUsageSession,
  ensureOpenUsageSession,
} from "../../utils/metering";
import { canUseProvider, getBilling } from "../../billing";
import { ALWAYS_ON_LEASE_MS } from "../../service/workspace-timeouts";
import { COMPUTE_PROVIDER_KEY } from "../../service/compute-provider";
import type { Entitlements } from "@gitterm/schema/billing";
import { findMachine, meansDefault } from "@gitterm/schema/machines";
import {
  getProviderByCloudProviderId,
  isProviderImplemented,
  type PersistentWorkspaceInfo,
} from "../../providers";
import {
  BeforeAgentSetupError,
  isReservedWorkspaceEnvKey,
  WorkspaceProvisionError,
  type ComputeProvider,
  type WorkspaceResumeResult,
} from "../../providers/compute";
import { createProvisionLogger } from "../../providers/provision-logger";
import { WORKSPACE_EVENTS } from "../../events/workspace";
import {
  getGitHubAppService,
  GitHubInstallationNotFoundError,
  isGitHubAppConfigured,
  type GitHubAppService,
  parseGitHubRepoUrl,
  checkGitHubRepositoryWithToken,
} from "../../service/github";
import { workspaceJWT } from "../../service/auth/workspace-jwt";
import { githubAppInstallation, gitIntegration } from "@gitterm/db/schema/integrations";
import { sendWorkspaceCreatedNotification } from "../../utils/discord";
import {
  generateAndEncryptPassword,
  decryptWorkspacePassword,
  encryptWorkspacePassword,
} from "../../utils/workspace-password";
import { getWorkspaceDomain } from "../../utils/routing";

function decryptServerPasswordSafe(
  encrypted: string | null | undefined,
  identity: { id: string; userId: string },
): string | null {
  if (!encrypted) return null;
  try {
    return decryptWorkspacePassword(encrypted, identity);
  } catch (error) {
    console.error(`Failed to decrypt password for workspace ${identity.id}:`, error);
    return null;
  }
}
import {
  getProviderConfigService,
  type DecryptedProviderConfig,
} from "../../service/config/provider-config";
import { buildWorkspaceToolingManifestBase64 } from "../../utils/workspace-tooling";
import { buildWorkspaceEnv, buildWorkspaceProvisioningSpec } from "../../service/workspace-env";
import { getWorkspaceCommitIdentity } from "../../service/github/commit-identity";
import { getAgentProvisioner, resolveWorkspaceProviderCredentials } from "../../service/agents";
import env, { isSubdomainRouting } from "@gitterm/env/server";
import type { AgentConfigByKind } from "../../service/agents/types";
import { buildAwsRuntimeInstructions, OPENCODE_SERVE_PORT } from "../../service/agents/opencode";
import { opencodeConnectionProcedures } from "./opencode-connection";
import {
  configKindsForAgentType,
  providerKeySchema,
  supportsWorkload,
  type ProviderWorkload,
  workspaceProviderSelectionSchema,
  workspaceSecretFilesSchema,
  workspaceSetupSchema,
  type AgentConfigKind,
} from "@gitterm/schema";
import {
  deleteWorkspaceRouteAccess,
  reusableInstaboxPreview,
  upsertWorkspaceRouteAccess,
} from "../../service/workspace-route-access";
import {
  updateWorkspaceByIdAndInvalidate,
  updateWorkspaceRoutingAndInvalidate,
  updateWorkspaceStatusAndInvalidate,
  invalidateWorkspaceCacheAfterMutation,
} from "../../service/workspace-mutations";
import {
  buildProjectPathHint,
  normalizeProvidersshAccessSupport,
  WORKSPACE_PROFILES,
  type WorkspaceProfile,
} from "../../providers/ssh-access";
import { normalizeSshPublicKey } from "../../utils/ssh-public-key";
import { imageSupportsProvider, pickImageForProvider } from "../../providers/image-compat";
import {
  applyMachineProfile,
  describeMachines,
  getDefaultMachineProfile,
  getSelectableMachineProfiles,
  machineSpecs,
} from "../../providers/machine-profile";
import type {
  CloudProviderType,
  ImageProviderMetadata,
  MachineProfileType,
} from "@gitterm/db/schema/cloud";
import { normalizeBaseCommit, tryNormalizeBaseCommit } from "../../utils/workspace-base-commit";
import {
  buildWorkspaceRuntimeAccess,
  isResumableWorkspaceStatus,
  mayReconcilePending,
  resolveProjectDirectory,
} from "../../service/workspace-runtime";
import { getWorkspaceRouteAccess } from "../../service/workspace-route-access";
import { proxyRouteHeaders } from "../../service/proxy-route-headers";
import { recordWorkspaceActivity } from "../../service/workspace-activity";
import { notBeingCreated } from "../../service/workspace-lifecycle";
import { holdWorkspaceOperation, operationLease } from "../../service/workspace-operation";
import { PASSIVE_REQUEST_HEADER } from "@gitterm/agent-runtime";
import {
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  type SandboxStopped,
  shellQuote,
} from "@gitterm/agent-runtime/sandbox/types";
import { inspectWorkspaceAgentExit } from "../../providers/sandbox-handles";
import {
  INSTABOX_MAC_LEASE_MESSAGE,
  instaboxMacsAllowed,
  isInstaboxMacProfile,
  parseSandboxHandle,
} from "../../service/sandbox-transport";
import { WorkspaceLifecycleTRPCError } from "../../utils/workspace-lifecycle-error";
import { ComputeAccountTRPCError } from "../../utils/compute-account-error";
import {
  canUseGittermCreditsFor,
  noGittermCredits,
  resolveComputeAccountPayer,
  translateComputeAccountError,
  userComputeAccounts,
  type ComputeAccountView,
} from "../../service/compute-accounts";
import {
  isOAuthSandboxProvider,
  type OAuthSandboxProviderKey,
} from "@gitterm/schema/provider-registry";
import {
  findProjectSnapshot,
  projectSnapshotProvider,
  projectSnapshotStatus,
  saveProjectSnapshot,
  workspaceProviderKey,
} from "../../service/project-snapshot";
import { pollDelays, pollHttpRuntimeHealth } from "../../utils/runtime-health";
import {
  buildGitExcludeCommand,
  buildRuntimeSecretFileLinkCommand,
  buildWorkspaceSetupCommand,
  getWorkspaceSetupStatus,
  resolveWorkspaceSetupCommands,
  withWorkspaceSetupPort,
} from "../../service/workspace-setup";
import { resolveCustomWorkspaceImage, withCustomImage } from "../../service/workspace-image";
import { finalizeWorkspaceAgentRuns } from "../../service/agent-run";
import { workspaceModelsSchema } from "@gitterm/schema/workspace-models";
import { getModelProviderDefinition } from "@gitterm/schema/model-providers";
import { getPortVisibility, portVisibilitySchema } from "@gitterm/schema/workspace-ports";
import {
  WORKSPACE_NAME_MAX,
  formatAgentActivity,
  repositoryName,
  sanitizeWorkspaceName,
} from "@gitterm/schema/sandbox-name";
import { getWorkspaceModelAccess } from "../../service/workspace-model-access";
import {
  maskWorkspaceEnvironment,
  openWorkspaceEnvironment,
  sealWorkspaceEnvironment,
} from "../../service/workspace-environment-secrets";
import { redactSensitiveText } from "../../utils/redact-secrets";
import { workspaceCredentialAudit } from "@gitterm/db/schema/credential-security";
import {
  buildGoogleExternalAccountConfig,
  GOOGLE_ADC_PATH,
  workloadIdentityIssuer,
} from "../../service/workload-identity/google";
import { resolveWorkspaceConnections } from "../../service/integrations/connections";
import { workspaceMcpConnection } from "@gitterm/db/schema/mcp";
import { recordCredentialAudit } from "../../service/credential-audit";
import { integrationPolicy } from "../../service/integrations/catalog";
import { githubRepositoryMode } from "../../service/github/config";
import {
  deleteWorkspaceForUser,
  processWorkspaceTermination,
} from "../../service/workspace-termination";
import {
  assertUnderRunningLimit,
  reserveWorkspace,
  runningLimit,
  SANDBOX_AGENT_KEY,
  settleWorkspaceProvisioning,
  startWithinLimit,
} from "../../service/workspace-provisioning";

async function completeWorkspaceRestart(
  record: typeof workspace.$inferSelect,
  status: "pending" | "running",
  result: void | WorkspaceResumeResult,
  identity: Parameters<typeof settleWorkspaceProvisioning>[2],
  recovering: boolean,
) {
  const now = new Date();
  const settled = await settleWorkspaceProvisioning(
    {
      id: record.id,
      userId: record.userId,
      externalInstanceId: record.externalInstanceId,
      status,
      pausedAt: null,
      lastActiveAt: now,
      updatedAt: now,
      ...(status === "running" ? { stopReason: null, stopReasonDetail: null } : {}),
      ...(result?.upstreamUrl ? { upstreamUrl: result.upstreamUrl } : {}),
      ...(result?.accessCredential
        ? { serverPassword: encryptWorkspacePassword(result.accessCredential, record) }
        : {}),
    },
    null,
    identity,
    async (tx) => {
      if (result?.upstreamAccess) {
        await upsertWorkspaceRouteAccess(record.id, null, result.upstreamAccess.headers, tx);
      }
      await ensureOpenUsageSession(record.id, record.userId, undefined, tx);
    },
    recovering,
  );
  if (settled.cancelled) {
    await processWorkspaceTermination(record.userId, record.id).catch((error) =>
      console.error("Late restart cleanup will be retried:", error),
    );
    throw new TRPCError({
      code: "CONFLICT",
      message: "Workspace restart was cancelled by deletion",
    });
  }
  await invalidateWorkspaceCacheAfterMutation(record.id, record.subdomain);
  // A webhook during the resume may already have settled it as running.
  const settledStatus = settled.workspace.status as "pending" | "running";
  WORKSPACE_EVENTS.emitStatus({
    workspaceId: record.id,
    status: settledStatus,
    updatedAt: now,
    userId: record.userId,
    workspaceDomain: record.domain,
  });
  return settledStatus;
}

function readWorkspaceEnvironmentRow(row: {
  id: string;
  userId: string;
  agentTypeId: string;
  environmentVariables: unknown;
}): Record<string, string> {
  return openWorkspaceEnvironment(row.environmentVariables, row);
}

/**
 * Whether a create that started from a project snapshot may work without it. The repository, the
 * caller's own setup command and the user's compute account fail the same way on a fresh machine.
 */
function mayStartFresh(error: unknown): boolean {
  if (error instanceof BeforeAgentSetupError || error instanceof TRPCError) return false;
  if (error instanceof WorkspaceProvisionError) return error.code !== "BAD_REQUEST";
  if (error instanceof SandboxProviderError)
    return !["billing", "auth", "scope"].includes(error.code);
  return true;
}

async function relaunchWorkspaceSetup(
  computeProvider: ComputeProvider,
  record: typeof workspace.$inferSelect,
  providerKey: string,
  /** A cold boot loses the setup script's environment, so it needs its API token again. */
  coldBoot = false,
) {
  if (!computeProvider.execCommand || !record.setupRequired) return;
  const setup = await db.query.workspaceSetup.findFirst({
    where: eq(workspaceSetup.workspaceId, record.id),
  });
  if (!setup || setup.status === "succeeded" || setup.status === "failed") return;
  const directory = resolveProjectDirectory(
    record.repositoryUrl,
    providerKey,
    record.externalInstanceId,
  );
  const options = coldBoot
    ? {
        env: {
          WORKSPACE_API_URL,
          WORKSPACE_SETUP_AUTH_TOKEN: workspaceJWT.generateToken(
            record.id,
            record.userId,
            ["setup:write"],
            "setup",
            record.authVersion,
          ),
        },
      }
    : undefined;
  await computeProvider
    .execCommand(
      record.externalInstanceId,
      `cd ${shellQuote(directory)} && ${setup.command}`,
      options,
    )
    .catch((error) => console.warn("Failed to relaunch workspace setup:", error));
}

/** The port the canonical images' entrypoint serves the agent on (AWS runs the entrypoint). */
const CONTAINER_RUNTIME_PORT = 7681;
const WORKSPACE_API_URL =
  process.env.WORKSPACE_API_URL || process.env.INTERNAL_API_URL || "https://api.gitterm.dev/trpc";

// Reserved subdomains that cannot be used by users
const RESERVED_SUBDOMAINS = [
  "api",
  "compute",
  "www",
  "app",
  "admin",
  "dashboard",
  "cdn",
  "static",
  "assets",
  "mail",
  "email",
  "ftp",
  "ssh",
  "docs",
  "blog",
  "status",
  "support",
];

/**
 * A token for the workspace's repository only; without one it still starts, minus git access.
 * Asking for it also shows whether the installation still exists, so nothing checks that first.
 */
async function issueRepositoryToken(
  github: GitHubAppService,
  userId: string,
  installationId: string,
  repository: string,
) {
  try {
    const token = await github.getUserToServerToken(installationId, [repository]);
    return { installed: true, token };
  } catch (error) {
    console.error("Failed to generate GitHub App token:", error);
    // Confirmed before the user's connection is removed.
    const installed =
      !(error instanceof GitHubInstallationNotFoundError) ||
      (await github.verifyAndCleanupInstallation(userId, installationId).catch(() => true));
    return { installed, token: null };
  }
}

/**
 * Starts work that is awaited further down, alongside what comes before it. A create refused in
 * between must not leave a rejection unhandled.
 */
function startEarly<T>(work: PromiseLike<T>): Promise<T> {
  const started = Promise.resolve(work);
  started.catch(() => {});
  return started;
}

/** A free subdomain, e.g. abc12345. */
async function generateSubdomain(): Promise<string> {
  for (let attempts = 0; attempts <= 10; attempts++) {
    const subdomain = randomUUID().split("-")[0]!;
    if (isSubdomainReserved(subdomain)) continue;
    const taken = await db
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.subdomain, subdomain))
      .limit(1);
    if (!taken.length) return subdomain;
  }
  throw new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "Failed to generate unique subdomain",
  });
}

function isSubdomainReserved(subdomain: string): boolean {
  return RESERVED_SUBDOMAINS.includes(subdomain.toLowerCase());
}

function normalizeRepoUrl(url: string): string {
  const trimmed = url
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  const parsed = parseGitHubRepoUrl(trimmed);

  if (parsed) {
    return `https://github.com/${parsed.owner}/${parsed.repo}`;
  }

  return trimmed.replace(/\.git\/?$/i, "");
}

export const repositoryCredentialsSchema = z.object({
  username: z.string().trim().min(1).max(255).optional(),
  token: z.string().min(1).max(10_000),
});

export function resolveRepositoryProvisioningAuth(
  repositoryCredentials: { username?: string; token: string } | undefined,
  githubApp: { username?: string; token?: string },
) {
  if (repositoryCredentials) {
    return {
      authUsername: repositoryCredentials.username ?? "x-access-token",
      authToken: repositoryCredentials.token,
      inlineAuth: true,
    };
  }
  return {
    authUsername: githubApp.token ? githubApp.username : undefined,
    authToken: githubApp.token,
    inlineAuth: false,
  };
}

const MAX_WORKSPACE_METADATA_KEYS = 20;
/** A display name, cleaned for storage; rejected when nothing printable is left. */
export const workspaceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(WORKSPACE_NAME_MAX)
  .transform((value, ctx) => {
    try {
      return sanitizeWorkspaceName(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "Name is empty" });
      return z.NEVER;
    }
  });

export const workspaceMetadataSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_.:-]+$/, "Metadata keys may contain letters, digits, _ . : -"),
    z.string().max(500),
  )
  .refine(
    (metadata) => Object.keys(metadata).length <= MAX_WORKSPACE_METADATA_KEYS,
    `At most ${MAX_WORKSPACE_METADATA_KEYS} metadata keys`,
  );

const workspaceCreateBaseSchema = z.strictObject({
  /** Locks the name, as `rename` does. Without one, `activity` or the repository names it. */
  name: z.string().optional(),
  /** What an agent works on, e.g. a moved session's title; agents may rename it later. */
  activity: z.string().trim().min(1).max(200).optional(),
  /** Run Boat or InstaBox on GitTerm credits even when the user connected their own account. */
  useGittermCredits: z.literal(true).optional(),
  idempotencyKey: z.string().trim().min(1).max(255).optional(),
  /** Caller-owned tags, returned on the workspace and filterable in listWorkspaces. */
  metadata: workspaceMetadataSchema.optional(),
  /** Bot profile never inherits personal environment or agent configuration. */
  provisioningProfile: z.enum(["personal", "bot"]).optional(),
  /**
   * Public image to run instead of the catalog image: an OCI reference for
   * registry-backed providers, or a public template id/alias for E2B.
   */
  image: z.string().trim().min(1).max(400).optional(),
  /** Terminate automatically this long after creation, regardless of activity. 1 minute to 30 days. */
  autoTerminateAfterMs: z
    .number()
    .int()
    .min(60_000)
    .max(30 * 24 * 60 * 60 * 1000)
    .optional(),
  repo: z.string().optional(),
  branch: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[A-Za-z0-9._/-]+$/)
    .optional(),
  baseCommit: z.string().trim().min(1).max(64).optional(),
  checkoutRef: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[A-Za-z0-9._/-]+$/)
    .optional(),
  subdomain: z
    .union([
      z
        .string()
        .min(1)
        .max(63)
        .regex(/^[a-z0-9-]+$/),
      z.literal(""),
    ])
    .optional(),
  /**
   * Connections to attach, each an id from `integrations.connections.list`, an integration key
   * (`github` picks the connection covering the repository's owner), or a connection name.
   * MCP supports multiple; repository and cloud identities retain single-selection semantics.
   * Personal connections are row ids; shared ones are `<integration>:shared`, e.g. `github:shared`.
   */
  connections: z.array(z.string().min(1)).max(32).optional(),
  /**
   * Also attach the connections you marked as defaults (default true). The GitHub connection
   * covering `repo` is attached either way when `connections` names none.
   */
  defaultConnections: z.boolean().optional(),
  repositoryCredentials: repositoryCredentialsSchema.optional(),
  workspaceProfile: z.enum(WORKSPACE_PROFILES).default("standard").optional(),
  /** Keep the workspace running while idle. Spending limits still apply. */
  alwaysOn: z.boolean().optional(),
  /**
   * Start from the snapshot the caller kept of an earlier workspace for this repository
   * (see `deleteWorkspace` with `saveSnapshot`), when one fits: same provider, image and
   * machine size. Without a fitting one the workspace is created fresh, as usual.
   * On by default, except for bots; `false` always starts fresh. By default a snapshot that no
   * longer starts is replaced by a fresh start; with `true` the create fails with
   * PROJECT_SNAPSHOT_FAILED, for the caller to decide.
   */
  useProjectSnapshot: z.boolean().optional(),
  /** Per-provider selection: inline apiKey, dashboard credential by label, or dashboard default. */
  models: workspaceModelsSchema.optional(),
  /** Injected into this workspace only; never stored as dashboard environment settings. */
  environmentVariables: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(20_000))
    .refine((variables) => Object.keys(variables).length <= 50, "Too many environment variables")
    .refine(
      (variables) => Object.keys(variables).every((name) => !isReservedWorkspaceEnvKey(name)),
      "Environment variables cannot override reserved workspace keys",
    )
    .optional(),
  setup: workspaceSetupSchema.optional(),
  secretFiles: workspaceSecretFilesSchema.optional(),
  additionalAgentInstructions: z.string().trim().max(50_000).optional(),
  opencode: z
    .object({
      skills: z
        .array(
          z.object({
            name: z
              .string()
              .trim()
              .min(1)
              .max(64)
              .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
            content: z.string().min(1).max(200_000),
          }),
        )
        .max(50)
        .optional(),
      plugins: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
      config: z
        .record(z.string(), z.unknown())
        .refine((config) => JSON.stringify(config).length <= 20_000, "OpenCode config too large")
        .optional(),
    })
    .optional(),
});

const legacyWorkspaceCreateSchema = workspaceCreateBaseSchema.extend({
  agentTypeId: z.string(),
  cloudProviderId: z.string(),
  regionId: z.string().optional(),
  machineProfileId: z.uuid().optional(),
  awsAccessProfileId: z.uuid().optional(),
  persistent: z.boolean(),
});

const intentWorkspaceCreateSchema = workspaceCreateBaseSchema.extend({
  repo: z.string().trim().min(1).optional(),
  agent: z.string().trim().min(1).default("opencode").optional(),
  provider: workspaceProviderSelectionSchema.optional(),
  persistent: z.boolean().optional(),
});

export const workspaceCreateSchema = z.union([
  legacyWorkspaceCreateSchema,
  intentWorkspaceCreateSchema,
]);
type ResolvedWorkspaceCreateInput = z.infer<typeof legacyWorkspaceCreateSchema>;

function matchesRegion(
  candidate: { id: string; name: string; externalRegionIdentifier: string },
  requested: string,
): boolean {
  const normalized = requested.toLowerCase();
  return (
    candidate.id === requested ||
    candidate.name.toLowerCase() === normalized ||
    candidate.externalRegionIdentifier.toLowerCase() === normalized
  );
}

// Smallest first (Small, Standard, Large) so every size list reads in order.
const enabledMachineProfiles = {
  where: eq(machineProfile.isEnabled, true),
  orderBy: [asc(machineProfile.vcpus), asc(machineProfile.memoryGb), asc(machineProfile.name)],
};

/**
 * How to record a stop the provider made on its own. A crash or OOM closes usage as an error;
 * anything else (an expiry, a timeout) as the provider's doing.
 */
export function providerStopRecord(stopped: SandboxStopped | undefined): {
  stopSource: SessionStopSource;
  stopReason: SandboxStopped["reason"] | null;
  stopReasonDetail: string | null;
} {
  return {
    stopSource:
      stopped?.reason === "oom" || stopped?.reason === "error" ? "error" : "provider_auto",
    stopReason: stopped?.reason ?? null,
    stopReasonDetail: stopped?.detail ?? null,
  };
}

/** Whether a pause keeps the workspace's files: a persistent volume or a stateful provider pause. */
function keepsFilesWhenPaused(record: {
  persistent: boolean;
  cloudProvider: { providerKey: string } | null;
}): boolean {
  const key = record.cloudProvider?.providerKey;
  return (
    record.persistent ||
    (key !== undefined &&
      Object.hasOwn(SANDBOX_PROVIDER_PROFILES, key) &&
      SANDBOX_PROVIDER_PROFILES[key as keyof typeof SANDBOX_PROVIDER_PROFILES].capabilities
        .pause === "stateful")
  );
}

/**
 * Whether the viewer may run `workload` on a provider: implemented here, able to run that
 * workload, and allowed by their plan. Local runs workspaces on the user's own machine, outside
 * billing, and never sandboxes.
 */
export function canRunOnProvider(
  entitlements: Entitlements,
  providerKey: string | null | undefined,
  workload: ProviderWorkload,
): boolean {
  const key = (providerKey ?? "local").toLowerCase();
  if (key === "local") return workload === "workspace";
  return (
    isProviderImplemented(key) &&
    supportsWorkload(key, workload) &&
    canUseProvider(entitlements, key)
  );
}

/** The user's saved default, else the deployment's preferred provider, else the first one. */
/**
 * Whether a workspace may run on a provider: the user's own compute account there bills them
 * directly, so their plan doesn't limit it; one only users' own accounts run on needs one.
 */
export function canRunWorkspaceOn(
  entitlements: Entitlements,
  accounts: Map<string, { account: ComputeAccountView | null; hidden: boolean }>,
  providerKey: string,
): boolean {
  const own = accounts.get(providerKey);
  if (own?.hidden) return false;
  // One needing a new sign-in stays eligible, so a create says to reconnect it.
  return own?.account
    ? isProviderImplemented(providerKey) && supportsWorkload(providerKey, "workspace")
    : canRunOnProvider(entitlements, providerKey, "workspace");
}

export function pickDefaultProvider<T extends { id: string; preferredDefault: boolean }>(
  eligible: T[],
  savedProviderId: string | null | undefined,
): T | undefined {
  return (
    eligible.find((provider) => provider.id === savedProviderId) ??
    eligible.find((provider) => provider.preferredDefault) ??
    eligible[0]
  );
}

async function resolveWorkspaceCreateIntent(
  rawInput: z.infer<typeof workspaceCreateSchema>,
  userId: string,
  entitlements: Entitlements,
  savedProviderId: string | null | undefined,
): Promise<{
  input: ResolvedWorkspaceCreateInput;
  /** Rows already read here, with the provider's enabled machine profiles. */
  provider?: CloudProviderType & { machineProfiles: MachineProfileType[] };
  agent?: typeof agentType.$inferSelect;
}> {
  if ("agentTypeId" in rawInput) return { input: rawInput };

  const requestedAgent = rawInput.agent ?? "opencode";
  const [selectedAgent, providerRows] = await Promise.all([
    db.query.agentType.findFirst({
      where: and(eq(agentType.key, requestedAgent), eq(agentType.isEnabled, true)),
    }),
    db.query.cloudProvider.findMany({
      where: eq(cloudProvider.isEnabled, true),
      with: {
        regions: { where: eq(region.isEnabled, true), orderBy: [asc(region.name)] },
        machineProfiles: enabledMachineProfiles,
      },
      orderBy: [desc(cloudProvider.preferredDefault), asc(cloudProvider.name)],
    }),
  ]);
  if (!selectedAgent) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `No enabled agent matches "${requestedAgent}"`,
    });
  }

  const providerSelection = rawInput.provider;
  // The user's own compute account bills them directly, so their plan doesn't limit it.
  const accounts = rawInput.useGittermCredits
    ? new Map<string, { account: ComputeAccountView | null; hidden: boolean }>()
    : await userComputeAccounts(userId, providerRows);
  const eligibleProviders = providerRows.filter((candidate) =>
    canRunWorkspaceOn(entitlements, accounts, candidate.providerKey),
  );

  let candidates = eligibleProviders;
  if (providerSelection) {
    candidates = candidates.filter(
      (candidate) =>
        candidate.providerKey === providerSelection.type &&
        (!providerSelection.providerId || candidate.id === providerSelection.providerId),
    );
    if ("region" in providerSelection && providerSelection.region) {
      const requestedRegion = providerSelection.region;
      const regionMatches = candidates.filter((candidate) =>
        candidate.regions.some((candidateRegion) =>
          matchesRegion(candidateRegion, requestedRegion),
        ),
      );
      if (regionMatches.length > 0) candidates = regionMatches;
    }
  } else {
    const effectiveDefault = pickDefaultProvider(eligibleProviders, savedProviderId);
    candidates = effectiveDefault ? [effectiveDefault] : [];
  }

  const selectedProvider = candidates[0];
  if (!selectedProvider) {
    throw new TRPCError({ code: "NOT_FOUND", message: "No enabled provider matches this request" });
  }

  const requestedRegion =
    providerSelection && "region" in providerSelection ? providerSelection.region : undefined;
  const selectedRegion = requestedRegion
    ? selectedProvider.regions.find((candidate) => matchesRegion(candidate, requestedRegion))
    : selectedProvider.regions[0];
  if (requestedRegion && !selectedRegion) {
    throw new TRPCError({ code: "NOT_FOUND", message: "No enabled region matches this request" });
  }

  // Translate the requested machine; resolveMachineSelection enforces policy and plan.
  // It also picks the default, which can be smaller on some plans, when a name asks for that.
  const requestedMachine =
    providerSelection?.machine &&
    !meansDefault(selectedProvider.machineProfiles, providerSelection.machine.key)
      ? providerSelection.machine
      : undefined;
  const selectedMachine =
    requestedMachine?.type === "profile"
      ? (selectedProvider.machineProfiles.find(
          (candidate) => candidate.id === requestedMachine.key,
        ) ?? findMachine(selectedProvider.machineProfiles, requestedMachine.key))
      : undefined;
  if (requestedMachine?.type === "profile" && !selectedMachine) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `No enabled machine profile matches "${requestedMachine.key}"`,
    });
  }

  const { agent: _agent, provider: _provider, ...workspaceInput } = rawInput;
  return {
    input: {
      ...workspaceInput,
      agentTypeId: selectedAgent.id,
      cloudProviderId: selectedProvider.id,
      regionId: selectedRegion?.id,
      machineProfileId: selectedMachine?.id,
      awsAccessProfileId:
        providerSelection?.type === "aws" ? providerSelection.accessProfile : undefined,
      persistent: rawInput.persistent ?? selectedProvider.autoPersistent,
    },
    provider: selectedProvider,
    agent: selectedAgent,
  };
}

const WINDOWS_WORKSPACE_MESSAGE =
  "Windows machines run sandboxes only right now. Choose another machine.";

/**
 * Why a profile can't run a workspace, or null. InstaBox and managed Gitterm Compute Windows
 * machines run sandboxes only (Daytona has native Windows workspace provisioning), and an
 * InstaBox Mac needs the admin to have accepted the 24-hour minimum lease.
 */
export function workspaceProfileBlock(
  providerKey: string | null,
  profile: Pick<MachineProfileType, "providerOptions">,
  instaboxMacs: boolean,
): string | null {
  if (
    (providerKey === "instabox" || providerKey === "gitterm") &&
    machineSpecs(profile).os === "windows"
  )
    return WINDOWS_WORKSPACE_MESSAGE;
  if (isInstaboxMacProfile(providerKey, profile) && !instaboxMacs)
    return INSTABOX_MAC_LEASE_MESSAGE;
  return null;
}

/**
 * The sizes the admin's policy offers on a provider, flagged with whether the
 * viewer's plan may use them, so locked sizes can be shown as upgrades.
 */
export function describeMachineProfiles(
  provider: Pick<CloudProviderType, "machineSelectionPolicy" | "providerKey"> & {
    machineProfiles: MachineProfileType[];
  },
  entitlements: Entitlements,
  /** Hourly price per profile id in millionths of a dollar; null without billing. */
  prices: Map<string, number> | null,
  instaboxMacs: boolean,
) {
  return describeMachines(
    provider.machineProfiles.filter(
      (p) =>
        !p.providerOptions.gpu && !workspaceProfileBlock(provider.providerKey, p, instaboxMacs),
    ),
    provider.machineSelectionPolicy.mode,
    entitlements.machineAccess,
    prices,
  );
}

/**
 * Pick the machine for a new workspace. The admin's selection policy and the
 * user's plan both apply here, whichever path (dashboard, SDK, bot) created it.
 */
async function resolveMachineSelection(
  provider: CloudProviderType & { machineProfiles?: MachineProfileType[] },
  entitlements: Entitlements,
  requested: { machineProfileId?: string },
  /** On the user's own compute account: any size, and Macs whose lease they accept by choosing. */
  userAccount = false,
): Promise<MachineProfileType | undefined> {
  const mode = provider.machineSelectionPolicy.mode;
  const access = userAccount ? "any" : entitlements.machineAccess;

  const profiles =
    provider.machineProfiles ??
    (await db.query.machineProfile.findMany({
      ...enabledMachineProfiles,
      where: and(enabledMachineProfiles.where, eq(machineProfile.cloudProviderId, provider.id)),
    }));
  const instaboxMacs =
    provider.providerKey === "instabox" && (userAccount || (await instaboxMacsAllowed()));
  const requestedProfile = profiles.find((p) => p.id === requested.machineProfileId);
  const blocked =
    requestedProfile && workspaceProfileBlock(provider.providerKey, requestedProfile, instaboxMacs);
  if (blocked) throw new TRPCError({ code: "BAD_REQUEST", message: blocked });
  const selectable = getSelectableMachineProfiles(
    profiles.filter((p) => !workspaceProfileBlock(provider.providerKey, p, instaboxMacs)),
    mode,
    access,
  );
  if (!requested.machineProfileId) {
    const selected = getDefaultMachineProfile(selectable);
    if (profiles.length && !selected)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "No default machine is available. Choose an eligible machine.",
      });
    return selected;
  }

  const profile = selectable.find((candidate) => candidate.id === requested.machineProfileId);
  if (profile?.providerOptions.gpu)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This GPU is ephemeral. Choose a sandbox for GPU jobs or a persistent workspace machine.",
    });
  if (profile) return profile;
  if (profiles.some((candidate) => candidate.id === requested.machineProfileId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        access === "smallest"
          ? "Your plan can only use a provider's smallest machine size. Upgrade to use larger machines."
          : "This provider uses a fixed machine size",
    });
  }
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: "Selected machine profile is not available for this provider",
  });
}

async function getConfiguredDefaultRegionIdentifier(
  provider: CloudProviderType,
): Promise<string | undefined> {
  if (!provider.providerConfigId) {
    return undefined;
  }

  const providerConfig = await getProviderConfigService().getProviderConfigById(
    provider.providerConfigId,
  );
  if (!providerConfig) {
    return undefined;
  }

  const defaultRegionIdentifier =
    providerConfig.config.defaultTargetRegion?.trim() ??
    providerConfig.config.defaultRegion?.trim();

  return defaultRegionIdentifier || undefined;
}

/** Another call is restarting the workspace, or already has: join that instead of failing. */
type RestartResult = {
  success: boolean;
  message: string;
  status: "running" | "pending";
  fromDisk?: boolean;
};

const joinRestart = (status: string): RestartResult | null =>
  status === "running" || status === "pending"
    ? {
        success: true,
        message: status === "running" ? "Workspace is running" : "Workspace restarting",
        status,
      }
    : null;

async function startPausedWorkspace(
  record: typeof workspace.$inferSelect,
  identity: Parameters<typeof completeWorkspaceRestart>[3],
  action: "resume" | "restart",
  mode?: "disk",
): Promise<RestartResult> {
  const providerKey = parseSandboxHandle(record.externalInstanceId)?.provider;
  if (mode && providerKey !== "e2b" && providerKey !== "gitterm") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This workspace cannot restart from disk.",
    });
  }
  const billing = await getBilling();
  // On the user's own compute account they pay the provider, so GitTerm credits don't apply.
  const userAccount = Boolean(record.providerConnectionId);
  if (!userAccount) {
    const allowance = await billing.checkRunAllowance(record.userId, {
      action,
      workspaceId: record.id,
      machineProfileId: record.machineProfileId,
    });
    if (!allowance.allowed) throw new TRPCError({ code: "FORBIDDEN", message: allowance.reason });
  }

  const [provider] = await db
    .select()
    .from(cloudProvider)
    .where(eq(cloudProvider.id, record.cloudProviderId));
  if (!provider)
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Cloud provider not found" });
  let regionIdentifier: string | undefined;
  if (provider.supportsRegions && record.regionId) {
    const [workspaceRegion] = await db.select().from(region).where(eq(region.id, record.regionId));
    if (!workspaceRegion && action === "restart") {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Region not found" });
    }
    regionIdentifier = workspaceRegion?.externalRegionIdentifier;
  }
  const compute = await getProviderByCloudProviderId(provider.providerKey, provider.id);
  const claimLease = operationLease();
  const imageRecord = await db.query.image.findFirst({
    where: eq(image.id, record.imageId),
    with: { agentType: true },
  });
  const isSandbox = imageRecord?.agentType.key === SANDBOX_AGENT_KEY;
  // Paused ones don't count toward the running limit, so resuming one has to check it. Local
  // workspaces and those on the user's own compute account use none of our compute.
  const limit =
    provider.providerKey === "local" || userAccount
      ? { kind: "workspace" as const, max: null }
      : runningLimit(
          await billing.getEntitlements(record.userId),
          isSandbox ? "sandbox" : "workspace",
        );
  const [claimed] = await startWithinLimit(record.userId, limit, () =>
    updateWorkspaceStatusAndInvalidate(
      and(
        eq(workspace.id, record.id),
        eq(workspace.userId, record.userId),
        eq(workspace.status, "paused"),
      ),
      { status: "pending", updatedAt: new Date(), operationLeaseUntil: claimLease },
    ),
  );
  if (!claimed) {
    const [current] = await db
      .select({ status: workspace.status })
      .from(workspace)
      .where(eq(workspace.id, record.id));
    const startedElsewhere = joinRestart(current?.status ?? "");
    if (startedElsewhere) return startedElsewhere;
    if (action === "resume" && current?.status === "terminated") {
      throw new WorkspaceLifecycleTRPCError(
        "WORKSPACE_TERMINATED",
        "Workspace cannot be restarted.",
      );
    }
    throw new TRPCError({ code: "CONFLICT", message: "Workspace is no longer paused" });
  }

  const startedAt = Date.now();
  const recordResume = async (outcome: "success" | "failure") =>
    (await getBilling()).recordObservation({
      type: "resume_result",
      userId: record.userId,
      workspaceId: record.id,
      providerKey: provider.providerKey,
      outcome,
      latencyMs: Date.now() - startedAt,
      reasonCode: outcome === "failure" ? "provider_error" : undefined,
    });
  return holdWorkspaceOperation(
    record.id,
    async () => {
      let recovery: Parameters<ComputeProvider["resumeWorkspace"]>[3];
      let resumed = false;
      try {
        if (
          providerKey &&
          [
            "e2b",
            "daytona",
            "vercel",
            "boat",
            "exedev",
            "blaxel",
            "boxd",
            "instabox",
            "gitterm",
          ].includes(providerKey)
        ) {
          if (mode || (imageRecord && !isSandbox)) {
            recovery = {
              mode,
              env: {
                WORKSPACE_ID: record.id,
                WORKSPACE_API_URL,
                WORKSPACE_PROVIDER: providerKey,
                WORKSPACE_AUTH_TOKEN: workspaceJWT.generateToken(
                  record.id,
                  record.userId,
                  ["workspace:read", "workspace:name", "workspace:sessions", "port:*"],
                  "workspace",
                  record.authVersion,
                ),
                WORKSPACE_AGENT_AUTH_TOKEN: workspaceJWT.generateToken(
                  record.id,
                  record.userId,
                  ["agent:credential"],
                  "agent",
                  record.authVersion,
                ),
              },
            };
            if (imageRecord?.agentType.provisionerKey === "opencode" && record.serverPassword) {
              const password = decryptWorkspacePassword(record.serverPassword, record);
              recovery.env.OPENCODE_PASSWORD = password;
              recovery.health = {
                path: "/api/info",
                port: OPENCODE_SERVE_PORT,
                headers: {
                  authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
                },
              };
              if (record.upstreamUrl && providerKey === "exedev") {
                recovery.route = {
                  url: record.upstreamUrl,
                  headers: (await getWorkspaceRouteAccess(record.id, null)) ?? {},
                };
              }
            }
          }
        }
        const result = await compute.resumeWorkspace(
          record.externalInstanceId,
          regionIdentifier,
          record.externalRunningDeploymentId ?? undefined,
          recovery,
        );
        resumed = true;
        await relaunchWorkspaceSetup(compute, record, provider.providerKey, !!recovery);
        const status = await completeWorkspaceRestart(
          record,
          recovery || provider.restartSettlement === "immediate" ? "running" : "pending",
          result,
          identity,
          !!recovery,
        );
        void recordResume("success");
        return {
          success: true,
          message:
            status === "running" ? "Workspace restarted successfully" : "Workspace restarting",
          status,
          fromDisk: result?.fromDisk,
        };
      } catch (error) {
        void recordResume("failure");
        if (recovery && resumed) {
          const [current] = await db
            .select({ status: workspace.status })
            .from(workspace)
            .where(eq(workspace.id, record.id));
          if (current?.status === "pending") {
            await compute
              .pauseWorkspace(
                record.externalInstanceId,
                regionIdentifier,
                record.externalRunningDeploymentId ?? undefined,
              )
              .catch((cause) =>
                console.error("Could not pause workspace after restart failed:", cause),
              );
          }
        }
        await updateWorkspaceStatusAndInvalidate(
          and(eq(workspace.id, record.id), eq(workspace.status, "pending")),
          { status: "paused", updatedAt: new Date() },
        );
        if (error instanceof SandboxProviderError && error.code === "disk_resume_required") {
          throw new WorkspaceLifecycleTRPCError(
            "WORKSPACE_DISK_RESUME_REQUIRED",
            "The workspace cannot resume from memory. Confirm Restart from disk in the dashboard, or use --from-disk with the gitterm CLI.",
            "CONFLICT",
          );
        }
        if (error instanceof SandboxProviderError && error.code === "disk_unavailable") {
          throw new WorkspaceLifecycleTRPCError("WORKSPACE_NON_RECOVERABLE", error.message);
        }
        if (record.providerConnectionId && isOAuthSandboxProvider(provider.providerKey)) {
          const translated = await translateComputeAccountError(error, {
            provider: provider.providerKey,
            canUseGittermCredits: false,
          });
          if (translated instanceof ComputeAccountTRPCError) throw translated;
        }
        if (error instanceof TRPCError) throw error;
        if (action === "resume") {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "WORKSPACE_RESTART_FAILED: provider could not restart the workspace",
            cause: error,
          });
        }
        throw error;
      }
    },
    claimLease,
  );
}

const computeAccountColumns = {
  columns: { providerKey: true, accountLabel: true, status: true },
} as const;

/** The user's own compute account a workspace runs on, or null for GitTerm's. */
function presentComputeAccount(
  connection: { providerKey: string; accountLabel: string | null; status: string } | null,
): {
  provider: OAuthSandboxProviderKey;
  label: string | null;
  status: ComputeAccountView["status"];
} | null {
  if (!connection || !isOAuthSandboxProvider(connection.providerKey)) return null;
  return {
    provider: connection.providerKey,
    label: connection.accountLabel,
    // A reconnect in progress keeps the grant it replaces.
    status: connection.status === "needs_reauth" ? "needs_reauth" : "connected",
  };
}

export const workspaceRouter = router({
  ...opencodeConnectionProcedures,
  listUserInstallations: accountProcedure("workspace:read").query(async ({ ctx }) => {
    const userId = ctx.session.user.id;

    if (!userId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "User not authenticated",
      });
    }
    if (
      !(await integrationPolicy("github")).enabled ||
      (await githubRepositoryMode())?.mode !== "app"
    )
      return { success: true, installations: [] };

    const installations = await db
      .select()
      .from(gitIntegration)
      .innerJoin(
        githubAppInstallation,
        eq(gitIntegration.providerInstallationId, githubAppInstallation.installationId),
      )
      .where(
        and(
          eq(gitIntegration.userId, userId),
          eq(githubAppInstallation.userId, userId),
          eq(gitIntegration.active, true),
        ),
      );

    return {
      success: true,
      installations,
    };
  }),

  /**
   * Get the current user's subdomain permissions.
   * Used by the frontend to conditionally show subdomain input fields.
   */
  getSubdomainPermissions: protectedProcedure.query(async ({ ctx }) => {
    const entitlements = await (await getBilling()).getEntitlements(ctx.session.user.id);
    return { canUseCustomCloudSubdomain: entitlements.customSubdomain };
  }),

  // List all agent types
  listAgentTypes: accountProcedure("workspace:read")
    .input(
      z
        .object({
          serverOnly: z.boolean().optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      let whereClause: SQL<unknown> | undefined = eq(agentType.isEnabled, true);

      if (input?.serverOnly) {
        whereClause = and(whereClause, eq(agentType.serverOnly, true));
      }

      try {
        const types = await db.select().from(agentType).where(whereClause);
        return {
          success: true,
          agentTypes: types,
        };
      } catch (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to fetch agent types",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  // List cloud providers
  listCloudProviders: accountProcedure("workspace:read")
    .input(
      z
        .object({
          localOnly: z.boolean().optional(),
          cloudOnly: z.boolean().optional(),
          sandboxOnly: z.boolean().optional(),
          nonSandboxOnly: z.boolean().optional(),
          /** Only providers that can run this, such as `workspace` for the workspace pickers. */
          workload: z.enum(["workspace", "sandbox"]).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      let whereClause: SQL<unknown> | undefined = eq(cloudProvider.isEnabled, true);

      if (input?.localOnly) {
        whereClause = and(whereClause, eq(cloudProvider.name, "Local"));
      }

      if (input?.cloudOnly) {
        whereClause = and(whereClause, ne(cloudProvider.name, "Local"));
      }

      if (input?.sandboxOnly) {
        whereClause = and(whereClause, eq(cloudProvider.isSandbox, true));
      }

      if (input?.nonSandboxOnly) {
        whereClause = and(whereClause, eq(cloudProvider.isSandbox, false));
      }

      try {
        const providers = await db.query.cloudProvider.findMany({
          where: whereClause,
          with: {
            regions: {
              where: eq(region.isEnabled, true),
              orderBy: [asc(region.name)],
            },
            machineProfiles: enabledMachineProfiles,
          },
          orderBy: [desc(cloudProvider.preferredDefault), asc(cloudProvider.name)],
        });

        // Billing decides which providers and sizes the viewer may use, and prices them.
        const billing = await getBilling();
        const [entitlements, prices] = await Promise.all([
          billing.getEntitlements(ctx.session.user.id),
          billing.getMachinePrices(
            providers.flatMap((provider) => provider.machineProfiles.map((profile) => profile.id)),
          ),
        ]);
        const instaboxMacs = providers.some((provider) => provider.providerKey === "instabox")
          ? await instaboxMacsAllowed()
          : false;
        const accounts = await userComputeAccounts(ctx.session.user.id, providers);
        const workloadsOf = (providerKey: string | null): ProviderWorkload[] =>
          (["workspace", "sandbox"] as const).filter((workload) =>
            // The user's own account bills them directly, so their plan doesn't limit it.
            accounts.get(providerKey ?? "")?.account
              ? isProviderImplemented(providerKey!) && supportsWorkload(providerKey!, workload)
              : canRunOnProvider(entitlements, providerKey, workload),
          );
        const planVisibleProviders = providers.filter((provider) => {
          // Not hosted by GitTerm and not connected: the user connects it in Compute settings.
          if (accounts.get(provider.providerKey)?.hidden) return false;
          const workloads = workloadsOf(provider.providerKey);
          return input?.workload ? workloads.includes(input.workload) : workloads.length > 0;
        });

        const providersWithEditorSupport = await Promise.all(
          planVisibleProviders.map(async (provider) => {
            let regions = provider.regions;
            const account = accounts.get(provider.providerKey)?.account ?? null;

            if (provider.providerKey === "aws") {
              // AWS providers are region-scoped (one cloud_provider row per region).
              // The pinned region is the region row attached to this provider.
              // We oldest-first sort to make this deterministic across legacy data
              // where multiple region rows may be attached.
              const sorted = [...regions].toSorted(
                (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
              );
              regions = sorted.slice(0, 1);
            } else if (
              provider.supportsRegions &&
              !provider.allowUserRegionSelection &&
              regions.length > 0
            ) {
              const configuredDefaultRegionIdentifier =
                await getConfiguredDefaultRegionIdentifier(provider);

              const lockedRegion = configuredDefaultRegionIdentifier
                ? regions.find(
                    (providerRegion) =>
                      providerRegion.externalRegionIdentifier === configuredDefaultRegionIdentifier,
                  )
                : regions[0];

              regions = lockedRegion ? [lockedRegion] : regions.slice(0, 1);
            }

            return {
              ...provider,
              awsAccessProfiles:
                provider.providerKey === "aws" && provider.providerConfigId
                  ? getAwsAccessProfiles(
                      (
                        await getProviderConfigService().getProviderConfigById(
                          provider.providerConfigId,
                        )
                      )?.config ?? {},
                    )
                  : [],
              regions,
              // Only Gitterm's own sizes have prices; other providers' sizes, local compute
              // and the user's own account need none.
              // A connection needing a new sign-in shows GitTerm's sizes: that is where it can run.
              machineProfiles:
                account?.status === "connected"
                  ? describeMachineProfiles(
                      provider,
                      { ...entitlements, machineAccess: "any" },
                      null,
                      // Choosing a Mac on their own account accepts its 24-hour lease.
                      true,
                    )
                  : describeMachineProfiles(
                      provider,
                      entitlements,
                      billing.enabled && provider.providerKey === COMPUTE_PROVIDER_KEY
                        ? prices
                        : null,
                      instaboxMacs,
                    ),
              sshAccessSupport: normalizeProvidersshAccessSupport(provider.sshAccessSupport),
              workloads: workloadsOf(provider.providerKey),
              /** The user's own compute account on this provider, when connected. */
              account,
            };
          }),
        );

        return {
          success: true,
          cloudProviders: providersWithEditorSupport,
        };
      } catch (error) {
        console.error("Failed to fetch cloud providers", error);
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to fetch cloud providers",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  getWorkspaceCatalog: accountProcedure("workspace:read").query(async ({ ctx }) => {
    const billing = await getBilling();
    const entitlements = await billing.getEntitlements(ctx.session.user.id);
    const [currentUser, agents, providers, images] = await Promise.all([
      db.query.user.findFirst({ where: eq(user.id, ctx.session.user.id) }),
      db.query.agentType.findMany({
        where: eq(agentType.isEnabled, true),
        orderBy: [asc(agentType.name)],
      }),
      db.query.cloudProvider.findMany({
        where: eq(cloudProvider.isEnabled, true),
        with: {
          regions: { where: eq(region.isEnabled, true), orderBy: [asc(region.name)] },
          machineProfiles: enabledMachineProfiles,
        },
        orderBy: [desc(cloudProvider.preferredDefault), asc(cloudProvider.name)],
      }),
      db.query.image.findMany({ where: eq(image.isEnabled, true) }),
    ]);

    // Daytona Tier 1/2 orgs block workspace -> API egress, so in-workspace
    // features (scoped CLI, credential refresh) are unavailable there.
    const daytonaWorkspaceApiAccess = providers.some(
      (provider) => provider.providerKey?.toLowerCase() === "daytona",
    )
      ? (
          (await getProviderConfigService().getProviderConfigForUse("daytona")) as {
            tier3NetworkAccess?: boolean;
          } | null
        )?.tier3NetworkAccess === true
      : true;

    const instaboxMacs = providers.some((provider) => provider.providerKey === "instabox")
      ? await instaboxMacsAllowed()
      : false;

    const accounts = await userComputeAccounts(ctx.session.user.id, providers);
    // The catalog lists cloud providers only: local has no provider key. The user's own compute
    // account bills them directly, so their plan doesn't limit it.
    const catalogEligible = (providerKey: string) =>
      providerKeySchema.safeParse(providerKey).success &&
      canRunWorkspaceOn(entitlements, accounts, providerKey);
    const effectiveDefaultProvider = pickDefaultProvider(
      providers.filter((provider) => catalogEligible(provider.providerKey)),
      currentUser?.defaultCloudProviderId,
    );

    const awsProfiles = new Map(
      await Promise.all(
        providers
          .filter((provider) => provider.providerKey === "aws" && provider.providerConfigId)
          .map(
            async (provider) =>
              [
                provider.id,
                getAwsAccessProfiles(
                  (
                    await getProviderConfigService().getProviderConfigById(
                      provider.providerConfigId!,
                    )
                  )?.config ?? {},
                ),
              ] as const,
          ),
      ),
    );
    const prices = await billing.getMachinePrices(
      providers.flatMap((provider) => provider.machineProfiles.map((profile) => profile.id)),
    );
    const catalogProviders = providers.flatMap((provider) => {
      const parsedKey = providerKeySchema.safeParse(provider.providerKey);
      if (!parsedKey.success || !catalogEligible(parsedKey.data)) return [];

      const agentKeys = agents
        .filter((agent) =>
          images.some(
            (candidateImage) =>
              candidateImage.agentTypeId === agent.id &&
              imageSupportsProvider(
                parsedKey.data,
                candidateImage.providerMetadata as ImageProviderMetadata,
              ),
          ),
        )
        .map((agent) => agent.key);

      if (agentKeys.length === 0) return [];

      return [
        {
          id: provider.id,
          type: parsedKey.data,
          name: provider.name,
          accessProfiles: awsProfiles.get(provider.id) ?? [],
          isDefault: provider.id === effectiveDefaultProvider?.id,
          persistence: provider.supportsPersistence
            ? provider.autoPersistent
              ? ("required" as const)
              : ("optional" as const)
            : ("unsupported" as const),
          regionSelection: !provider.supportsRegions
            ? ("none" as const)
            : provider.allowUserRegionSelection
              ? ("user" as const)
              : ("admin" as const),
          regions: provider.regions.map((providerRegion) => ({
            id: providerRegion.id,
            key: providerRegion.externalRegionIdentifier,
            name: providerRegion.name,
            location: providerRegion.location,
          })),
          location: provider.location,
          machines: (accounts.get(provider.providerKey)?.account?.status === "connected"
            ? describeMachineProfiles(
                provider,
                { ...entitlements, machineAccess: "any" },
                null,
                true,
              )
            : describeMachineProfiles(
                provider,
                entitlements,
                billing.enabled && provider.providerKey === COMPUTE_PROVIDER_KEY ? prices : null,
                instaboxMacs,
              )
          )
            .filter((profile) => profile.available)
            .map(({ available: _available, ...profile }) => profile),
          agentKeys,
          ssh: normalizeProvidersshAccessSupport(provider.sshAccessSupport).supported,
          workspaceApiAccess: parsedKey.data === "daytona" ? daytonaWorkspaceApiAccess : true,
        },
      ];
    });

    return {
      agents: agents.map((agent) => ({
        id: agent.id,
        key: agent.key,
        provisionerKey: agent.provisionerKey,
        name: agent.name,
        description: agent.description,
        serverOnly: agent.serverOnly,
      })),
      providers: catalogProviders,
    };
  }),

  // List all workspaces for the authenticated user (paginated)
  listWorkspaces: accountProcedure("workspace:read")
    .input(
      z
        .object({
          limit: z.number().min(1).max(100).default(12),
          offset: z.number().min(0).default(0),
          status: z.enum(["all", "active", "terminated"]).default("active"),
          /** Only workspaces whose metadata contains every given key/value. */
          metadata: workspaceMetadataSchema.optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { limit = 12, offset = 0, status = "active", metadata } = input ?? {};

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      try {
        // Build where clause based on status filter
        const statusOnlyCondition =
          status === "all"
            ? eq(workspace.userId, userId)
            : status === "terminated"
              ? and(eq(workspace.userId, userId), eq(workspace.status, "terminated"))
              : and(
                  eq(workspace.userId, userId),
                  or(
                    eq(workspace.status, "running"),
                    eq(workspace.status, "pending"),
                    eq(workspace.status, "paused"),
                  ),
                );
        const scopedStatusCondition = ctx.botIdentity
          ? and(statusOnlyCondition, eq(workspace.botId, ctx.botIdentity.id))
          : statusOnlyCondition;
        const statusCondition =
          metadata && Object.keys(metadata).length > 0
            ? and(
                scopedStatusCondition,
                sql`${workspace.metadata} @> ${JSON.stringify(metadata)}::jsonb`,
              )
            : scopedStatusCondition;

        // Get total count using efficient COUNT query
        const [countResult] = await db
          .select({ count: sql<number>`count(*)` })
          .from(workspace)
          .where(statusCondition);

        const total = Number(countResult?.count ?? 0);

        // Fetch paginated workspaces
        const workspaces = await db.query.workspace.findMany({
          where: statusCondition,
          with: {
            image: {
              with: {
                agentType: true,
              },
            },
            cloudProvider: true,
            providerConnection: computeAccountColumns,
          },
          orderBy: (workspaceTable, { desc: descending }) =>
            status === "terminated"
              ? [descending(workspaceTable.terminatedAt), descending(workspaceTable.startedAt)]
              : [descending(workspaceTable.startedAt)],
          limit,
          offset,
        });

        return {
          success: true,
          workspaces: workspaces.map(({ providerConnection, ...record }) => ({
            ...record,
            serverPassword: null,
            hasAccessCredential: Boolean(record.serverPassword),
            keepsFilesWhenPaused: keepsFilesWhenPaused(record),
            computeAccount: presentComputeAccount(providerConnection),
          })),
          pagination: {
            total,
            limit,
            offset,
            hasMore: offset + workspaces.length < total,
          },
        };
      } catch (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to fetch workspaces",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  getWorkspace: accountProcedure("workspace:read")
    .input(z.object({ workspaceId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      try {
        const workspaceRecord = await db.query.workspace.findFirst({
          where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
          with: {
            image: {
              with: {
                agentType: true,
              },
            },
            providerConnection: computeAccountColumns,
          },
        });

        if (!workspaceRecord) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Workspace not found",
          });
        }

        const { providerConnection, ...record } = workspaceRecord;
        return {
          success: true,
          workspace: {
            ...record,
            serverPassword: null,
            hasAccessCredential: Boolean(record.serverPassword),
            computeAccount: presentComputeAccount(providerConnection),
          },
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to fetch workspace",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  getAccessCredential: protectedProcedure
    .input(z.object({ workspaceId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const workspaceRecord = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, ctx.session.user.id)),
        columns: { id: true, userId: true, serverPassword: true },
      });
      if (!workspaceRecord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      }
      ctx.honoContext.header("Cache-Control", "no-store, private");
      return {
        credential: decryptServerPasswordSafe(workspaceRecord.serverPassword, workspaceRecord),
      };
    }),

  /**
   * Mint a fresh agent access credential (e.g. a T3 pairing token — they are
   * one-time, so pairing a second device needs a new one). Only supported for
   * agents that issue their own credentials, on providers that can exec.
   */
  regenerateAccessCredential: protectedProcedure
    .input(z.object({ workspaceId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      const workspaceRecord = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
        with: {
          image: {
            with: {
              agentType: true,
            },
          },
        },
      });

      if (!workspaceRecord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      }

      if (workspaceRecord.status !== "running") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Workspace must be running to generate a new pairing link",
        });
      }

      const agent = getAgentProvisioner(workspaceRecord.image.agentType.provisionerKey);
      if (!agent.accessCredentialCommand) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This agent does not issue pairing credentials",
        });
      }

      const [provider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, workspaceRecord.cloudProviderId));

      if (!provider) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Cloud provider not found" });
      }

      const computeProvider = await getProviderByCloudProviderId(provider.providerKey, provider.id);

      if (!computeProvider.execCommand) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This provider cannot generate new pairing links; restart the workspace instead",
        });
      }

      const result = await computeProvider.execCommand(
        workspaceRecord.externalInstanceId,
        agent.accessCredentialCommand,
      );

      const credential = result.stdout.trim();
      if (result.exitCode !== 0 || !credential) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to generate a new pairing token",
        });
      }

      await updateWorkspaceByIdAndInvalidate(input.workspaceId, {
        serverPassword: encryptWorkspacePassword(credential, workspaceRecord),
      });

      ctx.honoContext.header("Cache-Control", "no-store, private");
      return { success: true, credential };
    }),

  /**
   * Run a shell command in the owner's running workspace, as the agent's user, and return
   * its exit code and output. Owners can already do anything there through the agent, so
   * this adds no access; it is how the CLI moves agent sessions in and out.
   */
  execCommand: accountProcedure("workspace:access")
    .input(z.object({ workspaceId: z.uuid(), command: z.string().min(1).max(120_000) }))
    .mutation(async ({ ctx, input }) => {
      const workspaceRecord = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, ctx.session.user.id)),
        columns: { status: true, cloudProviderId: true, externalInstanceId: true },
      });
      if (!workspaceRecord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      }
      if (workspaceRecord.status !== "running") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Workspace must be running" });
      }
      const [provider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, workspaceRecord.cloudProviderId));
      if (!provider) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Cloud provider not found" });
      }
      const computeProvider = await getProviderByCloudProviderId(provider.providerKey, provider.id);
      if (!computeProvider.execCommand) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${provider.name} workspaces can't run commands from GitTerm`,
        });
      }
      await recordWorkspaceActivity(input.workspaceId);
      const result = await computeProvider.execCommand(
        workspaceRecord.externalInstanceId,
        input.command,
      );
      ctx.honoContext.header("Cache-Control", "no-store, private");
      return { exitCode: result.exitCode, stdout: result.stdout };
    }),

  getWorkspaceSSHAccess: protectedProcedure
    .input(
      z.object({
        workspaceId: z.uuid(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      const [workspaceRecord] = await db
        .select()
        .from(workspace)
        .where(and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)))
        .limit(1);

      if (!workspaceRecord) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      if (!workspaceRecord.editorAccessEnabled) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Editor access is not enabled for this workspace.",
        });
      }

      if (workspaceRecord.status !== "running") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Start the workspace before generating editor SSH access.",
        });
      }

      const [providerRecord] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, workspaceRecord.cloudProviderId))
        .limit(1);

      if (!providerRecord) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Workspace provider not found",
        });
      }

      let regionIdentifier: string | undefined;

      if (workspaceRecord.regionId) {
        const [workspaceRegion] = await db
          .select()
          .from(region)
          .where(eq(region.id, workspaceRecord.regionId))
          .limit(1);
        regionIdentifier = workspaceRegion?.externalRegionIdentifier;
      }

      try {
        const computeProvider = await getProviderByCloudProviderId(
          providerRecord.providerKey,
          providerRecord.id,
        );
        const access = await computeProvider.getWorkspaceSSHAccess({
          workspaceId: workspaceRecord.id,
          userId,
          externalServiceId: workspaceRecord.externalInstanceId,
          subdomain: workspaceRecord.subdomain ?? workspaceRecord.id,
          projectPathHint: buildProjectPathHint(workspaceRecord.repositoryUrl),
          regionIdentifier,
          existingConnection: workspaceRecord.sshConnection ?? undefined,
        });

        if (access.connection) {
          await db
            .update(workspace)
            .set({
              sshConnection: access.connection,
              updatedAt: new Date(),
            })
            .where(eq(workspace.id, workspaceRecord.id));
        }

        return {
          success: true,
          access,
          workspaceProfile: workspaceRecord.workspaceProfile,
        };
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            error instanceof Error ? error.message : "Failed to generate editor access details",
        });
      }
    }),

  // Create or update environment variables for a workspace
  createEnvironmentVariables: protectedProcedure
    .input(
      z.object({
        agentTypeId: z.string().min(1, "Agent type ID is required"),
        environmentVariables: z
          .record(z.string(), z.string())
          .refine((obj) => Object.keys(obj).length > 0, {
            message: "Environment variables cannot be empty",
          }),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      try {
        // Check if environment variables already exist
        const existingVars = await db
          .select()
          .from(workspaceEnvironmentVariables)
          .where(
            and(
              eq(workspaceEnvironmentVariables.userId, userId),
              eq(workspaceEnvironmentVariables.agentTypeId, input.agentTypeId),
            ),
          );

        if (existingVars.length > 0) {
          // Update existing environment variables
          const [updatedVars] = await db
            .update(workspaceEnvironmentVariables)
            .set({
              environmentVariables: sealWorkspaceEnvironment(
                input.environmentVariables,
                existingVars[0]!,
              ),
              updatedAt: new Date(),
            })
            .where(eq(workspaceEnvironmentVariables.id, existingVars[0]!.id))
            .returning();

          return {
            success: true,
            message: "Environment variables updated successfully",
            environmentVariables: updatedVars
              ? {
                  ...updatedVars,
                  environmentVariables: maskWorkspaceEnvironment(
                    updatedVars.environmentVariables,
                    updatedVars,
                  ),
                }
              : updatedVars,
          };
        } else {
          // Create new environment variables
          const identity = { id: randomUUID(), userId, agentTypeId: input.agentTypeId };
          const [newVars] = await db
            .insert(workspaceEnvironmentVariables)
            .values({
              ...identity,
              environmentVariables: sealWorkspaceEnvironment(input.environmentVariables, identity),
            })
            .returning();

          return {
            success: true,
            message: "Environment variables created successfully",
            environmentVariables: newVars
              ? {
                  ...newVars,
                  environmentVariables: maskWorkspaceEnvironment(
                    newVars.environmentVariables,
                    newVars,
                  ),
                }
              : newVars,
          };
        }
      } catch (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to create or update environment variables",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  // Get environment variables for a specific agent type
  getEnvironmentVariables: protectedProcedure
    .input(
      z.object({
        agentTypeId: z.string().min(1, "Agent type ID is required"),
      }),
    )
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      try {
        const vars = await db
          .select()
          .from(workspaceEnvironmentVariables)
          .where(
            and(
              eq(workspaceEnvironmentVariables.userId, userId),
              eq(workspaceEnvironmentVariables.agentTypeId, input.agentTypeId),
            ),
          );

        if (vars.length === 0) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Environment variables not found for this agent type",
          });
        }
        return {
          success: true,
          environmentVariables: {
            ...vars[0]!,
            environmentVariables: maskWorkspaceEnvironment(vars[0]!.environmentVariables, vars[0]!),
          },
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to fetch environment variables",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  // List all environment variables for the authenticated user
  listEnvironmentVariables: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;

    if (!userId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "User not authenticated",
      });
    }

    try {
      const vars = await db
        .select()
        .from(workspaceEnvironmentVariables)
        .where(eq(workspaceEnvironmentVariables.userId, userId));

      return {
        success: true,
        environmentVariables: vars.map((entry) => ({
          ...entry,
          environmentVariables: maskWorkspaceEnvironment(entry.environmentVariables, entry),
        })),
      };
    } catch (error) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to fetch environment variables",
        cause: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }),

  // Delete environment variables
  deleteEnvironmentVariables: protectedProcedure
    .input(
      z.object({
        agentTypeId: z.string().min(1, "Agent type ID is required"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      try {
        const vars = await db
          .select()
          .from(workspaceEnvironmentVariables)
          .where(
            and(
              eq(workspaceEnvironmentVariables.userId, userId),
              eq(workspaceEnvironmentVariables.agentTypeId, input.agentTypeId),
            ),
          );

        if (vars.length === 0) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Environment variables not found",
          });
        }

        await db
          .delete(workspaceEnvironmentVariables)
          .where(eq(workspaceEnvironmentVariables.id, vars[0]!.id));

        return {
          success: true,
          message: "Environment variables deleted successfully",
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to delete environment variables",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  // Update a specific environment variable
  updateEnvironmentVariable: protectedProcedure
    .input(
      z.object({
        agentTypeId: z.string().min(1, "Agent type ID is required"),
        key: z.string().min(1, "Key is required"),
        value: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      try {
        const vars = await db
          .select()
          .from(workspaceEnvironmentVariables)
          .where(
            and(
              eq(workspaceEnvironmentVariables.userId, userId),
              eq(workspaceEnvironmentVariables.agentTypeId, input.agentTypeId),
            ),
          );

        if (vars.length === 0) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Environment variables not found for this agent type",
          });
        }

        const updatedEnvVars = {
          ...readWorkspaceEnvironmentRow(vars[0]!),
          [input.key]: input.value,
        };

        const [updated] = await db
          .update(workspaceEnvironmentVariables)
          .set({
            environmentVariables: sealWorkspaceEnvironment(updatedEnvVars, vars[0]!),
            updatedAt: new Date(),
          })
          .where(eq(workspaceEnvironmentVariables.id, vars[0]!.id))
          .returning();

        return {
          success: true,
          message: "Environment variable updated successfully",
          environmentVariables: updated
            ? {
                ...updated,
                environmentVariables: maskWorkspaceEnvironment(
                  updated.environmentVariables,
                  updated,
                ),
              }
            : updated,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to update environment variable",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  // ============================================================================
  // Metering & Quota Endpoints
  // ============================================================================

  /**
   * Runtime from usage sessions: minutes per UTC day for the window, and totals per
   * workspace. An open session counts up to now only while its workspace is live;
   * an unclosed one on a stopped workspace ends when the workspace stopped.
   */
  getUsageHistory: protectedProcedure
    .input(z.object({ days: z.number().int().min(7).max(90).default(30) }).default({ days: 30 }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const sessions = sql`
        select s.workspace_id, s.started_at,
          least(now() at time zone 'utc', coalesce(s.stopped_at,
            case when w.status in ('running', 'pending') then now() at time zone 'utc'
            else greatest(s.started_at, coalesce(w.terminated_at, w.paused_at, w.updated_at))
            end)) as ended_at
        from ${usageSession} s
        join ${workspace} w on w.id = s.workspace_id
        where s.user_id = ${userId}`;

      const [daily, perWorkspace] = await Promise.all([
        db.execute<{ day: string; minutes: number }>(sql`
          with sessions as (${sessions}),
          days as (
            select generate_series(
              date_trunc('day', now() at time zone 'utc') - make_interval(days => ${input.days - 1}),
              date_trunc('day', now() at time zone 'utc'),
              interval '1 day') as day
          )
          select to_char(d.day, 'YYYY-MM-DD') as day,
            -- least/greatest skip NULLs, so days without sessions must be filtered out.
            coalesce(sum(extract(epoch from
              least(s.ended_at, d.day + interval '1 day') - greatest(s.started_at, d.day)
            ) / 60) filter (where s.started_at is not null), 0)::float8 as minutes
          from days d
          left join sessions s
            on s.started_at < d.day + interval '1 day' and s.ended_at > d.day
          group by d.day
          order by d.day`),
        db.execute<{
          workspace_id: string;
          name: string | null;
          subdomain: string;
          provider: string | null;
          sessions: number;
          minutes: number;
          recent_minutes: number;
          last_active_at: string;
        }>(sql`
          with sessions as (${sessions}),
          window_start as (
            select date_trunc('day', now() at time zone 'utc')
              - make_interval(days => ${input.days - 1}) as at
          )
          select s.workspace_id, w.name, w.subdomain, c.name as provider,
            count(*)::int as sessions,
            sum(extract(epoch from s.ended_at - s.started_at) / 60)::float8 as minutes,
            -- The part of each session inside the window, for the 30-day breakdown.
            sum(extract(epoch from greatest(
              s.ended_at - greatest(s.started_at, window_start.at), interval '0'
            )) / 60)::float8 as recent_minutes,
            to_char(max(s.ended_at), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as last_active_at
          from sessions s
          cross join window_start
          join ${workspace} w on w.id = s.workspace_id
          left join ${cloudProvider} c on c.id = w.cloud_provider_id
          group by s.workspace_id, w.name, w.subdomain, c.name`),
      ]);

      return {
        days: daily.rows.map((row) => ({ day: row.day, minutes: Math.round(row.minutes) })),
        workspaces: perWorkspace.rows.map((row) => ({
          workspaceId: row.workspace_id,
          name: row.name ?? row.subdomain,
          provider: row.provider,
          sessions: row.sessions,
          minutes: Math.round(row.minutes),
          recentMinutes: Math.round(row.recent_minutes),
          lastActiveAt: row.last_active_at,
        })),
      };
    }),

  // Create a new workspace. ID-based input remains supported for the web app;
  // integrations can submit stable provider and agent intent instead.
  createWorkspace: accountProcedure("workspace:write")
    .input(workspaceCreateSchema)
    .mutation(async ({ input: rawInput, ctx }) => {
      const userId = ctx.session.user.id;
      const workspaceId = randomUUID();
      const inlineRepositoryToken = rawInput.repositoryCredentials?.token;
      const requestSecrets = [
        inlineRepositoryToken,
        ...Object.values(rawInput.environmentVariables ?? {}),
        ...(rawInput.secretFiles ?? []).map((file) => file.content),
        ...Object.values(rawInput.models?.providers ?? {}).flatMap((source) =>
          source.source === "apiKey" ? [source.apiKey] : [],
        ),
      ].filter((value): value is string => Boolean(value));
      const workspaceCreateLogger = createProvisionLogger(
        "workspace-router",
        workspaceId,
        requestSecrets,
      );

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      const logTimings = (outcome: "success" | "failure", provider: string) =>
        workspaceCreateLogger.log(
          `create-workspace outcome=${outcome} provider=${provider} steps=${JSON.stringify(workspaceCreateLogger.getTimings().steps)}`,
        );

      const billing = await getBilling();
      const [entitlements, [fetchedUser]] = await workspaceCreateLogger.step("load-account", () =>
        Promise.all([
          billing.getEntitlements(userId),
          db.select().from(user).where(eq(user.id, userId)),
        ]),
      );
      const intent = await workspaceCreateLogger.step("resolve-intent", () =>
        resolveWorkspaceCreateIntent(
          rawInput,
          userId,
          entitlements,
          fetchedUser?.defaultCloudProviderId,
        ),
      );
      const { input } = intent;

      if (input.repositoryCredentials && !input.repo) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "repositoryCredentials require repo",
        });
      }

      let resolvedBaseCommit: string | null = null;
      try {
        resolvedBaseCommit = normalizeBaseCommit(input.baseCommit);
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: error instanceof Error ? error.message : "Invalid baseCommit",
        });
      }
      const resolvedCheckoutRef = input.checkoutRef?.trim() || null;
      // Keys are unique per user; a bot's keys get their own namespace.
      const idempotencyKey =
        input.idempotencyKey && ctx.botIdentity
          ? `bot:${ctx.botIdentity.id}:${input.idempotencyKey}`
          : input.idempotencyKey;

      if (!fetchedUser) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "User not found",
        });
      }

      if (idempotencyKey) {
        const existing = await db.query.workspace.findFirst({
          where: and(
            eq(workspace.userId, userId),
            eq(workspace.idempotencyKey, idempotencyKey),
            ctx.botIdentity ? eq(workspace.botId, ctx.botIdentity.id) : undefined,
          ),
        });
        if (existing) {
          const [existingProvider] = await db
            .select()
            .from(cloudProvider)
            .where(eq(cloudProvider.id, existing.cloudProviderId));
          const headers = await getWorkspaceRouteAccess(existing.id, null);
          let password: string | null = null;
          if (existing.serverPassword) {
            password = decryptWorkspacePassword(existing.serverPassword, existing);
          }
          return {
            success: true,
            message: "Existing workspace returned for idempotency key",
            workspace: existing,
            volume: null,
            runtime: buildWorkspaceRuntimeAccess({
              workspace: existing,
              headers,
              password,
              providerKey: existingProvider?.providerKey ?? null,
              providerCanResume: true,
            }),
          };
        }
      }

      // An idempotent retry returns the existing workspace even if a connection has since been
      // removed or disabled. Only new workspaces need their connections resolved.
      // A bot attaches only what its saved policy allows, so nothing is added for it.
      const providerLookup = startEarly(
        intent.provider
          ? Promise.resolve(intent.provider)
          : db
              .select()
              .from(cloudProvider)
              .where(eq(cloudProvider.id, input.cloudProviderId))
              .then(([row]) => row),
      );
      const attached = await workspaceCreateLogger.step("resolve-connections", () =>
        resolveWorkspaceConnections(userId, input.connections ?? [], {
          repo: input.repo,
          automatic: ctx.botIdentity
            ? undefined
            : {
                defaults: input.defaultConnections !== false,
                github: Boolean(input.repo) && !input.repositoryCredentials,
              },
        }),
      );
      workspaceCreateLogger.addSecrets(
        attached.mcp.flatMap((connection) => Object.values(connection.headers)),
      );
      const selectedGitIntegration =
        attached.github?.kind === "personal" ? attached.github.gitIntegration : undefined;
      const gitIntegrationId = selectedGitIntegration?.id;
      const sharedGitConnectionId =
        attached.github?.kind === "shared" ? attached.github.connectionId : null;
      const selectedGoogleCloudIntegration = attached.google?.integration;
      const googleCloudIntegrationId = selectedGoogleCloudIntegration?.id;

      // Validate that the provided repo is publicly clonable using `git ls-remote`
      if (input.repo) {
        input.repo = normalizeRepoUrl(input.repo);

        // Only support HTTPS URLs for now; `.git` suffix is added later if missing
        if (!/^https:\/\/.+$/i.test(input.repo)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Repository URL must be a valid HTTPS Git URL",
          });
        }
      }

      let selectedProviderName = "unknown provider";
      let selectedProviderKey = "unknown";
      // The user's own Boat or InstaBox account the workspace runs on; null for GitTerm's.
      let providerConnectionId: string | null = null;
      // Whether a create the user's account refused could run on GitTerm credits instead.
      let canUseGittermCredits: () => Promise<boolean> = noGittermCredits;
      let workspaceReservedBeforeProvision = false;
      let provisionStartedAt = 0;
      // Set once a machine is being started from a project snapshot the caller asked for.
      let startingFromSnapshot = false;
      try {
        // Get cloud provider info first to determine if local
        const cloudProviderRecord = await providerLookup;

        if (!cloudProviderRecord) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Invalid cloud provider",
          });
        }

        if (!cloudProviderRecord.isEnabled) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Selected cloud provider is not available",
          });
        }

        selectedProviderName = cloudProviderRecord.name;
        selectedProviderKey = cloudProviderRecord.providerKey;

        const providerConfigService = getProviderConfigService();
        let selectedProviderConfig: DecryptedProviderConfig | null = null;

        const providerKey = (cloudProviderRecord.providerKey ?? "local").toLowerCase();
        const providerConfigLookup =
          providerKey !== "local" && cloudProviderRecord.providerConfigId
            ? startEarly(
                providerConfigService.getProviderConfigById(cloudProviderRecord.providerConfigId),
              )
            : undefined;
        if (isOAuthSandboxProvider(providerKey)) {
          canUseGittermCredits = async () =>
            canUseGittermCreditsFor({
              userId,
              provider: providerKey,
              kind: "workspace",
              entitlements,
              // The plan's own machine rules, as a create on GitTerm credits would apply them.
              machineAllowed:
                canRunOnProvider(entitlements, providerKey, "workspace") &&
                (await resolveMachineSelection(cloudProviderRecord, entitlements, input).then(
                  () => true,
                  () => false,
                )),
              machineProfileId: input.machineProfileId,
            });
          providerConnectionId = await resolveComputeAccountPayer({
            userId,
            providerKey,
            useGittermCredits: input.useGittermCredits,
            canUseGittermCredits,
          });
        }
        // The user's own compute account bills them directly: no plan, credit or running limit.
        const userAccount = providerConnectionId !== null;
        if (
          userAccount
            ? !isProviderImplemented(providerKey) || !supportsWorkload(providerKey, "workspace")
            : !canRunOnProvider(entitlements, providerKey, "workspace")
        ) {
          throw new TRPCError(
            !isProviderImplemented(providerKey)
              ? { code: "BAD_REQUEST", message: "Selected cloud provider is no longer supported" }
              : !supportsWorkload(providerKey, "workspace")
                ? {
                    code: "BAD_REQUEST",
                    message: `${cloudProviderRecord.name} runs sandboxes only, not workspaces. Choose another provider.`,
                  }
                : {
                    code: "FORBIDDEN",
                    message: "Your plan can't use this provider. Upgrade to use it.",
                  },
          );
        }
        const selectedMachineProfile = await resolveMachineSelection(
          cloudProviderRecord,
          entitlements,
          input,
          userAccount,
        );

        if (providerKey !== "local") {
          if (!providerConfigLookup) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Selected cloud provider is missing configuration",
            });
          }

          selectedProviderConfig = await providerConfigLookup;

          if (!selectedProviderConfig) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Selected cloud provider is not configured",
            });
          }
        }

        let awsTaskRoleArn: string | undefined;
        if (input.awsAccessProfileId && providerKey !== "aws") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "AWS access profiles can only be used with AWS providers",
          });
        }
        if (providerKey === "aws") {
          try {
            awsTaskRoleArn = resolveAwsWorkspaceRole(
              selectedProviderConfig?.config ?? {},
              input.awsAccessProfileId,
            );
          } catch (error) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: error instanceof Error ? error.message : "Invalid AWS access profile",
            });
          }
        }

        // Determine if this is a local workspace
        const isLocal = providerKey === "local";

        // The user's own compute account bills an idle workspace, not GitTerm's plan.
        if (input.alwaysOn && !isLocal && !userAccount && !entitlements.alwaysOn) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Keeping a workspace running while idle needs credits you bought.",
          });
        }

        const workspaceProfile = (input.workspaceProfile ?? "standard") as WorkspaceProfile;
        const editorAccessEnabled = workspaceProfile === "ssh-enabled";
        const providerEditorSupport = normalizeProvidersshAccessSupport(
          cloudProviderRecord.sshAccessSupport,
        );

        if (editorAccessEnabled) {
          const requiresUserSshKey = providerKey !== "daytona";
          if (requiresUserSshKey && !fetchedUser.sshPublicKey) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Add an SSH public key in Settings before enabling editor access for this provider.",
            });
          }

          if (!providerEditorSupport.supported) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `${cloudProviderRecord.name} does not currently support editor SSH access.`,
            });
          }
        }

        // Saved settings the workspace is built from, none of which depend on the checks below.
        // A bot never gets its owner's own ones.
        const personal = !ctx.botIdentity && input.provisioningProfile !== "bot";
        const catalogLookup = startEarly(
          Promise.all([
            db
              .select()
              .from(image)
              .where(and(eq(image.agentTypeId, input.agentTypeId), eq(image.isEnabled, true)))
              .orderBy(desc(image.updatedAt)),
            intent.agent ??
              db
                .select()
                .from(agentType)
                .where(eq(agentType.id, input.agentTypeId))
                .then(([row]) => row),
            personal
              ? db
                  .select()
                  .from(agentWorkspaceConfig)
                  .where(eq(agentWorkspaceConfig.userId, userId))
                  .orderBy(desc(agentWorkspaceConfig.updatedAt))
              : [],
            personal
              ? db
                  .select()
                  .from(workspaceEnvironmentVariables)
                  .where(
                    and(
                      eq(workspaceEnvironmentVariables.userId, userId),
                      eq(workspaceEnvironmentVariables.agentTypeId, input.agentTypeId),
                    ),
                  )
              : [],
          ]),
        );
        const setupCommandsLookup = startEarly(
          resolveWorkspaceSetupCommands({
            cloudProviderId: input.cloudProviderId,
            agentTypeId: input.agentTypeId,
            requestedCommands: input.setup?.beforeAgent,
          }),
        );

        // Local workspaces and the user's own account use none of our compute, so they have no
        // running limit.
        const workspaceLimit =
          isLocal || userAccount ? undefined : runningLimit(entitlements, "workspace");
        await workspaceCreateLogger.step("check-allowance", async () => {
          const underLimit = workspaceLimit
            ? startEarly(assertUnderRunningLimit(userId, workspaceLimit))
            : undefined;
          // Check quota only for cloud workspaces on GitTerm's account (local and the user's own
          // compute account don't use our resources)
          if (!isLocal && !userAccount) {
            const allowance = await billing.checkRunAllowance(userId, {
              action: "create",
              machineProfileId: selectedMachineProfile?.id,
            });
            if (!allowance.allowed)
              throw new TRPCError({ code: "FORBIDDEN", message: allowance.reason });
          }
          await underLimit;
        });

        // Get region info
        let regionRecord: typeof region.$inferSelect | undefined;

        if (cloudProviderRecord.supportsRegions) {
          if (providerKey === "aws") {
            // AWS providers are region-scoped: each cloud_provider row represents
            // exactly one AWS region, set when the provider was created via
            // `aws.createRegionProvider`. The pinned region is the region row
            // attached to this specific cloud_provider - NOT anything stored on
            // the shared providerConfig blob (which only holds credentials).
            //
            // Reading region from providerConfig.defaultRegion would silently
            // route deploys to the wrong region when:
            //   - the provider hasn't been bootstrapped yet (providerConfigId null)
            //   - the providerConfig points to a stale/shared default config
            // Always resolve via the attached region row.
            [regionRecord] = await db
              .select()
              .from(region)
              .where(
                and(eq(region.cloudProviderId, input.cloudProviderId), eq(region.isEnabled, true)),
              )
              .orderBy(asc(region.createdAt))
              .limit(1);

            if (!regionRecord) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "This AWS provider has no enabled region attached. Re-create the provider with a valid region.",
              });
            }
          } else if (cloudProviderRecord.allowUserRegionSelection) {
            // User can select - validate the provided region
            if (input.regionId) {
              [regionRecord] = await db
                .select()
                .from(region)
                .where(
                  and(
                    eq(region.id, input.regionId),
                    eq(region.cloudProviderId, input.cloudProviderId),
                  ),
                );

              if (!regionRecord) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "Invalid region for the selected cloud provider",
                });
              }

              if (!regionRecord.isEnabled) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "Selected region is not available",
                });
              }
            } else {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Region is required for the selected cloud provider",
              });
            }
          } else {
            // User cannot select - use the default region from provider config
            const defaultRegionIdentifier =
              await getConfiguredDefaultRegionIdentifier(cloudProviderRecord);

            if (defaultRegionIdentifier) {
              [regionRecord] = await db
                .select()
                .from(region)
                .where(
                  and(
                    eq(region.externalRegionIdentifier, defaultRegionIdentifier),
                    eq(region.cloudProviderId, input.cloudProviderId),
                    eq(region.isEnabled, true),
                  ),
                );
            }

            // If no default region found or not enabled, fall back to any enabled
            // region attached to this provider.
            if (!regionRecord) {
              const [anyEnabledRegion] = await db
                .select()
                .from(region)
                .where(
                  and(
                    eq(region.cloudProviderId, input.cloudProviderId),
                    eq(region.isEnabled, true),
                  ),
                )
                .orderBy(asc(region.name))
                .limit(1);

              regionRecord = anyEnabledRegion;
            }

            if (!regionRecord) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "No available region found for the selected cloud provider",
              });
            }
          }
        }

        const [
          imageRecords,
          agentTypeRecord,
          agentConfigRows,
          [userWorkspaceEnvironmentVariables],
        ] = await workspaceCreateLogger.step("load-catalog", () => catalogLookup);

        if (!agentTypeRecord) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "No agent type found for this agent type",
          });
        }

        if (!agentTypeRecord.isEnabled) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Selected agent type is not available",
          });
        }

        // Local workspaces can only use serverOnly agent types
        if (isLocal && !agentTypeRecord.serverOnly) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Local workspaces can only use server-only agent types",
          });
        }

        if (editorAccessEnabled && !agentTypeRecord.serverOnly) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Editor access currently requires a server-only agent type.",
          });
        }

        const imageRecord = pickImageForProvider(imageRecords, providerKey);

        if (!imageRecord) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "No enabled image found for this agent type",
          });
        }

        // A project snapshot holds the catalog image's agent and the machine's size, so it
        // is only used for the same image and size; anything else starts fresh. It holds the
        // user's own files, so a bot starts from one only when its caller asks.
        const snapshotLookup =
          (input.useProjectSnapshot ?? personal) &&
          input.repo &&
          !input.image &&
          projectSnapshotProvider(providerKey)
            ? startEarly(
                findProjectSnapshot({
                  userId,
                  repositoryUrl: input.repo,
                  cloudProviderId: input.cloudProviderId,
                  providerConnectionId,
                  imageId: imageRecord.id,
                }),
              )
            : undefined;

        const agentConfigs: AgentConfigByKind = {};
        for (const kind of configKindsForAgentType(
          agentTypeRecord.name,
          agentTypeRecord.provisionerKey,
        )) {
          const row = agentConfigRows.find((r) => r.kind === kind);
          if (row) {
            agentConfigs[kind as AgentConfigKind] = row.config as Record<string, unknown>;
          }
        }

        const savedWorkspaceEnvironment = userWorkspaceEnvironmentVariables
          ? readWorkspaceEnvironmentRow(userWorkspaceEnvironmentVariables)
          : undefined;
        if (savedWorkspaceEnvironment) {
          workspaceCreateLogger.addSecrets(Object.values(savedWorkspaceEnvironment));
        }
        if (googleCloudIntegrationId && !(await integrationPolicy("google")).enabled) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Google Cloud integration is disabled",
          });
        }

        // Policy, ownership and PAT availability were validated by resolveWorkspaceConnections.
        if (attached.github && (input.repositoryCredentials || !input.repo)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "A GitHub connection requires a repository and cannot be combined with inline credentials",
          });
        }
        const selectedPat = attached.github?.kind === "shared" ? attached.github.pat : null;
        if (selectedPat) workspaceCreateLogger.addSecrets([selectedPat]);

        // Validate git integration / repo access first, then generate token if needed
        let githubAppToken: string | undefined;
        let githubAppTokenExpiry: string | undefined;
        let githubInstallationId: string | undefined;

        // One client, so its key is read once. Without credentials of the request's own, the App
        // checks the repository.
        const [githubPolicy, githubApp] = await Promise.all([
          selectedGitIntegration ? integrationPolicy("github") : null,
          input.repo &&
          !input.repositoryCredentials &&
          !selectedPat &&
          (await isGitHubAppConfigured())
            ? getGitHubAppService()
            : null,
        ]);
        if (selectedGitIntegration) {
          if (!githubPolicy?.enabled) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "GitHub repository integration is disabled",
            });
          }
          if (!githubApp) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "GitHub App is not configured for this deployment",
            });
          }
          if (selectedGitIntegration.provider !== "github") {
            // TODO: Support other git providers
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Invalid git provider",
            });
          }
        }

        // Our own row: asking for the token below shows whether GitHub still has the installation.
        let installation =
          selectedGitIntegration && githubApp
            ? await githubApp.getUserInstallation(
                userId,
                selectedGitIntegration.providerInstallationId,
                false,
              )
            : undefined;
        const repoInfo = input.repo ? parseGitHubRepoUrl(input.repo) : null;
        // The workspace's own token covers only its repository, so a URL that names none gets no
        // token. It never leaves this request unless the repository check below passes.
        const repositoryTokenRequest =
          githubApp && installation && !installation.suspended && repoInfo
            ? issueRepositoryToken(githubApp, userId, installation.installationId, repoInfo.repo)
            : undefined;

        // Independent of the repository, so all of it runs while GitHub answers.
        const commitIdentityLookup = startEarly(
          workspaceCreateLogger.step("resolve-commit-identity", () =>
            getWorkspaceCommitIdentity(
              fetchedUser,
              repositoryTokenRequest?.then(({ token }) => token?.token),
            ),
          ),
        );
        const credentialsLookup = startEarly(
          workspaceCreateLogger.step("fetch-model-credentials", () =>
            resolveWorkspaceProviderCredentials({
              userId,
              models: input.models,
            }),
          ),
        );
        const subdomainLookup = input.subdomain ? undefined : startEarly(generateSubdomain());

        const repositoryToken = await workspaceCreateLogger.step(
          "issue-repository-token",
          async () => (await repositoryTokenRequest) ?? null,
        );
        if (repositoryToken?.token) workspaceCreateLogger.addSecrets([repositoryToken.token.token]);
        if (repositoryToken && !repositoryToken.installed) installation = null;

        if (input.repo) {
          if (!input.repositoryCredentials && !selectedPat && !githubApp) {
            const parsed = parseGitHubRepoUrl(input.repo);
            if (!parsed) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Invalid repository URL",
              });
            }
          } else {
            const { repo: repository, branch } = input;
            const commit = resolvedBaseCommit ?? undefined;
            const checkToken =
              input.repositoryCredentials?.token ?? selectedPat ?? repositoryToken?.token?.token;
            const repoValidation = await workspaceCreateLogger.step("check-repository", () =>
              checkToken
                ? checkGitHubRepositoryWithToken(repository, checkToken, branch, commit)
                : // GitHub refuses a token for a repository the installation doesn't cover. That
                  // one may still be public.
                  githubApp!.checkIfValidRepository(repository, installation, branch, commit),
            );

            if (!repoValidation.valid)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Invalid repository URL",
              });

            if (!repoValidation.exists) {
              if (selectedPat && !input.repositoryCredentials) {
                const shared = await githubRepositoryMode();
                const account =
                  shared?.mode === "pat" ? `@${shared.accountLogin}` : "the shared account";
                const repo = parseGitHubRepoUrl(input.repo);
                const repoName = repo ? `${repo.owner}/${repo.repo}` : input.repo;
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message:
                    `The admin's shared GitHub token (${account}) can't see ${repoName}. ` +
                    `GitHub hides private repositories a token isn't allowed to read. ` +
                    `Ask your admin to check that ${account} has access to the repository` +
                    (repo
                      ? ` and, for a fine-grained token, that its resource owner is ${repo.owner}`
                      : "") +
                    ` with this repository selected (and approved, if the organization requires it).`,
                });
              }
              if (input.repositoryCredentials || selectedPat) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "Can't access repository with the supplied repository credentials",
                });
              }
              // Where to connect GitHub or widen its repository access, for CLI and SDK users.
              const integrations = env.CORS_ORIGIN
                ? `${env.CORS_ORIGIN.replace(/\/+$/, "")}/dashboard/integrations`
                : "Integrations";
              const [unattachedInstallation] = selectedGitIntegration
                ? []
                : await db
                    .select({ id: githubAppInstallation.id })
                    .from(githubAppInstallation)
                    .where(eq(githubAppInstallation.userId, userId))
                    .limit(1);
              if (unattachedInstallation) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `Can't access repository. Attach your GitHub connection to the workspace (connections: ["github"]), and check its repository access at ${integrations}.`,
                });
              }

              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Can't access repository. Check the URL, or connect GitHub with access to it at ${integrations}.`,
              });
            }

            if (!repoValidation.canClone)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  input.repositoryCredentials || selectedPat
                    ? "Can't clone repository with the supplied repository credentials"
                    : "Can't clone repository, check github integration",
              });

            if (input.branch && !repoValidation.branchExists)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Branch "${input.branch}" not found in this repository`,
              });

            if (resolvedBaseCommit && !repoValidation.commitExists)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Commit "${resolvedBaseCommit}" not found in this repository`,
              });

            // Pin the exact commit when the caller named none.
            resolvedBaseCommit ??= tryNormalizeBaseCommit(repoValidation.headSha);
          }
        }

        if (installation && !installation.suspended) {
          githubInstallationId = installation.installationId;
          githubAppToken = repositoryToken?.token?.token;
          githubAppTokenExpiry = repositoryToken?.token?.expiresAt;
        }
        if (selectedPat) {
          githubAppToken = selectedPat;
          githubAppTokenExpiry = new Date(Date.now() + 15 * 60_000).toISOString();
        }

        // Generate or validate subdomain
        let subdomain: string;

        if (input.subdomain) {
          // User wants a custom subdomain

          // Check if subdomain is reserved
          if (isSubdomainReserved(input.subdomain)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Subdomain '${input.subdomain}' is reserved and cannot be used`,
            });
          }

          if (!entitlements.customSubdomain) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Custom cloud subdomains require a paid plan.",
            });
          }

          // Check uniqueness - only among running/pending workspaces
          const [existing] = await db
            .select()
            .from(workspace)
            .where(
              and(
                eq(workspace.subdomain, input.subdomain),
                or(eq(workspace.status, "running"), eq(workspace.status, "pending")),
              ),
            )
            .limit(1);

          if (existing) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Subdomain already taken",
            });
          }

          subdomain = input.subdomain;
        } else {
          subdomain = await subdomainLookup!;
        }

        // Generate workspace-scoped JWT token (replaces shared INTERNAL_API_KEY)
        const workspaceAuthToken = workspaceJWT.generateToken(
          workspaceId,
          userId,
          ["workspace:read", "workspace:name", "workspace:sessions", "port:*"],
          "workspace",
        );
        const workspaceAgentAuthToken = workspaceJWT.generateToken(
          workspaceId,
          userId,
          ["agent:credential"],
          "agent",
        );
        const workspaceSetupAuthToken = workspaceJWT.generateToken(
          workspaceId,
          userId,
          ["setup:write"],
          "setup",
        );
        workspaceCreateLogger.addSecrets([
          workspaceAuthToken,
          workspaceAgentAuthToken,
          workspaceSetupAuthToken,
        ]);

        // Generate domain using routing utils
        // In path mode: returns just subdomain (stored for lookup)
        // In subdomain mode: returns subdomain.baseDomain
        const domain = getWorkspaceDomain(subdomain);

        const agent = getAgentProvisioner(agentTypeRecord.provisionerKey);
        if (agent.key === "t3code" && !isSubdomainRouting()) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "T3Code requires subdomain routing. Configure ROUTING_MODE=subdomain and wildcard DNS before creating a T3 workspace.",
          });
        }
        // Pairing agents issue their own credentials, not an unused password.
        let serverPassword: string | undefined;
        let encryptedServerPassword: string | undefined;

        if (
          (agentTypeRecord.serverOnly || agent.key === "pi") &&
          agent.capabilities.access === "server-password"
        ) {
          const passwordData = generateAndEncryptPassword({ id: workspaceId, userId });
          serverPassword = passwordData.password;
          encryptedServerPassword = passwordData.encryptedPassword;
          workspaceCreateLogger.addSecrets([serverPassword]);
        }

        const [credentials, commitIdentity, toolingManifestBase64] = await Promise.all([
          credentialsLookup,
          commitIdentityLookup,
          workspaceCreateLogger.step("build-tooling-manifest", () =>
            buildWorkspaceToolingManifestBase64({
              owner: repoInfo?.owner,
              repo: repoInfo?.repo,
              // Only container entrypoints read the manifest, so only they need the repo's files.
              installationId: providerKey === "aws" ? githubInstallationId : undefined,
            }),
          ),
        ]);
        const daytonaWorkspaceApiAccess =
          providerKey !== "daytona" ||
          (
            (await getProviderConfigService().getProviderConfigForUse("daytona")) as {
              tier3NetworkAccess?: boolean;
            } | null
          )?.tier3NetworkAccess === true;
        if (
          !daytonaWorkspaceApiAccess &&
          agent.capabilities.managedCredentialRefresh &&
          credentials.some(
            (cred) =>
              cred.credential.type === "oauth" &&
              getModelProviderDefinition(cred.providerName)?.refreshedByGitterm,
          )
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Codex, OpenCode Console, and SuperGrok subscriptions need workspace access to the GitTerm API to refresh. Daytona Tier 1/2 blocks that connection; use a Tier 3+ Daytona organization or another provider.",
          });
        }
        workspaceCreateLogger.addSecrets(
          credentials.flatMap(({ credential }) =>
            credential.type === "api_key"
              ? [credential.apiKey]
              : [credential.refresh, credential.access, credential.idToken].filter(
                  (value): value is string => Boolean(value),
                ),
          ),
        );
        const awsRuntimeInstructions =
          providerKey === "aws" && regionRecord
            ? buildAwsRuntimeInstructions({
                region: regionRecord.externalRegionIdentifier,
                location: regionRecord.location,
                taskRoleArn: awsTaskRoleArn,
              })
            : undefined;
        const additionalAgentInstructions = [
          awsRuntimeInstructions,
          input.additionalAgentInstructions?.trim(),
        ]
          .filter((instructions): instructions is string => Boolean(instructions))
          .join("\n\n");
        // A default MCP connection is skipped on an agent without MCP; a named one is an error.
        if (!agent.capabilities.mcpConnections)
          attached.mcp = attached.mcp.filter(
            (connection) => !attached.addedAutomatically.has(connection.connectionId),
          );
        if (attached.mcp.length && !agent.capabilities.mcpConnections) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "GitTerm MCP connections currently require an OpenCode workspace; T3Code support is not yet available",
          });
        }
        const agentProvisioning = agent.provision({
          userId,
          userDisplayName: fetchedUser.name,
          workspaceHostname: `${subdomain}.${process.env.BASE_DOMAIN ?? "gitterm.dev"}`,
          agentTypeName: agentTypeRecord.name,
          serverOnly: agentTypeRecord.serverOnly,
          agentConfigs,
          serverPassword,
          credentials,
          mcpConnections: attached.mcp,
          additionalAgentInstructions: additionalAgentInstructions || undefined,
          opencode: input.models?.default
            ? {
                ...input.opencode,
                config: { ...input.opencode?.config, model: input.models.default },
              }
            : input.opencode,
        });
        if (selectedGoogleCloudIntegration) {
          const externalAccount = buildGoogleExternalAccountConfig({
            integration: selectedGoogleCloudIntegration,
            subjectTokenUrl: `${await workloadIdentityIssuer()}/google/subject-token`,
            workspaceAgentAuthToken,
          });
          agentProvisioning.files.push({
            path: GOOGLE_ADC_PATH,
            contentBase64: Buffer.from(JSON.stringify(externalAccount)).toString("base64"),
            mode: 0o400,
          });
        }
        const runtimeSecretRoot = `/run/gitterm/secrets/${workspaceId}`;
        agentProvisioning.files.push(
          ...(input.secretFiles ?? []).map((file) => ({
            path: `${runtimeSecretRoot}/${file.path}`,
            contentBase64: Buffer.from(file.content).toString("base64"),
            mode: Number.parseInt(file.mode ?? "0600", 8) as 0o400 | 0o600,
            relativeToRepo: false,
          })),
        );

        // Secret bytes live under /run; only a git-excluded symlink is placed in
        // the repository before the agent starts.
        const secretFileExcludeCommand = buildGitExcludeCommand(
          (input.secretFiles ?? []).map((file) => file.path),
        );
        const secretFileLinkCommand = buildRuntimeSecretFileLinkCommand(
          workspaceId,
          (input.secretFiles ?? []).map((file) => file.path),
        );
        const requestedBeforeAgentCommands = [
          ...(secretFileExcludeCommand ? [secretFileExcludeCommand] : []),
          ...(secretFileLinkCommand ? [secretFileLinkCommand] : []),
          ...(await setupCommandsLookup),
        ];
        const beforeAgentCommands = requestedBeforeAgentCommands;
        const afterAgentCommands = input.setup?.afterAgent ?? [];
        const setupRequested =
          requestedBeforeAgentCommands.length > 0 || afterAgentCommands.length > 0;
        const setupExecutionId = setupRequested ? randomUUID() : undefined;
        // The setup script's readiness probe must target the port the runtime
        // actually listens on. SDK providers launch serve.command themselves,
        // so serve.port is correct; AWS runs the image entrypoint, which serves
        // on the image's fixed port instead.
        const setupProbePort =
          providerKey === "aws" ? CONTAINER_RUNTIME_PORT : agentProvisioning.serve?.port;
        // Tier 1/2 Daytona sandboxes cannot reach the API: skip push reports
        // (their retry backoff would delay setup ~30s per report) and rely on
        // the server-side polling reconciler instead.
        const workspaceCanPushSetupStatus = daytonaWorkspaceApiAccess;
        const beforeAgentCommand = buildWorkspaceSetupCommand(beforeAgentCommands, setupProbePort, {
          phase: "before-agent",
          waitForAgent: false,
          detached: false,
          failOnError: true,
          disablePush: true,
        });
        const setupCommand = buildWorkspaceSetupCommand(afterAgentCommands, setupProbePort, {
          executionId: setupExecutionId,
          disablePush: !workspaceCanPushSetupStatus,
          phase: "after-agent",
        });
        const runtimeSetupCommand =
          setupCommand && setupProbePort !== undefined
            ? withWorkspaceSetupPort(setupCommand, setupProbePort)
            : setupCommand;

        if (runtimeSetupCommand && agentProvisioning.serve) {
          agentProvisioning.serve.postStartCommand = [
            agentProvisioning.serve.postStartCommand,
            runtimeSetupCommand,
          ]
            .filter(Boolean)
            .join("\n");
        }

        if (!agentProvisioning.usesServerPassword) {
          encryptedServerPassword = undefined;
        }

        const provisioningSpec = buildWorkspaceProvisioningSpec({
          gitCommitIdentity: commitIdentity.identity,
          agent: agentProvisioning,
          repo: input.repo
            ? {
                url: input.repo,
                branch: input.branch?.trim() || undefined,
                baseCommit: resolvedBaseCommit ?? undefined,
                checkoutRef: resolvedCheckoutRef ?? undefined,
                name: repoInfo?.repo,
                authExpiresAt: githubAppTokenExpiry,
                ...resolveRepositoryProvisioningAuth(input.repositoryCredentials, {
                  username: "x-access-token",
                  token: githubAppToken,
                }),
              }
            : null,
          serverPassword,
          sshPublicKey:
            editorAccessEnabled && providerKey !== "daytona"
              ? normalizeSshPublicKey(fetchedUser.sshPublicKey ?? "")
              : undefined,
          workspaceProfile,
          editorAccessEnabled,
          setupCommand: runtimeSetupCommand,
          beforeAgentCommand,
        });

        // Serialize the spec + runtime vars into the env handed to the compute
        // provider. User-defined vars are merged here, with reserved system keys
        // stripped so they cannot clobber WORKSPACE_AUTH_TOKEN and friends.
        const workspaceUserEnv = savedWorkspaceEnvironment
          ? {
              ...savedWorkspaceEnvironment,
              ...input.environmentVariables,
            }
          : input.environmentVariables;
        const DEFAULT_DOCKER_ENV_VARS = buildWorkspaceEnv(provisioningSpec, {
          githubUsername: commitIdentity.githubLogin,
          userEmail: commitIdentity.identity.author.email,
          githubAppToken,
          githubAppTokenExpiry,
          googleApplicationCredentials: selectedGoogleCloudIntegration
            ? GOOGLE_ADC_PATH
            : undefined,
          googleProjectId: selectedGoogleCloudIntegration?.projectId,
          toolingManifestBase64,
          repoOwner: repoInfo?.owner,
          workspaceId,
          workspaceAuthToken,
          workspaceAgentAuthToken,
          workspaceSetupAuthToken,
          workspaceApiUrl: WORKSPACE_API_URL,
          workspaceProvider: providerKey,
          userEnv: workspaceUserEnv,
        });
        if (providerKey === "aws" && regionRecord) {
          DEFAULT_DOCKER_ENV_VARS.AWS_REGION = regionRecord.externalRegionIdentifier;
          DEFAULT_DOCKER_ENV_VARS.AWS_DEFAULT_REGION = regionRecord.externalRegionIdentifier;
        }

        // Get compute provider
        const computeProvider = await getProviderByCloudProviderId(
          providerKey,
          input.cloudProviderId,
        );
        let imageProviderMetadata = applyMachineProfile(
          imageRecord.providerMetadata,
          providerKey,
          selectedMachineProfile?.providerOptions,
        );

        // Bring-your-own image: swap what the provider runs, keep the catalog
        // record for agent type and provider sizing metadata.
        let providerImageId = imageRecord.imageId;
        let customImage: string | null = null;
        if (input.image) {
          const resolvedImage = await workspaceCreateLogger.step("resolve-custom-image", () =>
            resolveCustomWorkspaceImage(input.image!, providerKey),
          );
          if (resolvedImage.kind === "registry") {
            providerImageId = resolvedImage.reference;
            customImage = resolvedImage.reference;
          } else {
            customImage = resolvedImage.templateId;
          }
          imageProviderMetadata = withCustomImage(
            imageProviderMetadata,
            providerKey,
            resolvedImage,
          );
        }

        const candidateSnapshot = await snapshotLookup;
        let startSnapshot =
          candidateSnapshot?.machineProfileId === (selectedMachineProfile?.id ?? null)
            ? candidateSnapshot
            : undefined;

        // Plan-based persistence gating: free tier cannot opt into persistent
        // (volume-backed) workspaces. Guard server-side even though the UI hides
        // the toggle. Self-hosted and paid plans are allowed.
        //
        // Exception: when the provider is auto-persistent (e.g. E2B), persistence
        // is inherent to the provider and cannot be disabled, so we allow it for
        // every plan. We only block opt-in persistence on providers that don't
        // force it on; otherwise free users couldn't use auto-persistent
        // providers at all.
        if (input.persistent && !cloudProviderRecord.autoPersistent && !entitlements.persistence) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Persistent workspaces require a paid plan. Upgrade to keep your workspace state.",
          });
        }

        // Force ephemeral when the provider can't persist files. The UI disables the
        // toggle, but guard server-side too.
        const effectivePersistent =
          cloudProviderRecord.supportsPersistence === false ? false : input.persistent;

        // If immediate we send the intial workspace status to running
        const initialWorkspaceStatus =
          cloudProviderRecord.creationSettlement === "immediate" ? "running" : "pending";

        // Providers that call back during boot need their identity and encrypted
        // runtime bundle reserved before any remote resources exist.
        provisionStartedAt = Date.now();
        await workspaceCreateLogger.step("reserve-workspace", () =>
          reserveWorkspace(
            {
              id: workspaceId,
              botId: ctx.botIdentity?.id ?? null,
              externalInstanceId: "",
              userId,
              // The runtime can request a token during provisioning, before the final
              // workspace update below. Authorize only the credentials selected for it.
              modelCredentialIds: credentials
                .map((credential) => credential.credentialId)
                .filter((id): id is string => id !== null),
              imageId: imageRecord.id,
              cloudProviderId: input.cloudProviderId,
              regionId: regionRecord?.id,
              // Inline credentials win over an App ID; never later refresh an unused App token.
              gitIntegrationId: input.repositoryCredentials ? null : (gitIntegrationId ?? null),
              sharedGitConnectionId,
              googleCloudIntegrationId: googleCloudIntegrationId ?? null,
              repositoryUrl: input.repo ?? null,
              snapshotId: startSnapshot?.id ?? null,
              providerConnectionId,
              domain,
              subdomain,
              name:
                input.name ||
                formatAgentActivity(input.activity) ||
                repositoryName(input.repo) ||
                subdomain,
              nameLocked: Boolean(input.name),
              status: "pending",
              metadata:
                providerKey === "aws"
                  ? {
                      ...input.metadata,
                      awsProvisioningLeaseExpiresAt: new Date(
                        Date.now() + 10 * 60_000,
                      ).toISOString(),
                    }
                  : (input.metadata ?? {}),
              startedAt: new Date(),
              updatedAt: new Date(),
              persistent: effectivePersistent,
              idempotencyKey: idempotencyKey ?? null,
            },
            ctx.botIdentity,
            // Re-checked under a lock: the count above can race a concurrent create.
            workspaceLimit,
          ),
        );
        workspaceReservedBeforeProvision = true;
        if (attached.mcp.length) {
          await db.insert(workspaceMcpConnection).values(
            attached.mcp.map((connection) => ({
              workspaceId,
              connectionId: connection.connectionId,
              url: connection.url,
            })),
          );
          for (const connection of attached.mcp) {
            await recordCredentialAudit({
              workspaceId,
              userId,
              credentialKind: "mcp",
              integrationId: connection.connectionId,
              action: "issued",
            });
          }
        }

        // Providers that call this record their handle before setup, so a failure can clean it up.
        const onProvisioned = async (info: { externalServiceId: string }) => {
          await db
            .update(workspace)
            .set({ externalInstanceId: info.externalServiceId, updatedAt: new Date() })
            .where(eq(workspace.id, workspaceId));
        };

        // Create workspace via compute provider
        startingFromSnapshot = Boolean(startSnapshot && input.useProjectSnapshot);
        const provision = (snapshot: string | undefined) => {
          const config = {
            onProvisioned,
            workspaceId,
            userId,
            imageId: providerImageId,
            imageProviderMetadata,
            customImage,
            awsTaskRoleArn,
            subdomain,
            repositoryUrl: input.repo,
            repositoryBranch: input.branch,
            repositoryBaseCommit: resolvedBaseCommit ?? undefined,
            repositoryCheckoutRef: resolvedCheckoutRef ?? undefined,
            regionIdentifier: regionRecord?.externalRegionIdentifier,
            environmentVariables: DEFAULT_DOCKER_ENV_VARS,
            provisioningSpec,
            snapshot,
            providerConnectionId,
          };
          return workspaceCreateLogger.step(
            `provision-workspace provider=${providerKey} persistent=${effectivePersistent}`,
            () =>
              effectivePersistent
                ? computeProvider.createPersistentWorkspace({
                    ...config,
                    persistent: effectivePersistent,
                  })
                : computeProvider.createWorkspace(config),
          );
        };
        // Held while the provider works: its handle may be published before it finishes. One hold
        // covers the snapshot's machine, its removal and the fresh one that replaces it, so the
        // provider reporting the first one gone doesn't end the workspace in between.
        const workspaceInfo = await holdWorkspaceOperation(workspaceId, async () => {
          try {
            return await provision(startSnapshot?.externalSnapshotId ?? undefined);
          } catch (error) {
            // A caller that asked for the snapshot is told, and decides. One that didn't can't
            // know to turn it off, so a snapshot that no longer starts is left out here.
            if (!startSnapshot || input.useProjectSnapshot || !mayStartFresh(error)) throw error;
            const [current] = await db
              .select({
                status: workspace.status,
                externalInstanceId: workspace.externalInstanceId,
              })
              .from(workspace)
              .where(eq(workspace.id, workspaceId));
            // Deleted meanwhile: its handle stays on the row for the cleanup queue.
            if (current?.status !== "pending") throw error;
            const failedMachine = current.externalInstanceId;
            // Off the row before it is deleted, so a late event about it matches nothing.
            const [released] = await db
              .update(workspace)
              .set({ externalInstanceId: "", snapshotId: null, updatedAt: new Date() })
              .where(
                and(
                  eq(workspace.id, workspaceId),
                  eq(workspace.status, "pending"),
                  eq(workspace.externalInstanceId, failedMachine),
                ),
              )
              .returning({ id: workspace.id });
            if (!released) throw error;
            if (failedMachine) {
              await computeProvider.terminateWorkspace(failedMachine).catch(async () => {
                // Not confirmed gone: stop, with its handle back for the cleanup queue.
                await db
                  .update(workspace)
                  .set({ externalInstanceId: failedMachine, updatedAt: new Date() })
                  .where(eq(workspace.id, workspaceId));
                throw error;
              });
              // Deleted while the old machine was being removed: don't provision a replacement.
              const [afterTerminate] = await db
                .select({ status: workspace.status })
                .from(workspace)
                .where(eq(workspace.id, workspaceId));
              if (afterTerminate?.status !== "pending") throw error;
            }
            workspaceCreateLogger.log(
              `project-snapshot-failed snapshotId=${startSnapshot.id}; starting fresh`,
            );
            startSnapshot = undefined;
            return provision(undefined);
          }
        });

        // SDK providers may have captured the agent's own access credential
        // (e.g. a T3 pairing token); it takes the server password's place.
        if (workspaceInfo.accessCredential) {
          encryptedServerPassword = encryptWorkspacePassword(workspaceInfo.accessCredential, {
            id: workspaceId,
            userId,
          });
        }

        // Save workspace to database
        const workspaceValues = {
          id: workspaceId,
          externalInstanceId: workspaceInfo.externalServiceId,
          userId,
          imageId: imageRecord.id,
          cloudProviderId: input.cloudProviderId,
          machineProfileId: selectedMachineProfile?.id ?? null,
          snapshotId: startSnapshot?.id ?? null,
          providerConnectionId,
          launchProfileId: null,
          gitIntegrationId: input.repositoryCredentials ? null : (gitIntegrationId ?? null),
          sharedGitConnectionId,
          googleCloudIntegrationId: googleCloudIntegrationId ?? null,
          // Persist resolved defaults too, so later runs validate the exact injected credentials.
          modelCredentialIds: credentials
            .map((credential) => credential.credentialId)
            .filter((id): id is string => id !== null),
          inlineModelProviders: credentials
            .filter((credential) => credential.credentialId === null)
            .map((credential) => credential.logicalProviderKey),
          setupRequired: setupRequested,
          persistent: effectivePersistent,
          regionId: regionRecord?.id,
          repositoryUrl: input.repo ?? null,
          repositoryBranch: input.branch ?? null,
          repositoryBaseCommit: resolvedBaseCommit,
          repositoryCheckoutRef: resolvedCheckoutRef,
          domain,
          subdomain,
          serverOnly: agentTypeRecord.serverOnly,
          workspaceProfile,
          editorAccessEnabled,
          editorTarget: null,
          sshConnection: null,
          serverPassword: encryptedServerPassword ?? null,
          upstreamUrl: workspaceInfo.upstreamUrl,
          status: initialWorkspaceStatus,
          hostingType: isLocal ? "local" : "cloud",
          alwaysOn: !isLocal && !!input.alwaysOn,
          metadata: input.metadata ?? {},
          botId: ctx.botIdentity?.id ?? null,
          customImage,
          autoTerminateAt: input.autoTerminateAfterMs
            ? new Date(Date.now() + input.autoTerminateAfterMs)
            : null,
          idempotencyKey: idempotencyKey ?? null,
          startedAt: new Date(workspaceInfo.serviceCreatedAt),
          lastActiveAt: new Date(workspaceInfo.serviceCreatedAt),
          updatedAt: new Date(workspaceInfo.serviceCreatedAt),
        } satisfies typeof workspace.$inferInsert;
        const persistentInfo = effectivePersistent
          ? (workspaceInfo as PersistentWorkspaceInfo)
          : null;
        const settled = await workspaceCreateLogger.step("save-workspace", () =>
          settleWorkspaceProvisioning(
            workspaceValues,
            persistentInfo
              ? {
                  workspaceId,
                  userId,
                  cloudProviderId: input.cloudProviderId,
                  regionId: regionRecord?.id,
                  externalVolumeId: persistentInfo.externalVolumeId,
                  mountPath: "/workspace",
                  createdAt: new Date(persistentInfo.volumeCreatedAt),
                  updatedAt: new Date(persistentInfo.volumeCreatedAt),
                }
              : null,
            ctx.botIdentity,
            async (tx) => {
              if (setupRequested && setupExecutionId) {
                await tx.insert(workspaceSetup).values({
                  workspaceId,
                  executionId: setupExecutionId,
                  command: runtimeSetupCommand ?? "",
                  status: runtimeSetupCommand ? "waiting" : "succeeded",
                  ...(runtimeSetupCommand
                    ? {}
                    : { exitCode: 0, startedAt: new Date(), finishedAt: new Date() }),
                });
              }
              if (workspaceInfo.upstreamAccess?.headers)
                await upsertWorkspaceRouteAccess(
                  workspaceId,
                  null,
                  workspaceInfo.upstreamAccess.headers,
                  tx,
                );
              if (!isLocal && !userAccount) await createUsageSession(workspaceId, userId, tx);
            },
          ),
        );
        if (settled.cancelled) {
          // The resources are persisted and queued even if immediate teardown fails.
          await processWorkspaceTermination(userId, workspaceId).catch((error) =>
            console.error("Late provisioning cleanup will be retried:", error),
          );
          throw new TRPCError({
            code: "CONFLICT",
            message: "Workspace creation was cancelled by deletion",
          });
        }
        const newWorkspace = settled.workspace;
        const newVolume = settled.volume;
        workspaceCreateLogger.log(
          `workspace-record-created provider=${providerKey} persistent=${effectivePersistent}`,
        );
        await invalidateWorkspaceCacheAfterMutation(workspaceId, subdomain);

        // Emit status event
        WORKSPACE_EVENTS.emitStatus({
          workspaceId,
          status: initialWorkspaceStatus,
          updatedAt: new Date(workspaceInfo.serviceCreatedAt),
          userId,
          workspaceDomain: domain,
        });

        sendWorkspaceCreatedNotification({
          domain,
          subdomain,
          workspaceId,
          status: newWorkspace.status,
          hostingType: newWorkspace.hostingType,
          persistent: newWorkspace.persistent,
          serverOnly: newWorkspace.serverOnly,
          userName: fetchedUser.name,
          userEmail: fetchedUser.email,
          agentTypeName: agentTypeRecord.name,
          cloudProviderName: cloudProviderRecord.name,
          regionName: regionRecord?.name || "no-region",
          regionExternalIdentifier: regionRecord?.externalRegionIdentifier || "N/A",
          repoUrl: input.repo,
          serviceCreatedAt: workspaceInfo.serviceCreatedAt,
          upstreamUrl: newWorkspace.upstreamUrl,
        });

        const workspaceForRuntime = {
          ...newWorkspace,
          serverPassword: serverPassword ?? newWorkspace.serverPassword,
        };
        const runtime = buildWorkspaceRuntimeAccess({
          workspace: workspaceForRuntime,
          headers: workspaceInfo.upstreamAccess?.headers ?? null,
          password: serverPassword ?? null,
          providerKey,
        });

        if (!isLocal) {
          void billing.recordObservation({
            type: "provision_result",
            userId,
            workspaceId,
            providerKey,
            outcome: "success",
            latencyMs: Date.now() - provisionStartedAt,
          });
        }

        logTimings("success", providerKey);
        return {
          success: true,
          message: "Workspace created successfully",
          workspace: newWorkspace,
          volume: newVolume,
          runtime,
        };
      } catch (error) {
        logTimings("failure", selectedProviderKey);
        // Only failures after provisioning began; validation errors aren't reliability events.
        if (workspaceReservedBeforeProvision) {
          void (await getBilling()).recordObservation({
            type: "provision_result",
            userId,
            workspaceId,
            providerKey: selectedProviderKey,
            outcome: "failure",
            latencyMs: Date.now() - provisionStartedAt,
            reasonCode:
              error instanceof AwsPermissionError
                ? "provider_permission"
                : error instanceof BeforeAgentSetupError
                  ? "setup_failed"
                  : "provider_error",
          });
        }
        console.error(
          "createWorkspace failed",
          workspaceCreateLogger.redact({
            workspaceId,
            providerKey: selectedProviderKey,
            errorName: error instanceof Error ? error.name : "UnknownError",
            error: error instanceof Error ? error.message : String(error),
            cause:
              error instanceof Error && error.cause instanceof Error
                ? error.cause.message
                : undefined,
          }),
        );
        if (workspaceReservedBeforeProvision) {
          const safeProvisioningError = redactSensitiveText(
            workspaceCreateLogger.redact(error instanceof Error ? error.message : String(error)),
          );
          // Keep the cause on the row so the reference ID in the client error resolves to something.
          const [failed] = await db
            .update(workspace)
            .set({
              status: "terminated",
              authVersion: sql`${workspace.authVersion} + 1`,
              updatedAt: new Date(),
              // A retry with the same key, say on GitTerm credits, makes a new workspace.
              idempotencyKey: null,
              metadata:
                selectedProviderKey === "aws" && error instanceof AwsWorkspaceStartupError
                  ? {
                      awsStartupDiagnostics: redactSensitiveText(
                        JSON.stringify(workspaceCreateLogger.redact(error.diagnostics)),
                      ),
                    }
                  : {
                      provisioningError: safeProvisioningError,
                    },
            })
            .where(eq(workspace.id, workspaceId))
            .returning({ externalInstanceId: workspace.externalInstanceId });
          await closeOpenUsageSessions([workspaceId], "error");
          // A provider resource was recorded before the failure: the cleanup queue deletes it
          // and retries until the provider confirms, even if the provider's own cleanup failed.
          if (failed?.externalInstanceId) {
            await db
              .insert(workspaceTermination)
              .values({ workspaceId })
              .onConflictDoUpdate({
                target: workspaceTermination.workspaceId,
                set: { generation: randomUUID(), createdAt: new Date() },
              });
            void processWorkspaceTermination(userId, workspaceId).catch((cleanupError) =>
              console.error("Failed provisioning cleanup will be retried:", cleanupError),
            );
          }
        }
        // The user's own account refused: say how to fix it there, or to use GitTerm credits.
        if (providerConnectionId && isOAuthSandboxProvider(selectedProviderKey)) {
          const translated = await translateComputeAccountError(error, {
            provider: selectedProviderKey,
            canUseGittermCredits,
          });
          if (translated instanceof ComputeAccountTRPCError) throw translated;
        }
        // A snapshot that no longer starts must not stop the caller from working: say so in
        // a way it can recognise, so it can create the workspace fresh instead.
        if (startingFromSnapshot)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `PROJECT_SNAPSHOT_FAILED: The project snapshot could not be started. Create the workspace without it. Reference: ${workspaceId}`,
          });
        if (error instanceof AwsWorkspaceStartupError) {
          throw new TRPCError({
            code: error.diagnostics.stage === "task-start" ? "INTERNAL_SERVER_ERROR" : "TIMEOUT",
            message: `${error.message} Reference: ${workspaceId}`,
          });
        }
        if (error instanceof AwsPermissionError) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `${error.message} Reference: ${workspaceId}`,
          });
        }
        // Throw a user-friendly error to the client
        if (error instanceof TRPCError) throw error;
        if (error instanceof BeforeAgentSetupError) {
          const safeError = workspaceCreateLogger.redact(error);
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: redactSensitiveText(safeError.message),
          });
        }
        if (error instanceof WorkspaceProvisionError) {
          throw new TRPCError({
            code: error.code,
            message: `${redactSensitiveText(workspaceCreateLogger.redact(error).message)} Reference: ${workspaceId}`,
          });
        }

        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Failed to create workspace using ${selectedProviderName} (${selectedProviderKey}); reference: ${workspaceId}`,
        });
      }
    }),

  getModelAccess: accountProcedure("workspace:read")
    .input(z.object({ workspaceId: z.uuid() }))
    .query(({ input, ctx }) => getWorkspaceModelAccess(input.workspaceId, ctx.session.user.id)),

  listCredentialAudit: accountProcedure("workspace:read")
    .input(z.object({ workspaceId: z.uuid(), limit: z.number().int().min(1).max(100).default(50) }))
    .query(async ({ input, ctx }) => {
      const owned = await db.query.workspace.findFirst({
        columns: { id: true },
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, ctx.session.user.id)),
      });
      if (!owned) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      return db
        .select({
          id: workspaceCredentialAudit.id,
          credentialKind: workspaceCredentialAudit.credentialKind,
          integrationId: workspaceCredentialAudit.integrationId,
          action: workspaceCredentialAudit.action,
          expiresAt: workspaceCredentialAudit.expiresAt,
          metadata: workspaceCredentialAudit.metadata,
          createdAt: workspaceCredentialAudit.createdAt,
        })
        .from(workspaceCredentialAudit)
        .where(eq(workspaceCredentialAudit.workspaceId, input.workspaceId))
        .orderBy(desc(workspaceCredentialAudit.createdAt))
        .limit(input.limit);
    }),

  getSetupStatus: accountProcedure("workspace:read")
    .input(z.object({ workspaceId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      const workspaceRecord = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, ctx.session.user.id)),
        with: { image: { with: { agentType: true } } },
      });
      if (!workspaceRecord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      }
      if (!workspaceRecord.setupRequired) {
        return getWorkspaceSetupStatus(workspaceRecord.id, false);
      }
      return getWorkspaceSetupStatus(workspaceRecord.id);
    }),

  getRuntimeAccess: accountProcedure("workspace:access")
    .input(z.object({ workspaceId: z.uuid() }))
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      let workspaceRecord = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
      });

      if (!workspaceRecord) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      const [provider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, workspaceRecord.cloudProviderId));
      if (
        provider &&
        workspaceRecord.externalInstanceId &&
        (workspaceRecord.status === "paused" || workspaceRecord.status === "pending")
      ) {
        try {
          const computeProvider = await getProviderByCloudProviderId(
            provider.providerKey,
            provider.id,
          );
          const live = await computeProvider.getStatus(workspaceRecord.externalInstanceId);
          if (live.status === "running" && mayReconcilePending(workspaceRecord, "running")) {
            const now = new Date();
            // Only from the status checked above: a transition since (terminate, or a restart
            // claiming it) owns the row now and must not be overwritten.
            const [reconciled] = await updateWorkspaceStatusAndInvalidate(
              and(
                eq(workspace.id, workspaceRecord.id),
                eq(workspace.status, workspaceRecord.status),
              ),
              {
                status: "running",
                pausedAt: null,
                lastActiveAt: now,
                updatedAt: now,
                ...(live.externalRunningDeploymentId
                  ? { externalRunningDeploymentId: live.externalRunningDeploymentId }
                  : {}),
              },
            );
            if (reconciled) {
              WORKSPACE_EVENTS.emitStatus({
                workspaceId: reconciled.id,
                status: reconciled.status,
                updatedAt: reconciled.updatedAt,
                userId,
                workspaceDomain: reconciled.workspaceDomain,
              });
              workspaceRecord =
                (await db.query.workspace.findFirst({
                  where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
                })) ?? workspaceRecord;
            }
          }
        } catch (error) {
          console.error(
            `Failed to reconcile live provider status for workspace ${workspaceRecord.id}:`,
            error,
          );
        }
      }

      let password: string | null = null;
      if (workspaceRecord.serverPassword) {
        try {
          password = decryptWorkspacePassword(workspaceRecord.serverPassword, workspaceRecord);
        } catch (error) {
          console.error(`Failed to decrypt password for workspace ${workspaceRecord.id}:`, error);
        }
      }

      const headers = await getWorkspaceRouteAccess(workspaceRecord.id, null);

      return buildWorkspaceRuntimeAccess({
        workspace: workspaceRecord,
        headers,
        password,
        providerKey: provider?.providerKey ?? null,
        providerCanResume: workspaceRecord.status === "paused",
      });
    }),

  ensureRunning: accountProcedure("workspace:write")
    .input(
      z.object({
        workspaceId: z.uuid(),
        /** Max time to wait for runtime URL after restart (ms). */
        timeoutMs: z.number().int().min(1_000).max(240_000).default(120_000).optional(),
        /** Poll interval while waiting for running status (ms). */
        pollIntervalMs: z.number().int().min(250).max(10_000).default(2_000).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;
      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      const timeoutMs = input.timeoutMs ?? 120_000;
      const pollIntervalMs = input.pollIntervalMs ?? 2_000;

      const loadOwnedWorkspace = async () => {
        const [row] = await db
          .select()
          .from(workspace)
          .where(and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)));
        return row ?? null;
      };

      let existingWorkspace = await loadOwnedWorkspace();
      if (!existingWorkspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      if (existingWorkspace.status === "terminated") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "WORKSPACE_TERMINATED: workspace cannot be restarted",
        });
      }

      const [runtimeProvider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, existingWorkspace.cloudProviderId));
      const statusProvider =
        runtimeProvider && existingWorkspace.externalInstanceId
          ? await getProviderByCloudProviderId(runtimeProvider.providerKey, runtimeProvider.id)
          : null;

      const reconcileProviderStatus = async () => {
        const workspaceRecord = existingWorkspace;
        if (!statusProvider || !workspaceRecord?.externalInstanceId) return;

        const live = await statusProvider.getStatus(workspaceRecord.externalInstanceId);
        const shouldUpdate =
          (workspaceRecord.status === "pending" || workspaceRecord.status === "running") &&
          mayReconcilePending(workspaceRecord, live.status) &&
          (live.status !== workspaceRecord.status ||
            (live.externalRunningDeploymentId !== undefined &&
              live.externalRunningDeploymentId !== workspaceRecord.externalRunningDeploymentId));
        if (!shouldUpdate) return;

        const now = new Date();
        const stopped = live.status === "paused" || live.status === "terminated";
        const [reconciled] = await updateWorkspaceStatusAndInvalidate(
          and(
            eq(workspace.id, workspaceRecord.id),
            eq(workspace.status, workspaceRecord.status),
            // A create may have replaced the machine just asked about, or be about to.
            eq(workspace.externalInstanceId, workspaceRecord.externalInstanceId),
            live.status === "terminated" ? notBeingCreated(now) : undefined,
          ),
          {
            status: live.status,
            updatedAt: now,
            ...(live.externalRunningDeploymentId
              ? { externalRunningDeploymentId: live.externalRunningDeploymentId }
              : {}),
            ...(live.status === "paused" ? { pausedAt: now } : {}),
            ...(live.status === "terminated" ? { terminatedAt: now } : {}),
          },
          stopped ? providerStopRecord(live.stopped) : undefined,
        );
        if (!reconciled) return;

        WORKSPACE_EVENTS.emitStatus({
          workspaceId: reconciled.id,
          status: reconciled.status,
          updatedAt: reconciled.updatedAt,
          userId,
          workspaceDomain: reconciled.workspaceDomain,
        });
        existingWorkspace = (await loadOwnedWorkspace()) ?? existingWorkspace;
      };

      // The provider may have paused it on its own (an idle timeout) without telling us. Check
      // first, so a paused machine is resumed below instead of waited on.
      if (existingWorkspace.status === "running") await reconcileProviderStatus();

      let fromDisk: boolean | undefined;
      if (isResumableWorkspaceStatus(existingWorkspace.status)) {
        ({ fromDisk } = await startPausedWorkspace(existingWorkspace, ctx.botIdentity, "resume"));
        existingWorkspace = (await loadOwnedWorkspace()) ?? existingWorkspace;
      }

      // Keep the entire wait below Bun's 255-second maximum idle timeout.
      const deadline = Date.now() + timeoutMs;

      // Wait until running (or timeout) when still pending after restart/create.
      if (existingWorkspace.status === "pending" || existingWorkspace.status === "running") {
        const nextDelay = pollDelays(pollIntervalMs);
        while (Date.now() < deadline) {
          existingWorkspace = (await loadOwnedWorkspace()) ?? existingWorkspace;
          await reconcileProviderStatus();
          if (existingWorkspace.status === "running" && existingWorkspace.subdomain) {
            break;
          }
          if (existingWorkspace.status === "terminated") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "WORKSPACE_TERMINATED: workspace terminated during startup",
            });
          }
          if (existingWorkspace.status === "running") break;
          if (existingWorkspace.status !== "pending") break;
          await new Promise((resolve) => setTimeout(resolve, nextDelay()));
        }
      }

      existingWorkspace = (await loadOwnedWorkspace()) ?? existingWorkspace;
      if (!existingWorkspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      if (existingWorkspace.status !== "running") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `WORKSPACE_START_TIMEOUT: workspace remained ${existingWorkspace.status}`,
        });
      }

      let password: string | null = null;
      if (existingWorkspace.serverPassword) {
        try {
          password = decryptWorkspacePassword(existingWorkspace.serverPassword, existingWorkspace);
        } catch (error) {
          console.error(`Failed to decrypt password for workspace ${existingWorkspace.id}:`, error);
        }
      }

      const headers = await getWorkspaceRouteAccess(existingWorkspace.id, null);
      const runtime = buildWorkspaceRuntimeAccess({
        workspace: existingWorkspace,
        headers,
        password,
        providerKey: runtimeProvider?.providerKey ?? null,
        providerCanResume: true,
      });

      if (!runtime.url) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "WORKSPACE_START_TIMEOUT: runtime URL is not available",
        });
      }
      const healthy = await pollHttpRuntimeHealth({
        url: runtime.url,
        // Waiting for a runtime to answer is not use of the workspace.
        headers: { ...runtime.headers, [PASSIVE_REQUEST_HEADER]: "1" },
        timeoutMs: Math.max(0, deadline - Date.now()),
        intervalMs: pollIntervalMs,
        // Authentication failures still prove that the runtime server is up.
        isHealthy: (response) => response.status < 500,
        onUnhealthy: async () => {
          await reconcileProviderStatus();
          const status = existingWorkspace?.status;
          if (status === "paused" || status === "terminated") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `WORKSPACE_START_FAILED: provider reported ${status}`,
            });
          }
          // The machine stays up after its agent dies (an OOM kill); waiting out the timeout
          // would only hide why. The worker's status sweep pauses it and records the reason.
          const agentStop = existingWorkspace?.externalInstanceId
            ? await inspectWorkspaceAgentExit(
                existingWorkspace.externalInstanceId,
                existingWorkspace.cloudProviderId,
              )
            : null;
          if (agentStop) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `WORKSPACE_START_FAILED: ${agentStop.detail}`,
            });
          }
        },
      });
      if (!healthy) {
        throw new TRPCError({
          code: "TIMEOUT",
          message: "WORKSPACE_START_TIMEOUT: runtime health check did not pass",
        });
      }

      return {
        success: true,
        workspace: existingWorkspace,
        runtime,
        fromDisk,
      };
    }),

  // Pause a running workspace (compute down, recoverable)
  /** Keep a workspace running while idle. Spending limits still pause it. */
  setAlwaysOn: accountProcedure("workspace:write")
    .input(z.object({ workspaceId: z.uuid(), alwaysOn: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;
      const where = and(
        eq(workspace.id, input.workspaceId),
        eq(workspace.userId, userId),
        eq(workspace.hostingType, "cloud"),
        ne(workspace.status, "terminated"),
      );
      if (input.alwaysOn) {
        const [existing] = await db
          .select({ providerConnectionId: workspace.providerConnectionId })
          .from(workspace)
          .where(where);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
        // The user's own compute account bills an idle workspace, not GitTerm's plan.
        if (
          !existing.providerConnectionId &&
          !(await (await getBilling()).getEntitlements(userId)).alwaysOn
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Always-on workspaces require a paid plan.",
          });
        }
      }

      const [updated] = await db
        .update(workspace)
        .set({ alwaysOn: input.alwaysOn, updatedAt: new Date() })
        .where(where)
        .returning({
          status: workspace.status,
          externalInstanceId: workspace.externalInstanceId,
          cloudProviderId: workspace.cloudProviderId,
        });
      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      }

      // Extend the provider's lease now rather than waiting for the worker.
      if (input.alwaysOn && updated.status === "running") {
        const [provider] = await db
          .select({ providerKey: cloudProvider.providerKey })
          .from(cloudProvider)
          .where(eq(cloudProvider.id, updated.cloudProviderId));
        const computeProvider = provider
          ? await getProviderByCloudProviderId(provider.providerKey, updated.cloudProviderId)
          : null;
        await computeProvider
          ?.keepAliveWorkspace?.(updated.externalInstanceId, ALWAYS_ON_LEASE_MS)
          .catch((error) => console.error("[always-on] Failed to extend provider lease", error));
      }

      return { alwaysOn: input.alwaysOn };
    }),

  /** A user-chosen name, which agent activity titles no longer replace. */
  rename: accountProcedure("workspace:write")
    .input(z.object({ workspaceId: z.uuid(), name: workspaceNameSchema }))
    .mutation(async ({ input, ctx }) => {
      const where = and(
        eq(workspace.id, input.workspaceId),
        eq(workspace.userId, ctx.session.user.id),
      );
      const [existing] = await db.select({ status: workspace.status }).from(workspace).where(where);
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      const [updated] = await db
        .update(workspace)
        .set({ name: input.name, nameLocked: true })
        .where(and(where, ne(workspace.status, "terminated")))
        .returning({ id: workspace.id, name: workspace.name, nameLocked: workspace.nameLocked });
      if (!updated) throw new TRPCError({ code: "CONFLICT", message: "Workspace is terminated" });
      return { success: true, workspace: updated };
    }),

  pauseWorkspace: accountProcedure("workspace:write")
    .input(
      z.object({
        workspaceId: z.uuid(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      try {
        // Verify workspace belongs to user
        const [existingWorkspace] = await db
          .select()
          .from(workspace)
          .where(and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)));

        if (!existingWorkspace) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Workspace not found",
          });
        }

        if (existingWorkspace.status !== "running") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Workspace is not running",
          });
        }

        // Get the cloud provider name
        const [provider] = await db
          .select()
          .from(cloudProvider)
          .where(eq(cloudProvider.id, existingWorkspace.cloudProviderId));

        if (!provider) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Cloud provider not found",
          });
        }

        let workspaceRegion;
        if (provider.supportsRegions && existingWorkspace.regionId) {
          // Get the region identifier
          [workspaceRegion] = await db
            .select()
            .from(region)
            .where(eq(region.id, existingWorkspace.regionId));

          if (!workspaceRegion) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Region not found",
            });
          }
        }

        // Get compute provider and stop the workspace
        const computeProvider = await getProviderByCloudProviderId(
          provider.providerKey,
          provider.id,
        );
        await finalizeWorkspaceAgentRuns(input.workspaceId, userId);
        if (existingWorkspace.sshConnection) {
          await computeProvider
            .revokeWorkspaceSSHAccess({
              workspaceId: existingWorkspace.id,
              externalServiceId: existingWorkspace.externalInstanceId,
              connection: existingWorkspace.sshConnection,
              regionIdentifier: workspaceRegion?.externalRegionIdentifier,
            })
            .catch((error) => {
              console.warn("Failed to revoke workspace editor access during stop:", error);
            });
        }

        await computeProvider.pauseWorkspace(
          existingWorkspace.externalInstanceId,
          workspaceRegion?.externalRegionIdentifier,
          existingWorkspace.externalRunningDeploymentId ?? undefined,
        );

        // Close the usage session
        const { durationMinutes } = await closeUsageSession(input.workspaceId, "manual");

        // Update workspace status
        const now = new Date();
        await updateWorkspaceByIdAndInvalidate(
          input.workspaceId,
          {
            status: "paused",
            pausedAt: now,
            sshConnection: null,
            stopReason: null,
            stopReasonDetail: null,
            updatedAt: now,
          },
          existingWorkspace.subdomain,
        );

        // Emit status event
        WORKSPACE_EVENTS.emitStatus({
          workspaceId: input.workspaceId,
          status: "paused",
          updatedAt: now,
          userId,
          workspaceDomain: existingWorkspace.domain,
        });

        return {
          success: true,
          message: "Workspace paused successfully",
          durationMinutes,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to pause workspace",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),

  // Restart a paused workspace
  restartWorkspace: accountProcedure("workspace:write")
    .input(
      z.object({
        workspaceId: z.string(),
        mode: z.literal("disk").optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      try {
        // Verify workspace belongs to user
        const existingWorkspace = await db.query.workspace.findFirst({
          where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
        });

        if (!existingWorkspace) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Workspace not found",
          });
        }

        const alreadyStarting = joinRestart(existingWorkspace.status);
        if (alreadyStarting) return alreadyStarting;

        if (existingWorkspace.status !== "paused") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Workspace is not paused",
          });
        }

        return await startPausedWorkspace(
          existingWorkspace,
          ctx.botIdentity,
          "restart",
          input.mode,
        );
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.error("Failed to restart workspace:", error);
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to restart workspace",
          cause: error,
        });
      }
    }),

  // Delete a workspace
  /** Whether a workspace can be kept as its repository's snapshot, and what that replaces. */
  projectSnapshot: accountProcedure("workspace:access")
    .input(z.object({ workspaceId: z.string() }))
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;
      const row = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
      });
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
      const { maxSnapshots } = await (await getBilling()).getEntitlements(userId);
      return projectSnapshotStatus(row, (await workspaceProviderKey(row)) ?? "", maxSnapshots);
    }),

  deleteWorkspace: accountProcedure("workspace:write")
    .input(
      z.object({
        workspaceId: z.string(),
        /**
         * Keep the workspace's disk as the snapshot for its repository before deleting it,
         * replacing the one kept before. The next workspace created for that repository
         * with `useProjectSnapshot` starts from it. If saving fails the workspace is not
         * deleted, but it has been prepared for the snapshot: its agent is stopped.
         */
        saveSnapshot: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;
      let snapshot: { id: string } | null = null;
      if (input.saveSnapshot) {
        const row = await db.query.workspace.findFirst({
          where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
        });
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
        const { maxSnapshots } = await (await getBilling()).getEntitlements(userId);
        const saved = await saveProjectSnapshot(
          row,
          (await workspaceProviderKey(row)) ?? "",
          maxSnapshots,
        );
        snapshot = { id: saved.id };
      }
      return { ...(await deleteWorkspaceForUser(userId, input.workspaceId)), snapshot };
    }),

  openWorkspacePort: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        port: z.number(),
        name: z.string().optional(),
        visibility: portVisibilitySchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      const fetchedWorkspace = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
      });

      if (!fetchedWorkspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      const [provider] = await db
        .select()
        .from(cloudProvider)
        .where(eq(cloudProvider.id, fetchedWorkspace.cloudProviderId));

      if (!provider) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Cloud provider not found",
        });
      }

      const computeProvider = await getProviderByCloudProviderId(provider.providerKey, provider.id);

      const existingPort = fetchedWorkspace.exposedPorts?.[input.port];
      // A fresh transport has no InstaBox token cache: reuse the stored token, not a rotated one.
      const reused =
        provider.providerKey === "instabox"
          ? await reusableInstaboxPreview(input.workspaceId, input.port, existingPort?.upstreamUrl)
          : null;
      const { domain, externalPortDomainId, upstreamAccess } = reused
        ? {
            domain: reused.url,
            externalPortDomainId: existingPort?.externalPortDomainId,
            upstreamAccess: { headers: proxyRouteHeaders(reused.headers) },
          }
        : await computeProvider.createOrGetExposedPortDomain(
            fetchedWorkspace.externalInstanceId,
            input.port,
          );

      await updateWorkspaceRoutingAndInvalidate(
        input.workspaceId,
        {
          exposedPorts: {
            ...fetchedWorkspace.exposedPorts,
            [input.port]: {
              port: input.port,
              name: input.name,
              upstreamUrl: domain,
              externalPortDomainId,
              visibility:
                input.visibility ?? getPortVisibility(fetchedWorkspace.exposedPorts?.[input.port]),
            },
          },
        },
        fetchedWorkspace.subdomain,
      );

      if (upstreamAccess?.headers) {
        await upsertWorkspaceRouteAccess(input.workspaceId, input.port, upstreamAccess.headers);
      } else {
        await deleteWorkspaceRouteAccess(input.workspaceId, input.port);
      }

      return {
        success: true,
        message: "Workspace port opened successfully",
      };
    }),

  setWorkspacePortVisibility: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        port: z.number(),
        visibility: portVisibilitySchema,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const fetchedWorkspace = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, ctx.session.user.id)),
      });

      if (!fetchedWorkspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      const exposedPort = fetchedWorkspace.exposedPorts?.[input.port];
      if (!exposedPort) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Port is not open",
        });
      }

      await updateWorkspaceRoutingAndInvalidate(
        input.workspaceId,
        {
          exposedPorts: {
            ...fetchedWorkspace.exposedPorts,
            [input.port]: { ...exposedPort, visibility: input.visibility },
          },
        },
        fetchedWorkspace.subdomain,
      );

      return { port: input.port, visibility: input.visibility };
    }),

  closeWorkspacePort: protectedProcedure
    .input(z.object({ workspaceId: z.string(), port: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.user.id;

      if (!userId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "User not authenticated",
        });
      }

      const fetchedWorkspace = await db.query.workspace.findFirst({
        where: and(eq(workspace.id, input.workspaceId), eq(workspace.userId, userId)),
      });

      if (!fetchedWorkspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      const externalPortDomainId =
        fetchedWorkspace.exposedPorts?.[input.port]?.externalPortDomainId;
      if (externalPortDomainId) {
        const [provider] = await db
          .select()
          .from(cloudProvider)
          .where(eq(cloudProvider.id, fetchedWorkspace.cloudProviderId));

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
        await computeProvider.removeExposedPortDomain(externalPortDomainId);
      }

      await updateWorkspaceRoutingAndInvalidate(
        input.workspaceId,
        {
          exposedPorts: {
            ...fetchedWorkspace.exposedPorts,
            [input.port]: undefined,
          },
        },
        fetchedWorkspace.subdomain,
      );

      await deleteWorkspaceRouteAccess(input.workspaceId, input.port);

      return {
        success: true,
        message: "Workspace port closed successfully",
      };
    }),
});
