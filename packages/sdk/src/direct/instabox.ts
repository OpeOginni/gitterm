import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { createTransportDirectProvider } from "./transport.js";
import type { DirectProviderAdapter, InstaboxDirectProviderConfig } from "./types.js";

/**
 * InstaBox sandboxes: Firecracker Linux microVMs, GPU machines, and dedicated Apple Silicon
 * macOS boxes (requires `acceptMinimumLease: true` for the 24-hour minimum Mac lease).
 * Agent workspaces use public port URLs protected by the workspace password, since InstaBox
 * private ports use `Authorization: Bearer` which collides with OpenCode's Basic auth.
 */
export function createInstaboxDirectProvider(
  config: InstaboxDirectProviderConfig,
): DirectProviderAdapter {
  if (!config.apiKey.trim()) throw new Error("InstaBox apiKey is required");
  return createTransportDirectProvider({
    name: "instabox",
    capabilities: {
      persistence: "supported",
      recommendedLifecycle: "ephemeral",
      supportsPause: true,
      ephemeralPause: config.macOS ? "state-losing" : "stateful",
      supportsKeepAlive: false,
    },
    transport: createSandboxTransport({
      provider: "instabox",
      apiKey: config.apiKey,
      ...(config.orgId ? { orgId: config.orgId } : {}),
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...(config.template ? { template: config.template } : {}),
      ...(config.snapshot ? { snapshot: config.snapshot } : {}),
      ...(config.windows ? { windows: true } : {}),
      ...(config.macOS ? { macOS: true } : {}),
      ...(config.acceptMinimumLease ? { acceptMinimumLease: true } : {}),
    }),
    machine: {
      ...(config.vcpus ? { vcpus: config.vcpus } : {}),
      ...(config.memMiB ? { memMiB: config.memMiB } : {}),
      ...(config.gpu ? { gpu: config.gpu } : {}),
      ...(config.windows ? { windows: true } : {}),
      ...(config.macOS ? { macOS: true } : {}),
      ...(config.acceptMinimumLease ? { acceptMinimumLease: true } : {}),
    },
    publicPreviews: true,
    timeoutMs: config.timeoutMs ?? 60 * 60_000,
    setupCommands: config.runtimeSetupCommands ?? [
      "npm install -g @opencode/cli@2 --no-audit --fund=false",
    ],
  });
}
