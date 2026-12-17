import type { ComputeProvider, WorkspaceStatusResult } from "./compute";
import {
  destroyAndConfirm,
  SandboxProviderError,
  type SandboxStopped,
} from "@gitterm/agent-runtime/sandbox/types";
import { managedSandboxTransport, parseSandboxHandle } from "../service/sandbox-transport";
import { afterResume, readAgentExit } from "@gitterm/agent-runtime/sandbox/workspace";
import { pollHttpRuntimeHealth } from "../utils/runtime-health";
import { proxyRouteHeaders } from "../service/proxy-route-headers";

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
            if (!sandbox && !recovery?.mode)
              return original.call(target, externalId, region, deployment);
            if (!sandbox || (recovery?.mode && !sandbox.transport.resumeFromDisk)) {
              throw new SandboxProviderError(
                "provider",
                "This workspace does not support restarting from disk.",
              );
            }
            const { transport, id } = sandbox;
            let fromDisk: boolean | undefined;
            if (recovery?.mode === "disk") {
              const result = await transport.resumeFromDisk!(id, recovery.env);
              fromDisk = result?.fromDisk;
            } else {
              const result = await transport.resume(id, recovery?.env);
              fromDisk = result?.fromDisk;
            }
            try {
              const preview = await afterResume(transport, id, recovery?.env);
              let route = preview;
              if (recovery?.health) {
                if (!route && !recovery.route) {
                  route = await transport.preview(id, recovery.health.port);
                }
                const healthRoute = route ?? recovery.route;
                const url = healthRoute && new URL(recovery.health.path, healthRoute.url).href;
                const ready =
                  url &&
                  (await pollHttpRuntimeHealth({
                    url,
                    headers: { ...healthRoute.headers, ...recovery.health.headers },
                    timeoutMs: 10_000,
                    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
                    isHealthy: (response) =>
                      response.ok &&
                      !!response.headers.get("content-type")?.includes("application/json"),
                  })) &&
                  // An agent that came back without its password would also answer the check
                  // above, so it must still challenge a request that has none.
                  (await fetch(url, {
                    headers: healthRoute.headers,
                    redirect: "error",
                    signal: AbortSignal.timeout(5_000),
                  }).then(
                    (response) => response.status,
                    () => 0,
                  )) === 401;
                if (!ready) {
                  throw new SandboxProviderError(
                    "provider",
                    "The workspace started, but its agent did not pass the connection check.",
                  );
                }
              }
              if (!recovery) return preview ? { upstreamUrl: preview.url } : undefined;
              return {
                fromDisk,
                ...(route
                  ? {
                      upstreamUrl: route.url,
                      upstreamAccess: { headers: proxyRouteHeaders(route.headers) },
                    }
                  : {}),
              };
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
            const { state, stopped } = await sandbox.transport.info(sandbox.id);
            return stopped ? { status: state, stopped } : { status: state };
          };
        case "keepAliveWorkspace":
          return async (externalId: string, timeoutMs: number) => {
            const sandbox = await transportFor(externalId);
            if (!sandbox) return original?.call(target, externalId, timeoutMs);
            await sandbox.transport.keepAlive?.(sandbox.id, timeoutMs);
          };
        case "execCommand":
          return async (
            externalId: string,
            command: string,
            options?: { env?: Record<string, string> },
          ) => {
            const sandbox = await transportFor(externalId);
            if (!sandbox) return original?.call(target, externalId, command, options);
            return sandbox.transport.run(sandbox.id, command, options);
          };
        default:
          return original;
      }
    },
  });
}

/**
 * Why the agent server inside a running `sandbox:<provider>:<id>` workspace died, or null while
 * it runs, for other handles, or when the sandbox cannot be reached. The machine stays up after
 * its agent dies (for example of OOM), so the provider's status alone misses it.
 */
export async function inspectWorkspaceAgentExit(
  externalId: string,
  cloudProviderId?: string,
): Promise<SandboxStopped | null> {
  const parsed = parseSandboxHandle(externalId);
  if (!parsed) return null;
  const transport = await managedSandboxTransport(parsed.provider, cloudProviderId);
  const exit = await readAgentExit(transport, parsed.id);
  if (!exit) return null;
  const { exitCode, oom } = exit;
  return oom
    ? {
        reason: "oom",
        detail: `The agent ran out of memory (exit ${exitCode}). Use a larger machine size.`,
        exitCode,
      }
    : { reason: "error", detail: `The agent exited unexpectedly (exit ${exitCode}).`, exitCode };
}
