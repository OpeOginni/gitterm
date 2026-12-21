import { randomBytes, randomUUID } from "node:crypto";
import { commandWithSandboxEnv } from "./computesdk-router";
import { powershell, windowsPath, windowsScript, WINDOWS_BASH, WINDOWS_SETUP } from "./windows";
import { AGENT_PORT_LABEL } from "./workspace";
import {
  classifyFailure,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  shellQuote,
  terminated,
  tokenReader,
  validateLifetime,
  validatePort,
  type RefreshableSandboxAuth,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

const profile = SANDBOX_PROVIDER_PROFILES.instabox;
const DEFAULT_BASE_URL = "https://api.instabox.sh";
const NAME_PREFIX = "gitterm-sbx-";
const PUBLIC_PREVIEWS_LABEL = "gitterm_public_previews";
/** InstaBox rejects create `env` on Windows: sandbox-wide variables live here and every command sources it. */
const WINDOWS_ENV_FILE = `${profile.home}/.gitterm-env`;
export const INSTABOX_MAC_PREFIX = "mac-";
export const INSTABOX_WINDOWS_PREFIX = "win-";
export const isInstaboxMacId = (id: string) => id.startsWith(INSTABOX_MAC_PREFIX);
export const isInstaboxWindowsId = (id: string) => id.startsWith(INSTABOX_WINDOWS_PREFIX);
const rawMachineId = (id: string) =>
  isInstaboxMacId(id)
    ? id.slice(INSTABOX_MAC_PREFIX.length)
    : isInstaboxWindowsId(id)
      ? id.slice(INSTABOX_WINDOWS_PREFIX.length)
      : id;

const OPERATION_POLL_LIMIT_MS = 180_000;
/** A delete right after create can meet the create's setup: InstaBox answers a retryable 409. */
const DELETE_ATTEMPTS = 5;
const DELETE_RETRY_CAP_MS = 10_000;
const SNAPSHOT_POLL_LIMIT_MS = 600_000;
const SNAPSHOT_POLL_INTERVAL_MS = 2_000;

/** Env names that InstaBox rejects at create time (with 400); names starting `INSTABOX_` or `SSH_` too. */
const RESERVED_ENV_NAMES = new Set([
  "BASH_ENV",
  "ENV",
  "HOME",
  "HOSTNAME",
  "IFS",
  "LOGNAME",
  "OLDPWD",
  "PATH",
  "PWD",
  "SHELL",
  "SHLVL",
  "USER",
  "BASHOPTS",
  "BASH_VERSINFO",
  "EUID",
  "PPID",
  "SHELLOPTS",
  "UID",
  "TERM",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "NODE_EXTRA_CA_CERTS",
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
    requiredScopes?: string[];
    retryable?: boolean;
    retryAfterSeconds?: number;
    operationId?: string | null;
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

export type InstaboxSandboxConfig = RefreshableSandboxAuth & {
  /**
   * Organization ID; defaults to the API key's workspace / personal org. Not sent with an
   * `accessToken`, which is already scoped to one workspace.
   */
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
  /** Provision an InstaBox Windows VM (`templateId: "windows"`). Only the literal `true` counts. */
  windows?: boolean;
  /** Provision a dedicated Apple Silicon macOS box (`templateId: "macos"`). Requires `acceptMinimumLease: true`. */
  macOS?: boolean;
  /**
   * Explicitly accept InstaBox's 24-hour minimum whole-Mac lease (required for macOS sandboxes).
   * Gitterm never sends `acceptMinimumLease: true` unless this is the literal boolean `true`.
   */
  acceptMinimumLease?: boolean;
};

class InstaboxHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  /** For `operation_conflict`, the operation in the way. */
  readonly operationId?: string;
  /** A finer cause than `code`, such as `expired_key`. */
  readonly reason?: string;
  readonly hint?: string;
  /** For `missing_scope`, the scopes the request needs. */
  readonly requiredScopes?: string[];
  constructor(
    status: number,
    message: string,
    code?: string,
    extra: {
      retryable?: boolean;
      retryAfterSeconds?: number;
      operationId?: string;
      reason?: string;
      hint?: string;
      requiredScopes?: string[];
    } = {},
  ) {
    super(message);
    this.name = "InstaboxHttpError";
    this.status = status;
    this.code = code;
    this.retryable = extra.retryable ?? false;
    this.retryAfterSeconds = extra.retryAfterSeconds;
    this.operationId = extra.operationId;
    this.reason = extra.reason;
    this.hint = extra.hint;
    this.requiredScopes = extra.requiredScopes;
  }
}

/** File route codes that describe the path, not the credential or the sandbox. */
const FILE_ERRORS: Record<string, string> = {
  permission_denied: "the sandbox user cannot access that path",
  not_a_file: "the path is a directory",
  missing_parent: "the parent directory does not exist",
  no_space: "the sandbox disk is full",
  too_large: "the file is over 5 GiB",
};

const INSTABOX_BILLING_URL = "https://dashboard.instabox.sh/billing";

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
    if (error.code === "spec_not_allowed" || error.code === "template_not_allowed")
      return new SandboxProviderError(
        "provider",
        `InstaBox rejected the requested machine size or template while trying to ${action}: ${error.message}`,
      );
    const providerCode = error.code;
    const cause = error.reason ?? providerCode;
    const detail = cause ? ` (${cause})` : "";
    const hint = error.hint ? ` ${error.hint}` : "";
    if (error.status === 402)
      return new SandboxProviderError(
        "billing",
        `InstaBox needs billing attention on the account to ${action}${detail}.${hint}`,
        { billingUrl: INSTABOX_BILLING_URL, providerCode },
      );
    if (
      error.status === 403 &&
      (error.code === "missing_scope" || error.reason === "missing_scope")
    ) {
      const scopes = error.requiredScopes?.length
        ? `: needs ${error.requiredScopes.join(", ")}`
        : "";
      return new SandboxProviderError(
        "scope",
        `The InstaBox credential is missing a scope to ${action}${scopes}.${hint}`,
        { providerCode },
      );
    }
    if (error.code === "quota_exceeded" || error.status === 429)
      return new SandboxProviderError(
        "rate_limited",
        `InstaBox rate-limited or reached quota while trying to ${action}.`,
      );
    if (error.code === "machine_not_running")
      return new SandboxProviderError(
        "provider",
        `The InstaBox sandbox is not running, so Gitterm could not ${action}.`,
      );
    // A 403 that isn't a missing scope is a refused action, not a bad credential.
    if (error.status === 401)
      return new SandboxProviderError(
        "auth",
        `InstaBox rejected the credential while trying to ${action}${detail}.${hint}`,
        { providerCode },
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

function fileFailure(error: unknown, verb: "read" | "write", path: string): SandboxProviderError {
  const reason =
    error instanceof InstaboxHttpError && error.code ? FILE_ERRORS[error.code] : undefined;
  if (reason)
    return new SandboxProviderError("provider", `InstaBox could not ${verb} ${path}: ${reason}.`);
  return failure(error, `${verb} ${path}`);
}

function isWindowsMachine(machine: InstaboxMachine, forceWin = false): boolean {
  return (
    forceWin || machine.template?.id === "windows" || machine.metadata?.gitterm_os === "windows"
  );
}

function isMacMachine(machine: InstaboxMachine, forceMac = false): boolean {
  if (isWindowsMachine(machine)) return false;
  return (
    forceMac ||
    Boolean(machine.lease) ||
    machine.template?.id === "macos" ||
    machine.suspendable === false ||
    machine.metadata?.gitterm_os === "macos"
  );
}

function infoFrom(
  machine: InstaboxMachine,
  force: { mac?: boolean; win?: boolean } = {},
): SandboxProviderInfo {
  const win = isWindowsMachine(machine, force.win);
  const mac = !win && isMacMachine(machine, force.mac);
  const id = mac
    ? `${INSTABOX_MAC_PREFIX}${machine.id}`
    : win
      ? `${INSTABOX_WINDOWS_PREFIX}${machine.id}`
      : machine.id;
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
    ...(machine.state === "error" ? { stopped: { reason: "error" as const } } : {}),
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
    if (RESERVED_ENV_NAMES.has(key) || key.startsWith("INSTABOX_") || key.startsWith("SSH_"))
      continue;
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
 * InstaBox sandboxes: Firecracker Linux microVMs, GPU machines, Windows VMs, and dedicated Apple
 * Silicon macOS boxes (24-hour minimum lease with explicit `acceptMinimumLease` opt-in). A Mac
 * stops and deletes at once (`?now=true`); the 24-hour minimum charge still applies.
 */
export function createInstaboxSandboxTransport(
  config: InstaboxSandboxConfig,
  fetchOverride?: FetchLike,
): SandboxTransport {
  const tokens = tokenReader("InstaBox", config);
  const baseURL = (config.baseURL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const orgId = tokens.oauth ? undefined : config.orgId?.trim() || undefined;
  const fetchFn: FetchLike = fetchOverride ?? fetch;
  if (
    config.macOS === true &&
    (config.vcpus ||
      config.memMiB ||
      config.gpu ||
      config.windows === true ||
      (config.template && config.template !== "macos"))
  )
    throw new SandboxProviderError(
      "provider",
      "InstaBox macOS boxes have a fixed size and template: set macOS, or template/vcpus/memMiB/gpu/windows, not both.",
    );
  if (
    config.windows === true &&
    (config.gpu || config.macOS === true || (config.template && config.template !== "windows"))
  )
    throw new SandboxProviderError(
      "provider",
      "InstaBox Windows boxes cannot combine with gpu, macOS or another template.",
    );

  // Private port tokens are returned only when created or rotated; cache them per port.
  const portTokens = new Map<string, { url: string; token: string }>();
  // Each machine's preview policy, cached to skip a GET before publishing a port. On an agent
  // workspace only the agent port is public; ports the user exposes stay private.
  type PreviewPolicy = { publicPreviews: boolean; agentPort?: string };
  const previewPolicies = new Map<string, PreviewPolicy>();
  const rememberMachine = (machine: InstaboxMachine) => {
    if (machine.metadata) {
      previewPolicies.set(machine.id, {
        publicPreviews: machine.metadata[PUBLIC_PREVIEWS_LABEL] === "true",
        agentPort: machine.metadata[AGENT_PORT_LABEL],
      });
    }
  };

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
    // Both `ibk_` API keys and `iboa_` OAuth tokens go in a bearer header; `X-API-Key` takes keys only.
    const headers: Record<string, string> = {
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
    const send = (token: string) =>
      fetchFn(`${baseURL}${path}`, {
        method,
        headers: { ...headers, Authorization: `Bearer ${token}` },
        body,
      });
    const used = await tokens.current();
    let response = await send(used);
    // An expired OAuth token is refreshed once; the first request did nothing, so resending is safe.
    if (response.status === 401 && (config.onAuthExpired || config.onAuthRevoked)) {
      const parsed = await response
        .clone()
        .json()
        .then((json: InstaboxErrorBody) => json?.error)
        .catch(() => undefined);
      const is = (code: string) => parsed?.code === code || parsed?.reason === code;
      let rejected = is("revoked_key") || is("invalid_key") ? used : undefined;
      const next = is("expired_key") ? await tokens.refresh(used) : undefined;
      if (next) {
        response = await send(next);
        if (response.status === 401) rejected = next;
      }
      if (rejected) await config.onAuthRevoked?.(rejected).catch(() => undefined);
    }
    if (!response.ok) {
      let parsed: InstaboxErrorBody["error"];
      try {
        parsed = ((await response.json()) as InstaboxErrorBody)?.error;
      } catch {
        // Ignore non-JSON error bodies.
      }
      const retryAfterHeader = response.headers.get("Retry-After");
      const retryAfter = retryAfterHeader === null ? NaN : Number(retryAfterHeader);
      throw new InstaboxHttpError(
        response.status,
        parsed?.message || `HTTP ${response.status}`,
        parsed?.code,
        {
          retryable: parsed?.retryable,
          retryAfterSeconds:
            parsed?.retryAfterSeconds ?? (Number.isFinite(retryAfter) ? retryAfter : undefined),
          operationId: parsed?.operationId ?? undefined,
          reason: parsed?.reason,
          hint: parsed?.hint,
          requiredScopes: Array.isArray(parsed?.requiredScopes) ? parsed.requiredScopes : undefined,
        },
      );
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

  /**
   * Waits for a stop or delete. `?now=true` makes a Mac stop or delete at once inside its lease,
   * so an operation scheduled for later means the machine is still there.
   */
  async function waitImmediate(op: InstaboxOperation | undefined, action: string): Promise<void> {
    if (!op) return;
    if (op.scheduledAt)
      throw new SandboxProviderError(
        "provider",
        `InstaBox scheduled the request to ${action} for ${op.scheduledAt} instead of running it now.`,
      );
    await waitOperation(op, action);
  }

  /**
   * Deletes the machine at once (`?now=true`, which ends a Mac's lease early; the 24-hour minimum
   * charge still applies). A delete that meets another operation (InstaBox answers 409
   * `operation_conflict`, e.g. right after create while setup finishes) waits for that operation
   * or the `Retry-After` and tries again.
   */
  async function destroy(id: string): Promise<void> {
    const raw = rawMachineId(id);
    previewPolicies.delete(raw);
    for (const key of portTokens.keys()) {
      if (key.startsWith(`${raw}:`)) portTokens.delete(key);
    }
    try {
      for (let attempt = 1; ; attempt++) {
        let op: InstaboxOperation | undefined;
        try {
          op = await requestJson<InstaboxOperation>(
            "DELETE",
            `/v1/machines/${encodeURIComponent(raw)}?now=true`,
            { idempotent: true, extraHeaders: { "X-Confirm-Delete": raw } },
          );
        } catch (error) {
          if (
            !(error instanceof InstaboxHttpError) ||
            error.code !== "operation_conflict" ||
            attempt >= DELETE_ATTEMPTS ||
            !(error.operationId || error.retryable)
          )
            throw error;
          if (error.operationId) {
            // The operation in the way may fail; the delete is retried either way.
            await waitOperation(
              { id: error.operationId, state: "running" },
              "wait for the sandbox's current operation",
            ).catch(() => undefined);
          } else {
            const ms = Math.min(DELETE_RETRY_CAP_MS, (error.retryAfterSeconds ?? 1) * 1000);
            await new Promise((resolve) => setTimeout(resolve, ms));
          }
          continue;
        }
        await waitImmediate(op, "delete the sandbox");
        return;
      }
    } catch (error) {
      const classified = failure(error, "delete the sandbox");
      if (classified.code !== "not_found") throw classified;
    }
  }

  /** A Mac whose lease ended opens a new one on start, which needs the same explicit opt-in. */
  const startBody = (id: string) =>
    isInstaboxMacId(id) && config.acceptMinimumLease === true ? { acceptMinimumLease: true } : {};

  const run: SandboxTransport["run"] = async (id, command, options = {}) => {
    try {
      const mac = isInstaboxMacId(id);
      const win = isInstaboxWindowsId(id);
      const timeoutSeconds = Math.min(
        600,
        Math.max(1, Math.ceil((options.timeoutMs ?? 60_000) / 1000)),
      );
      const execBody: Record<string, unknown> = win
        ? {
            // Sandbox-wide env is sourced from a file; per-command `env` still wins.
            argv: [
              WINDOWS_BASH,
              "-c",
              windowsScript(
                commandWithSandboxEnv(command, options.env, WINDOWS_ENV_FILE),
                options.cwd ?? profile.home,
              ),
            ],
            ...(options.env && Object.keys(options.env).length > 0 ? { envs: options.env } : {}),
            timeoutSeconds,
            noHistory: true,
          }
        : {
            cmd: mac ? `export PATH="$HOME/.local/bin:$PATH"\n${command}` : command,
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.env && Object.keys(options.env).length > 0 ? { envs: options.env } : {}),
            timeoutSeconds,
            noHistory: true,
          };
      const result = await requestJson<{
        exitCode?: number;
        stdout?: string;
        stderr?: string;
        timedOut?: boolean;
      }>("POST", `/v1/machines/${encodeURIComponent(rawMachineId(id))}/exec`, {
        body: execBody,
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
      // Only the literal `true` counts: a string such as "false" must never pick a Mac or a lease.
      const mac = (input.machine?.macOS ?? config.macOS) === true || requestedTemplate === "macos";
      const win =
        (input.machine?.windows ?? config.windows) === true || requestedTemplate === "windows";
      if (mac && win) {
        throw new SandboxProviderError(
          "provider",
          "Choose either macOS or windows for an InstaBox sandbox, not both.",
        );
      }
      const acceptMinimumLease =
        (input.machine?.acceptMinimumLease ?? config.acceptMinimumLease) === true;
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
        ...(mac ? { gitterm_os: "macos" } : win ? { gitterm_os: "windows" } : {}),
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
        // InstaBox answers 400 to `env` on Windows; it is written to a file after boot instead.
        ...(env && !win ? { env } : {}),
      };
      if (snapshot) {
        body.snapshotId = snapshot;
        if (mac) body.acceptMinimumLease = true;
      } else {
        if (mac) {
          body.templateId = "macos";
          body.acceptMinimumLease = true;
        } else if (win) {
          body.templateId = "windows";
          if (vcpus) body.vcpus = vcpus;
          if (memMiB) body.memMiB = memMiB;
        } else {
          if (requestedTemplate) body.templateId = requestedTemplate;
          if (vcpus) body.vcpus = vcpus;
          if (memMiB) body.memMiB = memMiB;
          if (gpu) body.gpu = gpu;
        }
      }

      let op: InstaboxOperation;
      try {
        op = await requestJson<InstaboxOperation>("POST", "/v1/machines", {
          body,
          idempotent: true,
        });
      } catch (error) {
        throw failure(error, "create the sandbox");
      }

      // From here the machine may exist: a failure deletes it, or reports it as `leftoverId`.
      const handle = (machineId: string) =>
        mac
          ? `${INSTABOX_MAC_PREFIX}${machineId}`
          : win
            ? `${INSTABOX_WINDOWS_PREFIX}${machineId}`
            : machineId;
      let created: SandboxProviderInfo;
      try {
        const done = await waitOperation(op, "create the sandbox");
        const machineId = done.machineId ?? op.machineId;
        if (!done.machine && !machineId)
          throw new SandboxProviderError("provider", "InstaBox create did not return a machine.");
        const machine = done.machine ?? (await getMachine(handle(machineId!)));
        rememberMachine(machine);
        previewPolicies.set(machine.id, {
          publicPreviews: input.publicPreviews === true,
          agentPort: input.labels[AGENT_PORT_LABEL],
        });
        created = infoFrom(machine, { mac, win });
      } catch (error) {
        const failed = failure(error, "create the sandbox");
        if (!op.machineId) throw failed;
        return discardFailedCreate(destroy, handle(op.machineId), failed);
      }

      if (mac) {
        try {
          if ((await run(created.id, MACOS_PREPARE)).exitCode !== 0)
            throw new SandboxProviderError(
              "provider",
              "InstaBox macOS needs Xcode Command Line Tools and Python 3.",
            );
        } catch (error) {
          return discardFailedCreate(destroy, created.id, error);
        }
      } else if (win) {
        try {
          if (!snapshot) {
            const setup = await requestJson<{
              exitCode?: number;
              stderr?: string;
              timedOut?: boolean;
            }>("POST", `/v1/machines/${encodeURIComponent(rawMachineId(created.id))}/exec`, {
              body: {
                argv: powershell(WINDOWS_SETUP),
                timeoutSeconds: 600,
                noHistory: true,
              },
            });
            if (setup.timedOut || (setup.exitCode ?? 1) !== 0)
              throw new SandboxProviderError(
                "provider",
                `InstaBox Windows setup failed: ${setup.stderr || "PowerShell exited non-zero"}`,
              );
          }
          if (env) {
            const lines = Object.entries(env)
              .map(([key, value]) => `export ${key}=${shellQuote(value)}\n`)
              .join("");
            const params = new URLSearchParams({
              path: windowsPath(WINDOWS_ENV_FILE),
              parents: "true",
            });
            await requestRaw(
              "PUT",
              `/v1/machines/${encodeURIComponent(rawMachineId(created.id))}/files?${params}`,
              { rawBody: new TextEncoder().encode(lines) },
            );
            if ((await run(created.id, `chmod 600 ${WINDOWS_ENV_FILE}`)).exitCode !== 0)
              throw new SandboxProviderError(
                "provider",
                "InstaBox Windows could not protect the sandbox environment file.",
              );
          }
        } catch (error) {
          return discardFailedCreate(destroy, created.id, error);
        }
      }

      return created;
    },

    async info(id) {
      try {
        const machine = await getMachine(id);
        rememberMachine(machine);
        return infoFrom(machine, { mac: isInstaboxMacId(id), win: isInstaboxWindowsId(id) });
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
            rememberMachine(machine);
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

    destroy,

    async pause(id) {
      const raw = rawMachineId(id);
      const mac = isInstaboxMacId(id);
      // A Mac stops at once inside its lease (`?now=true`); the minimum charge is unchanged.
      const primary = mac ? "stop?now=true" : "suspend";
      try {
        try {
          const op = await requestJson<InstaboxOperation>(
            "POST",
            `/v1/machines/${encodeURIComponent(raw)}/${primary}`,
            { body: {}, idempotent: true },
          );
          await waitImmediate(op, "pause the sandbox");
          return;
        } catch (error) {
          if (
            !(error instanceof InstaboxHttpError) ||
            (error.status !== 400 && error.status !== 409)
          )
            throw error;
          // Fall back to reading state: already paused is a no-op; non-suspendable machines use stop.
          const machine = await getMachine(id);
          rememberMachine(machine);
          if (infoFrom(machine, { mac, win: isInstaboxWindowsId(id) }).state === "paused") return;
          if (!mac && machine.suspendable === false) {
            const op = await requestJson<InstaboxOperation>(
              "POST",
              `/v1/machines/${encodeURIComponent(raw)}/stop?now=true`,
              { body: {}, idempotent: true },
            );
            await waitImmediate(op, "pause the sandbox");
            return;
          }
          throw error;
        }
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
          { body: startBody(id), idempotent: true },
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
          { body: startBody(id), idempotent: true },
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
      const guestPath = isInstaboxWindowsId(id) ? windowsPath(path) : path;
      try {
        const params = new URLSearchParams({ path: guestPath, parents: "true" });
        await requestRaw("PUT", `/v1/machines/${encodeURIComponent(raw)}/files?${params}`, {
          rawBody: data,
          contentType: "application/octet-stream",
        });
      } catch (error) {
        throw fileFailure(error, "write", path);
      }
    },

    async readFile(id, path) {
      const raw = rawMachineId(id);
      const guestPath = isInstaboxWindowsId(id) ? windowsPath(path) : path;
      try {
        const params = new URLSearchParams({ path: guestPath });
        const res = await requestRaw(
          "GET",
          `/v1/machines/${encodeURIComponent(raw)}/files/content?${params}`,
        );
        return new Uint8Array(await res.arrayBuffer());
      } catch (error) {
        throw fileFailure(error, "read", path);
      }
    },

    async preview(id, port) {
      validatePort(port);
      const raw = rawMachineId(id);
      const cacheKey = `${raw}:${port}`;
      try {
        const cached = portTokens.get(cacheKey);
        if (cached) {
          return {
            url: cached.url,
            headers: { Authorization: `Bearer ${cached.token}` },
          };
        }

        let policy = previewPolicies.get(raw);
        if (!policy) {
          const machine = await getMachine(id);
          policy = {
            publicPreviews: machine.metadata?.[PUBLIC_PREVIEWS_LABEL] === "true",
            agentPort: machine.metadata?.[AGENT_PORT_LABEL],
          };
          previewPolicies.set(raw, policy);
        }
        // Only the agent port of an agent workspace (or any port of a plain public sandbox).
        const isPublic =
          policy.publicPreviews && (!policy.agentPort || policy.agentPort === String(port));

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
          let intervalMs = 500;
          while (snap.status === "pending") {
            if (Date.now() > deadline)
              throw new SandboxProviderError("timeout", "InstaBox timed out saving the snapshot.");
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
            intervalMs = Math.min(SNAPSHOT_POLL_INTERVAL_MS, intervalMs * 2);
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
