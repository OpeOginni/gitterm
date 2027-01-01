import type { Sandbox } from "e2b";
import {
  classifyFailure,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  sandboxHandles,
  SandboxProviderError,
  terminated,
  validateLifetime,
  validatePort,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

export const DEFAULT_E2B_TEMPLATE = "base";
/** E2B Hobby accounts cap a sandbox at one hour; Pro at 24 hours. */
const profile = SANDBOX_PROVIDER_PROFILES.e2b;
const MAX_LIFETIME_MS = profile.capabilities.maxLifetimeMs;
const EXPIRES_LABEL = "gitterm_expires_at";

let sdk: typeof import("e2b") | undefined;
let sdkPromise: Promise<typeof import("e2b")> | undefined;
const loadSdk = () => (sdkPromise ??= import("e2b").then((m) => (sdk = m)));

const failure = (error: unknown, action: string) => {
  if (sdk && error instanceof sdk.RateLimitError)
    return new SandboxProviderError("rate_limited", `E2B rate-limited the request to ${action}.`);
  if (sdk && error instanceof sdk.TimeoutError)
    return new SandboxProviderError("timeout", `E2B timed out while trying to ${action}.`);
  return classifyFailure("E2B", error, action, {
    auth: (e) => Boolean(sdk && e instanceof sdk.AuthenticationError),
    notFound: (e) => Boolean(sdk && e instanceof sdk.NotFoundError),
  });
};

/**
 * The connection was refused: the sandbox is gone or paused, or its access token changed. It
 * doesn't prove that a command never started, so only file requests are repeated after it.
 */
const refused = (error: unknown) =>
  Boolean(
    sdk &&
    (error instanceof sdk.AuthenticationError ||
      (error instanceof sdk.NotFoundError && error.name !== "FileNotFoundError")),
  );
/** File requests also answer a stopped sandbox with a timeout, and can be repeated safely. */
const fileRefused = (error: unknown) =>
  refused(error) || Boolean(sdk && error instanceof sdk.TimeoutError);

function resumeFailure(error: unknown) {
  if (
    sdk &&
    error instanceof sdk.SandboxError &&
    error.message.startsWith("409:") &&
    error.message.includes("cannot be resumed with its memory") &&
    error.message.includes("memory: false")
  ) {
    return new SandboxProviderError(
      "disk_resume_required",
      "The saved memory cannot be resumed. The workspace can be restarted from its saved disk.",
    );
  }
  return failure(error, "resume the sandbox");
}

function infoFrom(info: {
  sandboxId: string;
  state: string;
  metadata?: Record<string, string>;
  startedAt: Date;
  endAt: Date;
}): SandboxProviderInfo {
  return {
    id: info.sandboxId,
    state: info.state === "paused" ? "paused" : "running",
    labels: info.metadata ?? {},
    startedAt: info.startedAt.toISOString(),
    expiresAt: info.metadata?.[EXPIRES_LABEL] ?? info.endAt.toISOString(),
  };
}

type Connection = { sandbox: Sandbox; expiresAt: number };

/** E2B `base` template: no coding agent. The provider kills (or pauses) at the timeout. */
export function createE2BSandboxTransport(config: {
  apiKey: string;
  template?: string;
  /** A snapshot every sandbox starts from, unless the create call names another. */
  snapshot?: string;
}): SandboxTransport {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new SandboxProviderError("auth", "E2B apiKey is empty.");
  const opts = { apiKey };

  async function info(id: string): Promise<SandboxProviderInfo> {
    try {
      const { Sandbox } = await loadSdk();
      return infoFrom(await Sandbox.getInfo(id, opts));
    } catch (error) {
      const classified = failure(error, "read the sandbox");
      if (classified.code === "not_found") return terminated(id);
      throw classified;
    }
  }

  /** When a sandbox that can still be used ends. */
  function deadline(current: SandboxProviderInfo): number {
    if (current.state === "terminated")
      throw new SandboxProviderError("not_found", "The sandbox no longer exists.");
    const expiresAt = Date.parse(current.expiresAt ?? "");
    if (!(expiresAt - Date.now() > 1_000))
      throw new SandboxProviderError("not_found", "The sandbox has reached its lifetime limit.");
    return expiresAt;
  }

  /** Reads a sandbox that work can be sent to. Never connects, which resumes a paused one. */
  async function running(id: string): Promise<SandboxProviderInfo> {
    const current = await info(id);
    if (current.state === "paused")
      throw new SandboxProviderError("not_found", "The E2B sandbox is paused.");
    deadline(current);
    return current;
  }

  /**
   * Connecting extends a running sandbox's timeout when the requested value is longer,
   * so pass the remaining lifetime: a reconnect must never outlive the approved deadline.
   * `current` is the info just read. Connecting resumes a paused sandbox, so only `resume`
   * passes one.
   */
  async function connect(id: string, current: SandboxProviderInfo): Promise<Connection> {
    const expiresAt = deadline(current);
    const timeoutMs = expiresAt - Date.now();
    const { Sandbox } = await loadSdk();
    return { sandbox: await Sandbox.connect(id, { ...opts, timeoutMs }), expiresAt };
  }

  const connections = sandboxHandles<Connection>(
    async (id) => {
      const current = await running(id);
      try {
        return await connect(id, current);
      } catch (error) {
        throw failure(error, "connect to the sandbox");
      }
    },
    {
      // A connection is reused only while the sandbox has lifetime left, as connect() requires.
      usable: ({ expiresAt }) => expiresAt - Date.now() > 1_000,
      check: running,
    },
  );

  return {
    provider: "e2b",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, MAX_LIFETIME_MS);
      const onTimeout = input.onTimeout ?? "kill";
      const labels = {
        ...input.labels,
        // A paused sandbox has no fixed deadline; only killed ones carry one.
        ...(onTimeout === "kill"
          ? { [EXPIRES_LABEL]: new Date(Date.now() + input.timeoutMs).toISOString() }
          : {}),
      };
      const { Sandbox } = await loadSdk();
      let sandbox: Sandbox;
      try {
        // E2B fixes resources per template; each size is its own `<template><suffix>`.
        // A snapshot is a template too, with the size it was saved at.
        // The suffix belongs to the template name, before any `:tag`.
        const [name, tag] = (input.template ?? config.template ?? DEFAULT_E2B_TEMPLATE).split(":");
        const source =
          input.snapshot ??
          config.snapshot ??
          `${name}${input.machine?.templateSuffix ?? ""}${tag ? `:${tag}` : ""}`;
        sandbox = await Sandbox.create(source, {
          ...opts,
          timeoutMs: input.timeoutMs,
          metadata: labels,
          ...(input.env ? { envs: input.env } : {}),
          lifecycle: { onTimeout },
          network: { allowPublicTraffic: input.publicPreviews === true },
        });
      } catch (error) {
        throw failure(error, "create a sandbox");
      }
      try {
        // Read while the probe runs. Both settle before a failure deletes the sandbox.
        const [probe, details] = await Promise.allSettled([
          sandbox.commands.run("true", { timeoutMs: 30_000 }),
          Sandbox.getInfo(sandbox.sandboxId, opts),
        ]);
        if (probe.status === "rejected") throw probe.reason;
        if (details.status === "rejected") throw details.reason;
        const created = infoFrom(details.value);
        connections.hold(created.id, { sandbox, expiresAt: Date.parse(created.expiresAt ?? "") });
        return created;
      } catch (error) {
        // Never leave a billable sandbox behind when setup after creation fails.
        return discardFailedCreate(
          (id) => Sandbox.kill(id, opts),
          sandbox.sandboxId,
          failure(error, "prepare the sandbox"),
        );
      }
    },

    async info(id) {
      const current = await info(id);
      if (current.state !== "running") connections.drop(id);
      return current;
    },

    async list(labels) {
      try {
        const { Sandbox } = await loadSdk();
        const paginator = Sandbox.list({
          ...opts,
          query: {
            // E2B rejects an empty metadata filter.
            ...(Object.keys(labels).length ? { metadata: labels } : {}),
            state: ["running", "paused"],
          },
        });
        const items: SandboxProviderInfo[] = [];
        while (paginator.hasNext && items.length < 500) {
          for (const item of await paginator.nextItems()) items.push(infoFrom(item));
        }
        return items;
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
    },

    async destroy(id) {
      try {
        const { Sandbox } = await loadSdk();
        await connections.changing(id, () => Sandbox.kill(id, opts));
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause(id) {
      try {
        const { Sandbox } = await loadSdk();
        await connections.changing(id, () => Sandbox.pause(id, opts));
      } catch (error) {
        throw failure(error, "pause the sandbox");
      }
    },

    async resume(id) {
      try {
        const { Sandbox } = await loadSdk();
        // connect() preserves the direct sandbox's remaining lifetime.
        await connections.changing(id, async () => {
          const current = await info(id);
          if (current.labels[EXPIRES_LABEL]) await connect(id, current);
          else await Sandbox.connect(id, opts);
        });
      } catch (error) {
        if (error instanceof SandboxProviderError) throw error;
        throw resumeFailure(error);
      }
    },

    async resumeFromDisk(id) {
      const current = await info(id);
      if (current.state === "terminated")
        throw new SandboxProviderError("not_found", "The sandbox no longer exists.");
      const expiresAt = current.labels[EXPIRES_LABEL];
      const timeout = expiresAt ? Math.floor((Date.parse(expiresAt) - Date.now()) / 1000) : 300;
      if (!(timeout >= 1))
        throw new SandboxProviderError("not_found", "The sandbox has reached its lifetime limit.");
      try {
        const { ApiClient, ConnectionConfig } = await loadSdk();
        const connection = new ConnectionConfig(opts);
        const { api } = new ApiClient(connection);
        // E2B accepts memory on /connect; SDK 2.46 does not expose it on Sandbox.connect.
        const body = { timeout, memory: false };
        const { response } = await connections.changing(id, () =>
          api.POST("/sandboxes/{sandboxID}/connect", {
            params: { path: { sandboxID: id } },
            body,
            signal: connection.getSignal(),
          }),
        );
        if (!response.ok)
          throw new SandboxProviderError(
            response.status === 404
              ? "not_found"
              : response.status === 429
                ? "rate_limited"
                : "provider",
            `The provider could not restart the sandbox from disk (${response.status}).`,
          );
        return { fromDisk: response.status === 201 };
      } catch (error) {
        if (error instanceof SandboxProviderError) throw error;
        throw failure(error, "restart the sandbox from disk");
      }
    },

    async keepAlive(id, timeoutMs) {
      try {
        const { Sandbox } = await loadSdk();
        await Sandbox.setTimeout(id, timeoutMs, opts);
      } catch (error) {
        throw failure(error, "extend the sandbox timeout");
      }
    },

    async run(id, command, options = {}) {
      try {
        // Never repeated: no error proves that the command didn't start.
        return await connections.use(id, async ({ sandbox }) => {
          try {
            const { exitCode, stdout, stderr } = await sandbox.commands.run(command, {
              cwd: options.cwd,
              envs: options.env,
              timeoutMs: options.timeoutMs ?? 60_000,
            });
            return { exitCode, stdout, stderr };
          } catch (error) {
            if (!(sdk && error instanceof sdk.CommandExitError)) throw error;
            return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
          }
        });
      } catch (error) {
        // `use` already reported a sandbox that is gone or paused. Callers stop on `not_found`
        // and `auth`, but the next command gets a new connection.
        if (refused(error))
          throw new SandboxProviderError(
            "provider",
            "The connection to the E2B sandbox was lost before the command finished. Run it again.",
          );
        throw failure(error, "run a command");
      }
    },

    async writeFile(id, path, data) {
      try {
        await connections.use(
          id,
          ({ sandbox }) => sandbox.files.write(path, new Blob([data as Uint8Array<ArrayBuffer>])),
          fileRefused,
        );
      } catch (error) {
        throw failure(error, "upload a file");
      }
    },

    async writeFiles(id, files) {
      if (!files.length) return;
      try {
        await connections.use(
          id,
          ({ sandbox }) =>
            sandbox.files.write(
              files.map(({ path, data }) => ({
                path,
                data: new Blob([data as Uint8Array<ArrayBuffer>]),
              })),
            ),
          fileRefused,
        );
      } catch (error) {
        throw failure(error, "upload files");
      }
    },

    async readFile(id, path) {
      try {
        return await connections.use(
          id,
          ({ sandbox }) => sandbox.files.read(path, { format: "bytes" }),
          fileRefused,
        );
      } catch (error) {
        throw failure(error, "download a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      return connections.use(id, async ({ sandbox }) => {
        const token = sandbox.trafficAccessToken;
        const headers: Record<string, string> = token ? { "e2b-traffic-access-token": token } : {};
        return { url: `https://${sandbox.getHost(port)}`, headers };
      });
    },

    snapshots: {
      async create(id, name) {
        try {
          const { Sandbox } = await loadSdk();
          return (
            await connections.changing(id, () => Sandbox.createSnapshot(id, { ...opts, name }))
          ).snapshotId;
        } catch (error) {
          throw failure(error, "snapshot the sandbox");
        }
      },
      async delete(snapshotId) {
        try {
          const { Sandbox } = await loadSdk();
          await Sandbox.deleteSnapshot(snapshotId, opts);
        } catch (error) {
          const classified = failure(error, "delete the snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
