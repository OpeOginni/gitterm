import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import {
  createExecServerClient,
  execServerToken,
} from "@gitterm/agent-runtime/sandbox/exec-server";
import {
  accountHash,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  validateLifetime,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "@gitterm/agent-runtime/sandbox/types";
import { GCP_EXEC_ENV_FILE, GCP_EXEC_PORT, GCP_FIREWALL_TAG, gcpStartup } from "./startup";

type Config = {
  projectId: string;
  zone: string;
  subnet: string;
  deploymentId: string;
  secret: string;
  accessToken: () => Promise<string>;
};

type Metadata = { key: string; value: string };
type Instance = {
  name: string;
  status: string;
  labels?: Record<string, string>;
  metadata?: { items?: Metadata[] };
  networkInterfaces?: { networkIP?: string }[];
  lastStartTimestamp?: string;
  creationTimestamp?: string;
};
type Operation = { name: string; status: string; error?: { errors?: { code: string }[] } };

const PROFILE = SANDBOX_PROVIDER_PROFILES.gcp;
const SOURCE_IMAGE = "projects/cos-cloud/global/images/family/cos-133-lts";
const INSTANCE_NAME = /^gt-[a-f0-9]{32}$/;
const IDENTIFIER = /^[a-z][a-z0-9-]{0,62}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const DEFAULT_IMAGE = "node:24-bookworm";
/** A VM keeps its internal IP for life, so exec calls skip the Compute API lookup. */
const addresses = new Map<string, string>();
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createGcpSandboxTransport(
  config: Config,
  fetcher: typeof fetch = fetch,
): SandboxTransport {
  if (![config.projectId, config.zone, config.subnet].every((part) => IDENTIFIER.test(part)))
    throw new SandboxProviderError("provider", "Invalid Google Cloud project, zone, or subnet.");
  const region = config.zone.replace(/-[a-z]$/, "");
  const root = `https://compute.googleapis.com/compute/v1/projects/${config.projectId}`;
  const zone = `/zones/${config.zone}`;
  const instances = `${zone}/instances`;
  const owner = accountHash(config.deploymentId);
  const execToken = (id: string) => execServerToken(config.secret, `gcp:${owner}:${id}`);
  const previewToken = (id: string) => execServerToken(config.secret, `gcp-preview:${owner}:${id}`);

  async function request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<T> {
    let access: string;
    try {
      access = await config.accessToken();
    } catch {
      throw new SandboxProviderError(
        "auth",
        "Google Cloud application credentials are unavailable.",
      );
    }
    let response: Response;
    try {
      response = await fetcher(root + path, {
        method,
        headers: {
          authorization: `Bearer ${access}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new SandboxProviderError(
        error instanceof Error && error.name === "TimeoutError" ? "timeout" : "provider",
        "Could not reach the Compute Engine API.",
      );
    }
    if (!response.ok) {
      const code = response.status;
      const reason: unknown = await response.json().then(
        (data: any) => data?.error?.errors?.[0]?.reason,
        () => undefined,
      );
      throw new SandboxProviderError(
        code === 404
          ? "not_found"
          : code === 429
            ? "rate_limited"
            : code === 403 || code === 401
              ? "auth"
              : "provider",
        `Compute Engine returned HTTP ${code}${typeof reason === "string" && /^\w+$/.test(reason) ? ` (${reason})` : ""}.`,
      );
    }
    return (await response.json()) as T;
  }

  async function wait(operation: Operation): Promise<void> {
    const deadline = Date.now() + 180_000;
    // The wait call returns when the operation is done, or after two minutes.
    while (operation.status !== "DONE" && Date.now() < deadline) {
      operation = await request<Operation>(
        `${zone}/operations/${encodeURIComponent(operation.name)}/wait`,
        "POST",
        undefined,
        130_000,
      );
    }
    if (operation.status !== "DONE")
      throw new SandboxProviderError("timeout", "Compute Engine did not finish the operation.");
    const errors = operation.error?.errors;
    if (errors?.length) {
      const codes = errors.map((error) => error.code).filter((code) => /^[A-Z_]+$/.test(code));
      throw new SandboxProviderError(
        "provider",
        `Compute Engine operation failed: ${codes.join(", ") || "unknown error"}.`,
      );
    }
  }

  const owned = (vm: Instance) =>
    INSTANCE_NAME.test(vm.name) && vm.labels?.gitterm_deployment === owner;

  async function instance(id: string): Promise<Instance> {
    if (INSTANCE_NAME.test(id)) {
      const vm = await request<Instance>(`${instances}/${id}`);
      if (owned(vm)) return vm;
    }
    throw new SandboxProviderError("not_found", "Google Cloud sandbox not found.");
  }

  function info(vm: Instance): SandboxProviderInfo {
    const data = vm.metadata?.items?.find((item) => item.key === "gitterm-labels")?.value;
    return {
      id: vm.name,
      state:
        vm.status === "RUNNING"
          ? "running"
          : ["SUSPENDED", "TERMINATED"].includes(vm.status)
            ? "paused"
            : "pending",
      labels: data ? (JSON.parse(data) as Record<string, string>) : {},
      startedAt: vm.lastStartTimestamp ?? vm.creationTimestamp ?? null,
      expiresAt: null,
    };
  }

  function url(vm: Instance) {
    const ip = vm.networkInterfaces?.[0]?.networkIP;
    if (!ip || !isIPv4(ip))
      throw new SandboxProviderError("provider", "Sandbox has no internal IPv4 address.");
    return `http://${ip}:${GCP_EXEC_PORT}`;
  }
  const client = (vm: Instance) =>
    createExecServerClient(url(vm), execToken(vm.name), "Google Cloud");
  async function ready(vm: Instance) {
    const exec = client(vm);
    const deadline = Date.now() + 180_000;
    while (!(await exec.ready())) {
      if (Date.now() >= deadline)
        throw new SandboxProviderError(
          "timeout",
          "Google Cloud sandbox did not become reachable. Check the subnet, firewall, Cloud NAT and VM startup logs.",
        );
      await delay(500);
    }
    return exec;
  }
  const address = (id: string) => `${config.projectId}/${config.zone}/${owner}/${id}`;
  async function guest(id: string) {
    let base = addresses.get(address(id));
    if (!base) {
      base = url(await instance(id));
      addresses.set(address(id), base);
    }
    return createExecServerClient(base, execToken(id), "Google Cloud");
  }

  const notFound = (error: unknown) =>
    error instanceof SandboxProviderError && error.code === "not_found";
  const act = async (id: string, action: "suspend" | "resume" | "start") =>
    wait(await request<Operation>(`${instances}/${id}/${action}`, "POST"));

  const transport: SandboxTransport = {
    provider: "gcp",
    ...PROFILE,
    async create(input) {
      validateLifetime(input.timeoutMs, PROFILE.capabilities.maxLifetimeMs);
      if (input.snapshot)
        throw new SandboxProviderError(
          "provider",
          "Google Cloud setup snapshots are not supported yet.",
        );
      const image = input.template ?? DEFAULT_IMAGE;
      const machineType = input.machine?.machineType ?? "e2-standard-2";
      const diskGb = input.machine?.diskGb ?? 20;
      if (
        !IMAGE.test(image) ||
        typeof machineType !== "string" ||
        !IDENTIFIER.test(machineType) ||
        typeof diskGb !== "number" ||
        !Number.isInteger(diskGb) ||
        diskGb < 20 ||
        diskGb > 500
      )
        throw new SandboxProviderError(
          "provider",
          "Invalid Google Cloud runtime image or machine options.",
        );
      const id = `gt-${randomUUID().replaceAll("-", "")}`;
      try {
        await wait(
          await request<Operation>(instances, "POST", {
            name: id,
            labels: { gitterm_deployment: owner },
            tags: { items: [GCP_FIREWALL_TAG] },
            machineType: `${zone.slice(1)}/machineTypes/${machineType}`,
            disks: [
              {
                boot: true,
                autoDelete: true,
                initializeParams: {
                  diskSizeGb: String(diskGb),
                  diskType: `${zone.slice(1)}/diskTypes/pd-balanced`,
                  sourceImage: SOURCE_IMAGE,
                },
              },
            ],
            networkInterfaces: [
              {
                subnetwork: `regions/${region}/subnetworks/${config.subnet}`,
                stackType: "IPV4_ONLY",
              },
            ],
            serviceAccounts: [],
            metadata: {
              items: [
                { key: "block-project-ssh-keys", value: "TRUE" },
                { key: "serial-port-enable", value: "FALSE" },
                { key: "gitterm-labels", value: JSON.stringify(input.labels) },
                {
                  key: "startup-script",
                  value: gcpStartup(image, execToken(id), previewToken(id)),
                },
              ],
            },
          }),
        );
        const vm = await instance(id);
        const exec = await ready(vm);
        if (input.env && Object.keys(input.env).length)
          await exec.writeFile(GCP_EXEC_ENV_FILE, Buffer.from(JSON.stringify(input.env)));
        return info(vm);
      } catch (error) {
        return discardFailedCreate(transport.destroy, id, error);
      }
    },
    async info(id) {
      try {
        return info(await instance(id));
      } catch (error) {
        if (!notFound(error)) throw error;
        return { id, state: "terminated", labels: {}, startedAt: null, expiresAt: null };
      }
    },
    async list(labels) {
      const result: SandboxProviderInfo[] = [];
      let pageToken: string | undefined;
      do {
        const query = new URLSearchParams({ filter: `(labels.gitterm_deployment = ${owner})` });
        if (pageToken) query.set("pageToken", pageToken);
        const page = await request<{ items?: Instance[]; nextPageToken?: string }>(
          `${instances}?${query}`,
        );
        for (const vm of page.items ?? []) {
          if (!owned(vm)) continue;
          const item = info(vm);
          if (Object.entries(labels).every(([key, value]) => item.labels[key] === value))
            result.push(item);
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
      return result;
    },
    async destroy(id) {
      addresses.delete(address(id));
      try {
        await instance(id);
        await wait(await request<Operation>(`${instances}/${id}`, "DELETE"));
      } catch (error) {
        if (!notFound(error)) throw error;
      }
    },
    async pause(id) {
      const { status } = await instance(id);
      if (!["SUSPENDING", "SUSPENDED", "STOPPING", "TERMINATED"].includes(status))
        await act(id, "suspend");
    },
    async resume(id) {
      const vm = await instance(id);
      if (vm.status !== "RUNNING") await act(id, vm.status === "TERMINATED" ? "start" : "resume");
      await ready(await instance(id));
    },
    async run(id, command, options) {
      return (await guest(id)).run(command, options);
    },
    async readFile(id, path) {
      return (await guest(id)).readFile(path);
    },
    async writeFile(id, path, data) {
      await (await guest(id)).writeFile(path, data);
    },
    async preview(id, port) {
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port === GCP_EXEC_PORT)
        throw new SandboxProviderError("provider", "Invalid Google Cloud sandbox preview port.");
      return {
        url: `${url(await instance(id))}/`,
        headers: { "x-gitterm-token": previewToken(id), "x-gitterm-port": String(port) },
      };
    },
  };
  return transport;
}
