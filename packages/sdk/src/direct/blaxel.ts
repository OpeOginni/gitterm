import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { createTransportDirectProvider } from "./transport.js";
import type { BlaxelDirectProviderConfig, DirectProviderAdapter } from "./types.js";

/**
 * Blaxel boots only its own images, so the agent is installed on its Node image. An idle
 * sandbox goes to standby by itself and wakes on the next request.
 */
export function createBlaxelDirectProvider(
  config: BlaxelDirectProviderConfig,
): DirectProviderAdapter {
  if (!config.apiKey.trim() || !config.workspace.trim())
    throw new Error("Blaxel apiKey and workspace are required");
  return createTransportDirectProvider({
    name: "blaxel",
    capabilities: {
      persistence: "supported",
      recommendedLifecycle: "ephemeral",
      supportsPause: true,
      ephemeralPause: "stateful",
      supportsKeepAlive: false,
    },
    transport: createSandboxTransport({
      provider: "blaxel",
      apiKey: config.apiKey,
      workspace: config.workspace,
      ...(config.image ? { image: config.image } : {}),
      ...(config.region ? { region: config.region } : {}),
    }),
    ...(config.memory ? { machine: { memory: config.memory } } : {}),
    timeoutMs: config.timeoutMs ?? 60 * 60_000,
    setupCommands: config.runtimeSetupCommands ?? [
      "command -v git >/dev/null || (apt-get update && apt-get install -y git)",
      "npm install -g @opencode/cli@2 --no-audit --fund=false",
    ],
  });
}
