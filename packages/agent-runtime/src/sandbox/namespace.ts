import { randomBytes } from "node:crypto";
import {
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

const profile = SANDBOX_PROVIDER_PROFILES.namespace;
export const DEFAULT_NAMESPACE_SANDBOX_IMAGE = "node:22-bookworm";
const COMPUTE = "namespace.cloud.compute.v1beta.ComputeService";
const COMMANDS = "namespace.cloud.compute.v1beta.CommandService";
/** The container every command runs in. When it exits, Namespace ends the instance. */
const CONTAINER = "main";
/** Connect JSON sends bytes as base64. */
const decode = (value?: string) => (value ? Buffer.from(value, "base64").toString() : "");
const NO_PAUSE = "Namespace instances cannot be paused. They run until deleted or their deadline.";

/** Uploads travel as base64 inside a command, under Linux's 128 KiB limit for one argument. */
const PART_BYTES = 64 * 1024;
const UPLOAD_CONCURRENCY = 8;
const READ_CHUNK_BYTES = 1024 * 1024;

type Label = { name: string; value: string };
// Namespace forbids underscores. Preserve distinct keys such as a_b and a-b.
function wireLabels(labels: Record<string, string>): Label[] {
  return Object.entries({ ...labels, gitterm_sandbox: "1" }).map(([name, value]) => ({
    name: `gt-${Buffer.from(name).toString("hex")}`,
    value,
  }));
}
type InstanceMetadata = {
  instanceId: string;
  createdAt?: string;
  deadline?: string;
  status?: string;
  labels?: Label[];
};

function stateFrom(status: string | undefined): SandboxProviderState {
  switch (status) {
    case "RUNNING":
      return "running";
    case "PENDING":
    case "CREATING":
      return "pending";
    default:
      return "terminated";
  }
}

function infoFrom(metadata: InstanceMetadata): SandboxProviderInfo {
  return {
    id: metadata.instanceId,
    state: stateFrom(metadata.status),
    labels: Object.fromEntries(
      (metadata.labels ?? [])
        .filter(({ name }) => name.startsWith("gt-"))
        .map(({ name, value }) => [Buffer.from(name.slice(3), "hex").toString(), value]),
    ),
    startedAt: metadata.createdAt ?? null,
    expiresAt: metadata.deadline ?? null,
  };
}

/**
 * Namespace instances running one container from a registry image. Everything goes through
 * Namespace's Compute API over HTTPS: no SSH and no `nsc`. That API has no file transfer, so
 * files move as base64 inside commands. Namespace has no pause: an instance runs until it is
 * destroyed or reaches its deadline, which Namespace caps at 3 to 24 hours by plan. Ports are
 * opened as public HTTPS ingresses.
 */
export function createNamespaceSandboxTransport(config: {
  /** A revokable token with instance create, get, list and destroy. */
  apiKey: string;
  /** API region: `us` or `eu`. */
  region?: "us" | "eu";
  image?: string;
  /** Used when no machine profile is given. Linux shapes are multiples of 1 vCPU and 2 GB. */
  vcpus?: number;
  memoryMb?: number;
  arch?: "amd64" | "arm64";
}): SandboxTransport {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new SandboxProviderError("auth", "Namespace apiKey is empty.");
  const base = `https://${config.region ?? "us"}.compute.namespaceapis.com`;

  async function call<T>(
    service: string,
    method: string,
    body: unknown,
    action: string,
    timeoutMs = 60_000,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${base}/${service}/${method}`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw classifyFailure("Namespace", error, action);
    }
    const text = await response.text();
    if (response.ok) return (text ? JSON.parse(text) : {}) as T;
    // Connect errors carry a code; never echo the body, which may repeat the request.
    let code = "";
    try {
      code = String((JSON.parse(text) as { code?: string }).code ?? "");
    } catch {
      // Not JSON: the status alone decides.
    }
    const status =
      code === "unauthenticated"
        ? 401
        : code === "permission_denied"
          ? 403
          : code === "not_found"
            ? 404
            : code === "resource_exhausted"
              ? 429
              : response.status;
    if (code === "deadline_exceeded")
      throw new SandboxProviderError("timeout", `Namespace timed out while trying to ${action}.`);
    throw classifyFailure(
      "Namespace",
      Object.assign(new Error(code || String(status)), { status }),
      action,
    );
  }

  async function describe(id: string) {
    const response = await call<{ metadata?: InstanceMetadata }>(
      COMPUTE,
      "DescribeInstance",
      { instanceId: id },
      "read the sandbox",
    );
    if (!response.metadata) throw new SandboxProviderError("not_found", "No such instance.");
    return infoFrom(response.metadata);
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
    const result = await call<{ stdout?: string; stderr?: string; exitCode?: number }>(
      COMMANDS,
      "RunCommandSync",
      {
        instanceId: id,
        targetContainerName: CONTAINER,
        command: {
          // `timeout` ends the command in the instance too, not only this request.
          command: [
            "timeout",
            "-k",
            "5",
            String(Math.ceil(timeoutMs / 1000)),
            "bash",
            "-c",
            command,
          ],
          envVars: Object.entries(env ?? {}).map(([name, value]) => ({ name, value })),
          ...(cwd ? { cwd } : {}),
        },
      },
      "run a command",
      timeoutMs + 30_000,
    );
    return {
      exitCode: result.exitCode ?? 0,
      stdout: decode(result.stdout),
      stderr: decode(result.stderr),
    };
  }

  const running = async (id: string) => {
    const current = await info(id);
    if (current.state !== "running")
      throw new SandboxProviderError("not_found", `The Namespace instance is ${current.state}.`);
  };

  return {
    provider: "namespace",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const machine = input.machine ?? {};
      const vcpus = Number(machine.vcpus ?? config.vcpus ?? 2);
      const memoryMb = Number(machine.memoryMb ?? config.memoryMb ?? vcpus * 2048);
      let id: string;
      try {
        const created = await call<{ metadata?: InstanceMetadata }>(
          COMPUTE,
          "CreateInstance",
          {
            shape: {
              os: "linux",
              machineArch: (machine.arch as string | undefined) ?? config.arch ?? "amd64",
              virtualCpu: vcpus,
              memoryMegabytes: memoryMb,
            },
            deadline: new Date(Date.now() + input.timeoutMs).toISOString(),
            documentedPurpose: "GitTerm sandbox",
            labels: wireLabels(input.labels),
            containers: [
              {
                name: CONTAINER,
                // Dynamic ingress targets the instance's loopback, not a bridged container.
                network: "HOST",
                imageRef: input.template ?? config.image ?? DEFAULT_NAMESPACE_SANDBOX_IMAGE,
                // Keeps the container, and so the instance, alive.
                entrypoint: ["sleep", "infinity"],
                envVars: Object.entries(input.env ?? {}).map(([name, value]) => ({ name, value })),
              },
            ],
          },
          "create a sandbox",
          240_000,
        );
        if (!created.metadata?.instanceId)
          throw new SandboxProviderError("provider", "Namespace returned no instance id.");
        id = created.metadata.instanceId;
      } catch (error) {
        if (error instanceof SandboxProviderError) throw error;
        throw classifyFailure("Namespace", error, "create a sandbox");
      }
      try {
        await call(COMPUTE, "WaitInstanceSync", { instanceId: id }, "start the sandbox", 240_000);
        const check = await exec(id, "true", 60_000);
        if (check.exitCode !== 0) throw new Error("instance did not run a command");
        return await describe(id);
      } catch (error) {
        return discardFailedCreate(
          (instanceId) =>
            call(
              COMPUTE,
              "DestroyInstance",
              { instanceId, reason: "setup failed" },
              "delete the sandbox",
            ),
          id,
          error,
        );
      }
    },

    info,

    async list(labels) {
      const response = await call<{ instances?: InstanceMetadata[] }>(
        COMPUTE,
        "ListInstances",
        {
          maxEntries: "500",
          labelFilter: wireLabels(labels).map((label) => ({ ...label, op: "EQUAL" })),
        },
        "list sandboxes",
      );
      return (response.instances ?? []).map(infoFrom).filter((item) => item.state !== "terminated");
    },

    async destroy(id) {
      try {
        await call(
          COMPUTE,
          "DestroyInstance",
          { instanceId: id, reason: "deleted" },
          "delete the sandbox",
        );
      } catch (error) {
        if (!(error instanceof SandboxProviderError && error.code === "not_found")) throw error;
      }
    },

    async pause() {
      throw new SandboxProviderError("provider", NO_PAUSE);
    },

    async resume() {
      throw new SandboxProviderError("provider", NO_PAUSE);
    },

    async keepAlive(id, timeoutMs) {
      await call(
        COMPUTE,
        "ExtendInstance",
        { instanceId: id, ensureMinimum: `${Math.ceil(timeoutMs / 1000)}s` },
        "extend the sandbox deadline",
      );
    },

    async run(id, command, options = {}) {
      await running(id);
      return exec(id, command, options.timeoutMs ?? 60_000, options.env, options.cwd);
    },

    async writeFile(id, path, data) {
      await running(id);
      const target = shellQuote(path);
      const must = async (command: string) => {
        const result = await exec(id, command, 60_000);
        if (result.exitCode !== 0)
          throw new SandboxProviderError("provider", "Could not upload the file to the instance.");
      };
      const part = (index: number) =>
        Buffer.from(data.subarray(index * PART_BYTES, (index + 1) * PART_BYTES)).toString("base64");
      if (data.byteLength <= PART_BYTES)
        return must(
          `mkdir -p "$(dirname ${target})" && printf %s ${part(0)} | base64 -d > ${target}`,
        );

      // Larger files go up as numbered parts in parallel, then are joined in order.
      const parts = shellQuote(`${path}.gitterm-${randomBytes(8).toString("hex")}`);
      const count = Math.ceil(data.byteLength / PART_BYTES);
      let next = 0;
      const worker = async () => {
        while (next < count) {
          const index = next++;
          await must(
            `printf %s ${part(index)} | base64 -d > ${parts}/${String(index).padStart(6, "0")}`,
          ).catch((error) => {
            next = count;
            throw error;
          });
        }
      };
      try {
        await must(`mkdir -p "$(dirname ${target})" && mkdir -m 700 ${parts}`);
        await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, count) }, worker));
        await must(
          `cat ${parts}/* > ${parts}/.upload && [ "$(wc -c < ${parts}/.upload)" -eq ${data.byteLength} ] && mv -f ${parts}/.upload ${target} && rm -rf ${parts}`,
        );
      } catch (error) {
        await exec(id, `rm -rf ${parts}`, 30_000).catch(() => {});
        throw error;
      }
    },

    async readFile(id, path) {
      await running(id);
      const size = await exec(id, `wc -c < ${shellQuote(path)}`, 30_000);
      if (size.exitCode !== 0)
        throw new SandboxProviderError("not_found", `No file at ${path} in the instance.`);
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
            "Could not download the file from the instance.",
          );
        chunks.push(Buffer.from(result.stdout.trim(), "base64"));
      }
      return new Uint8Array(Buffer.concat(chunks));
    },

    async preview(id, port) {
      validatePort(port);
      await running(id);
      const name = `port-${port}`;
      const find = async () =>
        (
          await call<{ allocatedIngresses?: Array<{ name: string; fqdn: string }> }>(
            COMPUTE,
            "ListIngresses",
            { instanceId: id },
            "list the sandbox's ports",
          )
        ).allocatedIngresses?.find((ingress) => ingress.name === name);
      let ingress = await find();
      if (!ingress) {
        const created = await call<{ allocatedIngresses?: Array<{ name: string; fqdn: string }> }>(
          COMPUTE,
          "CreateIngress",
          {
            instanceId: id,
            ingresses: [
              {
                name,
                exportedPortBackend: { port },
                // Public: Namespace's own login would stand in front of the port otherwise.
                httpMatchRule: [{ match: { path: "/" }, doesNotRequireAuth: true }],
              },
            ],
          },
          "expose the port",
        );
        ingress = created.allocatedIngresses?.[0];
      }
      if (!ingress?.fqdn)
        throw new SandboxProviderError("provider", `Namespace returned no URL for port ${port}.`);
      return { url: `https://${ingress.fqdn}`, headers: {} };
    },
  };
}
