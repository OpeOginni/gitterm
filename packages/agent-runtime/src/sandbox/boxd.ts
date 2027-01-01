import { randomBytes } from "node:crypto";
import { AGENT_PORT_LABEL } from "./workspace";
import type { Boxd, Machine as BoxdMachine } from "@boxd-sh/sdk/web";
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

const profile = SANDBOX_PROVIDER_PROFILES.boxd;
const NAME_PREFIX = "gitterm-sbx-";
const PUBLIC_PREVIEWS_LABEL = "gitterm_public_previews";
/** Machine tokens last at most 24 hours; refresh five minutes before expiry. */
const MACHINE_TOKEN_TTL_SECS = 24 * 60 * 60;
const MACHINE_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** Standard gRPC status code for DEADLINE_EXCEEDED. */
const GRPC_DEADLINE_EXCEEDED = 4;

let sdk: typeof import("@boxd-sh/sdk/web") | undefined;
let sdkPromise: Promise<typeof import("@boxd-sh/sdk/web")> | undefined;
const loadSdk = () => (sdkPromise ??= import("@boxd-sh/sdk/web").then((m) => (sdk = m)));

function failure(error: unknown, action: string): SandboxProviderError {
  if (sdk && error instanceof sdk.RegionNotEnabledError)
    return new SandboxProviderError(
      "provider",
      `Boxd region "${error.region}" is not enabled for this organization.`,
    );
  if (
    sdk &&
    (error instanceof sdk.AuthenticationError || error instanceof sdk.PermissionDeniedError)
  )
    return new SandboxProviderError(
      "auth",
      `Boxd rejected the credential while trying to ${action}.`,
    );
  if (
    sdk &&
    (error instanceof sdk.NotFoundError ||
      error instanceof sdk.MachineFileNotFoundError ||
      (error instanceof sdk.FilesystemError && error.reason === "not_found"))
  )
    return new SandboxProviderError(
      "not_found",
      `Boxd could not find the resource while trying to ${action}.`,
    );
  if (sdk && error instanceof sdk.RateLimitError)
    return new SandboxProviderError(
      "rate_limited",
      `Boxd rate-limited or reached quota while trying to ${action}.`,
    );
  if (sdk && error instanceof sdk.BoxdError && error.grpcCode === GRPC_DEADLINE_EXCEEDED)
    return new SandboxProviderError("timeout", `Boxd timed out while trying to ${action}.`);
  return classifyFailure("Boxd", error, action);
}

function infoFrom(machine: BoxdMachine): SandboxProviderInfo {
  const state: SandboxProviderInfo["state"] =
    machine.status === "running"
      ? "running"
      : machine.status === "suspended" ||
          machine.status === "hibernated" ||
          machine.status === "stopped"
        ? "paused"
        : machine.status === "failed" || machine.status === "destroyed"
          ? "terminated"
          : "pending";
  return {
    id: machine.id,
    state,
    labels: machine.labels ?? {},
    startedAt: machine.createdAt ? machine.createdAt.toISOString() : null,
    expiresAt: machine.deleteAt ? machine.deleteAt.toISOString() : null,
    ...(machine.status === "failed" ? { stopped: { reason: "error" as const } } : {}),
  };
}

/** Boxd label values allow up to 256 characters and no control characters. */
function sanitizeLabels(labels: Record<string, string>): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    if (!/^[a-z0-9](?:[a-z0-9._/-]{0,61}[a-z0-9])?$/.test(key) || key.startsWith("boxd/")) continue;
    // eslint-disable-next-line no-control-regex
    cleaned[key] = value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 256);
  }
  return cleaned;
}

export type BoxdSandboxConfig = {
  apiKey: string;
  /** Region id, e.g. `fra` or `nyc`. Defaults to the cluster's home region. */
  region?: string;
  /** Organization slug/name or id; defaults to the key's organization. */
  org?: string;
  /** Cluster endpoint for self-hosted boxd, e.g. `https://boxd.example.com:9443`. */
  baseURL?: string;
  /** Image name; defaults to boxd's Ubuntu 24.04 image when omitted. */
  image?: string;
  /** A named snapshot every machine starts from, unless the create call names another. */
  snapshot?: string;
  /** vCPU size class (`1`, `2`, `4`, `8`); boxd pairs 4 GiB RAM per vCPU. */
  vcpu?: number;
  /** Memory size class (`"4G"`, `"8G"`, `"16G"`, `"32G"`). */
  memory?: string;
};

/**
 * Hardware-isolated boxd KVM microVMs. Each machine is created isolated (no in-VM org
 * credentials or east-west peer access) with SSH turned off. Direct sandboxes use boxd's
 * server-enforced `deleteAfter` timer; managed ones omit it and hibernate on pause so
 * idle machines pay only for disk written while keeping memory and processes intact.
 */
export function createBoxdSandboxTransport(
  config: BoxdSandboxConfig,
  clientOverride?: Boxd,
): SandboxTransport {
  if (!config.apiKey?.trim()) throw new SandboxProviderError("auth", "Boxd apiKey is empty.");
  const org = config.org?.trim() || undefined;
  let boxdPromise: Promise<Boxd> | undefined;
  // Always load the SDK even with clientOverride so error classes exist for instanceof checks.
  const getBoxd = () =>
    (boxdPromise ??= loadSdk().then(
      ({ Boxd }) =>
        clientOverride ??
        new Boxd({
          apiKey: config.apiKey.trim(),
          ...(config.region?.trim() ? { region: config.region.trim() } : {}),
          ...(config.baseURL?.trim() ? { baseURL: config.baseURL.trim() } : {}),
        }),
    ));

  // Short-lived `bxdm_` machine tokens used to authenticate private subdomain proxies.
  const machineTokens = new Map<string, { token: string; expiresAt: number }>();

  const get = async (id: string) => {
    try {
      return await (await getBoxd()).machines.get(id);
    } catch (error) {
      throw failure(error, "read the sandbox");
    }
  };

  const running = async (id: string) => {
    const machine = await get(id);
    if (infoFrom(machine).state !== "running")
      throw new SandboxProviderError("not_found", `The Boxd machine is ${machine.status}.`);
    return machine;
  };
  const machines = sandboxHandles(running);

  /** The header that opens a private preview, with a cached machine token. */
  async function privateHeaders(id: string): Promise<Record<string, string>> {
    let cached = machineTokens.get(id);
    if (!cached || cached.expiresAt - Date.now() <= MACHINE_TOKEN_REFRESH_MARGIN_MS) {
      const boxd = await getBoxd();
      const minted = await boxd.machineTokens.create({
        machines: [id],
        expiresIn: MACHINE_TOKEN_TTL_SECS,
      });
      cached = {
        token: minted.token,
        expiresAt: minted.expiresAt?.getTime() ?? Date.now() + MACHINE_TOKEN_TTL_SECS * 1000,
      };
      machineTokens.set(id, cached);
    }
    return { Authorization: `Bearer ${cached.token}` };
  }

  return {
    provider: "boxd",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const kill = (input.onTimeout ?? "kill") === "kill";
      const deleteAfter = kill ? Math.ceil(input.timeoutMs / 1000) : undefined;
      const name = `${NAME_PREFIX}${randomBytes(6).toString("hex")}`;
      const labels = sanitizeLabels({
        ...input.labels,
        ...(input.publicPreviews ? { [PUBLIC_PREVIEWS_LABEL]: "true" } : {}),
      });
      const snapshot = input.snapshot ?? config.snapshot;
      const image = input.template ?? config.image;
      const vcpu = Number(input.machine?.vcpu ?? config.vcpu ?? 0) || undefined;
      const memory = (input.machine?.memory as string | undefined) ?? config.memory;
      const envEntries = Object.entries(input.env ?? {});

      const boxd = await getBoxd();
      let machine: BoxdMachine;
      try {
        if (snapshot) {
          // Restoring a snapshot keeps the snapshot's captured size; config sizing is omitted.
          // Passing `env` directly with `fromSnapshot` is rejected, so merge it via a spec.
          if (envEntries.length > 0) {
            const { Machine } = await loadSdk();
            const spec = Machine.spec().isolated().label(labels).env(input.env!);
            machine = await boxd.machines.create({
              name,
              fromSnapshot: snapshot,
              spec,
              ...(org ? { org } : {}),
              ...(deleteAfter ? { deleteAfter } : {}),
              config: { ssh: false },
            });
          } else {
            machine = await boxd.machines.create({
              name,
              fromSnapshot: snapshot,
              isolated: true,
              labels,
              ...(org ? { org } : {}),
              ...(deleteAfter ? { deleteAfter } : {}),
              config: { ssh: false },
            });
          }
        } else {
          machine = await boxd.machines.create({
            name,
            ...(image ? { image } : {}),
            ...(envEntries.length > 0 ? { env: input.env } : {}),
            isolated: true,
            labels,
            ...(org ? { org } : {}),
            ...(deleteAfter ? { deleteAfter } : {}),
            config: {
              ...(vcpu ? { vcpu } : {}),
              ...(memory ? { memory } : {}),
              ssh: false,
            },
          });
        }
      } catch (error) {
        throw failure(error, "create a sandbox");
      }

      try {
        const ready = await boxd.machines.waitUntilReady(machine.id, { timeout: 120_000 });
        machines.hold(ready.id, ready);
        return infoFrom(ready);
      } catch (error) {
        return discardFailedCreate(
          (id) => boxd.machines.delete(id),
          machine.id,
          failure(error, "prepare the sandbox"),
        );
      }
    },

    async info(id) {
      try {
        const boxd = await getBoxd();
        const current = infoFrom(await boxd.machines.get(id));
        if (current.state !== "running") machines.drop(id);
        return current;
      } catch (error) {
        const classified = failure(error, "read the sandbox");
        if (classified.code === "not_found") {
          machines.drop(id);
          return terminated(id);
        }
        throw classified;
      }
    },

    async list(labels) {
      try {
        const boxd = await getBoxd();
        const found = await boxd.machines.list({
          ...(org ? { org } : {}),
          ...(Object.keys(labels).length ? { labels } : {}),
        });
        const items: SandboxProviderInfo[] = [];
        for (const machine of found) {
          const item = infoFrom(machine);
          if (item.state === "terminated") continue;
          if (Object.entries(labels).every(([key, value]) => item.labels[key] === value))
            items.push(item);
          if (items.length >= 500) break;
        }
        return items;
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
    },

    async destroy(id) {
      machineTokens.delete(id);
      try {
        const boxd = await getBoxd();
        await machines.changing(id, () => boxd.machines.delete(id));
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause(id) {
      const boxd = await getBoxd();
      const machine = await get(id);
      if (machine.status === "hibernated" || machine.status === "stopped") return;
      try {
        await machines.changing(id, async () => {
          try {
            await boxd.machines.hibernate(id);
          } catch (error) {
            if (machine.status !== "suspended" || !(sdk && error instanceof sdk.ConflictError))
              throw error;
            await boxd.machines.wake(id);
            await boxd.machines.hibernate(id);
          }
        });
      } catch (error) {
        throw failure(error, "pause the sandbox");
      }
    },

    async resume(id) {
      const boxd = await getBoxd();
      const machine = await get(id);
      if (machine.status === "running") return;
      if (machine.status === "failed" || machine.status === "destroyed")
        throw new SandboxProviderError("not_found", `The Boxd machine is ${machine.status}.`);
      try {
        const fromDisk = machine.status === "stopped";
        await machines.changing(id, async () => {
          await (fromDisk ? boxd.machines.start(id) : boxd.machines.wake(id));
          await boxd.machines.waitUntilReady(id, { timeout: 120_000 });
        });
        if (fromDisk) return { fromDisk };
      } catch (error) {
        throw failure(error, "resume the sandbox");
      }
    },

    async keepAlive(id, timeoutMs) {
      const boxd = await getBoxd();
      const machine = await get(id);
      // Only extend machines created with a delete-after timer; managed workspaces omit it.
      if (!machine.deleteAt) return;
      try {
        await boxd.machines.setDeleteAfter(id, Math.ceil(timeoutMs / 1000));
      } catch (error) {
        throw failure(error, "extend the sandbox lifetime");
      }
    },

    async run(id, command, options = {}) {
      try {
        const boxd = await getBoxd();
        const result = await machines.use(id, () =>
          boxd.machines.exec(id, {
            command: ["bash", "-c", command],
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.env ? { env: options.env } : {}),
            timeout: options.timeoutMs ?? 60_000,
          }),
        );
        return {
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      } catch (error) {
        throw failure(error, "run a command");
      }
    },

    async writeFile(id, path, data) {
      try {
        const boxd = await getBoxd();
        await machines.use(id, () => boxd.machines.fs.write(id, path, data));
      } catch (error) {
        throw failure(error, "upload a file");
      }
    },

    async readFile(id, path) {
      try {
        const boxd = await getBoxd();
        return await machines.use(id, () => boxd.machines.fs.read(id, path));
      } catch (error) {
        throw failure(error, "download a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      const boxd = await getBoxd();
      const proxyName = `p${port}`;
      const listed = async () =>
        (await boxd.machines.proxies.list(id)).find((item) => item.name === proxyName);

      try {
        return await machines.use(id, async (machine) => {
          const agentPort = machine.labels[AGENT_PORT_LABEL];
          const isPublic =
            machine.labels[PUBLIC_PREVIEWS_LABEL] === "true" &&
            (!agentPort || agentPort === String(port));
          const desiredAuth = isPublic ? "off" : "on";

          const openRoute = async () => {
            let route = await listed();
            if (!route) {
              try {
                await boxd.machines.proxies.create(id, proxyName, port, { auth: desiredAuth });
                // Routes are `<name>.<machine>.<zone>`; ask only when the zone is unknown.
                const domain = machine.access.domain
                  ? `${proxyName}.${machine.name}.${machine.access.domain}`
                  : (await listed())?.domain;
                if (!domain)
                  throw new SandboxProviderError("provider", "Boxd did not return a preview URL.");
                return `https://${domain}`;
              } catch (error) {
                // Another caller just made it, maybe with other settings: checked below.
                if (!(sdk && error instanceof sdk.ConflictError)) throw error;
                route = await listed();
                if (!route) throw error;
              }
            }
            if (route.port !== port)
              await boxd.machines.proxies.setPort(id, port, { name: proxyName });
            if (route.auth !== !isPublic)
              await boxd.machines.proxies.setAuth(id, desiredAuth, { name: proxyName });
            return `https://${route.domain || `${proxyName}.${machine.name}.${machine.access.domain}`}`;
          };

          const [url, headers] = await Promise.all([
            openRoute(),
            isPublic ? ({} as Record<string, string>) : privateHeaders(id),
          ]);
          return { url, headers };
        });
      } catch (error) {
        throw failure(error, "get a preview link");
      }
    },

    snapshots: {
      async create(id, name) {
        const boxd = await getBoxd();
        await running(id);
        try {
          await boxd.snapshots.create(id, name);
          const deadline = Date.now() + 30 * 60_000;
          while (true) {
            const snapshot = await boxd.snapshots.get(name, org ? { org } : undefined);
            if (snapshot.status === "ready") return snapshot.name;
            if (snapshot.status === "failed")
              throw new SandboxProviderError("provider", "Boxd could not save the snapshot.");
            if (Date.now() > deadline)
              throw new SandboxProviderError("timeout", "Boxd did not finish saving the snapshot.");
            await new Promise((resolve) => setTimeout(resolve, 2_000));
          }
        } catch (error) {
          throw failure(error, "snapshot the sandbox");
        }
      },
      async delete(snapshotId) {
        try {
          const boxd = await getBoxd();
          await boxd.snapshots.delete(snapshotId, org ? { org } : undefined);
        } catch (error) {
          const classified = failure(error, "delete the snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
