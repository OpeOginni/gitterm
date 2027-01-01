import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { createTransportDirectProvider } from "./transport.js";
import type { DirectProviderAdapter, InstaboxDirectProviderConfig } from "./types.js";

/**
 * InstaBox sandboxes: Firecracker Linux microVMs, GPU machines, and dedicated Apple Silicon
 * macOS boxes (requires the literal `acceptMinimumLease: true` for the 24-hour minimum Mac lease).
 * The agent port is public, protected by the workspace password, since InstaBox private ports
 * use `Authorization: Bearer` which collides with OpenCode's Basic auth. Other ports stay private.
 */
export function createInstaboxDirectProvider(
  config: InstaboxDirectProviderConfig,
): DirectProviderAdapter {
  if (!config.apiKey.trim()) throw new Error("InstaBox apiKey is required");
  const template = config.template?.trim() || undefined;
  if (config.windows === true || template === "windows")
    throw new Error("InstaBox Windows is supported for sandboxes only right now, not workspaces.");
  const macOS = config.macOS === true || template === "macos";
  const acceptMinimumLease = config.acceptMinimumLease === true;
  return createTransportDirectProvider({
    name: "instabox",
    capabilities: {
      persistence: "supported",
      recommendedLifecycle: "ephemeral",
      supportsPause: true,
      ephemeralPause: macOS ? "state-losing" : "stateful",
      supportsKeepAlive: false,
    },
    transport: createSandboxTransport({
      provider: "instabox",
      apiKey: config.apiKey,
      ...(config.orgId ? { orgId: config.orgId } : {}),
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...(template ? { template } : {}),
      ...(config.snapshot ? { snapshot: config.snapshot } : {}),
      ...(macOS ? { macOS: true } : {}),
      ...(acceptMinimumLease ? { acceptMinimumLease: true } : {}),
    }),
    machine: {
      ...(config.vcpus ? { vcpus: config.vcpus } : {}),
      ...(config.memMiB ? { memMiB: config.memMiB } : {}),
      ...(config.gpu ? { gpu: config.gpu } : {}),
      ...(macOS ? { macOS: true } : {}),
      ...(acceptMinimumLease ? { acceptMinimumLease: true } : {}),
    },
    publicPreviews: true,
    fromSnapshot: Boolean(config.snapshot),
    timeoutMs: config.timeoutMs ?? 60 * 60_000,
    setupCommands: config.runtimeSetupCommands ?? [
      "npm install -g @opencode/cli@2 --no-audit --fund=false",
    ],
  });
}
