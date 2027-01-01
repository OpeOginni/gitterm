import { randomBytes } from "node:crypto";
import type { SandboxInstance } from "@blaxel/core";
import {
  classifyFailure,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  sandboxHandles,
  SandboxProviderError,
  shellQuote,
  terminated,
  validateLifetime,
  validatePort,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

const profile = SANDBOX_PROVIDER_PROFILES.blaxel;
/**
 * Blaxel boots its own images, or templates built from a Dockerfile with its sandbox API
 * added; a plain Docker Hub image does not start. This one is Node 22 on Debian slim (bash
 * included; the Alpine base image may not have it).
 */
export const DEFAULT_BLAXEL_SANDBOX_IMAGE = "blaxel/ts-app:latest";
/** 2 vCPU; files live in this memory too. */
const DEFAULT_MEMORY_MB = 4096;
const NAME_PREFIX = "gitterm-sbx-";
const EXPIRES_LABEL = "gitterm_expires_at";
const STARTED_LABEL = "gitterm_started_at";
const PAUSED_LABEL = "gitterm_paused";
/** Blaxel's edge ends a request that waits on a command after 120 s; longer ones are polled. */
const WAIT_LIMIT_MS = 100_000;

let sdk: typeof import("@blaxel/core") | undefined;
let sdkPromise: Promise<typeof import("@blaxel/core")> | undefined;
let initialized = false;
let configuredCredentials: { workspace: string; apiKey: string } | undefined;

function failure(error: unknown, action: string) {
  // Blaxel throws its response bodies, not Errors; read the status and code from them.
  const status = sdk?.getBlaxelErrorStatus(error);
  const code = String(sdk?.getBlaxelErrorCode(error) ?? "");
  if (status === 429 || /RATE_LIMIT|QUOTA_EXCEEDED/.test(code))
    return new SandboxProviderError(
      "rate_limited",
      `Blaxel rate-limited the request to ${action}.`,
    );
  if (status === 408 || code === "CREATION_TIMEOUT")
    return new SandboxProviderError("timeout", `Blaxel timed out while trying to ${action}.`);
  return classifyFailure(
    "Blaxel",
    status ? Object.assign(new Error(code), { status }) : error,
    action,
    {
      notFound: () => /NOT_FOUND|SANDBOX_DELETED/.test(code),
    },
  );
}

/**
 * The Blaxel SDK keeps one account per process in global settings, so a process can use
 * one Blaxel workspace and key. A second, different one is refused rather than mixed up.
 */
let configured: string | undefined;
function configure(workspace: string, apiKey: string) {
  const account = `${workspace}\n${apiKey}`;
  if (configured && configured !== account)
    throw new SandboxProviderError(
      "provider",
      "This process already uses another Blaxel workspace or key; Blaxel's SDK allows one per process.",
    );
  if (!configured) configuredCredentials = { workspace, apiKey };
  configured = account;
}

const loadSdk = () =>
  (sdkPromise ??= import("@blaxel/core").then((m) => {
    sdk = m;
    if (!initialized && configuredCredentials) {
      m.initialize({
        workspace: configuredCredentials.workspace,
        apikey: configuredCredentials.apiKey,
      });
      initialized = true;
    }
    return m;
  }));

/**
 * A Blaxel sandbox goes to standby by itself about 15 s
 * after its last connection, keeping memory and processes, and the next request wakes it in
 * milliseconds. A label distinguishes explicit pauses from automatic standby. Its
 * filesystem lives in memory (half the sandbox's memory by default). Snapshots are in
 * private preview and not used.
 */
export function createBlaxelSandboxTransport(config: {
  apiKey: string;
  workspace: string;
  /** Hub image or template name. */
  image?: string;
  /** Memory in MB; Blaxel gives one vCPU per 2 GB. Used when no machine profile is given. */
  memory?: number;
  /** e.g. `us-pdx-1`, `eu-fra-1`. Blaxel picks when omitted. */
  region?: string;
}): SandboxTransport {
  if (!config.apiKey?.trim() || !config.workspace?.trim())
    throw new SandboxProviderError("auth", "Blaxel apiKey and workspace are required.");
  configure(config.workspace.trim(), config.apiKey.trim());

  const get = async (id: string) => {
    try {
      const { SandboxInstance } = await loadSdk();
      return await SandboxInstance.get(id);
    } catch (error) {
      throw failure(error, "read the sandbox");
    }
  };

  function infoFrom(sandbox: SandboxInstance): SandboxProviderInfo {
    const status = sandbox.status;
    const labels = { ...sandbox.metadata.labels } as Record<string, string>;
    return {
      id: sandbox.metadata.name,
      // DEPLOYED covers both active and standby; standby wakes on the next request.
      state:
        status === "DEPLOYED"
          ? labels[PAUSED_LABEL] === "true"
            ? "paused"
            : "running"
          : status === "TERMINATED" || status === "FAILED" || status === "DELETING"
            ? "terminated"
            : "pending",
      labels,
      startedAt: labels[STARTED_LABEL] ?? null,
      expiresAt: labels[EXPIRES_LABEL] ?? null,
      ...(status === "FAILED" ? { stopped: { reason: "error" as const } } : {}),
    };
  }

  const running = async (id: string) => {
    const sandbox = await get(id);
    if (infoFrom(sandbox).state !== "running")
      throw new SandboxProviderError("not_found", `The Blaxel sandbox is ${sandbox.status}.`);
    return sandbox;
  };
  const sandboxes = sandboxHandles(running);

  const run: SandboxTransport["run"] = async (id, command, options) => {
    try {
      return await sandboxes.use(id, (sandbox) => exec(sandbox, command, options));
    } catch (error) {
      throw failure(error, "run a command");
    }
  };

  async function exec(
    sandbox: SandboxInstance,
    command: string,
    options: NonNullable<Parameters<SandboxTransport["run"]>[2]> = {},
  ) {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const started = await sandbox.process.exec({
      command: `bash -c ${shellQuote(command)}`,
      ...(options.cwd ? { workingDir: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
      keepAlive: true,
      timeout: options.jobTimeoutSeconds ?? Math.ceil(timeoutMs / 1000),
      waitForCompletion: !options.jobTimeoutSeconds && timeoutMs <= WAIT_LIMIT_MS,
    });
    if (options.jobTimeoutSeconds) return { exitCode: 0, stdout: "", stderr: "" };
    const done =
      started.status === "running"
        ? await sandbox.process.wait(started.pid, { maxWait: timeoutMs + 5_000 })
        : started;
    if (done.status === "running") return { exitCode: 124, stdout: "", stderr: "Timed out" };
    return { exitCode: done.exitCode, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
  }

  return {
    provider: "blaxel",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const now = Date.now();
      const memory = Number(input.machine?.memory ?? config.memory ?? DEFAULT_MEMORY_MB);
      const { SandboxInstance } = await loadSdk();
      let sandbox: SandboxInstance;
      try {
        sandbox = await SandboxInstance.create({
          name: `${NAME_PREFIX}${randomBytes(6).toString("hex")}`,
          image: input.template ?? config.image ?? DEFAULT_BLAXEL_SANDBOX_IMAGE,
          memory,
          ...(config.region ? { region: config.region } : {}),
          ...(input.env
            ? { envs: Object.entries(input.env).map(([name, value]) => ({ name, value })) }
            : {}),
          labels: {
            ...input.labels,
            [STARTED_LABEL]: new Date(now).toISOString(),
            ...(input.onTimeout === "pause"
              ? {}
              : { [EXPIRES_LABEL]: new Date(now + input.timeoutMs).toISOString() }),
          },
          // Deleted at the lifetime, like the other providers' hard expiry. A sandbox that
          // should pause instead keeps no policy: standby is its pause.
          ...(input.onTimeout === "pause"
            ? {}
            : {
                lifecycle: {
                  expirationPolicies: [
                    {
                      type: "date",
                      value: new Date(now + input.timeoutMs).toISOString(),
                      action: "delete",
                    },
                  ],
                },
              }),
        });
      } catch (error) {
        throw failure(error, "create a sandbox");
      }
      const id = sandbox.metadata.name;
      try {
        const check = await exec(sandbox, "true");
        if (check.exitCode !== 0) throw new Error("sandbox did not run a command");
        // Blaxel answers a create once the sandbox is usable, so its answer is normally current.
        const ready = infoFrom(sandbox).state === "running" ? sandbox : await running(id);
        sandboxes.hold(id, ready);
        return infoFrom(ready);
      } catch (error) {
        return discardFailedCreate(
          (name) => SandboxInstance.delete(name),
          id,
          failure(error, "prepare the sandbox"),
        );
      }
    },

    async info(id) {
      try {
        const { SandboxInstance } = await loadSdk();
        const current = infoFrom(await SandboxInstance.get(id));
        if (current.state !== "running") sandboxes.drop(id);
        return current;
      } catch (error) {
        const classified = failure(error, "read the sandbox");
        if (classified.code === "not_found") {
          sandboxes.drop(id);
          return terminated(id);
        }
        throw classified;
      }
    },

    async list(labels) {
      const items: SandboxProviderInfo[] = [];
      try {
        const { SandboxInstance } = await loadSdk();
        // Blaxel has no exact label filter; its search narrows the page, the check below decides.
        for await (const sandbox of await SandboxInstance.list({ limit: 100, q: NAME_PREFIX })) {
          const item = infoFrom(sandbox);
          if (!item.id.startsWith(NAME_PREFIX) || item.state === "terminated") continue;
          if (Object.entries(labels).every(([key, value]) => item.labels[key] === value))
            items.push(item);
          if (items.length >= 500) break;
        }
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
      return items;
    },

    async destroy(id) {
      try {
        const { SandboxInstance } = await loadSdk();
        await sandboxes.changing(id, () => SandboxInstance.delete(id));
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause(id) {
      const { getSandbox, SandboxInstance } = await loadSdk();
      const sandbox = await get(id);
      if (infoFrom(sandbox).state === "paused") return;
      try {
        await sandboxes.changing(id, async () => {
          const status = async () =>
            (await getSandbox({ path: { sandboxName: id }, throwOnError: true })).data.state;
          if ((await status()) !== "STANDBY") {
            await sandbox.system.client.post({
              baseUrl: sandbox.system.url,
              url: "/standby",
              query: { force: true },
              throwOnError: true,
            });
            // A 202 only acknowledges the request; new sandboxes may ignore it.
            const deadline = Date.now() + 30_000;
            while ((await status()) !== "STANDBY") {
              if (Date.now() >= deadline)
                throw new SandboxProviderError("timeout", "Blaxel did not enter standby.");
              await new Promise((resolve) => setTimeout(resolve, 1000));
            }
          }
          await SandboxInstance.updateMetadata(id, {
            labels: { ...infoFrom(sandbox).labels, [PAUSED_LABEL]: "true" },
          });
        });
      } catch (error) {
        if (error instanceof SandboxProviderError) throw error;
        throw failure(error, "pause the sandbox");
      }
    },

    // Any request wakes a sandbox in standby.
    async resume(id) {
      const { SandboxInstance } = await loadSdk();
      const { labels } = infoFrom(await get(id));
      if (labels[PAUSED_LABEL]) {
        delete labels[PAUSED_LABEL];
        await sandboxes
          .changing(id, () => SandboxInstance.updateMetadata(id, { labels }))
          .catch((error) => {
            throw failure(error, "resume the sandbox");
          });
      }
      const check = await run(id, "true");
      if (check.exitCode !== 0)
        throw new SandboxProviderError("provider", "The Blaxel sandbox did not wake up.");
    },

    run,

    async writeFile(id, path, data) {
      try {
        await sandboxes.use(id, (sandbox) => sandbox.fs.writeBinary(path, data));
      } catch (error) {
        throw failure(error, "upload a file");
      }
    },

    async readFile(id, path) {
      try {
        return await sandboxes.use(
          id,
          async (sandbox) =>
            new Uint8Array(await (await sandbox.fs.readBinary(path)).arrayBuffer()),
        );
      } catch (error) {
        throw failure(error, "download a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      try {
        return await sandboxes.use(id, async (sandbox) => {
          const preview = await sandbox.previews.createIfNotExists({ port, public: false });
          const token = await preview.tokens.create(new Date(Date.now() + 24 * 60 * 60_000));
          return { url: preview.url, headers: { "X-Blaxel-Preview-Token": token.value } };
        });
      } catch (error) {
        throw failure(error, "get a preview link");
      }
    },
  };
}
