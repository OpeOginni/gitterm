import { Daytona, Image, type Sandbox } from "@daytonaio/sdk";
import { daytonaV0 } from "@computesdk/daytona";
import { directInstances } from "./computesdk";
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

const profile = SANDBOX_PROVIDER_PROFILES.daytona;
/** Daytona's default snapshots ship coding agent CLIs; sandboxes use a plain image instead. */
export const DEFAULT_DAYTONA_SANDBOX_IMAGE = "node:22-bookworm-slim";
const failure = (error: unknown, action: string) => classifyFailure("Daytona", error, action);

function infoFrom(sandbox: Sandbox): SandboxProviderInfo {
  const state = String(sandbox.state ?? "");
  return {
    id: sandbox.id,
    state: ["started"].includes(state)
      ? "running"
      : ["stopped", "paused", "archived", "stopping", "pausing", "archiving"].includes(state)
        ? "paused"
        : state === "error" && sandbox.recoverable
          ? "paused"
          : ["destroyed", "destroying", "error", "build_failed"].includes(state)
            ? "terminated"
            : "pending",
    labels: sandbox.labels ?? {},
    startedAt: sandbox.createdAt ?? null,
    expiresAt: sandbox.labels?.gitterm_expires_at ?? null,
  };
}

/**
 * Daytona's default sandbox image (no coding agent). `ttlMinutes` is a hard wall-clock
 * lifetime the provider enforces even while the sandbox is busy, stopped, or archived.
 */
export function createDaytonaSandboxTransport(config: {
  apiKey: string;
  target?: "us" | "eu";
  snapshot?: string;
  /** Used when no machine profile is given. A snapshot carries its own size instead. */
  resources?: { cpu?: number; memory?: number; disk?: number };
  /** Lets sandboxes reach the internet on tiers that block it by default (Daytona Tier 3+). */
  networkAccess?: boolean;
}): SandboxTransport {
  if (!config.apiKey?.trim()) throw new SandboxProviderError("auth", "Daytona apiKey is empty.");
  const client = new Daytona({
    apiKey: config.apiKey,
    ...(config.target ? { target: config.target } : {}),
  });
  // The two SDK generations read different endpoint variables. Never split one account
  // between a self-hosted control plane and Daytona Cloud.
  const cloud = "https://app.daytona.io/api";
  const endpoint = process.env.DAYTONA_API_URL || process.env.DAYTONA_SERVER_URL || cloud;
  const direct =
    endpoint === (process.env.DAYTONA_V0_API_URL || cloud)
      ? directInstances("Daytona", daytonaV0({ apiKey: config.apiKey }).instances)
      : undefined;

  const get = async (id: string) => {
    try {
      return await client.get(id);
    } catch (error) {
      throw failure(error, "read the sandbox");
    }
  };
  const running = async (id: string) => {
    const sandbox = await get(id);
    if (infoFrom(sandbox).state !== "running")
      throw new SandboxProviderError("not_found", `The Daytona sandbox is ${sandbox.state}.`);
    return sandbox;
  };

  return {
    provider: "daytona",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const minutes = Math.ceil(input.timeoutMs / 60_000);
      const kill = (input.onTimeout ?? "kill") === "kill";
      const resources =
        (input.machine?.resources as typeof config.resources | undefined) ?? config.resources;
      let sandbox: Sandbox;
      try {
        sandbox = await client.create(
          {
            ...((input.snapshot ?? config.snapshot)
              ? { snapshot: input.snapshot ?? config.snapshot }
              : {
                  image: Image.base(input.template ?? DEFAULT_DAYTONA_SANDBOX_IMAGE).entrypoint([
                    "sleep",
                    "infinity",
                  ]),
                  ...(resources ? { resources } : {}),
                }),
            labels: {
              ...input.labels,
              ...(kill
                ? { gitterm_expires_at: new Date(Date.now() + minutes * 60_000).toISOString() }
                : {}),
            },
            public: input.publicPreviews === true,
            ...(input.env ? { envVars: input.env } : {}),
            ...(config.networkAccess ? { networkBlockAll: false } : {}),
            // Direct: deleted at the lifetime. Managed: stopped when idle, Gitterm terminates later.
            ...(kill
              ? { ttlMinutes: minutes, autoStopInterval: minutes, autoDeleteInterval: 0 }
              : { autoStopInterval: minutes, autoDeleteInterval: -1 }),
          },
          // A plain image is built into a snapshot on first use. Under Bun's 255-second
          // request timeout, so Daytona's error still reaches the caller.
          { timeout: 210 },
        );
      } catch (error) {
        throw failure(error, "create a sandbox");
      }
      try {
        const check = await sandbox.process.executeCommand("true", undefined, undefined, 30);
        if (check.exitCode !== 0) throw new Error("sandbox did not run a command");
        return infoFrom(sandbox);
      } catch (error) {
        return discardFailedCreate(
          () => sandbox.delete(),
          sandbox.id,
          failure(error, "prepare the sandbox"),
        );
      }
    },

    async info(id) {
      try {
        const sandbox = await client.get(id);
        return infoFrom(sandbox);
      } catch (error) {
        const classified = failure(error, "read the sandbox");
        if (classified.code === "not_found") return terminated(id);
        throw classified;
      }
    },

    async list(labels) {
      try {
        const items: SandboxProviderInfo[] = [];
        for await (const sandbox of client.list({ labels })) {
          items.push(infoFrom(sandbox));
          if (items.length >= 500) break;
        }
        return items.filter((item) => item.state !== "terminated");
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
    },

    async destroy(id) {
      try {
        // Wait for Daytona to finish; by default delete() returns once it is accepted.
        await (await client.get(id)).delete(180, true);
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause(id) {
      if (direct)
        return direct.pause(id, async (instance) => {
          const sandbox = instance.getInstance();
          if (sandbox.labels?.gitterm_expires_at) await sandbox.setAutoDeleteInterval(-1);
        });
      try {
        const sandbox = await get(id);
        // Prevent stop() from auto-deleting direct sandboxes; TTL still applies.
        if (sandbox.labels?.gitterm_expires_at) await sandbox.setAutoDeleteInterval(-1);
        await sandbox.stop();
      } catch (error) {
        throw failure(error, "stop the sandbox");
      }
    },

    async resume(id) {
      try {
        const instance = await direct?.get(id);
        const sandbox = instance?.getInstance() ?? (await get(id));
        const state = String(sandbox.state);
        if (state === "error" && sandbox.recoverable) {
          await sandbox.recover();
        } else if (instance?.resume) {
          await instance.resume();
        } else {
          await sandbox.start();
        }
        if (sandbox.labels?.gitterm_expires_at) await sandbox.setAutoDeleteInterval(0);
        if (state === "stopped" || state === "archived") return { fromDisk: true };
      } catch (error) {
        throw failure(error, "start the sandbox");
      }
    },

    async keepAlive(id) {
      try {
        await (await get(id)).refreshActivity();
      } catch (error) {
        throw failure(error, "record sandbox activity");
      }
    },

    async run(id, command, options = {}) {
      try {
        if (direct) {
          const instance = await direct.get(id);
          const state = instance.getInstance().state;
          if (state !== "started")
            throw new SandboxProviderError("not_found", `The Daytona sandbox is ${state}.`);
          const { exitCode, stdout, stderr } = await instance.runCommand(command, {
            cwd: options.cwd,
            env: options.env,
            timeout: options.timeoutMs ?? 60_000,
          });
          return { exitCode, stdout, stderr };
        }
        const sandbox = await running(id);
        const result = await sandbox.process.executeCommand(
          command,
          options.cwd,
          options.env,
          Math.ceil((options.timeoutMs ?? 60_000) / 1000),
        );
        // Daytona returns stdout and stderr combined.
        return { exitCode: result.exitCode, stdout: result.result, stderr: "" };
      } catch (error) {
        throw failure(error, "run a command");
      }
    },

    async writeFile(id, path, data) {
      const sandbox = await running(id);
      try {
        await sandbox.fs.uploadFile(Buffer.from(data), path);
      } catch (error) {
        throw failure(error, "upload a file");
      }
    },

    async readFile(id, path) {
      const sandbox = await running(id);
      try {
        return new Uint8Array(await sandbox.fs.downloadFile(path));
      } catch (error) {
        throw failure(error, "download a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      const sandbox = await running(id);
      try {
        const link = await sandbox.getPreviewLink(port);
        const headers: Record<string, string> = link.token
          ? { "x-daytona-preview-token": link.token, "X-Daytona-Skip-Preview-Warning": "true" }
          : {};
        return { url: link.url, headers };
      } catch (error) {
        throw failure(error, "get a preview link");
      }
    },

    snapshots: {
      async create(id, name) {
        try {
          // Large disks take a while; Daytona's default wait is one minute.
          await (await running(id)).createSnapshot(name, 1800);
          return name;
        } catch (error) {
          throw failure(error, "snapshot the sandbox");
        }
      },
      async delete(snapshotId) {
        try {
          await client.snapshot.delete(await client.snapshot.get(snapshotId));
        } catch (error) {
          const classified = failure(error, "delete the snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
