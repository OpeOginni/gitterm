import { randomBytes } from "node:crypto";
import { powershell, windowsPath, windowsScript, WINDOWS_BASH, WINDOWS_SETUP } from "./windows";
import type { ModalClient, Sandbox } from "modal";
import {
  classifyFailure,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  terminated,
  validateLifetime,
  validatePort,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

const profile = SANDBOX_PROVIDER_PROFILES.modal;
/** Modal boots any public registry image; this one has Node, git and curl. */
export const DEFAULT_MODAL_SANDBOX_IMAGE = "node:22-bookworm";
/** Every sandbox belongs to a Modal App; Gitterm keeps its own in each account. */
const APP_NAME = "gitterm-sandboxes";
const EXPIRES_LABEL = "gitterm_expires_at";
const STARTED_LABEL = "gitterm_started_at";

let sdk: typeof import("modal") | undefined;
let sdkPromise: Promise<typeof import("modal")> | undefined;
// Load the heavy Modal/gRPC SDK only when a Modal call actually runs.
const loadSdk = () => (sdkPromise ??= import("modal").then((m) => (sdk = m)));

const failure = (error: unknown, action: string) => {
  if (sdk && error instanceof sdk.ResourceExhaustedError)
    return new SandboxProviderError(
      "rate_limited",
      `Modal had no capacity or quota left to ${action}.`,
    );
  if (sdk && (error instanceof sdk.TimeoutError || error instanceof sdk.SandboxTimeoutError))
    return new SandboxProviderError("timeout", `Modal timed out while trying to ${action}.`);
  return classifyFailure("Modal", error, action, {
    notFound: (e) => Boolean(sdk && e instanceof sdk.NotFoundError),
    // Modal reports a bad token as the gRPC status, without an error class of its own.
    auth: (e) => [16, 7].includes((e as { code?: number })?.code ?? -1),
  });
};

const NO_PAUSE = "Modal sandboxes cannot be paused. They run until deleted or their lifetime ends.";

/**
 * Modal Sandboxes from a registry image. Modal has no pause: a sandbox runs until it is
 * terminated or reaches its timeout (at most 24 hours). Snapshots save the filesystem as an
 * image new sandboxes start from; the sandbox keeps running. Previews use connect tokens,
 * which reach any port without declaring it at creation.
 */
export function createModalSandboxTransport(config: {
  tokenId: string;
  /** The token secret. */
  apiKey: string;
  /** Modal environment; the account's default when omitted. */
  environment?: string;
  image?: string;
  /** A snapshot every sandbox starts from, unless the create call names another. */
  snapshot?: string;
  /** Used when no machine profile is given. */
  cpu?: number;
  memoryMiB?: number;
  /** A GPU type such as `L4` or `H100:2`. */
  gpu?: string;
  windows?: boolean;
}): SandboxTransport {
  if (!config.tokenId?.trim() || !config.apiKey?.trim())
    throw new SandboxProviderError("auth", "Modal tokenId and token secret (apiKey) are required.");
  let clientPromise: Promise<ModalClient> | undefined;
  const getClient = () =>
    (clientPromise ??= loadSdk().then(
      ({ ModalClient }) =>
        new ModalClient({
          tokenId: config.tokenId.trim(),
          tokenSecret: config.apiKey.trim(),
          ...(config.environment ? { environment: config.environment } : {}),
        }),
    ));
  // One handle per sandbox, so a call does not look the sandbox up again.
  const handles = new Map<string, Sandbox>();
  const windowsIds = new Set<string>();
  const handle = async (id: string) => {
    const known = handles.get(id);
    if (known) return known;
    try {
      const client = await getClient();
      const sandbox = await client.sandboxes.fromId(id);
      if ((await sandbox.getTags()).gitterm_windows === "true") windowsIds.add(id);
      handles.set(id, sandbox);
      return sandbox;
    } catch (error) {
      throw failure(error, "read the sandbox");
    }
  };
  const running = async (id: string) => {
    const sandbox = await handle(id);
    let exit: number | null;
    try {
      exit = await sandbox.poll();
    } catch (error) {
      throw failure(error, "read the sandbox");
    }
    if (exit !== null)
      throw new SandboxProviderError("not_found", "The Modal sandbox has finished.");
    return sandbox;
  };

  async function info(id: string): Promise<SandboxProviderInfo> {
    try {
      const sandbox = await handle(id);
      const exitCode = await sandbox.poll();
      if (exitCode !== null)
        return {
          ...terminated(id),
          // 137 is SIGKILL, which is how the kernel's OOM killer ends the sandbox's process.
          stopped: { reason: exitCode === 137 ? "oom" : "error", exitCode },
        };
      const labels = await sandbox.getTags();
      return {
        id,
        state: "running",
        labels,
        startedAt: labels[STARTED_LABEL] ?? null,
        expiresAt: labels[EXPIRES_LABEL] ?? null,
      };
    } catch (error) {
      const classified = failure(error, "read the sandbox");
      if (classified.code === "not_found") return terminated(id);
      throw classified;
    }
  }

  async function run(
    id: string,
    command: string,
    options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
  ) {
    const sandbox = await running(id);
    try {
      const windows = windowsIds.has(id);
      const process = await sandbox.exec(
        windows
          ? [WINDOWS_BASH, "-c", windowsScript(command, options.cwd ?? "/root")]
          : ["bash", "-c", command],
        {
          ...(!windows && options.cwd ? { workdir: options.cwd } : {}),
          ...(options.env ? { env: options.env } : {}),
          // Whole seconds, as Modal requires.
          timeoutMs: Math.ceil((options.timeoutMs ?? 60_000) / 1000) * 1000,
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        process.stdout.readText(),
        process.stderr.readText(),
        process.wait(),
      ]);
      return { exitCode, stdout, stderr };
    } catch (error) {
      throw failure(error, "run a command");
    }
  }

  return {
    provider: "modal",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const machine = input.machine ?? {};
      const cpu = Number(machine.cpu ?? config.cpu ?? 0) || undefined;
      const memoryMiB = Number(machine.memoryMiB ?? config.memoryMiB ?? 0) || undefined;
      const gpu = (machine.gpu as string | undefined) ?? config.gpu;
      const windows = machine.windows === true || config.windows === true;
      if (windows && (gpu || input.snapshot || config.snapshot || input.template || config.image))
        throw new SandboxProviderError(
          "provider",
          "Modal Windows uses the Server 2025 image and cannot combine with GPU, snapshots or Linux images.",
        );
      const now = Date.now();
      let sandbox: Sandbox;
      try {
        const client = await getClient();
        const app = await client.apps.fromName(APP_NAME, { createIfMissing: true });
        const snapshot = input.snapshot ?? config.snapshot;
        const image = windows
          ? await client.images.fromName("modal/base/windows-server:latest")
          : snapshot
            ? await client.images.fromId(snapshot)
            : client.images.fromRegistry(
                input.template ?? config.image ?? DEFAULT_MODAL_SANDBOX_IMAGE,
              );
        sandbox = await client.sandboxes.create(app, image, {
          name: `gitterm-sbx-${randomBytes(6).toString("hex")}`,
          // Modal takes whole seconds.
          timeoutMs: Math.floor(input.timeoutMs / 1000) * 1000,
          tags: {
            ...input.labels,
            ...(windows ? { gitterm_windows: "true" } : {}),
            [STARTED_LABEL]: new Date(now).toISOString(),
            [EXPIRES_LABEL]: new Date(now + input.timeoutMs).toISOString(),
          },
          ...(cpu ? { cpu } : {}),
          ...(memoryMiB ? { memoryMiB } : {}),
          ...(gpu ? { gpu } : {}),
          ...(input.env ? { env: input.env } : {}),
        });
      } catch (error) {
        throw failure(error, "create a sandbox");
      }
      handles.set(sandbox.sandboxId, sandbox);
      try {
        if (windows) {
          windowsIds.add(sandbox.sandboxId);
          const setup = await sandbox.exec(powershell(WINDOWS_SETUP), { timeoutMs: 600_000 });
          const [code] = await Promise.all([
            setup.wait(),
            setup.stdout.readText(),
            setup.stderr.readText(),
          ]);
          if (code !== 0)
            throw new SandboxProviderError(
              "provider",
              "Modal Windows could not install Cygwin. Check network access and installer checksum.",
            );
        }
        const check = await run(sandbox.sandboxId, "true", { timeoutMs: 60_000 });
        if (check.exitCode !== 0) throw new Error("sandbox did not run a command");
        return await info(sandbox.sandboxId);
      } catch (error) {
        return discardFailedCreate(
          async (id) => {
            await (await handle(id)).terminate();
            handles.delete(id);
          },
          sandbox.sandboxId,
          failure(error, "prepare the sandbox"),
        );
      }
    },

    info,

    async list(labels) {
      try {
        const client = await getClient();
        const items: SandboxProviderInfo[] = [];
        const app = await client.apps.fromName(APP_NAME, { createIfMissing: true });
        for await (const sandbox of client.sandboxes.list({ appId: app.appId, tags: labels })) {
          if ((await sandbox.getTags()).gitterm_windows === "true")
            windowsIds.add(sandbox.sandboxId);
          handles.set(sandbox.sandboxId, sandbox);
          const item = await info(sandbox.sandboxId);
          if (item.state !== "terminated") items.push(item);
          if (items.length >= 500) break;
        }
        return items;
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
    },

    async destroy(id) {
      try {
        await (await handle(id)).terminate();
        handles.delete(id);
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause() {
      throw new SandboxProviderError("provider", NO_PAUSE);
    },

    async resume() {
      throw new SandboxProviderError("provider", NO_PAUSE);
    },

    run,

    async writeFile(id, path, data) {
      const sandbox = await running(id);
      try {
        await sandbox.filesystem.writeBytes(
          data,
          windowsIds.has(id) ? windowsPath(path).slice(2) : path,
        );
      } catch (error) {
        throw failure(error, "upload a file");
      }
    },

    async readFile(id, path) {
      const sandbox = await running(id);
      try {
        return await sandbox.filesystem.readBytes(
          windowsIds.has(id) ? windowsPath(path).slice(2) : path,
        );
      } catch (error) {
        throw failure(error, "download a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      const sandbox = await running(id);
      try {
        // A connect token reaches the port without declaring it when the sandbox was made.
        const { url, token } = await sandbox.createConnectToken({ port });
        return { url, headers: { cookie: `_modal_connect_token=${token}` } };
      } catch (error) {
        throw failure(error, "get a preview link");
      }
    },

    snapshots: {
      async create(id) {
        const sandbox = await running(id);
        if (windowsIds.has(id))
          throw new SandboxProviderError(
            "provider",
            "Modal Windows setup snapshots are not supported.",
          );
        try {
          // Kept until deleted, like the other providers' snapshots.
          return (await sandbox.snapshotFilesystem({ ttlMs: null })).imageId;
        } catch (error) {
          throw failure(error, "snapshot the sandbox");
        }
      },
      async delete(snapshotId) {
        try {
          await (await getClient()).images.delete(snapshotId);
        } catch (error) {
          const classified = failure(error, "delete the snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
