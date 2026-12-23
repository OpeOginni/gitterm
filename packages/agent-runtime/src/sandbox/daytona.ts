import { Daytona, GpuType, Image, type Sandbox } from "@daytonaio/sdk";
import { daytonaMac, isMac } from "./daytona-mac";
import { randomBytes } from "node:crypto";
import { powershell, windowsPath, windowsScript, WINDOWS_BASH, WINDOWS_SETUP } from "./windows";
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
/** The most a new organization may give one sandbox. Daytona's own default, 3, fills up on install. */
const DISK_GIB = 10;
/** Daytona's default snapshots ship coding agent CLIs; sandboxes use a plain image instead. */
export const DEFAULT_DAYTONA_SANDBOX_IMAGE = "node:22-bookworm-slim";
const failure = (error: unknown, action: string) => classifyFailure("Daytona", error, action);

function infoFrom(sandbox: Sandbox): SandboxProviderInfo {
  const state = String(sandbox.state ?? "");
  const detail = sandbox.errorReason || undefined;
  const reason = /oom|out of memory/i.test(detail ?? "") ? "oom" : "error";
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
    ...(state === "error" || state === "build_failed"
      ? { stopped: detail ? { reason, detail } : { reason } }
      : {}),
  };
}

/**
 * Daytona's default sandbox image (no coding agent). `ttlMinutes` is a hard wall-clock
 * lifetime the provider enforces even while the sandbox is busy, stopped, or archived.
 */
export function createDaytonaSandboxTransport(config: {
  macModel?: string;
  windows?: string;
  gpu?: string;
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
  let macClient: ReturnType<typeof daytonaMac> | undefined;
  const mac = () => (macClient ??= daytonaMac(config.apiKey));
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
    ...(config.macModel || config.gpu
      ? {
          capabilities: {
            ...profile.capabilities,
            pause: "none" as const,
            snapshots: "none" as const,
          },
        }
      : {}),

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const minutes = Math.ceil(input.timeoutMs / 60_000);
      const kill = (input.onTimeout ?? "kill") === "kill";
      const macModel = String(input.machine?.macModel ?? config.macModel ?? "");
      const windows = String(input.machine?.windows ?? config.windows ?? "");
      const gpu = String(input.machine?.gpu ?? config.gpu ?? "");
      if ([macModel, windows, gpu, input.snapshot ?? config.snapshot].filter(Boolean).length > 1)
        throw new SandboxProviderError(
          "provider",
          "Choose one Daytona machine type. A snapshot already fixes its machine.",
        );
      if (macModel) return mac().create(input, macModel);
      if (windows && !/^windows-(small|medium|large)$/.test(windows))
        throw new SandboxProviderError(
          "provider",
          "Choose windows-small, windows-medium or windows-large.",
        );
      const gpuType = Object.values(GpuType).find((type) => type === gpu && type !== "11184809");
      if (gpu && (!gpuType || !kill))
        throw new SandboxProviderError(
          "provider",
          "Choose an available Daytona GPU for an ephemeral sandbox. GPU machines cannot pause.",
        );
      const resources = {
        disk: DISK_GIB,
        ...((input.machine?.resources as typeof config.resources | undefined) ?? config.resources),
      };
      let sandbox: Sandbox;
      try {
        sandbox = await client.create(
          {
            ...(windows || input.snapshot || config.snapshot
              ? { snapshot: windows || input.snapshot || config.snapshot }
              : {
                  image: Image.base(input.template ?? DEFAULT_DAYTONA_SANDBOX_IMAGE).entrypoint([
                    "sleep",
                    "infinity",
                  ]),
                  resources: gpuType ? { gpu: 1, gpuType } : resources,
                }),
            labels: {
              ...input.labels,
              ...(windows ? { gitterm_windows: windows } : {}),
              ...(gpu ? { gitterm_gpu: gpu } : {}),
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
        if (windows || gpu) {
          const reason = failure(error, "create a sandbox");
          throw new SandboxProviderError(
            reason.code,
            `${reason.message} ${windows ? "Check Windows access on your Daytona Tier 3+ organization and the selected Windows snapshot." : `Check Daytona GPU access and free ${gpu} capacity.`}`,
          );
        }
        throw failure(error, "create a sandbox");
      }
      try {
        const check = await sandbox.process.executeCommand(
          windows
            ? powershell(WINDOWS_SETUP).join(" ")
            : gpu
              ? "test -e /dev/nvidia0 || test -e /dev/kfd"
              : "true",
          undefined,
          undefined,
          windows ? 600 : 30,
        );
        if (windows && check.exitCode !== 0)
          throw new SandboxProviderError(
            "provider",
            "Daytona Windows could not install the job tools. Check access to cygwin.com and mirrors.kernel.org and the installer checksum.",
          );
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
      if (isMac(id)) return mac().info(id);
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
      if (config.macModel) return mac().list(labels);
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
      if (isMac(id)) return mac().destroy(id);
      try {
        // Wait for Daytona to finish; by default delete() returns once it is accepted.
        await (await client.get(id)).delete(180, true);
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause(id) {
      if (isMac(id)) return mac().pause(id);
      const labels = (await get(id)).labels;
      if (labels?.gitterm_gpu)
        throw new SandboxProviderError("provider", "Daytona GPUs are ephemeral and cannot pause.");
      if (labels?.gitterm_windows) return (await get(id)).pause();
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
      if (isMac(id)) return mac().resume(id);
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
      if (isMac(id)) return mac().keepAlive(id);
      try {
        await (await get(id)).refreshActivity();
      } catch (error) {
        throw failure(error, "record sandbox activity");
      }
    },

    async run(id, command, options = {}) {
      if (isMac(id)) return mac().run(id, command, options);
      try {
        const instance = await direct?.get(id);
        const box = instance?.getInstance() ?? (await get(id));
        if (box.state !== "started")
          throw new SandboxProviderError("not_found", `The Daytona sandbox is ${box.state}.`);
        if (box.labels?.gitterm_windows) {
          // A file, not an argument: Windows caps a command line at 32K characters.
          const script = `/tmp/gitterm-${randomBytes(6).toString("hex")}.sh`;
          await box.fs.uploadFile(
            Buffer.from(`trap 'rm -f -- "$0"' EXIT\n${windowsScript(command, options.cwd)}`),
            windowsPath(script),
          );
          const result = await box.process.executeCommand(
            `${WINDOWS_BASH} ${script}`,
            undefined,
            options.env,
            Math.ceil((options.timeoutMs ?? 60_000) / 1000),
          );
          return { exitCode: result.exitCode, stdout: result.result, stderr: "" };
        }
        if (instance) {
          const { exitCode, stdout, stderr } = await instance.runCommand(command, {
            cwd: options.cwd,
            env: options.env,
            timeout: options.timeoutMs ?? 60_000,
          });
          return { exitCode, stdout, stderr };
        }
        const result = await box.process.executeCommand(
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
      if (isMac(id)) return mac().writeFile(id, path, data);
      const sandbox = await running(id);
      try {
        await sandbox.fs.uploadFile(
          Buffer.from(data),
          sandbox.labels?.gitterm_windows ? windowsPath(path) : path,
        );
      } catch (error) {
        throw failure(error, "upload a file");
      }
    },

    async readFile(id, path) {
      if (isMac(id)) return mac().readFile(id, path);
      const sandbox = await running(id);
      try {
        return new Uint8Array(
          await sandbox.fs.downloadFile(sandbox.labels?.gitterm_windows ? windowsPath(path) : path),
        );
      } catch (error) {
        throw failure(error, "download a file");
      }
    },

    async preview(id, port) {
      if (isMac(id)) return mac().preview(id, port);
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
        if (isMac(id))
          throw new SandboxProviderError(
            "provider",
            "Daytona Mac snapshots cannot be restored as Linux sandboxes.",
          );
        try {
          // Large disks take a while; Daytona's default wait is one minute.
          const box = await running(id);
          if (box.labels?.gitterm_windows || box.labels?.gitterm_gpu)
            throw new SandboxProviderError(
              "provider",
              "This Daytona machine does not support setup snapshots.",
            );
          await box.createSnapshot(name, 1800);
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
