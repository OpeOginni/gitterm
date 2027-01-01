import { randomBytes, randomUUID } from "node:crypto";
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
  type SandboxProviderState,
  type SandboxTransport,
} from "./types";

const profile = SANDBOX_PROVIDER_PROFILES.computesdk;
export const COMPUTESDK_API_URL = "https://platform.computesdk.com/api/v1";
const NO_PAUSE =
  "ComputeSDK sandboxes cannot be paused. They run until deleted or their lifetime ends.";

/** The router's buffered command limit is 790 s; longer work runs as a detached job. */
const MAX_COMMAND_MS = 780_000;
/** The files API carries about 4 MB of JSON per request; base64 parts stay below it. */
const PART_BYTES = 2 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 4;
const READ_CHUNK_BYTES = 1024 * 1024;
/** Sandbox-wide variables, sourced by every command: the router keeps none between calls. */
const ENV_FILE = `${profile.home}/.gitterm-env`;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The command the router runs. It sets per-command `env` before the command starts, so sourcing
 * the sandbox-wide file would overwrite it: those variables are kept aside and put back after.
 * Values stay in the request's `env`, never in the command text.
 */
export function commandWithSandboxEnv(
  command: string,
  env?: Record<string, string>,
  envFile = ENV_FILE,
): string {
  const names = Object.keys(env ?? {}).filter((name) => ENV_NAME.test(name));
  const keep = names.map((name, index) => `__gitterm${index}="$${name}"; `).join("");
  const restore = names
    .map((name, index) => `export ${name}="$__gitterm${index}"; unset __gitterm${index}; `)
    .join("");
  return `${keep}[ -f ${envFile} ] && . ${envFile}; ${restore}${command}`;
}

/**
 * ComputeSDK has one free-text label per sandbox, not key/value labels. The owning account is
 * kept there as a short hash, as on Boat and exe.dev: `gitterm-<account hash>[-<workspace>]`.
 */
const LABEL_PREFIX = "gitterm-";
function wireLabel(labels: Record<string, string>): string {
  const account = labels.gitterm_account ? accountHash(labels.gitterm_account) : "0000000000";
  const workspace = labels.gitterm_workspace ? `-${labels.gitterm_workspace}` : "";
  return `${LABEL_PREFIX}${account}${workspace}`.slice(0, 200);
}
function labelsFrom(label: string | undefined): Record<string, string> {
  const match = /^gitterm-([a-f0-9]{10})(?:-(.+))?$/.exec(label ?? "");
  if (!match) return {};
  return {
    gitterm_workload: "sandbox",
    gitterm_account_hash: match[1]!,
    ...(match[2] ? { gitterm_workspace: match[2] } : {}),
  };
}

type RouterSandbox = {
  id: string;
  status?: string;
  provider?: string;
  label?: string;
  createdAt?: string;
  expiresAt?: string;
};

function stateFrom(status: string | undefined): SandboxProviderState {
  switch (status) {
    case "running":
    case "ready":
      return "running";
    case "pending":
    case "creating":
    case "starting":
    case "provisioning":
      return "pending";
    default:
      return "terminated";
  }
}

function infoFrom(sandbox: RouterSandbox): SandboxProviderInfo {
  return {
    id: sandbox.id,
    state: stateFrom(sandbox.status),
    labels: labelsFrom(sandbox.label),
    startedAt: sandbox.createdAt ?? null,
    expiresAt: sandbox.expiresAt ?? null,
  };
}

/**
 * Sandboxes placed by ComputeSDK's Sandbox Router, on whichever provider its order picks. All
 * calls go to its REST API: no SDK, no global router. The router has no pause, so these run
 * sandboxes only, never workspaces. Its snapshots aren't used here. Every provider behind it lays out
 * its machine differently, so Gitterm keeps its files under `/tmp/gitterm`, writable
 * everywhere. Port URLs are public. Without `providerOrder`, sandboxes follow the
 * organization's saved routing in ComputeSDK Settings, ComputeSDK credits included. A
 * `providerOrder` bypasses that routing and uses the organization's connected provider keys.
 */
export function createComputeSdkSandboxTransport(config: {
  /** An organization API key from the ComputeSDK console. */
  apiKey: string;
  /**
   * Providers to try, in order, such as `["e2b", "daytona"]`, on the organization's connected
   * provider keys. Without it, the organization's saved routing applies.
   */
  providerOrder?: string[];
  /** A provider-specific image or template. */
  image?: string;
  /** Used when no machine profile is given. */
  size?: string;
  /** For tests and self-hosted gateways. */
  baseUrl?: string;
}): SandboxTransport {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new SandboxProviderError("auth", "ComputeSDK apiKey is empty.");
  const base = (config.baseUrl ?? COMPUTESDK_API_URL).replace(/\/$/, "");

  async function call<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    action: string,
    body?: unknown,
    timeoutMs = 60_000,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw classifyFailure("ComputeSDK", error, action);
    }
    const text = await response.text();
    if (response.ok) return (text ? JSON.parse(text) : {}) as T;
    // 501: the provider the router placed the sandbox on can't do this.
    if (response.status === 501)
      throw new SandboxProviderError(
        "provider",
        `The provider this ComputeSDK sandbox runs on can't ${action}. Route sandboxes to one that can, in ComputeSDK Settings or with providerOrder (connected provider keys only).`,
      );
    // Never echo the body, which may repeat the request.
    throw classifyFailure(
      "ComputeSDK",
      Object.assign(new Error(String(response.status)), { status: response.status }),
      action,
    );
  }

  const sandboxPath = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;

  async function describe(id: string) {
    const { sandbox } = await call<{ sandbox?: RouterSandbox }>(
      "GET",
      sandboxPath(id),
      "read the sandbox",
    );
    if (!sandbox) throw new SandboxProviderError("not_found", "No such sandbox.");
    return infoFrom(sandbox);
  }

  async function info(id: string): Promise<SandboxProviderInfo> {
    try {
      return await describe(id);
    } catch (error) {
      if (error instanceof SandboxProviderError && error.code === "not_found")
        return terminated(id);
      throw error;
    }
  }

  async function exec(
    id: string,
    command: string,
    timeoutMs: number,
    env?: Record<string, string>,
    cwd?: string,
  ) {
    const limit = Math.min(timeoutMs, MAX_COMMAND_MS);
    const result = await call<{ stdout?: string; stderr?: string; exitCode?: number }>(
      "POST",
      `${sandboxPath(id)}/commands`,
      "run a command",
      {
        command: commandWithSandboxEnv(command, env),
        timeoutMs: limit,
        ...(cwd ? { cwd } : {}),
        ...(env && Object.keys(env).length ? { env } : {}),
      },
      limit + 30_000,
    );
    return {
      exitCode: result.exitCode ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }

  const running = async (id: string) => {
    const current = await info(id);
    if (current.state !== "running")
      throw new SandboxProviderError("not_found", `The ComputeSDK sandbox is ${current.state}.`);
  };

  const destroy = async (id: string) => {
    try {
      await call("DELETE", sandboxPath(id), "delete the sandbox");
    } catch (error) {
      if (!(error instanceof SandboxProviderError && error.code === "not_found")) throw error;
    }
  };

  return {
    provider: "computesdk",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const machine = input.machine ?? {};
      const resources = Object.fromEntries(
        Object.entries({
          cpus: machine.cpus,
          memoryMb: machine.memoryMb,
          ephemeralDiskMb: machine.diskMb,
        }).filter(([, value]) => typeof value === "number"),
      );
      const size = (machine.size as string | undefined) ?? config.size;
      let id: string;
      try {
        const { sandbox } = await call<{ sandbox?: RouterSandbox }>(
          "POST",
          "/sandboxes",
          "create a sandbox",
          {
            label: wireLabel(input.labels),
            timeoutMs: input.timeoutMs,
            ...(Object.keys(resources).length ? { resources } : size ? { size } : {}),
            ...(config.providerOrder?.length ? { providerOrder: config.providerOrder } : {}),
            ...((input.template ?? config.image) ? { image: input.template ?? config.image } : {}),
            idempotencyKey: `gitterm:${randomUUID()}`,
          },
          240_000,
        );
        if (!sandbox?.id) throw new SandboxProviderError("provider", "ComputeSDK returned no id.");
        id = sandbox.id;
      } catch (error) {
        if (error instanceof SandboxProviderError) throw error;
        throw classifyFailure("ComputeSDK", error, "create a sandbox");
      }
      try {
        // The router can answer before the machine runs commands.
        const deadline = Date.now() + 240_000;
        for (;;) {
          const check = await exec(id, `mkdir -p ${profile.home}`, 60_000).catch(() => null);
          if (check?.exitCode === 0) break;
          if (Date.now() > deadline) throw new Error("the sandbox did not start");
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        const env = Object.entries(input.env ?? {});
        if (env.length) {
          const lines = env
            .map(([name, value]) => {
              if (!ENV_NAME.test(name))
                throw new Error(`${name} is not an environment variable name.`);
              return `export ${name}=${shellQuote(value)}`;
            })
            .join("\n");
          const written = await exec(
            id,
            `umask 077 && printf %s ${shellQuote(Buffer.from(lines).toString("base64"))} | base64 -d > ${ENV_FILE}`,
            60_000,
          );
          if (written.exitCode !== 0) throw new Error("could not set the sandbox's environment");
        }
        return await describe(id);
      } catch (error) {
        return discardFailedCreate(destroy, id, error);
      }
    },

    info,

    async list(labels) {
      const wanted = labels.gitterm_account ? accountHash(labels.gitterm_account) : undefined;
      const items: SandboxProviderInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await call<{ sandboxes?: RouterSandbox[]; nextCursor?: string }>(
          "GET",
          `/sandboxes?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          "list sandboxes",
        );
        for (const sandbox of page.sandboxes ?? []) {
          const item = infoFrom(sandbox);
          if (item.state === "terminated" || item.labels.gitterm_workload !== "sandbox") continue;
          if (wanted && item.labels.gitterm_account_hash !== wanted) continue;
          if (
            labels.gitterm_workspace &&
            item.labels.gitterm_workspace !== labels.gitterm_workspace
          )
            continue;
          items.push(item);
        }
        cursor = page.nextCursor;
      } while (cursor && items.length < 500);
      return items;
    },

    destroy,

    async pause() {
      throw new SandboxProviderError("provider", NO_PAUSE);
    },

    async resume() {
      throw new SandboxProviderError("provider", NO_PAUSE);
    },

    async run(id, command, options = {}) {
      await running(id);
      return exec(id, command, options.timeoutMs ?? 60_000, options.env, options.cwd);
    },

    async writeFile(id, path, data) {
      await running(id);
      const target = shellQuote(path);
      const must = async (command: string) => {
        const result = await exec(id, command, 120_000);
        if (result.exitCode !== 0)
          throw new SandboxProviderError("provider", "Could not upload the file to the sandbox.");
      };
      // Parts go up as base64 text through the files API, then are decoded and joined in order.
      const dir = `${profile.home}/.upload-${randomBytes(8).toString("hex")}`;
      const count = Math.max(1, Math.ceil(data.byteLength / PART_BYTES));
      let next = 0;
      const worker = async () => {
        while (next < count) {
          const index = next++;
          const part = Buffer.from(
            data.subarray(index * PART_BYTES, (index + 1) * PART_BYTES),
          ).toString("base64");
          await call(
            "POST",
            `${sandboxPath(id)}/files`,
            "upload a file",
            { path: `${dir}/${String(index).padStart(6, "0")}.b64`, content: part },
            120_000,
          ).catch((error) => {
            next = count;
            throw error;
          });
        }
      };
      try {
        await must(`mkdir -p "$(dirname ${target})" && mkdir -m 700 ${shellQuote(dir)}`);
        await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, count) }, worker));
        await must(
          `for f in ${shellQuote(dir)}/*.b64; do base64 -d < "$f"; done > ${shellQuote(`${dir}/.file`)} && [ "$(wc -c < ${shellQuote(`${dir}/.file`)})" -eq ${data.byteLength} ] && mv -f ${shellQuote(`${dir}/.file`)} ${target} && rm -rf ${shellQuote(dir)}`,
        );
      } catch (error) {
        await exec(id, `rm -rf ${shellQuote(dir)}`, 30_000).catch(() => {});
        throw error;
      }
    },

    async readFile(id, path) {
      await running(id);
      const size = await exec(id, `wc -c < ${shellQuote(path)}`, 30_000);
      if (size.exitCode !== 0)
        throw new SandboxProviderError("not_found", `No file at ${path} in the sandbox.`);
      const total = Number(size.stdout.trim());
      const chunks: Buffer[] = [];
      for (let block = 0; block * READ_CHUNK_BYTES < total; block++) {
        const result = await exec(
          id,
          `dd if=${shellQuote(path)} bs=${READ_CHUNK_BYTES} skip=${block} count=1 2>/dev/null | base64 | tr -d "\\n"`,
          60_000,
        );
        if (result.exitCode !== 0)
          throw new SandboxProviderError(
            "provider",
            "Could not download the file from the sandbox.",
          );
        chunks.push(Buffer.from(result.stdout.trim(), "base64"));
      }
      return new Uint8Array(Buffer.concat(chunks));
    },

    async preview(id, port) {
      validatePort(port);
      await running(id);
      const { url } = await call<{ url?: string }>(
        "POST",
        `${sandboxPath(id)}/urls`,
        "expose a port",
        { port },
      );
      if (!url)
        throw new SandboxProviderError("provider", `ComputeSDK returned no URL for port ${port}.`);
      return { url, headers: {} };
    },
  };
}
