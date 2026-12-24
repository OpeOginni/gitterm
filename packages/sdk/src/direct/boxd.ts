import { createSandboxTransport } from "@gitterm/agent-runtime/sandbox/index";
import { createTransportDirectProvider } from "./transport.js";
import type { BoxdDirectProviderConfig, DirectProviderAdapter } from "./types.js";

/**
 * Hardware-isolated boxd microVMs. Machines hibernate when paused (keeping memory and
 * processes) and wake on resume. The agent URL uses a public subdomain proxy protected by
 * the workspace password, since boxd private proxies use `Authorization: Bearer` which
 * collides with OpenCode's Basic auth.
 */
export function createBoxdDirectProvider(config: BoxdDirectProviderConfig): DirectProviderAdapter {
  if (!config.apiKey.trim()) throw new Error("Boxd apiKey is required");
  return createTransportDirectProvider({
    name: "boxd",
    capabilities: {
      persistence: "supported",
      recommendedLifecycle: "ephemeral",
      supportsPause: true,
      ephemeralPause: "stateful",
      supportsKeepAlive: true,
    },
    transport: createSandboxTransport({
      provider: "boxd",
      apiKey: config.apiKey,
      ...(config.region ? { region: config.region } : {}),
      ...(config.org ? { org: config.org } : {}),
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      ...(config.image ? { image: config.image } : {}),
      ...(config.snapshot ? { snapshot: config.snapshot } : {}),
    }),
    machine: {
      ...(config.vcpu ? { vcpu: config.vcpu } : {}),
      ...(config.memory ? { memory: config.memory } : {}),
    },
    publicPreviews: true,
    fromSnapshot: Boolean(config.snapshot),
    timeoutMs: config.timeoutMs ?? 60 * 60_000,
    setupCommands: config.runtimeSetupCommands ?? [
      "npm install -g @opencode/cli@2 --no-audit --fund=false",
    ],
  });
}
