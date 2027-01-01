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
import { providerMachineOptionsSchemas } from "@gitterm/schema";
import { PROVIDER_MACHINES } from "@gitterm/schema/machines";
import { VM_EXEC_ENV_FILE, VM_EXEC_PORT, VM_IMAGE, vmStartup } from "../vm-startup";

/** `projectId`, `zone` and `subnet` are checked by the provider config schema. */
type Config = {
  projectId: string;
  zone: string;
  subnet: string;
  deploymentId: string;
  secret: string;
  accessToken: () => Promise<string>;
};

type Instance = {
  name: string;
  status: string;
  labels?: Record<string, string>;
  metadata?: { items?: { key: string; value: string }[] };
  networkInterfaces?: { networkIP?: string }[];
  lastStartTimestamp?: string;
  creationTimestamp?: string;
};
type Operation = { name: string; status: string; error?: { errors?: { code: string }[] } };

const PROFILE = SANDBOX_PROVIDER_PROFILES.gcp;
const DEFAULT_MACHINE = providerMachineOptionsSchemas.gcp.parse(
  PROVIDER_MACHINES.gcp![0]!.providerOptions,
);
const SOURCE_IMAGE = "projects/cos-cloud/global/images/family/cos-133-lts";
const DEFAULT_IMAGE = "node:24-bookworm";
const INSTANCE_NAME = /^gt-[a-f0-9]{32}$/;
const FIREWALL_TAG = "gitterm-sandbox";
/** COS supplies Docker and keeps this directory. */
const ROOT = "/mnt/stateful_partition/gitterm";
/** Compute Engine states that end on their own. */
const SETTLING = ["PROVISIONING", "STAGING", "STOPPING", "SUSPENDING", "REPAIRING"];
const TIMEOUT_MS = 180_000;
/**
 * A new VM pulls its image before the guest answers, and a first pull of a rarely used image
 * can take two minutes. Workspace creation waits inside an API request that the server closes
 * after 255 s of silence, so this is as long as the wait can be.
 */
const CREATE_READY_MS = 210_000;
/** A VM keeps its internal IP for life, so exec calls skip the Compute API lookup. */
const addresses = new Map<string, string>();
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function info(vm: Instance): SandboxProviderInfo {
  const labels = vm.metadata?.items?.find((item) => item.key === "gitterm-labels")?.value;
  return {
    id: vm.name,
    state:
      vm.status === "RUNNING"
        ? "running"
        : vm.status === "SUSPENDED" || vm.status === "TERMINATED"
          ? "paused"
          : "pending",
    labels: labels ? (JSON.parse(labels) as Record<string, string>) : {},
    startedAt: vm.lastStartTimestamp ?? vm.creationTimestamp ?? null,
    expiresAt: null,
  };
}

export function createGcpSandboxTransport(
  config: Config,
  fetcher: typeof fetch = fetch,
): SandboxTransport {
  const root = `https://compute.googleapis.com/compute/v1/projects/${config.projectId}`;
  const zone = `zones/${config.zone}`;
  const instances = `/${zone}/instances`;
  const owner = accountHash(config.deploymentId);
  const execToken = (id: string) => execServerToken(config.secret, `gcp:${owner}:${id}`);
  const previewToken = (id: string) => execServerToken(config.secret, `gcp-preview:${owner}:${id}`);

  async function request<T>(path: string, method = "GET", body?: unknown, timeoutMs = 15_000) {
    const access = await config.accessToken().catch(() => {
      throw new SandboxProviderError(
        "auth",
        "Google Cloud application credentials are unavailable.",
      );
    });
    const response = await fetcher(root + path, {
      method,
      headers: {
        authorization: `Bearer ${access}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((error) => {
      throw new SandboxProviderError(
        error instanceof Error && error.name === "TimeoutError" ? "timeout" : "provider",
        "Could not reach the Compute Engine API.",
      );
    });
    if (response.ok) return (await response.json()) as T;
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
          : code === 401 || code === 403
            ? "auth"
            : "provider",
      `Compute Engine returned HTTP ${code}${typeof reason === "string" && /^\w+$/.test(reason) ? ` (${reason})` : ""}.`,
    );
  }

  /** Starts an operation and blocks until it is done; `wait` returns after two minutes at most. */
  async function operate(path: string, method = "POST", body?: unknown) {
    const deadline = Date.now() + TIMEOUT_MS;
    let operation = await request<Operation>(path, method, body);
    while (operation.status !== "DONE") {
      if (Date.now() >= deadline)
        throw new SandboxProviderError("timeout", "Compute Engine did not finish the operation.");
      operation = await request<Operation>(
        `/${zone}/operations/${encodeURIComponent(operation.name)}/wait`,
        "POST",
        undefined,
        130_000,
      );
    }
    const errors = operation.error?.errors;
    if (errors?.length) {
      const codes = errors.map((error) => error.code).filter((code) => /^[A-Z_]+$/.test(code));
      throw new SandboxProviderError(
        "provider",
        `Compute Engine operation failed: ${codes.join(", ") || "unknown error"}.`,
      );
    }
  }

  async function instance(id: string): Promise<Instance> {
    if (INSTANCE_NAME.test(id)) {
      const vm = await request<Instance>(`${instances}/${id}`);
      if (vm.name === id && vm.labels?.gitterm_deployment === owner) return vm;
    }
    throw new SandboxProviderError("not_found", "Google Cloud sandbox not found.");
  }

  /** The instance once it is in a state an action can start from. */
  async function settled(id: string): Promise<Instance> {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const vm = await instance(id);
      if (!SETTLING.includes(vm.status)) return vm;
      if (Date.now() >= deadline)
        throw new SandboxProviderError("timeout", `Google Cloud sandbox is still ${vm.status}.`);
      await delay(2_000);
    }
  }

  const key = (id: string) => `${config.projectId}/${config.zone}/${owner}/${id}`;
  function url(vm: Instance) {
    const ip = vm.networkInterfaces?.[0]?.networkIP;
    if (!ip || !isIPv4(ip))
      throw new SandboxProviderError("provider", "Sandbox has no internal IPv4 address.");
    const base = `http://${ip}:${VM_EXEC_PORT}`;
    addresses.set(key(vm.name), base);
    return base;
  }
  const base = async (id: string) => addresses.get(key(id)) ?? url(await instance(id));
  const guest = async (id: string) =>
    createExecServerClient(await base(id), execToken(id), "Google Cloud");
  async function ready(vm: Instance, timeoutMs = TIMEOUT_MS) {
    const exec = createExecServerClient(url(vm), execToken(vm.name), "Google Cloud");
    const deadline = Date.now() + timeoutMs;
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
      const machine = providerMachineOptionsSchemas.gcp.safeParse(input.machine ?? {});
      if (!VM_IMAGE.test(image) || !machine.success)
        throw new SandboxProviderError(
          "provider",
          "Invalid Google Cloud runtime image or machine options.",
        );
      const { machineType, diskGb } = { ...DEFAULT_MACHINE, ...machine.data };
      const id = `gt-${randomUUID().replaceAll("-", "")}`;
      try {
        await operate(instances, "POST", {
          name: id,
          labels: { gitterm_deployment: owner },
          tags: { items: [FIREWALL_TAG] },
          machineType: `${zone}/machineTypes/${machineType}`,
          disks: [
            {
              boot: true,
              autoDelete: true,
              initializeParams: {
                diskSizeGb: String(diskGb),
                diskType: `${zone}/diskTypes/pd-balanced`,
                sourceImage: SOURCE_IMAGE,
              },
            },
          ],
          networkInterfaces: [
            {
              subnetwork: `regions/${config.zone.replace(/-[a-z]$/, "")}/subnetworks/${config.subnet}`,
              stackType: "IPV4_ONLY",
            },
          ],
          serviceAccounts: [],
          shieldedInstanceConfig: { enableSecureBoot: true },
          metadata: {
            items: [
              { key: "block-project-ssh-keys", value: "TRUE" },
              { key: "serial-port-enable", value: "FALSE" },
              { key: "gitterm-labels", value: JSON.stringify(input.labels) },
              {
                key: "startup-script",
                value: vmStartup({
                  image,
                  execToken: execToken(id),
                  previewToken: previewToken(id),
                  root: ROOT,
                }),
              },
            ],
          },
        });
        const vm = await instance(id);
        const exec = await ready(vm, CREATE_READY_MS);
        if (input.env && Object.keys(input.env).length)
          await exec.writeFile(VM_EXEC_ENV_FILE, Buffer.from(JSON.stringify(input.env)));
        return info(vm);
      } catch (error) {
        return discardFailedCreate(transport.destroy, id, error);
      }
    },
    async info(id) {
      try {
        return info(await instance(id));
      } catch (error) {
        if (!(error instanceof SandboxProviderError && error.code === "not_found")) throw error;
        return { id, state: "terminated", labels: {}, startedAt: null, expiresAt: null };
      }
    },
    // GitTerm's database lists managed sandboxes. Listing VMs would need
    // `compute.instances.list`, which shows every VM's metadata in the project.
    async list() {
      return [];
    },
    async destroy(id) {
      addresses.delete(key(id));
      try {
        await instance(id);
        await operate(`${instances}/${id}`, "DELETE");
      } catch (error) {
        if (!(error instanceof SandboxProviderError && error.code === "not_found")) throw error;
      }
    },
    async pause(id) {
      if ((await settled(id)).status === "RUNNING") await operate(`${instances}/${id}/suspend`);
    },
    async resume(id) {
      const { status } = await settled(id);
      if (status === "SUSPENDED") await operate(`${instances}/${id}/resume`);
      else if (status === "TERMINATED") await operate(`${instances}/${id}/start`);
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
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port === VM_EXEC_PORT)
        throw new SandboxProviderError("provider", "Invalid Google Cloud sandbox preview port.");
      return {
        url: `${await base(id)}/`,
        headers: { "x-gitterm-token": previewToken(id), "x-gitterm-port": String(port) },
      };
    },
  };
  return transport;
}
