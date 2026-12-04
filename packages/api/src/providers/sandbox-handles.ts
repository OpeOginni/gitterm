import type { ComputeProvider, WorkspaceStatusResult } from "./compute";
import { destroyAndConfirm, SandboxProviderError } from "@gitterm/agent-runtime/sandbox/types";
import { managedSandboxTransport, parseSandboxHandle } from "../service/sandbox-transport";
import { AGENT_PORT_LABEL, afterResume } from "@gitterm/agent-runtime/sandbox/workspace";
import { pollHttpRuntimeHealth } from "../utils/runtime-health";

/**
 * Managed sandboxes are workspace rows whose `externalInstanceId` is a
 * `sandbox:<provider>:<id>` handle. Lifecycle code (termination queue, idle reaper,
 * restart, activity keep-alive, status reconcile) calls the cloud provider's
 * ComputeProvider with that handle; this wrapper sends those calls to the sandbox
 * transport instead, so every existing caller works unchanged.
 */
export function withSandboxHandles(
  provider: ComputeProvider,
  cloudProviderId?: string,
): ComputeProvider {
  const transportFor = async (handle: string) => {
    const parsed = parseSandboxHandle(handle);
    return parsed
      ? {
          transport: await managedSandboxTransport(parsed.provider, cloudProviderId),
          id: parsed.id,
        }
      : null;
  };
  return new Proxy(provider, {
    get(target, property, receiver) {
      const original = Reflect.get(target, property, receiver);
      switch (property) {
        case "terminateWorkspace":
          return async (externalId: string, ...rest: unknown[]) => {
            const sandbox = await transportFor(externalId);
            if (!sandbox) return original.call(target, externalId, ...rest);
            // Cleanup clears the handle after this returns, so it must mean "gone".
            await destroyAndConfirm(sandbox.transport, sandbox.id);
          };
        case "pauseWorkspace":
          return async (externalId: string, ...rest: unknown[]) => {
            const sandbox = await transportFor(externalId);
            if (!sandbox) return original.call(target, externalId, ...rest);
            await sandbox.transport.pause(sandbox.id);
          };
        case "resumeWorkspace":
          return async (
            externalId: string,
            region?: string,
            deployment?: string,
            recovery?: Parameters<ComputeProvider["resumeWorkspace"]>[3],
          ) => {
            const sandbox = await transportFor(externalId);
            if (recovery) {
              if (!sandbox?.transport.resumeFromDisk) {
                throw new SandboxProviderError(
                  "provider",
                  "This workspace does not support restarting from disk.",
                );
              }
              await sandbox.transport.resumeFromDisk(sandbox.id, recovery.env);
            } else {
              if (!sandbox) return original.call(target, externalId, region, deployment);
              await sandbox.transport.resume(sandbox.id);
            }
            try {
              const { transport, id } = sandbox;
              const preview = await afterResume(transport, id, recovery?.env);
              if (recovery?.health) {
                const port = Number((await transport.info(id)).labels[AGENT_PORT_LABEL]);
                const route = preview ?? (port ? await transport.preview(id, port) : undefined);
                const url = route && new URL(recovery.health.path, route.url).href;
                const ready =
                  url &&
                  (await pollHttpRuntimeHealth({
                    url,
                    headers: { ...route.headers, ...recovery.health.headers },
                    timeoutMs: 10_000,
                    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
                    isHealthy: (response) =>
                      response.ok &&
                      !!response.headers.get("content-type")?.includes("application/json"),
                  })) &&
                  // An agent that came back without its password would also answer the check
                  // above, so it must still challenge a request that has none.
                  (await fetch(url, {
                    headers: route?.headers,
                    redirect: "error",
                    signal: AbortSignal.timeout(5_000),
                  }).then(
                    (response) => response.status,
                    () => 0,
                  )) === 401;
                if (!ready) {
                  throw new SandboxProviderError(
                    "provider",
                    "The workspace restarted from disk, but its agent did not pass the connection check.",
                  );
                }
              }
              return preview ? { upstreamUrl: preview.url } : undefined;
            } catch (error) {
              if (recovery) {
                await sandbox.transport
                  .pause(sandbox.id)
                  .catch((cause) =>
                    console.error("Could not pause workspace after disk recovery failed:", cause),
                  );
              }
              throw error;
            }
          };
        case "getStatus":
          return async (externalId: string): Promise<WorkspaceStatusResult> => {
            const sandbox = await transportFor(externalId);
            if (!sandbox) return original.call(target, externalId);
            const { state } = await sandbox.transport.info(sandbox.id);
            return { status: state };
          };
        case "keepAliveWorkspace":
          return async (externalId: string, timeoutMs: number) => {
            const sandbox = await transportFor(externalId);
            if (!sandbox) return original?.call(target, externalId, timeoutMs);
            await sandbox.transport.keepAlive?.(sandbox.id, timeoutMs);
          };
        case "execCommand":
          return async (externalId: string, command: string) => {
            const sandbox = await transportFor(externalId);
            if (!sandbox) return original?.call(target, externalId, command);
            return sandbox.transport.run(sandbox.id, command);
          };
        default:
          return original;
      }
    },
  });
}
