import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { npmInstallCommand } from "@gitterm/schema/agent-install";
import { createTransportDirectProvider } from "./transport.js";
import type { BoatDirectProviderConfig, DirectProviderAdapter } from "./types.js";

/** Boat's base image ships OpenCode; it's installed only when that won't do. */
export function createBoatDirectProvider(config: BoatDirectProviderConfig): DirectProviderAdapter {
  if (!config.apiKey.trim()) throw new Error("Boat apiKey is required");
  return createTransportDirectProvider({
    name: "boat",
    capabilities: {
      persistence: "supported",
      recommendedLifecycle: "ephemeral",
      supportsPause: true,
      ephemeralPause: "stateful",
      supportsKeepAlive: true,
    },
    transport: createSandboxTransport({ provider: "boat", apiKey: config.apiKey }),
    ...(config.size ? { machine: { size: config.size } } : {}),
    // `null` asked for no time limit; Boat allows at most a day.
    timeoutMs: config.timeoutMs === null ? 24 * 60 * 60_000 : (config.timeoutMs ?? 10 * 60_000),
    setupCommands: config.runtimeSetupCommands ?? [npmInstallCommand(["@opencode/cli@2"])],
  });
}
