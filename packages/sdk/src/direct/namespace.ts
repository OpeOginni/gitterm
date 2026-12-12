import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { resolveDirectImage } from "./provisioning.js";
import { createTransportDirectProvider } from "./transport.js";
import type { DirectProviderAdapter, NamespaceDirectProviderConfig } from "./types.js";

/**
 * Namespace instances running the Gitterm runtime image. Namespace cannot pause an instance,
 * and its agent URL is public, so the workspace password is what protects it.
 */
export function createNamespaceDirectProvider(
  config: NamespaceDirectProviderConfig,
): DirectProviderAdapter {
  if (!config.apiToken.trim()) throw new Error("Namespace apiToken is required");
  return createTransportDirectProvider({
    name: "namespace",
    capabilities: {
      persistence: "unsupported",
      recommendedLifecycle: "ephemeral",
      supportsPause: false,
      ephemeralPause: "unsupported",
      supportsKeepAlive: true,
    },
    transport: createSandboxTransport({
      provider: "namespace",
      apiKey: config.apiToken,
      ...(config.region ? { region: config.region } : {}),
    }),
    template: async () => resolveDirectImage(config.image),
    machine: {
      ...(config.vcpus ? { vcpus: config.vcpus } : {}),
      ...(config.memoryMb ? { memoryMb: config.memoryMb } : {}),
      ...(config.arch ? { arch: config.arch } : {}),
    },
    timeoutMs: config.timeoutMs ?? 60 * 60_000,
    setupCommands: config.runtimeSetupCommands,
  });
}
