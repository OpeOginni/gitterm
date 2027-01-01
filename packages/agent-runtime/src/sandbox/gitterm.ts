import {
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  validateLifetime,
  type SandboxFailureCode,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

const at = (id: string) => `/v1/sandboxes/${encodeURIComponent(id)}`;
const json = async <T>(response: Response) => (await response.json()) as T;
const info = (sandbox: {
  id: string;
  state: SandboxProviderInfo["state"];
  labels: Record<string, string>;
  startedAt: string | null;
  expiresAt: string | null;
  stopped?: SandboxProviderInfo["stopped"];
}): SandboxProviderInfo => ({
  id: sandbox.id,
  state: sandbox.state,
  labels: sandbox.labels,
  startedAt: sandbox.startedAt,
  expiresAt: sandbox.expiresAt,
  ...(sandbox.stopped ? { stopped: sandbox.stopped } : {}),
});

/**
 * Gitterm's own sandboxes, on gitterm.dev only (self-hosted deployments never configure them).
 * Callers ask for a machine by key (such as `small` or `medium`), from the machine profile's
 * `size` option; Compute lists them at `GET /v1/machines`. A thin client for the service's API, authenticated with the token the Gitterm
 * server holds.
 */
export function createGittermComputeTransport(config: {
  url: string;
  serviceToken: string;
}): SandboxTransport {
  const base = config.url.replace(/\/$/, "");
  const profile = SANDBOX_PROVIDER_PROFILES.gitterm;

  async function call(
    method: string,
    path: string,
    action: string,
    body?: unknown,
    raw?: Uint8Array,
    timeoutMs = 150_000,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${config.serviceToken}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(raw ? { "content-type": "application/octet-stream" } : {}),
        },
        body: raw
          ? (raw as Uint8Array<ArrayBuffer>)
          : body !== undefined
            ? JSON.stringify(body)
            : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new SandboxProviderError(
        timedOut ? "timeout" : "provider",
        `Gitterm ${timedOut ? "timed out" : "could not be reached"} while trying to ${action}.`,
      );
    }
    if (response.ok) return response;
    const error = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
    };
    // Service credentials and managed provider keys are deployment settings, not user keys.
    if (response.status === 401)
      throw new SandboxProviderError(
        "provider",
        `Gitterm rejected this server's COMPUTE_SERVICE_TOKEN while trying to ${action}.`,
      );
    const code: SandboxFailureCode =
      (
        [
          "not_found",
          "rate_limited",
          "timeout",
          "disk_resume_required",
          "disk_unavailable",
        ] as const
      ).find((known) => known === error.error?.code) ?? "provider";
    throw new SandboxProviderError(
      code,
      error.error?.message ?? `Gitterm failed to ${action} (${response.status}).`,
    );
  }

  return {
    provider: "gitterm",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const size = input.machine?.size;
      if (typeof size !== "string")
        throw new Error("Gitterm sandboxes need a machine profile with a size");
      return info(
        await json(
          await call(
            "POST",
            "/v1/sandboxes",
            "create a sandbox",
            {
              size,
              // An image name, e.g. an agent workspace image; omitted for a plain sandbox.
              image: input.template,
              env: input.env,
              resumeCommand: input.resumeCommand,
              timeoutMs: input.timeoutMs,
              onTimeout: input.onTimeout ?? "kill",
              publicPreviews: input.publicPreviews === true,
              labels: input.labels,
              // A snapshot Compute saved earlier; the machine starts from its disk and size.
              snapshot: input.snapshot,
            },
            undefined,
            // Installing an image can take minutes.
            20 * 60_000,
          ),
        ),
      );
    },
    async info(id) {
      try {
        return info(await json(await call("GET", at(id), "read the sandbox")));
      } catch (error) {
        if (error instanceof SandboxProviderError && error.code === "not_found")
          return { id, state: "terminated", labels: {}, startedAt: null, expiresAt: null };
        throw error;
      }
    },
    async list(labels) {
      const query = encodeURIComponent(JSON.stringify(labels));
      const sandboxes = await json<Parameters<typeof info>[0][]>(
        await call("GET", `/v1/sandboxes?labels=${query}`, "list sandboxes"),
      );
      return sandboxes.map(info);
    },
    async destroy(id) {
      await call("DELETE", at(id), "delete the sandbox");
    },
    async pause(id) {
      await call("POST", `${at(id)}/pause`, "pause the sandbox", {});
    },
    async resume(id, env) {
      await call("POST", `${at(id)}/resume`, "resume the sandbox", { env });
    },
    async resumeFromDisk(id, env) {
      const result = await json<{ fromDisk?: boolean }>(
        await call("POST", `${at(id)}/resume-from-disk`, "restart the sandbox from disk", { env }),
      );
      if (typeof result.fromDisk === "boolean") return { fromDisk: result.fromDisk };
    },
    async keepAlive(id, timeoutMs) {
      await call("POST", `${at(id)}/keep-alive`, "extend the sandbox", { timeoutMs });
    },
    async run(id, command, options = {}) {
      return json(
        await call(
          "POST",
          `${at(id)}/exec`,
          "run a command",
          { command, ...options },
          undefined,
          (options.timeoutMs ?? 60_000) + 30_000,
        ),
      );
    },
    async writeFile(id, path, data) {
      await call(
        "PUT",
        `${at(id)}/files?path=${encodeURIComponent(path)}`,
        "write a file",
        undefined,
        data,
      );
    },
    async readFile(id, path) {
      const response = await call(
        "GET",
        `${at(id)}/files?path=${encodeURIComponent(path)}`,
        "read a file",
      );
      return new Uint8Array(await response.arrayBuffer());
    },
    async preview(id, port) {
      return json(await call("GET", `${at(id)}/previews/${port}`, "open a preview"));
    },

    snapshots: {
      // Compute answers once the snapshot is ready, which can take many minutes.
      async create(id, name) {
        const saved = await json<{ id: string }>(
          await call(
            "POST",
            `${at(id)}/snapshots`,
            "snapshot the sandbox",
            { name },
            undefined,
            35 * 60_000,
          ),
        );
        return saved.id;
      },
      async delete(snapshotId) {
        try {
          await call(
            "DELETE",
            `/v1/snapshots/${encodeURIComponent(snapshotId)}`,
            "delete the snapshot",
          );
        } catch (error) {
          if (!(error instanceof SandboxProviderError) || error.code !== "not_found") throw error;
        }
      },
    },
  };
}
