import { randomBytes } from "node:crypto";
import { BoatApi, Configuration, ResponseError, waitUntilReady, type Sandbox } from "@boatdev/sdk";
import { boat, getBoatUrl, readBoatFile, writeBoatFile } from "@computesdk/boat";
import { directInstances } from "./computesdk";
import {
  accountHash,
  classifyFailure,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  shellQuote,
  terminated,
  validateLifetime,
  validatePort,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

const profile = SANDBOX_PROVIDER_PROFILES.boat;
const BASE_URL = "https://boat.dev/api/v1";
const NAME_PREFIX = "gitterm-sbx-";
const failure = (error: unknown, action: string) => classifyFailure("Boat", error, action);

function infoFrom(box: Sandbox): SandboxProviderInfo {
  const match = new RegExp(`^${NAME_PREFIX}([a-f0-9]{10})-`).exec(box.name ?? "");
  return {
    id: box.id,
    state: ["ready", "idle", "running"].includes(box.state)
      ? "running"
      : box.state === "archived"
        ? "paused"
        : box.state === "error"
          ? box.snapshotAvailable && !box.dataExpiredAt
            ? "paused"
            : "terminated"
          : "pending",
    labels: match ? { gitterm_account_hash: match[1]!, gitterm_workload: "sandbox" } : {},
    startedAt: box.createdAt ? new Date(box.createdAt).toISOString() : null,
    expiresAt: box.archiveAfter ? new Date(box.archiveAfter).toISOString() : null,
  };
}

/**
 * A Boat box. Boat's base image includes coding agent CLIs (claude, codex, opencode); they
 * are not started and receive no credentials. At its `ttlSeconds` Boat stops and archives
 * the box rather than deleting it, so storage remains until `destroy`.
 */
export function createBoatSandboxTransport(config: {
  apiKey: string;
  size?: "small" | "default" | "large" | "xlarge";
  /** A named snapshot every box starts from, unless the create call names another. */
  snapshot?: string;
}): SandboxTransport {
  if (!config.apiKey?.trim()) throw new SandboxProviderError("auth", "Boat apiKey is empty.");
  const client = new BoatApi(new Configuration({ basePath: BASE_URL, accessToken: config.apiKey }));
  const provider = boat({ apiKey: config.apiKey, baseURL: BASE_URL, snapshotTimeout: 30 * 60_000 });
  const direct = directInstances("Boat", provider.instances);

  const get = async (id: string) => {
    try {
      return (await client.get({ sandboxId: id })).sandbox;
    } catch (error) {
      throw failure(error, "read the sandbox");
    }
  };
  const running = async (id: string) => {
    const box = await get(id);
    if (infoFrom(box).state !== "running")
      throw new SandboxProviderError("not_found", `The Boat box is ${box.state}.`);
    return { api: client, id, name: box.name };
  };

  async function command(
    id: string,
    script: string,
    timeoutMs = 60_000,
    env?: Record<string, string>,
  ) {
    try {
      // Keep secrets in the native env field, out of shell history.
      const result = await client.command({
        sandboxId: id,
        commandRequest: {
          command: script,
          env,
          timeoutSeconds: Math.min(600, Math.max(1, Math.ceil(timeoutMs / 1000))),
        },
      });
      if (!("exitCode" in result)) throw new Error("Boat returned no command result");
      return {
        exitCode: result.timedOut ? 124 : (result.exitCode ?? 1),
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    } catch (error) {
      throw failure(error, "run a command");
    }
  }

  async function destroy(id: string) {
    try {
      await provider.instances.destroy(id);
    } catch (error) {
      throw failure(error, "delete the sandbox");
    }
  }

  return {
    provider: "boat",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const account = input.labels.gitterm_account ?? input.labels.gitterm_workspace ?? "managed";
      const name = `${NAME_PREFIX}${accountHash(account)}-${randomBytes(4).toString("hex")}`;
      let id: string;
      try {
        id = (
          await client.create({
            createSandboxRequest: {
              type: (input.machine?.size as typeof config.size) ?? config.size,
              ttlSeconds: Math.ceil(input.timeoutMs / 1000),
              noEnv: true,
              ...((input.snapshot ?? config.snapshot)
                ? { from: input.snapshot ?? config.snapshot }
                : {}),
              ...(input.env ? { env: input.env } : {}),
            },
          })
        ).sandbox.id;
      } catch (error) {
        throw failure(error, "create a sandbox");
      }
      try {
        await waitUntilReady(client, id);
        await client.update({ sandboxId: id, updateSandboxRequest: { name } });
        return infoFrom(await get(id));
      } catch (error) {
        return discardFailedCreate(destroy, id, failure(error, "prepare the sandbox"));
      }
    },

    async info(id) {
      try {
        return infoFrom((await client.get({ sandboxId: id })).sandbox);
      } catch (error) {
        const classified = failure(error, "read the sandbox");
        if (classified.code === "not_found") return terminated(id);
        throw classified;
      }
    },

    async list(labels) {
      const items: SandboxProviderInfo[] = [];
      let cursor: string | null | undefined;
      try {
        do {
          const page = await client.sandboxes({ limit: 100, cursor });
          for (const box of page.sandboxes) {
            const info = infoFrom(box);
            if (info.labels.gitterm_workload !== "sandbox" || info.state === "terminated") continue;
            const wanted = labels.gitterm_account ? accountHash(labels.gitterm_account) : undefined;
            if (wanted && info.labels.gitterm_account_hash !== wanted) continue;
            items.push(info);
          }
          cursor = page.pageInfo?.nextCursor;
        } while (cursor && items.length < 500);
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
      return items;
    },

    destroy,

    pause: direct.pause,

    async resume(id) {
      try {
        await client.resume({ sandboxId: id, resumeRequest: { noEnv: true } });
        await waitUntilReady(client, id);
      } catch (error) {
        if (error instanceof ResponseError && error.response.status === 409) {
          const body = await error.response.json().catch(() => null);
          if (body?.code === "snapshot_data_expired") {
            throw new SandboxProviderError(
              "disk_unavailable",
              "Boat's saved workspace disk has expired.",
            );
          }
        }
        throw failure(error, "resume the sandbox");
      }
    },

    async keepAlive(id, timeoutMs) {
      try {
        await client.update({
          sandboxId: id,
          updateSandboxRequest: { ttlSeconds: Math.ceil(timeoutMs / 1000) },
        });
      } catch (error) {
        throw failure(error, "extend the sandbox lifetime");
      }
    },

    async run(id, script, options = {}) {
      await running(id);
      const cd = options.cwd ? `cd ${shellQuote(options.cwd)} && ` : "";
      return command(id, `${cd}sh -c ${shellQuote(script)}`, options.timeoutMs, options.env);
    },

    async writeFile(id, path, data) {
      const sandbox = await running(id);
      try {
        await writeBoatFile(sandbox, path, data);
      } catch (error) {
        throw failure(error, "upload a file");
      }
    },

    async readFile(id, path) {
      const sandbox = await running(id);
      try {
        return await readBoatFile(sandbox, path);
      } catch (error) {
        throw failure(error, "download a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      const sandbox = await running(id);
      try {
        const url = new URL(await getBoatUrl(sandbox, { port, public: false }));
        const token = url.searchParams.get("_token");
        if (!token) throw new Error("Missing private preview token");
        url.searchParams.delete("_token");
        return { url: url.toString(), headers: { cookie: `_port_auth=${token}` } };
      } catch (error) {
        throw failure(error, "get a private preview");
      }
    },

    snapshots: {
      async create(id, name) {
        try {
          const key = name.length > 63 ? `${name.slice(0, 52)}-${accountHash(name)}` : name;
          return (await provider.snapshot.create(id, { name: key })).id;
        } catch (error) {
          throw failure(error, "snapshot the sandbox");
        }
      },
      async delete(snapshotId) {
        try {
          await provider.snapshot.delete(snapshotId);
        } catch (error) {
          const classified = failure(error, "delete the snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
