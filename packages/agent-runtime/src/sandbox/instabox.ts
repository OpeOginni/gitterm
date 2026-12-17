import { randomBytes, randomUUID } from "node:crypto";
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

const profile = SANDBOX_PROVIDER_PROFILES.instabox;
const DEFAULT_BASE_URL = "https://api.instabox.sh";
const NAME_PREFIX = "gitterm-sbx-";
const PUBLIC_PREVIEWS_LABEL = "gitterm_public_previews";
export const INSTABOX_MAC_PREFIX = "mac-";
export const isInstaboxMacId = (id: string) => id.startsWith(INSTABOX_MAC_PREFIX);
const rawMachineId = (id: string) =>
  isInstaboxMacId(id) ? id.slice(INSTABOX_MAC_PREFIX.length) : id;

const OPERATION_POLL_LIMIT_MS = 180_000;
const SNAPSHOT_POLL_LIMIT_MS = 180_000;
const SNAPSHOT_POLL_INTERVAL_MS = 2_000;

/** Env names that InstaBox rejects at create time. */
const RESERVED_ENV_NAMES = new Set([
  "BASH_ENV",
  "ENV",
  "HOME",
  "HOSTNAME",
  "IFS",
  "LOGNAME",
  "OLDPWD",
]);

/** macOS has neither util-linux setsid nor GNU sha256sum. Xcode CLT provides Python 3. */
const MACOS_PREPARE = `set -e
mkdir -p "$HOME/.local/bin" /Users/Shared/gitterm
cat > "$HOME/.local/bin/setsid" <<'PY'
#!/usr/bin/python3
import os,sys
args=sys.argv[1:]
if args[0]=='-w': args=args[1:]
os.setsid()
os.execvp(args[0],args)
PY
printf '%s\\n' '#!/bin/sh' 'exec shasum -a 256 "$@"' > "$HOME/.local/bin/sha256sum"
chmod 755 "$HOME/.local/bin/setsid" "$HOME/.local/bin/sha256sum"
test "$(uname -s)" = Darwin && /usr/bin/python3 -V`;

type InstaboxErrorBody = {
  error?: {
    code?: string;
    message?: string;
    reason?: string;
    hint?: string;
  };
};

type InstaboxMachine = {
  id: string;
  name?: string;
  state: string;
  metadata?: Record<string, string> | null;
  createdAt?: string | null;
  deleteAt?: string | null;
  suspendable?: boolean;
  lease?: { id?: number; startedAt?: string; chargeUntil?: string; hourUSD?: number } | null;
  template?: { id?: string } | null;
  runtime?: { processesPreserved?: boolean; ready?: boolean } | null;
};

type InstaboxOperation = {
  id: string;
  machineId?: string;
  state: "queued" | "running" | "succeeded" | "failed";
  type?: string;
  phase?: string;
  scheduledAt?: string;
  error?: { code?: string; message?: string } | null;
  machine?: InstaboxMachine | null;
};

type InstaboxPort = {
  port: number;
  access?: "public" | "private";
  url?: string;
  token?: string;
  tokenUrl?: string;
};

type InstaboxSnapshot = {
  id: string;
  status: "pending" | "ready" | "failed";
  error?: { message?: string } | string | null;
};

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type InstaboxSandboxConfig = {
  apiKey: string;
  /** Organization ID; defaults to the API key's workspace / personal org. */
  orgId?: string;
  /** API base URL (defaults to `https://api.instabox.sh`). */
  baseURL?: string;
  /** Template id (e.g. `macos`, or a Linux/GPU template). Defaults to InstaBox's default Linux template. */
  template?: string;
  /** Snapshot id to start from instead of a template. */
  snapshot?: string;
  /** vCPU count for paid plans (omitted for default 4 vCPU, snapshots, or macOS). */
  vcpus?: number;
  /** Memory in MiB for paid plans (e.g. 8192, 16384; omitted for default, snapshots, or macOS). */
  memMiB?: number;
  /** GPU selector, e.g. `l4` or `l4:2`. */
  gpu?: string;
  /** Provision a dedicated Apple Silicon macOS box (`templateId: "macos"`). Requires `acceptMinimumLease: true`. */
  macOS?: boolean;
  /**
   * Explicitly accept InstaBox's 24-hour minimum whole-Mac lease (required for macOS sandboxes).
   * Gitterm never sends `acceptMinimumLease: true` unless this is set.
   */
  acceptMinimumLease?: boolean;
};

class InstaboxHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "InstaboxHttpError";
    this.status = status;
    this.code = code;
  }
}

function failure(error: unknown, action: string): SandboxProviderError {
  if (error instanceof SandboxProviderError) return error;
  if (error instanceof InstaboxHttpError) {
    if (error.code === "minimum_lease_required")
      return new SandboxProviderError(
        "provider",
        "InstaBox macOS leases a dedicated Apple Silicon Mac for at least 24 hours. Set acceptMinimumLease: true to confirm.",
      );
    if (error.code === "no_capacity")
      return new SandboxProviderError(
        "provider",
        `InstaBox currently has no capacity to ${action}.`,
      );
    if (error.code === "spec_not_allowed")
      return new SandboxProviderError(
        "provider",
        `InstaBox rejected the requested machine size while trying to ${action}: ${error.message}`,
      );
    if (error.code === "quota_exceeded" || error.status === 429)
      return new SandboxProviderError(
        "rate_limited",
        `InstaBox rate-limited or reached quota while trying to ${action}.`,
      );
    if (error.status === 401 || error.status === 403)
      return new SandboxProviderError(
        "auth",
        `InstaBox rejected the credential while trying to ${action}.`,
      );
    if (error.status === 404 || error.code === "not_found")
      return new SandboxProviderError(
        "not_found",
        `InstaBox could not find the resource while trying to ${action}.`,
      );
    return new SandboxProviderError("provider", `InstaBox failed to ${action}: ${error.message}`);
  }
  return classifyFailure("InstaBox", error, action);
}

function isMacMachine(machine: InstaboxMachine, forceMac = false): boolean {
  return (
    forceMac ||
    Boolean(machine.lease) ||
    machine.template?.id === "macos" ||
    machine.suspendable === false ||
    machine.metadata?.gitterm_os === "macos"
  );
}

function infoFrom(machine: InstaboxMachine, forceMac = false): SandboxProviderInfo {
  const mac = isMacMachine(machine, forceMac);
  const id = mac ? `${INSTABOX_MAC_PREFIX}${machine.id}` : machine.id;
  const state: SandboxProviderInfo["state"] =
    machine.state === "running"
      ? "running"
      : machine.state === "suspended" ||
          machine.state === "stopped" ||
          machine.state === "suspending" ||
          machine.state === "stopping"
        ? "paused"
        : machine.state === "deleted" || machine.state === "deleting" || machine.state === "error"
          ? "terminated"
          : "pending";
  return {
    id,
    state,
    labels: machine.metadata ?? {},
    startedAt: machine.createdAt ?? null,
    expiresAt: machine.deleteAt ?? null,
  };
}

/** InstaBox metadata: max 32 keys matching `^[A-Za-z0-9_.-]{1,64}$`, values <= 512 chars. */
function sanitizeMetadata(labels: Record<string, string>): Record<string, string> {
  const cleaned: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(labels)) {
    if (count >= 32) break;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) continue;
    cleaned[key] = String(value).slice(0, 512);
    count++;
  }
  return cleaned;
}

/** InstaBox create env: `^[A-Za-z_][A-Za-z0-9_]{0,127}$`, excluding reserved shell vars. */
function sanitizeEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (RESERVED_ENV_NAMES.has(key)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) continue;
    cleaned[key] = value;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/** Snapshot names: 1-128 `[A-Za-z0-9._-]`, starting with alnum and not `sn_` or `im_`. */
function sanitizeSnapshotName(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 100);
  const base =
    !cleaned || cleaned.startsWith("sn_") || cleaned.startsWith("im_")
      ? `gt-${cleaned || "snap"}`
      : cleaned;
  return `${base}-${randomBytes(4).toString("hex")}`.slice(0, 128);
}

/**
 * InstaBox sandboxes: Firecracker Linux microVMs, GPU machines, and dedicated Apple Silicon
 * macOS boxes (24-hour minimum lease with explicit `acceptMinimumLease` opt-in).
 */
export function createInstaboxSandboxTransport(
  config: InstaboxSandboxConfig,
  fetchOverride?: FetchLike,
): SandboxTransport {
  if (!config.apiKey?.trim()) throw new SandboxProviderError("auth", "InstaBox apiKey is empty.");
  const apiKey = config.apiKey.trim();
  const baseURL = (config.baseURL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const orgId = config.orgId?.trim() || undefined;
  const fetchFn: FetchLike = fetchOverride ?? fetch;

  // Private port tokens are returned only when created or rotated; cache them per port.
  const portTokens = new Map<string, { url: string; token: string }>();

  async function requestRaw(
    method: string,
    path: string,
    options: {
      body?: unknown;
      rawBody?: Uint8Array;
      contentType?: string;
      idempotent?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "X-API-Key": apiKey,
      ...(options.idempotent ? { "Idempotency-Key": randomUUID() } : {}),
      ...options.extraHeaders,
    };
    let body: BodyInit | undefined;
    if (options.rawBody !== undefined) {
      headers["Content-Type"] = options.contentType ?? "application/octet-stream";
      body = options.rawBody as unknown as BodyInit;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const response = await fetchFn(`${baseURL}${path}`, { method, headers, body });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      let code: string | undefined;
      try {
        const parsed = (await response.json()) as InstaboxErrorBody;
        if (parsed?.error?.message) message = parsed.error.message;
        if (parsed?.error?.code) code = parsed.error.code;
      } catch {
        // Ignore non-JSON error bodies.
      }
      throw new InstaboxHttpError(response.status, message, code);
    }
    return response;
  }

  async function requestJson<T>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      idempotent?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<T> {
    const res = await requestRaw(method, path, options);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async function waitOperation(
    op: InstaboxOperation,
    action: string,
    timeoutMs = OPERATION_POLL_LIMIT_MS,
  ): Promise<InstaboxOperation> {
    let current = op;
    const deadline = Date.now() + timeoutMs;
    while (current.state === "queued" || current.state === "running") {
      if (Date.now() > deadline)
        throw new SandboxProviderError("timeout", `InstaBox timed out while trying to ${action}.`);
      current = await requestJson<InstaboxOperation>(
        "GET",
        `/v1/operations/${encodeURIComponent(current.id)}?wait=10`,
      );
    }
    if (current.state === "failed") {
      const msg = current.error?.message || current.error?.code || "operation failed";
      throw new InstaboxHttpError(500, msg, current.error?.code);
    }
    return current;
  }

  async function getMachine(id: string): Promise<InstaboxMachine> {
    return requestJson<InstaboxMachine>(
      "GET",
      `/v1/machines/${encodeURIComponent(rawMachineId(id))}`,
    );
  }

  const run: SandboxTransport["run"] = async (id, command, options = {}) => {
    try {
      const mac = isInstaboxMacId(id);
      const timeoutSeconds = Math.min(
        600,
        Math.max(1, Math.ceil((options.timeoutMs ?? 60_000) / 1000)),
      );
      const cmd = mac ? `export PATH="$HOME/.local/bin:$PATH"\n${command}` : command;
      const result = await requestJson<{
        exitCode?: number;
        stdout?: string;
        stderr?: string;
        timedOut?: boolean;
      }>("POST", `/v1/machines/${encodeURIComponent(rawMachineId(id))}/exec`, {
        body: {
          cmd,
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env && Object.keys(options.env).length > 0 ? { envs: options.env } : {}),
          timeoutSeconds,
          noHistory: true,
        },
      });
      if (result.timedOut) throw new SandboxProviderError("timeout", "InstaBox command timed out.");
      return {
        exitCode: result.exitCode ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    } catch (error) {
      throw failure(error, "run a command");
    }
  };

  return {
    provider: "instabox",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const snapshot = input.snapshot ?? config.snapshot;
      const requestedTemplate =
        input.template ?? (input.machine?.template as string | undefined) ?? config.template;
      const mac = Boolean(input.machine?.macOS ?? config.macOS) || requestedTemplate === "macos";
      const acceptMinimumLease = Boolean(
        input.machine?.acceptMinimumLease ?? config.acceptMinimumLease,
      );
      if (mac && !acceptMinimumLease) {
        throw new SandboxProviderError(
          "provider",
          "InstaBox macOS leases a dedicated Apple Silicon Mac for at least 24 hours. Set acceptMinimumLease: true to confirm.",
        );
      }

      const kill = (input.onTimeout ?? "kill") === "kill";
      const deleteAfterSeconds = kill
        ? Math.min(86400, Math.max(60, Math.ceil(input.timeoutMs / 1000)))
        : undefined;
      const name = `${NAME_PREFIX}${randomBytes(6).toString("hex")}`;
      const metadata = sanitizeMetadata({
        ...input.labels,
        ...(input.publicPreviews ? { [PUBLIC_PREVIEWS_LABEL]: "true" } : {}),
        ...(mac ? { gitterm_os: "macos" } : {}),
      });
      const env = sanitizeEnv(input.env);
      const vcpus = Number(input.machine?.vcpus ?? config.vcpus ?? 0) || undefined;
      const memMiB = Number(input.machine?.memMiB ?? config.memMiB ?? 0) || undefined;
      const gpu = ((input.machine?.gpu as string | undefined) ?? config.gpu)?.trim() || undefined;

      const body: Record<string, unknown> = {
        name,
        metadata,
        ...(orgId ? { orgId } : {}),
        ...(deleteAfterSeconds ? { deleteAfterSeconds } : {}),
        ...(env ? { env } : {}),
      };
      if (snapshot) {
        body.snapshotId = snapshot;
        if (mac) body.acceptMinimumLease = true;
      } else {
        if (mac) {
          body.templateId = "macos";
          body.acceptMinimumLease = true;
        } else {
          if (requestedTemplate) body.templateId = requestedTemplate;
          if (vcpus) body.vcpus = vcpus;
          if (memMiB) body.memMiB = memMiB;
          if (gpu) body.gpu = gpu;
        }
      }

      let created: SandboxProviderInfo;
      try {
        const op = await requestJson<InstaboxOperation>("POST", "/v1/machines", {
          body,
          idempotent: true,
        });
        const done = await waitOperation(op, "create the sandbox");
        const machineId = done.machineId ?? op.machineId;
        const machine = done.machine ?? (machineId ? await getMachine(machineId) : undefined);
        if (!machine)
          throw new SandboxProviderError("provider", "InstaBox create did not return a machine.");
        created = infoFrom(machine, mac);
      } catch (error) {
        throw failure(error, "create the sandbox");
      }

      if (mac) {
        try {
          if ((await run(created.id, MACOS_PREPARE)).exitCode !== 0)
            throw new SandboxProviderError(
              "provider",
              "InstaBox macOS needs Xcode Command Line Tools and Python 3.",
            );
        } catch (error) {
          return discardFailedCreate((id) => this.destroy(id), created.id, error);
        }
      }

      return created;
    },

    async info(id) {
      try {
        const machine = await getMachine(id);
        return infoFrom(machine, isInstaboxMacId(id));
      } catch (error) {
        const classified = failure(error, "read the sandbox");
        if (classified.code === "not_found") return terminated(id);
        throw classified;
      }
    },

    async list(labels) {
      try {
        const cleaned = sanitizeMetadata(labels);
        const results: SandboxProviderInfo[] = [];
        let cursor: string | undefined;
        do {
          const params = new URLSearchParams();
          for (const [k, v] of Object.entries(cleaned)) {
            params.append("metadata", `${k}:${v}`);
          }
          if (cursor) params.set("cursor", cursor);
          const qs = params.toString();
          const page = await requestJson<{
            machines?: InstaboxMachine[];
            nextCursor?: string | null;
          }>("GET", `/v1/machines${qs ? `?${qs}` : ""}`);
          for (const machine of page.machines ?? []) {
            const info = infoFrom(machine);
            if (info.state !== "terminated") results.push(info);
          }
          cursor = page.nextCursor || undefined;
        } while (cursor);
        return results;
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
    },

    async destroy(id) {
      const raw = rawMachineId(id);
      try {
        const op = await requestJson<InstaboxOperation>(
          "DELETE",
          `/v1/machines/${encodeURIComponent(raw)}`,
          {
            idempotent: true,
            extraHeaders: { "X-Confirm-Delete": raw },
          },
        );
        // Clean up cached port tokens for this sandbox.
        for (const key of portTokens.keys()) {
          if (key.startsWith(`${raw}:`)) portTokens.delete(key);
        }
        // If macOS delete is scheduled for lease end, don't hang waiting 24 hours.
        if (op && !op.scheduledAt && (op.state === "queued" || op.state === "running")) {
          await waitOperation(op, "delete the sandbox");
        }
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause(id) {
      const raw = rawMachineId(id);
      try {
        const machine = await getMachine(id);
        const info = infoFrom(machine, isInstaboxMacId(id));
        if (info.state === "paused") return;
        const canSuspend = !isInstaboxMacId(id) && machine.suspendable !== false;
        const endpoint = canSuspend ? "suspend" : "stop";
        const op = await requestJson<InstaboxOperation>(
          "POST",
          `/v1/machines/${encodeURIComponent(raw)}/${endpoint}`,
          { body: {}, idempotent: true },
        );
        if (op && !op.scheduledAt) await waitOperation(op, "pause the sandbox");
      } catch (error) {
        throw failure(error, "pause the sandbox");
      }
    },

    async resume(id) {
      const raw = rawMachineId(id);
      try {
        const op = await requestJson<InstaboxOperation>(
          "POST",
          `/v1/machines/${encodeURIComponent(raw)}/start`,
          { body: {}, idempotent: true },
        );
        const done = op ? await waitOperation(op, "resume the sandbox") : undefined;
        if (isInstaboxMacId(id) || done?.machine?.runtime?.processesPreserved === false) {
          return { fromDisk: true };
        }
      } catch (error) {
        throw failure(error, "resume the sandbox");
      }
    },

    async resumeFromDisk(id) {
      const raw = rawMachineId(id);
      try {
        const machine = await getMachine(id);
        if (machine.state === "suspended") {
          const stopOp = await requestJson<InstaboxOperation>(
            "POST",
            `/v1/machines/${encodeURIComponent(raw)}/stop`,
            { body: { discardMemory: true }, idempotent: true },
          );
          if (stopOp) await waitOperation(stopOp, "stop the paused sandbox");
        }
        const startOp = await requestJson<InstaboxOperation>(
          "POST",
          `/v1/machines/${encodeURIComponent(raw)}/start`,
          { body: {}, idempotent: true },
        );
        if (startOp) await waitOperation(startOp, "start the sandbox from disk");
        return { fromDisk: true };
      } catch (error) {
        throw failure(error, "resume the sandbox from disk");
      }
    },

    run,

    async writeFile(id, path, data) {
      const raw = rawMachineId(id);
      try {
        const params = new URLSearchParams({ path, parents: "true" });
        await requestRaw("PUT", `/v1/machines/${encodeURIComponent(raw)}/files?${params}`, {
          rawBody: data,
          contentType: "application/octet-stream",
        });
      } catch (error) {
        throw failure(error, "write a file");
      }
    },

    async readFile(id, path) {
      const raw = rawMachineId(id);
      try {
        const params = new URLSearchParams({ path });
        const res = await requestRaw(
          "GET",
          `/v1/machines/${encodeURIComponent(raw)}/files/content?${params}`,
        );
        return new Uint8Array(await res.arrayBuffer());
      } catch (error) {
        throw failure(error, "read a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      const raw = rawMachineId(id);
      try {
        const machine = await getMachine(id);
        const isPublic = machine.metadata?.[PUBLIC_PREVIEWS_LABEL] === "true";
        if (isPublic) {
          const published = await requestJson<InstaboxPort>(
            "POST",
            `/v1/machines/${encodeURIComponent(raw)}/ports`,
            { body: { port, access: "public" } },
          );
          if (!published.url)
            throw new SandboxProviderError("provider", "InstaBox did not return a preview URL.");
          return { url: published.url, headers: {} as Record<string, string> };
        }

        const cacheKey = `${raw}:${port}`;
        const cached = portTokens.get(cacheKey);
        if (cached) {
          return {
            url: cached.url,
            headers: { Authorization: `Bearer ${cached.token}` },
          };
        }

        let published = await requestJson<InstaboxPort>(
          "POST",
          `/v1/machines/${encodeURIComponent(raw)}/ports`,
          { body: { port, access: "private" } },
        );
        if (!published.token) {
          // Port was already published by an earlier process; rotate to obtain a fresh bearer token.
          published = await requestJson<InstaboxPort>(
            "POST",
            `/v1/machines/${encodeURIComponent(raw)}/ports`,
            { body: { port, access: "private", rotateToken: true } },
          );
        }
        if (!published.url || !published.token)
          throw new SandboxProviderError(
            "provider",
            "InstaBox did not return a private preview URL and token.",
          );
        portTokens.set(cacheKey, { url: published.url, token: published.token });
        return {
          url: published.url,
          headers: { Authorization: `Bearer ${published.token}` },
        };
      } catch (error) {
        throw failure(error, "open a preview");
      }
    },

    snapshots: {
      async create(id, name) {
        const raw = rawMachineId(id);
        try {
          let snap = await requestJson<InstaboxSnapshot>(
            "POST",
            `/v1/machines/${encodeURIComponent(raw)}/snapshots`,
            {
              body: { name: sanitizeSnapshotName(name) },
              idempotent: true,
            },
          );
          const deadline = Date.now() + SNAPSHOT_POLL_LIMIT_MS;
          while (snap.status === "pending") {
            if (Date.now() > deadline)
              throw new SandboxProviderError("timeout", "InstaBox timed out saving the snapshot.");
            await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_POLL_INTERVAL_MS));
            snap = await requestJson<InstaboxSnapshot>(
              "GET",
              `/v1/snapshots/${encodeURIComponent(snap.id)}`,
            );
          }
          if (snap.status === "failed") {
            const detail =
              typeof snap.error === "string"
                ? snap.error
                : snap.error?.message || "snapshot failed";
            throw new SandboxProviderError("provider", `InstaBox snapshot failed: ${detail}`);
          }
          return snap.id;
        } catch (error) {
          throw failure(error, "save a snapshot");
        }
      },

      async delete(snapshotId) {
        try {
          await requestRaw("DELETE", `/v1/snapshots/${encodeURIComponent(snapshotId)}`, {
            idempotent: true,
            extraHeaders: { "X-Confirm-Delete": snapshotId },
          });
        } catch (error) {
          const classified = failure(error, "delete a snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
