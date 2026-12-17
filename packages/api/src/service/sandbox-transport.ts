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

const googleAuth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/compute"] });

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

export const isInstaboxWindowsProfile = (providerKey: string | null, profile: ProfileLike) =>
  providerKey === "instabox" &&
  (profile.providerOptions.windows === true || profile.providerOptions.template === "windows");

export const INSTABOX_MAC_LEASE_MESSAGE =
  "InstaBox macOS is off: an admin must accept the 24-hour minimum Mac lease in the InstaBox provider settings.";

/** The deployment's provider account, configured by an admin. Credentials never leave the server. */
export async function managedSandboxTransport(
  provider: SandboxProviderKey,
  cloudProviderId?: string,
): Promise<SandboxTransport> {
  if (provider === "gitterm") {
    if (!isComputeEnabled())
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Gitterm sandboxes are only available on gitterm.dev.",
      });
    return createGittermComputeTransport({
      url: env.COMPUTE_URL!,
      serviceToken: env.COMPUTE_SERVICE_TOKEN!,
    });
  }
  if (provider === "aws") {
    if (!cloudProviderId)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "AWS sandboxes need a configured AWS provider.",
      });
    return createAwsSandboxTransport(cloudProviderId);
  }
  if (provider === "gcp") {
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
        : await service.getProviderConfigByName("gcp");
    const parsed = validateProviderConfig("gcp", config?.config ?? {});
    if (
      !config?.isEnabled ||
      config.providerType.name !== "gcp" ||
      !parsed.success ||
      !env.INTERNAL_API_KEY
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Configure a Google Cloud project, zone and subnet in the provider settings.",
      });
    return createGcpSandboxTransport({
      ...parsed.data,
      deploymentId: config.id,
      secret: env.INTERNAL_API_KEY,
      accessToken: async () => {
        const token = await googleAuth.getAccessToken();
        if (!token) throw new Error("No Google Cloud access token.");
        return token;
      },
    });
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
  switch (provider) {
    case "e2b":
      if (!config.apiKey) throw missing();
      return createSandboxTransport({ provider, apiKey: config.apiKey });
    case "daytona":
      if (!config.apiKey) throw missing();
      return createSandboxTransport({
        provider,
        apiKey: config.apiKey,
        target: config.defaultTargetRegion === "eu" ? "eu" : "us",
        networkAccess: String(config.tier3NetworkAccess) === "true",
      });
    case "vercel":
      if (!config.apiToken || !config.teamId || !config.projectId) throw missing();
      return createSandboxTransport({
        provider,
        apiKey: config.apiToken,
        teamId: config.teamId,
        projectId: config.projectId,
      });
    case "boat":
      if (!config.apiKey) throw missing();
      return createSandboxTransport({ provider, apiKey: config.apiKey });
    case "exedev":
      if (!config.apiToken) throw missing();
      return createSandboxTransport({ provider, apiKey: config.apiToken });
    case "blaxel":
      if (!config.apiKey || !config.workspace) throw missing();
      return createSandboxTransport({
        provider,
        apiKey: config.apiKey,
        workspace: config.workspace,
        ...(config.region ? { region: config.region } : {}),
      });
    // No pause: the idle reaper terminates these instead (see pauseWorkspaceInternal).
    case "modal":
      if (!config.tokenId || !config.tokenSecret) throw missing();
      return createSandboxTransport({
        provider,
        tokenId: config.tokenId,
        apiKey: config.tokenSecret,
        ...(config.environment ? { environment: config.environment } : {}),
      });
    case "namespace":
      if (!config.apiToken) throw missing();
      return createSandboxTransport({
        provider,
        apiKey: config.apiToken,
        ...(config.region === "eu" ? { region: "eu" as const } : {}),
      });
    case "boxd":
      if (!config.apiKey) throw missing();
      return createSandboxTransport({
        provider,
        apiKey: config.apiKey,
        ...(config.region ? { region: config.region } : {}),
        ...(config.org ? { org: config.org } : {}),
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      });
    case "instabox":
      if (!config.apiKey) throw missing();
      return createSandboxTransport({
        provider,
        apiKey: config.apiKey,
        ...(config.orgId ? { orgId: config.orgId } : {}),
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
        ...(acceptsMinimumLease(config) ? { acceptMinimumLease: true } : {}),
      });
    // Sandboxes only: the router has no pause, so the idle reaper terminates these.
    case "computesdk":
      if (!config.apiKey) throw missing();
      return createSandboxTransport({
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
      return createSandboxTransport({
        provider,
        apiKey: config.apiToken,
        projectId: config.projectId,
        environmentId: config.environmentId,
        apiUrl: config.apiUrl,
      });
  }
}
