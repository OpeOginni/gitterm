import { npmInstallCommand } from "@gitterm/schema/agent-install";
import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { pinFloatingDockerImage, resolveDirectImage } from "./provisioning.js";
import { createTransportDirectProvider } from "./transport.js";
import type { DaytonaDirectProviderConfig, DirectProviderAdapter } from "./types.js";

/** Daytona runs the Gitterm runtime image, which holds the agent. */
export function createDaytonaDirectProvider(
  config: DaytonaDirectProviderConfig,
): DirectProviderAdapter {
  if (!config.apiKey.trim()) throw new Error("Daytona apiKey is required");
  const native = config.macModel || config.windows;
  if (native && (config.image || config.cpu || config.memory || config.disk))
    throw new Error("Daytona native machines set their own image and resources.");
  const resources = {
    ...(config.cpu != null ? { cpu: config.cpu } : {}),
    ...(config.memory != null ? { memory: config.memory } : {}),
    ...(config.disk != null ? { disk: config.disk } : {}),
  };
  return createTransportDirectProvider({
    name: "daytona",
    capabilities: {
      persistence: "supported",
      recommendedLifecycle: "persistent",
      supportsPause: true,
      ephemeralPause: "stateful",
      supportsKeepAlive: true,
    },
    transport: createSandboxTransport({
      provider: "daytona",
      apiKey: config.apiKey,
      target: config.target,
    }),
    ...(native
      ? {
          machine: { macModel: config.macModel, windows: config.windows },
          // Windows npm needs a Windows path; Node comes with the Cygwin setup.
          setupCommands: [
            config.windows
              ? 'npm install -g --prefix "$(cygpath -w "$HOME/.local")" --no-audit --fund=false @opencode/cli@2'
              : npmInstallCommand(["@opencode/cli@2"]),
          ],
        }
      : { template: () => pinFloatingDockerImage(resolveDirectImage(config.image)) }),
    ...(Object.keys(resources).length ? { machine: { resources } } : {}),
    // Daytona's own default auto-stop interval.
    timeoutMs: 15 * 60_000,
  });
}
