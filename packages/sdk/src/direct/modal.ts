import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { resolveDirectImage } from "./provisioning.js";
import { createTransportDirectProvider } from "./transport.js";
import type { DirectProviderAdapter, ModalDirectProviderConfig } from "./types.js";

/** Modal sandboxes from the Gitterm runtime image. Modal cannot pause a sandbox. */
export function createModalDirectProvider(
  config: ModalDirectProviderConfig,
): DirectProviderAdapter {
  if (!config.tokenId.trim() || !config.tokenSecret.trim())
    throw new Error("Modal tokenId and tokenSecret are required");
  return createTransportDirectProvider({
    name: "modal",
    capabilities: {
      persistence: "unsupported",
      recommendedLifecycle: "ephemeral",
      supportsPause: false,
      ephemeralPause: "unsupported",
      supportsKeepAlive: false,
    },
    transport: createSandboxTransport({
      provider: "modal",
      tokenId: config.tokenId,
      apiKey: config.tokenSecret,
      ...(config.environment ? { environment: config.environment } : {}),
    }),
    template: async () => resolveDirectImage(config.image),
    machine: {
      ...(config.cpu ? { cpu: config.cpu } : {}),
      ...(config.memoryMiB ? { memoryMiB: config.memoryMiB } : {}),
      ...(config.gpu ? { gpu: config.gpu } : {}),
    },
    timeoutMs: config.timeoutMs ?? 60 * 60_000,
    setupCommands: config.runtimeSetupCommands,
  });
}
