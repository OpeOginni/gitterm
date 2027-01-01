import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { db, eq, inArray } from "@gitterm/db";
import { cloudProvider } from "@gitterm/db/schema/cloud";
import { workspace } from "@gitterm/db/schema/workspace";
import {
  createSandboxTransport,
  SANDBOX_PROVIDERS,
  type SandboxProviderKey,
  type SandboxTransport,
} from "@gitterm/agent-runtime/sandbox/index";
import { getProviderConfigService } from "./config/provider-config";
import { createAwsSandboxTransport } from "../providers/aws/sandbox";
import { createGittermComputeTransport } from "@gitterm/agent-runtime/sandbox/gitterm";
import env, { isComputeEnabled } from "@gitterm/env/server";
import { GoogleAuth } from "google-auth-library";
import { validateProviderConfig } from "@gitterm/schema";
import { createGcpSandboxTransport } from "../providers/gcp/sandbox";
import {
  isOAuthSandboxProvider,
  type OAuthSandboxProviderKey,
} from "@gitterm/schema/provider-registry";
import {
  getComputeAccountAccessToken,
  getComputeAccountOAuthClient,
  markComputeAccountNeedsReauth,
} from "./compute-accounts";
import {
  ComputeAccountTRPCError,
  computeAccountProviderName,
} from "../utils/compute-account-error";

const googleAuth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/compute"] });

/**
 * Transports remember the sandboxes they last looked up, so API calls share them. A transport's
 * credentials never change: its key holds everything it was made from, and only as a hash. The
 * time limit is absolute, which also bounds what a transport remembers.
 */
const TRANSPORT_TTL_MS = 5 * 60_000;
const MAX_TRANSPORTS = 1_000;
const transports = new Map<string, { transport: SandboxTransport; until: number }>();

function cachedTransport(madeFrom: unknown[], create: () => SandboxTransport): SandboxTransport {
  const key = createHash("sha256").update(JSON.stringify(madeFrom)).digest("hex");
  const now = Date.now();
  const known = transports.get(key);
  // Set again below, so the map stays ordered by last use.
  transports.delete(key);
  const entry =
    known && known.until > now ? known : { transport: create(), until: now + TRANSPORT_TTL_MS };
  transports.set(key, entry);
  if (transports.size > MAX_TRANSPORTS) transports.delete(transports.keys().next().value!);
  return entry.transport;
}

/** For tests. */
export function clearSandboxTransportCache(): void {
  transports.clear();
}

/**
 * Managed sandboxes keep their provider handle as `sandbox:<provider>:<id>` in
 * `workspace.externalInstanceId`, so lifecycle code can tell them from agent workspaces.
 */
const HANDLE_PREFIX = "sandbox:";

export function sandboxHandle(provider: SandboxProviderKey, id: string): string {
  return `${HANDLE_PREFIX}${provider}:${id}`;
}

/**
 * Matches a workspace by the provider's own id, whether it stores the bare id (agent
 * workspaces) or a sandbox handle. Provider webhooks only know the bare id.
 */
export function externalIdMatches(provider: SandboxProviderKey, providerId: string) {
  return inArray(workspace.externalInstanceId, [providerId, sandboxHandle(provider, providerId)]);
}

export function parseSandboxHandle(
  handle: string,
): { provider: SandboxProviderKey; id: string } | null {
  if (!handle.startsWith(HANDLE_PREFIX)) return null;
  const rest = handle.slice(HANDLE_PREFIX.length);
  const separator = rest.indexOf(":");
  const provider = rest.slice(0, separator) as SandboxProviderKey;
  if (separator < 1 || !SANDBOX_PROVIDERS.includes(provider)) return null;
  return { provider, id: rest.slice(separator + 1) };
}

/**
 * The user's compute account a `sandbox:<provider>:<id>` workspace runs on, or null for the
 * deployment's account. Only Boat and InstaBox sandboxes can run on a user's account.
 */
export async function providerConnectionIdForHandle(handle: string): Promise<string | null> {
  const parsed = parseSandboxHandle(handle);
  if (!parsed || !isOAuthSandboxProvider(parsed.provider)) return null;
  const [row] = await db
    .select({ providerConnectionId: workspace.providerConnectionId })
    .from(workspace)
    .where(eq(workspace.externalInstanceId, handle))
    .limit(1);
  return row?.providerConnectionId ?? null;
}

/** The transport serving a `sandbox:<provider>:<id>` handle, on whichever account it lives. */
export async function transportForSandboxHandle(handle: string, cloudProviderId?: string) {
  const parsed = parseSandboxHandle(handle);
  if (!parsed) return null;
  return {
    transport: await managedSandboxTransport(
      parsed.provider,
      cloudProviderId,
      await providerConnectionIdForHandle(handle),
    ),
    id: parsed.id,
  };
}

/**
 * Whether a provider config accepts InstaBox's 24-hour minimum Mac lease: the boolean `true`, or
 * the string "true" a form may have saved. Anything else, including "false", does not.
 */
export function acceptsMinimumLease(config: Record<string, unknown> | null | undefined): boolean {
  return String(config?.acceptMinimumLease) === "true";
}

/** Whether the deployment's InstaBox account has accepted the Mac lease, so Macs may be offered. */
export async function instaboxMacsAllowed(): Promise<boolean> {
  return acceptsMinimumLease(await getProviderConfigService().getProviderConfigForUse("instabox"));
}

type ProfileLike = { providerOptions: Record<string, unknown> };

export const isInstaboxMacProfile = (providerKey: string | null, profile: ProfileLike) =>
  providerKey === "instabox" &&
  (profile.providerOptions.macOS === true || profile.providerOptions.template === "macos");

export const INSTABOX_MAC_LEASE_MESSAGE =
  "InstaBox macOS is off: an admin must accept the 24-hour minimum Mac lease in the InstaBox provider settings.";

/**
 * A sandbox transport on the user's own Boat or InstaBox account. Reads the saved config even
 * while the provider is off, so the user's sandboxes still pause, terminate and report status.
 */
async function connectedAccountTransport(
  provider: OAuthSandboxProviderKey,
  providerConnectionId: string,
): Promise<SandboxTransport> {
  const [initial, baseURL] = await Promise.all([
    // Checked on every call, also for a cached transport: it fails fast with a reconnect error
    // when the grant is gone, and a reconnect can change the organization to bill.
    getComputeAccountAccessToken(providerConnectionId),
    // Only InstaBox has a configurable address.
    provider === "instabox"
      ? getComputeAccountOAuthClient(provider).then((client) => client.baseURL)
      : null,
  ]);
  const accessToken = () =>
    getComputeAccountAccessToken(providerConnectionId).then((access) => access.accessToken);
  const onAuthExpired = async (failedToken: string) => {
    try {
      return (await getComputeAccountAccessToken(providerConnectionId, { failedToken }))
        .accessToken;
    } catch (error) {
      // A dead grant is already marked for a new sign-in: let the 401 through. Any other failure
      // (a timeout, the provider down) says nothing about the grant, so it must not become a 401.
      if (
        error instanceof ComputeAccountTRPCError &&
        error.computeAccountError.code === "COMPUTE_ACCOUNT_NEEDS_REAUTH"
      )
        return null;
      throw error;
    }
  };
  const onAuthRevoked = async (failedToken: string) => {
    await markComputeAccountNeedsReauth(providerConnectionId, { failedToken }).catch(
      (error: unknown) =>
        console.warn(
          `[compute-accounts] Could not mark ${providerConnectionId} for a new sign-in:`,
          error,
        ),
    );
  };
  return cachedTransport(["account", provider, providerConnectionId, initial.orgId, baseURL], () =>
    provider === "boat"
      ? createSandboxTransport({
          provider,
          accessToken,
          ...(initial.orgId ? { org: initial.orgId } : {}),
          onAuthExpired,
          onAuthRevoked,
        })
      : // The token is scoped to one InstaBox workspace, so the admin's orgId never applies.
        // Picking a Mac profile on their own account is the user's acceptance of the 24-hour lease.
        createSandboxTransport({
          provider,
          accessToken,
          ...(baseURL ? { baseURL } : {}),
          acceptMinimumLease: true,
          onAuthExpired,
          onAuthRevoked,
        }),
  );
}

/**
 * The deployment's provider account, configured by an admin, or the user's own Boat or InstaBox
 * account when `providerConnectionId` is set. Credentials never leave the server.
 */
export async function managedSandboxTransport(
  provider: SandboxProviderKey,
  cloudProviderId?: string,
  providerConnectionId?: string | null,
): Promise<SandboxTransport> {
  if (providerConnectionId && isOAuthSandboxProvider(provider))
    return connectedAccountTransport(provider, providerConnectionId);
  if (provider === "gitterm") {
    if (!isComputeEnabled())
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Gitterm sandboxes are only available on gitterm.dev.",
      });
    const account = { url: env.COMPUTE_URL!, serviceToken: env.COMPUTE_SERVICE_TOKEN! };
    return cachedTransport([provider, account], () => createGittermComputeTransport(account));
  }
  if (provider === "aws" || provider === "gcp") {
    const service = getProviderConfigService();
    const row = cloudProviderId
      ? await db.query.cloudProvider.findFirst({
          where: eq(cloudProvider.id, cloudProviderId),
          columns: { providerConfigId: true },
        })
      : undefined;
    const config = row?.providerConfigId
      ? await service.getProviderConfigById(row.providerConfigId)
      : cloudProviderId
        ? null
        : await service.getProviderConfigByName(provider);
    const parsed = validateProviderConfig(provider, config?.config ?? {});
    if (
      !config ||
      config.providerType.name !== provider ||
      !parsed.success ||
      !env.INTERNAL_API_KEY
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          provider === "aws"
            ? "Configure an AWS region, subnet and security group in the provider settings."
            : "Configure a Google Cloud project, zone and subnet in the provider settings.",
      });
    const account = {
      ...parsed.data,
      deploymentId: config.id,
      secret: env.INTERNAL_API_KEY,
    };
    return cachedTransport([provider, account], () =>
      provider === "aws"
        ? createAwsSandboxTransport(account)
        : createGcpSandboxTransport({
            ...account,
            accessToken: async () => {
              const token = await googleAuth.getAccessToken();
              if (!token) throw new Error("No Google Cloud access token.");
              return token;
            },
          }),
    );
  }
  const config = (await getProviderConfigService().getProviderConfigForUse(provider)) as Record<
    string,
    string | undefined
  > | null;
  const missing = () =>
    new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Managed ${provider} sandboxes need the ${provider} provider to be configured by an admin.`,
    });
  if (!config) throw missing();
  // With an OAuth app these run on the user's own account, never the deployment's.
  if (isOAuthSandboxProvider(provider) && config.oauthClientId) {
    const name = computeAccountProviderName(provider);
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Connect your ${name} account in Compute settings to use ${name}.`,
    });
  }
  // A changed setting or rotated key means different options, so a new transport at once.
  const create = (options: Parameters<typeof createSandboxTransport>[0]) =>
    cachedTransport([options], () => createSandboxTransport(options));
  switch (provider) {
    case "e2b":
      if (!config.apiKey) throw missing();
      return create({ provider, apiKey: config.apiKey });
    case "daytona":
      if (!config.apiKey) throw missing();
      return create({
        provider,
        apiKey: config.apiKey,
        target: config.defaultTargetRegion === "eu" ? "eu" : "us",
        networkAccess: String(config.tier3NetworkAccess) === "true",
      });
    case "vercel":
      if (!config.apiToken || !config.teamId || !config.projectId) throw missing();
      return create({
        provider,
        apiKey: config.apiToken,
        teamId: config.teamId,
        projectId: config.projectId,
      });
    case "boat":
      if (!config.apiKey) throw missing();
      return create({ provider, apiKey: config.apiKey });
    case "exedev":
      if (!config.apiToken) throw missing();
      return create({ provider, apiKey: config.apiToken });
    case "blaxel":
      if (!config.apiKey || !config.workspace) throw missing();
      return create({
        provider,
        apiKey: config.apiKey,
        workspace: config.workspace,
        ...(config.region ? { region: config.region } : {}),
      });
    // No pause: the idle reaper terminates these instead (see pauseWorkspaceInternal).
    case "modal":
      if (!config.tokenId || !config.tokenSecret) throw missing();
      return create({
        provider,
        tokenId: config.tokenId,
        apiKey: config.tokenSecret,
        ...(config.environment ? { environment: config.environment } : {}),
      });
    case "namespace":
      if (!config.apiToken) throw missing();
      return create({
        provider,
        apiKey: config.apiToken,
        ...(config.region === "eu" ? { region: "eu" as const } : {}),
      });
    case "boxd":
      if (!config.apiKey) throw missing();
      return create({
        provider,
        apiKey: config.apiKey,
        ...(config.region ? { region: config.region } : {}),
        ...(config.org ? { org: config.org } : {}),
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      });
    case "instabox":
      if (!config.apiKey) throw missing();
      return create({
        provider,
        apiKey: config.apiKey,
        ...(config.orgId ? { orgId: config.orgId } : {}),
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
        ...(acceptsMinimumLease(config) ? { acceptMinimumLease: true } : {}),
      });
    // Sandboxes only: the router has no pause, so the idle reaper terminates these.
    case "computesdk":
      if (!config.apiKey) throw missing();
      return create({
        provider,
        apiKey: config.apiKey,
        ...(config.providerOrder
          ? {
              providerOrder: String(config.providerOrder)
                .split(",")
                .map((entry) => entry.trim())
                .filter(Boolean),
            }
          : {}),
        ...(config.image ? { image: config.image } : {}),
      });
    case "railway":
      if (!config.apiToken || !config.projectId || !config.environmentId) throw missing();
      return create({
        provider,
        apiKey: config.apiToken,
        projectId: config.projectId,
        environmentId: config.environmentId,
        apiUrl: config.apiUrl,
      });
  }
}
